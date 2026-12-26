import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, adminAuth, isFirebaseAdminConfigured } from './firebaseAdmin';
import { db } from './db';
import {
  Transaction,
  BankAccount,
  BalanceMetrics,
  LoanApplication,
  NotificationItem,
  InvestmentPlan,
  InvestmentTermDays,
  CardItem,
  UserProfile,
  WithdrawalSupportRecord,
  LinkedBankAccountApplication,
  CardActivationRequest,
} from '../src/types';
import { evaluateAndProcessWelcomeReward } from './welcomeRewardService';
import {
  persistCustomerNotification,
  persistCustomerNotificationDetailed,
  prepareCustomerNotificationsBatch,
  writePreparedCustomerNotificationsBatchInTransaction,
  upsertCustomerNotificationInMemory,
  maskAccountNumber,
  type PersistNotificationInput,
} from './services/notificationStore';
import {
  ServerNotificationDispatcher,
  serverNotificationDispatcher,
  buildTransactionLifecycleEventKey,
} from './services/notificationDispatcher';
import {
  prepareNotificationOutboxBatch,
  writePreparedNotificationOutboxBatchInTransaction,
  type CreateOutboxRecordInput,
  type WrittenOutboxBatchResult,
} from './services/notificationOutbox';
import { resolveAndMigrateAuthoritativeAccountInTransaction } from './accountMigration';

export interface ServerTransactionDeps {
  firestore?: Firestore;
  isAdminConfigured?: () => boolean;
  persistNotificationDetailed?: typeof persistCustomerNotificationDetailed;
  notificationDispatcher?: Pick<ServerNotificationDispatcher, 'dispatch' | 'dispatchNotification'>;
}

export type ClassifiedFirestoreErrorCode =
  | 'DATABASE_UNCONFIGURED'
  | 'FIRESTORE_QUOTA_EXCEEDED'
  | 'FIRESTORE_PERMISSION_DENIED'
  | 'FIRESTORE_UNAVAILABLE'
  | 'FIRESTORE_INDEX_REQUIRED'
  | 'DATABASE_READ_ERROR';

export interface ClassifiedFirestoreReadError {
  errorCode: ClassifiedFirestoreErrorCode;
  firestoreCode: string;
  reason: string;
  retryable: boolean;
  statusCode: number;
}

export function classifyFirestoreReadError(err: any): ClassifiedFirestoreReadError {
  const rawCode = err?.code;
  const codeStr = typeof rawCode === 'string' ? rawCode.toUpperCase() : String(rawCode ?? '');
  const msg = String(err?.message || err || '');
  const lowerMsg = msg.toLowerCase();

  if (
    lowerMsg.includes('firebase admin sdk is not configured') ||
    lowerMsg.includes('firestore is unavailable') ||
    lowerMsg.includes('database service unavailable')
  ) {
    return {
      errorCode: 'DATABASE_UNCONFIGURED',
      firestoreCode: codeStr || 'UNCONFIGURED',
      reason: 'Firebase Admin database service is not configured',
      retryable: false,
      statusCode: 503,
    };
  }

  if (
    rawCode === 8 ||
    codeStr === 'RESOURCE_EXHAUSTED' ||
    codeStr === '8' ||
    lowerMsg.includes('resource_exhausted') ||
    lowerMsg.includes('quota exceeded')
  ) {
    return {
      errorCode: 'FIRESTORE_QUOTA_EXCEEDED',
      firestoreCode: 'RESOURCE_EXHAUSTED',
      reason: 'Firestore read quota exceeded',
      retryable: false,
      statusCode: 503,
    };
  }

  if (
    rawCode === 7 ||
    rawCode === 16 ||
    codeStr === 'PERMISSION_DENIED' ||
    codeStr === 'UNAUTHENTICATED' ||
    codeStr === '7' ||
    codeStr === '16' ||
    lowerMsg.includes('permission_denied') ||
    lowerMsg.includes('missing or insufficient permissions') ||
    lowerMsg.includes('unauthenticated')
  ) {
    return {
      errorCode: 'FIRESTORE_PERMISSION_DENIED',
      firestoreCode: rawCode === 16 || codeStr === 'UNAUTHENTICATED' ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED',
      reason: 'database authorization or permission denied',
      retryable: false,
      statusCode: 503,
    };
  }

  if (
    rawCode === 9 ||
    codeStr === 'FAILED_PRECONDITION' ||
    codeStr === '9' ||
    lowerMsg.includes('failed_precondition') ||
    lowerMsg.includes('requires an index')
  ) {
    return {
      errorCode: 'FIRESTORE_INDEX_REQUIRED',
      firestoreCode: 'FAILED_PRECONDITION',
      reason: 'required Firestore precondition or index missing',
      retryable: false,
      statusCode: 503,
    };
  }

  if (
    rawCode === 4 ||
    rawCode === 10 ||
    rawCode === 13 ||
    rawCode === 14 ||
    codeStr === 'DEADLINE_EXCEEDED' ||
    codeStr === 'UNAVAILABLE' ||
    codeStr === 'ABORTED' ||
    codeStr === 'INTERNAL' ||
    codeStr === '4' ||
    codeStr === '10' ||
    codeStr === '13' ||
    codeStr === '14' ||
    lowerMsg.includes('deadline_exceeded') ||
    lowerMsg.includes('unavailable') ||
    lowerMsg.includes('etimedout') ||
    lowerMsg.includes('econnreset') ||
    lowerMsg.includes('econnrefused') ||
    lowerMsg.includes('socket hang up')
  ) {
    return {
      errorCode: 'FIRESTORE_UNAVAILABLE',
      firestoreCode: codeStr || 'UNAVAILABLE',
      reason: 'Firestore service temporarily unavailable or timed out',
      retryable: true,
      statusCode: 503,
    };
  }

  return {
    errorCode: 'DATABASE_READ_ERROR',
    firestoreCode: codeStr || 'UNKNOWN',
    reason: 'unexpected database read failure',
    retryable: false,
    statusCode: 503,
  };
}

function toTimestampMs(value: unknown): number {
  if (!value) return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof value === 'object') {
    const obj = value as { toDate?: () => Date; _seconds?: number; seconds?: number };
    if (typeof obj.toDate === 'function') {
      try {
        const ms = obj.toDate().getTime();
        return Number.isFinite(ms) ? ms : 0;
      } catch {
        return 0;
      }
    }
    if (typeof obj._seconds === 'number') return obj._seconds * 1000;
    if (typeof obj.seconds === 'number') return obj.seconds * 1000;
  }
  const parsed = new Date(String(value)).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

const ADMIN_QUEUE_COALESCE_TTL_MS = 2500;

interface AdminQueueReadBucket {
  bankAppsInflight?: Promise<LinkedBankAccountApplication[]>;
  bankAppsRecent?: { data: LinkedBankAccountApplication[]; fetchedAt: number };
  cardActInflight?: Promise<CardActivationRequest[]>;
  cardActRecent?: { data: CardActivationRequest[]; fetchedAt: number };
}

const adminQueueReadBuckets = new WeakMap<object, AdminQueueReadBucket>();

function getAdminQueueReadBucket(fs: Firestore): AdminQueueReadBucket {
  let bucket = adminQueueReadBuckets.get(fs as unknown as object);
  if (!bucket) {
    bucket = {};
    adminQueueReadBuckets.set(fs as unknown as object, bucket);
  }
  return bucket;
}

export function invalidateAdminQueueReadCache(
  target: 'bank_account_applications' | 'card_activation_requests' | 'all' = 'all',
  fs?: Firestore
): void {
  const resolvedFs = fs || (isFirebaseAdminConfigured() ? adminFirestore : null);
  if (!resolvedFs) return;
  const bucket = adminQueueReadBuckets.get(resolvedFs as unknown as object);
  if (!bucket) return;
  if (target === 'bank_account_applications' || target === 'all') {
    bucket.bankAppsRecent = undefined;
    bucket.bankAppsInflight = undefined;
  }
  if (target === 'card_activation_requests' || target === 'all') {
    bucket.cardActRecent = undefined;
    bucket.cardActInflight = undefined;
  }
}

async function readWithTransientRetry<T>(fn: () => Promise<T>, maxRetries = 1): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastErr = err;
      const classified = classifyFirestoreReadError(err);
      if (!classified.retryable || attempt >= maxRetries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastErr;
}

function buildClassifiedAdminReadError(subject: string, err: any): Error {
  const classified = classifyFirestoreReadError(err);
  return Object.assign(
    new Error(`Database read error: unable to retrieve ${subject} (${classified.reason}).`),
    {
      statusCode: classified.statusCode,
      errorCode: classified.errorCode,
      firestoreCode: classified.firestoreCode,
    }
  );
}

async function readAllBankAccountApplicationsShared(
  fs: Firestore
): Promise<LinkedBankAccountApplication[]> {
  const bucket = getAdminQueueReadBucket(fs);
  const now = Date.now();
  if (bucket.bankAppsRecent && now - bucket.bankAppsRecent.fetchedAt < ADMIN_QUEUE_COALESCE_TTL_MS) {
    return bucket.bankAppsRecent.data.map((item) => ({ ...item }));
  }
  if (bucket.bankAppsInflight) {
    const shared = await bucket.bankAppsInflight;
    return shared.map((item) => ({ ...item }));
  }

  const inflight = (async () => {
    const snap = await readWithTransientRetry(() =>
      fs.collection('bank_account_applications').get()
    );
    const list = snap.docs.map((doc) => ({
      ...((doc.data() || {}) as LinkedBankAccountApplication),
      id: doc.id,
    }));
    list.sort((a, b) => toTimestampMs(b.submittedAt) - toTimestampMs(a.submittedAt));
    bucket.bankAppsRecent = { data: list, fetchedAt: Date.now() };
    return list;
  })();

  bucket.bankAppsInflight = inflight;
  try {
    const result = await inflight;
    return result.map((item) => ({ ...item }));
  } finally {
    if (bucket.bankAppsInflight === inflight) {
      bucket.bankAppsInflight = undefined;
    }
  }
}

function reportOutboxPreparationIssues(
  context: string,
  txId: string,
  outboxWrite: WrittenOutboxBatchResult | null
): void {
  if (!outboxWrite || outboxWrite.invalidItems.length === 0) return;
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

function formatSafeOutboxAccountLabel(accountNumber?: string | null, label?: string | null): string {
  const masked = maskAccountNumber(accountNumber);
  const cleanLabel = typeof label === 'string' ? label.trim().slice(0, 36) : '';
  return cleanLabel ? `${cleanLabel} (${masked})` : masked;
}

export interface TransferParams {
  senderUid: string;
  recipientIdentifier: string; // Recipient UID, account number, username, or email
  recipientUserId?: string;
  recipientAccountNumber?: string;
  recipientUsername?: string;
  amount: number;
  description?: string;
  category?: string;
  referenceNumber?: string;
}

export interface TransferNotificationStatus {
  senderPersisted: boolean;
  recipientPersisted: boolean;
  warning?: string;
}

export interface TransferResult {
  success: boolean;
  transaction?: Transaction;
  senderBalanceMetrics?: BalanceMetrics;
  recipientBalanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  senderNotification?: NotificationItem | null;
  recipientNotification?: NotificationItem | null;
  notificationStatus?: TransferNotificationStatus;
  errorCode?: string;
  error?: string;
}

export interface WithdrawalParams {
  userId: string;
  amount: number;
  sourceAccountType?: 'CHECKING' | 'SAVINGS';
  destinationType?: string;
  destinationLabel: string;
  accountOrIban: string;
  cardBrand?: string;
  routingNumber?: string;
  referenceNumber?: string;
  cardHolder?: string;
  cardExpiry?: string;
  cardCvv?: string;
  zipCode?: string;
  bankAccountId?: string;
  bankName?: string;
  accountHolderName?: string;
}

export interface WithdrawalResult {
  success: boolean;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  errorCode?: string;
  error?: string;
}

/**
 * Builds standard 2-account BankAccount structure if not present on account document
 */
function buildDefaultAccounts(userId: string, checking: number, savings: number, invested = 0, userAcc = '1000000000'): BankAccount[] {
  return [
    {
      id: `acc_chk_${userId}`,
      userId,
      type: 'CHECKING',
      accountNumber: userAcc,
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
      accountNumber: userAcc.length >= 7 ? `10${userAcc.slice(2, -3)}991` : '1000000991',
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

export function isCanonicalAuthUid(candidateId?: string): boolean {
  if (!candidateId || typeof candidateId !== 'string') return false;
  const clean = candidateId.trim();
  if (clean.length < 20 || clean.length > 128) return false;
  if (/^\d+$/.test(clean)) return false; // Account numbers are not UIDs
  if (
    clean.startsWith('usr_') ||
    clean.startsWith('acc_') ||
    clean.startsWith('test_') ||
    clean.startsWith('probe_') ||
    clean.startsWith('admin_') ||
    clean.startsWith('monvera_')
  ) {
    return false;
  }
  return /^[A-Za-z0-9_-]{20,128}$/.test(clean);
}

export interface RecipientResolveResult {
  success: boolean;
  uid?: string;
  data?: any;
  error?: string;
  isAmbiguous?: boolean;
}

/**
 * Resolves a recipient user document from Firestore users collection and verifies canonical Auth UID.
 * Enforces strict uniqueness: if multiple users match the same username/email/account number,
 * it halts immediately with an ambiguity error to prevent misplaced transfers.
 */
export async function resolveRecipientUser(
  rawTarget: string,
  deps?: ServerTransactionDeps
): Promise<RecipientResolveResult> {
  if (!rawTarget || !rawTarget.trim()) {
    return { success: false, error: 'Recipient account number, username, email, or customer ID is required.' };
  }
  const targetStr = rawTarget.trim();
  const cleanNoAt = targetStr.replace(/^@/, '').trim();
  const cleanTarget = cleanNoAt.toLowerCase();
  const cleanDigits = targetStr.replace(/[-\s]/g, '');

  const fs = deps?.firestore || adminFirestore;
  const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();

  if (adminConfigured) {
    const usersCol = fs.collection('users');
    const accountsCol = fs.collection('accounts');

    // Strategy 1: Direct document ID lookup in users/accounts or Firebase Admin Auth (skip when clearly @handle or email)
    if (!targetStr.startsWith('@') && !targetStr.includes('@')) {
      try {
        const [directUserSnap, directAccSnap] = await Promise.all([
          usersCol.doc(targetStr).get(),
          accountsCol.doc(targetStr).get(),
        ]);

        if (directUserSnap.exists) {
          const userData = directUserSnap.data() || {};
          const canonicalUid = directUserSnap.id;
          const permanentAcc = userData.permanentAccountNumber || userData.accountNumber || '1000000000';
          const fName = userData.firstName || 'Monvera';
          const lName = userData.lastName || 'Customer';

          return {
            success: true,
            uid: canonicalUid,
            data: {
              ...userData,
              id: canonicalUid,
              uid: canonicalUid,
              firstName: fName,
              lastName: lName,
              fullName: userData.fullName || `${fName} ${lName}`.trim(),
              permanentAccountNumber: permanentAcc,
              email: userData.email,
              username: userData.username || cleanTarget,
            },
          };
        }

        if (directAccSnap.exists) {
          const accData = directAccSnap.data() || {};
          const canonicalUid = accData.userId || directAccSnap.id;
          const uSnap = await usersCol.doc(canonicalUid).get();
          const userData = uSnap.exists ? uSnap.data() || {} : {};
          const permanentAcc = accData.permanentAccountNumber || accData.accountNumber || userData.permanentAccountNumber || '1000000000';
          const fName = userData.firstName || 'Monvera';
          const lName = userData.lastName || 'Customer';

          return {
            success: true,
            uid: canonicalUid,
            data: {
              ...accData,
              ...userData,
              id: canonicalUid,
              uid: canonicalUid,
              firstName: fName,
              lastName: lName,
              fullName: userData.fullName || `${fName} ${lName}`.trim(),
              permanentAccountNumber: permanentAcc,
              email: userData.email || accData.email,
              username: userData.username || cleanTarget,
            },
          };
        }

        if (isCanonicalAuthUid(targetStr)) {
          try {
            const authUser = await adminAuth.getUser(targetStr);
            if (authUser) {
              const uSnap = await usersCol.doc(authUser.uid).get();
              const uData = uSnap.exists ? uSnap.data() || {} : {};
              const fName = uData.firstName || authUser.displayName?.split(' ')[0] || 'Monvera';
              const lName = uData.lastName || authUser.displayName?.split(' ').slice(1).join(' ') || 'Customer';
              return {
                success: true,
                uid: authUser.uid,
                data: {
                  ...uData,
                  id: authUser.uid,
                  uid: authUser.uid,
                  firstName: fName,
                  lastName: lName,
                  fullName: uData.fullName || `${fName} ${lName}`.trim(),
                  permanentAccountNumber: uData.permanentAccountNumber || '1000000000',
                  email: uData.email || authUser.email,
                  username: uData.username || cleanTarget,
                },
              };
            }
          } catch {}
        }
      } catch {}
    }

    // Strategy 2: Exact Account Number Lookup (parallelized across permanentAccountNumber & legacy fields)
    if (cleanDigits && /^\d{6,14}$/.test(cleanDigits)) {
      const matchesMap = new Map<string, { uid: string; data: any }>();
      try {
        const [qPerm, qLegacy, qAcc, directAccNumSnap] = await Promise.all([
          usersCol.where('permanentAccountNumber', '==', cleanDigits).get(),
          usersCol.where('accountNumber', '==', cleanDigits).get(),
          accountsCol.where('permanentAccountNumber', '==', cleanDigits).get(),
          accountsCol.doc(cleanDigits).get(),
        ]);
        qPerm.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') matchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        qLegacy.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') matchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        qAcc.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.userId || d.uid || doc.id;
          if (uid && uid !== 'usr_admin' && !matchesMap.has(uid)) matchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        if (directAccNumSnap.exists) {
          const d = directAccNumSnap.data() || {};
          const uid = d.userId || d.uid || cleanDigits;
          if (uid && uid !== 'usr_admin' && !matchesMap.has(uid)) {
            matchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
          }
        }
      } catch {}

      const matches = Array.from(matchesMap.values());
      if (matches.length > 1) {
        return {
          success: false,
          error: `Multiple customer profiles found for account number ${cleanDigits}. Recipient resolution is ambiguous. Transaction aborted.`,
          isAmbiguous: true,
        };
      }
      if (matches.length === 1) {
        const matched = matches[0];
        return {
          success: true,
          uid: matched.uid,
          data: matched.data,
        };
      }
    }

    // Strategy 3: Email Lookup (parallelized)
    if (cleanTarget.includes('@')) {
      const emailMatchesMap = new Map<string, { uid: string; data: any }>();
      try {
        const [qEmail, qEmailRaw, authUser] = await Promise.all([
          usersCol.where('email', '==', cleanTarget).get(),
          targetStr.toLowerCase() !== cleanTarget
            ? usersCol.where('email', '==', targetStr.toLowerCase()).get()
            : Promise.resolve(null),
          adminAuth.getUserByEmail(cleanTarget).catch(() => null),
        ]);
        qEmail.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') emailMatchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        if (qEmailRaw) {
          qEmailRaw.docs.forEach((doc) => {
            const d = doc.data() || {};
            const uid = d.uid || d.id || doc.id;
            if (uid && uid !== 'usr_admin' && !emailMatchesMap.has(uid)) emailMatchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
          });
        }
        if (authUser && authUser.uid !== 'usr_admin' && !emailMatchesMap.has(authUser.uid)) {
          const uDoc = await usersCol.doc(authUser.uid).get();
          const uData = uDoc.exists ? uDoc.data() || {} : {};
          emailMatchesMap.set(authUser.uid, {
            uid: authUser.uid,
            data: { ...uData, id: authUser.uid, uid: authUser.uid, email: cleanTarget },
          });
        }
      } catch {}

      const matches = Array.from(emailMatchesMap.values());
      if (matches.length > 1) {
        return {
          success: false,
          error: `Multiple customer accounts found for email "${cleanTarget}". Recipient resolution is ambiguous. Please specify their permanent account number.`,
          isAmbiguous: true,
        };
      }
      if (matches.length === 1) {
        const matched = matches[0];
        return {
          success: true,
          uid: matched.uid,
          data: matched.data,
        };
      }
    }

    // Strategy 4: Username Lookup with Duplicate Ambiguity Detection (parallelized)
    if (cleanTarget.length >= 2) {
      const usernameMatchesMap = new Map<string, { uid: string; data: any }>();
      try {
        const [qUserLower, qUser, qRaw] = await Promise.all([
          usersCol.where('usernameLower', '==', cleanTarget).get(),
          usersCol.where('username', '==', cleanTarget).get(),
          cleanNoAt !== cleanTarget ? usersCol.where('username', '==', cleanNoAt).get() : Promise.resolve(null),
        ]);
        qUserLower.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') usernameMatchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        qUser.docs.forEach((doc) => {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') usernameMatchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
        });
        if (qRaw) {
          qRaw.docs.forEach((doc) => {
            const d = doc.data() || {};
            const uid = d.uid || d.id || doc.id;
            if (uid && uid !== 'usr_admin' && !usernameMatchesMap.has(uid)) usernameMatchesMap.set(uid, { uid, data: { ...d, id: uid, uid } });
          });
        }
      } catch {}

      const matches = Array.from(usernameMatchesMap.values());
      if (matches.length > 1) {
        return {
          success: false,
          error: `Multiple customer accounts found matching username "@${cleanNoAt}". To protect your funds, please specify the recipient's exact permanent account number or email address.`,
          isAmbiguous: true,
        };
      }
      if (matches.length === 1) {
        const matched = matches[0];
        const memUser = db.users.get(matched.uid);
        const mergedData = {
          ...(memUser || {}),
          ...matched.data,
          firstName: matched.data.firstName || memUser?.firstName,
          lastName: matched.data.lastName || memUser?.lastName,
          permanentAccountNumber: matched.data.permanentAccountNumber || memUser?.permanentAccountNumber,
          username: matched.data.username || memUser?.username,
        };
        return {
          success: true,
          uid: matched.uid,
          data: mergedData,
        };
      }

      // Fallback scan: case-insensitive username or account lookup across Firestore profiles
      try {
        const fallbackSnap = await usersCol.limit(60).get();
        for (const doc of fallbackSnap.docs) {
          const d = doc.data() || {};
          const uid = d.uid || d.id || doc.id;
          if (uid && uid !== 'usr_admin') {
            const uName = (d.username || '').toLowerCase().replace(/^@/, '');
            const uAcc = (d.permanentAccountNumber || d.accountNumber || '').replace(/[-\s]/g, '');
            const uEmail = (d.email || '').toLowerCase();
            if (uName === cleanTarget || (cleanDigits && uAcc === cleanDigits) || (cleanTarget.includes('@') && uEmail === cleanTarget)) {
              const memUser = db.users.get(uid);
              const mergedData = {
                ...(memUser || {}),
                ...d,
                firstName: d.firstName || memUser?.firstName,
                lastName: d.lastName || memUser?.lastName,
                permanentAccountNumber: d.permanentAccountNumber || memUser?.permanentAccountNumber,
                username: d.username || memUser?.username,
                id: uid,
                uid,
              };
              return {
                success: true,
                uid,
                data: mergedData,
              };
            }
          }
        }
      } catch {}
    }
  }

  // Strategy 5: In-Memory / Seed DB Fallback
  const inMemUsers = Array.from(db.users.values()).filter((u) => u.id !== 'usr_admin' && u.role !== 'super_admin');
  const matchedInMem = inMemUsers.find((u) => {
    const acc = (u.permanentAccountNumber || '').replace(/[-\s]/g, '');
    const uname = (u.username || '').toLowerCase().replace(/^@/, '');
    const em = (u.email || '').toLowerCase();
    return (
      u.id === targetStr ||
      (cleanDigits && acc === cleanDigits) ||
      (cleanTarget && uname === cleanTarget) ||
      (cleanTarget && em === cleanTarget)
    );
  });
  if (matchedInMem) {
    return {
      success: true,
      uid: matchedInMem.id,
      data: matchedInMem,
    };
  }

  return {
    success: false,
    error: `Recipient "${rawTarget}" not found in Monvera directory. Please verify the account number, username, or email.`,
  };
}

/**
 * Server-authoritative Monvera-to-Monvera transfer inside a single Firestore transaction.
 */
