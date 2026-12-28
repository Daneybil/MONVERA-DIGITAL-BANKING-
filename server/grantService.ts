import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, isFirebaseAdminConfigured } from './firebaseAdmin';
import { db } from './db';
import { matchCountryNameOrCode } from '../src/data/countries';
import {
  normalizeBalanceMetricsFromDoc,
  sanitizeAccountNumber,
} from '../src/utils/balancePersistence';
import { resolveAndMigrateAuthoritativeAccountInTransaction } from './accountMigration';
import {
  persistCustomerNotification,
  persistCustomerNotificationDetailed,
  maskAccountNumber,
  type PersistNotificationInput,
} from './services/notificationStore';
import {
  prepareNotificationOutboxBatch,
  writePreparedNotificationOutboxBatchInTransaction,
  type WrittenOutboxBatchResult,
} from './services/notificationOutbox';
import {
  MONVERA_GRANT_PROGRAMME_CONFIG,
  type GrantApplicationStatus,
  type GrantPaymentStatus,
  type GrantDebitCardNetwork,
  type GrantAuditEntry,
  type GrantApplicationCustomerView,
  type GrantApplicationAdminView,
  type GrantFundingReserveSummary,
  type GrantReserveLedgerEntry,
  type GrantReserveLedgerAction,
  type AdminGrantReserveProvisionPayload,
  type GrantAdminSummaryCounts,
  type GrantAdminSummaryScope,
  type CreateGrantApplicationPayload,
  type AdminGrantReviewPayload,
  type AdminGrantPaymentStatusPayload,
  type GrantEligibilityStatus,
} from '../src/types/grant';
import type { BankAccount, BalanceMetrics, Transaction } from '../src/types';

export const GRANT_COLLECTION = 'grant_applications';
export const GRANT_ACTIVE_LOCKS_COLLECTION = 'grant_active_locks';
export const GRANT_RESERVES_COLLECTION = 'grant_funding_reserves';
export const GRANT_RESERVE_LEDGER_COLLECTION = 'grant_reserve_ledger';
export const GRANT_LEDGER_COLLECTION = 'grant_ledger_entries';
export const ADMIN_AUDIT_LOGS_COLLECTION = 'admin_audit_logs';
export const SUPPORT_MESSAGES_COLLECTION = 'support_messages';
export const DEFAULT_GRANT_RESERVE_ID = 'christmas_new_year_2026';

export interface GrantServiceError extends Error {
  statusCode: number;
  errorCode: string;
}

function makeGrantError(message: string, statusCode: number, errorCode: string): GrantServiceError {
  return Object.assign(new Error(message), { statusCode, errorCode });
}

export interface GrantSupportMessageInput {
  id: string;
  userId: string;
  message: string;
  timestamp: string;
  eventType: 'GRANT_APPLICATION_SUBMITTED' | 'GRANT_APPROVED' | 'GRANT_DISBURSEMENT';
  referenceId: string;
  grantId: string;
  userAccountNumber?: string;
}

export interface GrantServiceDeps {
  firestore?: Firestore;
  isAdminConfigured?: () => boolean;
  now?: () => Date;
  persistNotification?: typeof persistCustomerNotification;
  persistNotificationDetailed?: typeof persistCustomerNotificationDetailed;
  persistSupportMessage?: (
    input: GrantSupportMessageInput
  ) => Promise<{ persistedToFirestore: boolean; deduplicated?: boolean; error?: string }>;
  prepareOutboxBatch?: typeof prepareNotificationOutboxBatch;
  writeOutboxBatch?: typeof writePreparedNotificationOutboxBatchInTransaction;
}

interface StoredGrantApplicationRecord {
  id: string;
  referenceNumber: string;
  programmeId: string;
  userId: string;
  permanentAccountNumber: string;
  fullLegalName: string;
  country: string;
  countryCode: string;
  email: string;
  phone: string;
  residentialAddress: string;
  requestedAmount: number;
  approvedAmount: number | null;
  currency: 'USD';
  purpose: string;
  explanation: string;
  hasSupportedDebitCard: boolean;
  debitCardNetwork: GrantDebitCardNetwork;
  declarationsAccepted: boolean;
  consentAccepted: boolean;
  internationalComplianceAcknowledged: boolean;
  status: GrantApplicationStatus;
  paymentStatus: GrantPaymentStatus;
  paymentReference: string | null;
  credited: boolean;
  creditedAmount: number | null;
  creditedTransactionId: string | null;
  paidAt: string | null;
  rejectionReason: string | null;
  reviewNotes: string | null;
  reviewedByUid: string | null;
  reviewedByEmail: string | null;
  reviewedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  creditHoldReason: string | null;
  fundingReserveId: string | null;
  auditTrail: GrantAuditEntry[];
  submittedAt: string;
  updatedAt: string;
}

const GRANT_ID_PATTERN = /^grnt_[A-Za-z0-9_-]{4,75}$/;

export function validateGrantId(rawGrantId: unknown): string {
  if (typeof rawGrantId !== 'string') {
    throw makeGrantError('Grant application ID is required.', 400, 'INVALID_GRANT_ID');
  }
  if (rawGrantId.length === 0 || rawGrantId.length > 80 || rawGrantId !== rawGrantId.trim()) {
    throw makeGrantError('Invalid grant application ID format.', 400, 'INVALID_GRANT_ID');
  }
  if (/[\x00-\x1f\x7f\s/\\.%?]/.test(rawGrantId) || rawGrantId.includes('..') || !GRANT_ID_PATTERN.test(rawGrantId)) {
    throw makeGrantError('Invalid grant application ID format.', 400, 'INVALID_GRANT_ID');
  }
  return rawGrantId;
}

const FORBIDDEN_SENSITIVE_CARD_KEYS = new Set([
  'cardnumber',
  'creditcardnumber',
  'debitcardnumber',
  'pan',
  'cardpan',
  'fullcardnumber',
  'cvv',
  'cardcvv',
  'cvc',
  'cardcvc',
  'cvv2',
  'cvn',
  'securitycode',
  'cardsecuritycode',
  'pin',
  'cardpin',
  'otp',
  'password',
  'passcode',
  'bankingpassword',
]);

const MAX_SENSITIVE_SCAN_DEPTH = 8;
const MAX_SENSITIVE_SCAN_NODES = 500;

function hasNonEmptySensitiveValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim() !== '';
  if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'bigint') return true;
  if (Array.isArray(val)) return val.some((item) => hasNonEmptySensitiveValue(item));
  if (typeof val === 'object') return Object.keys(val as Record<string, unknown>).length > 0;
  return false;
}

function scanPayloadForForbiddenSensitiveInput(raw: unknown): void {
  if (!raw || typeof raw !== 'object') return;

  let visitedNodes = 0;
  const activeAncestors = new WeakSet<object>();

  const walk = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object') return;
    if (depth > MAX_SENSITIVE_SCAN_DEPTH) {
      throw makeGrantError(
        'Grant application payload exceeds maximum nesting depth.',
        400,
        'PAYLOAD_TOO_COMPLEX'
      );
    }
    visitedNodes += 1;
    if (visitedNodes > MAX_SENSITIVE_SCAN_NODES) {
      throw makeGrantError(
        'Grant application payload exceeds allowed structural complexity.',
        400,
        'PAYLOAD_TOO_COMPLEX'
      );
    }
    if (activeAncestors.has(node)) {
      throw makeGrantError('Invalid cyclic payload structure.', 400, 'PAYLOAD_TOO_COMPLEX');
    }

    activeAncestors.add(node);
    try {
      if (Array.isArray(node)) {
        for (const item of node) {
          if (item && typeof item === 'object') {
            walk(item, depth + 1);
          } else {
            visitedNodes += 1;
            if (visitedNodes > MAX_SENSITIVE_SCAN_NODES) {
              throw makeGrantError(
                'Grant application payload exceeds allowed structural complexity.',
                400,
                'PAYLOAD_TOO_COMPLEX'
              );
            }
          }
        }
        return;
      }

      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        visitedNodes += 1;
        if (visitedNodes > MAX_SENSITIVE_SCAN_NODES) {
          throw makeGrantError(
            'Grant application payload exceeds allowed structural complexity.',
            400,
            'PAYLOAD_TOO_COMPLEX'
          );
        }
        const cleanKey = key.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (FORBIDDEN_SENSITIVE_CARD_KEYS.has(cleanKey) && hasNonEmptySensitiveValue(val)) {
          throw makeGrantError(
            'Sensitive card numbers, CVV/CVC, PIN, OTP, or password fields must never be submitted with grant applications.',
            400,
            'SENSITIVE_CARD_DATA_REJECTED'
          );
        }
        if (val && typeof val === 'object') {
          walk(val, depth + 1);
        }
      }
    } finally {
      activeAncestors.delete(node);
    }
  };

  walk(raw, 0);
}

function reportOutboxPreparationIssues(
  context: string,
  txId: string,
  outboxWrite: WrittenOutboxBatchResult | null
): void {
  if (!outboxWrite) {
    console.warn(`[Outbox][${context}] Outbox batch did not complete for transaction ${txId}.`);
    return;
  }
  if (outboxWrite.invalidItems.length === 0) return;
  console.warn(
    `[Outbox][${context}] Skipped ${outboxWrite.invalidItems.length} invalid outbox item(s) for transaction ${txId}:`,
    JSON.stringify(
      outboxWrite.invalidItems.map((item) => ({
        userId: item.userId,
        eventKey: item.eventKey,
        dispatchType: item.dispatchType,
        error: item.error,
      }))
    )
  );
}

export function formatGrantNotificationAmount(amount: number, currency: string = 'USD'): string {
  const safeCurrency = (typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : 'USD');
  const formattedNumber = amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (safeCurrency === 'USD') return `$${formattedNumber} USD`;
  if (safeCurrency === 'NGN') return `₦${formattedNumber} NGN`;
  if (safeCurrency === 'EUR') return `€${formattedNumber} EUR`;
  if (safeCurrency === 'GBP') return `£${formattedNumber} GBP`;
  return `${formattedNumber} ${safeCurrency}`;
}

export function resolveGrantNotificationRecipientName(
  fullLegalName?: string | null,
  fallbackName?: string | null
): string {
  const sanitize = (val?: string | null): string => {
    if (typeof val !== 'string') return '';
    return val.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  };
  return sanitize(fullLegalName) || sanitize(fallbackName);
}

export function buildGrantReceivedMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  requestedAmount: number;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const amountText = formatGrantNotificationAmount(params.requestedAmount, params.currency || 'USD');
  return `${greeting} your MONVERA grant application (${params.referenceNumber}) requesting ${amountText} has been received and is currently pending review. Our team will notify you once an update is available. Thank you for choosing MONVERA.`;
}

