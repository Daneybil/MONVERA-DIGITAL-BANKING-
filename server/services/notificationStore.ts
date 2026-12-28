// Monvera Digital Banking — Centralized Authoritative Customer Notification Store
// Writes deterministic, idempotent, customer-isolated notifications to Firestore & in-memory db.

import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, isFirebaseAdminConfigured } from '../firebaseAdmin';
import { db } from '../db';
import { NotificationItem } from '../../src/types';

export interface PersistNotificationInput {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: 'TRANSACTION' | 'SECURITY' | 'INVESTMENT' | 'SYSTEM' | 'SUPPORT';
  severity: 'info' | 'success' | 'warning' | 'support' | 'error';
  referenceId?: string;
  createdAt?: string;
  actionView?: NotificationItem['actionView'];
  actionModal?: NotificationItem['actionModal'];
  actionSection?: string;
  actionRecordId?: string;
  metadata?: NotificationItem['metadata'];
}

export interface PersistNotificationDeps {
  firestore?: Firestore;
  isAdminConfigured?: () => boolean;
}

export interface PersistNotificationResult {
  notification: NotificationItem | null;
  persistedToFirestore: boolean;
  error?: string;
}

export function maskAccountNumber(acc?: string | null): string {
  if (!acc) return '•••• 0000';
  const cleaned = String(acc).replace(/\s+/g, '');
  if (!cleaned) return '•••• 0000';
  const last4 = cleaned.length >= 4 ? cleaned.slice(-4) : cleaned;
  return `MVB •••• ${last4}`;
}

export async function resolveCustomerNotificationContext(
  userId: string,
  deps?: PersistNotificationDeps
): Promise<{
  uid: string;
  customerName: string;
  maskedAccountNumber: string;
  email?: string;
}> {
  let customerName = 'Monvera Client';
  let accountNumber = '';
  let email: string | undefined = undefined;

  const memUser = db.users.get(userId);
  if (memUser) {
    customerName =
      memUser.kycFullName ||
      memUser.fullName ||
      `${memUser.firstName || ''} ${memUser.lastName || ''}`.trim() ||
      memUser.username ||
      customerName;
    accountNumber = memUser.permanentAccountNumber || accountNumber;
    email = memUser.email || email;
  }

  const adminConfigured = deps?.isAdminConfigured
    ? deps.isAdminConfigured()
    : isFirebaseAdminConfigured();
  const fs = deps?.firestore || adminFirestore;

  if ((adminConfigured || deps?.firestore) && fs && userId) {
    try {
      const userSnap = await fs.collection('users').doc(userId).get();
      if (userSnap.exists) {
        const d = userSnap.data() || {};
        const fsName =
          d.verifiedLegalName ||
          d.kycFullName ||
          d.fullName ||
          `${d.firstName || ''} ${d.lastName || ''}`.trim() ||
          d.username;
        if (fsName) customerName = fsName;
        if (d.permanentAccountNumber || d.accountNumber) {
          accountNumber = d.permanentAccountNumber || d.accountNumber;
        }
        if (d.email) email = d.email;
      }
    } catch {
      // Non-blocking lookup
    }
  }

  return {
    uid: userId,
    customerName,
    maskedAccountNumber: maskAccountNumber(accountNumber),
    email,
  };
}

/**
 * Strips `undefined` keys recursively so Firestore Admin SDK never rejects optional fields.
 */
function stripUndefined<T extends Record<string, any>>(obj: T): T {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = stripUndefined(v);
    } else {
      out[k] = v;
    }
  }
  return out as T;
}

export function upsertCustomerNotificationInMemory(notifItem: NotificationItem): NotificationItem {
  const existingMemIdx = db.notifications.findIndex((n) => n.id === notifItem.id);
  if (existingMemIdx >= 0) {
    const existingMem = db.notifications[existingMemIdx];
    const merged: NotificationItem = {
      ...notifItem,
      read: Boolean(existingMem.read),
      createdAt: existingMem.createdAt || notifItem.createdAt,
    };
    db.notifications[existingMemIdx] = merged;
    return merged;
  }
  db.notifications.unshift(notifItem);
  return notifItem;
}