export async function executeServerTransfer(
  params: TransferParams,
  deps?: ServerTransactionDeps
): Promise<TransferResult> {
  const {
    senderUid,
    recipientIdentifier,
    recipientUserId,
    recipientAccountNumber,
    recipientUsername,
    amount,
    description,
    category,
    referenceNumber,
  } = params;
  const transferAmount = Number(amount);

  if (!senderUid || isNaN(transferAmount) || transferAmount <= 0) {
    return { success: false, error: 'Sender ID and a positive transfer amount are required.' };
  }

  const fs = deps?.firestore || adminFirestore;
  const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();

  // 1. Concurrently resolve sender profile and direct recipient UID (when supplied & verified)
  const cleanDirectRecipUid = typeof recipientUserId === 'string' ? recipientUserId.trim() : '';
  const canUseDirectRecipRead =
    adminConfigured &&
    Boolean(cleanDirectRecipUid) &&
    cleanDirectRecipUid !== 'usr_admin' &&
    cleanDirectRecipUid !== senderUid;

  const [senderDocSnap, directRecipSnap] = adminConfigured
    ? await Promise.all([
        fs.collection('users').doc(senderUid).get().catch(() => null),
        canUseDirectRecipRead
          ? fs.collection('users').doc(cleanDirectRecipUid).get().catch(() => null)
          : Promise.resolve(null),
      ])
    : [null, null];

  let recipientRecord: RecipientResolveResult | null = null;
  if (directRecipSnap && directRecipSnap.exists) {
    const rData = directRecipSnap.data() || {};
    const canonicalUid = directRecipSnap.id;
    const expectedAcc = (recipientAccountNumber || '').replace(/[-\s]/g, '');
    const actualAcc = String(rData.permanentAccountNumber || rData.accountNumber || '').replace(/[-\s]/g, '');
    const expectedUsername = (recipientUsername || '').replace(/^@/, '').trim().toLowerCase();
    const actualUsername = String(rData.usernameLower || rData.username || '').replace(/^@/, '').trim().toLowerCase();

    const accMatches = !expectedAcc || !actualAcc || expectedAcc === actualAcc;
    const userMatches = !expectedUsername || !actualUsername || expectedUsername === actualUsername;

    if (accMatches && userMatches) {
      const fName = rData.firstName || 'Monvera';
      const lName = rData.lastName || 'Customer';
      recipientRecord = {
        success: true,
        uid: canonicalUid,
        data: {
          ...rData,
          id: canonicalUid,
          uid: canonicalUid,
          firstName: fName,
          lastName: lName,
          fullName: rData.fullName || `${fName} ${lName}`.trim(),
          permanentAccountNumber: rData.permanentAccountNumber || rData.accountNumber || '1000000000',
          email: rData.email,
          username: rData.username || expectedUsername,
        },
      };
    }
  }

  if (!recipientRecord) {
    recipientRecord = await resolveRecipientUser(recipientIdentifier, deps);
  }

  if (!recipientRecord || !recipientRecord.success || !recipientRecord.uid) {
    return {
      success: false,
      error: recipientRecord?.error || `Recipient "${recipientIdentifier}" not found in Monvera directory.`,
    };
  }

  const recipientUid = recipientRecord.uid;
  const recipientData = recipientRecord.data || {};

  // 2. Validate sender is not recipient
  if (senderUid === recipientUid) {
    return {
      success: false,
      error: 'You cannot transfer funds to your own account. Use internal account transfer instead.',
    };
  }

  // 3. Extract sender profile info
  let senderData: any = {};
  if (senderDocSnap && senderDocSnap.exists) {
    senderData = senderDocSnap.data()!;
  } else if (db.users.has(senderUid)) {
    senderData = db.users.get(senderUid)!;
  }

  // Check account freeze status
  if (senderData.status === 'frozen') {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. Outgoing transfers and withdrawals are disabled. Please contact compliance support.',
    };
  }

  // Check recipient freeze status
  if (recipientData.status === 'frozen') {
    return {
      success: false,
      error: 'Unable to complete transfer: The recipient account is currently restricted/frozen. Transfers to frozen accounts are disabled.',
    };
  }

  const senderName = `${senderData.firstName || ''} ${senderData.lastName || ''}`.trim() || senderData.username || 'Monvera Member';
  const senderAcc = senderData.permanentAccountNumber || senderData.accountNumber || '1000000000';

  const recipientName = `${recipientData.firstName || ''} ${recipientData.lastName || ''}`.trim() || recipientData.username || 'Monvera Recipient';
  const recipientAcc = recipientData.permanentAccountNumber || recipientData.accountNumber || '1088492015';

  // Check account number identity to prevent self-transfers
  const senderAccClean = senderAcc.replace(/[-\s]/g, '');
  const recipAccClean = recipientAcc.replace(/[-\s]/g, '');
  if (senderAccClean && recipAccClean && senderAccClean === recipAccClean) {
    return {
      success: false,
      error: 'You cannot transfer funds to your own account. Use internal account transfer instead.',
    };
  }

  // Validate applicable daily transfer limits
  const dailyLimit = Number(senderData.dailyTransactionLimit ?? 1000000);
  if (dailyLimit > 0 && transferAmount > dailyLimit) {
    return {
      success: false,
      error: `Transfer amount ($${transferAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })}) exceeds your daily transfer limit of $${dailyLimit.toLocaleString('en-US', { minimumFractionDigits: 2 })}.`,
    };
  }

  // 4. Idempotency reference resolution
  const finalRef = referenceNumber || `MV-TRF-${Math.floor(100000000 + Math.random() * 900000000)}`;
  const txId = `tx_mv_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;

  let finalTx: Transaction | null = null;
  let finalSenderMetrics: BalanceMetrics | null = null;
  let finalRecipientMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let atomicWrittenNotifs: NotificationItem[] | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    if (adminConfigured) {
      // References
      const senderAccRef = fs.collection('accounts').doc(senderUid);
      const recipientAccRef = fs.collection('accounts').doc(recipientUid);
      const txRef = fs.collection('transactions').doc(txId);

      await fs.runTransaction(async (transaction) => {
        isDuplicate = false;
        finalTx = null;
        finalSenderMetrics = null;
        finalRecipientMetrics = null;
        outboxWriteResult = null;
        atomicWrittenNotifs = null;
        abortedConflict = null;
        const attemptNowIso = new Date().toISOString();

        // Run idempotency check, sender balance read, and recipient balance read concurrently inside the atomic transaction
        const [existingRefQuery, primarySenderSnap, primaryRecipientSnap] = await Promise.all([
          transaction.get(
            fs.collection('transactions').where('referenceNumber', '==', finalRef).limit(1)
          ),
          transaction.get(senderAccRef),
          transaction.get(recipientAccRef),
        ]);

        if (!existingRefQuery.empty) {
          const existingTx = existingRefQuery.docs[0].data() as Transaction;
          if (existingTx.status === 'COMPLETED') {
            isDuplicate = true;
            finalTx = existingTx;
            if (primarySenderSnap.exists) {
              const sd = primarySenderSnap.data()!;
              finalSenderMetrics = {
                checkingBalance: Number(sd.checkingBalance ?? 0),
                savingsBalance: Number(sd.savingsBalance ?? 0),
                investedBalance: Number(sd.investedBalance ?? 0),
                accruedEarnings: Number(sd.accruedEarnings ?? 0),
                totalBalance: Number(sd.totalBalance ?? 0),
                availableBalance: Number(sd.availableBalance ?? sd.checkingBalance ?? 0),
                pendingBalance: Number(sd.pendingBalance ?? 0),
                loanBalance: Number(sd.loanBalance ?? 0),
                accounts: sd.accounts || [],
              };
            }
            if (primaryRecipientSnap.exists) {
              const rd = primaryRecipientSnap.data()!;
              finalRecipientMetrics = {
                checkingBalance: Number(rd.checkingBalance ?? 0),
                savingsBalance: Number(rd.savingsBalance ?? 0),
                investedBalance: Number(rd.investedBalance ?? 0),
                accruedEarnings: Number(rd.accruedEarnings ?? 0),
                totalBalance: Number(rd.totalBalance ?? 0),
                availableBalance: Number(rd.availableBalance ?? rd.checkingBalance ?? 0),
                pendingBalance: Number(rd.pendingBalance ?? 0),
                loanBalance: Number(rd.loanBalance ?? 0),
                accounts: rd.accounts || [],
              };
            }
            return;
          }
        }

        // Resolve & atomically plan migration from verified legacy PAN docs -> authoritative accounts/{uid}
        const [senderMigrationRes, recipMigrationRes] = await Promise.all([
          resolveAndMigrateAuthoritativeAccountInTransaction({
            transaction,
            fs,
            userId: senderUid,
            nowIso: attemptNowIso,
            prefetchedUserSnap: senderDocSnap,
            prefetchedUidAccSnap: primarySenderSnap,
            fallbackAccountNumber: senderAcc,
            fallbackEmail: senderData?.email,
            operationContext: 'c2c_transfer_sender',
            actorUid: senderUid,
            actorEmail: senderData?.email,
          }),
          resolveAndMigrateAuthoritativeAccountInTransaction({
            transaction,
            fs,
            userId: recipientUid,
            nowIso: attemptNowIso,
            prefetchedUserSnap: directRecipSnap,
            prefetchedUidAccSnap: primaryRecipientSnap,
            fallbackAccountNumber: recipientAcc,
            fallbackEmail: recipientData?.email,
            operationContext: 'c2c_transfer_recipient',
            actorUid: senderUid,
            actorEmail: senderData?.email,
          }),
        ]);

        if (senderMigrationRes.status === 'CONFLICT' || recipMigrationRes.status === 'CONFLICT') {
          if (senderMigrationRes.status === 'CONFLICT') {
            senderMigrationRes.applyConflictFlagsInTransaction(transaction);
          }
          if (recipMigrationRes.status === 'CONFLICT') {
            recipMigrationRes.applyConflictFlagsInTransaction(transaction);
          }
          abortedConflict = {
            errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
            error:
              senderMigrationRes.conflictReason ||
              recipMigrationRes.conflictReason ||
              'Account balance conflict requires manual reconciliation before transfer can proceed.',
          };
          finalTx = null;
          return;
        }

        if (senderMigrationRes.status === 'OWNERSHIP_REJECTED') {
          throw new Error(
            `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${senderMigrationRes.ownershipError || 'Sender legacy account ownership verification failed.'}`
          );
        }
        if (recipMigrationRes.status === 'OWNERSHIP_REJECTED') {
          throw new Error(
            `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${recipMigrationRes.ownershipError || 'Recipient legacy account ownership verification failed.'}`
          );
        }

        let senderChecking = 0;
        let senderSavings = 0;
        let senderInvested = 0;
        let senderAccrued = 0;
        let senderAccounts: BankAccount[] = [];

        if (senderMigrationRes.status !== 'MISSING' && senderMigrationRes.authoritativeData) {
          const sd = senderMigrationRes.authoritativeData;
          senderChecking = Number(sd.checkingBalance ?? sd.availableBalance ?? 0);
          senderSavings = Number(sd.savingsBalance ?? sd.savings ?? 0);
          senderInvested = Number(sd.investedBalance ?? sd.investmentBalance ?? 0);
          senderAccrued = Number(sd.accruedEarnings ?? 0);
          if (Array.isArray(sd.accounts) && sd.accounts.length > 0) {
            senderAccounts = sd.accounts;
          }
        } else if (db.users.has(senderUid)) {
          const inMem = db.getUserBalanceMetrics(senderUid);
          senderChecking = inMem.checkingBalance;
          senderSavings = inMem.savingsBalance;
          senderInvested = inMem.investedBalance;
          senderAccrued = inMem.accruedEarnings;
          senderAccounts = inMem.accounts;
        } else {
          throw new Error(`INSUFFICIENT_FUNDS: Insufficient checking balance ($0.00). Transfer requires $${transferAmount.toFixed(2)}.`);
        }

        // Validate sender available balance
        if (senderChecking < transferAmount) {
          throw new Error(
            `INSUFFICIENT_FUNDS: Insufficient checking balance ($${senderChecking.toFixed(2)}). Transfer requires $${transferAmount.toFixed(2)}.`
          );
        }

        let recipientChecking = 0;
        let recipientSavings = 0;
        let recipientInvested = 0;
        let recipientAccrued = 0;
        let recipientAccounts: BankAccount[] = [];

        if (recipMigrationRes.status !== 'MISSING' && recipMigrationRes.authoritativeData) {
          const rd = recipMigrationRes.authoritativeData;
          recipientChecking = Number(rd.checkingBalance ?? rd.availableBalance ?? 0);
          recipientSavings = Number(rd.savingsBalance ?? rd.savings ?? 0);
          recipientInvested = Number(rd.investedBalance ?? rd.investmentBalance ?? 0);
          recipientAccrued = Number(rd.accruedEarnings ?? 0);
          if (Array.isArray(rd.accounts) && rd.accounts.length > 0) {
            recipientAccounts = rd.accounts;
          }
        } else if (db.users.has(recipientUid)) {
          const inMem = db.getUserBalanceMetrics(recipientUid);
          recipientChecking = inMem.checkingBalance;
          recipientSavings = inMem.savingsBalance;
          recipientInvested = inMem.investedBalance;
          recipientAccrued = inMem.accruedEarnings;
          recipientAccounts = inMem.accounts;
        }

        // Calculate new sender balances
        const newSenderChecking = Number((senderChecking - transferAmount).toFixed(2));
        const newSenderTotal = Number((newSenderChecking + senderSavings + senderInvested + senderAccrued).toFixed(2));
        const newSenderAvailable = newSenderChecking;

        const updatedSenderAccounts = senderAccounts.length > 0
          ? senderAccounts.map((a) =>
              a.type === 'CHECKING'
                ? { ...a, balance: newSenderChecking, availableBalance: newSenderAvailable }
                : a
            )
          : buildDefaultAccounts(senderUid, newSenderChecking, senderSavings, senderInvested, senderAcc);

        finalSenderMetrics = {
          checkingBalance: newSenderChecking,
          savingsBalance: senderSavings,
          investedBalance: senderInvested,
          accruedEarnings: senderAccrued,
          totalBalance: newSenderTotal,
          availableBalance: newSenderAvailable,
          pendingBalance: 0,
          accounts: updatedSenderAccounts,
        };

        // Calculate new recipient balances
        const newRecipientChecking = Number((recipientChecking + transferAmount).toFixed(2));
        const newRecipientTotal = Number((newRecipientChecking + recipientSavings + recipientInvested + recipientAccrued).toFixed(2));
        const newRecipientAvailable = newRecipientChecking;

        const updatedRecipientAccounts = recipientAccounts.length > 0
          ? recipientAccounts.map((a) =>
              a.type === 'CHECKING'
                ? { ...a, balance: newRecipientChecking, availableBalance: newRecipientAvailable }
                : a
            )
          : buildDefaultAccounts(recipientUid, newRecipientChecking, recipientSavings, recipientInvested, recipientAcc);

        finalRecipientMetrics = {
          checkingBalance: newRecipientChecking,
          savingsBalance: recipientSavings,
          investedBalance: recipientInvested,
          accruedEarnings: recipientAccrued,
          totalBalance: newRecipientTotal,
          availableBalance: newRecipientAvailable,
          pendingBalance: 0,
          accounts: updatedRecipientAccounts,
        };

        const nowIso = new Date().toISOString();

        finalTx = {
          id: txId,
          referenceNumber: finalRef,
          type: 'TRANSFER',
          amount: transferAmount,
          currency: 'USD',
          status: 'COMPLETED',
          userId: senderUid,
          senderUserId: senderUid,
          senderName,
          senderAccountNumber: senderAcc,
          recipientUserId: recipientUid,
          recipientName,
          recipientAccountNumber: recipientAcc,
          fee: 0.0,
          description: description || `Transfer to ${recipientName}`,
          category: (category as any) || 'Transfers',
          createdAt: nowIso,
          completedAt: nowIso,
        };

        // Transaction read-phase: prepare durable notification outbox batch strictly BEFORE any writes
        const transferEventKey = `${finalTx.id}:COMPLETED`;
        const sanitizedTransferDesc =
          typeof description === 'string' && description.trim()
            ? description.replace(/\b\d{8,}\b/g, '••••').trim().slice(0, 140)
            : undefined;
        const transferOutboxInputs: CreateOutboxRecordInput[] = [
          {
            userId: senderUid,
            transactionId: finalTx.id,
            referenceNumber: finalTx.referenceNumber,
            eventKey: transferEventKey,
            lifecycleStage: 'COMPLETED',
            dispatchType: 'MONEY_SENT',
            category: 'TRANSACTION',
            nowIso,
            payload: {
              title: 'Transfer Sent — Monvera',
              direction: 'DEBIT',
              ...(sanitizedTransferDesc ? { description: sanitizedTransferDesc } : {}),
              actionUrl: '/dashboard?view=transactions',
              amount: transferAmount,
              currency: 'USD',
              senderName,
              recipientName,
              accountMasked: formatSafeOutboxAccountLabel(senderAcc, 'Checking'),
            },
          },
          {
            userId: recipientUid,
            transactionId: finalTx.id,
            referenceNumber: finalTx.referenceNumber,
            eventKey: transferEventKey,
            lifecycleStage: 'COMPLETED',
            dispatchType: 'MONEY_RECEIVED',
            category: 'TRANSACTION',
            nowIso,
            payload: {
              title: 'Money Received — Monvera',
              direction: 'CREDIT',
              ...(sanitizedTransferDesc ? { description: sanitizedTransferDesc } : {}),
              actionUrl: '/dashboard?view=transactions',
              amount: transferAmount,
              currency: 'USD',
              senderName,
              recipientName,
              accountMasked: formatSafeOutboxAccountLabel(recipientAcc, 'Checking'),
            },
          },
        ];
        const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
        const amtFormatted = transferAmount.toLocaleString('en-US', { minimumFractionDigits: 2 });
        const suppliedTransferDesc =
          typeof description === 'string' && description.trim() ? description.trim() : undefined;

        const recipNotifInput: PersistNotificationInput = {
          id: `notif_trf_cr_${cleanKey}_${recipientUid}`,
          userId: recipientUid,
          title: 'Money Received',
          message: `You received $${amtFormatted} from ${senderName} (${maskAccountNumber(senderAcc)}). Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'MONEY_RECEIVED',
            customerName: recipientName,
            senderName,
            recipientName,
            accountNumberMasked: maskAccountNumber(recipientAcc),
            counterpartyName: senderName,
            counterpartyAccountMasked: maskAccountNumber(senderAcc),
            transactionType: 'TRANSFER',
            direction: 'CREDIT',
            amount: transferAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            ...(suppliedTransferDesc
              ? { description: suppliedTransferDesc, descriptionProvided: true }
              : { descriptionProvided: false }),
            date: finalTx.createdAt,
          },
        };

        const senderNotifInput: PersistNotificationInput = {
          id: `notif_trf_db_${cleanKey}_${senderUid}`,
          userId: senderUid,
          title: 'Money Sent',
          message: `You sent $${amtFormatted} to ${recipientName} (${maskAccountNumber(recipientAcc)}). Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'info',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'MONEY_SENT',
            customerName: senderName,
            senderName,
            recipientName,
            destinationLabel: `${recipientName} (${maskAccountNumber(recipientAcc)})`,
            accountNumberMasked: maskAccountNumber(senderAcc),
            counterpartyName: recipientName,
            counterpartyAccountMasked: maskAccountNumber(recipientAcc),
            transactionType: 'TRANSFER',
            direction: 'DEBIT',
            amount: transferAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            ...(suppliedTransferDesc
              ? { description: suppliedTransferDesc, descriptionProvided: true }
              : { descriptionProvided: false }),
            date: finalTx.createdAt,
          },
        };

        const transferOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, transferOutboxInputs);
        const transferNotifBatch = !deps?.persistNotificationDetailed
          ? await prepareCustomerNotificationsBatch(transaction, fs, [recipNotifInput, senderNotifInput], {
              firestore: fs,
              isAdminConfigured: () => adminConfigured,
            })
          : null;

        // Atomic commit: write ONLY to authoritative accounts/{uid} & retire any migrated legacy doc
        transaction.set(
          senderAccRef,
          {
            userId: senderUid,
            permanentAccountNumber: senderAcc,
            ...finalSenderMetrics,
            ...senderMigrationRes.uidMigrationFields,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        senderMigrationRes.applyLegacyRetirementInTransaction(transaction);

        transaction.set(
          recipientAccRef,
          {
            userId: recipientUid,
            permanentAccountNumber: recipientAcc,
            ...finalRecipientMetrics,
            ...recipMigrationRes.uidMigrationFields,
            updatedAt: nowIso,
          },
          { merge: true }
        );
        recipMigrationRes.applyLegacyRetirementInTransaction(transaction);

        // Atomic commit: write transaction ledger record, durable notification outbox records, and deterministic customer notifications
        transaction.set(txRef, finalTx, { merge: true });
        outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, transferOutboxBatch);
        if (transferNotifBatch) {
          atomicWrittenNotifs = writePreparedCustomerNotificationsBatchInTransaction(
            transaction,
            transferNotifBatch,
            nowIso
          );
        }
      });
      if (abortedConflict) {
        return {
          success: false,
          errorCode: abortedConflict.errorCode,
          error: abortedConflict.error,
        };
      }
      if (finalTx) {
        reportOutboxPreparationIssues('executeServerTransfer', finalTx.id, outboxWriteResult);
      }
    } else {
      // In-memory fallback if Firebase Admin is unconfigured
      const senderMetrics = db.getUserBalanceMetrics(senderUid);
      if (senderMetrics.checkingBalance < transferAmount) {
        throw new Error(`INSUFFICIENT_FUNDS: Insufficient checking balance ($${senderMetrics.checkingBalance.toFixed(2)}). Transfer requires $${transferAmount.toFixed(2)}.`);
      }

      const sChkId = `acc_chk_${senderUid}`;
      const rChkId = `acc_chk_${recipientUid}`;
      if (db.accounts.has(sChkId)) {
        db.accounts.get(sChkId)!.balance -= transferAmount;
        db.accounts.get(sChkId)!.availableBalance -= transferAmount;
      }
      if (db.accounts.has(rChkId)) {
        db.accounts.get(rChkId)!.balance += transferAmount;
        db.accounts.get(rChkId)!.availableBalance += transferAmount;
      }

      finalSenderMetrics = db.getUserBalanceMetrics(senderUid);
      finalRecipientMetrics = db.getUserBalanceMetrics(recipientUid);

      const nowIso = new Date().toISOString();
      finalTx = {
        id: txId,
        referenceNumber: finalRef,
        type: 'TRANSFER',
        amount: transferAmount,
        currency: 'USD',
        status: 'COMPLETED',
        userId: senderUid,
        senderUserId: senderUid,
        senderName,
        senderAccountNumber: senderAcc,
        recipientUserId: recipientUid,
        recipientName,
        recipientAccountNumber: recipientAcc,
        fee: 0.0,
        description: description || `Transfer to ${recipientName}`,
        category: (category as any) || 'Transfers',
        createdAt: nowIso,
        completedAt: nowIso,
      };
    }

    if (finalTx) {
      // Keep in-memory ledger synchronized
      db.transactions.unshift(finalTx);
      const sChkId = `acc_chk_${senderUid}`;
      const rChkId = `acc_chk_${recipientUid}`;
      if (db.accounts.has(sChkId) && finalSenderMetrics) {
        db.accounts.get(sChkId)!.balance = finalSenderMetrics.checkingBalance;
        db.accounts.get(sChkId)!.availableBalance = finalSenderMetrics.availableBalance;
      }
      if (db.accounts.has(rChkId) && finalRecipientMetrics) {
        db.accounts.get(rChkId)!.balance = finalRecipientMetrics.checkingBalance;
        db.accounts.get(rChkId)!.availableBalance = finalRecipientMetrics.availableBalance;
      }

      let senderNotification: NotificationItem | null = null;
      let recipientNotification: NotificationItem | null = null;
      let notificationStatus: TransferNotificationStatus = {
        senderPersisted: isDuplicate,
        recipientPersisted: isDuplicate,
      };

      // Dispatch persistent in-app notifications for both recipient (CREDIT) and sender (DEBIT) on non-duplicate transfers
      if (!isDuplicate) {
        if (atomicWrittenNotifs && atomicWrittenNotifs.length > 0) {
          for (const item of atomicWrittenNotifs) {
            const merged = upsertCustomerNotificationInMemory(item);
            if (merged.userId === senderUid) {
              senderNotification = merged;
            } else if (merged.userId === recipientUid) {
              recipientNotification = merged;
            }
          }
          notificationStatus = {
            senderPersisted: Boolean(senderNotification),
            recipientPersisted: Boolean(recipientNotification),
          };
        } else {
          const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
          const amtFormatted = transferAmount.toLocaleString('en-US', { minimumFractionDigits: 2 });
          const suppliedTransferDesc =
            typeof description === 'string' && description.trim() ? description.trim() : undefined;

          const recipNotifInput: PersistNotificationInput = {
            id: `notif_trf_cr_${cleanKey}_${recipientUid}`,
            userId: recipientUid,
            title: 'Money Received',
            message: `You received $${amtFormatted} from ${senderName} (${maskAccountNumber(senderAcc)}). Reference: ${finalTx.referenceNumber}.`,
            type: 'TRANSACTION',
            severity: 'success',
            createdAt: finalTx.createdAt,
            referenceId: finalTx.referenceNumber,
            actionView: 'transactions',
            actionRecordId: finalTx.id,
            metadata: {
              category: 'TRANSACTION',
              eventType: 'MONEY_RECEIVED',
              customerName: recipientName,
              senderName,
              recipientName,
              accountNumberMasked: maskAccountNumber(recipientAcc),
              counterpartyName: senderName,
              counterpartyAccountMasked: maskAccountNumber(senderAcc),
              transactionType: 'TRANSFER',
              direction: 'CREDIT',
              amount: transferAmount,
              currency: finalTx.currency || 'USD',
              status: finalTx.status,
              referenceNumber: finalTx.referenceNumber,
              ...(suppliedTransferDesc
                ? { description: suppliedTransferDesc, descriptionProvided: true }
                : { descriptionProvided: false }),
              date: finalTx.createdAt,
            },
          };

          const senderNotifInput: PersistNotificationInput = {
            id: `notif_trf_db_${cleanKey}_${senderUid}`,
            userId: senderUid,
            title: 'Money Sent',
            message: `You sent $${amtFormatted} to ${recipientName} (${maskAccountNumber(recipientAcc)}). Reference: ${finalTx.referenceNumber}.`,
            type: 'TRANSACTION',
            severity: 'info',
            createdAt: finalTx.createdAt,
            referenceId: finalTx.referenceNumber,
            actionView: 'transactions',
            actionRecordId: finalTx.id,
            metadata: {
              category: 'TRANSACTION',
              eventType: 'MONEY_SENT',
              customerName: senderName,
              senderName,
              recipientName,
              destinationLabel: `${recipientName} (${maskAccountNumber(recipientAcc)})`,
              accountNumberMasked: maskAccountNumber(senderAcc),
              counterpartyName: recipientName,
              counterpartyAccountMasked: maskAccountNumber(recipientAcc),
              transactionType: 'TRANSFER',
              direction: 'DEBIT',
              amount: transferAmount,
              currency: finalTx.currency || 'USD',
              status: finalTx.status,
              referenceNumber: finalTx.referenceNumber,
              ...(suppliedTransferDesc
                ? { description: suppliedTransferDesc, descriptionProvided: true }
                : { descriptionProvided: false }),
              date: finalTx.createdAt,
            },
          };

          const persistNotif = deps?.persistNotificationDetailed || persistCustomerNotificationDetailed;
          const storeDeps = { firestore: fs, isAdminConfigured: () => adminConfigured };
          const [recipSettled, senderSettled] = await Promise.allSettled([
            persistNotif(recipNotifInput, storeDeps),
            persistNotif(senderNotifInput, storeDeps),
          ]);

          const failures: string[] = [];
          let recipOk = !adminConfigured;
          let senderOk = !adminConfigured;

          if (recipSettled.status === 'fulfilled') {
            recipientNotification = recipSettled.value.notification;
            recipOk = adminConfigured ? recipSettled.value.persistedToFirestore : Boolean(recipSettled.value.notification);
            if (adminConfigured && !recipSettled.value.persistedToFirestore) {
              failures.push(`recipient: ${recipSettled.value.error || 'Firestore persistence unavailable'}`);
            }
          } else {
            recipOk = false;
            failures.push(`recipient: ${recipSettled.reason?.message || String(recipSettled.reason)}`);
          }

          if (senderSettled.status === 'fulfilled') {
            senderNotification = senderSettled.value.notification;
            senderOk = adminConfigured ? senderSettled.value.persistedToFirestore : Boolean(senderSettled.value.notification);
            if (adminConfigured && !senderSettled.value.persistedToFirestore) {
              failures.push(`sender: ${senderSettled.value.error || 'Firestore persistence unavailable'}`);
            }
          } else {
            senderOk = false;
            failures.push(`sender: ${senderSettled.reason?.message || String(senderSettled.reason)}`);
          }

          if (failures.length > 0) {
            console.error(
              `[executeServerTransfer] Transfer ${finalTx.id} committed, but notification persistence reported error(s): ${failures.join('; ')}`
            );
          }

          notificationStatus = {
            senderPersisted: senderOk,
            recipientPersisted: recipOk,
            ...(failures.length > 0
              ? { warning: `Transfer settled, but notification persistence encountered an error (${failures.join('; ')}).` }
              : {}),
          };
        }
      }

      return {
        success: true,
        transaction: finalTx,
        senderBalanceMetrics: finalSenderMetrics || undefined,
        recipientBalanceMetrics: finalRecipientMetrics || undefined,
        isDuplicate,
        ...(senderNotification ? { senderNotification } : {}),
        ...(recipientNotification ? { recipientNotification } : {}),
        notificationStatus,
      };
    }

    return { success: false, error: 'Transaction completed without returning final transaction record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    if (errMsg.includes('INSUFFICIENT_FUNDS:')) {
      return {
        success: false,
        errorCode: 'INSUFFICIENT_FUNDS',
        error: errMsg.replace('INSUFFICIENT_FUNDS:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Server transfer transaction failed.',
    };
  }
}

export interface InternalTransferParams {
  userId: string;
  fromAccountType: 'CHECKING' | 'SAVINGS';
  toAccountType: 'CHECKING' | 'SAVINGS';
  amount: number;
  description?: string;
  idempotencyKey: string;
}

export interface InternalTransferResult {
  success: boolean;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  statusCode?: number;
  errorCode?: string;
  error?: string;
}

export interface InternalTransferDeps extends ServerTransactionDeps {
  prepareOutboxBatch?: typeof prepareNotificationOutboxBatch;
}

export class InternalTransferError extends Error {
  statusCode: number;
  errorCode: string;

  constructor(message: string, statusCode = 400, errorCode = 'INTERNAL_TRANSFER_ERROR') {
    super(message);
    this.name = 'InternalTransferError';
    this.statusCode = statusCode;
    this.errorCode = errorCode;
  }
}

function hasInternalTransferControlChars(value: string): boolean {
  return /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(value);
}

/**
 * Server-authoritative internal account transfer (Checking <-> Savings) inside a single Firestore transaction.
 * Fail-closed when Firestore is not configured; enforces idempotency, sub-account status/ownership,
 * integer-cent precision, availableBalance == checkingBalance parity, and atomic notification_outbox writes.
 */
export async function executeServerInternalTransfer(
  params: InternalTransferParams,
  deps?: InternalTransferDeps
): Promise<InternalTransferResult> {
  const cleanUserId = typeof params?.userId === 'string' ? params.userId.trim() : '';
  if (!cleanUserId || hasInternalTransferControlChars(cleanUserId)) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'INVALID_USER_ID',
      error: 'Valid customer user ID is required.',
    };
  }

  const fromAccountType = params?.fromAccountType;
  const toAccountType = params?.toAccountType;
  if (
    (fromAccountType !== 'CHECKING' && fromAccountType !== 'SAVINGS') ||
    (toAccountType !== 'CHECKING' && toAccountType !== 'SAVINGS')
  ) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'INVALID_ACCOUNT_TYPE',
      error: 'Source and destination accounts must be CHECKING or SAVINGS.',
    };
  }

  if (fromAccountType === toAccountType) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'SAME_ACCOUNT_TRANSFER',
      error: 'Source and destination accounts must be different.',
    };
  }

  const rawAmount = params?.amount;
  if (typeof rawAmount !== 'number' || !Number.isFinite(rawAmount) || rawAmount <= 0) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'INVALID_AMOUNT',
      error: 'Transfer amount must be a positive finite USD amount.',
    };
  }

  const scaledCents = rawAmount * 100;
  const amountCents = Math.round(scaledCents);
  if (Math.abs(scaledCents - amountCents) > 1e-6 || amountCents < 1) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'INVALID_AMOUNT',
      error: 'Transfer amount must be at least $0.01 USD with at most 2 decimal places.',
    };
  }
  const amountDollars = Number((amountCents / 100).toFixed(2));

  const rawIdempotencyKey = params?.idempotencyKey;
  if (typeof rawIdempotencyKey !== 'string') {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'IDEMPOTENCY_KEY_REQUIRED',
      error: 'Valid idempotencyKey is required.',
    };
  }
  const cleanIdempotencyKey = rawIdempotencyKey.trim();
  if (
    !cleanIdempotencyKey ||
    cleanIdempotencyKey.length > 256 ||
    hasInternalTransferControlChars(cleanIdempotencyKey)
  ) {
    return {
      success: false,
      statusCode: 400,
      errorCode: 'IDEMPOTENCY_KEY_REQUIRED',
      error: 'idempotencyKey must be 1 to 256 printable characters.',
    };
  }

  let cleanDescription = '';
  if (params?.description !== undefined) {
    if (typeof params.description !== 'string' || hasInternalTransferControlChars(params.description)) {
      return {
        success: false,
        statusCode: 400,
        errorCode: 'INVALID_DESCRIPTION',
        error: 'Description must be plain printable text.',
      };
    }
    cleanDescription = params.description.replace(/\s+/g, ' ').trim().slice(0, 180);
  }

  const fs = deps?.firestore || adminFirestore;
  const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
  if (!adminConfigured) {
    return {
      success: false,
      statusCode: 503,
      errorCode: 'FIRESTORE_NOT_CONFIGURED',
      error: 'Database service unavailable: internal transfers require persistent Firestore storage.',
    };
  }

  const prepareOutboxBatch = deps?.prepareOutboxBatch || prepareNotificationOutboxBatch;

  const idempDocId = crypto
    .createHash('sha256')
    .update(`${cleanUserId}\0${cleanIdempotencyKey}`)
    .digest('hex');

  const requestFingerprint = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        userId: cleanUserId,
        fromAccountType,
        toAccountType,
        amountCents,
      })
    )
    .digest('hex');

  const txId = `tx_int_${idempDocId.slice(0, 20)}`;
  const referenceNumber = `MV-INT-${idempDocId.slice(0, 12).toUpperCase()}`;

  const idempRef = fs.collection('internal_transfer_idempotency').doc(idempDocId);
  const userRef = fs.collection('users').doc(cleanUserId);
  const accRef = fs.collection('accounts').doc(cleanUserId);
  const txRef = fs.collection('transactions').doc(txId);

  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let customerName = 'Monvera Client';
  let customerPrimaryAccount = '1000000000';
  let abortedConflict: string | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      // Reset attempt-scoped state so OCC retries cannot leak stale results
      finalTx = null;
      finalMetrics = null;
      isDuplicate = false;
      outboxWriteResult = null;
      customerName = 'Monvera Client';
      customerPrimaryAccount = '1000000000';
      abortedConflict = null;
      const attemptNowIso = new Date().toISOString();

      // Phase 1: Execute ALL reads strictly before any writes
      const [idempSnap, userSnap, accSnap] = await Promise.all([
        transaction.get(idempRef),
        transaction.get(userRef),
        transaction.get(accRef),
      ]);

      if (!userSnap.exists) {
        throw new InternalTransferError('Customer user profile not found.', 404, 'USER_NOT_FOUND');
      }

      const userData = userSnap.data() || {};
      if (String(userData.status || '').toLowerCase() === 'frozen') {
        throw new InternalTransferError(
          'Your account is currently restricted/frozen. Internal transfers are disabled. Please contact compliance support.',
          403,
          'ACCOUNT_FROZEN'
        );
      }

      customerName =
        String(
          userData.verifiedLegalName ||
            userData.kycFullName ||
            userData.fullName ||
            `${userData.firstName || ''} ${userData.lastName || ''}`.trim() ||
            userData.username ||
            'Monvera Client'
        ).trim() || 'Monvera Client';

      const accDataFromRead = accSnap.exists ? accSnap.data()! : null;
      customerPrimaryAccount = String(
        userData.permanentAccountNumber ||
          userData.accountNumber ||
          accDataFromRead?.permanentAccountNumber ||
          accDataFromRead?.accountNumber ||
          '1000000000'
      );

      // Idempotency replay check (read existing authoritative transaction doc during read phase)
      if (idempSnap.exists) {
        const existingIdemp = idempSnap.data()!;
        if (existingIdemp.requestFingerprint !== requestFingerprint) {
          throw new InternalTransferError(
            'Idempotency key was already used with different internal transfer parameters.',
            409,
            'IDEMPOTENCY_CONFLICT'
          );
        }

        const existingTxId = String(existingIdemp.transactionId || txId);
        const existingTxRef = fs.collection('transactions').doc(existingTxId);
        const existingTxSnap = await transaction.get(existingTxRef);

        if (accDataFromRead) {
          const chk = Number(accDataFromRead.checkingBalance ?? accDataFromRead.availableBalance ?? 0);
          const sav = Number(accDataFromRead.savingsBalance ?? accDataFromRead.savings ?? 0);
          const inv = Number(accDataFromRead.investedBalance ?? accDataFromRead.investmentBalance ?? 0);
          const accr = Number(accDataFromRead.accruedEarnings ?? 0);
          finalMetrics = {
            checkingBalance: chk,
            savingsBalance: sav,
            investedBalance: inv,
            accruedEarnings: accr,
            totalBalance: Number((accDataFromRead.totalBalance ?? chk + sav + inv + accr).toFixed(2)),
            availableBalance: chk,
            pendingBalance: Number(accDataFromRead.pendingBalance ?? 0),
            ...(accDataFromRead.loanBalance !== undefined ? { loanBalance: Number(accDataFromRead.loanBalance) } : {}),
            accounts: Array.isArray(accDataFromRead.accounts) ? accDataFromRead.accounts : [],
          };
        }

        finalTx = existingTxSnap.exists
          ? (existingTxSnap.data() as Transaction)
          : (existingIdemp.transaction as Transaction);
        isDuplicate = true;
        return;
      }

      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: cleanUserId,
        nowIso: attemptNowIso,
        prefetchedUserSnap: userSnap,
        prefetchedUidAccSnap: accSnap,
        fallbackAccountNumber: customerPrimaryAccount,
        fallbackEmail: userData?.email,
        operationContext: 'internal_transfer',
        actorUid: cleanUserId,
        actorEmail: userData?.email,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict =
          migrationRes.conflictReason ||
          'Account balance conflict requires manual reconciliation before internal transfer.';
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new InternalTransferError(
          migrationRes.ownershipError || 'Legacy account ownership verification failed.',
          403,
          'LEGACY_OWNERSHIP_VERIFICATION_FAILED'
        );
      }

      const authAccData = migrationRes.authoritativeData;
      if (migrationRes.status === 'MISSING' || !authAccData) {
        throw new InternalTransferError('Customer account record not found.', 404, 'ACCOUNT_NOT_FOUND');
      }

      if (authAccData.userId && authAccData.userId !== cleanUserId) {
        throw new InternalTransferError('Account ownership verification failed.', 403, 'ACCOUNT_OWNERSHIP_MISMATCH');
      }

      const existingAccounts: BankAccount[] = Array.isArray(authAccData.accounts)
        ? (authAccData.accounts as BankAccount[])
        : [];

      const existingCheckingAcc = existingAccounts.find((a) => a.type === 'CHECKING');
      const existingSavingsAcc = existingAccounts.find((a) => a.type === 'SAVINGS');
      const sourceSubAcc = fromAccountType === 'CHECKING' ? existingCheckingAcc : existingSavingsAcc;
      const destSubAcc = toAccountType === 'CHECKING' ? existingCheckingAcc : existingSavingsAcc;

      if (
        (sourceSubAcc?.userId && sourceSubAcc.userId !== cleanUserId) ||
        (destSubAcc?.userId && destSubAcc.userId !== cleanUserId)
      ) {
        throw new InternalTransferError('Sub-account ownership verification failed.', 403, 'ACCOUNT_OWNERSHIP_MISMATCH');
      }

      if (
        String(sourceSubAcc?.status || '').toUpperCase() === 'FROZEN' ||
        String(destSubAcc?.status || '').toUpperCase() === 'FROZEN'
      ) {
        throw new InternalTransferError(
          'Source or destination sub-account is currently frozen. Internal transfers are disabled.',
          403,
          'SUBACCOUNT_FROZEN'
        );
      }

      const currentCheckingCents = Math.round(
        Number(authAccData.checkingBalance ?? authAccData.availableBalance ?? 0) * 100
      );
      const currentSavingsCents = Math.round(
        Number(authAccData.savingsBalance ?? authAccData.savings ?? 0) * 100
      );
      const currentInvestedCents = Math.round(
        Number(authAccData.investedBalance ?? authAccData.investmentBalance ?? 0) * 100
      );
      const currentAccruedCents = Math.round(Number(authAccData.accruedEarnings ?? 0) * 100);
      const pendingBalance = Number(authAccData.pendingBalance ?? 0);

      const sourceCents = fromAccountType === 'CHECKING' ? currentCheckingCents : currentSavingsCents;
      if (sourceCents < amountCents) {
        throw new InternalTransferError(
          `Insufficient balance in ${fromAccountType === 'CHECKING' ? 'Checking' : 'Savings'} ($${(sourceCents / 100).toFixed(2)}).`,
          400,
          'INSUFFICIENT_FUNDS'
        );
      }

      const newCheckingCents =
        fromAccountType === 'CHECKING' ? currentCheckingCents - amountCents : currentCheckingCents + amountCents;
      const newSavingsCents =
        fromAccountType === 'SAVINGS' ? currentSavingsCents - amountCents : currentSavingsCents + amountCents;

      const newChecking = Number((newCheckingCents / 100).toFixed(2));
      const newSavings = Number((newSavingsCents / 100).toFixed(2));
      const investedDollars = Number((currentInvestedCents / 100).toFixed(2));
      const accruedDollars = Number((currentAccruedCents / 100).toFixed(2));
      const newTotal = Number(
        ((newCheckingCents + newSavingsCents + currentInvestedCents + currentAccruedCents) / 100).toFixed(2)
      );
      const newAvailable = newChecking;

      const defaultAccounts = buildDefaultAccounts(
        cleanUserId,
        newChecking,
        newSavings,
        investedDollars,
        customerPrimaryAccount
      );

      let updatedAccounts: BankAccount[];
      if (existingAccounts.length > 0) {
        updatedAccounts = existingAccounts.map((a) => {
          if (a.type === 'CHECKING') {
            return { ...a, balance: newChecking, availableBalance: newChecking };
          }
          if (a.type === 'SAVINGS') {
            return { ...a, balance: newSavings, availableBalance: newSavings };
          }
          return a;
        });
        if (!updatedAccounts.some((a) => a.type === 'CHECKING')) {
          updatedAccounts.push(defaultAccounts[0]);
        }
        if (!updatedAccounts.some((a) => a.type === 'SAVINGS')) {
          updatedAccounts.push(defaultAccounts[1]);
        }
      } else {
        updatedAccounts = defaultAccounts;
      }

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: newSavings,
        investedBalance: investedDollars,
        accruedEarnings: accruedDollars,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance,
        ...(authAccData.loanBalance !== undefined ? { loanBalance: Number(authAccData.loanBalance) } : {}),
        accounts: updatedAccounts,
      };

      const finalCheckingAcc = updatedAccounts.find((a) => a.type === 'CHECKING') || defaultAccounts[0];
      const finalSavingsAcc = updatedAccounts.find((a) => a.type === 'SAVINGS') || defaultAccounts[1];
      const sourceAccObj = fromAccountType === 'CHECKING' ? finalCheckingAcc : finalSavingsAcc;
      const destAccObj = toAccountType === 'CHECKING' ? finalCheckingAcc : finalSavingsAcc;

      const sourceAccountId = sourceAccObj.id || (fromAccountType === 'CHECKING' ? `acc_chk_${cleanUserId}` : `acc_sav_${cleanUserId}`);
      const destAccountId = destAccObj.id || (toAccountType === 'CHECKING' ? `acc_chk_${cleanUserId}` : `acc_sav_${cleanUserId}`);
      const sourceAccountNumber = sourceAccObj.accountNumber || customerPrimaryAccount;
      const destAccountNumber = destAccObj.accountNumber || customerPrimaryAccount;

      const defaultDescription =
        fromAccountType === 'CHECKING'
          ? 'Internal Transfer: Checking to Savings'
          : 'Internal Transfer: Savings to Checking';
      const nowIso = new Date().toISOString();

      finalTx = {
        id: txId,
        referenceNumber,
        type: 'TRANSFER',
        amount: amountDollars,
        currency: 'USD',
        status: 'COMPLETED',
        userId: cleanUserId,
        senderUserId: cleanUserId,
        senderName: customerName,
        senderAccountNumber: sourceAccountNumber,
        recipientUserId: cleanUserId,
        recipientName: customerName,
        recipientAccountNumber: destAccountNumber,
        fee: 0.0,
        description: cleanDescription || defaultDescription,
        category: 'Transfers',
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          isInternalTransfer: true,
          transferScope: 'INTERNAL_ACCOUNT_TRANSFER',
          sourceAccountType: fromAccountType,
          destinationAccountType: toAccountType,
          sourceAccountId,
          destinationAccountId: destAccountId,
          sourceAccountMasked: maskAccountNumber(sourceAccountNumber),
          destinationAccountMasked: maskAccountNumber(destAccountNumber),
          idempotencyKey: cleanIdempotencyKey,
        },
      };

      // Transaction read-phase: prepare durable notification outbox record strictly BEFORE any writes
      const sourceLabel = fromAccountType === 'CHECKING' ? 'Checking' : 'Savings';
      const destLabel = toAccountType === 'CHECKING' ? 'Checking' : 'Savings';
      const safeSourceMasked = formatSafeOutboxAccountLabel(sourceAccountNumber, sourceLabel);
      const safeDestMasked = formatSafeOutboxAccountLabel(destAccountNumber, destLabel);
      const amtFormatted = amountDollars.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      const outboxBatch = await prepareOutboxBatch(transaction, fs, [
        {
          userId: cleanUserId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'TRANSACTION',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Internal Account Transfer Completed — Monvera',
            body: `$${amtFormatted} transferred from ${safeSourceMasked} to ${safeDestMasked}.`,
            description: `Transfer from ${safeSourceMasked} to ${safeDestMasked}`.slice(0, 140),
            direction: 'INFO',
            actionUrl: '/dashboard?view=transactions',
            amount: amountDollars,
            currency: 'USD',
            senderName: customerName,
            recipientName: customerName,
            accountMasked: safeSourceMasked,
          },
        },
      ]);

      if (outboxBatch.invalidItems.length > 0) {
        throw new InternalTransferError(
          outboxBatch.invalidItems[0].error || 'Failed to prepare durable notification outbox record.',
          500,
          'OUTBOX_INVALID_PAYLOAD'
        );
      }

      // Phase 2: Atomic commit — accounts, retired legacy doc (if any), transactions, idempotency, and notification_outbox
      transaction.set(
        accRef,
        {
          userId: cleanUserId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);
      transaction.set(txRef, finalTx);
      transaction.set(idempRef, {
        idempotencyKey: cleanIdempotencyKey,
        userId: cleanUserId,
        requestFingerprint,
        transactionId: txId,
        referenceNumber,
        transaction: finalTx,
        createdAt: nowIso,
      });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, outboxBatch);
    });

    if (abortedConflict) {
      return {
        success: false,
        statusCode: 409,
        errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
        error: abortedConflict,
      };
    }

    if (finalTx && !isDuplicate) {
      reportOutboxPreparationIssues('executeServerInternalTransfer', finalTx.id, outboxWriteResult);

      // Keep in-memory compatibility cache updated only after Firestore commit succeeds
      try {
        if (finalMetrics) {
          const chkAcc = db.accounts.get(`acc_chk_${cleanUserId}`);
          if (chkAcc) {
            chkAcc.balance = finalMetrics.checkingBalance;
            chkAcc.availableBalance = finalMetrics.availableBalance;
          }
          const savAcc = db.accounts.get(`acc_sav_${cleanUserId}`);
          if (savAcc) {
            savAcc.balance = finalMetrics.savingsBalance;
            savAcc.availableBalance = finalMetrics.savingsBalance;
          }
        }
        if (!db.transactions.some((t) => t.id === finalTx!.id)) {
          db.transactions.unshift(finalTx);
        }
      } catch {}

      const sourceLabel = fromAccountType === 'CHECKING' ? 'Checking' : 'Savings';
      const destLabel = toAccountType === 'CHECKING' ? 'Checking' : 'Savings';
      const amtFormatted = amountDollars.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      persistCustomerNotification({
        id: `notif_int_${finalTx.id}_${cleanUserId}`,
        userId: cleanUserId,
        title: 'Internal Account Transfer Completed',
        message: `$${amtFormatted} transferred from ${sourceLabel} to ${destLabel}. Reference: ${finalTx.referenceNumber}.`,
        type: 'TRANSACTION',
        severity: 'success',
        createdAt: finalTx.createdAt,
        referenceId: finalTx.referenceNumber,
        actionView: 'transactions',
        actionRecordId: finalTx.id,
        metadata: {
          category: 'TRANSACTION',
          eventType: 'INTERNAL_TRANSFER',
          customerName,
          senderName: `${sourceLabel} Account`,
          recipientName: `${destLabel} Account`,
          sourceAccountLabel: `${sourceLabel} Account`,
          destAccountLabel: `${destLabel} Account`,
          destinationLabel: `${destLabel} Account`,
          accountNumberMasked: maskAccountNumber(customerPrimaryAccount),
          transactionType: 'INTERNAL_TRANSFER',
          amount: amountDollars,
          currency: 'USD',
          status: finalTx.status,
          referenceNumber: finalTx.referenceNumber,
          ...(cleanDescription
            ? { description: cleanDescription, descriptionProvided: true }
            : { descriptionProvided: false }),
          date: finalTx.createdAt,
        },
      }).catch(() => {});
    }

    if (finalTx) {
      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: finalMetrics || undefined,
        isDuplicate,
      };
    }

    return {
      success: false,
      statusCode: 500,
      errorCode: 'INTERNAL_TRANSFER_EMPTY_RESULT',
      error: 'Internal transfer completed without returning transaction record.',
    };
  } catch (err: any) {
    if (err instanceof InternalTransferError) {
      return {
        success: false,
        statusCode: err.statusCode,
        errorCode: err.errorCode,
        error: err.message,
      };
    }
    console.error('[executeServerInternalTransfer] Atomic transaction failed:', err);
    return {
      success: false,
      statusCode: 500,
      errorCode: 'INTERNAL_TRANSFER_FAILED',
      error: err?.message || 'Server internal transfer transaction failed.',
    };
  }
}

/**
 * Server-authoritative withdrawal inside a single Firestore transaction.
 */
export async function executeServerWithdrawal(
  params: WithdrawalParams,
  deps?: ServerTransactionDeps
): Promise<WithdrawalResult> {
  const {
    userId,
    amount,
    sourceAccountType = 'CHECKING',
    destinationType = 'CARD',
    destinationLabel,
    accountOrIban,
    cardBrand,
    routingNumber,
    referenceNumber,
  } = params;

  const withdrawAmount = Number(amount);
  const isChecking = sourceAccountType === 'CHECKING';
  const cleanZipCode = typeof params.zipCode === 'string' ? params.zipCode.trim().slice(0, 20) : '';

  if (!userId || isNaN(withdrawAmount) || withdrawAmount <= 0) {
    return { success: false, error: 'Valid user ID and positive withdrawal amount are required.' };
  }

  const fs = deps?.firestore || adminFirestore;
  const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();

  const userDocSnap = await fs.collection('users').doc(userId).get();
  const userData = userDocSnap.exists ? userDocSnap.data()! : {};

  // Check account freeze status
  if (userData.status === 'frozen') {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. Outgoing transfers and withdrawals are disabled. Please contact compliance support.',
    };
  }

  const userAcc = userData.permanentAccountNumber || userData.accountNumber || '1000000000';

  const finalRef = referenceNumber || `MV-WTH-${Math.floor(100000000 + Math.random() * 900000000)}`;
  const txId = `tx_wth_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;

  const accRef = fs.collection('accounts').doc(userId);
  const txRef = fs.collection('transactions').doc(txId);

  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalTx = null;
      finalMetrics = null;
      outboxWriteResult = null;
      abortedConflict = null;
      const attemptNowIso = new Date().toISOString();

      // Idempotency check
      const existingRefQuery = await transaction.get(
        fs.collection('transactions').where('referenceNumber', '==', finalRef).limit(1)
      );

      if (!existingRefQuery.empty) {
        const existingTx = existingRefQuery.docs[0].data() as Transaction;
        isDuplicate = true;
        finalTx = existingTx;
        const sSnap = await transaction.get(accRef);
        if (sSnap.exists) {
          const sd = sSnap.data()!;
          finalMetrics = {
            checkingBalance: Number(sd.checkingBalance ?? 0),
            savingsBalance: Number(sd.savingsBalance ?? 0),
            investedBalance: Number(sd.investedBalance ?? 0),
            accruedEarnings: Number(sd.accruedEarnings ?? 0),
            totalBalance: Number(sd.totalBalance ?? 0),
            availableBalance: Number(sd.availableBalance ?? sd.checkingBalance ?? 0),
            pendingBalance: Number(sd.pendingBalance ?? 0),
            loanBalance: Number(sd.loanBalance ?? 0),
            accounts: sd.accounts || [],
          };
        }
        return;
      }

      // Resolve & atomically plan migration from verified legacy PAN doc -> authoritative accounts/{uid}
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId,
        nowIso: attemptNowIso,
        prefetchedUserSnap: userDocSnap,
        fallbackAccountNumber: userAcc,
        fallbackEmail: userData?.email,
        operationContext: 'withdrawal',
        actorUid: userId,
        actorEmail: userData?.email,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before withdrawal can proceed.',
        };
        finalTx = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let currentPending = 0;
      let accountsList: BankAccount[] = [];

      if (migrationRes.status !== 'MISSING' && migrationRes.authoritativeData) {
        const d = migrationRes.authoritativeData;
        currentChecking = Number(d.checkingBalance ?? d.availableBalance ?? 0);
        currentSavings = Number(d.savingsBalance ?? d.savings ?? 0);
        currentInvested = Number(d.investedBalance ?? d.investmentBalance ?? 0);
        currentAccrued = Number(d.accruedEarnings ?? 0);
        currentPending = Number(d.pendingBalance ?? 0);
        if (Array.isArray(d.accounts) && d.accounts.length > 0) {
          accountsList = d.accounts;
        }
      } else {
        throw new Error('INSUFFICIENT_FUNDS: No active account record found to debit funds.');
      }

      const sourceBal = isChecking ? currentChecking : currentSavings;
      if (sourceBal < withdrawAmount) {
        throw new Error(
          `INSUFFICIENT_FUNDS: Insufficient funds. Your available ${isChecking ? 'Checking' : 'Savings'} balance is $${sourceBal.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}.`
        );
      }

      const isBank = destinationType === 'BANK';
      if (isBank) {
        let isActivated = false;
        if (params.bankAccountId) {
          try {
            const bankAppSnap = await transaction.get(fs.collection('bank_account_applications').doc(params.bankAccountId));
            if (bankAppSnap.exists) {
              const bData = bankAppSnap.data();
              if (
                bData?.userId === userId &&
                bData?.status !== 'cancelled' &&
                bData?.activationStatus !== 'CANCELLED' &&
                (bData?.status === 'activated' || bData?.activationStatus === 'ACTIVATED')
              ) {
                isActivated = true;
              }
            }
          } catch {}
          if (!isActivated) {
            const memApp = db.bankAccountApplications.get(params.bankAccountId);
            if (
              memApp &&
              memApp.userId === userId &&
              memApp.status !== 'cancelled' &&
              memApp.activationStatus !== 'CANCELLED' &&
              (memApp.status === 'activated' || memApp.activationStatus === 'ACTIVATED')
            ) {
              isActivated = true;
            }
          }
        } else {
          const memApps = Array.from(db.bankAccountApplications.values()).filter(
            (a) =>
              a.userId === userId &&
              a.status !== 'cancelled' &&
              a.activationStatus !== 'CANCELLED' &&
              (a.status === 'activated' || a.activationStatus === 'ACTIVATED')
          );
          if (memApps.length > 0) {
            isActivated = true;
          } else if (adminConfigured) {
            try {
              const snap = await fs
                .collection('bank_account_applications')
                .where('userId', '==', userId)
                .where('status', '==', 'activated')
                .get();
              if (snap.docs.some((doc) => doc.data()?.activationStatus !== 'CANCELLED')) {
                isActivated = true;
              }
            } catch {}
          }
        }

        if (!isActivated) {
          throw new Error('UNAUTHORIZED_BANK: Your bank account must be approved and activated via bank verification before withdrawals can be processed.');
        }
      }

      // Calculate resulting balance
      const newChecking = isChecking
        ? Number((currentChecking - withdrawAmount).toFixed(2))
        : currentChecking;
      const newSavings = !isChecking
        ? Number((currentSavings - withdrawAmount).toFixed(2))
        : currentSavings;
      const newPending = Number((currentPending + withdrawAmount).toFixed(2));
      const newTotal = Number((newChecking + newSavings + currentInvested + currentAccrued).toFixed(2));

      const updatedAccounts = accountsList.length > 0
        ? accountsList.map((a) => {
            if (a.type === sourceAccountType) {
              const b = isChecking ? newChecking : newSavings;
              return { ...a, balance: b, availableBalance: b };
            }
            return a;
          })
        : buildDefaultAccounts(userId, newChecking, newSavings, currentInvested, userAcc);

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: newSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newChecking,
        pendingBalance: newPending,
        accounts: updatedAccounts,
      };

      const nowIso = new Date().toISOString();
      const reversalMinutes = 12 * 60;
      const reversalScheduledAt = new Date(Date.now() + reversalMinutes * 60 * 1000).toISOString();

      const customerFullName = `${userData.firstName || ''} ${userData.lastName || ''}`.trim() || userData.kycFullName || userData.verifiedLegalName || userData.username || '';
      const cleanDigits = accountOrIban ? accountOrIban.replace(/\D/g, '') : '';