export function buildGrantApprovedMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  approvedAmount: number;
  requestedAmount?: number | null;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Congratulations, ${name}!` : 'Congratulations!';
  const currency = params.currency || 'USD';
  const approvedText = formatGrantNotificationAmount(params.approvedAmount, currency);
  const reducedNotice =
    typeof params.requestedAmount === 'number' &&
    Number.isFinite(params.requestedAmount) &&
    params.approvedAmount < params.requestedAmount
      ? ` Your approved amount (${approvedText}) is lower than your requested amount (${formatGrantNotificationAmount(
          params.requestedAmount,
          currency
        )}).`
      : '';
  return `${greeting} Your MONVERA grant application (${params.referenceNumber}) has been approved for ${approvedText}.${reducedNotice} You will receive another notification once disbursement is completed. Thank you for choosing MONVERA.`;
}

export function buildGrantDisbursedMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  amount: number;
  requestedAmount?: number | null;
  paymentReference?: string | null;
  destinationLabel?: string | null;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const currency = params.currency || 'USD';
  const amountText = formatGrantNotificationAmount(params.amount, currency);
  const destination =
    typeof params.destinationLabel === 'string' && params.destinationLabel.trim()
      ? params.destinationLabel.trim()
      : 'your MONVERA Checking Account';
  const reducedNotice =
    typeof params.requestedAmount === 'number' &&
    Number.isFinite(params.requestedAmount) &&
    params.amount < params.requestedAmount
      ? ` Approved amount is lower than your requested ${formatGrantNotificationAmount(
          params.requestedAmount,
          currency
        )}.`
      : '';
  const refSuffix =
    typeof params.paymentReference === 'string' && params.paymentReference.trim()
      ? ` Payment Ref: ${params.paymentReference.trim()}.`
      : '';
  return `${greeting} your MONVERA grant disbursement (${params.referenceNumber}) of ${amountText} has been successfully completed and credited to ${destination}.${reducedNotice}${refSuffix} Thank you for choosing MONVERA.`;
}

export function buildGrantSubmittedSupportMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  requestedAmount: number;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const amountText = formatGrantNotificationAmount(params.requestedAmount, params.currency || 'USD');
  return [
    greeting,
    '',
    'Welcome — thank you for submitting your grant application with MONVERA Digital Banking.',
    '',
    `Application Reference: ${params.referenceNumber}`,
    `Requested Amount: ${amountText}`,
    '',
    'Your application has been successfully received and is currently pending review. Our team will notify you here once an update is available.',
    '',
    'Thank you for choosing MONVERA Digital Banking.',
  ].join('\n');
}

export function buildGrantApprovedSupportMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  approvedAmount: number;
  requestedAmount?: number | null;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const currency = params.currency || 'USD';
  const approvedText = formatGrantNotificationAmount(params.approvedAmount, currency);
  const adjustedSuffix =
    typeof params.requestedAmount === 'number' &&
    Number.isFinite(params.requestedAmount) &&
    params.approvedAmount < params.requestedAmount
      ? ` (adjusted from your requested ${formatGrantNotificationAmount(params.requestedAmount, currency)})`
      : '';
  return [
    greeting,
    '',
    'Congratulations! Your MONVERA grant application has been approved.',
    '',
    `Application Reference: ${params.referenceNumber}`,
    `Approved Amount: ${approvedText}${adjustedSuffix}`,
    '',
    'Your grant has not yet been credited to your account balance. It is awaiting final disbursement, and you will receive another message here once disbursement is completed.',
    '',
    'Thank you for choosing MONVERA Digital Banking.',
  ].join('\n');
}

export function buildGrantDisbursedSupportMessage(params: {
  recipientName?: string | null;
  referenceNumber: string;
  amount: number;
  requestedAmount?: number | null;
  paymentReference?: string | null;
  destinationLabel?: string | null;
  currency?: string;
}): string {
  const name = resolveGrantNotificationRecipientName(params.recipientName);
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const currency = params.currency || 'USD';
  const amountText = formatGrantNotificationAmount(params.amount, currency);
  const destination =
    typeof params.destinationLabel === 'string' && params.destinationLabel.trim()
      ? params.destinationLabel.trim()
      : 'your MONVERA Checking Account';
  const adjustedSuffix =
    typeof params.requestedAmount === 'number' &&
    Number.isFinite(params.requestedAmount) &&
    params.amount < params.requestedAmount
      ? ` (adjusted from your requested ${formatGrantNotificationAmount(params.requestedAmount, currency)})`
      : '';
  const refLine =
    typeof params.paymentReference === 'string' && params.paymentReference.trim()
      ? [`Payment Reference: ${params.paymentReference.trim()}`]
      : [];
  return [
    greeting,
    '',
    'Good news! Your MONVERA grant disbursement has been successfully completed and credited to your account.',
    '',
    `Application Reference: ${params.referenceNumber}`,
    `Credited Amount: ${amountText}${adjustedSuffix}`,
    ...refLine,
    `Destination: ${destination}`,
    '',
    'The funds are now reflected in your MONVERA account balance.',
    '',
    'Thank you for choosing MONVERA Digital Banking.',
  ].join('\n');
}

function getSupportStatusRank(status: unknown): number {
  if (status === 'read') return 3;
  if (status === 'delivered') return 2;
  return 1;
}

function reconcileGrantSupportCache(doc: Record<string, any>): Record<string, any> {
  const existing = db.supportMessages.get(doc.id);
  if (existing && existing.userId === doc.userId && existing.sender === doc.sender) {
    if (getSupportStatusRank(existing.status) >= getSupportStatusRank(doc.status)) {
      const merged = {
        ...existing,
        ...(existing.readAt !== undefined ? { readAt: existing.readAt } : {}),
      };
      db.supportMessages.set(doc.id, merged);
      return merged;
    }
  }
  db.supportMessages.set(doc.id, doc);
  return doc;
}

/**
 * Persists a deterministic, idempotent grant lifecycle system message inside the
 * existing `support_messages` collection so customers receive updates inside their
 * existing support messaging section without duplicating messages or rolling back
 * committed grant operations.
 */
async function dispatchGrantSupportMessage(
  input: GrantSupportMessageInput,
  deps?: GrantServiceDeps,
  context: string = 'GrantSupport'
): Promise<{ persistedToFirestore: boolean; deduplicated?: boolean; error?: string }> {
  if (
    !input.id?.trim() ||
    !input.userId?.trim() ||
    !input.message?.trim() ||
    !input.referenceId?.trim() ||
    !input.grantId?.trim()
  ) {
    console.warn(`[grantService][${context}] Skipped support message due to missing required fields.`);
    return { persistedToFirestore: false, error: 'MISSING_REQUIRED_SUPPORT_MESSAGE_FIELDS' };
  }

  if (deps?.persistSupportMessage) {
    try {
      return await deps.persistSupportMessage(input);
    } catch (err: any) {
      const msg = err?.message || String(err);
      console.error(`[grantService][${context}] Injected support message failed for ${input.id}:`, msg);
      return { persistedToFirestore: false, error: msg };
    }
  }

  const nowIso = new Date().toISOString();
  const baseDoc: Record<string, any> = {
    id: input.id.trim(),
    userId: input.userId.trim(),
    // Uses sender: 'support' so the existing customer chat renders it on the incoming side,
    // increments unread badges, and allows customer read receipts under existing rules.
    sender: 'support',
    senderId: 'system_monvera_grants',
    senderName: 'MONVERA Digital Banking',
    senderRole: 'SYSTEM',
    ...(input.userAccountNumber?.trim() ? { userAccountNumber: input.userAccountNumber.trim() } : {}),
    message: input.message,
    timestamp: input.timestamp || nowIso,
    status: 'sent',
    syncedAt: nowIso,
    eventType: input.eventType,
    referenceId: input.referenceId.trim(),
    grantId: input.grantId.trim(),
  };

  const isAdminConfigured = deps?.isAdminConfigured || isFirebaseAdminConfigured;
  const fs = deps?.firestore || adminFirestore;

  if (!isAdminConfigured()) {
    const existingMem = db.supportMessages.get(baseDoc.id);
    if (existingMem) {
      reconcileGrantSupportCache(existingMem);
      return { persistedToFirestore: false, deduplicated: true, error: 'FIREBASE_ADMIN_UNCONFIGURED' };
    }
    reconcileGrantSupportCache(baseDoc);
    return { persistedToFirestore: false, error: 'FIREBASE_ADMIN_UNCONFIGURED' };
  }

  if (!fs) {
    return { persistedToFirestore: false, error: 'FIRESTORE_INSTANCE_UNAVAILABLE' };
  }

  try {
    const msgRef = fs.collection(SUPPORT_MESSAGES_COLLECTION).doc(baseDoc.id);
    let storedDoc = baseDoc;
    let deduplicated = false;

    if (typeof fs.runTransaction === 'function') {
      const txResult = await fs.runTransaction(async (tx: any) => {
        const snap = await tx.get(msgRef);
        if (snap.exists) {
          return { existing: snap.data() as Record<string, any>, dedup: true };
        }
        tx.set(msgRef, baseDoc);
        return { existing: baseDoc, dedup: false };
      });
      storedDoc = txResult.existing;
      deduplicated = txResult.dedup;
    } else {
      const snap = await msgRef.get();
      if (snap.exists) {
        storedDoc = snap.data() as Record<string, any>;
        deduplicated = true;
      } else {
        await msgRef.set(baseDoc);
      }
    }

    reconcileGrantSupportCache(storedDoc);
    return { persistedToFirestore: true, deduplicated };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    console.error(`[grantService][${context}] Failed persisting support message ${baseDoc.id}:`, errMsg);
    return { persistedToFirestore: false, error: errMsg };
  }
}

function hasValidRequiredGrantNotificationFields(input: PersistNotificationInput): { ok: boolean; reason?: string } {
  if (typeof input.id !== 'string' || !input.id.trim()) {
    return { ok: false, reason: 'missing notification id' };
  }
  if (typeof input.userId !== 'string' || !input.userId.trim()) {
    return { ok: false, reason: 'missing recipient userId' };
  }
  const eventType = typeof input.metadata?.eventType === 'string' ? input.metadata.eventType : '';
  if (eventType.startsWith('GRANT_')) {
    const refId =
      typeof input.referenceId === 'string' && input.referenceId.trim()
        ? input.referenceId.trim()
        : typeof input.metadata?.referenceNumber === 'string'
        ? input.metadata.referenceNumber.trim()
        : '';
    if (!refId) {
      return { ok: false, reason: `missing reference identifier for ${eventType}` };
    }
    if (eventType === 'GRANT_APPROVED' || eventType === 'GRANT_DISBURSEMENT') {
      const amount = Number(input.metadata?.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return { ok: false, reason: `invalid amount for ${eventType}` };
      }
    }
  }
  return { ok: true };
}

async function dispatchGrantLifecycleNotification(
  input: PersistNotificationInput,
  deps?: GrantServiceDeps,
  context: string = 'GrantLifecycle'
): Promise<{ persistedToFirestore: boolean; error?: string }> {
  const fieldCheck = hasValidRequiredGrantNotificationFields(input);
  if (!fieldCheck.ok) {
    console.warn(
      `[grantService][${context}] Skipped notification due to missing/invalid required fields: ${fieldCheck.reason}`
    );
    return { persistedToFirestore: false, error: 'MISSING_REQUIRED_NOTIFICATION_FIELDS' };
  }
  if (deps?.persistNotificationDetailed) {
    try {
      const res = await deps.persistNotificationDetailed(input);
      if (!res.persistedToFirestore) {
        console.warn(
          `[grantService][${context}] Notification ${input.id} was not persisted to Firestore: ${res.error || 'UNKNOWN_OR_UNCONFIGURED'}`
        );
      }
      return { persistedToFirestore: Boolean(res.persistedToFirestore), error: res.error };
    } catch (err: any) {
      const msg = err?.message || String(err);
      console.error(`[grantService][${context}] Failed persisting notification ${input.id}:`, msg);
      return { persistedToFirestore: false, error: msg };
    }
  }

  if (deps?.persistNotification) {
    try {
      await deps.persistNotification(input);
      return { persistedToFirestore: true };
    } catch (err: any) {
      const msg = err?.message || String(err);
      console.error(`[grantService][${context}] Injected notify failed for ${input.id}:`, msg);
      return { persistedToFirestore: false, error: msg };
    }
  }

  try {
    const detailed = await persistCustomerNotificationDetailed(input, {
      firestore: deps?.firestore,
      isAdminConfigured: deps?.isAdminConfigured,
    });
    if (!detailed.persistedToFirestore && detailed.error) {
      console.error(
        `[grantService][${context}] Notification ${input.id} failed to persist to Firestore: ${detailed.error}`
      );
    }
    return { persistedToFirestore: detailed.persistedToFirestore, error: detailed.error };
  } catch (err: any) {
    const msg = err?.message || String(err);
    console.error(`[grantService][${context}] Notification ${input.id} dispatch error:`, msg);
    return { persistedToFirestore: false, error: msg };
  }
}

function writeCentralAdminAuditEntriesInTransaction(
  transaction: FirebaseFirestore.Transaction,
  fs: Firestore,
  params: {
    grantId: string;
    grantReferenceNumber: string;
    programmeId: string;
    targetUserId: string;
    targetAccountNumber?: string | null;
    adminUid: string;
    adminEmail?: string | null;
    amount?: number | null;
    entries: GrantAuditEntry[];
  }
): void {
  const maskedAcc = maskAccountNumber(params.targetAccountNumber);
  for (const entry of params.entries) {
    const auditDocId = `aud_grant_${params.grantId}_${entry.action}`;
    const auditRef = fs.collection(ADMIN_AUDIT_LOGS_COLLECTION).doc(auditDocId);
    transaction.set(auditRef, {
      id: auditDocId,
      category: 'GRANT_PROGRAMME',
      programmeId: params.programmeId,
      grantId: params.grantId,
      grantReferenceNumber: params.grantReferenceNumber,
      action: entry.action,
      actorUid: params.adminUid,
      actorEmail: params.adminEmail || null,
      actorRole: entry.actorRole,
      adminId: params.adminUid,
      adminName: params.adminEmail || params.adminUid,
      targetUserId: params.targetUserId,
      targetAccountNumber: maskedAcc,
      amount: params.amount ?? null,
      reason: entry.details || entry.action,
      details: entry.details || null,
      result: 'SUCCESS',
      timestamp: entry.timestamp,
    });
  }
}

function getFirestoreInstance(deps?: GrantServiceDeps): Firestore {
  const configured = deps?.isAdminConfigured ? deps.isAdminConfigured() : Boolean(deps?.firestore) || isFirebaseAdminConfigured();
  const fs = deps?.firestore || (configured ? adminFirestore : null);
  if (!configured || !fs) {
    throw makeGrantError(
      'Grant service unavailable: database service is not configured.',
      503,
      'DATABASE_UNCONFIGURED'
    );
  }
  return fs;
}

function buildGrantReferenceNumber(now: Date): string {
  const year = now.getUTCFullYear();
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `MV-GRNT-${year}-${suffix}`;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(2));
}

function normalizeStatus(raw: unknown): GrantApplicationStatus {
  const value = String(raw || '').trim().toUpperCase();
  switch (value) {
    case 'PENDING_REVIEW':
    case 'UNDER_REVIEW':
    case 'APPROVED':
    case 'REJECTED':
    case 'PAYMENT_PROCESSING':
    case 'PAID':
      return value;
    default:
      return 'PENDING_REVIEW';
  }
}

export type GrantEligibilityClassification =
  | 'ACTIVE_PENDING'
  | 'REJECTED'
  | 'APPROVED_UNPAID'
  | 'DISBURSED'
  | 'UNCLASSIFIED';

export function classifyRawGrantStatus(
  rawStatus: unknown,
  record?: { credited?: unknown }
): GrantEligibilityClassification {
  if (record?.credited === true) {
    return 'DISBURSED';
  }
  const value = typeof rawStatus === 'string' ? rawStatus.trim().toUpperCase() : '';
  switch (value) {
    case 'PAID':
    case 'DISBURSED':
      return 'DISBURSED';
    case 'APPROVED':
    case 'PAYMENT_PROCESSING':
      return 'APPROVED_UNPAID';
    case 'PENDING_REVIEW':
    case 'UNDER_REVIEW':
      return 'ACTIVE_PENDING';
    case 'REJECTED':
      return 'REJECTED';
    default:
      return 'UNCLASSIFIED';
  }
}

export function evaluateCustomerGrantEligibility(
  records: Array<Partial<StoredGrantApplicationRecord> & { id?: string }>,
  lockData?: Record<string, unknown> | null
): GrantEligibilityStatus {
  let disbursedMatch: (Partial<StoredGrantApplicationRecord> & { id?: string }) | null = null;
  let approvedMatch: (Partial<StoredGrantApplicationRecord> & { id?: string }) | null = null;
  let activeMatch: (Partial<StoredGrantApplicationRecord> & { id?: string }) | null = null;
  let rejectedCount = 0;
  const unclassifiedRecordIds: string[] = [];

  for (const record of records) {
    const classification = classifyRawGrantStatus(record?.status, record);
    if (classification === 'DISBURSED') {
      if (!disbursedMatch) disbursedMatch = record;
    } else if (classification === 'APPROVED_UNPAID') {
      if (!approvedMatch) approvedMatch = record;
    } else if (classification === 'ACTIVE_PENDING') {
      if (!activeMatch) activeMatch = record;
    } else if (classification === 'REJECTED') {
      rejectedCount += 1;
    } else {
      unclassifiedRecordIds.push(
        typeof record?.id === 'string' && record.id.trim()
          ? record.id.trim()
          : typeof record?.referenceNumber === 'string' && record.referenceNumber.trim()
            ? record.referenceNumber.trim()
            : 'UNKNOWN_ID'
      );
    }
  }

  const lockStatusRaw = typeof lockData?.status === 'string' ? lockData.status.trim().toUpperCase() : '';
  const lockApprovedId =
    typeof lockData?.approvedGrantId === 'string' && lockData.approvedGrantId.trim()
      ? lockData.approvedGrantId.trim()
      : typeof lockData?.lastGrantId === 'string' && lockData.lastGrantId.trim()
        ? lockData.lastGrantId.trim()
        : null;
  const lockApprovedRef =
    typeof lockData?.approvedReferenceNumber === 'string' && lockData.approvedReferenceNumber.trim()
      ? lockData.approvedReferenceNumber.trim()
      : typeof lockData?.referenceNumber === 'string' && lockData.referenceNumber.trim()
        ? lockData.referenceNumber.trim()
        : null;

  if (
    disbursedMatch ||
    lockData?.hasPaidGrant === true ||
    lockStatusRaw === 'PAID' ||
    lockStatusRaw === 'DISBURSED'
  ) {
    const blockingRef = disbursedMatch?.referenceNumber || lockApprovedRef || null;
    const blockingId = disbursedMatch?.id || lockApprovedId || null;
    const refLabel = blockingRef ? ` (${blockingRef})` : '';
    return {
      canApply: false,
      reasonCode: 'ALREADY_PAID',
      permanentlyIneligible: true,
      message: `You have already received grant approval and disbursement${refLabel} under this programme and are not eligible to submit another grant application.`,
      blockingApplicationId: blockingId,
      blockingReferenceNumber: blockingRef,
      rejectedCount,
      unclassifiedRecordIds,
    };
  }

  if (
    approvedMatch ||
    lockData?.hasApprovedGrant === true ||
    lockStatusRaw === 'APPROVED' ||
    lockStatusRaw === 'PAYMENT_PROCESSING'
  ) {
    const blockingRef = approvedMatch?.referenceNumber || lockApprovedRef || null;
    const blockingId = approvedMatch?.id || lockApprovedId || null;
    const refLabel = blockingRef ? ` (${blockingRef})` : '';
    return {
      canApply: false,
      reasonCode: 'ALREADY_APPROVED',
      permanentlyIneligible: true,
      message: `You have already received grant approval${refLabel} under this programme and are not eligible to submit another grant application.`,
      blockingApplicationId: blockingId,
      blockingReferenceNumber: blockingRef,
      rejectedCount,
      unclassifiedRecordIds,
    };
  }

  if (activeMatch || lockData?.active === true) {
    const blockingRef =
      activeMatch?.referenceNumber ||
      (typeof lockData?.referenceNumber === 'string' && lockData.referenceNumber.trim()
        ? lockData.referenceNumber.trim()
        : null);
    const blockingId =
      activeMatch?.id ||
      (typeof lockData?.activeGrantId === 'string' && lockData.activeGrantId.trim()
        ? lockData.activeGrantId.trim()
        : null);
    const refLabel = blockingRef || blockingId || 'in review';
    return {
      canApply: false,
      reasonCode: 'ACTIVE_APPLICATION',
      permanentlyIneligible: false,
      message: `You already have an active grant application (${refLabel}). Multiple simultaneous active applications are not permitted.`,
      blockingApplicationId: blockingId,
      blockingReferenceNumber: blockingRef,
      rejectedCount,
      unclassifiedRecordIds,
    };
  }

  return {
    canApply: true,
    reasonCode: rejectedCount > 0 ? 'ELIGIBLE_AFTER_REJECTION' : 'ELIGIBLE',
    permanentlyIneligible: false,
    message: null,
    blockingApplicationId: null,
    blockingReferenceNumber: null,
    rejectedCount,
    unclassifiedRecordIds,
  };
}

export function toCustomerGrantView(record: StoredGrantApplicationRecord): GrantApplicationCustomerView {
  const isFundedHold = record.status === 'APPROVED' && record.paymentStatus === 'AWAITING_FUNDING';
  return {
    id: record.id,
    referenceNumber: record.referenceNumber,
    programmeId: record.programmeId,
    userId: record.userId,
    permanentAccountNumber: record.permanentAccountNumber,
    fullLegalName: record.fullLegalName,
    country: record.country,
    countryCode: record.countryCode,
    email: record.email,
    phone: record.phone,
    residentialAddress: record.residentialAddress,
    requestedAmount: record.requestedAmount,
    approvedAmount: record.approvedAmount ?? null,
    currency: 'USD',
    purpose: record.purpose,
    explanation: record.explanation,
    hasSupportedDebitCard: Boolean(record.hasSupportedDebitCard),
    debitCardNetwork: record.debitCardNetwork,
    declarationsAccepted: Boolean(record.declarationsAccepted),
    consentAccepted: Boolean(record.consentAccepted),
    internationalComplianceAcknowledged: Boolean(record.internationalComplianceAcknowledged),
    status: record.status,
    paymentStatus: record.paymentStatus,
    paymentReference: record.paymentReference ?? null,
    credited: Boolean(record.credited),
    creditedAmount: record.creditedAmount ?? null,
    creditedTransactionId: record.creditedTransactionId ?? null,
    paidAt: record.paidAt ?? null,
    rejectionReason: record.status === 'REJECTED' ? (record.rejectionReason || null) : null,
    reviewNotesCustomerVisible: null,
    creditHoldNotice: isFundedHold
      ? 'Your grant application has been approved. Disbursement to your Monvera account is pending verified funding authorization and payment settlement.'
      : null,
    submittedAt: record.submittedAt,
    reviewedAt: record.reviewedAt ?? null,
    approvedAt: record.approvedAt ?? null,
    rejectedAt: record.rejectedAt ?? null,
    updatedAt: record.updatedAt,
  };
}

export function toAdminGrantView(
  record: StoredGrantApplicationRecord,
  applicantUsername?: string | null
): GrantApplicationAdminView {
  return {
    ...toCustomerGrantView(record),
    applicantUsername:
      typeof applicantUsername === 'string' && applicantUsername.trim()
        ? applicantUsername.trim().replace(/^@/, '')
        : null,
    reviewNotes: record.reviewNotes ?? null,
    reviewedByUid: record.reviewedByUid ?? null,
    reviewedByEmail: record.reviewedByEmail ?? null,
    creditHoldReason: record.creditHoldReason ?? null,
    fundingReserveId: record.fundingReserveId ?? null,
    auditTrail: Array.isArray(record.auditTrail) ? record.auditTrail : [],
  };
}

export function computeAdminSummaryCounts(records: GrantApplicationAdminView[]): GrantAdminSummaryCounts {
  return {
    total: records.length,
    pendingReview: records.filter((r) => r.status === 'PENDING_REVIEW').length,
    underReview: records.filter((r) => r.status === 'UNDER_REVIEW').length,
    approved: records.filter((r) => r.status === 'APPROVED').length,
    rejected: records.filter((r) => r.status === 'REJECTED').length,
    paymentProcessing: records.filter((r) => r.status === 'PAYMENT_PROCESSING').length,
    paid: records.filter((r) => r.status === 'PAID').length,
  };
}

function validateSubmissionInput(rawBody: unknown): CreateGrantApplicationPayload & { countryCode: string } {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw makeGrantError('Grant application payload is required.', 400, 'INVALID_PAYLOAD');
  }
  scanPayloadForForbiddenSensitiveInput(rawBody);

  const body = rawBody as Record<string, unknown>;
  const fullLegalName = typeof body.fullLegalName === 'string' ? body.fullLegalName.trim() : '';
  const countryRaw = typeof body.country === 'string' ? body.country.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const residentialAddress = typeof body.residentialAddress === 'string' ? body.residentialAddress.trim() : '';
  const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
  const explanation = typeof body.explanation === 'string' ? body.explanation.trim() : '';
  const debitCardNetworkRaw = typeof body.debitCardNetwork === 'string' ? body.debitCardNetwork.trim().toUpperCase() : '';
  const requestedAmountNum = Number(body.requestedAmount);

  if (fullLegalName.length < 2 || fullLegalName.length > 120) {
    throw makeGrantError('Please provide your full legal name (2 to 120 characters).', 400, 'INVALID_FULL_NAME');
  }

  const matchedCountry = matchCountryNameOrCode(countryRaw);
  if (!matchedCountry) {
    throw makeGrantError('Please select a valid country or territory from the supported list.', 400, 'INVALID_COUNTRY');
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    throw makeGrantError('Please provide a valid email address.', 400, 'INVALID_EMAIL');
  }

  const phoneDigits = phone.replace(/[^0-9]/g, '');
  if (phone.length < 7 || phone.length > 32 || phoneDigits.length < 7) {
    throw makeGrantError('Please provide a valid contact phone number.', 400, 'INVALID_PHONE');
  }

  if (residentialAddress.length < 5 || residentialAddress.length > 240) {
    throw makeGrantError('Please provide your residential address (at least 5 characters).', 400, 'INVALID_ADDRESS');
  }

  if (!Number.isFinite(requestedAmountNum)) {
    throw makeGrantError('Requested grant amount must be a valid USD amount.', 400, 'INVALID_AMOUNT');
  }

  const requestedAmount = roundUsd(requestedAmountNum);
  if (
    requestedAmount < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
    requestedAmount > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd
  ) {
    throw makeGrantError(
      `Requested grant amount must be between $${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')} and $${MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD.`,
      400,
      'AMOUNT_OUT_OF_RANGE'
    );
  }

  if (purpose.length < 3 || purpose.length > 140) {
    throw makeGrantError('Please specify the purpose of your grant request (3 to 140 characters).', 400, 'INVALID_PURPOSE');
  }

  if (explanation.length < 20 || explanation.length > 2500) {
    throw makeGrantError(
      'Please provide a clear explanation of at least 20 characters describing why you are applying.',
      400,
      'INVALID_EXPLANATION'
    );
  }

  if (body.hasSupportedDebitCard !== true) {
    throw makeGrantError(
      'You must confirm that you hold or have access to an active supported debit card for programme eligibility.',
      400,
      'DEBIT_CARD_ELIGIBILITY_REQUIRED'
    );
  }

  const allowedNetworks: GrantDebitCardNetwork[] = [
    'VISA',
    'MASTERCARD',
    'AMEX',
    'DISCOVER',
    'UNIONPAY',
    'OTHER_SUPPORTED',
  ];
  if (!allowedNetworks.includes(debitCardNetworkRaw as GrantDebitCardNetwork)) {
    throw makeGrantError('Please select a valid supported debit card network (e.g., Visa, Mastercard, American Express, Discover, UnionPay, or Other Supported Network).', 400, 'INVALID_CARD_NETWORK');
  }

  if (body.declarationsAccepted !== true) {
    throw makeGrantError('Please accept the programme eligibility declarations before submitting.', 400, 'DECLARATIONS_REQUIRED');
  }

  if (body.consentAccepted !== true) {
    throw makeGrantError('Please accept the programme review and data consent terms before submitting.', 400, 'CONSENT_REQUIRED');
  }

  if (body.internationalComplianceAcknowledged !== true) {
    throw makeGrantError(
      'Please acknowledge the international eligibility, verification, and funding terms before submitting.',
      400,
      'COMPLIANCE_ACK_REQUIRED'
    );
  }

  return {
    fullLegalName,
    country: matchedCountry.name,
    countryCode: matchedCountry.code,
    email,
    phone,
    residentialAddress,
    requestedAmount,
    purpose,
    explanation,
    hasSupportedDebitCard: true,
    debitCardNetwork: debitCardNetworkRaw as GrantDebitCardNetwork,
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
  };
}

