import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, isFirebaseAdminConfigured } from './firebaseAdmin';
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
  type GrantAdminSummaryCounts,
  type CreateGrantApplicationPayload,
  type AdminGrantReviewPayload,
  type AdminGrantPaymentStatusPayload,
} from '../src/types/grant';
import type { BankAccount, BalanceMetrics, Transaction } from '../src/types';

export const GRANT_COLLECTION = 'grant_applications';
export const GRANT_ACTIVE_LOCKS_COLLECTION = 'grant_active_locks';
export const GRANT_RESERVES_COLLECTION = 'grant_funding_reserves';
export const GRANT_LEDGER_COLLECTION = 'grant_ledger_entries';
export const ADMIN_AUDIT_LOGS_COLLECTION = 'admin_audit_logs';
export const DEFAULT_GRANT_RESERVE_ID = 'christmas_new_year_2026';

export interface GrantServiceError extends Error {
  statusCode: number;
  errorCode: string;
}

function makeGrantError(message: string, statusCode: number, errorCode: string): GrantServiceError {
  return Object.assign(new Error(message), { statusCode, errorCode });
}

export interface GrantServiceDeps {
  firestore?: Firestore;
  isAdminConfigured?: () => boolean;
  now?: () => Date;
  persistNotification?: typeof persistCustomerNotification;
  persistNotificationDetailed?: typeof persistCustomerNotificationDetailed;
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

async function dispatchGrantLifecycleNotification(
  input: PersistNotificationInput,
  deps?: GrantServiceDeps,
  context: string = 'GrantLifecycle'
): Promise<{ persistedToFirestore: boolean; error?: string }> {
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

export function toAdminGrantView(record: StoredGrantApplicationRecord): GrantApplicationAdminView {
  return {
    ...toCustomerGrantView(record),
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

    if (lockSnap.exists) {
      const lockData = lockSnap.data() || {};
      if (lockData.active === true) {
        throw makeGrantError(
          `You already have an active grant application (${lockData.referenceNumber || lockData.activeGrantId || 'in review'}). Multiple simultaneous active applications are not permitted.`,
          409,
          'DUPLICATE_ACTIVE_APPLICATION'
        );
      }
      if (lockData.hasPaidGrant === true) {
        throw makeGrantError(
          'A grant disbursement has already been paid for your account under this programme.',
          409,
          'PROGRAMME_GRANT_ALREADY_PAID'
        );
      }
    }

    for (const docSnap of existingAppsSnap.docs) {
      const existing = docSnap.data() as StoredGrantApplicationRecord;
      const st = normalizeStatus(existing.status);
      if (st === 'PENDING_REVIEW' || st === 'UNDER_REVIEW' || st === 'APPROVED' || st === 'PAYMENT_PROCESSING') {
        throw makeGrantError(
          `You already have an active grant application (${existing.referenceNumber}). Multiple active applications are not permitted.`,
          409,
          'DUPLICATE_ACTIVE_APPLICATION'
        );
      }
      if (st === 'PAID') {
        throw makeGrantError(
          `A grant application (${existing.referenceNumber}) has already been paid for your account under this programme.`,
          409,
          'PROGRAMME_GRANT_ALREADY_PAID'
        );
      }
    }

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const permanentAccountNumber =
      sanitizeAccountNumber(userData.permanentAccountNumber || userData.accountNumber) || '1000000000';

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
            title: 'Grant Application Submitted — Monvera',
            body: `Your Monvera Grant application (${referenceNumber}) for $${validated.requestedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD has been received and is pending review.`,
            description: `Monvera Grant Application Submitted (${referenceNumber})`,
            direction: 'INFO',
            actionUrl: '/dashboard?view=grants',
            amount: validated.requestedAmount,
            currency: 'USD',
            recipientName: validated.fullLegalName,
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
      title: 'Grant Application Submitted',
      message: `Your Monvera Christmas & New Year Grant application (${createdRecord.referenceNumber}) requesting $${createdRecord.requestedAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} USD has been received and is now pending review.`,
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
        currency: 'USD',
        status: 'PENDING_REVIEW',
        referenceNumber: createdRecord.referenceNumber,
        date: nowIso,
      },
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

export async function getGrantFundingReserveSummary(
  deps?: GrantServiceDeps
): Promise<GrantFundingReserveSummary> {
  const fs = getFirestoreInstance(deps);
  const snap = await fs.collection(GRANT_RESERVES_COLLECTION).doc(DEFAULT_GRANT_RESERVE_ID).get();
  if (!snap.exists) {
    return {
      reserveId: DEFAULT_GRANT_RESERVE_ID,
      fundingAuthorized: false,
      verifiedFundingSource: null,
      availableBalance: 0,
      currency: 'USD',
      updatedAt: null,
    };
  }
  const data = snap.data() || {};
  const balance = Number(data.availableBalance ?? 0);
  return {
    reserveId: snap.id,
    fundingAuthorized: Boolean(data.fundingAuthorized === true),
    verifiedFundingSource:
      typeof data.verifiedFundingSource === 'string' && data.verifiedFundingSource.trim()
        ? data.verifiedFundingSource.trim()
        : null,
    availableBalance: Number.isFinite(balance) && balance > 0 ? roundUsd(balance) : 0,
    currency: 'USD',
    updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : null,
  };
}

export async function listAdminGrantApplications(
  deps?: GrantServiceDeps
): Promise<{
  applications: GrantApplicationAdminView[];
  summary: GrantAdminSummaryCounts;
  fundingReserve: GrantFundingReserveSummary;
}> {
  const fs = getFirestoreInstance(deps);
  const [snap, fundingReserve] = await Promise.all([
    fs.collection(GRANT_COLLECTION).get(),
    getGrantFundingReserveSummary(deps),
  ]);

  const applications = snap.docs
    .map((d) => toAdminGrantView({ ...(d.data() as StoredGrantApplicationRecord), id: d.id }))
    .sort((a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime());

  return {
    applications,
    summary: computeAdminSummaryCounts(applications),
    fundingReserve,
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

    // Approve (validate bounds <= requestedAmount, verify funding reserve, credit atomically & idempotently if authorized)
    const finalApprovedAmount = validatedApprovedAmount!;
    if (finalApprovedAmount > existing.requestedAmount) {
      throw makeGrantError(
        `Final approved amount ($${finalApprovedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })}) cannot exceed the applicant's requested amount ($${existing.requestedAmount.toLocaleString('en-US', {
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

    const userRef = fs.collection('users').doc(existing.userId);
    const accRef = fs.collection('accounts').doc(existing.userId);
    const txRef = fs.collection('transactions').doc(deterministicTxId);
    const ledgerRef = fs.collection(GRANT_LEDGER_COLLECTION).doc(ledgerId);

    const [reserveSnap, userSnap, accSnap, txSnap] = await Promise.all([
      transaction.get(reserveRef),
      transaction.get(userRef),
      transaction.get(accRef),
      transaction.get(txRef),
    ]);

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const resolvedPan =
      sanitizeAccountNumber(
        userData.permanentAccountNumber || userData.accountNumber || existing.permanentAccountNumber
      ) || '1000000000';

    const uidAccData = accSnap.exists ? accSnap.data()! : null;

    // Exactly-once credit protection check (before status checks if repeated retry hits)
    const accAlreadyCredited =
      accSnap.exists &&
      Array.isArray(uidAccData?.creditedGrants) &&
      uidAccData!.creditedGrants.includes(existing.id);

    if (existing.credited || existing.creditedTransactionId || accAlreadyCredited || txSnap.exists) {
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

    // If funding source is NOT verified/authorized/sufficient, record APPROVED safely without creating money
    if (!fundingCheck.ok) {
      const reducedNotice =
        finalApprovedAmount < existing.requestedAmount
          ? ` The final approved amount ($${finalApprovedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD) is lower than your requested amount ($${existing.requestedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD).`
          : '';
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
              body: `Your Monvera Grant application (${existing.referenceNumber}) has been approved for $${finalApprovedAmount.toLocaleString('en-US', {
                minimumFractionDigits: 2,
              })} USD.${reducedNotice} Disbursement is pending verified funding authorization.`,
              description: `Monvera Grant Approved (${existing.referenceNumber})`,
              direction: 'INFO',
              actionUrl: '/dashboard?view=grants',
              amount: finalApprovedAmount,
              currency: 'USD',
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

      const heldAuditEntries: GrantAuditEntry[] = [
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
        {
          action: 'DISBURSEMENT_HELD_UNFUNDED',
          actorUid: adminUid,
          actorRole: 'system',
          timestamp: nowIso,
          details: fundingCheck.reason,
        },
      ];

      const approvedAwaitingFunding: StoredGrantApplicationRecord = {
        ...existing,
        status: 'APPROVED',
        approvedAmount: finalApprovedAmount,
        paymentStatus: 'AWAITING_FUNDING',
        credited: false,
        creditHoldReason: fundingCheck.reason || 'Authorized grant funding pending confirmation.',
        fundingReserveId: DEFAULT_GRANT_RESERVE_ID,
        reviewNotes: reviewNotes || existing.reviewNotes || null,
        reviewedByUid: adminUid,
        reviewedByEmail: adminEmail || null,
        reviewedAt: nowIso,
        approvedAt: nowIso,
        updatedAt: nowIso,
        auditTrail: [
          ...existingAudit,
          ...heldAuditEntries,
        ],
      };

      transaction.set(grantRef, approvedAwaitingFunding, { merge: true });
      transaction.set(lockRef, { status: 'APPROVED', active: true, updatedAt: nowIso }, { merge: true });
      writeCentralAdminAuditEntriesInTransaction(transaction, fs, {
        grantId: existing.id,
        grantReferenceNumber: existing.referenceNumber,
        programmeId: existing.programmeId,
        targetUserId: existing.userId,
        targetAccountNumber: resolvedPan,
        adminUid,
        adminEmail,
        amount: finalApprovedAmount,
        entries: heldAuditEntries,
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
        requestedAmount: existing.requestedAmount,
        referenceNumber: existing.referenceNumber,
        recipientName: existing.fullLegalName,
        accountNumber: resolvedPan,
      };

      return {
        record: approvedAwaitingFunding,
        creditedNow: false,
        isDuplicateCredit: false,
        message: `Application ${existing.referenceNumber} approved for $${finalApprovedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })}. Disbursement is held because authorized grant funding is not yet verified/available.`,
      };
    }

    // Verified & Funded path: resolve authoritative account & perform atomic legacy migration if needed
    const migrationRes = await resolveAndMigrateAuthoritativeAccountInTransaction({
      transaction,
      fs,
      userId: existing.userId,
      nowIso,
      prefetchedUserSnap: userSnap,
      prefetchedUidAccSnap: accSnap,
      fallbackAccountNumber: existing.permanentAccountNumber,
      fallbackEmail: existing.email,
      operationContext: 'grant_disbursement',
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

    const newChecking = roundUsd(baseMetrics.checkingBalance + finalApprovedAmount);
    const newAvailable = roundUsd(baseMetrics.availableBalance + finalApprovedAmount);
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
          ...buildDefaultAccounts(existing.userId, newChecking, baseMetrics.savingsBalance, resolvedPan).slice(0, 1),
          ...baseMetrics.accounts,
        ];

    const existingCreditedGrants: string[] = Array.isArray(uidAccData?.creditedGrants)
      ? [...uidAccData!.creditedGrants]
      : [];
    if (!existingCreditedGrants.includes(existing.id)) {
      existingCreditedGrants.push(existing.id);
    }

    const creditTransaction: Transaction = {
      id: deterministicTxId,
      referenceNumber: paymentReference,
      clientRequestId: `grant_credit_${existing.id}`,
      type: 'DEPOSIT',
      amount: finalApprovedAmount,
      currency: 'USD',
      status: 'COMPLETED',
      userId: existing.userId,
      senderUserId: 'monvera_grant_treasury',
      senderName: 'Monvera Grant Treasury',
      senderAccountNumber: 'MVB-GRANT-001',
      recipientUserId: existing.userId,
      recipientName: existing.fullLegalName,
      recipientAccountNumber: resolvedPan,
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
            title: 'Grant Approved & Credited — Monvera',
            body: `Your Monvera Grant (${existing.referenceNumber}) of $${finalApprovedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD has been credited to ${formatSafeOutboxAccountLabel(resolvedPan, 'Checking')}.`,
            description: `Monvera Grant Disbursement (${existing.referenceNumber})`,
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=transactions',
            amount: finalApprovedAmount,
            currency: 'USD',
            senderName: 'Monvera Grant Treasury',
            recipientName: existing.fullLegalName,
            accountMasked: formatSafeOutboxAccountLabel(resolvedPan, 'Checking'),
          },
        },
      ]);
    } catch (outboxPrepErr: any) {
      console.warn(
        `[Outbox][GrantDisbursement] Failed to prepare notification outbox batch for transaction ${deterministicTxId}:`,
        outboxPrepErr?.message || outboxPrepErr
      );
    }

    const newReserveBalance = roundUsd(fundingCheck.availableBalance - finalApprovedAmount);
    const paidAuditEntries: GrantAuditEntry[] = [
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
        details: `Final approved amount: $${finalApprovedAmount.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD.`,
      },
      {
        action: 'GRANT_CREDITED',
        actorUid: adminUid,
        actorRole: 'system',
        timestamp: nowIso,
        details: `Credited $${finalApprovedAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} USD from verified reserve (${fundingCheck.sourceName}); Tx: ${deterministicTxId}, Ref: ${paymentReference}.`,
      },
      {
        action: 'PAYMENT_STATUS_UPDATED',
        actorUid: adminUid,
        actorRole: 'system',
        timestamp: nowIso,
        details: `Status set to PAID (${paymentReference}).`,
      },
    ];

    const paidRecord: StoredGrantApplicationRecord = {
      ...existing,
      status: 'PAID',
      approvedAmount: finalApprovedAmount,
      paymentStatus: 'PAID',
      paymentReference,
      credited: true,
      creditedAmount: finalApprovedAmount,
      creditedTransactionId: deterministicTxId,
      paidAt: nowIso,
      creditHoldReason: null,
      fundingReserveId: DEFAULT_GRANT_RESERVE_ID,
      reviewNotes: reviewNotes || existing.reviewNotes || null,
      reviewedByUid: adminUid,
      reviewedByEmail: adminEmail || null,
      reviewedAt: nowIso,
      approvedAt: nowIso,
      updatedAt: nowIso,
      auditTrail: [
        ...existingAudit,
        ...paidAuditEntries,
      ],
    };

    // WRITE PHASE ONLY
    transaction.set(
      reserveRef,
      {
        availableBalance: newReserveBalance,
        totalDisbursed: roundUsd(Number(reserveData?.totalDisbursed ?? 0) + finalApprovedAmount),
        updatedAt: nowIso,
      },
      { merge: true }
    );

    transaction.set(
      accRef,
      {
        userId: existing.userId,
        permanentAccountNumber: resolvedPan,
        checkingBalance: newChecking,
        savingsBalance: baseMetrics.savingsBalance,
        investedBalance: baseMetrics.investedBalance,
        accruedEarnings: baseMetrics.accruedEarnings,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: baseMetrics.pendingBalance,
        loanBalance: baseMetrics.loanBalance ?? 0,
        accounts: updatedAccounts,
        creditedGrants: existingCreditedGrants,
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
      amount: finalApprovedAmount,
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
      targetAccountNumber: resolvedPan,
      adminUid,
      adminEmail,
      amount: finalApprovedAmount,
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
    lifecycleNotifyContext = {
      event: 'PAID',
      outboxContext: 'GrantDisbursement',
      outboxKey: deterministicTxId,
      txId: deterministicTxId,
      userId: existing.userId,
      amount: finalApprovedAmount,
      requestedAmount: existing.requestedAmount,
      referenceNumber: existing.referenceNumber,
      paymentReference,
      recipientName: existing.fullLegalName,
      accountNumber: resolvedPan,
    };

    return {
      record: paidRecord,
      creditedNow: true,
      isDuplicateCredit: false,
      message: `Application ${existing.referenceNumber} approved and $${finalApprovedAmount.toLocaleString('en-US', {
        minimumFractionDigits: 2,
      })} USD credited to customer account (${paymentReference}).`,
    };
  });

  if ('abortedForConflict' in txOutcome && txOutcome.abortedForConflict) {
    throw makeGrantError(txOutcome.conflictReason, 409, 'ACCOUNT_RECONCILIATION_REQUIRED');
  }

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
      const reducedNotice =
        nc.amount < nc.requestedAmount
          ? ` Your approved amount ($${nc.amount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD) is lower than your requested amount ($${nc.requestedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD).`
          : '';
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_approved_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Application Approved',
          message: `Your Monvera Christmas & New Year Grant (${nc.referenceNumber}) has been approved for $${nc.amount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD.${reducedNotice} Disbursement is pending verified funding authorization and payment settlement.`,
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
    } else if (nc.event === 'PAID' && txOutcome.creditedNow && nc.paymentReference) {
      const reducedPaidNotice =
        nc.amount < nc.requestedAmount
          ? ` Approved amount is lower than your requested $${nc.requestedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD.`
          : '';
      await dispatchGrantLifecycleNotification(
        {
          id: `notif_grant_${nc.txId}`,
          userId: nc.userId,
          title: 'Grant Approved & Credited',
          message: `Your Monvera Christmas & New Year Grant (${nc.referenceNumber}) for $${nc.amount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD has been credited to your Checking Account.${reducedPaidNotice} Payment Ref: ${nc.paymentReference}.`,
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
      transaction.set(lockRef, { status: 'PAYMENT_PROCESSING', active: true, updatedAt: nowIso }, { merge: true });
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

    const approvedAmount = roundUsd(Number(existing.approvedAmount ?? 0));
    if (
      !Number.isFinite(approvedAmount) ||
      approvedAmount < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
      approvedAmount > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd ||
      approvedAmount > existing.requestedAmount
    ) {
      throw makeGrantError('Application does not have a valid approved grant amount.', 400, 'INVALID_APPROVED_AMOUNT');
    }

    const deterministicTxId = `tx_grant_${existing.id}`;
    const paymentReference = `MV-GRNT-PAY-${existing.referenceNumber}`;
    const ledgerId = `gle_${existing.id}`;

    const userRef = fs.collection('users').doc(existing.userId);
    const accRef = fs.collection('accounts').doc(existing.userId);
    const txRef = fs.collection('transactions').doc(deterministicTxId);
    const ledgerRef = fs.collection(GRANT_LEDGER_COLLECTION).doc(ledgerId);

    const [reserveSnap, userSnap, accSnap, txSnap] = await Promise.all([
      transaction.get(reserveRef),
      transaction.get(userRef),
      transaction.get(accRef),
      transaction.get(txRef),
    ]);

    const userData = userSnap.exists ? (userSnap.data() || {}) : {};
    const resolvedPan =
      sanitizeAccountNumber(
        userData.permanentAccountNumber || userData.accountNumber || existing.permanentAccountNumber
      ) || '1000000000';

    const uidAccData = accSnap.exists ? accSnap.data()! : null;

    const accAlreadyCredited =
      accSnap.exists &&
      Array.isArray(uidAccData?.creditedGrants) &&
      uidAccData!.creditedGrants.includes(existing.id);

    if (existing.credited || existing.creditedTransactionId || accAlreadyCredited || txSnap.exists) {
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
          ...buildDefaultAccounts(existing.userId, newChecking, baseMetrics.savingsBalance, resolvedPan).slice(0, 1),
          ...baseMetrics.accounts,
        ];

    const existingCreditedGrants: string[] = Array.isArray(uidAccData?.creditedGrants)
      ? [...uidAccData!.creditedGrants]
      : [];
    if (!existingCreditedGrants.includes(existing.id)) {
      existingCreditedGrants.push(existing.id);
    }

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
      recipientAccountNumber: resolvedPan,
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
            body: `Your Monvera Grant (${existing.referenceNumber}) of $${approvedAmount.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })} USD has been credited to ${formatSafeOutboxAccountLabel(resolvedPan, 'Checking')}.`,
            description: `Monvera Grant Disbursement (${existing.referenceNumber})`,
            direction: 'CREDIT',
            actionUrl: '/dashboard?view=transactions',
            amount: approvedAmount,
            currency: 'USD',
            senderName: 'Monvera Grant Treasury',
            recipientName: existing.fullLegalName,
            accountMasked: formatSafeOutboxAccountLabel(resolvedPan, 'Checking'),
          },
        },
      ]);
    } catch (outboxPrepErr: any) {
      console.warn(
        `[Outbox][GrantDisbursement] Failed to prepare notification outbox batch for transaction ${deterministicTxId}:`,
        outboxPrepErr?.message || outboxPrepErr
      );
    }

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
        totalDisbursed: roundUsd(Number(reserveData?.totalDisbursed ?? 0) + approvedAmount),
        updatedAt: nowIso,
      },
      { merge: true }
    );

    transaction.set(
      accRef,
      {
        userId: existing.userId,
        permanentAccountNumber: resolvedPan,
        checkingBalance: newChecking,
        savingsBalance: baseMetrics.savingsBalance,
        investedBalance: baseMetrics.investedBalance,
        accruedEarnings: baseMetrics.accruedEarnings,
        totalBalance: newTotal,
        availableBalance: newAvailable,
        pendingBalance: baseMetrics.pendingBalance,
        loanBalance: baseMetrics.loanBalance ?? 0,
        accounts: updatedAccounts,
        creditedGrants: existingCreditedGrants,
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
      targetAccountNumber: resolvedPan,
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
      referenceNumber: existing.referenceNumber,
      paymentReference,
      recipientName: existing.fullLegalName,
      accountNumber: resolvedPan,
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
          message: `Your Monvera Grant (${pc.referenceNumber}) for $${pc.amount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} USD has been credited. Payment Ref: ${pc.paymentReference}.`,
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
    }
  }

  return {
    application: toAdminGrantView(outcome.record),
    creditedNow: outcome.creditedNow,
    isDuplicateCredit: outcome.isDuplicateCredit,
    message: outcome.message,
  };
}