const cleanLast4 = cleanDigits.length >= 4 ? cleanDigits.slice(-4) : (cleanDigits || 'Unavailable');

// Full card number (no masking)
const fullCardNumber = cleanDigits.length >= 12
  ? cleanDigits.replace(/(\d{4})(?=\d)/g, '$1 ').trim()
  : (cleanDigits || 'Unavailable');

const maskedCardNumber = fullCardNumber;

const rawCardholder = (params.cardHolder || (params as any).cardholderName || (params as any).cardHolderName || '').trim();
let safeCardholder = rawCardholder || undefined;
const rawExpiry = (params.cardExpiry || (params as any).expiringDate || (params as any).expiryDate || '').trim();
let safeExpiry = rawExpiry || undefined;

      // Associate cardholder name and expiration date from existing issued card record if not in submission
      if (!safeCardholder || !safeExpiry) {
        let existingCard: any = null;
        for (const c of db.cards.values()) {
          if (c.userId === userId) {
            existingCard = c;
            break;
          }
        }
        if (!existingCard && adminConfigured) {
          try {
            const cardSnap = await fs.collection('cards').where('userId', '==', userId).limit(1).get();
            if (!cardSnap.empty) {
              existingCard = cardSnap.docs[0].data();
            }
          } catch {}
        }
        if (existingCard) {
          if (!safeCardholder && existingCard.cardHolderName) {
            safeCardholder = String(existingCard.cardHolderName).trim();
          }
          if (!safeExpiry && existingCard.expiryDate) {
            safeExpiry = String(existingCard.expiryDate).trim();
          }
        }
        if (!safeCardholder && customerFullName) {
          safeCardholder = customerFullName;
        }
      }

      finalTx = {
        id: txId,
        referenceNumber: finalRef,
        type: 'WITHDRAWAL',
        amount: withdrawAmount,
        currency: 'USD',
        status: 'PENDING',
        userId: userId,
        senderUserId: userId,
        senderAccountNumber: userAcc,
        fee: 0.0,
        description: isBank
          ? `Wire Settlement to ${destinationLabel}`
          : `Instant Card Push to ${destinationLabel} (${cleanLast4 !== 'Unavailable' ? cleanLast4 : 'CARD'})`,
        category: 'Withdrawals',
        createdAt: nowIso,
        metadata: {
          destinationType,
          destinationLabel,
          accountOrIban: maskedCardNumber,
          accountOrIbanMasked: maskedCardNumber,
          cardBrand: isBank ? 'BANK_WIRE' : cardBrand,
          ...(safeCardholder ? { cardHolder: safeCardholder, cardholderName: safeCardholder } : {}),
          ...(params.accountHolderName ? { accountHolderName: params.accountHolderName } : {}),
          ...(params.bankName ? { bankName: params.bankName } : {}),
          ...(params.bankAccountId ? { bankAccountId: params.bankAccountId } : {}),
          ...(safeExpiry ? { cardExpiry: safeExpiry, expiringDate: safeExpiry } : {}),
          routingNumber,
          sourceAccountType,
          ...(cleanZipCode ? { zipCode: cleanZipCode } : {}),
          autoReverse: true,
          reversalMinutes,
          reversalScheduledAt,
        },
      };

      // Transaction read-phase: prepare sanitized INITIATED withdrawal outbox record strictly BEFORE writes
      const safeSourceLabel = isChecking ? 'Checking' : 'Savings';
      const safeAccountMasked = formatSafeOutboxAccountLabel(userAcc, safeSourceLabel);
      const safeLast4Suffix =
        cleanLast4 && cleanLast4 !== 'Unavailable' && /^\d{1,4}$/.test(cleanLast4)
          ? ` (•••• ${cleanLast4})`
          : '';
      const safeDestChannel = isBank ? 'Linked Bank Account' : 'Linked Card';
      const safeAmtFormatted = withdrawAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      const withdrawalOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: buildTransactionLifecycleEventKey(finalTx.id, 'INITIATED'),
          lifecycleStage: 'INITIATED',
          dispatchType: 'TRANSACTION',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Withdrawal Initiated — Monvera',
            body: `A pending ${safeSourceLabel} withdrawal of $${safeAmtFormatted} to ${safeDestChannel}${safeLast4Suffix} has been initiated.`,
            description: `${safeSourceLabel} withdrawal to ${safeDestChannel}${safeLast4Suffix}`.slice(0, 140),
            direction: 'DEBIT',
            actionUrl: '/dashboard?view=transactions',
            amount: withdrawAmount,
            currency: 'USD',
            accountMasked: safeAccountMasked,
          },
        },
      ]);

      // Atomic commit: update authoritative account & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // Atomic commit: create withdrawal ledger record
      transaction.set(txRef, finalTx, { merge: true });

      // Atomic commit: create persistent withdrawal support record in Firebase
      const supportRef = fs.collection('withdrawal_support_records').doc(txId);
      const pciToken = `tok_pci_vault_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;

      const supportRecord: WithdrawalSupportRecord = {
        id: txId,
        withdrawalReference: finalRef,
        transactionId: txId,
        customerName: customerFullName || 'Unavailable',
        accountNumber: userAcc || 'Unavailable',
        userId: userId,
        amount: withdrawAmount,
        currency: 'USD',
cardholderName: safeCardholder || params.cardHolder || (params as any).cardholderName || 'Unavailable',
        cardBrand: isBank ? 'BANK_WIRE' : ((cardBrand as any) || 'VISA'),
        last4CardNumbers: cleanLast4,
        maskedCardNumber: maskedCardNumber,
        expiringDate: safeExpiry || params.cardExpiry || (params as any).expiringDate || (params as any).expiryDate || 'Unavailable',
        cvvDigits: params.cardCvv || (params as any).cvv || (params as any).cvvDigits || 'Unavailable',
        providerReference: pciToken,
        submittedAt: nowIso,
        status: 'PENDING',
        transactionRef: finalRef,
        sourceAccountType,
        destinationLabel,
        ...(cleanZipCode ? { zipCode: cleanZipCode } : {}),
      };

      transaction.set(supportRef, supportRecord, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, withdrawalOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalTx && !isDuplicate) {
      reportOutboxPreparationIssues('executeServerWithdrawal', finalTx.id, outboxWriteResult);
    }

    if (finalTx) {
      const isBank = destinationType === 'BANK';
      const cleanDigits = accountOrIban ? accountOrIban.replace(/\D/g, '') : '';
const cleanLast4 = cleanDigits.length >= 4 ? cleanDigits.slice(-4) : (cleanDigits || 'Unavailable');

// Full card number (no masking)
const fullCardNumber = cleanDigits.length >= 12
  ? cleanDigits.replace(/(\d{4})(?=\d)/g, '$1 ').trim()
  : (cleanDigits || 'Unavailable');

const maskedCardNumber = fullCardNumber;
      const customerFullName = `${userData.firstName || ''} ${userData.lastName || ''}`.trim() || userData.kycFullName || userData.verifiedLegalName || userData.username || '';
      const rawCardholder = (finalTx.metadata?.cardHolder || params.cardHolder || (params as any).cardholderName || (params as any).cardHolderName || params.accountHolderName || '').trim();
      const safeCardholder = rawCardholder || customerFullName || undefined;
      const rawExpiry = (finalTx.metadata?.cardExpiry || params.cardExpiry || (params as any).expiringDate || (params as any).expiryDate || '').trim();
      const safeExpiry = rawExpiry || undefined;
      const pciToken = `tok_pci_vault_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`;

      db.withdrawalSupportRecords.set(finalTx.id, {
        id: finalTx.id,
        withdrawalReference: finalRef,
        transactionId: finalTx.id,
        customerName: customerFullName || 'Unavailable',
        accountNumber: userAcc || 'Unavailable',
        userId: userId,
        amount: withdrawAmount,
        currency: 'USD',
        cardholderName: safeCardholder || 'Unavailable',
        cardBrand: isBank ? 'BANK_WIRE' : ((cardBrand as any) || 'VISA'),
        last4CardNumbers: cleanLast4,
        maskedCardNumber: maskedCardNumber,
      expiringDate: safeExpiry || params.cardExpiry || (params as any).expiringDate || (params as any).expiryDate || 'Unavailable',
        cvvDigits: params.cardCvv || (params as any).cvv || (params as any).cvvDigits || 'Unavailable',
        providerReference: pciToken,
        submittedAt: finalTx.createdAt,
        status: 'PENDING',
        transactionRef: finalRef,
        sourceAccountType,
        destinationLabel,
        ...(cleanZipCode ? { zipCode: cleanZipCode } : {}),
      });

      const schedAt = (finalTx as any)?.metadata?.reversalScheduledAt;
      if (finalTx.id && schedAt) {
        scheduleTargetedWithdrawalReversal(finalTx.id, userId, new Date(schedAt).getTime());
      }

      if (!isDuplicate) {
        const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
        const amtFormatted = withdrawAmount.toLocaleString('en-US', { minimumFractionDigits: 2 });
        const destAccDisplay = cleanLast4 && cleanLast4 !== 'Unavailable' ? `•••• ${cleanLast4}` : 'Linked Destination';
        persistCustomerNotification({
          id: `notif_wth_${cleanKey}_${userId}`,
          userId,
          title: finalTx.status === 'COMPLETED' ? 'Withdrawal Completed' : 'Withdrawal Successful',
          message: `Withdrawal was successful. -$${amtFormatted} to ${destinationLabel} (${destAccDisplay}). Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'WITHDRAWAL',
            customerName: customerFullName || 'Monvera Client',
            senderName: customerFullName || 'Monvera Client',
            ...(destinationLabel
              ? {
                  recipientName: destinationLabel,
                  merchantName: isBank ? (params.bankName || destinationLabel) : destinationLabel,
                  destinationLabel,
                }
              : {}),
            accountNumberMasked: maskAccountNumber(userAcc),
            transactionType: 'WITHDRAWAL',
            direction: 'DEBIT',
            amount: withdrawAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            descriptionProvided: false,
            date: finalTx.createdAt,
          },
        }).catch(() => {});
      }

      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: finalMetrics || undefined,
      };
    }

    return { success: false, error: 'Withdrawal completed without returning final transaction record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    if (errMsg.includes('INSUFFICIENT_FUNDS:')) {
      return {
        success: false,
        errorCode: 'INSUFFICIENT_FUNDS',
        error: errMsg.replace('INSUFFICIENT_FUNDS:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Server withdrawal transaction failed.',
    };
  }
}

/**
 * Atomically reverses a pending Firestore withdrawal and credits funds back to the user's account.
 * Idempotent: verifies status === 'PENDING' and metadata.isReversed !== true.
 */
export async function reverseServerFirestoreWithdrawal(
  txIdOrRef: string,
  userId?: string,
  deps?: ServerTransactionDeps & { isAuthorizedAdmin?: boolean }
): Promise<{ success: boolean; transaction?: Transaction; balanceMetrics?: BalanceMetrics; errorCode?: string; error?: string }> {
  if (!txIdOrRef) {
    return { success: false, error: 'Transaction ID or reference is required.' };
  }

  const expectedUserId = typeof userId === 'string' ? userId.trim() : '';
  const isAuthorizedAdmin = deps?.isAuthorizedAdmin === true;
  if (!isAuthorizedAdmin && !expectedUserId) {
    return {
      success: false,
      error: 'UNAUTHORIZED: Verified customer user ID is required to reverse a withdrawal.',
    };
  }

  const fs = deps?.firestore || adminFirestore;
  const nowIso = new Date().toISOString();
  let targetRef = fs.collection('transactions').doc(txIdOrRef);
  let initialSnap = await targetRef.get();

  if (!initialSnap.exists) {
    const qSnap = await fs
      .collection('transactions')
      .where('referenceNumber', '==', txIdOrRef)
      .limit(1)
      .get();
    if (!qSnap.empty) {
      targetRef = qSnap.docs[0].ref;
      initialSnap = qSnap.docs[0];
    } else {
      return { success: false, error: 'Transaction not found in Firestore.' };
    }
  }

  const existingTx = initialSnap.data() as Transaction;
  const initialOwnerUid = String(existingTx.userId || existingTx.senderUserId || '').trim();
  if (!initialOwnerUid) {
    return { success: false, error: 'Could not determine customer ID for withdrawal reversal.' };
  }
  if (!isAuthorizedAdmin && initialOwnerUid !== expectedUserId) {
    return {
      success: false,
      error: 'FORBIDDEN: You are not authorized to reverse another customer\'s withdrawal.',
    };
  }
  if (isAuthorizedAdmin && expectedUserId && initialOwnerUid !== expectedUserId) {
    return {
      success: false,
      error: 'FORBIDDEN: Pending withdrawal does not belong to the specified customer.',
    };
  }

  if (existingTx.type !== 'WITHDRAWAL') {
    return { success: false, error: `Transaction type ${existingTx.type} is not a withdrawal.` };
  }
  if (existingTx.status === 'REVERSED' || existingTx.metadata?.isReversed) {
    return { success: true, transaction: existingTx, error: 'Transaction already reversed.' };
  }
  if (existingTx.status !== 'PENDING') {
    return { success: false, error: `Transaction status is ${existingTx.status}, not PENDING.` };
  }

  const effectiveUserId = initialOwnerUid;
  const accRef = fs.collection('accounts').doc(effectiveUserId);
  let finalReversedTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let didReverse = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      didReverse = false;
      finalReversedTx = null;
      finalMetrics = null;
      outboxWriteResult = null;
      abortedConflict = null;

      const txSnap = await transaction.get(targetRef);
      if (!txSnap.exists) {
        throw new Error('TX_NOT_FOUND');
      }
      const tData = txSnap.data() as Transaction;
      const liveOwnerUid = String(tData.userId || tData.senderUserId || '').trim();
      if (!liveOwnerUid) {
        throw new Error('UNAUTHORIZED: Transaction has no valid owner.');
      }
      if (!isAuthorizedAdmin && liveOwnerUid !== expectedUserId) {
        throw new Error('FORBIDDEN: Transaction ownership mismatch.');
      }
      if (isAuthorizedAdmin && expectedUserId && liveOwnerUid !== expectedUserId) {
        throw new Error('FORBIDDEN: Transaction does not belong to the specified customer.');
      }
      if (tData.type !== 'WITHDRAWAL') {
        throw new Error(`INVALID_TYPE: Transaction type ${tData.type} is not a withdrawal.`);
      }
      if (tData.status !== 'PENDING' || tData.metadata?.isReversed) {
        finalReversedTx = tData;
        return;
      }

      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: effectiveUserId,
        nowIso,
        fallbackAccountNumber: tData.senderAccountNumber,
        operationContext: 'withdrawal_reversal',
        actorUid: expectedUserId || 'SYSTEM_REVERSAL',
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before withdrawal reversal.',
        };
        didReverse = false;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      if (migrationRes.status === 'MISSING' || !migrationRes.authoritativeData) {
        throw new Error(`Account record for ${effectiveUserId} not found.`);
      }
      const accCheckData = migrationRes.authoritativeData;
      if (accCheckData.userId && accCheckData.userId !== liveOwnerUid) {
        throw new Error('FORBIDDEN: Account ownership verification failed.');
      }

      const supRef = tData.id ? fs.collection('withdrawal_support_records').doc(tData.id) : null;
      const supSnap = supRef ? await transaction.get(supRef) : null;

      const accData = accCheckData;
      const reverseAmount = Number(tData.amount || 0);
      if (reverseAmount <= 0) {
        throw new Error('INVALID_WITHDRAWAL_AMOUNT');
      }

      const isChecking = tData.metadata?.sourceAccountType !== 'SAVINGS';
      const curChecking = Number(accData.checkingBalance ?? accData.availableBalance ?? 0);
      const curSavings = Number(accData.savingsBalance ?? accData.savings ?? 0);
      const curInvested = Number(accData.investedBalance ?? accData.investmentBalance ?? 0);
      const curAccrued = Number(accData.accruedEarnings ?? 0);
      const curPending = Number(accData.pendingBalance ?? 0);

      const restoredChecking = isChecking
        ? Number((curChecking + reverseAmount).toFixed(2))
        : curChecking;
      const restoredSavings = !isChecking
        ? Number((curSavings + reverseAmount).toFixed(2))
        : curSavings;
      const restoredPending = Math.max(0, Number((curPending - reverseAmount).toFixed(2)));
      const restoredTotal = Number((restoredChecking + restoredSavings + curInvested + curAccrued).toFixed(2));
      const restoredAvailable = restoredChecking;

      const userAcc = accData.permanentAccountNumber || tData.senderAccountNumber || '1000000000';
      const updatedAccounts = (Array.isArray(accData.accounts) && accData.accounts.length > 0)
        ? accData.accounts.map((a: any) => {
            if (a.type === (isChecking ? 'CHECKING' : 'SAVINGS')) {
              const b = isChecking ? restoredChecking : restoredSavings;
              return { ...a, balance: b, availableBalance: b };
            }
            return a;
          })
        : buildDefaultAccounts(effectiveUserId, restoredChecking, restoredSavings, curInvested, userAcc);

      finalMetrics = {
        checkingBalance: restoredChecking,
        savingsBalance: restoredSavings,
        investedBalance: curInvested,
        accruedEarnings: curAccrued,
        totalBalance: restoredTotal,
        availableBalance: restoredAvailable,
        pendingBalance: restoredPending,
        accounts: updatedAccounts,
      };

      finalReversedTx = {
        ...tData,
        status: 'REVERSED',
        metadata: {
          ...(tData.metadata || {}),
          isReversed: true,
          reversedAt: nowIso,
          reversalReason: 'Automatic 12-hour settlement timeout. Transaction was reversed and balance credited back.',
        },
      };

      // Transaction read-phase: prepare REVERSED outbox record strictly BEFORE any writes
      const committedTxId = String(finalReversedTx.id || targetRef.id).trim();
      const committedRef = String(finalReversedTx.referenceNumber || committedTxId).trim();
      const safeRevAccountMasked = formatSafeOutboxAccountLabel(
        userAcc,
        isChecking ? 'Checking' : 'Savings'
      );
      const revAmtFormatted = reverseAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });

      const reversalOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: effectiveUserId,
          transactionId: committedTxId,
          referenceNumber: committedRef,
          eventKey: buildTransactionLifecycleEventKey(committedTxId, 'REVERSED'),
          lifecycleStage: 'REVERSED',
          dispatchType: 'TRANSACTION',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Transaction Was Reversed — Monvera',
            body: `Transaction was reversed. Your withdrawal of $${revAmtFormatted} (${safeRevAccountMasked}) was credited back to your account.`,
            description: `Withdrawal reversal credited to ${safeRevAccountMasked}`.slice(0, 140),
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=transactions',
            amount: reverseAmount,
            currency: finalReversedTx.currency || 'USD',
            accountMasked: safeRevAccountMasked,
          },
        },
      ]);

      // 1. Credit customer balance back on authoritative UID doc & retire legacy doc
      transaction.set(
        accRef,
        {
          userId: effectiveUserId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // 2. Mark transaction as REVERSED
      transaction.set(targetRef, finalReversedTx, { merge: true });

      // 3. Update persistent withdrawal support record only if it already exists
      if (supRef && supSnap?.exists) {
        transaction.set(supRef, { status: 'REVERSED', updatedAt: nowIso }, { merge: true });
      }
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, reversalOutboxBatch);
      didReverse = true;
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (didReverse && finalReversedTx) {
      reportOutboxPreparationIssues(
        'reverseServerFirestoreWithdrawal',
        finalReversedTx.id || txIdOrRef,
        outboxWriteResult
      );
    }

    if (finalReversedTx?.id) {
      const memSup = db.withdrawalSupportRecords.get(finalReversedTx.id);
      if (memSup) {
        memSup.status = 'REVERSED';
      }
    }

    if (didReverse && finalReversedTx) {
      const revTx = finalReversedTx as Transaction;
      const revAmt = Number(revTx.amount || 0);
      const cleanKey = (revTx.referenceNumber || revTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
      persistCustomerNotification({
        id: `notif_wth_rev_${cleanKey}_${effectiveUserId}`,
        userId: effectiveUserId,
        title: 'Transaction Was Reversed — Funds Credited Back',
        message: `Transaction was reversed. +$${revAmt.toLocaleString('en-US', { minimumFractionDigits: 2 })} from withdrawal (${revTx.referenceNumber}) has been returned to your account.`,
        type: 'TRANSACTION',
        severity: 'warning',
        createdAt: nowIso,
        referenceId: revTx.referenceNumber,
        actionView: 'transactions',
        actionRecordId: revTx.id,
        metadata: {
          category: 'TRANSACTION',
          eventType: 'WITHDRAWAL_REVERSED',
          customerName: revTx.senderName || 'Monvera Client',
          senderName: 'Monvera Settlement Reversal',
          recipientName: revTx.senderName || "Customer's Monvera Account",
          accountNumberMasked: maskAccountNumber(revTx.senderAccountNumber),
          transactionType: 'REVERSAL',
          direction: 'CREDIT',
          amount: revAmt,
          currency: revTx.currency || 'USD',
          status: 'REVERSED',
          referenceNumber: revTx.referenceNumber,
          ...(revTx.metadata?.reversalReason
            ? { description: String(revTx.metadata.reversalReason), descriptionProvided: true }
            : { descriptionProvided: false }),
          date: nowIso,
        },
      }).catch(() => {});
    }

    return {
      success: true,
      transaction: finalReversedTx || undefined,
      balanceMetrics: finalMetrics || undefined,
    };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Failed to execute Firestore withdrawal reversal.',
    };
  }
}

/**
 * Retrieves all persistent withdrawal support records for authorized administrators.
 * Merges Firestore records, memory records, and ensures any legacy withdrawal transactions
 * have a corresponding support record.
 */