function buildDefaultAccounts(
  userId: string,
  checking: number,
  savings: number,
  userAcc: string
): BankAccount[] {
  const cleanAcc = sanitizeAccountNumber(userAcc) || '1000000000';
  return [
    {
      id: `acc_chk_${userId}`,
      userId,
      type: 'CHECKING',
      accountNumber: cleanAcc,
      routingNumber: '021000021',
      currency: 'USD',
      balance: checking,
      availableBalance: checking,
      investedBalance: 0,
      pendingBalance: 0,
      interestRateAPY: 1.25,
      status: 'ACTIVE',
      nickname: 'Monvera Premier Checking',
    },
    {
      id: `acc_sav_${userId}`,
      userId,
      type: 'SAVINGS',
      accountNumber: cleanAcc.length >= 7 ? `10${cleanAcc.slice(2, -3)}991` : '1000000991',
      routingNumber: '021000021',
      currency: 'USD',
      balance: savings,
      availableBalance: savings,
      investedBalance: 0,
      pendingBalance: 0,
      interestRateAPY: 4.85,
      status: 'ACTIVE',
      nickname: 'Monvera High-Yield Treasury',
    },
  ];
}

function formatSafeOutboxAccountLabel(accountNumber?: string | null, label?: string | null): string {
  const masked = maskAccountNumber(accountNumber);
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 36) : '';
  return cleanLabel ? `${cleanLabel} (${masked})` : masked;
}

function hasCreditedGrantEntry(creditedGrants: unknown, grantId: string): boolean {
  if (!grantId) return false;
  if (Array.isArray(creditedGrants)) {
    return creditedGrants.includes(grantId);
  }
  if (creditedGrants && typeof creditedGrants === 'object') {
    const map = creditedGrants as Record<string, unknown>;
    return Object.prototype.hasOwnProperty.call(map, grantId) && Boolean(map[grantId]);
  }
  return false;
}

function appendCreditedGrantEntry(
  creditedGrants: unknown,
  grantId: string
): string[] | Record<string, boolean> {
  if (Array.isArray(creditedGrants)) {
    const next = [...creditedGrants];
    if (!next.includes(grantId)) {
      next.push(grantId);
    }
    return next;
  }
  if (creditedGrants && typeof creditedGrants === 'object') {
    const next: Record<string, boolean> = {};
    for (const [key, val] of Object.entries(creditedGrants as Record<string, unknown>)) {
      if (val) next[key] = true;
    }
    next[grantId] = true;
    return next;
  }
  return [grantId];
}

function assertFiniteBalanceMetrics(metrics: BalanceMetrics): void {
  const fields: Array<[string, number]> = [
    ['checkingBalance', metrics.checkingBalance],
    ['savingsBalance', metrics.savingsBalance],
    ['investedBalance', metrics.investedBalance],
    ['accruedEarnings', metrics.accruedEarnings],
    ['availableBalance', metrics.availableBalance],
    ['pendingBalance', metrics.pendingBalance],
    ['totalBalance', metrics.totalBalance],
  ];
  for (const [name, value] of fields) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw makeGrantError(
        `Customer account balance field "${name}" is corrupted or non-numeric. Manual reconciliation is required before disbursing this grant.`,
        409,
        'ACCOUNT_BALANCE_CORRUPT'
      );
    }
  }
}

export async function createGrantApplication(
  params: {
    authenticatedUid: string;
    authenticatedEmail?: string;
    payload: unknown;
  },
  deps?: GrantServiceDeps
): Promise<GrantApplicationCustomerView> {
  const { authenticatedUid, payload } = params;
  if (!authenticatedUid || !authenticatedUid.trim()) {
    throw makeGrantError('Authenticated Monvera customer session is required.', 401, 'UNAUTHORIZED');
  }

  const fs = getFirestoreInstance(deps);
  const nowDate = deps?.now ? deps.now() : new Date();
  const nowIso = nowDate.toISOString();
  const validated = validateSubmissionInput(payload);

  const lockRef = fs.collection(GRANT_ACTIVE_LOCKS_COLLECTION).doc(authenticatedUid);
  const userRef = fs.collection('users').doc(authenticatedUid);
  const existingAppsQuery = fs.collection(GRANT_COLLECTION).where('userId', '==', authenticatedUid);

  const grantId = `grnt_${crypto.randomUUID()}`;
  const referenceNumber = buildGrantReferenceNumber(nowDate);
  const grantRef = fs.collection(GRANT_COLLECTION).doc(grantId);

  const prepareOutboxFn = deps?.prepareOutboxBatch || prepareNotificationOutboxBatch;
  const writeOutboxFn = deps?.writeOutboxBatch || writePreparedNotificationOutboxBatchInTransaction;
  let submittedOutboxWrite: WrittenOutboxBatchResult | null = null;

  const createdRecord = await fs.runTransaction(async (transaction) => {
    submittedOutboxWrite = null;

    // READ PHASE ONLY
    const [lockSnap, userSnap, existingAppsSnap] = await Promise.all([
      transaction.get(lockRef),
      transaction.get(userRef),
      transaction.get(existingAppsQuery),
    ]);

    const lockData = lockSnap.exists ? ((lockSnap.data() || {}) as Record<string, unknown>) : null;
    const existingRecords = existingAppsSnap.docs.map((docSnap) => ({
      ...(docSnap.data() as StoredGrantApplicationRecord),
      id: docSnap.id,
    }));

    const eligibility = evaluateCustomerGrantEligibility(existingRecords, lockData);

    if (eligibility.unclassifiedRecordIds.length > 0) {
      console.warn(
        `[grantService][Eligibility] Unclassified historical grant record(s) found for user ${authenticatedUid}: ${eligibility.unclassifiedRecordIds.join(', ')}. These records were left unchanged and flagged for review.`
      );
    }

    if (!eligibility.canApply) {
      if (eligibility.reasonCode === 'ALREADY_PAID') {
        throw makeGrantError(
          eligibility.message ||
            'You have already received grant approval and disbursement under this programme and are not eligible to submit another grant application.',
          409,
          'PROGRAMME_GRANT_ALREADY_PAID'
        );
      }
      if (eligibility.reasonCode === 'ALREADY_APPROVED') {
        throw makeGrantError(
          eligibility.message ||
            'You have already received grant approval under this programme and are not eligible to submit another grant application.',
          409,
          'PROGRAMME_GRANT_ALREADY_APPROVED'
        );
      }
      throw makeGrantError(
        eligibility.message ||
          'You already have an active grant application. Multiple simultaneous active applications are not permitted.',
        409,
        'DUPLICATE_ACTIVE_APPLICATION'
      );
    }

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const permanentAccountNumber =
      sanitizeAccountNumber(userData.permanentAccountNumber || userData.accountNumber) || '1000000000';

    const fallbackUserName = resolveGrantNotificationRecipientName(
      typeof userData.kycFullName === 'string' ? userData.kycFullName : null,
      typeof userData.fullName === 'string'
        ? userData.fullName
        : `${typeof userData.firstName === 'string' ? userData.firstName : ''} ${
            typeof userData.lastName === 'string' ? userData.lastName : ''
          }`.trim()
    );
    const submittedRecipientName = resolveGrantNotificationRecipientName(
      validated.fullLegalName,
      fallbackUserName
    );
    const submittedMessage = buildGrantReceivedMessage({
      recipientName: submittedRecipientName,
      referenceNumber,
      requestedAmount: validated.requestedAmount,
      currency: 'USD',
    });

    let submittedOutboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
      readyItems: [],
      invalidItems: [],
    };
    try {
      submittedOutboxBatch = await prepareOutboxFn(transaction, fs, [
        {
          userId: authenticatedUid,
          transactionId: grantId,
          referenceNumber,
          eventKey: `${grantId}:SUBMITTED`,
          lifecycleStage: 'SUBMITTED',
          dispatchType: 'SYSTEM',
          category: 'SYSTEM',
          nowIso,
          payload: {
            title: 'Grant Application Received — Monvera',
            body: submittedMessage,
            description: `Monvera Grant Application Submitted (${referenceNumber})`,
            direction: 'INFO',
            actionUrl: '/dashboard?view=grants',
            amount: validated.requestedAmount,
            currency: 'USD',
            recipientName: submittedRecipientName || undefined,
            accountMasked: formatSafeOutboxAccountLabel(permanentAccountNumber, 'Checking'),
          },
        },
      ]);
    } catch (outboxPrepErr: any) {
      console.warn(
        `[Outbox][GrantSubmitted] Failed to prepare notification outbox batch for ${grantId}:`,
        outboxPrepErr?.message || outboxPrepErr
      );
    }

    const newRecord: StoredGrantApplicationRecord = {
      id: grantId,
      referenceNumber,
      programmeId: MONVERA_GRANT_PROGRAMME_CONFIG.programmeId,
      userId: authenticatedUid,
      permanentAccountNumber,
      fullLegalName: validated.fullLegalName,
      country: validated.country,
      countryCode: validated.countryCode,
      email: validated.email,
      phone: validated.phone,
      residentialAddress: validated.residentialAddress,
      requestedAmount: validated.requestedAmount,
      approvedAmount: null,
      currency: 'USD',
      purpose: validated.purpose,
      explanation: validated.explanation,
      hasSupportedDebitCard: validated.hasSupportedDebitCard,
      debitCardNetwork: validated.debitCardNetwork,
      declarationsAccepted: validated.declarationsAccepted,
      consentAccepted: validated.consentAccepted,
      internationalComplianceAcknowledged: validated.internationalComplianceAcknowledged,
      status: 'PENDING_REVIEW',
      paymentStatus: 'NOT_INITIATED',
      paymentReference: null,
      credited: false,
      creditedAmount: null,
      creditedTransactionId: null,
      paidAt: null,
      rejectionReason: null,
      reviewNotes: null,
      reviewedByUid: null,
      reviewedByEmail: null,
      reviewedAt: null,
      approvedAt: null,
      rejectedAt: null,
      creditHoldReason: null,
      fundingReserveId: null,
      auditTrail: [
        {
          action: 'APPLICATION_SUBMITTED',
          actorUid: authenticatedUid,
          actorRole: 'customer',
          timestamp: nowIso,
          details: `Submitted ${referenceNumber} requesting $${validated.requestedAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD.`,
        },
      ],
      submittedAt: nowIso,
      updatedAt: nowIso,
    };

    // WRITE PHASE ONLY
    transaction.set(grantRef, newRecord);
    transaction.set(
      lockRef,
      {
        userId: authenticatedUid,
        active: true,
        activeGrantId: grantId,
        referenceNumber,
        status: 'PENDING_REVIEW',
        hasApprovedGrant: false,
        hasPaidGrant: false,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    try {
      submittedOutboxWrite = writeOutboxFn(transaction, submittedOutboxBatch);
    } catch (outboxWriteErr: any) {
      console.warn(
        `[Outbox][GrantSubmitted] Failed to enqueue notification outbox batch for ${grantId}:`,
        outboxWriteErr?.message || outboxWriteErr
      );
      submittedOutboxWrite = null;
    }

    return newRecord;
  });

  reportOutboxPreparationIssues('GrantSubmitted', createdRecord.id, submittedOutboxWrite);
  await dispatchGrantLifecycleNotification(
    {
      id: `notif_grant_submitted_${createdRecord.id}`,
      userId: createdRecord.userId,
      title: 'Grant Application Received',
      message: buildGrantReceivedMessage({
        recipientName: createdRecord.fullLegalName,
        referenceNumber: createdRecord.referenceNumber,
        requestedAmount: createdRecord.requestedAmount,
        currency: createdRecord.currency,
      }),
      type: 'SYSTEM',
      severity: 'info',
      createdAt: nowIso,
      referenceId: createdRecord.referenceNumber,
      actionView: 'grants',
      actionRecordId: createdRecord.id,
      metadata: {
        category: 'SYSTEM',
        eventType: 'GRANT_APPLICATION_SUBMITTED',
        customerName: createdRecord.fullLegalName,
        accountNumberMasked: maskAccountNumber(createdRecord.permanentAccountNumber),
        amount: createdRecord.requestedAmount,
        currency: createdRecord.currency,
        status: 'PENDING_REVIEW',
        referenceNumber: createdRecord.referenceNumber,
        date: nowIso,
      },
    },
    deps,
    'GrantSubmitted'
  );
  await dispatchGrantSupportMessage(
    {
      id: `msg_grant_submitted_${createdRecord.id}`,
      userId: createdRecord.userId,
      message: buildGrantSubmittedSupportMessage({
        recipientName: createdRecord.fullLegalName,
        referenceNumber: createdRecord.referenceNumber,
        requestedAmount: createdRecord.requestedAmount,
        currency: createdRecord.currency,
      }),
      timestamp: nowIso,
      eventType: 'GRANT_APPLICATION_SUBMITTED',
      referenceId: createdRecord.referenceNumber,
      grantId: createdRecord.id,
      userAccountNumber: createdRecord.permanentAccountNumber,
    },
    deps,
    'GrantSubmitted'
  );

  return toCustomerGrantView(createdRecord);
}

export async function listCustomerGrantApplications(
  authenticatedUid: string,
  deps?: GrantServiceDeps
): Promise<GrantApplicationCustomerView[]> {
  if (!authenticatedUid || !authenticatedUid.trim()) {
    throw makeGrantError('Authenticated Monvera customer session is required.', 401, 'UNAUTHORIZED');
  }
  const fs = getFirestoreInstance(deps);
  const snap = await fs.collection(GRANT_COLLECTION).where('userId', '==', authenticatedUid).get();

  const records = snap.docs.map((d) => ({
    ...(d.data() as StoredGrantApplicationRecord),
    id: d.id,
  }));

  records.sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());
  return records.map(toCustomerGrantView);
}