export interface PreparedCustomerNotificationBatchItem {
  docRef: FirebaseFirestore.DocumentReference;
  notification: NotificationItem;
  alreadyExists: boolean;
  existingData?: Record<string, any>;
}

/**
 * Transaction Read Phase Helper (READ-ONLY — performs zero Firestore writes).
 * Prepares deterministic customer notification items and executes all `tx.get` checks
 * before any transaction writes.
 */
export async function prepareCustomerNotificationsBatch(
  tx: FirebaseFirestore.Transaction,
  fs: Firestore,
  inputs: readonly PersistNotificationInput[],
  deps?: PersistNotificationDeps
): Promise<PreparedCustomerNotificationBatchItem[]> {
  const validInputs = inputs.filter((item) => Boolean(item?.id && item?.userId));
  if (validInputs.length === 0) return [];

  const preparedItems: Array<{ docRef: FirebaseFirestore.DocumentReference; notification: NotificationItem }> = [];
  for (const input of validInputs) {
    const nowIso = input.createdAt || new Date().toISOString();
    const enrichedMeta = input.metadata ? { ...input.metadata } : {};
    if (!enrichedMeta.customerName || !enrichedMeta.accountNumberMasked) {
      try {
        const ctx = await resolveCustomerNotificationContext(input.userId, deps);
        if (!enrichedMeta.customerName) enrichedMeta.customerName = ctx.customerName;
        if (!enrichedMeta.accountNumberMasked) enrichedMeta.accountNumberMasked = ctx.maskedAccountNumber;
      } catch {}
    }
    if (input.referenceId && !enrichedMeta.referenceNumber) {
      enrichedMeta.referenceNumber = input.referenceId;
    }
    if (!enrichedMeta.date) {
      enrichedMeta.date = nowIso;
    }

    const notifItem: NotificationItem = stripUndefined({
      id: input.id,
      userId: input.userId,
      title: input.title,
      message: input.message,
      type: input.type,
      severity: input.severity,
      read: false,
      createdAt: nowIso,
      referenceId: input.referenceId,
      actionView: input.actionView,
      actionModal: input.actionModal,
      actionSection: input.actionSection,
      actionRecordId: input.actionRecordId,
      metadata: Object.keys(enrichedMeta).length > 0 ? stripUndefined(enrichedMeta) : undefined,
    });

    preparedItems.push({
      docRef: fs.collection('notifications').doc(input.id),
      notification: notifItem,
    });
  }

  const snaps = await Promise.all(preparedItems.map((item) => tx.get(item.docRef)));

  return preparedItems.map((item, idx) => {
    const snap = snaps[idx];
    const alreadyExists = Boolean(snap?.exists);
    const existingData = alreadyExists ? ((snap.data() || {}) as Record<string, any>) : undefined;
    return {
      docRef: item.docRef,
      notification: item.notification,
      alreadyExists,
      existingData,
    };
  });
}

/**
 * Transaction Write Phase Helper (WRITE-ONLY — performs zero `tx.get()` reads).
 * Writes prepared notifications atomically while preserving existing `read` and `createdAt` flags.
 */
export function writePreparedCustomerNotificationsBatchInTransaction(
  tx: FirebaseFirestore.Transaction,
  batch: readonly PreparedCustomerNotificationBatchItem[],
  syncedAtIso: string = new Date().toISOString()
): NotificationItem[] {
  const written: NotificationItem[] = [];
  for (const item of batch) {
    if (item.alreadyExists && item.existingData) {
      const updatePayload = stripUndefined({
        ...item.notification,
        read: Boolean(item.existingData.read),
        createdAt: item.existingData.createdAt || item.notification.createdAt,
        syncedAt: syncedAtIso,
      });
      tx.set(item.docRef, updatePayload, { merge: true });
      written.push(updatePayload as NotificationItem);
    } else {
      const createdPayload = stripUndefined({
        ...item.notification,
        syncedAt: syncedAtIso,
      });
      tx.set(item.docRef, createdPayload);
      written.push(createdPayload as NotificationItem);
    }
  }
  return written;
}

/**
 * Persists a customer notification with deterministic ID idempotency and reports
 * explicit Firestore durability outcome so callers never ignore persistence failures silently.
 */