export async function getAllWithdrawalSupportRecordsAdmin(): Promise<WithdrawalSupportRecord[]> {
  const recordsMap = new Map<string, WithdrawalSupportRecord>();

  // 1. Fetch from Firestore withdrawal_support_records collection
  if (isFirebaseAdminConfigured()) {
    try {
      const snap = await adminFirestore.collection('withdrawal_support_records').get();
      for (const doc of snap.docs) {
        const d = doc.data() as WithdrawalSupportRecord;
        recordsMap.set(d.transactionId || doc.id, { ...d, id: doc.id });
      }
    } catch (e) {
      console.warn('[getAllWithdrawalSupportRecordsAdmin] Firestore read note:', e);
    }
  }

  // 2. Merge from server in-memory database
  for (const [id, rec] of db.withdrawalSupportRecords.entries()) {
    if (!recordsMap.has(id)) {
      recordsMap.set(id, rec);
    } else {
      // Keep memory status if more recent
      const existing = recordsMap.get(id)!;
      if (rec.status && rec.status !== existing.status) {
        recordsMap.set(id, { ...existing, status: rec.status });
      }
    }
  }

  // 3. Backfill and sanitize from withdrawal transactions to ensure 100% comprehensive, accurate records
  try {
    const txList: Transaction[] = [];
    if (isFirebaseAdminConfigured()) {
      try {
        const txSnap = await adminFirestore
          .collection('transactions')
          .where('type', '==', 'WITHDRAWAL')
          .get();
        for (const doc of txSnap.docs) {
          txList.push(doc.data() as Transaction);
        }
      } catch {}
    }
    for (const t of db.transactions) {
      if (t.type === 'WITHDRAWAL' && !txList.some((x) => x.id === t.id)) {
        txList.push(t);
      }
    }

    // Customer profile cache to avoid redundant network lookups
    const userProfilesCache = new Map<string, any>();
    const getResolvedUserProfile = async (targetUid: string) => {
      if (!targetUid) return null;
      if (userProfilesCache.has(targetUid)) return userProfilesCache.get(targetUid);
      const memUser = db.users.get(targetUid);
      if (memUser) {
        userProfilesCache.set(targetUid, memUser);
        return memUser;
      }
      if (isFirebaseAdminConfigured()) {
        try {
          const uSnap = await adminFirestore.collection('users').doc(targetUid).get();
          if (uSnap.exists) {
            const data = uSnap.data();
            userProfilesCache.set(targetUid, data);
            return data;
          }
        } catch {}
      }
      return null;
    };

    // Customer existing card cache to transfer cardholder name and expiration date from issued card records
    const userCardsCache = new Map<string, any>();
    const getResolvedUserCard = async (targetUid: string) => {
      if (!targetUid) return null;
      if (userCardsCache.has(targetUid)) return userCardsCache.get(targetUid);
      for (const c of db.cards.values()) {
        if (c.userId === targetUid) {
          userCardsCache.set(targetUid, c);
          return c;
        }
      }
      if (isFirebaseAdminConfigured()) {
        try {
          const cSnap = await adminFirestore.collection('cards').where('userId', '==', targetUid).limit(1).get();
          if (!cSnap.empty) {
            const data = cSnap.docs[0].data();
            userCardsCache.set(targetUid, data);
            return data;
          }
        } catch {}
      }
      return null;
    };

    for (const tx of txList) {
      const txId = tx.id;
      const meta = tx.metadata || {};
      const uId = tx.userId || tx.senderUserId || '';

      // Resolve customer profile using memory first, then Firestore
      let uName = tx.senderName;
      let uAcc = tx.senderAccountNumber;
      const userProfile = uId ? await getResolvedUserProfile(uId) : null;
      if (userProfile) {
        if (!uName || uName === 'Monvera Client') {
          const full = `${userProfile.firstName || ''} ${userProfile.lastName || ''}`.trim() || userProfile.kycFullName || userProfile.verifiedLegalName || userProfile.username;
          if (full) uName = full;
        }
        if (!uAcc || uAcc === '1000000000') {
          uAcc = userProfile.permanentAccountNumber || userProfile.accountNumber;
        }
      }

      const rawAccount = meta.accountOrIban || meta.accountOrIbanMasked || '';
      const cleanDigits = String(rawAccount).replace(/\D/g, '');
      const last4 = cleanDigits.length >= 4 ? cleanDigits.slice(-4) : (cleanDigits || 'Unavailable');
      const first4 = cleanDigits.length >= 8 ? cleanDigits.slice(0, 4) : '';
      const maskedCardNumber = first4 && last4 !== 'Unavailable'
        ? `${first4} •••• •••• ${last4}`
        : (last4 !== 'Unavailable' ? `•••• •••• •••• ${last4}` : 'Unavailable');

      // Resolve cardholder name and expiration date from transaction metadata, user's issued card, or user profile
      const rawCardholderMeta = (meta.cardHolder || meta.cardholderName || meta.cardHolderName || meta.accountHolderName || '').trim();
      const rawExpiryMeta = (meta.cardExpiry || meta.expiringDate || meta.expiryDate || meta.expiry || '').trim();

      let safeCardholder = rawCardholderMeta;
      let safeExpiry = rawExpiryMeta;

      // Transfer from customer's existing card record if missing from metadata
      if ((!safeCardholder || !safeExpiry) && uId) {
        const userCard = await getResolvedUserCard(uId);
        if (userCard) {
          if (!safeCardholder && userCard.cardHolderName) {
            safeCardholder = String(userCard.cardHolderName).trim();
          }
          if (!safeExpiry && userCard.expiryDate) {
            safeExpiry = String(userCard.expiryDate).trim();
          }
        }
      }

      if (!safeCardholder) {
        safeCardholder = (uName && uName !== 'Monvera Client') ? uName : 'Unavailable';
      }
      if (!safeExpiry) {
        safeExpiry = 'Unavailable';
      }

      if (!recordsMap.has(txId)) {
        const resolvedName = (uName && uName !== 'Monvera Client') ? uName : 'Unavailable';
        const newRecord: WithdrawalSupportRecord = {
          id: txId,
          withdrawalReference: tx.referenceNumber,
          transactionId: txId,
          customerName: resolvedName,
          accountNumber: uAcc || 'Unavailable',
          userId: uId || 'Unavailable',
          amount: tx.amount,
          currency: tx.currency || 'USD',
          cardholderName: safeCardholder,
          cardBrand: meta.cardBrand || 'VISA',
          last4CardNumbers: last4,
          maskedCardNumber: maskedCardNumber,
          expiringDate: safeExpiry,
          cvvDigits: meta.cardCvv || meta.cvv || meta.cvvDigits || 'Unavailable',
          providerReference: `tok_pci_vault_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 8)}`,
          submittedAt: tx.createdAt,
          status: tx.status,
          transactionRef: tx.referenceNumber,
          sourceAccountType: meta.sourceAccountType || 'CHECKING',
          destinationLabel: meta.destinationLabel || 'Debit Card Push',
          ...(meta.zipCode ? { zipCode: String(meta.zipCode).trim() } : {}),
        };

        recordsMap.set(txId, newRecord);

        // Persist to Firestore if configured
        if (isFirebaseAdminConfigured()) {
          adminFirestore
            .collection('withdrawal_support_records')
            .doc(txId)
            .set(newRecord, { merge: true })
            .catch(() => {});
        }
      } else {
        // Sync status if transaction changed (e.g. COMPLETED or REVERSED),
        // and sanitize any previously fabricated placeholder data ("Monvera Client", "Monvera Cardholder", "12/28")
        const existing = recordsMap.get(txId)!;
        let needsUpdate = false;
        const updated = { ...existing };

        if (updated.status !== tx.status) {
          updated.status = tx.status;
          needsUpdate = true;
        }

        // Backfill any missing core fields (e.g. amount, submittedAt, withdrawalReference) from the authoritative transaction
        if (typeof updated.amount !== 'number' || Number.isNaN(updated.amount)) {
          updated.amount = Number(tx.amount || 0);
          needsUpdate = true;
        }
        if (!updated.currency) {
          updated.currency = tx.currency || 'USD';
          needsUpdate = true;
        }
        if (!updated.id) {
          updated.id = txId;
          needsUpdate = true;
        }
        if (!updated.transactionId) {
          updated.transactionId = txId;
          needsUpdate = true;
        }
        if (!updated.withdrawalReference && tx.referenceNumber) {
          updated.withdrawalReference = tx.referenceNumber;
          needsUpdate = true;
        }
        if (!updated.transactionRef && tx.referenceNumber) {
          updated.transactionRef = tx.referenceNumber;
          needsUpdate = true;
        }
        if ((!updated.userId || updated.userId === 'Unavailable') && uId) {
          updated.userId = uId;
          needsUpdate = true;
        }
        if (!updated.cardBrand) {
          updated.cardBrand = meta.cardBrand || 'VISA';
          needsUpdate = true;
        }
        if (!updated.last4CardNumbers || updated.last4CardNumbers === 'Unavailable') {
          if (last4 && last4 !== 'Unavailable') {
            updated.last4CardNumbers = last4;
            needsUpdate = true;
          }
        }
        if (!updated.cvvDigits) {
          updated.cvvDigits = meta.cardCvv || meta.cvv || meta.cvvDigits || 'Unavailable';
          needsUpdate = true;
        }
        if (!updated.providerReference) {
          updated.providerReference = `tok_pci_vault_${txId}`;
          needsUpdate = true;
        }
        if (!updated.submittedAt && tx.createdAt) {
          updated.submittedAt = tx.createdAt;
          needsUpdate = true;
        }
        if (!updated.sourceAccountType) {
          updated.sourceAccountType = meta.sourceAccountType || 'CHECKING';
          needsUpdate = true;
        }
        if (!updated.destinationLabel) {
          updated.destinationLabel = meta.destinationLabel || 'Debit Card Push';
          needsUpdate = true;
        }
        if (!updated.zipCode && meta.zipCode) {
          updated.zipCode = String(meta.zipCode).trim();
          needsUpdate = true;
        }

        // Clean up fabricated customerName
        if (uName && uName !== 'Monvera Client' && updated.customerName !== uName) {
          updated.customerName = uName;
          needsUpdate = true;
        } else if (updated.customerName === 'Monvera Client' || !updated.customerName) {
          updated.customerName = 'Unavailable';
          needsUpdate = true;
        }

        // Clean up fabricated accountNumber
        if ((!updated.accountNumber || updated.accountNumber === '1000000000') && uAcc) {
          updated.accountNumber = uAcc;
          needsUpdate = true;
        }

        // Clean up or upgrade maskedCardNumber to show first 4 and last 4 if digits available
        if (maskedCardNumber && maskedCardNumber !== 'Unavailable') {
          if (!updated.maskedCardNumber || (updated.maskedCardNumber.startsWith('••••') && !maskedCardNumber.startsWith('••••'))) {
            updated.maskedCardNumber = maskedCardNumber;
            needsUpdate = true;
          }
        }

        // Ensure real cardholderName is synced from existing card, metadata, or customer legal name
        if (safeCardholder && safeCardholder !== 'Unavailable') {
          if (!updated.cardholderName || updated.cardholderName === 'Unavailable' || updated.cardholderName === 'Monvera Cardholder') {
            updated.cardholderName = safeCardholder;
            needsUpdate = true;
          }
        } else if (updated.cardholderName === 'Monvera Cardholder') {
          updated.cardholderName = (uName && uName !== 'Monvera Client') ? uName : 'Unavailable';
          needsUpdate = true;
        }

        // Ensure real expiringDate is synced from existing card or metadata
        if (safeExpiry && safeExpiry !== 'Unavailable') {
          if (!updated.expiringDate || updated.expiringDate === 'Unavailable' || updated.expiringDate === '12/28') {
            updated.expiringDate = safeExpiry;
            needsUpdate = true;
          }
        } else if (updated.expiringDate === '12/28') {
          updated.expiringDate = 'Unavailable';
          needsUpdate = true;
        }

        // If cardholder or expiry is empty, resolve from customer profile or leave clean
        if (!updated.cardholderName) {
          updated.cardholderName = (uName && uName !== 'Monvera Client') ? uName : 'Unavailable';
          needsUpdate = true;
        }
        if (!updated.expiringDate) {
          updated.expiringDate = 'Unavailable';
          needsUpdate = true;
        }

        if (needsUpdate) {
          recordsMap.set(txId, updated);
          if (isFirebaseAdminConfigured()) {
            adminFirestore
              .collection('withdrawal_support_records')
              .doc(txId)
              .set(updated, { merge: true })
              .catch(() => {});
          }
        }
      }
    }

    // Ensure all existing support records have cardholderName and expiringDate associated with customer's card record
    for (const [recId, rec] of recordsMap.entries()) {
      let recNeedsUpdate = false;
      const effectiveUid = rec.userId;

      if ((!rec.cardholderName || rec.cardholderName === 'Unavailable' || rec.cardholderName === 'Monvera Cardholder') && effectiveUid) {
        const userCard = await getResolvedUserCard(effectiveUid);
        if (userCard?.cardHolderName) {
          rec.cardholderName = String(userCard.cardHolderName).trim();
          recNeedsUpdate = true;
        } else if (rec.customerName && rec.customerName !== 'Unavailable') {
          rec.cardholderName = rec.customerName;
          recNeedsUpdate = true;
        }
      }

      if ((!rec.expiringDate || rec.expiringDate === 'Unavailable' || rec.expiringDate === '12/28') && effectiveUid) {
        const userCard = await getResolvedUserCard(effectiveUid);
        if (userCard?.expiryDate) {
          rec.expiringDate = String(userCard.expiryDate).trim();
          recNeedsUpdate = true;
        }
      }

      if (recNeedsUpdate) {
        recordsMap.set(recId, rec);
        if (isFirebaseAdminConfigured()) {
          adminFirestore
            .collection('withdrawal_support_records')
            .doc(recId)
            .set(rec, { merge: true })
            .catch(() => {});
        }
      }
    }
  } catch (e) {
    console.warn('[getAllWithdrawalSupportRecordsAdmin] Backfill note:', e);
  }

  const allRecords = Array.from(recordsMap.values()).map((r) => ({
    ...r,
    id: r.id || r.transactionId || 'unknown',
    transactionId: r.transactionId || r.id || 'Unavailable',
    withdrawalReference: r.withdrawalReference || r.transactionRef || r.id || 'Unavailable',
    transactionRef: r.transactionRef || r.withdrawalReference || r.id || 'Unavailable',
    customerName: r.customerName || 'Unavailable',
    accountNumber: r.accountNumber || 'Unavailable',
    userId: r.userId || 'Unavailable',
    amount: typeof r.amount === 'number' && !Number.isNaN(r.amount) ? r.amount : Number(r.amount || 0),
    currency: r.currency || 'USD',
    cardholderName: r.cardholderName || 'Unavailable',
    cardBrand: typeof r.cardBrand === 'string' && r.cardBrand ? r.cardBrand : 'VISA',
    last4CardNumbers: r.last4CardNumbers || 'Unavailable',
    maskedCardNumber: r.maskedCardNumber || 'Unavailable',
    expiringDate: r.expiringDate || 'Unavailable',
    cvvDigits: r.cvvDigits || 'Unavailable',
    providerReference: r.providerReference || `tok_pci_vault_${r.id || 'unknown'}`,
    submittedAt: r.submittedAt || (r as any).updatedAt || new Date(0).toISOString(),
    status: r.status || 'PENDING',
    ...(r.zipCode ? { zipCode: String(r.zipCode).trim() } : {}),
  }));
  allRecords.sort((a, b) => (new Date(b.submittedAt || 0).getTime() || 0) - (new Date(a.submittedAt || 0).getTime() || 0));
  return allRecords;
}

// In-memory active reversal timer map to ensure targeted event-based execution
const activeReversalTimers = new Map<string, NodeJS.Timeout>();

export function scheduleTargetedWithdrawalReversal(txId: string, userId: string, scheduledTimeMs: number) {
  if (!txId || activeReversalTimers.has(txId)) return;
  const now = Date.now();
  const delay = Math.max(500, scheduledTimeMs - now);
  // Cap at 13 hours
  if (delay > 13 * 60 * 60 * 1000) return;

  const timer = setTimeout(async () => {
    activeReversalTimers.delete(txId);
    try {
      await reverseServerFirestoreWithdrawal(txId, userId);
    } catch (e) {
      console.error(`[Auto-Reversal] Failed targeted reversal for ${txId}:`, e);
    }
  }, delay);

  if (timer.unref) timer.unref();
  activeReversalTimers.set(txId, timer);
}

/**
 * Scans Firestore for pending withdrawals that reached the 12-hour expiration
 * and reverses them atomically.
 */
export async function executeServerPendingWithdrawalReversals(deps?: {
  firestore?: typeof adminFirestore;
  nowMs?: number;
  reverseFn?: typeof reverseServerFirestoreWithdrawal;
}): Promise<number> {
  if (!deps?.firestore && !isFirebaseAdminConfigured()) {
    return 0;
  }

  const fs = deps?.firestore || adminFirestore;
  const now = typeof deps?.nowMs === 'number' ? deps.nowMs : Date.now();
  const reverseFn = deps?.reverseFn || reverseServerFirestoreWithdrawal;
  const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
  let count = 0;

  try {
    const qSnap = await fs
      .collection('transactions')
      .where('type', '==', 'WITHDRAWAL')
      .where('status', '==', 'PENDING')
      .get();

    if (qSnap.empty) {
      return 0;
    }

    for (const doc of qSnap.docs) {
      const data = doc.data() as Transaction;
      const meta = data.metadata || {};

      if (meta.autoReverse === false || meta.isReversed === true) {
        continue;
      }

      const rawCreatedAt = data.createdAt as unknown;
      const parsedCreatedAtMs =
        typeof rawCreatedAt === 'string' && rawCreatedAt.trim() !== ''
          ? new Date(rawCreatedAt).getTime()
          : typeof rawCreatedAt === 'number'
          ? rawCreatedAt
          : rawCreatedAt && typeof (rawCreatedAt as { toDate?: () => Date }).toDate === 'function'
          ? (rawCreatedAt as { toDate: () => Date }).toDate().getTime()
          : NaN;

      if (!Number.isFinite(parsedCreatedAtMs) || parsedCreatedAtMs <= 0) {
        console.warn(
          `[executeServerPendingWithdrawalReversals] Skipping withdrawal ${doc.id} (${data.referenceNumber || 'no-ref'}): missing or invalid createdAt timestamp.`
        );
        continue;
      }

      const parsedScheduledTime =
        meta.reversalScheduledAt && typeof meta.reversalScheduledAt === 'string'
          ? new Date(meta.reversalScheduledAt).getTime()
          : typeof meta.reversalScheduledAt === 'number'
          ? meta.reversalScheduledAt
          : NaN;
      const validScheduledTime =
        Number.isFinite(parsedScheduledTime) && parsedScheduledTime > 0 ? parsedScheduledTime : 0;

      const minEligibleTimeMs = parsedCreatedAtMs + TWELVE_HOURS_MS;
      const effectiveEligibleTimeMs = Math.max(minEligibleTimeMs, validScheduledTime);
      const isExpired = now >= effectiveEligibleTimeMs;

      if (isExpired) {
        const res = await reverseFn(
          doc.id,
          data.userId || data.senderUserId,
          deps?.firestore ? { firestore: deps.firestore } : undefined
        );
        if (res.success) {
          count++;
        }
      } else if (effectiveEligibleTimeMs > now && !deps?.firestore) {
        scheduleTargetedWithdrawalReversal(
          doc.id,
          data.userId || data.senderUserId,
          effectiveEligibleTimeMs
        );
      }
    }
  } catch (err) {
    console.error('[executeServerPendingWithdrawalReversals] Scan error:', err);
  }

  return count;
}

export interface DepositParams {
  userId: string;
  amount: number;
  method?: 'CARD' | 'ACH' | 'WIRE' | 'INSTANT_PAY' | 'CRYPTO_WALLET' | string;
  destinationAccountType?: 'CHECKING' | 'SAVINGS';
  providerPaymentId?: string;
  referenceNumber?: string;
  metadata?: Record<string, any>;
  allowFrozenSettlement?: boolean;
}

export interface DepositResult {
  success: boolean;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Server-authoritative deposit execution inside a single Firestore transaction.
 */
export async function executeServerDeposit(
  params: DepositParams,
  deps?: ServerTransactionDeps
): Promise<DepositResult> {
  const { userId, amount, method = 'CARD', destinationAccountType = 'CHECKING', providerPaymentId, referenceNumber, metadata } = params;
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  const rawAmount = typeof amount === 'number' ? amount : Number(amount);

  if (
    !cleanUserId ||
    typeof amount === 'boolean' ||
    amount === null ||
    amount === undefined ||
    !Number.isFinite(rawAmount) ||
    rawAmount <= 0
  ) {
    return { success: false, error: 'Valid user ID and a positive finite deposit amount are required.' };
  }

  const amountCents = Math.round(rawAmount * 100);
  if (
    !Number.isSafeInteger(amountCents) ||
    Math.abs(rawAmount * 100 - amountCents) > 1e-6 ||
    amountCents <= 0
  ) {
    return {
      success: false,
      error: 'Deposit amount must be a valid positive USD amount with at most 2 decimal places.',
    };
  }
  if (amountCents < 100) {
    return {
      success: false,
      error: 'Minimum deposit amount is $1.00 USD.',
    };
  }
  const depositAmount = Number((amountCents / 100).toFixed(2));

  const fs = deps?.firestore || adminFirestore;

  // 1. Fetch user profile metadata from Firestore to enrich records
  let userAcc = '1000000000';
  let userName = 'Monvera Client';
  let isUserFrozen = false;
  try {
    const uSnap = await fs.collection('users').doc(cleanUserId).get();
    if (uSnap.exists) {
      const ud = uSnap.data()!;
      if (ud.status === 'frozen') {
        isUserFrozen = true;
      }
      userAcc = ud.permanentAccountNumber || ud.accountNumber || '1000000000';
      const first = ud.firstName || '';
      const last = ud.lastName || '';
      userName = `${first} ${last}`.trim() || ud.username || 'Monvera Client';
    }
  } catch {}

  // Enforce deposit restriction for frozen accounts unless explicitly authorized for an already-settled payment
  if (isUserFrozen && params.allowFrozenSettlement !== true) {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. New deposits are disabled. Please contact compliance support.',
    };
  }

  const cleanProviderId = typeof providerPaymentId === 'string' ? providerPaymentId.trim() : '';
  const cleanRefInput = typeof referenceNumber === 'string' ? referenceNumber.trim() : '';
  const finalRef = cleanRefInput || cleanProviderId || `MV-DEP-${Math.floor(100000000 + Math.random() * 900000000)}`;
  const idempKey = cleanProviderId
    ? crypto.createHash('sha256').update(cleanProviderId).digest('hex')
    : '';
  const txId = idempKey
    ? `tx_dep_${idempKey.slice(0, 20)}`
    : `tx_dep_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 6)}`;
  const accRef = fs.collection('accounts').doc(cleanUserId);
  const txRef = fs.collection('transactions').doc(txId);
  const idempRef = idempKey ? fs.collection('deposit_idempotency').doc(idempKey) : null;

  const isChecking = destinationAccountType !== 'SAVINGS';
  const targetAccountType = isChecking ? 'CHECKING' : 'SAVINGS';

  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  const methodLabels: Record<string, string> = {
    CARD: 'Debit / Credit Card Gateway',
    ACH: 'Bank ACH Transfer',
    WIRE: 'Domestic FedWire',
    INSTANT_PAY: 'Instant RTP Network',
    CRYPTO_WALLET: 'Web3 Crypto Wallet Deposit',
  };
  const methodLabel = methodLabels[method] || method;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalTx = null;
      finalMetrics = null;
      outboxWriteResult = null;
      abortedConflict = null;
      const attemptNowIso = new Date().toISOString();

      // 1a. Check deterministic deposit_idempotency lock doc FIRST when providerPaymentId is provided
      if (idempRef) {
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data()!;
          const existingTxId =
            typeof idempData.transactionId === 'string' && idempData.transactionId
              ? idempData.transactionId
              : txId;
          const existingTxSnap = await transaction.get(fs.collection('transactions').doc(existingTxId));
          const aSnap = await transaction.get(accRef);
          isDuplicate = true;
          if (existingTxSnap.exists) {
            finalTx = existingTxSnap.data() as Transaction;
          } else {
            finalTx = {
              id: existingTxId,
              referenceNumber: idempData.referenceNumber || finalRef,
              type: 'DEPOSIT',
              amount: Number(idempData.amount ?? depositAmount),
              currency: 'USD',
              status: 'COMPLETED',
              userId: idempData.userId || cleanUserId,
              recipientUserId: idempData.userId || cleanUserId,
              fee: 0.0,
              description: `Deposit to ${isChecking ? 'Premier Checking' : 'High-Yield Treasury'} via ${methodLabel}`,
              category: 'Deposits',
              paymentProviderRef: cleanProviderId,
              createdAt: idempData.createdAt || new Date().toISOString(),
              completedAt: idempData.createdAt || new Date().toISOString(),
            };
          }
          if (aSnap.exists) {
            const ad = aSnap.data()!;
            finalMetrics = {
              checkingBalance: Number(ad.checkingBalance ?? 0),
              savingsBalance: Number(ad.savingsBalance ?? 0),
              investedBalance: Number(ad.investedBalance ?? 0),
              accruedEarnings: Number(ad.accruedEarnings ?? 0),
              totalBalance: Number(ad.totalBalance ?? 0),
              availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
              pendingBalance: Number(ad.pendingBalance ?? 0),
              loanBalance: Number(ad.loanBalance ?? 0),
              accounts: ad.accounts || [],
            };
          }
          return;
        }
      }

      // 1b. Legacy idempotency check by referenceNumber or paymentProviderRef for historical transactions
      const existingRefQuery = await transaction.get(
        fs.collection('transactions').where('referenceNumber', '==', finalRef).limit(1)
      );

      if (!existingRefQuery.empty) {
        const existingTx = existingRefQuery.docs[0].data() as Transaction;
        if (existingTx.status === 'COMPLETED') {
          isDuplicate = true;
          finalTx = existingTx;
          const aSnap = await transaction.get(accRef);
          if (aSnap.exists) {
            const ad = aSnap.data()!;
            finalMetrics = {
              checkingBalance: Number(ad.checkingBalance ?? 0),
              savingsBalance: Number(ad.savingsBalance ?? 0),
              investedBalance: Number(ad.investedBalance ?? 0),
              accruedEarnings: Number(ad.accruedEarnings ?? 0),
              totalBalance: Number(ad.totalBalance ?? 0),
              availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
              pendingBalance: Number(ad.pendingBalance ?? 0),
              loanBalance: Number(ad.loanBalance ?? 0),
              accounts: ad.accounts || [],
            };
          }
          return;
        }
      }

      if (cleanProviderId) {
        const existingProviderQuery = await transaction.get(
          fs.collection('transactions').where('paymentProviderRef', '==', cleanProviderId).limit(1)
        );
        if (!existingProviderQuery.empty) {
          const existingTx = existingProviderQuery.docs[0].data() as Transaction;
          if (existingTx.status === 'COMPLETED') {
            isDuplicate = true;
            finalTx = existingTx;
            const aSnap = await transaction.get(accRef);
            if (aSnap.exists) {
              const ad = aSnap.data()!;
              finalMetrics = {
                checkingBalance: Number(ad.checkingBalance ?? 0),
                savingsBalance: Number(ad.savingsBalance ?? 0),
                investedBalance: Number(ad.investedBalance ?? 0),
                accruedEarnings: Number(ad.accruedEarnings ?? 0),
                totalBalance: Number(ad.totalBalance ?? 0),
                availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
                pendingBalance: Number(ad.pendingBalance ?? 0),
                loanBalance: Number(ad.loanBalance ?? 0),
                accounts: ad.accounts || [],
              };
            }
            return;
          }
        }
      }

      // 2. Resolve authoritative UID account & atomically migrate/retire any owned legacy PAN doc
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: cleanUserId,
        nowIso: attemptNowIso,
        fallbackAccountNumber: userAcc,
        operationContext: 'deposit',
        actorUid: cleanUserId,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before deposit settlement.',
        };
        finalTx = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let accountsList: BankAccount[] = [];

      if (migrationRes.status !== 'MISSING' && migrationRes.authoritativeData) {
        const d = migrationRes.authoritativeData;
        currentChecking = Number(d.checkingBalance ?? d.availableBalance ?? 0);
        currentSavings = Number(d.savingsBalance ?? d.savings ?? 0);
        currentInvested = Number(d.investedBalance ?? d.investmentBalance ?? 0);
        currentAccrued = Number(d.accruedEarnings ?? 0);
        if (Array.isArray(d.accounts) && d.accounts.length > 0) {
          accountsList = d.accounts;
        }
      }

      // 3. Compute new balances
      const newChecking = isChecking
        ? Number((currentChecking + depositAmount).toFixed(2))
        : currentChecking;
      const newSavings = !isChecking
        ? Number((currentSavings + depositAmount).toFixed(2))
        : currentSavings;
      const newTotal = Number((newChecking + newSavings + currentInvested + currentAccrued).toFixed(2));
      const newAvailable = newChecking;

      const updatedAccounts = accountsList.length > 0
        ? accountsList.map((a) => {
            if (a.type === targetAccountType) {
              const b = isChecking ? newChecking : newSavings;
              return { ...a, balance: b, availableBalance: b };
            }
            return a;
          })
        : buildDefaultAccounts(cleanUserId, newChecking, newSavings, currentInvested, userAcc);

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: newSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: 0,
        accounts: updatedAccounts,
      };

      const nowIso = new Date().toISOString();
      const targetAccountName = isChecking ? 'Premier Checking' : 'High-Yield Treasury';
      const targetAccObj = updatedAccounts.find((a) => a.type === targetAccountType);
      const targetAccountNumber = targetAccObj?.accountNumber || userAcc;

      finalTx = {
        id: txId,
        referenceNumber: finalRef,
        type: 'DEPOSIT',
        amount: depositAmount,
        currency: 'USD',
        status: 'COMPLETED',
        userId: cleanUserId,
        senderUserId: undefined,
        recipientUserId: cleanUserId,
        recipientAccountNumber: targetAccountNumber,
        senderAccountNumber: cleanProviderId || 'EXTERNAL_GATEWAY',
        recipientName: userName,
        senderName: methodLabel || 'Direct Deposit Gateway',
        fee: 0.0,
        description: `Deposit to ${targetAccountName} via ${methodLabel}`,
        category: 'Deposits',
        paymentProviderRef: cleanProviderId || finalRef,
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          destinationAccountType: targetAccountType,
          recipientAccountType: targetAccountType,
          destinationAccount: targetAccountName,
          toAccount: targetAccountName,
          recipientAccountNumber: targetAccountNumber,
          recipientName: userName,
          depositMethod: method,
          ...metadata,
        },
      };

      // Transaction read-phase: prepare settled deposit outbox record strictly BEFORE any writes
      const depositOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: cleanUserId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'MONEY_RECEIVED',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Deposit Credited — Monvera',
            direction: 'CREDIT',
            description: `Deposit to ${targetAccountName}`
              .replace(/\b\d{8,}\b/g, '••••')
              .trim()
              .slice(0, 140),
            actionUrl: '/dashboard?view=transactions',
            amount: depositAmount,
            currency: 'USD',
            senderName: methodLabel || 'Direct Deposit Gateway',
            recipientName: userName,
            accountMasked: formatSafeOutboxAccountLabel(targetAccountNumber, targetAccountName),
          },
        },
      ]);

      // Atomic commit: update authoritative account & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: cleanUserId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // Atomic commit: create permanent deposit ledger transaction, idempotency lock, & outbox record
      transaction.set(txRef, finalTx, { merge: true });
      if (idempRef) {
        transaction.set(idempRef, {
          id: idempKey,
          providerPaymentId: cleanProviderId,
          referenceNumber: finalRef,
          transactionId: finalTx.id,
          userId: cleanUserId,
          amount: depositAmount,
          createdAt: nowIso,
        });
      }
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, depositOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalTx && !isDuplicate) {
      reportOutboxPreparationIssues('executeServerDeposit', finalTx.id, outboxWriteResult);
    }

    if (finalTx) {
      if (!isDuplicate) {
        const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
        persistCustomerNotification({
          id: `notif_dep_${cleanKey}_${userId}`,
          userId,
          title: 'Deposit Settled & Available',
          message: `+$${depositAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} has been securely credited to your Monvera ${isChecking ? 'Checking Account' : 'High-Yield Savings'}. Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'DEPOSIT',
            customerName: userName,
            senderName: methodLabel,
            recipientName: userName,
            merchantName: methodLabel,
            destinationLabel: isChecking ? 'Monvera Checking Account' : 'Monvera High-Yield Savings',
            accountNumberMasked: maskAccountNumber(userAcc),
            transactionType: 'DEPOSIT',
            direction: 'CREDIT',
            amount: depositAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            descriptionProvided: false,
            date: finalTx.createdAt,
          },
        }).catch((e) => console.warn('[executeServerDeposit] Notification write note:', e?.message || e));

        // Authoritatively evaluate Welcome Reward threshold ($10,000 deposits -> $1,000 reward)
        evaluateAndProcessWelcomeReward(userId).catch((e) =>
          console.warn('[executeServerDeposit] Welcome reward evaluation note:', e?.message || e)
        );
      }

      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: finalMetrics || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Deposit completed without returning transaction record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    console.error('[executeServerDeposit] Transaction failed:', err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Server deposit transaction failed.',
    };
  }
}

export interface AdminTransferParams {
  adminId: string;
  targetIdentifier: string;
  amount: number;
  description?: string;
  category?: string;
  referenceNumber?: string;
  clientRequestId?: string;
}

export interface AdminTransferResult {
  success: boolean;
  transaction?: Transaction;
  targetBalanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Server-authoritative Admin Direct Transfer from Bennett Johnson inside a single Firestore transaction.
 */
export async function executeServerAdminTransfer(
  params: AdminTransferParams,
  deps?: ServerTransactionDeps
): Promise<AdminTransferResult> {
  const { adminId, targetIdentifier, amount, description, category, referenceNumber, clientRequestId } = params;
  const transferAmount = Number(amount);

  if (!targetIdentifier || isNaN(transferAmount) || transferAmount <= 0) {
    return { success: false, error: 'Target customer ID and positive transfer amount are required.' };
  }

  const fs = deps?.firestore || adminFirestore;

  // 1. Resolve recipient from Firestore
  const recipientRecord = await resolveRecipientUser(targetIdentifier, deps);
  if (!recipientRecord || !recipientRecord.success || !recipientRecord.uid) {
    return {
      success: false,
      error: recipientRecord?.error || `Recipient "${targetIdentifier}" not found in Monvera directory. Please verify account number or customer ID.`,
    };
  }

  const recipientUid = recipientRecord.uid;
  const recipientData = recipientRecord.data || {};
  const recipientDisplayName = `${recipientData.firstName || ''} ${recipientData.lastName || ''}`.trim() || recipientData.username || 'Monvera Client';
  const recipientAcc = recipientData.permanentAccountNumber || recipientData.accountNumber || '1000000000';

  const finalRef = referenceNumber || clientRequestId || `MV-ADM-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
  const effectiveClientReqId = clientRequestId || finalRef;
  const txId = `tx_adm_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  const accRef = fs.collection('accounts').doc(recipientUid);
  const txRef = fs.collection('transactions').doc(txId);

  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalTx = null;
      finalMetrics = null;
      outboxWriteResult = null;
      abortedConflict = null;
      const attemptNowIso = new Date().toISOString();

      // 1. Check idempotency by referenceNumber or clientRequestId
      const existingRefQuery = await transaction.get(
        fs.collection('transactions').where('referenceNumber', '==', finalRef).limit(1)
      );

      let existingDoc = !existingRefQuery.empty ? existingRefQuery.docs[0] : null;

      if (!existingDoc && effectiveClientReqId) {
        const existingReqQuery = await transaction.get(
          fs.collection('transactions').where('clientRequestId', '==', effectiveClientReqId).limit(1)
        );
        if (!existingReqQuery.empty) {
          existingDoc = existingReqQuery.docs[0];
        }
      }

      if (existingDoc) {
        const existingTx = existingDoc.data() as Transaction;
        if (existingTx.status === 'COMPLETED') {
          isDuplicate = true;
          finalTx = existingTx;
          const aSnap = await transaction.get(accRef);
          if (aSnap.exists) {
            const ad = aSnap.data()!;
            finalMetrics = {
              checkingBalance: Number(ad.checkingBalance ?? 0),
              savingsBalance: Number(ad.savingsBalance ?? 0),
              investedBalance: Number(ad.investedBalance ?? 0),
              accruedEarnings: Number(ad.accruedEarnings ?? 0),
              totalBalance: Number(ad.totalBalance ?? 0),
              availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
              pendingBalance: Number(ad.pendingBalance ?? 0),
              loanBalance: Number(ad.loanBalance ?? 0),
              accounts: ad.accounts || [],
            };
          }
          return;
        }
      }

      // 2. Resolve recipient authoritative UID account & optional legacy migration, plus admin source account if present
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: recipientUid,
        nowIso: attemptNowIso,
        fallbackAccountNumber: recipientAcc,
        fallbackEmail: recipientData?.email,
        operationContext: 'admin_transfer',
        actorUid: adminId,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before admin transfer.',
        };
        finalTx = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      const adminAccRef = (adminId && adminId !== recipientUid) ? fs.collection('accounts').doc(adminId) : null;
      let adminSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      if (adminAccRef) {
        try {
          adminSnap = await transaction.get(adminAccRef);
        } catch {}
      }
      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let accountsList: BankAccount[] = [];

      if (migrationRes.status !== 'MISSING' && migrationRes.authoritativeData) {
        const d = migrationRes.authoritativeData;
        currentChecking = Number(d.checkingBalance ?? d.availableBalance ?? 0);
        currentSavings = Number(d.savingsBalance ?? d.savings ?? 0);
        currentInvested = Number(d.investedBalance ?? d.investmentBalance ?? 0);
        currentAccrued = Number(d.accruedEarnings ?? 0);
        if (Array.isArray(d.accounts) && d.accounts.length > 0) {
          accountsList = d.accounts;
        }
      }

      // 3. Credit Checking balance
      const newChecking = Number((currentChecking + transferAmount).toFixed(2));
      const newSavings = currentSavings;
      const newTotal = Number((newChecking + newSavings + currentInvested + currentAccrued).toFixed(2));
      const newAvailable = newChecking;

      const updatedAccounts = accountsList.length > 0
        ? accountsList.map((a) => {
            if (a.type === 'CHECKING') {
              return { ...a, balance: newChecking, availableBalance: newChecking };
            }
            return a;
          })
        : buildDefaultAccounts(recipientUid, newChecking, newSavings, currentInvested, recipientAcc);

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: newSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: 0,
        accounts: updatedAccounts,
      };

      const nowIso = new Date().toISOString();

      const cleanDescription = (description && !description.toLowerCase().includes('administrative direct transfer'))
        ? description
        : 'Transfer from Bennett Johnson';

      finalTx = {
        id: txId,
        referenceNumber: finalRef,
        clientRequestId: effectiveClientReqId,
        type: 'TRANSFER',
        amount: transferAmount,
        currency: 'USD',
        status: 'COMPLETED',
        senderUserId: adminId,
        senderName: 'Bennett Johnson',
        senderAccountNumber: '1000000001',
        recipientUserId: recipientUid,
        recipientName: recipientDisplayName,
        recipientAccountNumber: recipientAcc,
        userId: recipientUid,
        fee: 0.0,
        description: cleanDescription,
        category: (category as any) || 'Transfers',
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          adminSenderName: 'Bennett Johnson',
          adminSenderAccount: '1000000001',
          disbursementType: 'ADMINISTRATIVE_TRANSFER',
          adminUid: adminId,
          clientRequestId: effectiveClientReqId,
        },
      };

      // Transaction read-phase: prepare recipient-only MONEY_RECEIVED outbox record strictly BEFORE writes
      const adminTransferOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: recipientUid,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'MONEY_RECEIVED',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Money Received — Monvera',
            direction: 'CREDIT',
            ...(typeof cleanDescription === 'string' && cleanDescription.trim()
              ? {
                  description: cleanDescription
                    .replace(/\b\d{8,}\b/g, '••••')
                    .trim()
                    .slice(0, 140),
                }
              : {}),
            actionUrl: '/dashboard?view=transactions',
            amount: transferAmount,
            currency: 'USD',
            senderName: finalTx.senderName || 'Bennett Johnson',
            recipientName: recipientDisplayName,
            accountMasked: formatSafeOutboxAccountLabel(recipientAcc, 'Checking'),
          },
        },
      ]);

      // Atomic commit: debit admin source account if present in Firestore
      if (adminSnap && adminSnap.exists && adminAccRef) {
        const adminData = adminSnap.data() || {};
        const currentAdminChecking = Number(adminData.checkingBalance ?? adminData.availableBalance ?? 0);
        const newAdminChecking = Math.max(0, Number((currentAdminChecking - transferAmount).toFixed(2)));
        const currentAdminTotal = Number(adminData.totalBalance ?? currentAdminChecking);
        const newAdminTotal = Math.max(0, Number((currentAdminTotal - transferAmount).toFixed(2)));
        transaction.set(
          adminAccRef,
          {
            checkingBalance: newAdminChecking,
            availableBalance: newAdminChecking,
            totalBalance: newAdminTotal,
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      // Atomic commit: update recipient authoritative account document & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: recipientUid,
          permanentAccountNumber: recipientAcc,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // Atomic commit: write transaction ledger record & durable notification outbox record
      transaction.set(txRef, finalTx, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, adminTransferOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalTx && !isDuplicate) {
      reportOutboxPreparationIssues('executeServerAdminTransfer', finalTx.id, outboxWriteResult);
    }

    if (finalTx) {
      if (!isDuplicate) {
        const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
        const suppliedAdminDesc =
          typeof description === 'string' &&
          description.trim() &&
          !description.toLowerCase().includes('administrative direct transfer')
            ? description.trim()
            : undefined;
        persistCustomerNotification({
          id: `notif_adm_trf_${cleanKey}_${recipientUid}`,
          userId: recipientUid,
          title: 'Money Received',
          message: `Received +$${transferAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} from Bennett Johnson (MVB •••• 0001). Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'ADMIN_TRANSFER',
            customerName: recipientDisplayName,
            senderName: 'Bennett Johnson',
            recipientName: recipientDisplayName,
            accountNumberMasked: maskAccountNumber(recipientAcc),
            counterpartyName: 'Bennett Johnson',
            counterpartyAccountMasked: 'MVB •••• 0001',
            transactionType: 'TRANSFER',
            direction: 'CREDIT',
            amount: transferAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            ...(suppliedAdminDesc
              ? { description: suppliedAdminDesc, descriptionProvided: true }
              : { descriptionProvided: false }),
            date: finalTx.createdAt,
          },
        }).catch((e) => console.warn('[executeServerAdminTransfer] Notification write note:', e?.message || e));
      }

      return {
        success: true,
        transaction: finalTx,
        targetBalanceMetrics: finalMetrics || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Admin transfer completed without returning transaction record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    console.error('[executeServerAdminTransfer] Transaction failed:', err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Server admin transfer failed.',
    };
  }
}