export async function getCustomerGrantApplicationsWithEligibility(
  authenticatedUid: string,
  deps?: GrantServiceDeps
): Promise<{
  applications: GrantApplicationCustomerView[];
  eligibility: GrantEligibilityStatus;
}> {
  if (!authenticatedUid || !authenticatedUid.trim()) {
    throw makeGrantError('Authenticated Monvera customer session is required.', 401, 'UNAUTHORIZED');
  }
  const fs = getFirestoreInstance(deps);
  const [snap, lockSnap] = await Promise.all([
    fs.collection(GRANT_COLLECTION).where('userId', '==', authenticatedUid).get(),
    fs.collection(GRANT_ACTIVE_LOCKS_COLLECTION).doc(authenticatedUid).get(),
  ]);

  const records = snap.docs.map((d) => ({
    ...(d.data() as StoredGrantApplicationRecord),
    id: d.id,
  }));
  records.sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());

  const lockData = lockSnap.exists ? ((lockSnap.data() || {}) as Record<string, unknown>) : null;
  const eligibility = evaluateCustomerGrantEligibility(records, lockData);
  if (eligibility.unclassifiedRecordIds.length > 0) {
    console.warn(
      `[grantService][Eligibility] Unclassified historical grant record(s) found for user ${authenticatedUid}: ${eligibility.unclassifiedRecordIds.join(', ')}. These records were left unchanged and flagged for review.`
    );
  }

  return {
    applications: records.map(toCustomerGrantView),
    eligibility,
  };
}

export async function getCustomerGrantApplicationById(
  authenticatedUid: string,
  grantId: string,
  deps?: GrantServiceDeps
): Promise<GrantApplicationCustomerView> {
  if (!authenticatedUid || !authenticatedUid.trim()) {
    throw makeGrantError('Authenticated Monvera customer session is required.', 401, 'UNAUTHORIZED');
  }
  const validatedGrantId = validateGrantId(grantId);

  const fs = getFirestoreInstance(deps);
  const docSnap = await fs.collection(GRANT_COLLECTION).doc(validatedGrantId).get();
  if (!docSnap.exists) {
    throw makeGrantError('Grant application not found.', 404, 'GRANT_NOT_FOUND');
  }

  const record = { ...(docSnap.data() as StoredGrantApplicationRecord), id: docSnap.id };
  if (record.userId !== authenticatedUid) {
    throw makeGrantError('You are not authorized to access this grant application.', 403, 'FORBIDDEN');
  }

  return toCustomerGrantView(record);
}

const FUNDING_REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9\-_/.:]{2,99}$/;

function normalizeFundingReference(raw: unknown): string {
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!value || value.length < 3 || value.length > 100 || !FUNDING_REFERENCE_PATTERN.test(value)) {
    throw makeGrantError(
      'A valid unique treasury or settlement funding reference (3 to 100 characters, letters/numbers/-_/.:) is required.',
      400,
      'INVALID_FUNDING_REFERENCE'
    );
  }
  return value;
}

function buildReserveDepositLedgerDocId(normalizedRef: string): string {
  const hash = crypto.createHash('sha256').update(normalizedRef).digest('hex').slice(0, 32);
  return `grl_dep_${hash}`;
}

function writeReserveAuditLogInTransaction(
  transaction: FirebaseFirestore.Transaction,
  fs: Firestore,
  params: {
    auditDocId: string;
    action: GrantReserveLedgerAction;
    adminUid: string;
    adminEmail?: string | null;
    amount: number;
    fundingSource: string | null;
    fundingReference: string | null;
    notes: string;
    timestamp: string;
  }
): void {
  const auditRef = fs.collection(ADMIN_AUDIT_LOGS_COLLECTION).doc(params.auditDocId);
  transaction.set(auditRef, {
    id: params.auditDocId,
    category: 'GRANT_FUNDING_RESERVE',
    programmeId: MONVERA_GRANT_PROGRAMME_CONFIG.programmeId,
    reserveId: DEFAULT_GRANT_RESERVE_ID,
    action: params.action,
    actorUid: params.adminUid,
    actorEmail: params.adminEmail || null,
    actorRole: 'admin',
    adminId: params.adminUid,
    adminName: params.adminEmail || params.adminUid,
    amount: params.amount,
    fundingSource: params.fundingSource,
    fundingReference: params.fundingReference,
    reason: params.notes || params.action,
    details: params.notes || null,
    result: 'SUCCESS',
    timestamp: params.timestamp,
  });
}

function formatReserveSummary(reserveId: string, data: Record<string, unknown> | null): GrantFundingReserveSummary {
  if (!data) {
    return {
      reserveId,
      fundingAuthorized: false,
      verifiedFundingSource: null,
      availableBalance: 0,
      currency: 'USD',
      updatedAt: null,
      latestFundingReference: null,
      authorizedByUid: null,
      authorizedByEmail: null,
      authorizedAt: null,
      revokedByUid: null,
      revokedByEmail: null,
      revokedAt: null,
      totalDeposited: 0,
      totalDisbursed: 0,
    };
  }
  const balance = Number(data.availableBalance ?? 0);
  const totalDeposited = Number(data.totalDeposited ?? 0);
  const totalDisbursed = Number(data.totalDisbursed ?? 0);
  return {
    reserveId,
    fundingAuthorized: Boolean(data.fundingAuthorized === true),
    verifiedFundingSource:
      typeof data.verifiedFundingSource === 'string' && data.verifiedFundingSource.trim()
        ? data.verifiedFundingSource.trim()
        : null,
    availableBalance: Number.isFinite(balance) && balance > 0 ? roundUsd(balance) : 0,
    currency: 'USD',
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
    latestFundingReference:
      typeof data.latestFundingReference === 'string' && data.latestFundingReference.trim()
        ? data.latestFundingReference.trim()
        : null,
    authorizedByUid: typeof data.authorizedByUid === 'string' ? data.authorizedByUid : null,
    authorizedByEmail: typeof data.authorizedByEmail === 'string' ? data.authorizedByEmail : null,
    authorizedAt: typeof data.authorizedAt === 'string' ? data.authorizedAt : null,
    revokedByUid: typeof data.revokedByUid === 'string' ? data.revokedByUid : null,
    revokedByEmail: typeof data.revokedByEmail === 'string' ? data.revokedByEmail : null,
    revokedAt: typeof data.revokedAt === 'string' ? data.revokedAt : null,
    totalDeposited: Number.isFinite(totalDeposited) && totalDeposited > 0 ? roundUsd(totalDeposited) : 0,
    totalDisbursed: Number.isFinite(totalDisbursed) && totalDisbursed > 0 ? roundUsd(totalDisbursed) : 0,
  };
}

export async function getGrantFundingReserveSummary(
  deps?: GrantServiceDeps
): Promise<GrantFundingReserveSummary> {
  const fs = getFirestoreInstance(deps);
  const snap = await fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID).get();
  if (!snap.exists) {
    return formatReserveSummary(DEFAULT_GRANT_RESERVE_ID, null);
  }
  return formatReserveSummary(snap.id, (snap.data() || {}) as Record<string, unknown>);
}

function isMissingCompositeIndexError(err: any): boolean {
  const code = err?.code;
  const msg = String(err?.message || '').toLowerCase();
  return code === 9 || code === 'failed-precondition' || msg.includes('requires an index') || msg.includes('failed_precondition');
}

export async function getGrantFundingReserveLedger(
  deps?: GrantServiceDeps,
  maxEntries: number = 50
): Promise<GrantReserveLedgerEntry[]> {
  const fs = getFirestoreInstance(deps);
  const boundedLimit = Math.max(1, Math.min(200, Math.floor(Number(maxEntries)) || 50));
  const colRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION) as any;

  let docs: Array<{ id: string; data: () => Record<string, unknown> | undefined }> = [];
  let usedBoundedQuery = false;

  if (
    typeof colRef.where === 'function' &&
    typeof colRef.where('reserveId', '==', DEFAULT_GRANT_RESERVE_ID)?.orderBy === 'function'
  ) {
    try {
      const q = colRef
        .where('reserveId', '==', DEFAULT_GRANT_RESERVE_ID)
        .orderBy('timestamp', 'desc');
      const limitedQ = typeof q.limit === 'function' ? q.limit(boundedLimit) : q;
      const snap = await limitedQ.get();
      docs = snap.docs || [];
      usedBoundedQuery = true;
    } catch (err: any) {
      if (!isMissingCompositeIndexError(err)) throw err;
      console.warn(
        '[grantService][getGrantFundingReserveLedger] Missing composite index (reserveId ASC, timestamp DESC); falling back to bounded reserveId query.'
      );
    }
  }

  if (!usedBoundedQuery) {
    // Full reserve-scoped scan during missing-index fallback so >500 entries never silently omit newer records before sorting
    if (typeof colRef.where === 'function') {
      const baseQ = colRef.where('reserveId', '==', DEFAULT_GRANT_RESERVE_ID);
      const snap = await baseQ.get();
      docs = snap.docs || [];
    } else {
      const snap = await colRef.get();
      docs = snap.docs || [];
    }
  }

  const entries: GrantReserveLedgerEntry[] = docs
    .map((d) => {
      const data = (d.data() || {}) as Record<string, unknown>;
      return {
        id: d.id,
        reserveId: typeof data.reserveId === 'string' ? data.reserveId : DEFAULT_GRANT_RESERVE_ID,
        action: (typeof data.action === 'string' ? data.action : 'RESERVE_DEPOSIT') as GrantReserveLedgerAction,
        amount: Number.isFinite(Number(data.amount)) ? roundUsd(Number(data.amount)) : 0,
        balanceAfter: Number.isFinite(Number(data.balanceAfter)) ? roundUsd(Number(data.balanceAfter)) : 0,
        currency: 'USD' as const,
        fundingSource: typeof data.fundingSource === 'string' && data.fundingSource.trim() ? data.fundingSource.trim() : null,
        fundingReference: typeof data.fundingReference === 'string' && data.fundingReference.trim() ? data.fundingReference.trim() : null,
        fundingAuthorized: Boolean(data.fundingAuthorized === true),
        actorUid: typeof data.actorUid === 'string' ? data.actorUid : '',
        actorEmail: typeof data.actorEmail === 'string' ? data.actorEmail : null,
        notes: typeof data.notes === 'string' ? data.notes : null,
        timestamp: typeof data.timestamp === 'string' ? data.timestamp : '',
      };
    })
    .filter((entry) => entry.reserveId === DEFAULT_GRANT_RESERVE_ID)
    .sort((a, b) => {
      const diff = new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime();
      if (diff !== 0) return diff;
      // Match Firestore UTF-8/ASCII __name__ DESC tie-breaker order
      if (a.id === b.id) return 0;
      return a.id < b.id ? 1 : -1;
    });

  return entries.slice(0, boundedLimit);
}

export async function provisionGrantFundingReserve(
  params: {
    adminUid: string;
    adminEmail?: string;
    payload: AdminGrantReserveProvisionPayload;
  },
  deps?: GrantServiceDeps
): Promise<{
  fundingReserve: GrantFundingReserveSummary;
  ledgerEntry: GrantReserveLedgerEntry;
  message: string;
}> {
  const { adminUid, adminEmail = '', payload } = params;
  if (!adminUid || !adminUid.trim()) {
    throw makeGrantError('Verified administrator identity is required.', 403, 'FORBIDDEN');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw makeGrantError('Funding reserve action payload is required.', 400, 'INVALID_PAYLOAD');
  }

  const mode = String(payload.mode || '').trim().toUpperCase();
  if (mode !== 'DEPOSIT' && mode !== 'AUTHORIZE' && mode !== 'REVOKE') {
    throw makeGrantError('Reserve action mode must be DEPOSIT, AUTHORIZE, or REVOKE.', 400, 'INVALID_RESERVE_MODE');
  }

  const notes = typeof payload.notes === 'string' ? payload.notes.trim().slice(0, 1000) : '';
  const rawSource = typeof payload.verifiedFundingSource === 'string' ? payload.verifiedFundingSource.trim() : '';

  if (mode === 'DEPOSIT') {
    const parsedAmount = Number(payload.amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100000000) {
      throw makeGrantError(
        'Deposit amount must be a valid USD amount greater than $0.00 and not exceeding $100,000,000.00.',
        400,
        'INVALID_RESERVE_AMOUNT'
      );
    }
    const depositAmount = roundUsd(parsedAmount);
    if (depositAmount <= 0) {
      throw makeGrantError('Deposit amount must be at least $0.01 USD.', 400, 'INVALID_RESERVE_AMOUNT');
    }
    if (rawSource.length < 3 || rawSource.length > 160) {
      throw makeGrantError(
        'A genuine verified funding source description (3 to 160 characters) is required.',
        400,
        'FUNDING_SOURCE_REQUIRED'
      );
    }
    const normalizedRef = normalizeFundingReference(payload.fundingReference);
    if (payload.authorizeUsage === true && payload.confirmExplicitAuthorization !== true) {
      throw makeGrantError(
        'Explicit authorization confirmation is required before enabling grant reserve disbursements.',
        400,
        'EXPLICIT_AUTHORIZATION_REQUIRED'
      );
    }

    const fs = getFirestoreInstance(deps);
    const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
    const reserveRef = fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID);
    const ledgerDocId = buildReserveDepositLedgerDocId(normalizedRef);
    const ledgerRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION).doc(ledgerDocId);

    const txResult = await fs.runTransaction(async (transaction) => {
      const [reserveSnap, ledgerSnap] = await Promise.all([
        transaction.get(reserveRef),
        transaction.get(ledgerRef),
      ]);

      if (ledgerSnap.exists) {
        throw makeGrantError(
          `Funding reference "${normalizedRef}" has already been recorded. Duplicate reserve deposits are blocked.`,
          409,
          'DUPLICATE_FUNDING_REFERENCE'
        );
      }

      const existingData = reserveSnap.exists ? ((reserveSnap.data() || {}) as Record<string, unknown>) : null;
      const prevAvailable = Number(existingData?.availableBalance ?? 0);
      const safePrevAvailable = Number.isFinite(prevAvailable) && prevAvailable > 0 ? prevAvailable : 0;
      const prevTotalDeposited = Number(existingData?.totalDeposited ?? 0);
      const safePrevDeposited = Number.isFinite(prevTotalDeposited) && prevTotalDeposited > 0 ? prevTotalDeposited : 0;

      const newBalance = roundUsd(safePrevAvailable + depositAmount);
      const newTotalDeposited = roundUsd(safePrevDeposited + depositAmount);
      const grantAuthorizationNow = payload.authorizeUsage === true && payload.confirmExplicitAuthorization === true;
      const finalAuthorized = grantAuthorizationNow ? true : Boolean(existingData?.fundingAuthorized === true);

      const reservePatch: Record<string, unknown> = {
        reserveId: DEFAULT_GRANT_RESERVE_ID,
        programmeId: MONVERA_GRANT_PROGRAMME_CONFIG.programmeId,
        availableBalance: newBalance,
        totalDeposited: newTotalDeposited,
        totalDisbursed: Number.isFinite(Number(existingData?.totalDisbursed ?? 0))
          ? roundUsd(Math.max(0, Number(existingData?.totalDisbursed ?? 0)))
          : 0,
        currency: 'USD',
        verifiedFundingSource: rawSource,
        latestFundingReference: normalizedRef,
        fundingAuthorized: finalAuthorized,
        lastDepositedByUid: adminUid,
        lastDepositedByEmail: adminEmail || null,
        lastDepositedAt: nowIso,
        updatedAt: nowIso,
      };
      if (grantAuthorizationNow) {
        reservePatch.authorizedByUid = adminUid;
        reservePatch.authorizedByEmail = adminEmail || null;
        reservePatch.authorizedAt = nowIso;
      }

      const ledgerEntry: GrantReserveLedgerEntry = {
        id: ledgerDocId,
        reserveId: DEFAULT_GRANT_RESERVE_ID,
        action: 'RESERVE_DEPOSIT',
        amount: depositAmount,
        balanceAfter: newBalance,
        currency: 'USD',
        fundingSource: rawSource,
        fundingReference: normalizedRef,
        fundingAuthorized: finalAuthorized,
        actorUid: adminUid,
        actorEmail: adminEmail || null,
        notes:
          notes ||
          `Verified reserve deposit of $${depositAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD (${normalizedRef})${grantAuthorizationNow ? ' with explicit disbursement authorization.' : '.'}`,
        timestamp: nowIso,
      };

      transaction.set(reserveRef, reservePatch, { merge: true });
      transaction.set(ledgerRef, ledgerEntry);
      writeReserveAuditLogInTransaction(transaction, fs, {
        auditDocId: `aud_${ledgerDocId}`,
        action: 'RESERVE_DEPOSIT',
        adminUid,
        adminEmail,
        amount: depositAmount,
        fundingSource: rawSource,
        fundingReference: normalizedRef,
        notes: ledgerEntry.notes || '',
        timestamp: nowIso,
      });

      const mergedReserve = { ...(existingData || {}), ...reservePatch };
      return {
        fundingReserve: formatReserveSummary(DEFAULT_GRANT_RESERVE_ID, mergedReserve),
        ledgerEntry,
      };
    });

    return {
      ...txResult,
      message: `Recorded verified reserve deposit of $${depositAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} USD (Ref: ${normalizedRef}). Current balance: $${txResult.fundingReserve.availableBalance.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })}.${txResult.fundingReserve.fundingAuthorized ? ' Reserve is authorized for disbursement.' : ' Reserve awaits explicit authorization before disbursement.'}`,
    };
  }

  if (mode === 'AUTHORIZE') {
    if (payload.confirmExplicitAuthorization !== true) {
      throw makeGrantError(
        'Explicit confirmation is required to authorize grant reserve disbursements.',
        400,
        'EXPLICIT_AUTHORIZATION_REQUIRED'
      );
    }

    const fs = getFirestoreInstance(deps);
    const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
    const reserveRef = fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID);
    const ledgerDocId = `grl_auth_${crypto.randomUUID()}`;
    const ledgerRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION).doc(ledgerDocId);

    const txResult = await fs.runTransaction(async (transaction) => {
      const reserveSnap = await transaction.get(reserveRef);
      if (!reserveSnap.exists) {
        throw makeGrantError(
          'Cannot authorize: no verified grant funding reserve deposit has been recorded yet.',
          409,
          'RESERVE_EMPTY_OR_MISSING'
        );
      }

      const existingData = (reserveSnap.data() || {}) as Record<string, unknown>;
      const available = Number(existingData.availableBalance ?? 0);
      if (!Number.isFinite(available) || available <= 0) {
        throw makeGrantError(
          'Cannot authorize an empty grant funding reserve ($0.00 available). Record a verified deposit first.',
          409,
          'RESERVE_EMPTY_OR_MISSING'
        );
      }

      const effectiveSource =
        rawSource.length >= 3
          ? rawSource
          : typeof existingData.verifiedFundingSource === 'string'
            ? existingData.verifiedFundingSource.trim()
            : '';
      if (effectiveSource.length < 3 || effectiveSource.length > 160) {
        throw makeGrantError(
          'A genuine verified funding source description (3 to 160 characters) is required to authorize the reserve.',
          400,
          'FUNDING_SOURCE_REQUIRED'
        );
      }

      const reservePatch: Record<string, unknown> = {
        fundingAuthorized: true,
        verifiedFundingSource: effectiveSource,
        authorizedByUid: adminUid,
        authorizedByEmail: adminEmail || null,
        authorizedAt: nowIso,
        updatedAt: nowIso,
      };

      const ledgerEntry: GrantReserveLedgerEntry = {
        id: ledgerDocId,
        reserveId: DEFAULT_GRANT_RESERVE_ID,
        action: 'RESERVE_AUTHORIZED',
        amount: 0,
        balanceAfter: roundUsd(available),
        currency: 'USD',
        fundingSource: effectiveSource,
        fundingReference:
          typeof existingData.latestFundingReference === 'string' ? existingData.latestFundingReference : null,
        fundingAuthorized: true,
        actorUid: adminUid,
        actorEmail: adminEmail || null,
        notes: notes || `Reserve usage explicitly authorized for "${effectiveSource}".`,
        timestamp: nowIso,
      };

      transaction.set(reserveRef, reservePatch, { merge: true });
      transaction.set(ledgerRef, ledgerEntry);
      writeReserveAuditLogInTransaction(transaction, fs, {
        auditDocId: `aud_${ledgerDocId}`,
        action: 'RESERVE_AUTHORIZED',
        adminUid,
        adminEmail,
        amount: roundUsd(available),
        fundingSource: effectiveSource,
        fundingReference: ledgerEntry.fundingReference,
        notes: ledgerEntry.notes || '',
        timestamp: nowIso,
      });

      return {
        fundingReserve: formatReserveSummary(DEFAULT_GRANT_RESERVE_ID, { ...existingData, ...reservePatch }),
        ledgerEntry,
      };
    });

    return {
      ...txResult,
      message: `Grant funding reserve authorized for disbursement ($${txResult.fundingReserve.availableBalance.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} USD available from ${txResult.fundingReserve.verifiedFundingSource}).`,
    };
  }

  // REVOKE mode
  const fs = getFirestoreInstance(deps);
  const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
  const reserveRef = fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID);
  const ledgerDocId = `grl_rev_${crypto.randomUUID()}`;
  const ledgerRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION).doc(ledgerDocId);

  const txResult = await fs.runTransaction(async (transaction) => {
    const reserveSnap = await transaction.get(reserveRef);
    if (!reserveSnap.exists) {
      throw makeGrantError('No grant funding reserve record exists to revoke.', 404, 'RESERVE_NOT_FOUND');
    }

    const existingData = (reserveSnap.data() || {}) as Record<string, unknown>;
    const available = Number(existingData.availableBalance ?? 0);
    const safeBalance = Number.isFinite(available) && available > 0 ? roundUsd(available) : 0;
    const sourceName =
      typeof existingData.verifiedFundingSource === 'string' && existingData.verifiedFundingSource.trim()
        ? existingData.verifiedFundingSource.trim()
        : null;

    const reservePatch: Record<string, unknown> = {
      fundingAuthorized: false,
      revokedByUid: adminUid,
      revokedByEmail: adminEmail || null,
      revokedAt: nowIso,
      updatedAt: nowIso,
    };

    const ledgerEntry: GrantReserveLedgerEntry = {
      id: ledgerDocId,
      reserveId: DEFAULT_GRANT_RESERVE_ID,
      action: 'RESERVE_REVOKED',
      amount: 0,
      balanceAfter: safeBalance,
      currency: 'USD',
      fundingSource: sourceName,
      fundingReference:
        typeof existingData.latestFundingReference === 'string' ? existingData.latestFundingReference : null,
      fundingAuthorized: false,
      actorUid: adminUid,
      actorEmail: adminEmail || null,
      notes: notes || 'Grant funding reserve disbursement authorization revoked.',
      timestamp: nowIso,
    };

    transaction.set(reserveRef, reservePatch, { merge: true });
    transaction.set(ledgerRef, ledgerEntry);
    writeReserveAuditLogInTransaction(transaction, fs, {
      auditDocId: `aud_${ledgerDocId}`,
      action: 'RESERVE_REVOKED',
      adminUid,
      adminEmail,
      amount: safeBalance,
      fundingSource: sourceName,
      fundingReference: ledgerEntry.fundingReference,
      notes: ledgerEntry.notes || '',
      timestamp: nowIso,
    });

    return {
      fundingReserve: formatReserveSummary(DEFAULT_GRANT_RESERVE_ID, { ...existingData, ...reservePatch }),
      ledgerEntry,
    };
  });

  return {
    ...txResult,
    message: 'Grant funding reserve authorization revoked. Automatic disbursements are paused until re-authorized.',
  };
}