export async function persistCustomerNotificationDetailed(
  input: PersistNotificationInput,
  deps?: PersistNotificationDeps
): Promise<PersistNotificationResult> {
  if (!input?.id || !input?.userId) {
    return { notification: null, persistedToFirestore: false, error: 'INVALID_NOTIFICATION_INPUT' };
  }

  const nowIso = input.createdAt || new Date().toISOString();

  // Enrich customerName / maskedAccountNumber if omitted
  let enrichedMeta = input.metadata ? { ...input.metadata } : {};
  if (!enrichedMeta.customerName || !enrichedMeta.accountNumberMasked) {
    try {
      const ctx = await resolveCustomerNotificationContext(input.userId, deps);
      if (!enrichedMeta.customerName) enrichedMeta.customerName = ctx.customerName;
      if (!enrichedMeta.accountNumberMasked) enrichedMeta.accountNumberMasked = ctx.maskedAccountNumber;
    } catch {}
  }
  if (input.referenceId && !enrichedMeta.referenceNumber) {
    enrichedMeta.referenceNumber = input.referenceId;
  }
  if (!enrichedMeta.date) {
    enrichedMeta.date = nowIso;
  }

  const notifItem: NotificationItem = stripUndefined({
    id: input.id,
    userId: input.userId,
    title: input.title,
    message: input.message,
    type: input.type,
    severity: input.severity,
    read: false,
    createdAt: nowIso,
    referenceId: input.referenceId,
    actionView: input.actionView,
    actionModal: input.actionModal,
    actionSection: input.actionSection,
    actionRecordId: input.actionRecordId,
    metadata: Object.keys(enrichedMeta).length > 0 ? stripUndefined(enrichedMeta) : undefined,
  });

  // 1. Update in-memory list idempotently (preserve existing read state if already present)
  const mergedMem = upsertCustomerNotificationInMemory(notifItem);

  const adminConfigured = deps?.isAdminConfigured
    ? deps.isAdminConfigured()
    : isFirebaseAdminConfigured();
  const fs = deps?.firestore || adminFirestore;

  // 2. Persist atomically/idempotently to Firestore without overwriting `read: true`
  if (adminConfigured && fs) {
    try {
      const docRef = fs.collection('notifications').doc(input.id);
      const existingSnap = await docRef.get();
      if (existingSnap.exists) {
        const existingData = existingSnap.data() || {};
        // Preserve read state & original timestamp on idempotent retry
        const updatePayload = stripUndefined({
          ...notifItem,
          read: Boolean(existingData.read),
          createdAt: existingData.createdAt || notifItem.createdAt,
          syncedAt: new Date().toISOString(),
        });
        await docRef.set(updatePayload, { merge: true });
        return {
          notification: updatePayload as NotificationItem,
          persistedToFirestore: true,
        };
      } else {
        const createdPayload = stripUndefined({
          ...notifItem,
          syncedAt: new Date().toISOString(),
        });
        await docRef.set(createdPayload);
        return {
          notification: createdPayload as NotificationItem,
          persistedToFirestore: true,
        };
      }
    } catch (err: any) {
      const errMsg = err?.message || String(err);
      console.error(`[NotificationStore] Firestore write failed for ${input.id} (${input.userId}):`, errMsg);
      return {
        notification: mergedMem,
        persistedToFirestore: false,
        error: errMsg,
      };
    }
  }

  return {
    notification: mergedMem,
    persistedToFirestore: false,
    error: !adminConfigured
      ? 'FIREBASE_ADMIN_UNCONFIGURED'
      : 'FIRESTORE_INSTANCE_UNAVAILABLE',
  };
}

/**
 * Persists a customer notification with deterministic ID idempotency.
 * - Never creates duplicate notifications on retry if the same deterministic `id` was already stored.
 * - Preserves `read: true` if an existing notification was already read.
 * - Never throws or blocks financial/account operations.
 */
export async function persistCustomerNotification(
  input: PersistNotificationInput,
  deps?: PersistNotificationDeps
): Promise<NotificationItem | null> {
  const result = await persistCustomerNotificationDetailed(input, deps);
  return result.notification;
}