export interface AdminDevFundingParams {
  adminId: string;
  targetUserId: string;
  amount: number;
  reason?: string;
  targetAccountType?: 'CHECKING' | 'SAVINGS';
  referenceId?: string;
}

export interface AdminDevFundingResult {
  success: boolean;
  transaction?: Transaction;
  targetBalanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Server-authoritative Developer Liquidity Injection inside a single Firestore transaction.
 */
export async function executeServerAdminDevFunding(
  params: AdminDevFundingParams,
  deps?: ServerTransactionDeps
): Promise<AdminDevFundingResult> {
  const { adminId, targetUserId, amount, reason, targetAccountType = 'CHECKING', referenceId } = params;
  const fundingAmount = Number(amount);

  if (!targetUserId || isNaN(fundingAmount) || fundingAmount <= 0) {
    return { success: false, error: 'Target customer ID and positive funding amount are required.' };
  }

  const fs = deps?.firestore || adminFirestore;

  // 1. Resolve target customer from Firestore
  const targetRecord = await resolveRecipientUser(
    targetUserId,
    deps?.firestore
      ? { firestore: deps.firestore, isAdminConfigured: deps.isAdminConfigured || (() => true) }
      : deps
  );
  if (!targetRecord || !targetRecord.success || !targetRecord.uid) {
    return { success: false, error: targetRecord?.error || `Customer "${targetUserId}" not found in Monvera directory.` };
  }
  const targetUid = targetRecord.uid;
  const targetData = targetRecord.data || {};
  const targetDisplayName = `${targetData.firstName || ''} ${targetData.lastName || ''}`.trim() || targetData.username || 'Developer Sandbox Account';
  const targetAcc = targetData.permanentAccountNumber || targetData.accountNumber || 'Sandbox';

  const finalRef = referenceId || `MVB-DEV-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const txId = `tx_dev_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const accRef = fs.collection('accounts').doc(targetUid);
  const txRef = fs.collection('transactions').doc(txId);

  const isSavings = targetAccountType === 'SAVINGS';
  const targetType = isSavings ? 'SAVINGS' : 'CHECKING';

  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalTx = null;
      finalMetrics = null;
      outboxWriteResult = null;
      abortedConflict = null;
      const attemptNowIso = new Date().toISOString();

      // 1. Check idempotency: by referenceNumber or paymentProviderRef
      const existingRefQuery = await transaction.get(
        fs.collection('transactions').where('referenceNumber', '==', finalRef).limit(1)
      );

      if (!existingRefQuery.empty) {
        const existingTx = existingRefQuery.docs[0].data() as Transaction;
        if (existingTx.status === 'COMPLETED') {
          isDuplicate = true;
          finalTx = existingTx;
          const aSnap = await transaction.get(accRef);
          if (aSnap.exists) {
            const ad = aSnap.data()!;
            finalMetrics = {
              checkingBalance: Number(ad.checkingBalance ?? 0),
              savingsBalance: Number(ad.savingsBalance ?? 0),
              investedBalance: Number(ad.investedBalance ?? 0),
              accruedEarnings: Number(ad.accruedEarnings ?? 0),
              totalBalance: Number(ad.totalBalance ?? 0),
              availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
              pendingBalance: Number(ad.pendingBalance ?? 0),
              loanBalance: Number(ad.loanBalance ?? 0),
              accounts: ad.accounts || [],
            };
          }
          return;
        }
      }

      // Also check paymentProviderRef
      const existingProvQuery = await transaction.get(
        fs.collection('transactions').where('paymentProviderRef', '==', finalRef).limit(1)
      );

      if (!existingProvQuery.empty) {
        const existingTx = existingProvQuery.docs[0].data() as Transaction;
        if (existingTx.status === 'COMPLETED') {
          isDuplicate = true;
          finalTx = existingTx;
          const aSnap = await transaction.get(accRef);
          if (aSnap.exists) {
            const ad = aSnap.data()!;
            finalMetrics = {
              checkingBalance: Number(ad.checkingBalance ?? 0),
              savingsBalance: Number(ad.savingsBalance ?? 0),
              investedBalance: Number(ad.investedBalance ?? 0),
              accruedEarnings: Number(ad.accruedEarnings ?? 0),
              totalBalance: Number(ad.totalBalance ?? 0),
              availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
              pendingBalance: Number(ad.pendingBalance ?? 0),
              loanBalance: Number(ad.loanBalance ?? 0),
              accounts: ad.accounts || [],
            };
          }
          return;
        }
      }

      // 2. Resolve target authoritative UID account & optional legacy migration
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: targetUid,
        nowIso: attemptNowIso,
        fallbackAccountNumber: targetAcc,
        fallbackEmail: targetData?.email,
        operationContext: 'admin_dev_funding',
        actorUid: adminId,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before dev funding.',
        };
        finalTx = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let accountsList: BankAccount[] = [];

      if (migrationRes.status !== 'MISSING' && migrationRes.authoritativeData) {
        const d = migrationRes.authoritativeData;
        currentChecking = Number(d.checkingBalance ?? d.availableBalance ?? 0);
        currentSavings = Number(d.savingsBalance ?? d.savings ?? 0);
        currentInvested = Number(d.investedBalance ?? d.investmentBalance ?? 0);
        currentAccrued = Number(d.accruedEarnings ?? 0);
        if (Array.isArray(d.accounts) && d.accounts.length > 0) {
          accountsList = d.accounts;
        }
      }

      // 3. Compute credit
      const newChecking = isSavings
        ? currentChecking
        : Number((currentChecking + fundingAmount).toFixed(2));
      const newSavings = isSavings
        ? Number((currentSavings + fundingAmount).toFixed(2))
        : currentSavings;
      const newTotal = Number((newChecking + newSavings + currentInvested + currentAccrued).toFixed(2));
      const newAvailable = newChecking;

      const updatedAccounts = accountsList.length > 0
        ? accountsList.map((a) => {
            if (a.type === targetType) {
              const b = isSavings ? newSavings : newChecking;
              return { ...a, balance: b, availableBalance: b };
            }
            return a;
          })
        : buildDefaultAccounts(targetUid, newChecking, newSavings, currentInvested, targetAcc);

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: newSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: 0,
        accounts: updatedAccounts,
      };

      const nowIso = new Date().toISOString();

      finalTx = {
        id: txId,
        referenceNumber: finalRef,
        paymentProviderRef: finalRef,
        type: 'ADMIN_DEVELOPMENT_FUNDING',
        amount: fundingAmount,
        currency: 'USD',
        status: 'COMPLETED',
        senderUserId: adminId || 'usr_admin',
        senderName: 'Monvera Developer Sandbox Pool',
        senderAccountNumber: 'MVB-DEV-POOL',
        recipientUserId: targetUid,
        recipientName: targetDisplayName,
        recipientAccountNumber: targetAcc,
        fee: 0.0,
        description: `Development Testing Capital: ${reason || 'Sandbox liquidity disbursement'}`,
        category: 'Deposits',
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          adminId,
          reason,
          referenceId: finalRef,
          targetAccountType: targetType,
        },
      };

      // Transaction read-phase: prepare MONEY_RECEIVED outbox record strictly BEFORE any writes
      const safeDevAccountMasked = formatSafeOutboxAccountLabel(
        targetAcc,
        isSavings ? 'Savings' : 'Checking'
      );
      const devAmtFormatted = fundingAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const devFundingOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: targetUid,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'MONEY_RECEIVED',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: 'Account Liquidity Credited — Monvera',
            body: `+$${devAmtFormatted} USD has been credited to ${safeDevAccountMasked}. Ref: ${finalTx.referenceNumber}.`,
            description: (reason
              ? `Treasury liquidity credit: ${String(reason).replace(/\b\d{8,}\b/g, '••••').trim()}`
              : `Treasury liquidity credit to ${targetType}`
            ).slice(0, 140),
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=transactions',
            amount: fundingAmount,
            currency: 'USD',
            senderName: 'Monvera Developer Sandbox Pool',
            recipientName: targetDisplayName,
            accountMasked: safeDevAccountMasked,
          },
        },
      ]);

      // Atomic commit: update authoritative target account & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: targetUid,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // Atomic commit: create transaction ledger document & durable notification outbox record
      transaction.set(txRef, finalTx, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(
        transaction,
        devFundingOutboxBatch
      );
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }

    if (finalTx) {
      if (!isDuplicate) {
        reportOutboxPreparationIssues('executeServerAdminDevFunding', finalTx.id, outboxWriteResult);
        const cleanKey = (finalTx.referenceNumber || finalTx.id).replace(/[^a-zA-Z0-9_-]/g, '');
        persistCustomerNotification({
          id: `notif_dev_fund_${cleanKey}_${targetUid}`,
          userId: targetUid,
          title: 'Account Liquidity Credited',
          message: `+$${fundingAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} has been credited to your ${targetType} account. Reference: ${finalTx.referenceNumber}.`,
          type: 'TRANSACTION',
          severity: 'success',
          createdAt: finalTx.createdAt,
          referenceId: finalTx.referenceNumber,
          actionView: 'transactions',
          actionRecordId: finalTx.id,
          metadata: {
            category: 'TRANSACTION',
            eventType: 'ADMIN_DEVELOPMENT_FUNDING',
            customerName: targetDisplayName,
            senderName: 'Monvera Developer Sandbox Pool',
            recipientName: targetDisplayName,
            destinationLabel: `${targetType} Account`,
            accountNumberMasked: maskAccountNumber(targetAcc),
            transactionType: 'ADMIN_DEVELOPMENT_FUNDING',
            direction: 'CREDIT',
            amount: fundingAmount,
            currency: finalTx.currency || 'USD',
            status: finalTx.status,
            referenceNumber: finalTx.referenceNumber,
            ...(typeof reason === 'string' && reason.trim()
              ? { description: reason.trim(), descriptionProvided: true }
              : { descriptionProvided: false }),
            date: finalTx.createdAt,
          },
        }).catch((e) => console.warn('[executeServerAdminDevFunding] Notification write note:', e?.message || e));
      }

      return {
        success: true,
        transaction: finalTx,
        targetBalanceMetrics: finalMetrics || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Admin dev funding completed without returning transaction record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    console.error('[executeServerAdminDevFunding] Transaction failed:', err);
    if (errMsg.includes('LEGACY_OWNERSHIP_VERIFICATION_FAILED:')) {
      return {
        success: false,
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
        error: errMsg.replace('LEGACY_OWNERSHIP_VERIFICATION_FAILED:', '').trim(),
      };
    }
    return {
      success: false,
      error: errMsg || 'Server admin dev funding failed.',
    };
  }
}

/**
 * Server-authoritative check to verify whether a user already has an outstanding loan in Firestore.
 * 
 * Outstanding statuses:
 * - PENDING
 * - APPROVED
 * - ACTIVE when remainingBalance > 0
 * 
 * Closed statuses:
 * - PAID
 * - REJECTED
 * - CANCELLED
 * (Also loans with remainingBalance <= 0 are treated as no longer outstanding)
 */
export async function checkUserHasOutstandingLoan(params: {
  userId: string;
  authUid?: string;
  permanentAccountNumber?: string;
  email?: string;
}): Promise<{ hasOutstanding: boolean; loan?: LoanApplication; canonicalUid: string }> {
  const { userId, authUid, permanentAccountNumber, email } = params;

  // 1. Resolve canonical user record
  const userRecord = await resolveRecipientUser(authUid || userId || permanentAccountNumber || email || '');
  const canonicalUid = userRecord?.uid || authUid || userId;
  const userAcc = (userRecord?.data?.permanentAccountNumber || permanentAccountNumber || '').replace(/[-\s]/g, '');

  const idCandidates = new Set<string>();
  if (canonicalUid) idCandidates.add(canonicalUid);
  if (authUid) idCandidates.add(authUid);
  if (userId) idCandidates.add(userId);

  const matchedLoansMap = new Map<string, LoanApplication>();

  // 2. Query Firestore loans collection by userId candidates (targeted queries, zero full collection scan)
  for (const id of idCandidates) {
    try {
      const snap = await adminFirestore.collection('loans').where('userId', '==', id).get();
      snap.forEach((doc) => {
        const data = doc.data() as LoanApplication;
        if (data && doc.id) matchedLoansMap.set(doc.id, data);
      });
    } catch (err) {
      console.warn('[checkUserHasOutstandingLoan] Query by userId error:', err);
    }
  }

  // Query by permanentAccountNumber if available
  if (userAcc && userAcc.length >= 6) {
    try {
      const snapAcc = await adminFirestore.collection('loans').where('permanentAccountNumber', '==', userAcc).get();
      snapAcc.forEach((doc) => {
        const data = doc.data() as LoanApplication;
        if (data && doc.id) matchedLoansMap.set(doc.id, data);
      });
    } catch {}
  }

  // Query by applicantEmail if available
  const userEmail = (userRecord?.data?.email || email || '').toLowerCase().trim();
  if (userEmail && userEmail.includes('@')) {
    try {
      const snapEmail = await adminFirestore.collection('loans').where('applicantEmail', '==', userEmail).get();
      snapEmail.forEach((doc) => {
        const data = doc.data() as LoanApplication;
        if (data && doc.id) matchedLoansMap.set(doc.id, data);
      });
    } catch {}
  }

  // 3. Inspect matched loans to determine if any is outstanding
  for (const loan of matchedLoansMap.values()) {
    const status = (loan.status || '').toUpperCase();
    const totalRepay = loan.totalRepaymentAmount !== undefined
      ? Number(loan.totalRepaymentAmount)
      : Number((Number(loan.amount || 0) * 1.20).toFixed(2));
    const remaining = loan.remainingBalance !== undefined
      ? Number(loan.remainingBalance)
      : (status === 'PAID' ? 0 : totalRepay);

    // Closed: PAID, REJECTED, CANCELLED, or remainingBalance <= 0
    if (status === 'PAID' || status === 'REJECTED' || status === 'CANCELLED' || remaining <= 0) {
      continue;
    }

    // Outstanding: PENDING, APPROVED, or ACTIVE with remainingBalance > 0
    if (status === 'PENDING' || status === 'APPROVED' || (status === 'ACTIVE' && remaining > 0)) {
      return { hasOutstanding: true, loan, canonicalUid };
    }
  }

  return { hasOutstanding: false, canonicalUid };
}

export interface LoanDisbursementParams {
  loanId: string;
  adminId?: string;
  fallbackLoan?: any;
  fallbackUser?: any;
}

export interface LoanDisbursementResult {
  success: boolean;
  loan?: LoanApplication;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  notification?: NotificationItem;
  isDuplicate?: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Server-authoritative loan disbursement inside a single atomic Firestore transaction.
 */
export async function executeServerLoanDisbursement(
  params: LoanDisbursementParams,
  deps?: ServerTransactionDeps
): Promise<LoanDisbursementResult> {
  const { loanId, adminId = 'usr_admin', fallbackLoan, fallbackUser } = params;
  if (!loanId) {
    return { success: false, error: 'Loan ID is required for disbursement.' };
  }

  const fs = deps?.firestore || adminFirestore;
  const loanRef = fs.collection('loans').doc(loanId);
  const now = new Date().toISOString();

  let finalLoan: LoanApplication | null = null;
  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let finalNotif: NotificationItem | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalLoan = null;
      finalTx = null;
      finalMetrics = null;
      finalNotif = null;
      outboxWriteResult = null;
      abortedConflict = null;

      // 1. Reads
      const loanSnap = await transaction.get(loanRef);
      let loanData: LoanApplication;

      if (loanSnap.exists) {
        loanData = loanSnap.data() as LoanApplication;
      } else if (fallbackLoan) {
        loanData = {
          ...fallbackLoan,
          id: loanId,
          userId: fallbackLoan.userId || fallbackUser?.id,
          applicantName:
            fallbackLoan.applicantName ||
            (fallbackUser ? `${fallbackUser.firstName || ''} ${fallbackUser.lastName || ''}`.trim() : 'Valued Client'),
          applicantEmail: fallbackLoan.applicantEmail || fallbackUser?.email || '',
          applicantPhone: fallbackLoan.applicantPhone || fallbackUser?.phone || '',
          permanentAccountNumber:
            fallbackLoan.permanentAccountNumber || fallbackUser?.permanentAccountNumber || '1000000000',
          amount: Number(fallbackLoan.amount),
          termMonths: Number(fallbackLoan.termMonths) || 12,
          status: 'PENDING',
          createdAt: fallbackLoan.createdAt || now,
        };
      } else if (db.loans.has(loanId)) {
        loanData = { ...db.loans.get(loanId)! };
      } else {
        throw new Error('LOAN_NOT_FOUND: Loan record not found.');
      }

      const targetUserId = loanData.userId;
      if (!targetUserId) {
        throw new Error('INVALID_LOAN: Loan record has no associated target userId.');
      }

      const accRef = fs.collection('accounts').doc(targetUserId);
      const accSnap = await transaction.get(accRef);

      // Check deterministic idempotency reference:
      // If loan is already ACTIVE or APPROVED or already disbursed:
      const deterministicRef = `MVB-LN-${loanId}`;
      const isAlreadyActiveOrApproved = loanData.status === 'ACTIVE' || loanData.status === 'APPROVED';
      const isAlreadyCredited =
        accSnap.exists && Array.isArray(accSnap.data()?.creditedLoans) && accSnap.data()?.creditedLoans.includes(loanId);

      if (isAlreadyActiveOrApproved || isAlreadyCredited) {
        isDuplicate = true;
        finalLoan = loanData;
        if (accSnap.exists) {
          const ad = accSnap.data()!;
          finalMetrics = {
            checkingBalance: Number(ad.checkingBalance ?? 0),
            savingsBalance: Number(ad.savingsBalance ?? 0),
            investedBalance: Number(ad.investedBalance ?? 0),
            accruedEarnings: Number(ad.accruedEarnings ?? 0),
            totalBalance: Number(ad.totalBalance ?? 0),
            availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
            pendingBalance: Number(ad.pendingBalance ?? 0),
            loanBalance: Number(ad.loanBalance ?? 0),
            accounts: ad.accounts || [],
          };
        }
        return; // Idempotent: do not credit money again!
      }

      // Validate loan eligibility for approval
      if (loanData.status === 'REJECTED' || loanData.status === 'CANCELLED' || loanData.status === 'PAID') {
        throw new Error(`INVALID_STATUS: Loan application is currently ${loanData.status.toLowerCase()} and cannot be approved.`);
      }

      if (loanData.status !== 'PENDING') {
        throw new Error(`INVALID_STATUS: Only pending loan applications can be approved (current status: ${loanData.status}).`);
      }

      // 2. Validate loan amount
      const loanAmount = Number(loanData.amount);
      if (isNaN(loanAmount) || loanAmount <= 0) {
        throw new Error('INVALID_AMOUNT: Loan amount must be a positive number.');
      }

      const termMonths = loanData.termMonths || 12;
      const totalRepay = Number((loanAmount * 1.20).toFixed(2));
      const interestAmt = Number((loanAmount * 0.20).toFixed(2));
      const monthlyPayment = Number((totalRepay / termMonths).toFixed(2));
      const maturityDate = new Date(Date.now() + termMonths * 30 * 24 * 60 * 60 * 1000).toISOString();

      // Resolve & atomically plan migration from verified legacy PAN doc -> authoritative accounts/{uid}
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: targetUserId,
        nowIso: now,
        prefetchedUidAccSnap: accSnap,
        fallbackAccountNumber: loanData.permanentAccountNumber || fallbackUser?.permanentAccountNumber,
        fallbackEmail: loanData.applicantEmail || fallbackUser?.email,
        operationContext: 'loan_disbursement',
        actorUid: adminId,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before loan disbursement.',
        };
        finalLoan = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      // Read current account balances
      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let currentLoanBal = 0;
      let accountsList: BankAccount[] = [];
      let creditedLoans: string[] = [];
      let userAcc = loanData.permanentAccountNumber || '1000000000';

      if (migrationRes.status !== 'MISSING' && migrationRes.authoritativeData) {
        const ad = migrationRes.authoritativeData;
        currentChecking = Number(ad.checkingBalance ?? ad.availableBalance ?? 0);
        currentSavings = Number(ad.savingsBalance ?? ad.savings ?? 0);
        currentInvested = Number(ad.investedBalance ?? ad.investmentBalance ?? 0);
        currentAccrued = Number(ad.accruedEarnings ?? 0);
        currentLoanBal = Number(ad.loanBalance ?? 0);
        userAcc = ad.permanentAccountNumber || ad.accountNumber || userAcc;
        if (Array.isArray(ad.accounts) && ad.accounts.length > 0) {
          accountsList = ad.accounts;
        }
        if (Array.isArray(ad.creditedLoans)) {
          creditedLoans = [...ad.creditedLoans];
        }
      }

      // Compute new balances
      const newChecking = Number((currentChecking + loanAmount).toFixed(2));
      const newAvailable = Number((currentChecking + loanAmount).toFixed(2));
      const newTotal = Number((newChecking + currentSavings + currentInvested + currentAccrued).toFixed(2));
      const newLoanBal = Number((currentLoanBal + totalRepay).toFixed(2));

      if (!creditedLoans.includes(loanId)) {
        creditedLoans.push(loanId);
      }

      // Update accounts list
      let foundChecking = false;
      const updatedAccountsList = accountsList.map((a) => {
        if (a.type === 'CHECKING') {
          foundChecking = true;
          return { ...a, balance: newChecking, availableBalance: newAvailable };
        }
        return a;
      });

      if (!foundChecking) {
        updatedAccountsList.unshift({
          id: `acc_chk_${targetUserId}`,
          userId: targetUserId,
          type: 'CHECKING',
          accountNumber: userAcc,
          routingNumber: '021000021',
          currency: 'USD',
          balance: newChecking,
          availableBalance: newAvailable,
          investedBalance: 0,
          pendingBalance: 0,
          interestRateAPY: 1.25,
          status: 'ACTIVE',
          nickname: 'Monvera Premier Checking',
        });
      }

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: currentSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: 0,
        loanBalance: newLoanBal,
        accounts: updatedAccountsList,
      };

      finalLoan = {
        ...loanData,
        status: 'ACTIVE',
        approvedAt: now,
        approvedBy: adminId,
        disbursedAt: now,
        disbursedAmount: loanAmount,
        interestAmount: interestAmt,
        totalRepaymentAmount: totalRepay,
        remainingBalance: totalRepay,
        totalRepaid: 0,
        monthlyPayment,
        maturityDate,
        updatedAt: now,
      };

      const txId = `tx_loan_disb_${loanId}`;
      const txRef = fs.collection('transactions').doc(txId);
      finalTx = {
        id: txId,
        userId: targetUserId,
        type: 'DEPOSIT',
        category: 'Deposits',
        amount: loanAmount,
        fee: 0,
        currency: 'USD',
        status: 'COMPLETED',
        description: `Approved Commercial Loan Disbursement ($${loanAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })}) - Ref: ${loanId}`,
        senderName: 'Monvera Credit & Lending Facility',
        senderAccountNumber: 'MVB-LN-001',
        recipientUserId: targetUserId,
        recipientName: loanData.applicantName || 'Valued Client',
        recipientAccountNumber: userAcc,
        referenceNumber: deterministicRef,
        createdAt: now,
        completedAt: now,
      };

      const notifId = `notif_loan_appr_${loanId}`;
      const notifRef = fs.collection('notifications').doc(notifId);
      finalNotif = {
        id: notifId,
        userId: targetUserId,
        title: '🎉 Loan Approved & Disbursed!',
        message: `Congratulations! Your loan application for $${loanAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} has been approved and credited directly to your Checking Account.`,
        type: 'TRANSACTION',
        severity: 'success',
        read: false,
        createdAt: now,
        referenceId: deterministicRef,
        actionView: 'loans',
        actionRecordId: loanId,
        metadata: {
          category: 'TRANSACTION',
          eventType: 'LOAN_DISBURSED',
          customerName: loanData.applicantName || 'Valued Client',
          senderName: 'Monvera Credit & Lending Facility',
          recipientName: loanData.applicantName || 'Valued Client',
          destinationLabel: 'Monvera Checking Account',
          accountNumberMasked: maskAccountNumber(userAcc),
          applicationType: 'Commercial Credit Facility',
          transactionType: 'LOAN_DISBURSEMENT',
          direction: 'CREDIT',
          amount: loanAmount,
          currency: 'USD',
          status: 'ACTIVE',
          referenceNumber: deterministicRef,
          loanId,
          ...(loanData.purpose
            ? { description: `Loan Purpose: ${loanData.purpose}`, descriptionProvided: true }
            : { descriptionProvided: false }),
          date: now,
        },
      };

      // Transaction read-phase: prepare MONEY_RECEIVED outbox record strictly BEFORE any writes
      const loanDisbOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: targetUserId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'MONEY_RECEIVED',
          category: 'TRANSACTION',
          nowIso: now,
          payload: {
            title: 'Money Received — Monvera',
            direction: 'CREDIT',
            description: (loanData.purpose
              ? `Loan Disbursement: ${String(loanData.purpose).replace(/\b\d{8,}\b/g, '••••').trim()}`
              : 'Approved Loan Disbursement'
            ).slice(0, 140),
            actionUrl: '/dashboard?view=loans',
            amount: loanAmount,
            currency: 'USD',
            senderName: 'Monvera Credit & Lending Facility',
            recipientName: loanData.applicantName || 'Valued Client',
            accountMasked: formatSafeOutboxAccountLabel(userAcc, 'Checking'),
          },
        },
      ]);

      // 3. Atomically write updated authoritative account balance & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: targetUserId,
          ...finalMetrics,
          creditedLoans,
          ...migrationRes.uidMigrationFields,
          updatedAt: now,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // 4. Atomically update loan record
      transaction.set(loanRef, finalLoan, { merge: true });

      // 5. Atomically create transaction ledger record
      transaction.set(txRef, finalTx, { merge: true });

      // 6. Atomically create notification record & durable notification outbox record
      transaction.set(notifRef, finalNotif, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, loanDisbOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalTx && !isDuplicate) {
      reportOutboxPreparationIssues('executeServerLoanDisbursement', finalTx.id, outboxWriteResult);
    }

    if (finalLoan) {
      return {
        success: true,
        loan: finalLoan,
        transaction: finalTx || undefined,
        balanceMetrics: finalMetrics || undefined,
        notification: finalNotif || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Disbursement completed without returning loan record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const codeMatch = errMsg.match(/^([A-Z_]+):\s*/);
    console.error('[executeServerLoanDisbursement] Error:', err);
    return {
      success: false,
      errorCode: codeMatch ? codeMatch[1] : undefined,
      error: errMsg.replace(/^[A-Z_]+:\s*/, '') || 'Server loan disbursement failed.',
    };
  }
}

export interface LoanRepaymentParams {
  loanId: string;
  userId: string;
  amount: number;
  sourceAccountId?: string;
  note?: string;
  referenceNumber?: string;
  fallbackLoan?: any;
  fallbackUser?: any;
}

export interface LoanRepaymentResult {
  success: boolean;
  loan?: LoanApplication;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  remainingBalance?: number;
  isDuplicate?: boolean;
  errorCode?: string;
  error?: string;
}

/**
 * Server-authoritative loan repayment inside a single atomic Firestore transaction.
 */
export async function executeServerLoanRepayment(
  params: LoanRepaymentParams,
  deps?: ServerTransactionDeps
): Promise<LoanRepaymentResult> {
  const { loanId, userId, amount, note, referenceNumber, fallbackLoan } = params;

  if (!loanId || !userId || isNaN(Number(amount)) || Number(amount) <= 0) {
    return { success: false, error: 'Loan ID, user ID, and a positive repayment amount are required.' };
  }

  const fs = deps?.firestore || adminFirestore;

  // Check account freeze status before any repayment debit
  const userDocSnap = await fs.collection('users').doc(userId).get();
  const userData = userDocSnap.exists ? userDocSnap.data()! : {};
  if (userData.status === 'frozen') {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. Loan repayments are disabled while the account is frozen. Please contact compliance support.',
    };
  }

  const repayAmount = Number(Number(amount).toFixed(2));
  const loanRef = fs.collection('loans').doc(loanId);
  const accRef = fs.collection('accounts').doc(userId);
  const now = new Date().toISOString();

  let finalLoan: LoanApplication | null = null;
  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let finalRemaining: number = 0;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  const finalRef = referenceNumber || `MVB-RP-${loanId}-${Math.round(repayAmount * 100)}-${Date.now()}`;
  const cleanRepKeyRaw = finalRef.replace(/[^a-zA-Z0-9_-]/g, '');
  const stableRepKey = cleanRepKeyRaw
    ? (cleanRepKeyRaw.length <= 80 ? cleanRepKeyRaw : crypto.createHash('sha256').update(finalRef).digest('hex').slice(0, 24))
    : crypto.createHash('sha256').update(finalRef).digest('hex').slice(0, 24);
  const txId = `tx_loan_repay_${stableRepKey}`;
  const notifId = `notif_loan_rep_${stableRepKey}_${userId}`;
  const repHistoryEntryId = `rep_${Date.now()}`;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalLoan = null;
      finalTx = null;
      finalMetrics = null;
      finalRemaining = 0;
      outboxWriteResult = null;
      abortedConflict = null;

      // Check idempotency if referenceNumber was passed
      if (referenceNumber) {
        const existingTxQuery = await transaction.get(
          fs.collection('transactions').where('referenceNumber', '==', referenceNumber).limit(1)
        );
        if (!existingTxQuery.empty) {
          const existingTx = existingTxQuery.docs[0].data() as Transaction;
          if (existingTx.status === 'COMPLETED') {
            isDuplicate = true;
            finalTx = existingTx;
            const lSnap = await transaction.get(loanRef);
            if (lSnap.exists) {
              finalLoan = lSnap.data() as LoanApplication;
              finalRemaining = finalLoan.remainingBalance || 0;
            }
            const aSnap = await transaction.get(accRef);
            if (aSnap.exists) {
              const ad = aSnap.data()!;
              finalMetrics = {
                checkingBalance: Number(ad.checkingBalance ?? 0),
                savingsBalance: Number(ad.savingsBalance ?? 0),
                investedBalance: Number(ad.investedBalance ?? 0),
                accruedEarnings: Number(ad.accruedEarnings ?? 0),
                totalBalance: Number(ad.totalBalance ?? 0),
                availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
                pendingBalance: Number(ad.pendingBalance ?? 0),
                loanBalance: Number(ad.loanBalance ?? 0),
                accounts: ad.accounts || [],
              };
            }
            return;
          }
        }
      }

      // 1. Read loan record
      const loanSnap = await transaction.get(loanRef);
      let loanData: LoanApplication;
      if (loanSnap.exists) {
        loanData = loanSnap.data() as LoanApplication;
      } else if (fallbackLoan) {
        loanData = fallbackLoan;
      } else {
        throw new Error('LOAN_NOT_FOUND: Loan record not found.');
      }

      let isAuthorizedOwner = loanData.userId === userId;
      if (!isAuthorizedOwner) {
        const callerRecord = await resolveRecipientUser(userId, deps);
        const callerUid = (callerRecord && callerRecord.success && callerRecord.uid) ? callerRecord.uid : userId;
        const loanUserRecord = await resolveRecipientUser(loanData.userId || loanData.permanentAccountNumber || loanData.applicantEmail, deps);
        const loanUid = (loanUserRecord && loanUserRecord.success && loanUserRecord.uid) ? loanUserRecord.uid : loanData.userId;
        if (callerUid === loanUid || loanData.userId === callerUid || userId === loanUid) {
          isAuthorizedOwner = true;
        }
      }

      if (!isAuthorizedOwner) {
        throw new Error('UNAUTHORIZED: You are not authorized to make repayments on this credit facility.');
      }

      if (loanData.status !== 'ACTIVE' && loanData.status !== 'APPROVED') {
        throw new Error(`INVALID_STATUS: Loan is currently ${loanData.status.toLowerCase()} and cannot accept repayments.`);
      }

      const totalRepayRequired = loanData.totalRepaymentAmount || Number((loanData.amount * 1.20).toFixed(2));
      const currentRemaining = loanData.remainingBalance !== undefined ? loanData.remainingBalance : totalRepayRequired;

      if (currentRemaining <= 0) {
        throw new Error('ALREADY_PAID: This loan is already fully settled and paid off.');
      }

      if (repayAmount > currentRemaining + 0.01) {
        throw new Error(
          `EXCEEDS_BALANCE: Repayment amount ($${repayAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}) exceeds the outstanding balance ($${currentRemaining.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}).`
        );
      }

      // 2. Resolve authoritative accounts/{userId} & optional legacy migration
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId,
        nowIso: now,
        prefetchedUserSnap: userDocSnap,
        fallbackAccountNumber: loanData.permanentAccountNumber,
        fallbackEmail: userData?.email,
        operationContext: 'loan_repayment',
        actorUid: userId,
        actorEmail: userData?.email,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before loan repayment.',
        };
        finalLoan = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      if (migrationRes.status === 'MISSING' || !migrationRes.authoritativeData) {
        throw new Error('ACCOUNT_NOT_FOUND: User account record not found in Firestore.');
      }

      const ad = migrationRes.authoritativeData;
      const currentChecking = Number(ad.checkingBalance ?? ad.availableBalance ?? 0);
      const currentSavings = Number(ad.savingsBalance ?? ad.savings ?? 0);
      const currentInvested = Number(ad.investedBalance ?? ad.investmentBalance ?? 0);
      const currentAccrued = Number(ad.accruedEarnings ?? 0);
      const currentLoanBal = Number(ad.loanBalance ?? 0);
      const userAcc = ad.permanentAccountNumber || ad.accountNumber || loanData.permanentAccountNumber || '1000000000';

      // CRITICAL CHECK: Insufficient funds check on real Firestore balance!
      // NEVER manufacture money! NEVER do Math.max(... + 10000)!
      if (currentChecking < repayAmount) {
        throw new Error(
          `INSUFFICIENT_FUNDS: Available checking balance ($${currentChecking.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}) is insufficient for repayment of $${repayAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}.`
        );
      }

      // 3. Atomically compute debit & loan updates
      const actualRepay = Math.min(repayAmount, currentRemaining);
      const newChecking = Number((currentChecking - actualRepay).toFixed(2));
      const newAvailable = Number((currentChecking - actualRepay).toFixed(2));
      const newTotal = Number((newChecking + currentSavings + currentInvested + currentAccrued).toFixed(2));
      const newRemaining = Math.max(0, Number((currentRemaining - actualRepay).toFixed(2)));
      const newTotalRepaid = Number(((loanData.totalRepaid || 0) + actualRepay).toFixed(2));
      const isFullyPaid = newRemaining <= 0;
      const newLoanBal = Math.max(0, Number((currentLoanBal - actualRepay).toFixed(2)));

      finalRemaining = newRemaining;

      // Update BankAccounts array
      let accountsList: BankAccount[] =
        Array.isArray(ad.accounts) && ad.accounts.length > 0
          ? ad.accounts.map((a: BankAccount) => {
              if (a.type === 'CHECKING') {
                return { ...a, balance: newChecking, availableBalance: newAvailable };
              }
              return a;
            })
          : buildDefaultAccounts(userId, newChecking, currentSavings, currentInvested, userAcc);

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: currentSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: Number(ad.pendingBalance ?? 0),
        loanBalance: newLoanBal,
        accounts: accountsList,
      };

      const updatedRepaymentHistory = Array.isArray(loanData.repaymentHistory) ? [...loanData.repaymentHistory] : [];
      updatedRepaymentHistory.unshift({
        id: repHistoryEntryId,
        amount: actualRepay,
        date: now,
        paymentMethod: 'CHECKING_ACCOUNT',
        note: note || (isFullyPaid ? 'Full Loan Payoff Settlement' : `Partial Installment Repayment ($${actualRepay})`),
        remainingAfter: newRemaining,
      });

      finalLoan = {
        ...loanData,
        totalRepaid: newTotalRepaid,
        remainingBalance: newRemaining,
        totalRepaymentAmount: totalRepayRequired,
        status: isFullyPaid ? 'PAID' : 'ACTIVE',
        paidAt: isFullyPaid ? now : loanData.paidAt,
        repaymentHistory: updatedRepaymentHistory,
        updatedAt: now,
      };

      const txRef = fs.collection('transactions').doc(txId);
      finalTx = {
        id: txId,
        userId,
        type: 'TRANSFER',
        category: 'Transfers',
        amount: actualRepay,
        fee: 0,
        currency: 'USD',
        status: 'COMPLETED',
        description: `Loan Repayment - Credit Facility #${loanData.id.slice(-6).toUpperCase()} (${loanData.purpose || 'Monvera Facility'})`,
        senderName: loanData.applicantName || 'Account Holder',
        senderAccountNumber: userAcc,
        recipientName: 'Monvera Credit & Lending Facility',
        recipientAccountNumber: 'MVB-LN-001',
        referenceNumber: finalRef,
        createdAt: now,
        completedAt: now,
      };

      const notifRef = fs.collection('notifications').doc(notifId);
      const notifItem: NotificationItem = {
        id: notifId,
        userId,
        title: isFullyPaid ? '🎉 Loan Settled in Full!' : 'Loan Repayment Applied',
        message: isFullyPaid
          ? `Your loan facility (${loanData.id}) has been paid off completely! Reference: ${finalRef}.`
          : `-$${actualRepay.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} loan repayment applied. Remaining balance: $${newRemaining.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })}. Reference: ${finalRef}.`,
        type: 'TRANSACTION',
        severity: 'success',
        read: false,
        createdAt: now,
        referenceId: finalRef,
        actionView: 'loans',
        actionRecordId: loanData.id,
        metadata: {
          category: 'TRANSACTION',
          eventType: 'LOAN_REPAYMENT',
          customerName: loanData.applicantName || 'Account Holder',
          senderName: loanData.applicantName || 'Account Holder',
          recipientName: 'Monvera Credit & Lending Facility',
          destinationLabel: `Loan Facility #${loanData.id.slice(-6).toUpperCase()}`,
          accountNumberMasked: maskAccountNumber(userAcc),
          applicationType: 'Loan Repayment',
          transactionType: 'LOAN_REPAYMENT',
          direction: 'DEBIT',
          amount: actualRepay,
          currency: 'USD',
          status: isFullyPaid ? 'PAID' : 'ACTIVE',
          referenceNumber: finalRef,
          loanId: loanData.id,
          ...(typeof note === 'string' && note.trim()
            ? { description: note.trim(), descriptionProvided: true }
            : { descriptionProvided: false }),
          date: now,
        },
      };

      // Transaction read-phase: prepare TRANSACTION outbox record strictly BEFORE any writes
      const repayAmtFormatted = actualRepay.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const remainingFormatted = newRemaining.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const safeRepayAccountMasked = formatSafeOutboxAccountLabel(userAcc, 'Checking');

      const loanRepayOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'TRANSACTION',
          category: 'TRANSACTION',
          nowIso: now,
          payload: {
            title: isFullyPaid ? 'Loan Settled in Full — Monvera' : 'Loan Repayment Applied — Monvera',
            body: isFullyPaid
              ? `Your loan repayment of $${repayAmtFormatted} from ${safeRepayAccountMasked} settled your loan in full.`
              : `Your partial loan repayment of $${repayAmtFormatted} from ${safeRepayAccountMasked} was applied. Remaining balance: $${remainingFormatted}.`,
            description: (isFullyPaid ? 'Loan settled in full' : 'Partial loan repayment').slice(0, 140),
            direction: 'DEBIT',
            actionUrl: '/dashboard?view=loans',
            amount: actualRepay,
            currency: 'USD',
            recipientName: 'Monvera Credit & Lending Facility',
            accountMasked: safeRepayAccountMasked,
          },
        },
      ]);

      // 4. Atomically commit authoritative account debit & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: now,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // 5. Atomically commit loan update
      transaction.set(loanRef, finalLoan, { merge: true });

      // 6. Atomically commit ledger transaction
      transaction.set(txRef, finalTx, { merge: true });

      // 7. Atomically commit notification & durable notification outbox record
      transaction.set(notifRef, notifItem, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, loanRepayOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalLoan && !isDuplicate && finalTx) {
      reportOutboxPreparationIssues('executeServerLoanRepayment', finalTx.id, outboxWriteResult);
    }

    if (finalLoan) {
      return {
        success: true,
        loan: finalLoan,
        transaction: finalTx || undefined,
        balanceMetrics: finalMetrics || undefined,
        remainingBalance: finalRemaining,
        isDuplicate,
      };
    }

    return { success: false, error: 'Loan repayment completed without returning record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const codeMatch = errMsg.match(/^([A-Z_]+):\s*/);
    console.error('[executeServerLoanRepayment] Error:', errMsg);
    return {
      success: false,
      errorCode: codeMatch ? codeMatch[1] : undefined,
      error: errMsg.replace(/^[A-Z_]+:\s*/, ''),
    };
  }
}