export interface ListAdminGrantApplicationsOptions {
  limit?: number;
  cursor?: string;
  status?: GrantApplicationStatus;
  paymentStatus?: GrantPaymentStatus;
  reserveLedgerLimit?: number;
}

export async function listAdminGrantApplications(
  deps?: GrantServiceDeps,
  options?: ListAdminGrantApplicationsOptions
): Promise<{
  applications: GrantApplicationAdminView[];
  summary: GrantAdminSummaryCounts;
  summaryScope: GrantAdminSummaryScope;
  fundingReserve: GrantFundingReserveSummary;
  reserveHistory: GrantReserveLedgerEntry[];
  pagination: {
    limit: number;
    returned: number;
    hasMore: boolean;
    nextCursor: string | null;
  };
}> {
  const fs = getFirestoreInstance(deps);
  const boundedLimit = Math.max(1, Math.min(250, Math.floor(Number(options?.limit)) || 100));
  const fetchLimit = boundedLimit + 1;
  const rawCursor = typeof options?.cursor === 'string' && options.cursor.trim() ? options.cursor.trim() : null;
  const parseGrantCursor = (value: string | null): { submittedAt: string; id: string | null } | null => {
    if (!value) return null;
    const sepIdx = value.indexOf('::');
    if (sepIdx === -1) {
      return { submittedAt: value, id: null };
    }
    const ts = value.slice(0, sepIdx).trim();
    const docId = value.slice(sepIdx + 2).trim();
    if (!ts) return null;
    return { submittedAt: ts, id: docId || null };
  };
  const parsedCursor = parseGrantCursor(rawCursor);
  const statusFilter = options?.status;
  const paymentStatusFilter = options?.paymentStatus;
  const reserveLedgerLimit = options?.reserveLedgerLimit ?? 50;

  const colRef = fs.collection(GRANT_COLLECTION) as any;

  const fetchGrantDocs = async (): Promise<{
    docs: Array<{ id: string; data: () => Record<string, unknown> | undefined }>;
    appliedOrderAndLimit: boolean;
  }> => {
    let q: any = colRef;
    let hasFilter = false;
    if (statusFilter && typeof q.where === 'function') {
      q = q.where('status', '==', statusFilter);
      hasFilter = true;
    }
    if (paymentStatusFilter && typeof q.where === 'function') {
      q = q.where('paymentStatus', '==', paymentStatusFilter);
      hasFilter = true;
    }

    if (typeof q.orderBy === 'function') {
      try {
        let orderedQ = q.orderBy('submittedAt', 'desc');
        if (parsedCursor && typeof orderedQ.startAfter === 'function') {
          let cursorApplied = false;
          if (parsedCursor.id && typeof colRef.doc === 'function') {
            try {
              const cursorSnap = await colRef.doc(parsedCursor.id).get();
              if (cursorSnap?.exists) {
                orderedQ = orderedQ.startAfter(cursorSnap);
                cursorApplied = true;
              }
            } catch {
              // Fall back to timestamp cursor filtering below if anchor snapshot lookup fails
            }
          }
          if (!cursorApplied && !parsedCursor.id) {
            orderedQ = orderedQ.startAfter(parsedCursor.submittedAt);
            cursorApplied = true;
          }
          // When a composite cursor anchor document was deleted, skip ordered startAfter(ts) so tied records are not dropped
          if (!cursorApplied && parsedCursor.id) {
            throw Object.assign(new Error('Composite cursor anchor missing; using full fallback sort.'), {
              code: 'failed-precondition',
            });
          }
        }
        if (typeof orderedQ.limit === 'function') {
          orderedQ = orderedQ.limit(fetchLimit);
        }
        const snap = await orderedQ.get();
        return { docs: snap.docs || [], appliedOrderAndLimit: true };
      } catch (err: any) {
        if (!isMissingCompositeIndexError(err)) throw err;
        console.warn(
          `[grantService][listAdminGrantApplications] Missing composite index for ordered query (hasFilter=${hasFilter}); falling back to full candidate scan.`
        );
      }
    }

    // Full candidate scan during missing-index fallback so >1,000 applications never silently omit newer records before sorting
    const fallbackQ = hasFilter ? q : colRef;
    const snap = await fallbackQ.get();
    return { docs: snap.docs || [], appliedOrderAndLimit: false };
  };

  const [grantFetch, fundingReserve, reserveHistory] = await Promise.all([
    fetchGrantDocs(),
    getGrantFundingReserveSummary(deps),
    getGrantFundingReserveLedger(deps, reserveLedgerLimit),
  ]);

  let rawRecords = grantFetch.docs.map((d) => ({
    ...((d.data() || {}) as unknown as StoredGrantApplicationRecord),
    id: d.id,
  }));

  if (statusFilter) {
    rawRecords = rawRecords.filter((r) => r.status === statusFilter);
  }
  if (paymentStatusFilter) {
    rawRecords = rawRecords.filter((r) => r.paymentStatus === paymentStatusFilter);
  }

  rawRecords.sort((a, b) => {
    const diff = new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime();
    if (diff !== 0) return diff;
    // Match Firestore UTF-8/ASCII __name__ DESC tie-breaker order
    const idA = String(a.id || '');
    const idB = String(b.id || '');
    if (idA === idB) return 0;
    return idA < idB ? 1 : -1;
  });

  const fullFilteredSummaryFallback: GrantAdminSummaryCounts | null = !grantFetch.appliedOrderAndLimit
    ? computeAdminSummaryCounts(rawRecords as unknown as GrantApplicationAdminView[])
    : null;

  if (!grantFetch.appliedOrderAndLimit && parsedCursor) {
    const cursorMs = new Date(parsedCursor.submittedAt).getTime();
    if (Number.isFinite(cursorMs)) {
      rawRecords = rawRecords.filter((r) => {
        const recMs = new Date(r.submittedAt).getTime();
        if (recMs < cursorMs) return true;
        if (recMs === cursorMs && parsedCursor.id) {
          return String(r.id || '') < parsedCursor.id;
        }
        return false;
      });
    }
  }

  const hasMore = rawRecords.length > boundedLimit;
  const pageRecords = rawRecords.slice(0, boundedLimit);
  const lastRecord = pageRecords.length > 0 ? pageRecords[pageRecords.length - 1] : null;
  const nextRecord = hasMore ? rawRecords[boundedLimit] : null;
  const nextCursor =
    hasMore && lastRecord
      ? nextRecord && new Date(nextRecord.submittedAt).getTime() === new Date(lastRecord.submittedAt).getTime()
        ? `${lastRecord.submittedAt}::${lastRecord.id}`
        : lastRecord.submittedAt
      : null;

  // Resolve applicant usernames strictly from authoritative users/{uid} docs (never invent usernames)
  const uniqueUserIds = Array.from(
    new Set(pageRecords.map((r) => r.userId).filter((uid): uid is string => typeof uid === 'string' && uid.trim() !== ''))
  );
  const usernameMap = new Map<string, string | null>();
  await Promise.all(
    uniqueUserIds.map(async (uid) => {
      try {
        const userSnap = await fs.collection('users').doc(uid).get();
        if (!userSnap.exists) {
          usernameMap.set(uid, null);
          return;
        }
        const userData = (userSnap.data() || {}) as Record<string, unknown>;
        const rawUsername = typeof userData.username === 'string' ? userData.username.trim().replace(/^@/, '') : '';
        usernameMap.set(uid, rawUsername || null);
      } catch {
        usernameMap.set(uid, null);
      }
    })
  );

  const applications = pageRecords.map((record) =>
    toAdminGrantView(record, usernameMap.get(record.userId) ?? null)
  );

  const resolveFilteredSummaryCounts = async (): Promise<{
    summary: GrantAdminSummaryCounts;
    summaryScope: GrantAdminSummaryScope;
  }> => {
    // Missing-index fallback already fetched all matching records; summarize full pre-cursor set with zero extra reads
    if (fullFilteredSummaryFallback) {
      return { summary: fullFilteredSummaryFallback, summaryScope: 'COMPLETE' };
    }

    // Single complete page (no cursor, no extra records beyond limit) already holds the full filtered set
    if (!parsedCursor && !hasMore) {
      return { summary: computeAdminSummaryCounts(applications), summaryScope: 'COMPLETE' };
    }

    const runCount = async (queryRef: any): Promise<number | null> => {
      if (!queryRef || typeof queryRef.count !== 'function') return null;
      const agg = queryRef.count();
      if (!agg || typeof agg.get !== 'function') return null;
      const aggSnap = await agg.get();
      const rawCount = aggSnap?.data?.()?.count;
      return typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0 ? rawCount : null;
    };

    const buildFilteredQuery = (statusVal?: GrantApplicationStatus) => {
      let qAgg: any = colRef;
      if (statusVal && typeof qAgg.where === 'function') {
        qAgg = qAgg.where('status', '==', statusVal);
      }
      if (paymentStatusFilter && typeof qAgg.where === 'function') {
        qAgg = qAgg.where('paymentStatus', '==', paymentStatusFilter);
      }
      return qAgg;
    };

    if (typeof colRef.count === 'function') {
      try {
        if (statusFilter) {
          const filteredCount = await runCount(buildFilteredQuery(statusFilter));
          if (filteredCount !== null) {
            return {
              summary: {
                total: filteredCount,
                pendingReview: statusFilter === 'PENDING_REVIEW' ? filteredCount : 0,
                underReview: statusFilter === 'UNDER_REVIEW' ? filteredCount : 0,
                approved: statusFilter === 'APPROVED' ? filteredCount : 0,
                rejected: statusFilter === 'REJECTED' ? filteredCount : 0,
                paymentProcessing: statusFilter === 'PAYMENT_PROCESSING' ? filteredCount : 0,
                paid: statusFilter === 'PAID' ? filteredCount : 0,
              },
              summaryScope: 'COMPLETE',
            };
          }
        } else {
          const [
            totalCount,
            pendingReviewCount,
            underReviewCount,
            approvedCount,
            rejectedCount,
            paymentProcessingCount,
            paidCount,
          ] = await Promise.all([
            runCount(buildFilteredQuery()),
            runCount(buildFilteredQuery('PENDING_REVIEW')),
            runCount(buildFilteredQuery('UNDER_REVIEW')),
            runCount(buildFilteredQuery('APPROVED')),
            runCount(buildFilteredQuery('REJECTED')),
            runCount(buildFilteredQuery('PAYMENT_PROCESSING')),
            runCount(buildFilteredQuery('PAID')),
          ]);

          if (
            totalCount !== null &&
            pendingReviewCount !== null &&
            underReviewCount !== null &&
            approvedCount !== null &&
            rejectedCount !== null &&
            paymentProcessingCount !== null &&
            paidCount !== null
          ) {
            return {
              summary: {
                total: totalCount,
                pendingReview: pendingReviewCount,
                underReview: underReviewCount,
                approved: approvedCount,
                rejected: rejectedCount,
                paymentProcessing: paymentProcessingCount,
                paid: paidCount,
              },
              summaryScope: 'COMPLETE',
            };
          }
        }
      } catch (err: any) {
        console.warn(
          '[grantService][listAdminGrantApplications] Aggregate summary count() query failed; avoiding full-collection scan and falling back to page summary:',
          err?.message || err
        );
      }
    }

    // Safe bounded fallback (never triggers an unbounded full-collection read solely for summary cards)
    return { summary: computeAdminSummaryCounts(applications), summaryScope: 'PAGE_ONLY' };
  };

  const { summary, summaryScope } = await resolveFilteredSummaryCounts();

  return {
    applications,
    summary,
    summaryScope,
    fundingReserve,
    reserveHistory,
    pagination: {
      limit: boundedLimit,
      returned: applications.length,
      hasMore,
      nextCursor,
    },
  };
}