export interface InvestmentCreationParams {
  userId: string;
  authenticatedUid?: string;
  isAuthorizedAdmin?: boolean;
  termDays: InvestmentTermDays;
  amount: number;
  clientRequestId?: string;
  userAccountNumber?: string;
  fallbackUser?: any;
}

export interface InvestmentCreationResult {
  success: boolean;
  investment?: InvestmentPlan;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  notification?: NotificationItem;
  isDuplicate?: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Server-authoritative Term Investment Creation inside a single atomic Firestore transaction.
 */
export async function executeServerInvestmentCreation(
  params: InvestmentCreationParams,
  deps?: ServerTransactionDeps
): Promise<InvestmentCreationResult> {
  const {
    userId,
    authenticatedUid,
    isAuthorizedAdmin = false,
    termDays,
    amount,
    clientRequestId,
    userAccountNumber,
    fallbackUser,
  } = params;

  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!cleanUserId) {
    return { success: false, errorCode: 'UNAUTHORIZED', error: 'UNAUTHORIZED: Customer user ID is required.' };
  }
  if (authenticatedUid !== undefined) {
    const cleanAuthUid = String(authenticatedUid || '').trim();
    if (!cleanAuthUid) {
      return { success: false, errorCode: 'UNAUTHORIZED', error: 'UNAUTHORIZED: Valid authenticated customer UID is required.' };
    }
    if (!isAuthorizedAdmin && cleanUserId !== cleanAuthUid) {
      return {
        success: false,
        errorCode: 'FORBIDDEN',
        error: 'FORBIDDEN: You are not authorized to create term investments for another customer.',
      };
    }
  }

  const fs = deps?.firestore || adminFirestore;

  // Check account freeze status before creating investment
  const userDocSnap = await fs.collection('users').doc(cleanUserId).get();
  const userData = userDocSnap.exists ? userDocSnap.data()! : {};
  if (userData.status === 'frozen') {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. New term investments are disabled while the account is frozen. Please contact compliance support.',
    };
  }

  const validTerms: InvestmentTermDays[] = [60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360];
  const numDays = Number(termDays) as InvestmentTermDays;
  if (!validTerms.includes(numDays)) {
    return {
      success: false,
      error: `Invalid investment term duration. Supported terms are 60 to 360 days (${validTerms.join(', ')} days).`,
    };
  }

  const principal = Number(amount);
  if (!Number.isFinite(principal) || principal < 100) {
    return { success: false, error: 'Minimum term investment amount is $100.00.' };
  }

  const nowIso = new Date().toISOString();
  const fixedDailyRate = 4.5; // 4.50% daily interest
  const expectedYield = Number((principal * (fixedDailyRate / 100) * numDays).toFixed(2));
  const expectedMaturityValue = Number((principal + expectedYield).toFixed(2));
  const maturityIso = new Date(Date.now() + numDays * 24 * 60 * 60 * 1000).toISOString();

  const cleanClientReqId = typeof clientRequestId === 'string' ? clientRequestId.trim() : '';
  const refKey = cleanClientReqId || `MV-INV-${cleanUserId}-${numDays}-${Math.round(principal * 100)}-${Date.now()}`;
  const scopedIdempHash = cleanClientReqId
    ? crypto.createHash('sha256').update(`${cleanUserId}\0${cleanClientReqId}`).digest('hex')
    : '';
  const stableInvSuffix = scopedIdempHash
    ? scopedIdempHash.slice(0, 20)
    : `${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
  const invId = `inv_${stableInvSuffix}`;
  const txId = `tx_inv_${stableInvSuffix}`;
  const cleanInvKey = scopedIdempHash
    ? scopedIdempHash.slice(0, 24)
    : crypto.createHash('sha256').update(refKey).digest('hex').slice(0, 24);
  const notifId = `notif_inv_${cleanInvKey}_${cleanUserId}`;
  const accRef = fs.collection('accounts').doc(cleanUserId);
  const idempRef = scopedIdempHash ? fs.collection('investment_idempotency').doc(scopedIdempHash) : null;

  let finalInvestment: InvestmentPlan | null = null;
  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let finalNotif: NotificationItem | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalInvestment = null;
      finalTx = null;
      finalMetrics = null;
      finalNotif = null;
      outboxWriteResult = null;
      abortedConflict = null;

      // 1. User-scoped idempotency check (prevents global collisions across different customers)
      if (idempRef && cleanClientReqId) {
        const idempSnap = await transaction.get(idempRef);
        if (idempSnap.exists) {
          const idempData = idempSnap.data()!;
          if (idempData.userId === cleanUserId) {
            isDuplicate = true;
            const existingInvRef = fs.collection('investments').doc(String(idempData.investmentId || invId));
            const existingTxRef = fs.collection('transactions').doc(String(idempData.transactionId || txId));
            const [existingInvSnap, existingTxSnap, accSnap] = await Promise.all([
              transaction.get(existingInvRef),
              transaction.get(existingTxRef),
              transaction.get(accRef),
            ]);
            if (existingInvSnap.exists) finalInvestment = existingInvSnap.data() as InvestmentPlan;
            if (existingTxSnap.exists) finalTx = existingTxSnap.data() as Transaction;
            if (accSnap.exists) {
              const ad = accSnap.data()!;
              finalMetrics = {
                checkingBalance: Number(ad.checkingBalance ?? 0),
                savingsBalance: Number(ad.savingsBalance ?? 0),
                investedBalance: Number(ad.investedBalance ?? 0),
                accruedEarnings: Number(ad.accruedEarnings ?? 0),
                totalBalance: Number(ad.totalBalance ?? 0),
                availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
                pendingBalance: Number(ad.pendingBalance ?? 0),
                loanBalance: Number(ad.loanBalance ?? 0),
                accounts: ad.accounts || [],
              };
            }
            return;
          }
        }

        const existingTxQuery = await transaction.get(
          fs
            .collection('transactions')
            .where('userId', '==', cleanUserId)
            .where('referenceNumber', '==', cleanClientReqId)
            .limit(1)
        );
        if (!existingTxQuery.empty) {
          const existingTx = existingTxQuery.docs[0].data() as Transaction;
          if (existingTx.status === 'COMPLETED' && existingTx.userId === cleanUserId) {
            isDuplicate = true;
            finalTx = existingTx;
            const existingInvId = existingTx.metadata?.investmentId;
            if (existingInvId) {
              const invSnap = await transaction.get(fs.collection('investments').doc(existingInvId));
              if (invSnap.exists && (invSnap.data() as InvestmentPlan).userId === cleanUserId) {
                finalInvestment = invSnap.data() as InvestmentPlan;
              }
            }
            const accSnap = await transaction.get(accRef);
            if (accSnap.exists) {
              const ad = accSnap.data()!;
              finalMetrics = {
                checkingBalance: Number(ad.checkingBalance ?? 0),
                savingsBalance: Number(ad.savingsBalance ?? 0),
                investedBalance: Number(ad.investedBalance ?? 0),
                accruedEarnings: Number(ad.accruedEarnings ?? 0),
                totalBalance: Number(ad.totalBalance ?? 0),
                availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
                pendingBalance: Number(ad.pendingBalance ?? 0),
                loanBalance: Number(ad.loanBalance ?? 0),
                accounts: ad.accounts || [],
              };
            }
            return; // Idempotent: do not debit funds again!
          }
        }
      }

      // 2. Resolve authoritative accounts/{userId} & verify account/legacy ownership inside transaction
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: cleanUserId,
        nowIso,
        prefetchedUserSnap: userDocSnap,
        fallbackAccountNumber: userAccountNumber,
        fallbackEmail: userData?.email || fallbackUser?.email,
        operationContext: 'investment_creation',
        actorUid: cleanUserId,
        actorEmail: userData?.email,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before creating a term investment.',
        };
        finalInvestment = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      if (migrationRes.status === 'MISSING' || !migrationRes.authoritativeData) {
        throw new Error('ACCOUNT_NOT_FOUND: User account record not found in Firestore.');
      }

      const ad = migrationRes.authoritativeData;
      if (ad.userId && ad.userId !== cleanUserId) {
        throw new Error('FORBIDDEN: Account ownership verification failed.');
      }
      if (authenticatedUid !== undefined && !isAuthorizedAdmin && cleanUserId !== String(authenticatedUid).trim()) {
        throw new Error('FORBIDDEN: Customer authentication ownership mismatch.');
      }
      const currentChecking = Number(ad.checkingBalance ?? ad.availableBalance ?? 0);
      const currentSavings = Number(ad.savingsBalance ?? ad.savings ?? 0);
      const currentInvested = Number(ad.investedBalance ?? ad.investmentBalance ?? 0);
      const currentAccrued = Number(ad.accruedEarnings ?? 0);
      const currentLoanBal = Number(ad.loanBalance ?? 0);
      const userAcc = ad.permanentAccountNumber || ad.accountNumber || userAccountNumber || '1000000000';

      // 3. Strict insufficient funds check on real Firestore checking balance
      if (currentChecking < principal) {
        throw new Error(
          `INSUFFICIENT_FUNDS: Available checking balance ($${currentChecking.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}) is insufficient for term investment of $${principal.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })}.`
        );
      }

      // 4. Atomically compute updated balances & authoritative investment/transaction/notification objects
      const newChecking = Number((currentChecking - principal).toFixed(2));
      const newAvailable = newChecking;
      const newInvested = Number((currentInvested + principal).toFixed(2));
      const newTotal = Number((newChecking + currentSavings + newInvested + currentAccrued).toFixed(2));

      let accountsList: BankAccount[] = [];
      if (Array.isArray(ad.accounts) && ad.accounts.length > 0) {
        let foundChecking = false;
        let foundInvested = false;
        accountsList = ad.accounts.map((a: BankAccount) => {
          if (a.type === 'CHECKING') {
            foundChecking = true;
            return { ...a, balance: newChecking, availableBalance: newAvailable };
          }
          if (a.type === 'INVESTMENT') {
            foundInvested = true;
            return { ...a, balance: newInvested, investedBalance: newInvested };
          }
          return a;
        });

        if (!foundInvested) {
          accountsList.push({
            id: `acc_inv_${userId}`,
            userId,
            type: 'INVESTMENT',
            accountNumber: `${userAcc.slice(0, 7)}882`,
            routingNumber: '021000021',
            currency: 'USD',
            balance: newInvested,
            availableBalance: 0,
            investedBalance: newInvested,
            pendingBalance: 0,
            interestRateAPY: 8.4,
            status: 'ACTIVE',
            nickname: 'Monvera Capital Portfolio',
          });
        }
      } else {
        accountsList = buildDefaultAccounts(userId, newChecking, currentSavings, newInvested, userAcc);
      }

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: currentSavings,
        investedBalance: newInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: Number(ad.pendingBalance ?? 0),
        loanBalance: currentLoanBal,
        accounts: accountsList,
      };

      const invRef = fs.collection('investments').doc(invId);
      finalInvestment = {
        id: invId,
        userId,
        planName: `Monvera ${numDays}-Day Term Investment`,
        termDays: numDays,
        amount: principal,
        apy: 4.5,
        dailyRate: fixedDailyRate,
        expectedYield,
        expectedMaturityValue,
        totalAccruedEarnings: 0,
        startDate: nowIso,
        maturityDate: maturityIso,
        status: 'ACTIVE',
        createdAt: nowIso,
      };

      const txRef = fs.collection('transactions').doc(txId);
      finalTx = {
        id: txId,
        userId,
        type: 'INVESTMENT',
        category: 'Investments',
        amount: principal,
        fee: 0,
        currency: 'USD',
        status: 'COMPLETED',
        description: `Funded ${numDays}-Day Term Investment (4.50% interest / 24h)`,
        senderName: fallbackUser
          ? `${fallbackUser.firstName || ''} ${fallbackUser.lastName || ''}`.trim() || 'Account Holder'
          : 'Account Holder',
        senderAccountNumber: userAcc,
        recipientName: 'Monvera Term Investment Portfolio',
        recipientAccountNumber: 'MVB-INV-001',
        referenceNumber: refKey,
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          investmentId: invId,
          termDays: numDays,
          dailyRate: fixedDailyRate,
          expectedYield,
          expectedMaturityValue,
        },
      };

      const notifRef = fs.collection('notifications').doc(notifId);
      finalNotif = {
        id: notifId,
        userId,
        title: 'Term Investment Activated',
        message: `Your $${principal.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} ${numDays}-Day term investment is now active and earning 4.50% interest every 24 hours.`,
        type: 'INVESTMENT',
        severity: 'success',
        read: false,
        createdAt: nowIso,
        referenceId: refKey,
        actionView: 'investments',
        actionRecordId: invId,
        metadata: {
          category: 'INVESTMENT',
          eventType: 'INVESTMENT_CREATED',
          customerName: finalTx.senderName || 'Account Holder',
          senderName: finalTx.senderName || 'Account Holder',
          recipientName: 'Monvera Term Investment Portfolio',
          destinationLabel: finalInvestment.planName,
          accountNumberMasked: maskAccountNumber(userAcc),
          transactionType: 'INVESTMENT',
          direction: 'DEBIT',
          amount: principal,
          currency: 'USD',
          status: 'ACTIVE',
          referenceNumber: refKey,
          description: `${numDays}-Day Term Investment (${fixedDailyRate.toFixed(2)}% daily interest)`,
          descriptionProvided: true,
          date: nowIso,
        },
      };

      // Transaction read-phase: prepare INVESTMENT outbox record strictly BEFORE any writes
      const invPrincipalFormatted = principal.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const safeInvAccountMasked = formatSafeOutboxAccountLabel(userAcc, 'Checking');

      const invCreateOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'INVESTMENT',
          category: 'INVESTMENT',
          nowIso,
          payload: {
            title: 'Term Investment Activated — Monvera',
            body: `Your ${numDays}-day term investment of $${invPrincipalFormatted} from ${safeInvAccountMasked} has been activated.`,
            description: `${numDays}-Day Term Investment activated`.slice(0, 140),
            direction: 'DEBIT',
            actionUrl: '/dashboard?view=investments',
            amount: principal,
            currency: 'USD',
            accountMasked: safeInvAccountMasked,
          },
        },
      ]);

      // 5. Atomically commit authoritative account debit & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: cleanUserId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // 6. Atomically create investment document
      transaction.set(invRef, finalInvestment, { merge: true });

      // 7. Atomically commit ledger transaction & user-scoped idempotency record
      transaction.set(txRef, finalTx, { merge: true });
      if (idempRef) {
        transaction.set(idempRef, {
          userId: cleanUserId,
          clientRequestId: cleanClientReqId,
          investmentId: invId,
          transactionId: txId,
          amount: principal,
          termDays: numDays,
          createdAt: nowIso,
        });
      }

      // 8. Atomically commit deterministic notification & durable notification outbox record
      transaction.set(notifRef, finalNotif, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, invCreateOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalInvestment && !isDuplicate && finalTx) {
      reportOutboxPreparationIssues('executeServerInvestmentCreation', finalTx.id, outboxWriteResult);
    }

    if (finalInvestment) {
      return {
        success: true,
        investment: finalInvestment,
        transaction: finalTx || undefined,
        balanceMetrics: finalMetrics || undefined,
        notification: finalNotif || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Term investment creation completed without returning plan.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const codeMatch = errMsg.match(/^([A-Z_]+):\s*/);
    console.error('[executeServerInvestmentCreation] Error:', errMsg);
    return {
      success: false,
      errorCode: codeMatch ? codeMatch[1] : undefined,
      error: errMsg.replace(/^[A-Z_]+:\s*/, ''),
    };
  }
}

export interface InvestmentMaturityParams {
  investmentId: string;
  userId: string;
  authenticatedUid?: string;
  isAuthorizedAdmin?: boolean;
}

export interface InvestmentMaturityResult {
  success: boolean;
  investment?: InvestmentPlan;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  payoutAmount?: number;
  isDuplicate?: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Server-authoritative Term Investment Maturity Settlement inside a single atomic Firestore transaction.
 */
export async function executeServerInvestmentMaturity(
  params: InvestmentMaturityParams,
  deps?: ServerTransactionDeps
): Promise<InvestmentMaturityResult> {
  const { investmentId, userId, authenticatedUid, isAuthorizedAdmin = false } = params;
  const cleanInvestmentId = typeof investmentId === 'string' ? investmentId.trim() : '';
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';

  if (!cleanInvestmentId || (!isAuthorizedAdmin && !cleanUserId)) {
    return { success: false, error: 'Investment ID and User ID are required.' };
  }

  if (authenticatedUid !== undefined) {
    const cleanAuthUid = String(authenticatedUid || '').trim();
    if (!cleanAuthUid) {
      return { success: false, errorCode: 'UNAUTHORIZED', error: 'UNAUTHORIZED: Valid authenticated customer UID is required.' };
    }
    if (!isAuthorizedAdmin && cleanUserId !== cleanAuthUid) {
      return {
        success: false,
        errorCode: 'FORBIDDEN',
        error: 'FORBIDDEN: You are not authorized to settle another customer\'s investment.',
      };
    }
  }

  const fs = deps?.firestore || adminFirestore;
  const invRef = fs.collection('investments').doc(cleanInvestmentId);
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  let finalInvestment: InvestmentPlan | null = null;
  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let payoutTotal = 0;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;
  let abortedConflict: { errorCode: string; error: string } | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalInvestment = null;
      finalTx = null;
      finalMetrics = null;
      payoutTotal = 0;
      outboxWriteResult = null;
      abortedConflict = null;

      // 1. Read investment document
      const invSnap = await transaction.get(invRef);
      if (!invSnap.exists) {
        throw new Error('INVESTMENT_NOT_FOUND: Investment record not found.');
      }

      const inv = invSnap.data() as InvestmentPlan;
      const invOwnerUid = String(inv.userId || '').trim();
      if (!invOwnerUid) {
        throw new Error('UNAUTHORIZED: Investment record lacks an authoritative owner.');
      }

      // 2. Strict ownership authorization check inside the transaction
      if (!isAuthorizedAdmin) {
        if (invOwnerUid !== cleanUserId) {
          throw new Error('FORBIDDEN: You are not authorized to settle this investment.');
        }
        if (authenticatedUid !== undefined && invOwnerUid !== String(authenticatedUid).trim()) {
          throw new Error('FORBIDDEN: Authenticated caller does not own this investment.');
        }
      } else if (cleanUserId && invOwnerUid !== cleanUserId) {
        throw new Error('FORBIDDEN: Investment does not belong to the specified customer.');
      }

      const effectiveOwnerId = invOwnerUid;
      const accRef = fs.collection('accounts').doc(effectiveOwnerId);

      // 3. Repeated maturity check: already paid out
      if (inv.status === 'MATURED') {
        isDuplicate = true;
        finalInvestment = inv;
        payoutTotal = inv.expectedMaturityValue || Number((inv.amount + (inv.expectedYield || 0)).toFixed(2));
        const accSnap = await transaction.get(accRef);
        if (accSnap.exists) {
          const ad = accSnap.data()!;
          finalMetrics = {
            checkingBalance: Number(ad.checkingBalance ?? 0),
            savingsBalance: Number(ad.savingsBalance ?? 0),
            investedBalance: Number(ad.investedBalance ?? 0),
            accruedEarnings: Number(ad.accruedEarnings ?? 0),
            totalBalance: Number(ad.totalBalance ?? 0),
            availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
            pendingBalance: Number(ad.pendingBalance ?? 0),
            loanBalance: Number(ad.loanBalance ?? 0),
            accounts: ad.accounts || [],
          };
        }
        return; // Idempotent: return isDuplicate with $0 additional credit!
      }

      // 4. Time maturity verification: NEVER allow early maturity!
      const maturityMs = new Date(inv.maturityDate).getTime();
      if (nowMs < maturityMs) {
        throw new Error(
          `EARLY_MATURITY_REJECTED: Investment has not reached maturity date (${inv.maturityDate}). Current time is before maturity. Early settlement is strictly prohibited.`
        );
      }

      // 5. Resolve owner's authoritative account & optional legacy migration inside transaction
      const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
        transaction,
        fs,
        userId: effectiveOwnerId,
        nowIso,
        operationContext: 'investment_maturity',
        actorUid: cleanUserId || effectiveOwnerId,
      });

      if (migrationRes.status === 'CONFLICT') {
        migrationRes.applyConflictFlagsInTransaction(transaction);
        abortedConflict = {
          errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
          error:
            migrationRes.conflictReason ||
            'Account balance conflict requires manual reconciliation before settling matured investment.',
        };
        finalInvestment = null;
        return;
      }

      if (migrationRes.status === 'OWNERSHIP_REJECTED') {
        throw new Error(
          `LEGACY_OWNERSHIP_VERIFICATION_FAILED: ${migrationRes.ownershipError || 'Legacy account ownership verification failed.'}`
        );
      }

      if (migrationRes.status === 'MISSING' || !migrationRes.authoritativeData) {
        throw new Error('ACCOUNT_NOT_FOUND: User account record not found in Firestore.');
      }

      const ad = migrationRes.authoritativeData;
      if (ad.userId && ad.userId !== effectiveOwnerId) {
        throw new Error('FORBIDDEN: Account ownership verification failed.');
      }
      const currentChecking = Number(ad.checkingBalance ?? ad.availableBalance ?? 0);
      const currentSavings = Number(ad.savingsBalance ?? ad.savings ?? 0);
      const currentInvested = Number(ad.investedBalance ?? ad.investmentBalance ?? 0);
      const currentAccrued = Number(ad.accruedEarnings ?? 0);
      const currentLoanBal = Number(ad.loanBalance ?? 0);
      const userAcc = ad.permanentAccountNumber || ad.accountNumber || '1000000000';

      // 6. Calculate total payout (Principal + Yield)
      payoutTotal = inv.expectedMaturityValue || Number((inv.amount + (inv.expectedYield || 0)).toFixed(2));
      const newChecking = Number((currentChecking + payoutTotal).toFixed(2));
      const newAvailable = newChecking;
      const newInvested = Math.max(0, Number((currentInvested - inv.amount).toFixed(2)));
      const newTotal = Number((newChecking + currentSavings + newInvested + currentAccrued).toFixed(2));

      let accountsList: BankAccount[] = [];
      if (Array.isArray(ad.accounts) && ad.accounts.length > 0) {
        accountsList = ad.accounts.map((a: BankAccount) => {
          if (a.type === 'CHECKING') return { ...a, balance: newChecking, availableBalance: newAvailable };
          if (a.type === 'INVESTMENT') return { ...a, balance: newInvested, investedBalance: newInvested };
          return a;
        });
      } else {
        accountsList = buildDefaultAccounts(effectiveOwnerId, newChecking, currentSavings, newInvested, userAcc);
      }

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: currentSavings,
        investedBalance: newInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: Number(ad.pendingBalance ?? 0),
        loanBalance: currentLoanBal,
        accounts: accountsList,
      };

      finalInvestment = {
        ...inv,
        status: 'MATURED',
        totalAccruedEarnings: inv.expectedYield,
      };

      const txId = `tx_mat_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
      const txRef = fs.collection('transactions').doc(txId);
      finalTx = {
        id: txId,
        userId: effectiveOwnerId,
        type: 'TRANSFER',
        category: 'Investments',
        amount: payoutTotal,
        fee: 0,
        currency: 'USD',
        status: 'COMPLETED',
        description: `Maturity Settlement: ${inv.planName} (Principal $${inv.amount.toFixed(
          2
        )} + Yield $${(inv.expectedYield || 0).toFixed(2)})`,
        senderName: 'Monvera Term Investment Portfolio',
        senderAccountNumber: 'MVB-INV-001',
        recipientName: 'Account Holder',
        recipientAccountNumber: userAcc,
        referenceNumber: `MV-MAT-${cleanInvestmentId}`,
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          investmentId: cleanInvestmentId,
          principal: inv.amount,
          yield: inv.expectedYield,
          payoutAmount: payoutTotal,
        },
      };

      const notifId = `notif_mat_${cleanInvestmentId}_${effectiveOwnerId}`;
      const notifRef = fs.collection('notifications').doc(notifId);
      const notifItem: NotificationItem = {
        id: notifId,
        userId: effectiveOwnerId,
        title: 'Investment Matured & Settled',
        message: `Your ${inv.termDays}-Day term investment matured! +$${payoutTotal.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} has been credited to your Checking account.`,
        type: 'INVESTMENT',
        severity: 'success',
        read: false,
        createdAt: nowIso,
        referenceId: `MV-MAT-${cleanInvestmentId}`,
        actionView: 'investments',
        actionRecordId: cleanInvestmentId,
        metadata: {
          category: 'INVESTMENT',
          eventType: 'INVESTMENT_MATURED',
          senderName: 'Monvera Term Investment Portfolio',
          recipientName: "Customer's Monvera Account",
          destinationLabel: 'Monvera Checking Account',
          accountNumberMasked: maskAccountNumber(userAcc),
          transactionType: 'INVESTMENT_MATURITY',
          direction: 'CREDIT',
          amount: payoutTotal,
          currency: 'USD',
          status: 'MATURED',
          referenceNumber: `MV-MAT-${cleanInvestmentId}`,
          description: `${inv.termDays}-Day Term Investment Maturity Payout`,
          descriptionProvided: true,
          date: nowIso,
        },
      };

      // Transaction read-phase: prepare INVESTMENT maturity outbox record strictly BEFORE any writes
      const maturityOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId: effectiveOwnerId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'INVESTMENT',
          category: 'INVESTMENT',
          nowIso,
          payload: {
            title: 'Investment Matured & Settled — Monvera',
            description: `${inv.termDays}-Day Term Investment Maturity Payout`.slice(0, 140),
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=investments',
            amount: payoutTotal,
            currency: 'USD',
            accountMasked: formatSafeOutboxAccountLabel(userAcc, 'Checking'),
          },
        },
      ]);

      // 7. Atomically commit authoritative account credit & retire legacy doc (if migrated)
      transaction.set(
        accRef,
        {
          userId: effectiveOwnerId,
          ...finalMetrics,
          ...migrationRes.uidMigrationFields,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      migrationRes.applyLegacyRetirementInTransaction(transaction);

      // 8. Atomically update investment status
      transaction.set(invRef, finalInvestment, { merge: true });

      // 9. Atomically commit maturity ledger transaction
      transaction.set(txRef, finalTx, { merge: true });

      // 10. Atomically commit deterministic notification & durable notification outbox record
      transaction.set(notifRef, notifItem, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, maturityOutboxBatch);
    });
    if (abortedConflict) {
      return {
        success: false,
        errorCode: abortedConflict.errorCode,
        error: abortedConflict.error,
      };
    }
    if (finalInvestment && !isDuplicate && finalTx) {
      reportOutboxPreparationIssues('executeServerInvestmentMaturity', finalTx.id, outboxWriteResult);
    }

    if (finalInvestment) {
      return {
        success: true,
        investment: finalInvestment,
        transaction: finalTx || undefined,
        balanceMetrics: finalMetrics || undefined,
        payoutAmount: payoutTotal,
        isDuplicate,
      };
    }

    return { success: false, error: 'Investment settlement completed without returning record.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    const codeMatch = errMsg.match(/^([A-Z_]+):\s*/);
    console.error('[executeServerInvestmentMaturity] Error:', errMsg);
    return {
      success: false,
      errorCode: codeMatch ? codeMatch[1] : undefined,
      error: errMsg.replace(/^[A-Z_]+:\s*/, ''),
    };
  }
}

export interface CardIssuanceParams {
  userId: string;
  cardHolderName?: string;
  phone?: string;
  cardType?: 'PHYSICAL' | 'VIRTUAL';
  cardTier?: string;
  brand?: 'VISA' | 'MASTERCARD';
  spendingLimitMonthly?: number;
  spendingLimitDaily?: number;
  colorScheme?: string;
  clientRequestId?: string;
  userAccountNumber?: string;
  fallbackBalances?: BalanceMetrics;
  fallbackUser?: Partial<UserProfile>;
}

export interface CardIssuanceResult {
  success: boolean;
  card?: CardItem;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  error?: string;
}

/**
 * Server-authoritative instant card issuance inside a single atomic Firestore transaction.
 * Deducts the $2.00 issuance fee from the customer's checking balance, persists the card,
 * and records the fee transaction in the ledger.
 */