function isAuthorizedReserveSufficient(
  reserveData: Record<string, unknown> | null | undefined,
  requiredAmount: number
): { ok: boolean; sourceName: string; availableBalance: number; reason?: string } {
  if (!reserveData || typeof reserveData !== 'object') {
    return {
      ok: false,
      sourceName: '',
      availableBalance: 0,
      reason: 'No verified grant funding reserve has been provisioned yet. Automatic crediting is held for funding protection.',
    };
  }

  const authorized = reserveData.fundingAuthorized === true;
  const sourceName =
    typeof reserveData.verifiedFundingSource === 'string' ? reserveData.verifiedFundingSource.trim() : '';
  const available = Number(reserveData.availableBalance ?? 0);

  if (!authorized || !sourceName) {
    return {
      ok: false,
      sourceName,
      availableBalance: Number.isFinite(available) ? roundUsd(available) : 0,
      reason: 'Grant funding reserve is not yet formally authorized. Automatic crediting is held for funding protection.',
    };
  }

  if (!Number.isFinite(available) || available < requiredAmount) {
    return {
      ok: false,
      sourceName,
      availableBalance: Number.isFinite(available) ? roundUsd(available) : 0,
      reason: `Insufficient authorized grant funding reserve ($${(Number.isFinite(available) ? available : 0).toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} available vs $${requiredAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} required).`,
    };
  }

  return {
    ok: true,
    sourceName,
    availableBalance: roundUsd(available),
  };
}

export async function reviewGrantApplication(
  params: {
    grantId: string;
    adminUid: string;
    adminEmail?: string;
    payload: AdminGrantReviewPayload;
  },
  deps?: GrantServiceDeps
): Promise<{
  application: GrantApplicationAdminView;
  creditedNow: boolean;
  isDuplicateCredit: boolean;
  message: string;
}> {
  const { grantId, adminUid, adminEmail = '', payload } = params;
  const validatedGrantId = validateGrantId(grantId);
  if (!adminUid || !adminUid.trim()) {
    throw makeGrantError('Verified administrator identity is required.', 403, 'FORBIDDEN');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw makeGrantError('Review payload is required.', 400, 'INVALID_PAYLOAD');
  }

  const decision = String(payload.decision || '').trim().toUpperCase();
  if (!['UNDER_REVIEW', 'APPROVE', 'REJECT'].includes(decision)) {
    throw makeGrantError('Decision must be UNDER_REVIEW, APPROVE, or REJECT.', 400, 'INVALID_DECISION');
  }

  const reviewNotes = typeof payload.reviewNotes === 'string' ? payload.reviewNotes.trim().slice(0, 1500) : '';
  const rejectionReason = typeof payload.rejectionReason === 'string' ? payload.rejectionReason.trim().slice(0, 1500) : '';

  if (decision === 'REJECT' && rejectionReason.length < 5) {
    throw makeGrantError(
      'A clear, non-empty rejection explanation (at least 5 characters) is required when rejecting an application.',
      400,
      'REJECTION_REASON_REQUIRED'
    );
  }

  let validatedApprovedAmount: number | undefined;
  if (decision === 'APPROVE') {
    const rawAmt = Number(payload.approvedAmount);
    if (!Number.isFinite(rawAmt)) {
      throw makeGrantError('A valid final approved USD grant amount is required.', 400, 'INVALID_APPROVED_AMOUNT');
    }
    validatedApprovedAmount = roundUsd(rawAmt);
    if (
      validatedApprovedAmount < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
      validatedApprovedAmount > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd
    ) {
      throw makeGrantError(
        `Approved grant amount must be between $${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')} and $${MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD.`,
        400,
        'APPROVED_AMOUNT_OUT_OF_RANGE'
      );
    }
  }

  const fs = getFirestoreInstance(deps);
  const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
  const grantRef = fs.collection(GRANT_COLLECTION).doc(validatedGrantId);
  const reserveRef = fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID);

  const prepareOutboxFn = deps?.prepareOutboxBatch || prepareNotificationOutboxBatch;
  const writeOutboxFn = deps?.writeOutboxBatch || writePreparedNotificationOutboxBatchInTransaction;

  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let lifecycleNotifyContext: {
    event: 'UNDER_REVIEW' | 'REJECTED' | 'APPROVED_HELD' | 'PAID';
    outboxContext: string;
    outboxKey: string;
    txId: string;
    userId: string;
    amount: number;
    requestedAmount: number;
    referenceNumber: string;
    paymentReference?: string;
    rejectionReason?: string;
    recipientName: string;
    accountNumber: string;
  } | null = null;

  const txOutcome = await fs.runTransaction(async (transaction) => {
    outboxWriteResult = null;
    lifecycleNotifyContext = null;

    // 1. Read grant application first
    const grantSnap = await transaction.get(grantRef);
    if (!grantSnap.exists) {
      throw makeGrantError('Grant application not found.', 404, 'GRANT_NOT_FOUND');
    }

    const existing = { ...(grantSnap.data() as StoredGrantApplicationRecord), id: grantSnap.id };
    const currentStatus = normalizeStatus(existing.status);
    const lockRef = fs.collection(GRANT_ACTIVE_LOCKS_COLLECTION).doc(existing.userId);
    const existingAudit = Array.isArray(existing.auditTrail) ? [...existing.auditTrail] : [];

    // Mark Under Review
    if (decision === 'UNDER_REVIEW') {
      if (currentStatus !== 'PENDING_REVIEW') {
        throw makeGrantError(
          `Only applications in Pending Review can be marked Under Review (current status: ${currentStatus}).`,
          409,
          'INVALID_STATUS_TRANSITION'
        );
      }

      let underReviewOutboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
        readyItems: [],
        invalidItems: [],
      };
      try {
        underReviewOutboxBatch = await prepareOutboxFn(transaction, fs, [
          {
            userId: existing.userId,
            transactionId: existing.id,
            referenceNumber: existing.referenceNumber,
            eventKey: `${existing.id}:UNDER_REVIEW`,
            lifecycleStage: 'INITIATED',
            dispatchType: 'SYSTEM',
            category: 'SYSTEM',
            nowIso,
            payload: {
              title: 'Grant Application Under Review — Monvera',
              body: `The Monvera Grant Review Team has begun reviewing your application (${existing.referenceNumber}).`,
              description: `Monvera Grant Under Review (${existing.referenceNumber})`,
              direction: 'INFO',
              actionUrl: '/dashboard?view=grants',
              amount: existing.requestedAmount,
              currency: 'USD',
              recipientName: existing.fullLegalName,
              accountMasked: formatSafeOutboxAccountLabel(existing.permanentAccountNumber, 'Checking'),
            },
          },
        ]);
      } catch (outboxPrepErr: any) {
        console.warn(
          `[Outbox][GrantUnderReview] Failed to prepare notification outbox batch for ${existing.id}:`,
          outboxPrepErr?.message || outboxPrepErr
        );
      }

      const underReviewAuditEntry: GrantAuditEntry = {
        action: 'APPLICATION_UNDER_REVIEW',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: reviewNotes || 'Application placed under review by Monvera Grant Review Team.',
      };

      const updated: StoredGrantApplicationRecord = {
        ...existing,
        status: 'UNDER_REVIEW',
        reviewNotes: reviewNotes || existing.reviewNotes || null,
        reviewedByUid: adminUid,
        reviewedByEmail: adminEmail || null,
        reviewedAt: nowIso,
        updatedAt: nowIso,
        auditTrail: [
          ...existingAudit,
          underReviewAuditEntry,
        ],
      };

      transaction.set(grantRef, updated, { merge: true });
      transaction.set(lockRef, { status: 'UNDER_REVIEW', active: true, updatedAt: nowIso }, { merge: true });
      writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
        grantId: existing.id,
        grantReferenceNumber: existing.referenceNumber,
        programmeId: existing.programmeId,
        targetUserId: existing.userId,
        targetAccountNumber: existing.permanentAccountNumber,
        adminUid,
        adminEmail,
        amount: existing.approvedAmount ?? existing.requestedAmount,
        entries: [underReviewAuditEntry],
      });
      try {
        outboxWriteResult = writeOutboxFn(transaction, underReviewOutboxBatch);
      } catch (outboxWriteErr: any) {
        console.warn(
          `[Outbox][GrantUnderReview] Failed to enqueue notification outbox batch for ${existing.id}:`,
          outboxWriteErr?.message || outboxWriteErr
        );
        outboxWriteResult = null;
      }
      lifecycleNotifyContext = {
        event: 'UNDER_REVIEW',
        outboxContext: 'GrantUnderReview',
        outboxKey: existing.id,
        txId: existing.id,
        userId: existing.userId,
        amount: existing.requestedAmount,
        requestedAmount: existing.requestedAmount,
        referenceNumber: existing.referenceNumber,
        recipientName: existing.fullLegalName,
        accountNumber: existing.permanentAccountNumber,
      };
      return {
        record: updated,
        creditedNow: false,
        isDuplicateCredit: false,
        message: `Application ${existing.referenceNumber} marked Under Review.`,
      };
    }

    // Reject with mandatory explanation
    if (decision === 'REJECT') {
      if (currentStatus !== 'PENDING_REVIEW' && currentStatus !== 'UNDER_REVIEW') {
        throw makeGrantError(
          `Applications with status ${currentStatus} cannot be rejected.`,
          409,
          'INVALID_STATUS_TRANSITION'
        );
      }

      let rejectedOutboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
        readyItems: [],
        invalidItems: [],
      };
      try {
        rejectedOutboxBatch = await prepareOutboxFn(transaction, fs, [
          {
            userId: existing.userId,
            transactionId: existing.id,
            referenceNumber: existing.referenceNumber,
            eventKey: `${existing.id}:REJECTED`,
            lifecycleStage: 'REVERSED',
            dispatchType: 'SYSTEM',
            category: 'SYSTEM',
            nowIso,
            payload: {
              title: 'Grant Application Decision — Monvera',
              body: `Your Monvera Grant application (${existing.referenceNumber}) was not approved. Reason: ${rejectionReason}`,
              description: `Monvera Grant Rejected (${existing.referenceNumber})`,
              direction: 'INFO',
              actionUrl: '/dashboard?view=grants',
              amount: existing.requestedAmount,
              currency: 'USD',
              recipientName: existing.fullLegalName,
              accountMasked: formatSafeOutboxAccountLabel(existing.permanentAccountNumber, 'Checking'),
            },
          },
        ]);
      } catch (outboxPrepErr: any) {
        console.warn(
          `[Outbox][GrantRejected] Failed to prepare notification outbox batch for ${existing.id}:`,
          outboxPrepErr?.message || outboxPrepErr
        );
      }

      const rejectedAuditEntry: GrantAuditEntry = {
        action: 'APPLICATION_REJECTED',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: `Rejected: ${rejectionReason}`,
      };

      const updated: StoredGrantApplicationRecord = {
        ...existing,
        status: 'REJECTED',
        paymentStatus: 'NOT_INITIATED',
        approvedAmount: null,
        rejectionReason,
        reviewNotes: reviewNotes || existing.reviewNotes || null,
        reviewedByUid: adminUid,
        reviewedByEmail: adminEmail || null,
        reviewedAt: nowIso,
        rejectedAt: nowIso,
        updatedAt: nowIso,
        auditTrail: [
          ...existingAudit,
          rejectedAuditEntry,
        ],
      };

      transaction.set(grantRef, updated, { merge: true });
      transaction.set(
        lockRef,
        {
          userId: existing.userId,
          active: false,
          lastGrantId: existing.id,
          status: 'REJECTED',
          updatedAt: nowIso,
        },
        { merge: true }
      );
      writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
        grantId: existing.id,
        grantReferenceNumber: existing.referenceNumber,
        programmeId: existing.programmeId,
        targetUserId: existing.userId,
        targetAccountNumber: existing.permanentAccountNumber,
        adminUid,
        adminEmail,
        amount: existing.requestedAmount,
        entries: [rejectedAuditEntry],
      });
      try {
        outboxWriteResult = writeOutboxFn(transaction, rejectedOutboxBatch);
      } catch (outboxWriteErr: any) {
        console.warn(
          `[Outbox][GrantRejected] Failed to enqueue notification outbox batch for ${existing.id}:`,
          outboxWriteErr?.message || outboxWriteErr
        );
        outboxWriteResult = null;
      }
      lifecycleNotifyContext = {
        event: 'REJECTED',
        outboxContext: 'GrantRejected',
        outboxKey: existing.id,
        txId: existing.id,
        userId: existing.userId,
        amount: existing.requestedAmount,
        requestedAmount: existing.requestedAmount,
        referenceNumber: existing.referenceNumber,
        rejectionReason,
        recipientName: existing.fullLegalName,
        accountNumber: existing.permanentAccountNumber,
      };
      return {
        record: updated,
        creditedNow: false,
        isDuplicateCredit: false,
        message: `Application ${existing.referenceNumber} rejected and customer explanation saved.`,
      };
    }

    // Approve (Stage 1 ONLY — record approved amount & APPROVED status without crediting customer or deducting reserve).
    // Actual balance crediting, reserve deduction, ledger persistence, and PAID transition happen exclusively in Stage 2 (updateGrantPaymentStatus).
    const finalApprovedAmount = validatedApprovedAmount!;
    const requestedAmount = roundUsd(Number(existing.requestedAmount ?? 0));
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw makeGrantError(
        'Application does not have a valid requested amount.',
        400,
        'INVALID_REQUESTED_AMOUNT'
      );
    }
    if (finalApprovedAmount > requestedAmount) {
      throw makeGrantError(
        `Final approved amount ($${finalApprovedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })}) cannot exceed the applicant's requested amount ($${requestedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })}).`,
        400,
        'APPROVED_EXCEEDS_REQUESTED'
      );
    }

    // Deterministic idempotency identifiers
    const deterministicTxId = `tx_grant_${existing.id}`;
    const paymentReference = `MV-GRNT-PAY-${existing.referenceNumber}`;
    const ledgerId = `gle_${existing.id}`;
    const reserveDisbId = `grl_disb_${existing.id}`;

    const userRef = fs.collection('users').doc(existing.userId);
    const accRef = fs.collection('accounts').doc(existing.userId);
    const txRef = fs.collection('transactions').doc(deterministicTxId);
    const ledgerRef = fs.collection(GRANT_LEDGER_COLLECTION).doc(ledgerId);
    const reserveDisbRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION).doc(reserveDisbId);

    const [reserveSnap, userSnap, accSnap, txSnap, ledgerSnap, reserveDisbSnap] = await Promise.all([
      transaction.get(reserveRef),
      transaction.get(userRef),
      transaction.get(accRef),
      transaction.get(txRef),
      transaction.get(ledgerRef),
      transaction.get(reserveDisbRef),
    ]);

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const resolvedPan =
      sanitizeAccountNumber(
        userData.permanentAccountNumber || userData.accountNumber || existing.permanentAccountNumber
      ) || '1000000000';

    const uidAccData = accSnap.exists ? accSnap.data()! : null;

    // Exactly-once credit protection check (before status checks if repeated retry hits)
    const accAlreadyCredited =
      accSnap.exists && hasCreditedGrantEntry(uidAccData?.creditedGrants, existing.id);

    if (
      existing.credited ||
      existing.creditedTransactionId ||
      accAlreadyCredited ||
      txSnap.exists ||
      ledgerSnap.exists ||
      reserveDisbSnap.exists
    ) {
      return {
        record: existing,
        creditedNow: false,
        isDuplicateCredit: true,
        message: `Application ${existing.referenceNumber} has already been credited (${existing.paymentReference || paymentReference}). No duplicate credit was applied.`,
      };
    }

    if (currentStatus !== 'PENDING_REVIEW' && currentStatus !== 'UNDER_REVIEW') {
      throw makeGrantError(
        `Only applications in Pending Review or Under Review can be approved (current status: ${currentStatus}).`,
        409,
        'INVALID_STATUS_TRANSITION'
      );
    }

    const reserveData = reserveSnap.exists ? (reserveSnap.data() as Record<string, unknown>) : null;
    const fundingCheck = isAuthorizedReserveSufficient(reserveData, finalApprovedAmount);

    const approvedBody = buildGrantApprovedMessage({
      recipientName: existing.fullLegalName,
      referenceNumber: existing.referenceNumber,
      approvedAmount: finalApprovedAmount,
      requestedAmount,
      currency: existing.currency || 'USD',
    });
    let approvedOutboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
      readyItems: [],
      invalidItems: [],
    };
    try {
      approvedOutboxBatch = await prepareOutboxFn(transaction, fs, [
        {
          userId: existing.userId,
          transactionId: existing.id,
          referenceNumber: existing.referenceNumber,
          eventKey: `${existing.id}:APPROVED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'SYSTEM',
          category: 'SYSTEM',
          nowIso,
          payload: {
            title: 'Grant Application Approved — Monvera',
            body: approvedBody,
            description: `Monvera Grant Approved (${existing.referenceNumber})`,
            direction: 'INFO',
            actionUrl: '/dashboard?view=grants',
            amount: finalApprovedAmount,
            currency: existing.currency || 'USD',
            recipientName: existing.fullLegalName,
            accountMasked: formatSafeOutboxAccountLabel(resolvedPan, 'Checking'),
          },
        },
      ]);
    } catch (outboxPrepErr: any) {
      console.warn(
        `[Outbox][GrantApproved] Failed to prepare notification outbox batch for ${existing.id}:`,
        outboxPrepErr?.message || outboxPrepErr
      );
    }

    const approvalAuditEntries: GrantAuditEntry[] = [
      {
        action: 'APPLICATION_APPROVED',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: `Approved for $${finalApprovedAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD.`,
      },
      {
        action: 'GRANT_AMOUNT_APPROVED',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: `Final approved amount set to $${finalApprovedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} USD.`,
      },
    ];

    if (!fundingCheck.ok) {
      approvalAuditEntries.push({
        action: 'DISBURSEMENT_HELD_UNFUNDED',
        actorUid: adminUid,
        actorRole: 'system',
        timestamp: nowIso,
        details: fundingCheck.reason,
      });
    }

    const approvedAwaitingDisbursement: StoredGrantApplicationRecord = {
      ...existing,
      status: 'APPROVED',
      approvedAmount: finalApprovedAmount,
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      creditHoldReason: fundingCheck.ok
        ? null
        : fundingCheck.reason || 'Authorized grant funding pending confirmation.',
      fundingReserveId: DEFAULT_GRANT_RESERVE_ID,
      reviewNotes: reviewNotes || existing.reviewNotes || null,
      reviewedByUid: adminUid,
      reviewedByEmail: adminEmail || null,
      reviewedAt: nowIso,
      approvedAt: nowIso,
      updatedAt: nowIso,
      auditTrail: [
        ...existingAudit,
        ...approvalAuditEntries,
      ],
    };

    transaction.set(grantRef, approvedAwaitingDisbursement, { merge: true });
    transaction.set(
      lockRef,
      {
        status: 'APPROVED',
        active: true,
        hasApprovedGrant: true,
        approvedGrantId: existing.id,
        approvedReferenceNumber: existing.referenceNumber,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
      grantId: existing.id,
      grantReferenceNumber: existing.referenceNumber,
      programmeId: existing.programmeId,
      targetUserId: existing.userId,
      targetAccountNumber: resolvedPan,
      adminUid,
      adminEmail,
      amount: finalApprovedAmount,
      entries: approvalAuditEntries,
    });
    try {
      outboxWriteResult = writeOutboxFn(transaction, approvedOutboxBatch);
    } catch (outboxWriteErr: any) {
      console.warn(
        `[Outbox][GrantApproved] Failed to enqueue notification outbox batch for ${existing.id}:`,
        outboxWriteErr?.message || outboxWriteErr
      );
      outboxWriteResult = null;
    }
    lifecycleNotifyContext = {
      event: 'APPROVED_HELD',
      outboxContext: 'GrantApproved',
      outboxKey: existing.id,
      txId: existing.id,
      userId: existing.userId,
      amount: finalApprovedAmount,
      requestedAmount,
      referenceNumber: existing.referenceNumber,
      recipientName: existing.fullLegalName,
      accountNumber: resolvedPan,
    };

    return {
      record: approvedAwaitingDisbursement,
      creditedNow: false,
      isDuplicateCredit: false,
      message: fundingCheck.ok
        ? `Application ${existing.referenceNumber} approved for $${finalApprovedAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}. Use Disburse & Mark Paid to credit the customer's account.`
        : `Application ${existing.referenceNumber} approved for $${finalApprovedAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}. Disbursement is held because authorized grant funding is not yet verified/available.`,
    };
  });

  if (lifecycleNotifyContext) {
    const nc = lifecycleNotifyContext as {
      event: 'UNDER_REVIEW' | 'REJECTED' | 'APPROVED_HELD' | 'PAID';
      outboxContext: string;
      outboxKey: string;
      txId: string;
      userId: string;
      amount: number;
      requestedAmount: number;
      referenceNumber: string;
      paymentReference?: string;
      rejectionReason?: string;
      recipientName: string;
      accountNumber: string;
    };
    reportOutboxPreparationIssues(nc.outboxContext, nc.outboxKey, outboxWriteResult);

    if (nc.event === 'UNDER_REVIEW') {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_under_review_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Application Under Review',
          message: `The Monvera Grant Review Team has begun reviewing your application (${nc.referenceNumber}).`,
          type: 'SYSTEM',
          severity: 'info',
          createdAt: nowIso,
          referenceId: nc.referenceNumber,
          actionView: 'grants',
          actionRecordId: nc.txId,
          metadata: {
            category: 'SYSTEM',
            eventType: 'GRANT_UNDER_REVIEW',
            customerName: nc.recipientName,
            accountNumberMasked: maskAccountNumber(nc.accountNumber),
            amount: nc.amount,
            currency: 'USD',
            status: 'UNDER_REVIEW',
            referenceNumber: nc.referenceNumber,
            date: nowIso,
          },
        },
        deps,
        'GrantUnderReview'
      );
    } else if (nc.event === 'REJECTED') {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_rejected_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Application Decision',
          message: `Your Monvera Christmas & New Year Grant application (${nc.referenceNumber}) was not approved. Reason: ${nc.rejectionReason || 'Unable to approve at this time.'}`,
          type: 'SYSTEM',
          severity: 'warning',
          createdAt: nowIso,
          referenceId: nc.referenceNumber,
          actionView: 'grants',
          actionRecordId: nc.txId,
          metadata: {
            category: 'SYSTEM',
            eventType: 'GRANT_REJECTED',
            customerName: nc.recipientName,
            accountNumberMasked: maskAccountNumber(nc.accountNumber),
            amount: nc.amount,
            currency: 'USD',
            status: 'REJECTED',
            referenceNumber: nc.referenceNumber,
            date: nowIso,
          },
        },
        deps,
        'GrantRejected'
      );
    } else if (nc.event === 'APPROVED_HELD') {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_approved_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Application Approved',
          message: buildGrantApprovedMessage({
            recipientName: nc.recipientName,
            referenceNumber: nc.referenceNumber,
            approvedAmount: nc.amount,
            requestedAmount: nc.requestedAmount,
            currency: 'USD',
          }),
          type: 'SYSTEM',
          severity: 'success',
          createdAt: nowIso,
          referenceId: nc.referenceNumber,
          actionView: 'grants',
          actionRecordId: nc.txId,
          metadata: {
            category: 'SYSTEM',
            eventType: 'GRANT_APPROVED',
            customerName: nc.recipientName,
            accountNumberMasked: maskAccountNumber(nc.accountNumber),
            amount: nc.amount,
            currency: 'USD',
            status: 'APPROVED',
            referenceNumber: nc.referenceNumber,
            date: nowIso,
          },
        },
        deps,
        'GrantApproved'
      );
      await dispatchGrantSupportMessage(
        {
          id: `msg_grant_approved_${nc.txId}`,
          userId: nc.userId,
          message: buildGrantApprovedSupportMessage({
            recipientName: nc.recipientName,
            referenceNumber: nc.referenceNumber,
            approvedAmount: nc.amount,
            requestedAmount: nc.requestedAmount,
            currency: 'USD',
          }),
          timestamp: nowIso,
          eventType: 'GRANT_APPROVED',
          referenceId: nc.referenceNumber,
          grantId: nc.txId,
          userAccountNumber: nc.accountNumber,
        },
        deps,
        'GrantApproved'
      );
    } else if (nc.event === 'PAID' && txOutcome.creditedNow && nc.paymentReference) {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Approved & Credited',
          message: buildGrantDisbursedMessage({
            recipientName: nc.recipientName,
            referenceNumber: nc.referenceNumber,
            amount: nc.amount,
            requestedAmount: nc.requestedAmount,
            paymentReference: nc.paymentReference,
            destinationLabel: 'your MONVERA Checking Account',
            currency: 'USD',
          }),
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: nowIso,
          referenceId: nc.paymentReference,
          actionView: 'grants',
          actionRecordId: nc.txId,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'GRANT_DISBURSEMENT',
            customerName: nc.recipientName,
            senderName: 'Monvera Grant Treasury',
            recipientName: nc.recipientName,
            destinationLabel: 'Monvera Checking Account',
            accountNumberMasked: maskAccountNumber(nc.accountNumber),
            transactionType: 'DEPOSIT',
            direction: 'CREDIT',
            amount: nc.amount,
            currency: 'USD',
            status: 'COMPLETED',
            referenceNumber: nc.paymentReference,
            date: nowIso,
          },
        },
        deps,
        'GrantDisbursement'
      );
      await dispatchGrantSupportMessage(
        {
          id: `msg_grant_disbursed_${nc.txId}`,
          userId: nc.userId,
          message: buildGrantDisbursedSupportMessage({
            recipientName: nc.recipientName,
            referenceNumber: nc.referenceNumber,
            amount: nc.amount,
            requestedAmount: nc.requestedAmount,
            paymentReference: nc.paymentReference,
            destinationLabel: 'your MONVERA Checking Account',
            currency: 'USD',
          }),
          timestamp: nowIso,
          eventType: 'GRANT_DISBURSEMENT',
          referenceId: nc.paymentReference,
          grantId: nc.txId,
          userAccountNumber: nc.accountNumber,
        },
        deps,
        'GrantDisbursement'
      );
    }
  }

  return {
    application: toAdminGrantView(txOutcome.record),
    creditedNow: txOutcome.creditedNow,
    isDuplicateCredit: txOutcome.isDuplicateCredit,
    message: txOutcome.message,
  };
}