export async function executeServerCardIssuance(
  params: CardIssuanceParams,
  deps?: ServerTransactionDeps
): Promise<CardIssuanceResult> {
  const {
    userId,
    cardHolderName,
    phone,
    cardType,
    cardTier,
    brand,
    spendingLimitMonthly,
    spendingLimitDaily,
    colorScheme,
    clientRequestId,
    userAccountNumber,
    fallbackBalances,
    fallbackUser,
  } = params;

  if (!userId) {
    return { success: false, error: 'Customer user ID is required.' };
  }

  const fs = deps?.firestore || adminFirestore;

  // 1. Verify account freeze / restrictions
  try {
    const userDocSnap = await fs.collection('users').doc(userId).get();
    if (userDocSnap.exists) {
      const uData = userDocSnap.data()!;
      if (uData.status === 'frozen') {
        return {
          success: false,
          error: 'Your account is currently restricted/frozen. Card issuance is disabled while the account is frozen. Please contact compliance support.',
        };
      }
    }
  } catch (err: any) {
    console.warn('[executeServerCardIssuance] User check warning:', err?.message || err);
  }

  if (db.users.has(userId) && db.users.get(userId)?.status === 'frozen') {
    return {
      success: false,
      error: 'Your account is currently restricted/frozen. Card issuance is disabled while the account is frozen. Please contact compliance support.',
    };
  }

  const feeAmount = 2.00; // $2.00 card issuance fee
  const nowIso = new Date().toISOString();
  const accRef = fs.collection('accounts').doc(userId);

  const stableCardSuffix = clientRequestId
    ? (() => {
        const cleaned = clientRequestId.replace(/[^a-zA-Z0-9_-]/g, '');
        return cleaned && cleaned.length <= 48
          ? cleaned
          : crypto.createHash('sha256').update(clientRequestId).digest('hex').slice(0, 16);
      })()
    : `${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
  const cardId = `crd_${userId}_${stableCardSuffix}`;
  const txId = `tx_crd_fee_${cardId}`;
  const txRefNum = clientRequestId || `MV-CRD-${cardId}`;
  const notifId = `notif_card_iss_${cardId}_${userId}`;

  let finalCard: CardItem | null = null;
  let finalTx: Transaction | null = null;
  let finalMetrics: BalanceMetrics | null = null;
  let isDuplicate = false;
  let outboxWriteResult: WrittenOutboxBatchResult | null = null;

  try {
    await fs.runTransaction(async (transaction) => {
      isDuplicate = false;
      finalCard = null;
      finalTx = null;
      finalMetrics = null;
      outboxWriteResult = null;

      // 2. Idempotency Check: if clientRequestId was provided, check if transaction already completed
      if (clientRequestId) {
        let existingDoc: any = null;
        const existingRefQuery = await transaction.get(
          fs.collection('transactions').where('referenceNumber', '==', clientRequestId).limit(1)
        );
        if (!existingRefQuery.empty) {
          existingDoc = existingRefQuery.docs[0];
        } else {
          const existingReqQuery = await transaction.get(
            fs.collection('transactions').where('clientRequestId', '==', clientRequestId).limit(1)
          );
          if (!existingReqQuery.empty) {
            existingDoc = existingReqQuery.docs[0];
          }
        }

        if (existingDoc) {
          const existingTx = existingDoc.data() as Transaction;
          if (existingTx.status === 'COMPLETED') {
            isDuplicate = true;
            finalTx = existingTx;
            const existingCardId = existingTx.metadata?.cardId;
            if (existingCardId) {
              const cardSnap = await transaction.get(fs.collection('cards').doc(existingCardId));
              if (cardSnap.exists) {
                finalCard = cardSnap.data() as CardItem;
              } else if (db.cards.has(existingCardId)) {
                finalCard = db.cards.get(existingCardId)!;
              }
            }
            const accSnap = await transaction.get(accRef);
            if (accSnap.exists) {
              const ad = accSnap.data()!;
              finalMetrics = {
                checkingBalance: Number(ad.checkingBalance ?? 0),
                savingsBalance: Number(ad.savingsBalance ?? 0),
                investedBalance: Number(ad.investedBalance ?? 0),
                accruedEarnings: Number(ad.accruedEarnings ?? 0),
                totalBalance: Number(ad.totalBalance ?? 0),
                availableBalance: Number(ad.availableBalance ?? ad.checkingBalance ?? 0),
                pendingBalance: Number(ad.pendingBalance ?? 0),
                loanBalance: Number(ad.loanBalance ?? 0),
                accounts: ad.accounts || [],
              };
            }
            return; // Idempotent replay: avoid double-debiting fee
          }
        }
      }

      // 3. Read customer account balances
      const accSnap = await transaction.get(accRef);
      let currentChecking = 0;
      let currentSavings = 0;
      let currentInvested = 0;
      let currentAccrued = 0;
      let currentLoanBal = 0;
      let userAcc = userAccountNumber || '1000000000';
      let accountsList: BankAccount[] = [];

      if (accSnap.exists) {
        const ad = accSnap.data()!;
        currentChecking = Number(ad.checkingBalance ?? ad.availableBalance ?? 0);
        currentSavings = Number(ad.savingsBalance ?? 0);
        currentInvested = Number(ad.investedBalance ?? 0);
        currentAccrued = Number(ad.accruedEarnings ?? 0);
        currentLoanBal = Number(ad.loanBalance ?? 0);
        userAcc = ad.permanentAccountNumber || ad.accountNumber || userAcc;
        if (Array.isArray(ad.accounts) && ad.accounts.length > 0) {
          accountsList = ad.accounts;
        }
      } else if (fallbackBalances) {
        currentChecking = Number(fallbackBalances.checkingBalance ?? 0);
        currentSavings = Number(fallbackBalances.savingsBalance ?? 0);
        currentInvested = Number(fallbackBalances.investedBalance ?? 0);
        currentAccrued = Number(fallbackBalances.accruedEarnings ?? 0);
        currentLoanBal = Number(fallbackBalances.loanBalance ?? 0);
        if (Array.isArray(fallbackBalances.accounts)) {
          accountsList = fallbackBalances.accounts;
        }
      } else if (db.accounts.has(`acc_chk_${userId}`)) {
        const mem = db.getUserBalanceMetrics(userId);
        currentChecking = Number(mem.checkingBalance ?? 0);
        currentSavings = Number(mem.savingsBalance ?? 0);
        currentInvested = Number(mem.investedBalance ?? 0);
        currentAccrued = Number(mem.accruedEarnings ?? 0);
        currentLoanBal = Number(mem.loanBalance ?? 0);
        if (Array.isArray(mem.accounts)) {
          accountsList = mem.accounts;
        }
      } else {
        throw new Error('ACCOUNT_NOT_FOUND: Customer account balance record not found.');
      }

      // 4. Validate sufficient available checking funds
      if (currentChecking < feeAmount) {
        throw new Error(
          `INSUFFICIENT_FUNDS: Insufficient checking balance ($${currentChecking.toFixed(2)}). A $${feeAmount.toFixed(
            2
          )} card issuance fee is required. Please deposit funds first.`
        );
      }

      // 5. Compute new balances
      const newChecking = Number((currentChecking - feeAmount).toFixed(2));
      const newAvailable = Number((currentChecking - feeAmount).toFixed(2));
      const newTotal = Number((newChecking + currentSavings + currentInvested + currentAccrued).toFixed(2));

      let foundChecking = false;
      const updatedAccountsList = accountsList.map((a) => {
        if (a.type === 'CHECKING') {
          foundChecking = true;
          return { ...a, balance: newChecking, availableBalance: newAvailable };
        }
        return a;
      });

      if (!foundChecking) {
        updatedAccountsList.unshift({
          id: `acc_chk_${userId}`,
          userId,
          type: 'CHECKING',
          accountNumber: userAcc,
          routingNumber: '021000021',
          currency: 'USD',
          balance: newChecking,
          availableBalance: newAvailable,
          investedBalance: 0,
          pendingBalance: 0,
          interestRateAPY: 1.25,
          status: 'ACTIVE',
          nickname: 'Monvera Premier Checking',
        });
      }

      finalMetrics = {
        checkingBalance: newChecking,
        savingsBalance: currentSavings,
        investedBalance: currentInvested,
        accruedEarnings: currentAccrued,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: 0,
        loanBalance: currentLoanBal,
        accounts: updatedAccountsList,
      };

      // 6. Generate 16-digit card number and security details
      const chosenBrand = brand || (cardTier?.toLowerCase().includes('mastercard') ? 'MASTERCARD' : 'VISA');
      const prefix = chosenBrand === 'MASTERCARD' ? '5' : '4';
      const part1 = prefix + Math.floor(100 + Math.random() * 900);
      const part2 = Math.floor(1000 + Math.random() * 9000).toString();
      const part3 = Math.floor(1000 + Math.random() * 9000).toString();
      const part4 = Math.floor(1000 + Math.random() * 9000).toString();
      const last4 = part4;
      const completeNumber = `${part1} ${part2} ${part3} ${part4}`;
      const maskedNumber = `•••• •••• •••• ${last4}`;
      const fullNumberMasked = `${part1} •••• •••• ${last4}`;

      const now = new Date();
      const expMonth = String(now.getMonth() + 1).padStart(2, '0');
      const expYear = String((now.getFullYear() + 5) % 100).padStart(2, '0');
      const expiryDate = `${expMonth}/${expYear}`;
      const cvv = String(Math.floor(100 + Math.random() * 900));

      const defaultName = fallbackUser ? `${fallbackUser.firstName || ''} ${fallbackUser.lastName || ''}`.trim() : '';
      const holderName = (cardHolderName || defaultName || 'Valued Client').toUpperCase().trim();
      const dailyLimit = spendingLimitDaily || 20000;
      const monthlyLimit = spendingLimitMonthly || 20000;
      const brandName = chosenBrand === 'MASTERCARD' ? 'Mastercard' : 'Visa';
      const defaultTier = cardTier || `Monvera ${brandName} Elite`;

      finalCard = {
        id: cardId,
        userId,
        cardHolderName: holderName,
        cardNumber: completeNumber,
        maskedNumber,
        fullNumberMasked,
        expiryDate,
        cvvMasked: cvv,
        cardType: cardType || 'PHYSICAL',
        cardTier: defaultTier,
        brand: chosenBrand,
        status: 'ACTIVE',
        spendingLimitDaily: dailyLimit,
        spendingLimitMonthly: monthlyLimit,
        currentDailySpend: 0,
        internationalEnabled: true,
        onlineEnabled: true,
        atmEnabled: true,
        contactlessEnabled: true,
        colorScheme: (colorScheme as any) || 'obsidian',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // 7. Create permanent Transaction ledger record
      finalTx = {
        id: txId,
        referenceNumber: txRefNum,
        clientRequestId: clientRequestId || txRefNum,
        type: 'FEE',
        category: 'Transfers',
        amount: feeAmount,
        fee: 0,
        currency: 'USD',
        status: 'COMPLETED',
        userId,
        senderUserId: userId,
        senderAccountId: `acc_chk_${userId}`,
        senderAccountNumber: userAcc,
        recipientName: 'Monvera Card Issuance Facility',
        recipientAccountNumber: 'MVB-CRD-001',
        description: `Monvera ${brandName} Card Issuance Fee ($${feeAmount.toFixed(2)})`,
        createdAt: nowIso,
        completedAt: nowIso,
        metadata: {
          cardId,
          brand: chosenBrand,
          cardTier: defaultTier,
          cardType: cardType || 'PHYSICAL',
          phone: phone || fallbackUser?.phone,
        },
      };

      // 8. Create deterministic notification record
      const notifItem: NotificationItem = {
        id: notifId,
        userId,
        title: `${brandName} Card Issued & Activated`,
        message: `Your new ${defaultTier} (${brandName} •••• ${completeNumber.slice(-4)}) has been successfully issued. $${feeAmount.toFixed(
          2
        )} card issuance fee debited from your checking balance.`,
        type: 'TRANSACTION',
        severity: 'success',
        read: false,
        createdAt: nowIso,
        referenceId: txRefNum,
        actionView: 'cards',
        actionRecordId: cardId,
        metadata: {
          category: 'TRANSACTION',
          eventType: 'CARD_ISSUANCE',
          customerName: holderName,
          senderName: holderName,
          recipientName: 'Monvera Card Issuance Facility',
          merchantName: 'Monvera Card Services',
          destinationLabel: `${defaultTier} (•••• ${completeNumber.slice(-4)})`,
          accountNumberMasked: maskAccountNumber(userAcc),
          transactionType: 'CARD_PURCHASE',
          direction: 'DEBIT',
          amount: feeAmount,
          currency: 'USD',
          status: 'COMPLETED',
          referenceNumber: txRefNum,
          description: `${brandName} Card Issuance Fee`,
          descriptionProvided: true,
          date: nowIso,
        },
      };

      // Transaction read-phase: prepare masked TRANSACTION outbox record strictly BEFORE any writes (zero PAN/CVV/expiry/PIN/tokens)
      const cardFeeFormatted = feeAmount.toFixed(2);
      const safeCardAccountMasked = formatSafeOutboxAccountLabel(userAcc, 'Checking');

      const cardIssOutboxBatch = await prepareNotificationOutboxBatch(transaction, fs, [
        {
          userId,
          transactionId: finalTx.id,
          referenceNumber: finalTx.referenceNumber,
          eventKey: `${finalTx.id}:COMPLETED`,
          lifecycleStage: 'COMPLETED',
          dispatchType: 'TRANSACTION',
          category: 'TRANSACTION',
          nowIso,
          payload: {
            title: `${brandName} Card Issued — Monvera`,
            body: `Your new ${brandName} card has been issued. A $${cardFeeFormatted} card issuance fee was debited from ${safeCardAccountMasked}.`,
            actionUrl: '/dashboard?view=cards',
            amount: feeAmount,
            currency: 'USD',
            recipientName: 'Monvera Card Issuance Facility',
            accountMasked: safeCardAccountMasked,
          },
        },
      ]);

      // 9. Atomic commits in Firestore transaction
      transaction.set(
        accRef,
        {
          userId,
          permanentAccountNumber: userAcc,
          ...finalMetrics,
          updatedAt: nowIso,
        },
        { merge: true }
      );
      transaction.set(fs.collection('cards').doc(cardId), finalCard, { merge: true });
      transaction.set(fs.collection('transactions').doc(txId), finalTx, { merge: true });
      transaction.set(fs.collection('notifications').doc(notifId), notifItem, { merge: true });
      outboxWriteResult = writePreparedNotificationOutboxBatchInTransaction(transaction, cardIssOutboxBatch);
    });
    if (finalCard && !isDuplicate && finalTx) {
      reportOutboxPreparationIssues('executeServerCardIssuance', finalTx.id, outboxWriteResult);
    }

    if (finalCard && finalTx) {
      return {
        success: true,
        card: finalCard,
        transaction: finalTx,
        balanceMetrics: finalMetrics || undefined,
        isDuplicate,
      };
    }

    return { success: false, error: 'Card issuance completed without returning records.' };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    console.error('[executeServerCardIssuance] Error:', errMsg);
    return {
      success: false,
      error: errMsg.replace(/^[A-Z_]+:\s*/, ''),
    };
  }
}

// ==========================================
// MANUAL BANK ACCOUNT LINKING & APPROVAL CORE
// ==========================================

function stripUndefinedFields<T extends Record<string, any>>(obj: T): T {
  const cleaned: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      cleaned[key] = value;
    }
  }
  return cleaned as T;
}

export interface SubmitBankAccountParams {
  userId: string;
  country: string;
  bankName: string;
  accountHolderName: string;
  bankEmail: string;
  phoneNumber: string;
  currency: string;
  accountNumber: string;
  iban?: string;
  swiftBic?: string;
  routingNumber?: string;
  sortCode?: string;
  bsb?: string;
  authMethod?: string;
  authVerificationStatus?: string;
  requestId?: string;
}

export async function submitBankAccountApplication(params: SubmitBankAccountParams): Promise<{
  success: boolean;
  application?: LinkedBankAccountApplication;
  error?: string;
  statusCode?: number;
}> {
  try {
    const {
      userId,
      country,
      bankName,
      accountHolderName,
      bankEmail,
      phoneNumber,
      currency,
      accountNumber,
      iban,
      swiftBic,
      routingNumber,
      sortCode,
      bsb,
      authMethod,
      authVerificationStatus,
      requestId: clientRequestId,
    } = params;

    const cleanCountry = String(country || '').trim();
    const cleanBankName = String(bankName || '').trim();
    const cleanAccountHolderName = String(accountHolderName || '').trim();
    const cleanBankEmail = String(bankEmail || '').trim();
    const cleanPhoneNumber = String(phoneNumber || '').trim();
    const cleanCurrency = String(currency || '').trim().toUpperCase();
    const cleanAccountNumberRaw = String(accountNumber || '').trim();

    if (!userId) return { success: false, statusCode: 401, error: 'User ID is required.' };
    if (!cleanCountry || !cleanBankName || !cleanAccountHolderName || !cleanBankEmail || !cleanPhoneNumber || !cleanCurrency || !cleanAccountNumberRaw) {
      return { success: false, statusCode: 400, error: 'Please provide all required bank account fields.' };
    }
    if (!cleanBankEmail.includes('@')) {
      return { success: false, statusCode: 400, error: 'Please provide a valid bank-registered email address.' };
    }

    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: Bank account application could not be permanently saved.',
      };
    }

    const trimmedIban = iban !== undefined && iban !== null ? String(iban).trim() : '';
    if (trimmedIban.length > 64) {
      return {
        success: false,
        statusCode: 400,
        error: 'IBAN must not exceed 64 characters.',
      };
    }

    const trimmedSwiftBic = swiftBic !== undefined && swiftBic !== null ? String(swiftBic).trim() : '';
    if (trimmedSwiftBic.length > 64) {
      return {
        success: false,
        statusCode: 400,
        error: 'SWIFT / BIC code must not exceed 64 characters.',
      };
    }

    const sanitizedRequestId =
      clientRequestId && /^[a-zA-Z0-9_-]{8,80}$/.test(String(clientRequestId).trim())
        ? String(clientRequestId).trim()
        : null;
    const appId = sanitizedRequestId || `bnk_app_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Idempotency check for retries using the same client-generated requestId
    if (sanitizedRequestId) {
      try {
        const existingSnap = await adminFirestore.collection('bank_account_applications').doc(appId).get();
        if (existingSnap.exists) {
          const existingApp = { ...(existingSnap.data() as LinkedBankAccountApplication), id: existingSnap.id };
          if (existingApp.userId !== userId) {
            return {
              success: false,
              statusCode: 409,
              error: 'Application reference conflict. Please submit again.',
            };
          }
          db.bankAccountApplications.set(appId, existingApp);
          return {
            success: true,
            application: existingApp,
          };
        }
      } catch (idempErr: any) {
        console.error('[submitBankAccountApplication] Firestore idempotency check failed:', idempErr?.message || idempErr);
        return {
          success: false,
          statusCode: 503,
          error: 'Failed to verify bank account application storage in database. Please try again.',
        };
      }
    }

    // Duplicate application check: block duplicate active/pending/approved submissions for the same bank account
    const normalizedTargetAcc = cleanAccountNumberRaw.replace(/\s+/g, '').toLowerCase();
    const normalizedTargetBank = cleanBankName.toLowerCase();
    const normalizedTargetCountry = cleanCountry.toLowerCase();
    try {
      const userAppsSnap = await adminFirestore
        .collection('bank_account_applications')
        .where('userId', '==', userId)
        .get();
      const duplicateApp = userAppsSnap.docs.find((doc) => {
        const d = doc.data() as LinkedBankAccountApplication;
        const activeStatuses = ['pending', 'approved', 'activated'];
        if (
          d.activationStatus === 'CANCELLED' ||
          !activeStatuses.includes(String(d.status || '').toLowerCase())
        ) {
          return false;
        }
        const existingAcc = String(d.accountNumber || '').replace(/\s+/g, '').toLowerCase();
        const existingBank = String(d.bankName || '').trim().toLowerCase();
        const existingCountry = String(d.country || '').trim().toLowerCase();
        return (
          existingAcc === normalizedTargetAcc &&
          existingBank === normalizedTargetBank &&
          existingCountry === normalizedTargetCountry
        );
      });
      if (duplicateApp) {
        const dupData = duplicateApp.data() as LinkedBankAccountApplication;
        return {
          success: false,
          statusCode: 409,
          error:
            dupData.status === 'activated' || dupData.activationStatus === 'ACTIVATED'
              ? 'This bank account is already linked and activated on your profile.'
              : 'You already have an active or pending application for this bank account.',
        };
      }
    } catch (dupErr: any) {
      console.error('[submitBankAccountApplication] Duplicate check failed:', dupErr?.message || dupErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Unable to validate existing bank applications in database. Please try again.',
      };
    }

    // Resolve customer name and permanent account number
    let customerName = 'Monvera Member';
    let customerAccountNumber = '1000000000';
    let customerEmail = bankEmail;

    try {
      const uSnap = await adminFirestore.collection('users').doc(userId).get();
      if (uSnap.exists) {
        const uData = uSnap.data()!;
        customerName = `${uData.firstName || ''} ${uData.lastName || ''}`.trim() || uData.fullName || uData.kycFullName || customerName;
        customerAccountNumber = uData.permanentAccountNumber || uData.accountNumber || customerAccountNumber;
        if (uData.email) customerEmail = uData.email;
      }
    } catch (e) {
      console.warn('[submitBankAccountApplication] Error reading user doc:', e);
    }

    const memUser = db.users.get(userId);
    if (memUser) {
      if (customerName === 'Monvera Member') {
        customerName = `${memUser.firstName || ''} ${memUser.lastName || ''}`.trim() || memUser.fullName || customerName;
      }
      if (customerAccountNumber === '1000000000') {
        customerAccountNumber = memUser.permanentAccountNumber || customerAccountNumber;
      }
      if (memUser.email) customerEmail = memUser.email;
    }

    const nowIso = new Date().toISOString();

    const cleanAcc = cleanAccountNumberRaw.replace(/\s+/g, '');
    const cleanLast4 = cleanAcc.length >= 4 ? cleanAcc.slice(-4) : cleanAcc;
    const maskedAccountNumber = `•••• ${cleanLast4}`;

    let maskedIban: string | undefined = undefined;
    if (trimmedIban) {
      const compactIban = trimmedIban.replace(/\s+/g, '');
      maskedIban = compactIban.length > 8
        ? `${compactIban.slice(0, 4)} •••• ${compactIban.slice(-4)}`
        : compactIban.length >= 4
          ? `•••• ${compactIban.slice(-4)}`
          : compactIban;
    }

    const application: LinkedBankAccountApplication = stripUndefinedFields({
      id: appId,
      userId,
      customerName,
      customerAccountNumber,
      customerEmail,
      country: cleanCountry,
      bankName: cleanBankName,
      accountHolderName: cleanAccountHolderName,
      bankEmail: cleanBankEmail,
      phoneNumber: cleanPhoneNumber,
      currency: cleanCurrency,
      accountNumber: cleanAcc,
      maskedAccountNumber,
      ...(trimmedIban ? { iban: trimmedIban } : {}),
      ...(maskedIban ? { maskedIban } : {}),
      ...(trimmedSwiftBic ? { swiftBic: trimmedSwiftBic } : {}),
      ...(routingNumber?.trim() ? { routingNumber: routingNumber.trim() } : {}),
      ...(sortCode?.trim() ? { sortCode: sortCode.trim() } : {}),
      ...(bsb?.trim() ? { bsb: bsb.trim() } : {}),
      ...(authMethod ? { authMethod: String(authMethod).trim() } : {}),
      ...(authVerificationStatus ? { authVerificationStatus: String(authVerificationStatus).trim() } : {}),
      status: 'pending',
      activationStatus: 'NOT_ACTIVATED',
      submittedAt: nowIso,
    });

    // Save permanently in Firestore; fail closed if persistence fails
    try {
      await adminFirestore.collection('bank_account_applications').doc(appId).set(application);
    } catch (fsErr: any) {
      console.error('[submitBankAccountApplication] Firestore write failed:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to permanently save bank account application to database. Please try again.',
      };
    }

    // Update runtime cache only after permanent Firestore persistence succeeds
    db.bankAccountApplications.set(appId, application);
    invalidateAdminQueueReadCache('bank_account_applications');

    // Persistent notification for bank linking submission
    await persistCustomerNotification({
      id: `notif_bnk_sub_${appId}`,
      userId,
      title: 'Bank Account Linking Submitted',
      message: `Your bank account linking request for ${application.bankName} (${application.maskedAccountNumber}) has been submitted successfully. Your account is awaiting verification.`,
      type: 'SECURITY',
      severity: 'info',
      createdAt: nowIso,
      referenceId: appId,
      actionModal: 'withdraw',
      actionSection: 'BANK',
      actionRecordId: appId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_LINK_SUBMITTED',
        customerName: application.customerName,
        accountNumberMasked: maskAccountNumber(application.customerAccountNumber),
        requestType: 'Bank Linking Application',
        status: 'pending',
        bankName: application.bankName,
        bankAccountMasked: application.maskedAccountNumber,
        date: nowIso,
      },
    });

    return {
      success: true,
      application,
    };
  } catch (err: any) {
    console.error('[submitBankAccountApplication Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to submit bank account application.' };
  }
}

export async function getCustomerBankAccountApplications(userId: string): Promise<LinkedBankAccountApplication[]> {
  if (!isFirebaseAdminConfigured()) {
    throw Object.assign(
      new Error('Database service unavailable: cannot retrieve linked bank accounts.'),
      { statusCode: 503 }
    );
  }

  try {
    const snap = await adminFirestore
      .collection('bank_account_applications')
      .where('userId', '==', userId)
      .get();

    const list = snap.docs.map((doc) => ({ ...(doc.data() as LinkedBankAccountApplication), id: doc.id }));
    list.sort((a, b) => (new Date(b.submittedAt || 0).getTime() || 0) - (new Date(a.submittedAt || 0).getTime() || 0));
    return list;
  } catch (fsErr: any) {
    console.error('[getCustomerBankAccountApplications] Firestore read failed:', fsErr?.message || fsErr);
    throw Object.assign(
      new Error('Database read error: unable to retrieve linked bank accounts.'),
      { statusCode: 503 }
    );
  }
}

export async function getAllBankAccountApplicationsAdmin(
  deps?: ServerTransactionDeps
): Promise<LinkedBankAccountApplication[]> {
  const configured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
  if (!configured && !deps?.firestore) {
    throw Object.assign(
      new Error('Database service unavailable: cannot retrieve bank account approval requests.'),
      { statusCode: 503, errorCode: 'DATABASE_UNCONFIGURED' }
    );
  }

  const fs = deps?.firestore || adminFirestore;
  try {
    return await readAllBankAccountApplicationsShared(fs);
  } catch (fsErr: any) {
    console.error('[getAllBankAccountApplicationsAdmin] Firestore read failed:', fsErr?.code || '', fsErr?.message || fsErr);
    throw buildClassifiedAdminReadError('bank account approval requests', fsErr);
  }
}