export async function updateGrantPaymentStatus(
  params: {
    grantId: string;
    adminUid: string;
    adminEmail?: string;
    payload: AdminGrantPaymentStatusPayload;
  },
  deps?: GrantServiceDeps
): Promise<{
  application: GrantApplicationAdminView;
  creditedNow: boolean;
  isDuplicateCredit: boolean;
  message: string;
}> {
  const { grantId, adminUid, adminEmail = '', payload } = params;
  const validatedGrantId = validateGrantId(grantId);
  if (!adminUid || !adminUid.trim()) {
    throw makeGrantError('Verified administrator identity is required.', 403, 'FORBIDDEN');
  }
  const targetPaymentStatus = String(payload?.paymentStatus || '').trim().toUpperCase();
  if (targetPaymentStatus !== 'PAYMENT_PROCESSING' && targetPaymentStatus !== 'PAID') {
    throw makeGrantError('Payment status update must be PAYMENT_PROCESSING or PAID.', 400, 'INVALID_PAYMENT_STATUS');
  }

  const fs = getFirestoreInstance(deps);
  const nowIso = (deps?.now ? deps.now() : new Date()).toISOString();
  const grantRef = fs.collection(GRANT_COLLECTION).doc(validatedGrantId);
  const reserveRef = fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID);
  const notes = typeof payload.reviewNotes === 'string' ? payload.reviewNotes.trim().slice(0, 1500) : '';

  const prepareOutboxFn = deps?.prepareOutboxBatch || prepareNotificationOutboxBatch;
  const writeOutboxFn = deps?.writeOutboxBatch || writePreparedNotificationOutboxBatchInTransaction;

  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let paymentNotifyContext: {
    event: 'PAYMENT_PROCESSING' | 'PAID';
    outboxContext: string;
    outboxKey: string;
    txId: string;
    userId: string;
    amount: number;
    requestedAmount?: number;
    referenceNumber: string;
    paymentReference?: string;
    recipientName: string;
    accountNumber: string;
  } | null = null;

  const outcome = await fs.runTransaction(async (transaction) => {
    outboxWriteResult = null;
    paymentNotifyContext = null;
    const grantSnap = await transaction.get(grantRef);
    if (!grantSnap.exists) {
      throw makeGrantError('Grant application not found.', 404, 'GRANT_NOT_FOUND');
    }

    const existing = { ...(grantSnap.data() as StoredGrantApplicationRecord), id: grantSnap.id };
    const currentStatus = normalizeStatus(existing.status);
    const existingAudit = Array.isArray(existing.auditTrail) ? [...existing.auditTrail] : [];
    const lockRef = fs.collection(GRANT_ACTIVE_LOCKS_COLLECTION).doc(existing.userId);

    if (targetPaymentStatus === 'PAYMENT_PROCESSING') {
      if (currentStatus !== 'APPROVED') {
        throw makeGrantError(
          `Only APPROVED applications can enter Payment Processing (current status: ${currentStatus}).`,
          409,
          'INVALID_STATUS_TRANSITION'
        );
      }

      const reserveSnap = await transaction.get(reserveRef);
      const approvedAmt = Number(existing.approvedAmount ?? 0);
      const fundingCheck = isAuthorizedReserveSufficient(
        reserveSnap.exists ? (reserveSnap.data() as Record<string, unknown>) : null,
        approvedAmt
      );
      if (!fundingCheck.ok) {
        throw makeGrantError(
          fundingCheck.reason || 'Payment Processing cannot start without verified authorized grant funding.',
          409,
          'FUNDING_NOT_AUTHORIZED'
        );
      }

      let processingOutboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
        readyItems: [],
        invalidItems: [],
      };
      try {
        processingOutboxBatch = await prepareOutboxFn(transaction, fs, [
          {
            userId: existing.userId,
            transactionId: existing.id,
            referenceNumber: existing.referenceNumber,
            eventKey: `${existing.id}:PAYMENT_PROCESSING`,
            lifecycleStage: 'INITIATED',
            dispatchType: 'TRANSACTION',
            category: 'TRANSACTION',
            nowIso,
            payload: {
              title: 'Grant Payment Processing — Monvera',
              body: `Your approved Monvera Grant (${existing.referenceNumber}) of $${approvedAmt.toLocaleString('en-US', {
                minimumFractionDigits: 2,
              })} USD has entered payment processing.`,
              description: `Monvera Grant Payment Processing (${existing.referenceNumber})`,
              direction: 'INFO',
              actionUrl: '/dashboard?view=grants',
              amount: approvedAmt,
              currency: 'USD',
              senderName: 'Monvera Grant Treasury',
              recipientName: existing.fullLegalName,
              accountMasked: formatSafeOutboxAccountLabel(existing.permanentAccountNumber, 'Checking'),
            },
          },
        ]);
      } catch (outboxPrepErr: any) {
        console.warn(
          `[Outbox][GrantPaymentProcessing] Failed to prepare notification outbox batch for ${existing.id}:`,
          outboxPrepErr?.message || outboxPrepErr
        );
      }

      const processingAuditEntry: GrantAuditEntry = {
        action: 'PAYMENT_PROCESSING_STARTED',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: notes || 'Grant disbursement placed in Payment Processing.',
      };

      const updated: StoredGrantApplicationRecord = {
        ...existing,
        status: 'PAYMENT_PROCESSING',
        paymentStatus: 'PAYMENT_PROCESSING',
        reviewNotes: notes || existing.reviewNotes || null,
        updatedAt: nowIso,
        auditTrail: [
          ...existingAudit,
          processingAuditEntry,
        ],
      };

      transaction.set(grantRef, updated, { merge: true });
      transaction.set(
        lockRef,
        {
          status: 'PAYMENT_PROCESSING',
          active: true,
          hasApprovedGrant: true,
          approvedGrantId: existing.id,
          approvedReferenceNumber: existing.referenceNumber,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
        grantId: existing.id,
        grantReferenceNumber: existing.referenceNumber,
        programmeId: existing.programmeId,
        targetUserId: existing.userId,
        targetAccountNumber: existing.permanentAccountNumber,
        adminUid,
        adminEmail,
        amount: approvedAmt,
        entries: [processingAuditEntry],
      });
      try {
        outboxWriteResult = writeOutboxFn(transaction, processingOutboxBatch);
      } catch (outboxWriteErr: any) {
        console.warn(
          `[Outbox][GrantPaymentProcessing] Failed to enqueue notification outbox batch for ${existing.id}:`,
          outboxWriteErr?.message || outboxWriteErr
        );
        outboxWriteResult = null;
      }
      paymentNotifyContext = {
        event: 'PAYMENT_PROCESSING',
        outboxContext: 'GrantPaymentProcessing',
        outboxKey: existing.id,
        txId: existing.id,
        userId: existing.userId,
        amount: approvedAmt,
        referenceNumber: existing.referenceNumber,
        recipientName: existing.fullLegalName,
        accountNumber: existing.permanentAccountNumber,
      };

      return {
        record: updated,
        creditedNow: false,
        isDuplicateCredit: false,
        message: `Application ${existing.referenceNumber} moved to Payment Processing.`,
      };
    }

    // Target: PAID — must perform real atomic credit with verified reserve & idempotency
    if (currentStatus !== 'APPROVED' && currentStatus !== 'PAYMENT_PROCESSING' && currentStatus !== 'PAID') {
      throw makeGrantError(
        `Only APPROVED or PAYMENT_PROCESSING applications can be disbursed and marked PAID (current status: ${currentStatus}).`,
        409,
        'INVALID_STATUS_TRANSITION'
      );
    }

    if (!existing.userId || typeof existing.userId !== 'string' || !existing.userId.trim()) {
      throw makeGrantError(
        'Application is missing a valid customer account owner UID.',
        400,
        'INVALID_BENEFICIARY'
      );
    }

    const deterministicTxId = `tx_grant_${existing.id}`;
    const paymentReference = `MV-GRNT-PAY-${existing.referenceNumber}`;
    const ledgerId = `gle_${existing.id}`;
    const reserveDisbId = `grl_disb_${existing.id}`;

    // Fast-path: already disbursed & marked PAID returns idempotent duplicate immediately
    if (currentStatus === 'PAID' && (existing.credited || existing.creditedTransactionId)) {
      return {
        record: existing,
        creditedNow: false,
        isDuplicateCredit: true,
        message: `Application ${existing.referenceNumber} is already Paid (${existing.paymentReference || paymentReference}).`,
      };
    }

    const requestedAmount = roundUsd(Number(existing.requestedAmount ?? 0));
    const approvedAmount = roundUsd(Number(existing.approvedAmount ?? 0));
    if (
      !Number.isFinite(requestedAmount) ||
      requestedAmount <= 0 ||
      !Number.isFinite(approvedAmount) ||
      approvedAmount < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
      approvedAmount > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd ||
      approvedAmount > requestedAmount
    ) {
      throw makeGrantError('Application does not have a valid approved grant amount.', 400, 'INVALID_APPROVED_AMOUNT');
    }

    const userRef = fs.collection('users').doc(existing.userId);
    const accRef = fs.collection('accounts').doc(existing.userId);
    const txRef = fs.collection('transactions').doc(deterministicTxId);
    const ledgerRef = fs.collection(GRANT_LEDGER_COLLECTION).doc(ledgerId);
    const reserveDisbRef = fs.collection(GRANT_RESERVE_LEDGER_COLLECTION).doc(reserveDisbId);

    const [reserveSnap, userSnap, accSnap, txSnap, ledgerSnap, reserveDisbSnap] = await Promise.all([
      transaction.get(reserveRef),
      transaction.get(userRef),
      transaction.get(accRef),
      transaction.get(txRef),
      transaction.get(ledgerRef),
      transaction.get(reserveDisbRef),
    ]);

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const resolvedPan =
      sanitizeAccountNumber(
        userData.permanentAccountNumber || userData.accountNumber || existing.permanentAccountNumber
      ) || '1000000000';

    const uidAccData = accSnap.exists ? accSnap.data()! : null;

    const accAlreadyCredited =
      accSnap.exists && hasCreditedGrantEntry(uidAccData?.creditedGrants, existing.id);

    if (
      existing.credited ||
      existing.creditedTransactionId ||
      accAlreadyCredited ||
      txSnap.exists ||
      ledgerSnap.exists ||
      reserveDisbSnap.exists
    ) {
      if (currentStatus !== 'PAID') {
        const reconciled: StoredGrantApplicationRecord = {
          ...existing,
          status: 'PAID',
          paymentStatus: 'PAID',
          credited: true,
          creditedTransactionId: existing.creditedTransactionId || deterministicTxId,
          creditedAmount: existing.creditedAmount ?? approvedAmount,
          paymentReference: existing.paymentReference || paymentReference,
          paidAt: existing.paidAt || nowIso,
          updatedAt: nowIso,
        };
        transaction.set(grantRef, reconciled, { merge: true });
        return {
          record: reconciled,
          creditedNow: false,
          isDuplicateCredit: true,
          message: `Application ${existing.referenceNumber} was already credited; payment state reconciled without duplicate credit.`,
        };
      }
      return {
        record: existing,
        creditedNow: false,
        isDuplicateCredit: true,
        message: `Application ${existing.referenceNumber} is already Paid (${existing.paymentReference || paymentReference}).`,
      };
    }

    const reserveData = reserveSnap.exists ? (reserveSnap.data() as Record<string, unknown>) : null;
    const fundingCheck = isAuthorizedReserveSufficient(reserveData, approvedAmount);
    if (!fundingCheck.ok) {
      throw makeGrantError(
        fundingCheck.reason || 'Cannot mark Paid: authorized grant funding reserve has not been verified or is insufficient.',
        409,
        'FUNDING_NOT_AUTHORIZED'
      );
    }

    const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
      transaction,
      fs,
      userId: existing.userId,
      nowIso,
      prefetchedUserSnap: userSnap,
      prefetchedUidAccSnap: accSnap,
      fallbackAccountNumber: existing.permanentAccountNumber,
      fallbackEmail: existing.email,
      operationContext: 'grant_payment_paid',
      actorUid: adminUid,
      actorEmail: adminEmail || null,
    });

    if (migrationRes.status === 'CONFLICT') {
      migrationRes.applyConflictFlagsInTransaction(transaction);
      return {
        abortedForConflict: true as const,
        conflictReason:
          migrationRes.conflictReason ||
          'Conflicting account balances require manual reconciliation before grant disbursement.',
        creditedNow: false,
        isDuplicateCredit: false,
      };
    }

    if (migrationRes.status === 'OWNERSHIP_REJECTED') {
      throw makeGrantError(
        migrationRes.ownershipError || 'Legacy account ownership verification failed.',
        403,
        'LEGACY_OWNERSHIP_VERIFICATION_FAILED'
      );
    }

    const effectivePan = migrationRes.cleanPan || resolvedPan;
    const baseMetrics: BalanceMetrics =
      migrationRes.authoritativeData
        ? normalizeBalanceMetricsFromDoc(existing.userId, migrationRes.authoritativeData, effectivePan)
        : {
            checkingBalance: 0,
            savingsBalance: 0,
            investedBalance: 0,
            accruedEarnings: 0,
            totalBalance: 0,
            availableBalance: 0,
            pendingBalance: 0,
            loanBalance: 0,
            accounts: buildDefaultAccounts(existing.userId, 0, 0, effectivePan),
          };
    assertFiniteBalanceMetrics(baseMetrics);

    const newChecking = roundUsd(baseMetrics.checkingBalance + approvedAmount);
    const newAvailable = roundUsd(baseMetrics.availableBalance + approvedAmount);
    const newTotal = roundUsd(
      newChecking +
        baseMetrics.savingsBalance +
        baseMetrics.investedBalance +
        baseMetrics.accruedEarnings
    );

    const hasCheckingAccount = baseMetrics.accounts.some((a) => a.type === 'CHECKING');
    const updatedAccounts = hasCheckingAccount
      ? baseMetrics.accounts.map((a) =>
          a.type === 'CHECKING'
            ? { ...a, balance: newChecking, availableBalance: newAvailable }
            : a
        )
      : [
          ...buildDefaultAccounts(existing.userId, newChecking, baseMetrics.savingsBalance, effectivePan).slice(0, 1),
          ...baseMetrics.accounts,
        ];

    const updatedCreditedGrants = appendCreditedGrantEntry(uidAccData?.creditedGrants, existing.id);

    const creditTransaction: Transaction = {
      id: deterministicTxId,
      referenceNumber: paymentReference,
      clientRequestId: `grant_credit_${existing.id}`,
      type: 'DEPOSIT',
      amount: approvedAmount,
      currency: 'USD',
      status: 'COMPLETED',
      userId: existing.userId,
      senderUserId: 'monvera_grant_treasury',
      senderName: 'Monvera Grant Treasury',
      senderAccountNumber: 'MVB-GRANT-001',
      recipientUserId: existing.userId,
      recipientName: existing.fullLegalName,
      recipientAccountNumber: effectivePan,
      fee: 0,
      description: `Monvera Christmas & New Year Grant Disbursement (${existing.referenceNumber})`,
      category: 'Rewards',
      paymentProviderRef: paymentReference,
      createdAt: nowIso,
      completedAt: nowIso,
      metadata: {
        isGrantDisbursement: true,
        grantId: existing.id,
        grantReferenceNumber: existing.referenceNumber,
        programmeId: existing.programmeId,
        verifiedFundingSource: fundingCheck.sourceName,
        approvedByUid: adminUid,
        creditedAt: nowIso,
      },
    };

    let outboxBatch: Awaited<ReturnType<typeof prepareNotificationOutboxBatch>> = {
      readyItems: [],
      invalidItems: [],
    };
    try {
      outboxBatch = await prepareOutboxFn(transaction, fs, [
        {
          userId: existing.userId,
          transactionId: deterministicTxId,
          referenceNumber: paymentReference,
          eventKey: `${deterministicTxId}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'MONEY_RECEIVED',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Grant Disbursed — Monvera',
            body: buildGrantDisbursedMessage({
              recipientName: existing.fullLegalName,
              referenceNumber: existing.referenceNumber,
              amount: approvedAmount,
              requestedAmount,
              paymentReference,
              destinationLabel: formatSafeOutboxAccountLabel(effectivePan, 'Checking'),
              currency: existing.currency || 'USD',
            }),
            description: `Monvera Grant Disbursement (${existing.referenceNumber})`,
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=transactions',
            amount: approvedAmount,
            currency: existing.currency || 'USD',
            senderName: 'Monvera Grant Treasury',
            recipientName: existing.fullLegalName,
            accountMasked: formatSafeOutboxAccountLabel(effectivePan, 'Checking'),
          },
        },
      ]);
    } catch (outboxPrepErr: any) {
      console.warn(
        `[Outbox][GrantDisbursement] Failed to prepare notification outbox batch for transaction ${deterministicTxId}:`,
        outboxPrepErr?.message || outboxPrepErr
      );
    }

    const rawPrevTotalDisbursed = Number(reserveData?.totalDisbursed ?? 0);
    const safePrevTotalDisbursed =
      Number.isFinite(rawPrevTotalDisbursed) && rawPrevTotalDisbursed > 0 ? rawPrevTotalDisbursed : 0;
    const newReserveBalance = roundUsd(fundingCheck.availableBalance - approvedAmount);
    const paidAuditEntries: GrantAuditEntry[] = [
      {
        action: 'GRANT_CREDITED',
        actorUid: adminUid,
        actorRole: 'system',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: `Credited $${approvedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} USD from verified reserve (${fundingCheck.sourceName}); Tx: ${deterministicTxId}, Ref: ${paymentReference}.`,
      },
      {
        action: 'PAYMENT_STATUS_UPDATED',
        actorUid: adminUid,
        actorRole: 'admin',
        actorEmail: adminEmail || undefined,
        timestamp: nowIso,
        details: `Disbursed and marked PAID (${paymentReference}).`,
      },
    ];

    const paidRecord: StoredGrantApplicationRecord = {
      ...existing,
      status: 'PAID',
      paymentStatus: 'PAID',
      paymentReference,
      credited: true,
      creditedAmount: approvedAmount,
      creditedTransactionId: deterministicTxId,
      paidAt: nowIso,
      creditHoldReason: null,
      fundingReserveId: DEFAULT_GRANT_RESERVE_ID,
      reviewNotes: notes || existing.reviewNotes || null,
      updatedAt: nowIso,
      auditTrail: [
        ...existingAudit,
        ...paidAuditEntries,
      ],
    };

    transaction.set(
      reserveRef,
      {
        availableBalance: newReserveBalance,
        totalDisbursed: roundUsd(safePrevTotalDisbursed + approvedAmount),
        updatedAt: nowIso,
      },
      { merge: true }
    );
    transaction.set(reserveDisbRef, {
      id: reserveDisbId,
      reserveId: DEFAULT_GRANT_RESERVE_ID,
      action: 'RESERVE_DISBURSEMENT',
      amount: roundUsd(-approvedAmount),
      balanceAfter: newReserveBalance,
      currency: 'USD',
      fundingSource: fundingCheck.sourceName,
      fundingReference: paymentReference,
      fundingAuthorized: true,
      actorUid: adminUid,
      actorEmail: adminEmail || null,
      notes: `Grant disbursement for ${existing.referenceNumber} (Tx: ${deterministicTxId}).`,
      timestamp: nowIso,
    });

    transaction.set(
      accRef,
      {
        userId: existing.userId,
        permanentAccountNumber: effectivePan,
        checkingBalance: newChecking,
        savingsBalance: baseMetrics.savingsBalance,
        investedBalance: baseMetrics.investedBalance,
        accruedEarnings: baseMetrics.accruedEarnings,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: baseMetrics.pendingBalance,
        loanBalance: baseMetrics.loanBalance ?? 0,
        accounts: updatedAccounts,
        creditedGrants: updatedCreditedGrants,
        ...migrationRes.uidMigrationFields,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    migrationRes.applyLegacyRetirementInTransaction(transaction);

    transaction.set(txRef, creditTransaction);
    transaction.set(ledgerRef, {
      id: ledgerId,
      transactionId: deterministicTxId,
      grantId: existing.id,
      grantReferenceNumber: existing.referenceNumber,
      paymentReference,
      userId: existing.userId,
      accountId: `acc_chk_${existing.userId}`,
      entryType: 'CREDIT',
      amount: approvedAmount,
      currency: 'USD',
      balanceAfter: newChecking,
      fundingSource: fundingCheck.sourceName,
      fundingReserveId: DEFAULT_GRANT_RESERVE_ID,
      approvedByUid: adminUid,
      timestamp: nowIso,
    });

    transaction.set(grantRef, paidRecord, { merge: true });
    transaction.set(
      lockRef,
      {
        userId: existing.userId,
        active: false,
        hasApprovedGrant: true,
        approvedGrantId: existing.id,
        approvedReferenceNumber: existing.referenceNumber,
        hasPaidGrant: true,
        lastGrantId: existing.id,
        status: 'PAID',
        updatedAt: nowIso,
      },
      { merge: true }
    );

    writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
      grantId: existing.id,
      grantReferenceNumber: existing.referenceNumber,
      programmeId: existing.programmeId,
      targetUserId: existing.userId,
      targetAccountNumber: effectivePan,
      adminUid,
      adminEmail,
      amount: approvedAmount,
      entries: paidAuditEntries,
    });

    try {
      outboxWriteResult = writeOutboxFn(transaction, outboxBatch);
    } catch (outboxWriteErr: any) {
      console.warn(
        `[Outbox][GrantDisbursement] Failed to enqueue notification outbox batch for transaction ${deterministicTxId}:`,
        outboxWriteErr?.message || outboxWriteErr
      );
      outboxWriteResult = null;
    }
    paymentNotifyContext = {
      event: 'PAID',
      outboxContext: 'GrantDisbursement',
      outboxKey: deterministicTxId,
      txId: deterministicTxId,
      userId: existing.userId,
      amount: approvedAmount,
      requestedAmount,
      referenceNumber: existing.referenceNumber,
      paymentReference,
      recipientName: existing.fullLegalName,
      accountNumber: effectivePan,
    };

    return {
      record: paidRecord,
      creditedNow: true,
      isDuplicateCredit: false,
      message: `Grant ${existing.referenceNumber} disbursed ($${approvedAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} USD) and marked PAID (${paymentReference}).`,
    };
  });

  if ('abortedForConflict' in outcome && outcome.abortedForConflict) {
    throw makeGrantError(outcome.conflictReason, 409, 'ACCOUNT_RECONCILIATION_REQUIRED');
  }

  if (paymentNotifyContext) {
    const pc = paymentNotifyContext as {
      event: 'PAYMENT_PROCESSING' | 'PAID';
      outboxContext: string;
      outboxKey: string;
      txId: string;
      userId: string;
      amount: number;
      requestedAmount?: number;
      referenceNumber: string;
      paymentReference?: string;
      recipientName: string;
      accountNumber: string;
    };
    reportOutboxPreparationIssues(pc.outboxContext, pc.outboxKey, outboxWriteResult);

    if (pc.event === 'PAYMENT_PROCESSING') {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_processing_${pc.txId}`,
          userId: pc.userId,
          title: 'Grant Payment Processing',
          message: `Your approved Monvera Grant (${pc.referenceNumber}) for $${pc.amount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD has entered payment processing.`,
          type: 'TRANSACTION',
          severity: 'info',
          createdAt: nowIso,
          referenceId: pc.referenceNumber,
          actionView: 'grants',
          actionRecordId: pc.txId,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'GRANT_PAYMENT_PROCESSING',
            customerName: pc.recipientName,
            senderName: 'Monvera Grant Treasury',
            recipientName: pc.recipientName,
            accountNumberMasked: maskAccountNumber(pc.accountNumber),
            amount: pc.amount,
            currency: 'USD',
            status: 'PAYMENT_PROCESSING',
            referenceNumber: pc.referenceNumber,
            date: nowIso,
          },
        },
        deps,
        'GrantPaymentProcessing'
      );
    } else if (pc.event === 'PAID' && outcome.creditedNow && pc.paymentReference) {
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_${pc.txId}`,
          userId: pc.userId,
          title: 'Grant Disbursed to Checking Account',
          message: buildGrantDisbursedMessage({
            recipientName: pc.recipientName,
            referenceNumber: pc.referenceNumber,
            amount: pc.amount,
            requestedAmount: pc.requestedAmount,
            paymentReference: pc.paymentReference,
            destinationLabel: 'your MONVERA Checking Account',
            currency: 'USD',
          }),
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: nowIso,
          referenceId: pc.paymentReference,
          actionView: 'grants',
          actionRecordId: pc.txId,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'GRANT_DISBURSEMENT',
            customerName: pc.recipientName,
            senderName: 'Monvera Grant Treasury',
            recipientName: pc.recipientName,
            destinationLabel: 'Monvera Checking Account',
            accountNumberMasked: maskAccountNumber(pc.accountNumber),
            transactionType: 'DEPOSIT',
            direction: 'CREDIT',
            amount: pc.amount,
            currency: 'USD',
            status: 'COMPLETED',
            referenceNumber: pc.paymentReference,
            date: nowIso,
          },
        },
        deps,
        'GrantDisbursement'
      );
      await dispatchGrantSupportMessage(
        {
          id: `msg_grant_disbursed_${pc.txId}`,
          userId: pc.userId,
          message: buildGrantDisbursedSupportMessage({
            recipientName: pc.recipientName,
            referenceNumber: pc.referenceNumber,
            amount: pc.amount,
            requestedAmount: pc.requestedAmount,
            paymentReference: pc.paymentReference,
            destinationLabel: 'your MONVERA Checking Account',
            currency: 'USD',
          }),
          timestamp: nowIso,
          eventType: 'GRANT_DISBURSEMENT',
          referenceId: pc.paymentReference,
          grantId: pc.txId,
          userAccountNumber: pc.accountNumber,
        },
        deps,
        'GrantDisbursement'
      );
    }
  }

  return {
    application: toAdminGrantView(outcome.record),
    creditedNow: outcome.creditedNow,
    isDuplicateCredit: outcome.isDuplicateCredit,
    message: outcome.message,
  };
}