export async function approveBankAccountApplication(
  adminId: string,
  applicationId: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: bank account approval could not be saved.',
      };
    }

    let existingApp: LinkedBankAccountApplication | null = null;
    const nowIso = new Date().toISOString();

    try {
      const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);
      const snap = await docRef.get();
      if (snap.exists) {
        existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };
      }
    } catch (fsErr: any) {
      console.error('[approveBankAccountApplication Firestore read error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to load bank account application from database.',
      };
    }

    if (!existingApp) {
      return { success: false, statusCode: 404, error: 'Bank account application not found.' };
    }

    if (existingApp.status === 'activated' || existingApp.activationStatus === 'ACTIVATED') {
      return {
        success: false,
        statusCode: 400,
        error: 'This bank account is already activated and cannot be downgraded to approved.',
      };
    }

    if (existingApp.status === 'approved') {
      return { success: false, statusCode: 400, error: 'This bank account application is already approved.' };
    }

    if (existingApp.status === 'rejected' || existingApp.status === 'cancelled') {
      return {
        success: false,
        statusCode: 400,
        error: `Cannot approve a bank application that is already ${existingApp.status}.`,
      };
    }

    const updatedApp: LinkedBankAccountApplication = {
      ...existingApp,
      status: 'approved',
      activationStatus: 'PENDING_VERIFICATION',
      approvedAt: nowIso,
      approvedBy: adminId,
    };

    // Persist permanently in Firestore; never report success if write fails
    try {
      await adminFirestore.collection('bank_account_applications').doc(applicationId).set(updatedApp, { merge: true });
    } catch (fsErr: any) {
      console.error('[approveBankAccountApplication Firestore write error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to persist bank account approval to database. Please try again.',
      };
    }

    // Update runtime cache only after Firestore write succeeds
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    // Record Admin Audit Log
    const auditId = `aud_${Date.now()}_approve_bank_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_APPROVE_BANK_ACCOUNT',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: `Approved bank account ${updatedApp.bankName} (${updatedApp.maskedAccountNumber})`,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    // Create deterministic Notification for customer
    await persistCustomerNotification({
      id: `notif_bnk_app_${applicationId}`,
      userId: updatedApp.userId,
      title: 'Bank Account Details Approved',
      message: 'Your bank details have been approved. Complete the next step to activate your bank account.',
      type: 'SECURITY',
      severity: 'success',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK_ACTIVATION',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_LINK_APPROVED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Linking Application',
        status: 'approved',
        bankName: updatedApp.bankName,
        bankAccountMasked: updatedApp.maskedAccountNumber,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[approveBankAccountApplication Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to approve bank account application.' };
  }
}

export async function rejectBankAccountApplication(
  adminId: string,
  applicationId: string,
  reason?: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: bank account rejection could not be saved.',
      };
    }

    let existingApp: LinkedBankAccountApplication | null = null;
    const nowIso = new Date().toISOString();

    try {
      const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);
      const snap = await docRef.get();
      if (snap.exists) {
        existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };
      }
    } catch (fsErr: any) {
      console.error('[rejectBankAccountApplication Firestore read error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to load bank account application from database.',
      };
    }

    if (!existingApp) {
      return { success: false, statusCode: 404, error: 'Bank account application not found.' };
    }

    const updatedApp: LinkedBankAccountApplication = {
      ...existingApp,
      status: 'rejected',
      activationStatus: 'REJECTED',
      rejectedAt: nowIso,
      rejectedBy: adminId,
      rejectionReason: reason?.trim() || 'Information could not be verified.',
    };

    // Persist permanently in Firestore; never report success if write fails
    try {
      await adminFirestore.collection('bank_account_applications').doc(applicationId).set(updatedApp, { merge: true });
    } catch (fsErr: any) {
      console.error('[rejectBankAccountApplication Firestore write error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to persist bank account rejection to database. Please try again.',
      };
    }

    // Update runtime cache only after Firestore write succeeds
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    // Record Admin Audit Log
    const auditId = `aud_${Date.now()}_reject_bank_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_REJECT_BANK_ACCOUNT',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: updatedApp.rejectionReason || 'Application rejected during verification.',
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    // Create deterministic Notification for customer
    await persistCustomerNotification({
      id: `notif_bnk_rej_${applicationId}`,
      userId: updatedApp.userId,
      title: 'Bank Account Application Update',
      message: `Your ${updatedApp.bankName} (${updatedApp.maskedAccountNumber}) linking request was rejected. ${updatedApp.rejectionReason ? 'Reason: ' + updatedApp.rejectionReason : 'Please check and submit valid banking details.'}`,
      type: 'SECURITY',
      severity: 'warning',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_LINK_REJECTED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Linking Application',
        status: 'rejected',
        bankName: updatedApp.bankName,
        reason: updatedApp.rejectionReason,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[rejectBankAccountApplication Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to reject bank account application.' };
  }
}

export async function cancelBankAccountApplication(
  userId: string,
  applicationId: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string }> {
  try {
    let existingApp: LinkedBankAccountApplication | null = null;
    const nowIso = new Date().toISOString();

    if (isFirebaseAdminConfigured()) {
      try {
        const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);
        const snap = await docRef.get();
        if (snap.exists) {
          existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };
        }
      } catch (fsErr: any) {
        console.warn('[cancelBankAccountApplication Firestore read note]:', fsErr?.message || fsErr);
      }
    }

    if (!existingApp) {
      existingApp = db.bankAccountApplications.get(applicationId) || null;
    }

    if (!existingApp) {
      return { success: false, error: 'Bank account application not found.' };
    }

    if (existingApp.userId !== userId) {
      return { success: false, error: 'Unauthorized to cancel this bank account application.' };
    }

    if (existingApp.status !== 'pending') {
      return { success: false, error: 'Only pending bank account applications can be cancelled.' };
    }

    const updatedApp: LinkedBankAccountApplication = {
      ...existingApp,
      status: 'cancelled',
      cancelledAt: nowIso,
    };

    if (!isFirebaseAdminConfigured()) {
      return { success: false, error: 'Database service unavailable: cannot cancel bank account application.' };
    }

    try {
      await adminFirestore.collection('bank_account_applications').doc(applicationId).set(updatedApp, { merge: true });
    } catch (fsErr: any) {
      console.error('[cancelBankAccountApplication Firestore write error]:', fsErr?.message || fsErr);
      return { success: false, error: 'Failed to cancel bank account application in database. Please try again.' };
    }

    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    await persistCustomerNotification({
      id: `notif_bnk_can_${applicationId}`,
      userId: updatedApp.userId,
      title: 'Bank Account Application Cancelled',
      message: `Your pending ${updatedApp.bankName} (${updatedApp.maskedAccountNumber}) linking application has been cancelled.`,
      type: 'SECURITY',
      severity: 'info',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_LINK_CANCELLED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Linking Application',
        status: 'cancelled',
        bankName: updatedApp.bankName,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[cancelBankAccountApplication Error]:', err);
    return { success: false, error: err?.message || 'Failed to cancel bank account application.' };
  }
}

export async function adminCancelBankAccount(
  adminId: string,
  applicationId: string,
  reason?: string,
  expectedUserId?: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: linked bank account cancellation could not be saved.',
      };
    }

    const nowIso = new Date().toISOString();
    const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : 'Cancelled by administrator';
    const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);

    const txResult = await adminFirestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, statusCode: 404, error: 'Bank account record not found.' };
      }

      const existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };

      if (expectedUserId && existingApp.userId !== expectedUserId) {
        return { ok: false as const, statusCode: 400, error: 'Customer mismatch on bank account cancellation request.' };
      }

      if (existingApp.status === 'cancelled' || existingApp.activationStatus === 'CANCELLED') {
        return { ok: false as const, statusCode: 400, error: 'This linked bank account is already cancelled.' };
      }

      if (existingApp.status === 'rejected') {
        return { ok: false as const, statusCode: 400, error: 'Rejected bank account applications cannot be cancelled.' };
      }

      if (
        existingApp.status !== 'approved' &&
        existingApp.status !== 'activated' &&
        existingApp.activationStatus !== 'ACTIVATED'
      ) {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'Only approved or activated linked bank accounts can be cancelled from this control.',
        };
      }

      const updatedApp: LinkedBankAccountApplication = {
        ...existingApp,
        status: 'cancelled',
        activationStatus: 'CANCELLED',
        cancelledAt: nowIso,
        cancelledBy: adminId,
        cancellationReason: cleanReason,
      };

      tx.set(docRef, updatedApp, { merge: true });
      return { ok: true as const, application: updatedApp };
    });

    if (!txResult.ok) {
      return { success: false, statusCode: txResult.statusCode, error: txResult.error };
    }

    const updatedApp = txResult.application;
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    const auditId = `aud_${Date.now()}_cancel_bank_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_CANCEL_BANK_ACCOUNT',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: `Cancelled linked bank account ${updatedApp.bankName} (${updatedApp.maskedAccountNumber}). Reason: ${cleanReason}`,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    await persistCustomerNotification({
      id: `notif_bnk_adm_can_${applicationId}_${Date.now()}`,
      userId: updatedApp.userId,
      title: 'Linked Bank Account Cancelled',
      message:
        'Your linked bank account has been cancelled and is no longer available for withdrawals. You can submit a new bank account linking request if you wish to link an account again.',
      type: 'SECURITY',
      severity: 'warning',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'LINKED_BANK_CANCELLED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Linked Bank Account',
        status: 'cancelled',
        bankName: updatedApp.bankName,
        bankAccountMasked: updatedApp.maskedAccountNumber,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[adminCancelBankAccount Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to cancel linked bank account.' };
  }
}

export async function getBankVerificationRequestsAdmin(
  deps?: ServerTransactionDeps
): Promise<LinkedBankAccountApplication[]> {
  const configured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
  if (!configured && !deps?.firestore) {
    throw Object.assign(
      new Error('Database service unavailable: cannot retrieve bank verification requests.'),
      { statusCode: 503, errorCode: 'DATABASE_UNCONFIGURED' }
    );
  }

  const fs = deps?.firestore || adminFirestore;
  try {
    const allApplications = await readAllBankAccountApplicationsShared(fs);
    const list = allApplications.filter((app) => {
      if (app.status === 'cancelled' || app.activationStatus === 'CANCELLED') {
        return false;
      }
      const submittedRef = String(app.verificationReference || app.verificationCode || '').trim();
      const hasSubmittedRef = Boolean(submittedRef || app.verificationCodeStatus);
      const hasValidStage1 = app.status === 'approved' || app.status === 'activated' || app.activationStatus === 'ACTIVATED';
      return hasValidStage1 && hasSubmittedRef;
    });
    list.sort(
      (a, b) =>
        toTimestampMs(b.verificationSubmittedAt || b.submittedAt) -
        toTimestampMs(a.verificationSubmittedAt || a.submittedAt)
    );
    return list;
  } catch (fsErr: any) {
    console.error('[getBankVerificationRequestsAdmin] Firestore read failed:', fsErr?.code || '', fsErr?.message || fsErr);
    throw buildClassifiedAdminReadError('bank verification requests', fsErr);
  }
}

export async function completeBankVerification(
  userId: string,
  applicationId: string,
  params: {
    submittedReference?: string;
    verificationCode?: string;
    verificationReference?: string;
    verificationProvider?: string;
  }
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return { success: false, statusCode: 503, error: 'Database service unavailable: cannot save verification reference.' };
    }

    const rawReference =
      params.submittedReference !== undefined
        ? params.submittedReference
        : params.verificationCode !== undefined
        ? params.verificationCode
        : params.verificationReference;
    const cleanReference = String(rawReference || '').trim();

    if (!cleanReference) {
      return { success: false, statusCode: 400, error: 'Please enter your verification reference.' };
    }
    if (cleanReference.length > 120) {
      return { success: false, statusCode: 400, error: 'Verification reference must not exceed 120 characters.' };
    }

    const nowIso = new Date().toISOString();
    const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);

    const txResult = await adminFirestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, statusCode: 404, error: 'Bank account application not found.' };
      }

      const existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };
      if (existingApp.userId !== userId) {
        return { ok: false as const, statusCode: 403, error: 'Unauthorized to verify this bank account.' };
      }

      if (existingApp.status === 'cancelled' || existingApp.activationStatus === 'CANCELLED') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'This bank account has been cancelled and can no longer be activated. Please submit a new bank account linking request.',
        };
      }

      if (existingApp.status === 'activated' || existingApp.activationStatus === 'ACTIVATED') {
        return { ok: false as const, statusCode: 400, error: 'This bank account is already activated.' };
      }

      if (existingApp.status !== 'approved') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'Bank account details must be approved before submitting a verification reference.',
        };
      }

      if (existingApp.verificationCodeStatus === 'PENDING' && (existingApp.verificationCode || existingApp.verificationReference)) {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'A verification reference has already been submitted and is currently awaiting a decision.',
        };
      }

      const verificationProvider = params.verificationProvider || existingApp.verificationProvider || 'Customer Verification Reference';
      const existingHistory = Array.isArray(existingApp.verificationHistory) ? [...existingApp.verificationHistory] : [];

      const updatedApp: LinkedBankAccountApplication = {
        ...existingApp,
        status: 'approved',
        activationStatus: 'PENDING_VERIFICATION',
        verificationProvider,
        verificationReference: cleanReference,
        verificationCode: cleanReference,
        verificationCodeStatus: 'PENDING',
        verificationSubmittedAt: nowIso,
        verificationRejectionReason: '',
        ...(existingHistory.length > 0 ? { verificationHistory: existingHistory } : {}),
      };

      tx.set(docRef, updatedApp, { merge: true });
      return { ok: true as const, application: updatedApp };
    });

    if (!txResult.ok) {
      return { success: false, statusCode: txResult.statusCode, error: txResult.error };
    }

    const updatedApp = txResult.application;
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    const auditId = `aud_${Date.now()}_sub_bank_vrf_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId: userId,
      adminName: updatedApp.customerName,
      action: 'CUSTOMER_SUBMIT_BANK_VERIFICATION',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: `Submitted verification reference "${cleanReference}" for ${updatedApp.bankName} (${updatedApp.maskedAccountNumber})`,
      timestamp: nowIso,
      ipAddress: 'Customer Portal',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    // Customer notification (no internal/administrative terminology)
    await persistCustomerNotification({
      id: `notif_bnk_vrf_sub_${applicationId}_${Date.now()}`,
      userId: updatedApp.userId,
      title: 'Verification Reference Submitted',
      message: `Your verification reference for ${updatedApp.bankName} (${updatedApp.maskedAccountNumber}) has been submitted successfully and is awaiting a decision.`,
      type: 'SECURITY',
      severity: 'info',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK_ACTIVATION',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_VERIFICATION_SUBMITTED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Account Activation',
        status: 'pending',
        bankName: updatedApp.bankName,
        bankAccountMasked: updatedApp.maskedAccountNumber,
        referenceNumber: cleanReference,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[completeBankVerification Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to submit verification reference.' };
  }
}

export async function approveBankVerificationCode(
  adminId: string,
  applicationId: string,
  expectedUserId?: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: bank verification approval could not be saved.',
      };
    }

    const nowIso = new Date().toISOString();
    const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);

    const txResult = await adminFirestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, statusCode: 404, error: 'Bank account application not found.' };
      }

      const existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };

      if (expectedUserId && existingApp.userId !== expectedUserId) {
        return { ok: false as const, statusCode: 400, error: 'Customer mismatch on bank verification request.' };
      }

      if (existingApp.status === 'cancelled' || existingApp.activationStatus === 'CANCELLED') {
        return { ok: false as const, statusCode: 400, error: 'Cannot approve verification on a cancelled bank account.' };
      }

      if (
        existingApp.status === 'activated' ||
        existingApp.activationStatus === 'ACTIVATED' ||
        existingApp.verificationCodeStatus === 'APPROVED'
      ) {
        return { ok: false as const, statusCode: 400, error: 'This bank account is already activated.' };
      }

      if (existingApp.status !== 'approved') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'Bank account linking must be approved before approving its verification reference.',
        };
      }

      const submittedRef = String(existingApp.verificationCode || existingApp.verificationReference || '').trim();
      if (!submittedRef) {
        return { ok: false as const, statusCode: 400, error: 'No verification reference has been submitted by the customer yet.' };
      }

      const normalizedCodeStatus = String(existingApp.verificationCodeStatus || '').trim().toUpperCase();
      if (normalizedCodeStatus === 'REJECTED' || existingApp.activationStatus === 'REJECTED') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'This verification reference was previously rejected. Wait for the customer to submit a new reference.',
        };
      }

      if (normalizedCodeStatus && normalizedCodeStatus !== 'PENDING') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'Verification reference is not in a pending review state.',
        };
      }

      const history = Array.isArray(existingApp.verificationHistory) ? [...existingApp.verificationHistory] : [];
      history.push({
        reference: submittedRef,
        submittedAt: existingApp.verificationSubmittedAt || existingApp.submittedAt || nowIso,
        decision: 'APPROVED',
        decidedAt: nowIso,
        decidedBy: adminId,
      });

      const updatedApp: LinkedBankAccountApplication = {
        ...existingApp,
        status: 'activated',
        activationStatus: 'ACTIVATED',
        verificationCodeStatus: 'APPROVED',
        verificationReference: submittedRef,
        verificationCode: submittedRef,
        verifiedAt: nowIso,
        verificationApprovedAt: nowIso,
        verificationApprovedBy: adminId,
        verificationRejectionReason: '',
        verificationHistory: history,
      };

      tx.set(docRef, updatedApp, { merge: true });
      return { ok: true as const, application: updatedApp, submittedRef };
    });

    if (!txResult.ok) {
      return { success: false, statusCode: txResult.statusCode, error: txResult.error };
    }

    const { application: updatedApp, submittedRef } = txResult;
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    const auditId = `aud_${Date.now()}_approve_bank_vrf_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_APPROVE_BANK_VERIFICATION',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: `Approved bank verification reference "${submittedRef}" for ${updatedApp.bankName} (${updatedApp.maskedAccountNumber})`,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    await persistCustomerNotification({
      id: `notif_bnk_act_${applicationId}_${Date.now()}`,
      userId: updatedApp.userId,
      title: 'Bank Account Activated',
      message: 'Your bank account has been successfully activated.',
      type: 'SECURITY',
      severity: 'success',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK_ACTIVATION',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_ACTIVATED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Account Activation',
        status: 'activated',
        bankName: updatedApp.bankName,
        bankAccountMasked: updatedApp.maskedAccountNumber,
        referenceNumber: submittedRef,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[approveBankVerificationCode Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to approve verification reference.' };
  }
}

export async function rejectBankVerificationCode(
  adminId: string,
  applicationId: string,
  reason?: string
): Promise<{ success: boolean; application?: LinkedBankAccountApplication; error?: string; statusCode?: number }> {
  try {
    if (!isFirebaseAdminConfigured()) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: bank verification rejection could not be saved.',
      };
    }

    const nowIso = new Date().toISOString();
    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason) {
      return {
        success: false,
        statusCode: 400,
        error: 'Please enter a rejection reason visible to the customer.',
      };
    }
    const rejectionText = trimmedReason;
    const docRef = adminFirestore.collection('bank_account_applications').doc(applicationId);

    const txResult = await adminFirestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists) {
        return { ok: false as const, statusCode: 404, error: 'Bank account application not found.' };
      }

      const existingApp = { ...(snap.data() as LinkedBankAccountApplication), id: snap.id };

      if (existingApp.status === 'cancelled' || existingApp.activationStatus === 'CANCELLED') {
        return { ok: false as const, statusCode: 400, error: 'Cannot reject verification on a cancelled bank account.' };
      }

      if (existingApp.status === 'activated' || existingApp.activationStatus === 'ACTIVATED') {
        return { ok: false as const, statusCode: 400, error: 'Cannot reject verification on an already activated bank account.' };
      }

      if (existingApp.status !== 'approved') {
        return { ok: false as const, statusCode: 400, error: 'Bank account must be in approved state to reject its verification reference.' };
      }

      const submittedRef = String(existingApp.verificationCode || existingApp.verificationReference || '').trim();
      if (!submittedRef) {
        return { ok: false as const, statusCode: 400, error: 'No verification reference has been submitted for review.' };
      }

      const normalizedCodeStatus = String(existingApp.verificationCodeStatus || '').trim().toUpperCase();
      if (normalizedCodeStatus === 'REJECTED' || existingApp.activationStatus === 'REJECTED') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'This verification reference has already been rejected. Wait for customer resubmission.',
        };
      }

      if (normalizedCodeStatus && normalizedCodeStatus !== 'PENDING') {
        return {
          ok: false as const,
          statusCode: 400,
          error: 'Only a pending verification submission can be rejected.',
        };
      }

      const history = Array.isArray(existingApp.verificationHistory) ? [...existingApp.verificationHistory] : [];
      history.push({
        reference: submittedRef,
        submittedAt: existingApp.verificationSubmittedAt || existingApp.submittedAt || nowIso,
        decision: 'REJECTED',
        decidedAt: nowIso,
        decidedBy: adminId,
        reason: rejectionText,
      });

      const updatedApp: LinkedBankAccountApplication = {
        ...existingApp,
        status: 'approved',
        activationStatus: 'REJECTED',
        verificationCodeStatus: 'REJECTED',
        verificationRejectionReason: rejectionText,
        lastVerificationRejectionReason: rejectionText,
        verificationRejectedAt: nowIso,
        verificationRejectedBy: adminId,
        verificationHistory: history,
      };

      tx.set(docRef, updatedApp, { merge: true });
      return { ok: true as const, application: updatedApp, submittedRef };
    });

    if (!txResult.ok) {
      return { success: false, statusCode: txResult.statusCode, error: txResult.error };
    }

    const { application: updatedApp } = txResult;
    db.bankAccountApplications.set(applicationId, updatedApp);
    invalidateAdminQueueReadCache('bank_account_applications');

    const auditId = `aud_${Date.now()}_reject_bank_vrf_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_REJECT_BANK_VERIFICATION',
      targetUserId: updatedApp.userId,
      targetAccountNumber: updatedApp.customerAccountNumber,
      amount: 0,
      reason: rejectionText,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    adminFirestore.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    await persistCustomerNotification({
      id: `notif_bnk_vrf_rej_${applicationId}_${Date.now()}`,
      userId: updatedApp.userId,
      title: 'Verification Reference Rejected',
      message: `Your verification reference for ${updatedApp.bankName} (${updatedApp.maskedAccountNumber}) was rejected. Reason: ${rejectionText}`,
      type: 'SECURITY',
      severity: 'warning',
      createdAt: nowIso,
      referenceId: applicationId,
      actionModal: 'withdraw',
      actionSection: 'BANK_ACTIVATION',
      actionRecordId: applicationId,
      metadata: {
        category: 'SECURITY',
        eventType: 'BANK_VERIFICATION_REJECTED',
        customerName: updatedApp.customerName,
        accountNumberMasked: maskAccountNumber(updatedApp.customerAccountNumber),
        requestType: 'Bank Account Activation',
        status: 'rejected',
        bankName: updatedApp.bankName,
        reason: rejectionText,
        date: nowIso,
      },
    });

    return { success: true, application: updatedApp };
  } catch (err: any) {
    console.error('[rejectBankVerificationCode Error]:', err);
    return { success: false, statusCode: 500, error: err?.message || 'Failed to reject verification reference.' };
  }
}

// ============================================================================
// DEBIT CARD ACTIVATION FOR WITHDRAWAL WORKFLOW
// ============================================================================

export interface SubmitCardActivationParams {
  userId: string;
  activationCode: string;
  cardBrand?: string;
  cardLast4?: string;
  customerName?: string;
  customerAccountNumber?: string;
  customerEmail?: string;
  requestId?: string;
}

export async function submitCardActivationRequest(
  params: SubmitCardActivationParams,
  deps?: ServerTransactionDeps
): Promise<{
  success: boolean;
  request?: CardActivationRequest;
  notificationWarning?: string;
  error?: string;
  statusCode?: number;
}> {
  try {
    const userId = String(params.userId || '').trim();
    const activationCode = String(params.activationCode || '').trim().toUpperCase();

    if (!userId) {
      return { success: false, statusCode: 401, error: 'Authentication required to activate card.' };
    }
    if (!activationCode || !/^[A-Z0-9][A-Z0-9\-_]{2,62}[A-Z0-9]$/.test(activationCode)) {
      return { success: false, statusCode: 400, error: 'Please enter a valid Monvera card activation code (at least 4 characters).' };
    }

    const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
    const fs = deps?.firestore || adminFirestore;
    if (!adminConfigured && !deps?.firestore) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: Card activation request could not be permanently saved.',
      };
    }

    const sanitizedRequestId =
      params.requestId && /^[a-zA-Z0-9_-]{8,80}$/.test(String(params.requestId).trim())
        ? String(params.requestId).trim()
        : null;
    const requestId = sanitizedRequestId || `act_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    // Idempotency check for network retry with the same requestId
    if (sanitizedRequestId) {
      try {
        const existingDoc = await fs.collection('card_activation_requests').doc(requestId).get();
        if (existingDoc.exists) {
          const existingReq = { ...(existingDoc.data() as CardActivationRequest), id: existingDoc.id };
          if (existingReq.userId !== userId) {
            return {
              success: false,
              statusCode: 409,
              error: 'Card activation reference conflict. Please submit again.',
            };
          }
          db.cardActivationRequests.set(requestId, existingReq);
          return {
            success: true,
            request: existingReq,
          };
        }
      } catch (idempErr: any) {
        console.error('[submitCardActivationRequest] Firestore idempotency check failed:', idempErr?.message || idempErr);
        return {
          success: false,
          statusCode: 503,
          error: 'Failed to verify card activation storage in database. Please try again.',
        };
      }
    }

    // Prevent duplicate pending or post-activation submissions
    const existingStatus = await getCustomerCardActivationStatus(userId, deps);
    const activatedReq = existingStatus.requests.find((r) => r.status === 'ACTIVATED');
    if (activatedReq) {
      return {
        success: false,
        statusCode: 400,
        error: 'Your debit card is already activated for withdrawals.',
        request: activatedReq,
      };
    }
    const pendingReq = existingStatus.requests.find((r) => r.status === 'PENDING');
    if (pendingReq) {
      return {
        success: false,
        statusCode: 400,
        error: 'You already have a pending card activation request under review.',
        request: pendingReq,
      };
    }

    const nowIso = new Date().toISOString();

    // Resolve customer info without letting stale memory records overwrite Firestore profile
    let customerName = (params.customerName || '').trim() || 'Monvera Client';
    let customerAccountNumber = (params.customerAccountNumber || '').trim() || 'Unavailable';
    let customerEmail: string | undefined = params.customerEmail?.trim() || undefined;
    let customerPhone: string | undefined;
    let foundFirestoreUser = false;

    try {
      const uSnap = await fs.collection('users').doc(userId).get();
      if (uSnap.exists) {
        foundFirestoreUser = true;
        const uData = uSnap.data() as any;
        customerName = `${uData.firstName || ''} ${uData.lastName || ''}`.trim() || uData.fullName || uData.kycFullName || customerName;
        customerAccountNumber = uData.permanentAccountNumber || uData.accountNumber || customerAccountNumber;
        if (uData.email) customerEmail = uData.email;
        if (uData.phone) customerPhone = uData.phone;
      }
    } catch (e) {
      console.warn('[submitCardActivationRequest] Error reading user doc:', e);
    }

    const memUser = db.users.get(userId);
    if (memUser) {
      if (!foundFirestoreUser || customerName === 'Monvera Client') {
        customerName = `${memUser.firstName || ''} ${memUser.lastName || ''}`.trim() || memUser.fullName || memUser.kycFullName || customerName;
      }
      if (!foundFirestoreUser || customerAccountNumber === 'Unavailable') {
        customerAccountNumber = memUser.permanentAccountNumber || customerAccountNumber;
      }
      if ((!foundFirestoreUser || !customerEmail) && memUser.email) {
        customerEmail = memUser.email;
      }
      if (!customerPhone && memUser.phone) {
        customerPhone = memUser.phone;
      }
    }

    const newRequest: CardActivationRequest = stripUndefinedFields({
      id: requestId,
      userId,
      customerName,
      customerAccountNumber,
      ...(customerEmail ? { customerEmail } : {}),
      activationCode,
      cardBrand: params.cardBrand || 'VISA',
      cardLast4: params.cardLast4 || 'Debit Card',
      status: 'PENDING',
      submittedAt: nowIso,
    });

    // Save permanently to Firestore; never report success if write fails
    try {
      await fs.collection('card_activation_requests').doc(requestId).set(newRequest);
    } catch (fsErr: any) {
      console.error('[submitCardActivationRequest] Firestore write failed:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to permanently save card activation request to database. Please try again.',
      };
    }

    // Update runtime cache only after Firestore persistence succeeds
    db.cardActivationRequests.set(requestId, newRequest);
    invalidateAdminQueueReadCache('card_activation_requests', fs);

    const notifId = `notif_card_act_sub_${requestId}`;
    const maskedAcc = maskAccountNumber(customerAccountNumber);
    const persistNotif = deps?.persistNotificationDetailed || persistCustomerNotificationDetailed;
    const dispatcher = deps?.notificationDispatcher || serverNotificationDispatcher;
    const notifWarnings: string[] = [];

    try {
      const notifRes = await persistNotif(
        {
          id: notifId,
          userId,
          title: 'Debit Card Activation Submitted',
          message: `Your debit card activation request (${activationCode}) has been submitted. Status: Pending verification.`,
          type: 'SECURITY',
          severity: 'info',
          createdAt: nowIso,
          referenceId: requestId,
          actionModal: 'withdraw',
          actionSection: 'ACTIVATION',
          actionRecordId: requestId,
          metadata: {
            category: 'SECURITY',
            eventType: 'CARD_ACTIVATION_SUBMITTED',
            customerName,
            accountNumberMasked: maskedAcc,
            requestType: 'Debit Card Activation',
            status: 'PENDING',
            cardBrand: newRequest.cardBrand,
            date: nowIso,
          },
        },
        { firestore: fs, isAdminConfigured: () => adminConfigured || Boolean(deps?.firestore) }
      );
      if (!notifRes.persistedToFirestore) {
        notifWarnings.push(notifRes.error || 'In-app notification persistence incomplete');
      }
    } catch (notifErr: any) {
      notifWarnings.push(notifErr?.message || String(notifErr));
    }

    try {
      await dispatcher.dispatch({
        transactionId: notifId,
        referenceNumber: requestId,
        eventKey: notifId,
        type: 'SECURITY',
        category: 'SECURITY',
        userId,
        title: 'Debit Card Activation Submitted',
        body: `Your Monvera debit card activation request has been submitted for verification. Ref: ${requestId}.`,
        direction: 'INFO',
        actionUrl: '/dashboard?view=cards&actionModal=withdraw&actionSection=ACTIVATION',
        actionModal: 'withdraw',
        actionSection: 'ACTIVATION',
        accountMasked: maskedAcc,
        recipientName: customerName,
        ...(customerEmail ? { recipientEmail: customerEmail } : {}),
        ...(customerPhone ? { recipientPhone: customerPhone } : {}),
      });
    } catch (pushErr: any) {
      notifWarnings.push(`push: ${pushErr?.message || String(pushErr)}`);
    }

    if (notifWarnings.length > 0) {
      console.warn(`[submitCardActivationRequest] Committed ${requestId}, notification warning:`, notifWarnings.join('; '));
    }

    return {
      success: true,
      request: newRequest,
      ...(notifWarnings.length > 0 ? { notificationWarning: notifWarnings.join('; ') } : {}),
    };
  } catch (err: any) {
    console.error('[submitCardActivationRequest Error]:', err);
    return {
      success: false,
      statusCode: err?.statusCode || 500,
      error: err?.message || 'Failed to submit card activation request.',
    };
  }
}

export async function getCustomerCardActivationStatus(
  userId: string,
  deps?: ServerTransactionDeps
): Promise<{
  success: boolean;
  latestRequest: CardActivationRequest | null;
  requests: CardActivationRequest[];
}> {
  const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
  const fs = deps?.firestore || adminFirestore;
  if (!adminConfigured && !deps?.firestore) {
    throw Object.assign(
      new Error('Database service unavailable: cannot retrieve card activation status.'),
      { statusCode: 503 }
    );
  }

  try {
    const snap = await fs
      .collection('card_activation_requests')
      .where('userId', '==', userId)
      .get();

    const list = snap.docs.map((doc) => ({ ...(doc.data() as CardActivationRequest), id: doc.id }));
    list.sort((a, b) => (new Date(b.submittedAt || 0).getTime() || 0) - (new Date(a.submittedAt || 0).getTime() || 0));

    return {
      success: true,
      latestRequest: list.length > 0 ? list[0] : null,
      requests: list,
    };
  } catch (fsErr: any) {
    console.error('[getCustomerCardActivationStatus] Firestore read failed:', fsErr?.message || fsErr);
    throw Object.assign(
      new Error('Database read error: unable to retrieve card activation status.'),
      { statusCode: 503 }
    );
  }
}

export async function getAllCardActivationRequestsAdmin(
  deps?: ServerTransactionDeps
): Promise<CardActivationRequest[]> {
  const configured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
  if (!configured && !deps?.firestore) {
    throw Object.assign(
      new Error('Database service unavailable: cannot retrieve card activation requests.'),
      { statusCode: 503, errorCode: 'DATABASE_UNCONFIGURED' }
    );
  }

  const fs = deps?.firestore || adminFirestore;
  const bucket = getAdminQueueReadBucket(fs);

  try {
    const now = Date.now();
    if (bucket.cardActRecent && now - bucket.cardActRecent.fetchedAt < ADMIN_QUEUE_COALESCE_TTL_MS) {
      return bucket.cardActRecent.data.map((item) => ({ ...item }));
    }
    if (bucket.cardActInflight) {
      const shared = await bucket.cardActInflight;
      return shared.map((item) => ({ ...item }));
    }

    const inflight = (async () => {
      const snap = await readWithTransientRetry(() =>
        fs.collection('card_activation_requests').get()
      );
      const list = snap.docs.map((doc) => ({
        ...((doc.data() || {}) as CardActivationRequest),
        id: doc.id,
      }));
      list.sort((a, b) => toTimestampMs(b.submittedAt) - toTimestampMs(a.submittedAt));
      bucket.cardActRecent = { data: list, fetchedAt: Date.now() };
      return list;
    })();

    bucket.cardActInflight = inflight;
    try {
      const result = await inflight;
      return result.map((item) => ({ ...item }));
    } finally {
      if (bucket.cardActInflight === inflight) {
        bucket.cardActInflight = undefined;
      }
    }
  } catch (fsErr: any) {
    console.error('[getAllCardActivationRequestsAdmin] Firestore read failed:', fsErr?.code || '', fsErr?.message || fsErr);
    throw buildClassifiedAdminReadError('card activation requests', fsErr);
  }
}

export async function approveCardActivationRequest(
  adminId: string,
  requestId: string,
  deps?: ServerTransactionDeps
): Promise<{
  success: boolean;
  request?: CardActivationRequest;
  notificationWarning?: string;
  error?: string;
  statusCode?: number;
}> {
  try {
    const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
    const fs = deps?.firestore || adminFirestore;
    if (!adminConfigured && !deps?.firestore) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: cannot approve card activation request.',
      };
    }

    let existingReq: CardActivationRequest | null = null;
    const nowIso = new Date().toISOString();

    try {
      const docRef = fs.collection('card_activation_requests').doc(requestId);
      const snap = await docRef.get();
      if (snap.exists) {
        existingReq = { ...(snap.data() as CardActivationRequest), id: snap.id };
      }
    } catch (fsErr: any) {
      console.error('[approveCardActivationRequest Firestore read error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to load card activation request from database.',
      };
    }

    if (!existingReq) {
      return { success: false, statusCode: 404, error: 'Card activation request not found.' };
    }

    if (existingReq.status === 'ACTIVATED') {
      return { success: false, statusCode: 400, error: 'This card activation request is already activated.' };
    }

    // Prevent activating a second request if customer already has an active request
    const customerStatus = await getCustomerCardActivationStatus(existingReq.userId, deps);
    const otherActivated = customerStatus.requests.find((r) => r.id !== requestId && r.status === 'ACTIVATED');
    if (otherActivated) {
      return { success: false, statusCode: 400, error: 'This customer already has an activated debit card request.' };
    }

    const baseReq: Record<string, any> = { ...existingReq };
    delete baseReq.rejectionReason;
    delete baseReq.rejectedAt;
    delete baseReq.rejectedBy;

    const updatedReq: CardActivationRequest = stripUndefinedFields({
      ...(baseReq as CardActivationRequest),
      status: 'ACTIVATED',
      approvedAt: nowIso,
      reviewedAt: nowIso,
      approvedBy: adminId,
      reviewedBy: adminId,
    });

    // Update in Firestore (full document replace clears prior rejection metadata if re-approved)
    try {
      await fs.collection('card_activation_requests').doc(requestId).set(updatedReq);
    } catch (fsErr: any) {
      console.error('[approveCardActivationRequest Firestore write error]:', fsErr?.message || fsErr);
      return { success: false, statusCode: 503, error: 'Failed to persist card activation approval to database.' };
    }

    // Update in memory only after Firestore write succeeds
    db.cardActivationRequests.set(requestId, updatedReq);
    invalidateAdminQueueReadCache('card_activation_requests', fs);

    // Record Admin Audit Log
    const auditId = `aud_${Date.now()}_approve_card_act_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_APPROVE_CARD_ACTIVATION',
      targetUserId: updatedReq.userId,
      targetAccountNumber: updatedReq.customerAccountNumber,
      amount: 0,
      reason: `Approved debit card activation for withdrawal (Code: ${updatedReq.activationCode})`,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    fs.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    let contactEmail: string | undefined = updatedReq.customerEmail;
    let contactPhone: string | undefined;
    try {
      const uSnap = await fs.collection('users').doc(updatedReq.userId).get();
      if (uSnap.exists) {
        const uData = uSnap.data() as any;
        if (!contactEmail && uData?.email) contactEmail = uData.email;
        if (uData?.phone) contactPhone = uData.phone;
      }
    } catch {}

    const notifId = `notif_card_act_app_${requestId}`;
    const maskedAcc = maskAccountNumber(updatedReq.customerAccountNumber);
    const persistNotif = deps?.persistNotificationDetailed || persistCustomerNotificationDetailed;
    const dispatcher = deps?.notificationDispatcher || serverNotificationDispatcher;
    const notifWarnings: string[] = [];

    try {
      const notifRes = await persistNotif(
        {
          id: notifId,
          userId: updatedReq.userId,
          title: 'Debit Card Activated for Withdrawal',
          message: 'Your debit card activation request has been approved and is now Activated for instant withdrawals.',
          type: 'SECURITY',
          severity: 'success',
          createdAt: nowIso,
          referenceId: requestId,
          actionModal: 'withdraw',
          actionSection: 'ACTIVATION',
          actionRecordId: requestId,
          metadata: {
            category: 'SECURITY',
            eventType: 'CARD_ACTIVATION_APPROVED',
            customerName: updatedReq.customerName,
            accountNumberMasked: maskedAcc,
            requestType: 'Debit Card Activation',
            status: 'ACTIVATED',
            cardBrand: updatedReq.cardBrand,
            date: nowIso,
          },
        },
        { firestore: fs, isAdminConfigured: () => adminConfigured || Boolean(deps?.firestore) }
      );
      if (!notifRes.persistedToFirestore) {
        notifWarnings.push(notifRes.error || 'In-app notification persistence incomplete');
      }
    } catch (notifErr: any) {
      notifWarnings.push(notifErr?.message || String(notifErr));
    }

    try {
      await dispatcher.dispatch({
        transactionId: notifId,
        referenceNumber: requestId,
        eventKey: notifId,
        type: 'SECURITY',
        category: 'SECURITY',
        userId: updatedReq.userId,
        title: 'Debit Card Activated for Withdrawal',
        body: 'Your debit card activation request has been approved and is now Activated for instant withdrawals.',
        direction: 'INFO',
        actionUrl: '/dashboard?view=cards&actionModal=withdraw&actionSection=ACTIVATION',
        actionModal: 'withdraw',
        actionSection: 'ACTIVATION',
        accountMasked: maskedAcc,
        recipientName: updatedReq.customerName,
        ...(contactEmail ? { recipientEmail: contactEmail } : {}),
        ...(contactPhone ? { recipientPhone: contactPhone } : {}),
      });
    } catch (pushErr: any) {
      notifWarnings.push(`push: ${pushErr?.message || String(pushErr)}`);
    }

    if (notifWarnings.length > 0) {
      console.warn(`[approveCardActivationRequest] Approved ${requestId}, notification warning:`, notifWarnings.join('; '));
    }

    return {
      success: true,
      request: updatedReq,
      ...(notifWarnings.length > 0 ? { notificationWarning: notifWarnings.join('; ') } : {}),
    };
  } catch (err: any) {
    console.error('[approveCardActivationRequest Error]:', err);
    return {
      success: false,
      statusCode: err?.statusCode || 500,
      error: err?.message || 'Failed to approve card activation request.',
    };
  }
}

export async function rejectCardActivationRequest(
  adminId: string,
  requestId: string,
  reason?: string,
  deps?: ServerTransactionDeps
): Promise<{
  success: boolean;
  request?: CardActivationRequest;
  notificationWarning?: string;
  error?: string;
  statusCode?: number;
}> {
  try {
    const adminConfigured = deps?.isAdminConfigured ? deps.isAdminConfigured() : isFirebaseAdminConfigured();
    const fs = deps?.firestore || adminFirestore;
    if (!adminConfigured && !deps?.firestore) {
      return {
        success: false,
        statusCode: 503,
        error: 'Database service unavailable: cannot reject card activation request.',
      };
    }

    let existingReq: CardActivationRequest | null = null;
    const nowIso = new Date().toISOString();

    try {
      const docRef = fs.collection('card_activation_requests').doc(requestId);
      const snap = await docRef.get();
      if (snap.exists) {
        existingReq = { ...(snap.data() as CardActivationRequest), id: snap.id };
      }
    } catch (fsErr: any) {
      console.error('[rejectCardActivationRequest Firestore read error]:', fsErr?.message || fsErr);
      return {
        success: false,
        statusCode: 503,
        error: 'Failed to load card activation request from database.',
      };
    }

    if (!existingReq) {
      return { success: false, statusCode: 404, error: 'Card activation request not found.' };
    }

    if (existingReq.status === 'ACTIVATED') {
      return { success: false, statusCode: 400, error: 'Cannot reject a card activation request that is already activated.' };
    }

    if (existingReq.status === 'REJECTED') {
      return { success: false, statusCode: 400, error: 'This card activation request has already been rejected.' };
    }

    const rejectionReason = reason?.trim() || 'Activation code could not be verified by compliance.';

    const updatedReq: CardActivationRequest = stripUndefinedFields({
      ...existingReq,
      status: 'REJECTED',
      rejectionReason,
      rejectedAt: nowIso,
      reviewedAt: nowIso,
      rejectedBy: adminId,
      reviewedBy: adminId,
    });

    // Update in Firestore; never report success if write fails
    try {
      await fs.collection('card_activation_requests').doc(requestId).set(updatedReq, { merge: true });
    } catch (fsErr: any) {
      console.error('[rejectCardActivationRequest Firestore write error]:', fsErr?.message || fsErr);
      return { success: false, statusCode: 503, error: 'Failed to persist card activation rejection to database.' };
    }

    // Update in memory only after Firestore write succeeds
    db.cardActivationRequests.set(requestId, updatedReq);
    invalidateAdminQueueReadCache('card_activation_requests', fs);

    // Record Admin Audit Log
    const auditId = `aud_${Date.now()}_reject_card_act_${Math.random().toString(36).substring(2, 6)}`;
    const auditEntry = {
      id: auditId,
      adminId,
      adminName: 'Bennett Johnson',
      action: 'ADMIN_REJECT_CARD_ACTIVATION',
      targetUserId: updatedReq.userId,
      targetAccountNumber: updatedReq.customerAccountNumber,
      amount: 0,
      reason: `Rejected debit card activation: ${rejectionReason}`,
      timestamp: nowIso,
      ipAddress: '127.0.0.1 (Admin Console)',
      result: 'SUCCESS' as const,
    };
    db.auditLogs.unshift(auditEntry);
    fs.collection('audit_logs').doc(auditId).set(auditEntry).catch(() => {});

    let contactEmail: string | undefined = updatedReq.customerEmail;
    let contactPhone: string | undefined;
    try {
      const uSnap = await fs.collection('users').doc(updatedReq.userId).get();
      if (uSnap.exists) {
        const uData = uSnap.data() as any;
        if (!contactEmail && uData?.email) contactEmail = uData.email;
        if (uData?.phone) contactPhone = uData.phone;
      }
    } catch {}

    const notifId = `notif_card_act_rej_${requestId}`;
    const maskedAcc = maskAccountNumber(updatedReq.customerAccountNumber);
    const persistNotif = deps?.persistNotificationDetailed || persistCustomerNotificationDetailed;
    const dispatcher = deps?.notificationDispatcher || serverNotificationDispatcher;
    const notifWarnings: string[] = [];

    try {
      const notifRes = await persistNotif(
        {
          id: notifId,
          userId: updatedReq.userId,
          title: 'Debit Card Activation Rejected',
          message: `Your debit card activation request was rejected. Reason: ${rejectionReason}`,
          type: 'SECURITY',
          severity: 'warning',
          createdAt: nowIso,
          referenceId: requestId,
          actionModal: 'withdraw',
          actionSection: 'ACTIVATION',
          actionRecordId: requestId,
          metadata: {
            category: 'SECURITY',
            eventType: 'CARD_ACTIVATION_REJECTED',
            customerName: updatedReq.customerName,
            accountNumberMasked: maskedAcc,
            requestType: 'Debit Card Activation',
            status: 'REJECTED',
            reason: rejectionReason,
            cardBrand: updatedReq.cardBrand,
            date: nowIso,
          },
        },
        { firestore: fs, isAdminConfigured: () => adminConfigured || Boolean(deps?.firestore) }
      );
      if (!notifRes.persistedToFirestore) {
        notifWarnings.push(notifRes.error || 'In-app notification persistence incomplete');
      }
    } catch (notifErr: any) {
      notifWarnings.push(notifErr?.message || String(notifErr));
    }

    try {
      await dispatcher.dispatch({
        transactionId: notifId,
        referenceNumber: requestId,
        eventKey: notifId,
        type: 'SECURITY',
        category: 'SECURITY',
        userId: updatedReq.userId,
        title: 'Debit Card Activation Rejected',
        body: `Your debit card activation request was rejected. Reason: ${rejectionReason}`,
        direction: 'INFO',
        actionUrl: '/dashboard?view=cards&actionModal=withdraw&actionSection=ACTIVATION',
        actionModal: 'withdraw',
        actionSection: 'ACTIVATION',
        accountMasked: maskedAcc,
        recipientName: updatedReq.customerName,
        ...(contactEmail ? { recipientEmail: contactEmail } : {}),
        ...(contactPhone ? { recipientPhone: contactPhone } : {}),
      });
    } catch (pushErr: any) {
      notifWarnings.push(`push: ${pushErr?.message || String(pushErr)}`);
    }

    if (notifWarnings.length > 0) {
      console.warn(`[rejectCardActivationRequest] Rejected ${requestId}, notification warning:`, notifWarnings.join('; '));
    }

    return {
      success: true,
      request: updatedReq,
      ...(notifWarnings.length > 0 ? { notificationWarning: notifWarnings.join('; ') } : {}),
    };
  } catch (err: any) {
    console.error('[rejectCardActivationRequest Error]:', err);
    return {
      success: false,
      statusCode: err?.statusCode || 500,
      error: err?.message || 'Failed to reject card activation request.',
    };
  }
}
