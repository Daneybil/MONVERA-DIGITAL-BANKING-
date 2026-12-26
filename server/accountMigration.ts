import type { Firestore } from 'firebase-admin/firestore';
import {
  hasAnyPositiveBalance,
  hasExplicitLegacyMigrationCompleted,
  hasLegacyMigrationConflict,
  isLegacyAccountRetired,
  normalizeBalanceMetricsFromDoc,
  sanitizeAccountNumber,
} from '../src/utils/balancePersistence';

export const RECONCILIATION_ALERTS_COLLECTION = 'account_reconciliation_alerts';
export const ADMIN_AUDIT_LOGS_COLLECTION = 'admin_audit_logs';

export class AccountReconciliationRequiredError extends Error {
  public readonly statusCode = 409;
  public readonly errorCode = 'ACCOUNT_RECONCILIATION_REQUIRED';
  public readonly userId: string;
  public readonly legacyAccountNumber: string;

  constructor(
    message: string,
    userId: string,
    legacyAccountNumber: string
  ) {
    super(message);
    this.name = 'AccountReconciliationRequiredError';
    this.userId = userId;
    this.legacyAccountNumber = legacyAccountNumber;
  }
}

export class LegacyOwnershipError extends Error {
  public readonly statusCode = 403;
  public readonly errorCode = 'LEGACY_OWNERSHIP_VERIFICATION_FAILED';

  constructor(message: string) {
    super(message);
    this.name = 'LegacyOwnershipError';
  }
}

export interface VerifyLegacyOwnershipResult {
  verified: boolean;
  reason?: string;
}

/**
 * Strict ownership verification required BEFORE migrating or retiring a legacy
 * accounts/{pan} document into accounts/{uid}.
 *
 * Unlike read-only selection, migration NEVER relies solely on a matching
 * permanentAccountNumber string: at least one independent identity proof
 * (explicit UID binding on the legacy document/subaccount, OR verified
 * users/{uid} email + account-number cross-match with zero conflicting fields)
 * is mandatory.
 */
export function verifyLegacyAccountOwnershipForMigration(params: {
  uid: string;
  cleanAccountNumber: string;
  legacyData: Record<string, any> | null | undefined;
  userData?: Record<string, any> | null;
  userEmail?: string | null;
}): VerifyLegacyOwnershipResult {
  const { uid, cleanAccountNumber, legacyData, userData, userEmail } = params;
  if (!uid || !cleanAccountNumber || cleanAccountNumber === uid) {
    return { verified: false, reason: 'Invalid UID or legacy account number for ownership verification.' };
  }
  if (!legacyData || typeof legacyData !== 'object') {
    return { verified: false, reason: 'Legacy account document data is missing.' };
  }

  // Reject if already migrated to a different UID
  if (
    typeof legacyData.legacyMigratedToUid === 'string' &&
    legacyData.legacyMigratedToUid.trim().length > 0 &&
    legacyData.legacyMigratedToUid.trim() !== uid
  ) {
    return { verified: false, reason: 'Legacy account was already migrated to a different customer UID.' };
  }

  // Reject any explicit UID mismatch on top-level fields
  let hasMatchingTopLevelUid = false;
  const ownerFields = [legacyData.userId, legacyData.uid, legacyData.ownerUid];
  for (const field of ownerFields) {
    if (typeof field === 'string' && field.trim().length > 0) {
      if (field.trim() !== uid) {
        return { verified: false, reason: 'Legacy account document belongs to a different customer UID.' };
      }
      hasMatchingTopLevelUid = true;
    }
  }

  // Reject any explicit UID mismatch in nested sub-accounts and check positive UID match
  let hasMatchingSubaccountUid = false;
  if (Array.isArray(legacyData.accounts)) {
    for (const acc of legacyData.accounts) {
      if (!acc || typeof acc !== 'object') continue;
      if (typeof acc.userId === 'string' && acc.userId.trim().length > 0) {
        if (acc.userId.trim() !== uid) {
          return { verified: false, reason: 'Legacy sub-account belongs to a different customer UID.' };
        }
        hasMatchingSubaccountUid = true;
      }
    }
  }

  // Reject any explicit account-number mismatch
  const docAccFields = [legacyData.permanentAccountNumber, legacyData.accountNumber];
  for (const accField of docAccFields) {
    if (typeof accField === 'string' && accField.trim().length > 0) {
      const cleanDocAcc = sanitizeAccountNumber(accField);
      if (cleanDocAcc && cleanDocAcc !== cleanAccountNumber) {
        return { verified: false, reason: 'Legacy account number metadata does not match expected customer PAN.' };
      }
    }
  }

  // Check email consistency
  const verifiedProfileEmail =
    typeof userData?.email === 'string' && userData.email.trim().length > 0
      ? userData.email.trim().toLowerCase()
      : typeof userEmail === 'string' && userEmail.trim().length > 0
      ? userEmail.trim().toLowerCase()
      : '';
  const legacyEmail =
    typeof legacyData.email === 'string' && legacyData.email.trim().length > 0
      ? legacyData.email.trim().toLowerCase()
      : '';

  if (verifiedProfileEmail && legacyEmail && legacyEmail !== verifiedProfileEmail) {
    return { verified: false, reason: 'Legacy account email does not match authenticated customer email.' };
  }

  // Independent proof 1 or 2: explicit UID binding on legacy doc or sub-account
  if (hasMatchingTopLevelUid || hasMatchingSubaccountUid) {
    return { verified: true };
  }

  // Independent proof 3: verified users/{uid} profile matches BOTH email AND PAN
  if (userData && typeof userData === 'object') {
    const profilePan = sanitizeAccountNumber(userData.permanentAccountNumber || userData.accountNumber);
    if (
      profilePan &&
      profilePan === cleanAccountNumber &&
      verifiedProfileEmail &&
      legacyEmail &&
      verifiedProfileEmail === legacyEmail
    ) {
      return { verified: true };
    }
  }

  return {
    verified: false,
    reason:
      'Legacy account document lacks independent ownership proof (matching UID binding or verified profile email + PAN match).',
  };
}

export function buildLegacyRetirementPayload(
  legacyData: Record<string, any>,
  uid: string,
  nowIso: string
): Record<string, any> {
  const preChecking = Number(legacyData.checkingBalance ?? legacyData.availableBalance ?? 0);
  const preSavings = Number(legacyData.savingsBalance ?? legacyData.savings ?? 0);
  const preInvested = Number(legacyData.investedBalance ?? legacyData.investmentBalance ?? 0);
  const preAccrued = Number(legacyData.accruedEarnings ?? 0);
  const prePending = Number(legacyData.pendingBalance ?? 0);
  const preLoan = Number(legacyData.loanBalance ?? 0);
  const preAvailable = Number(legacyData.availableBalance ?? preChecking);
  const preTotal = Number(legacyData.totalBalance ?? preChecking + preSavings + preInvested + preAccrued);

  const hasExistingPreMigrationSnapshot =
    typeof legacyData.preMigrationTotalBalance === 'number' &&
    typeof legacyData.legacyBalanceZeroedAt === 'string';

  const zeroedAccounts = Array.isArray(legacyData.accounts)
    ? legacyData.accounts.map((acc: any) =>
        acc && typeof acc === 'object'
          ? {
              ...acc,
              balance: 0,
              availableBalance: 0,
              investedBalance: 0,
              pendingBalance: 0,
              status: 'MIGRATED',
            }
          : acc
      )
    : undefined;

  return {
    checkingBalance: 0,
    savingsBalance: 0,
    savings: 0,
    investedBalance: 0,
    investmentBalance: 0,
    accruedEarnings: 0,
    totalBalance: 0,
    availableBalance: 0,
    pendingBalance: 0,
    loanBalance: 0,
    ...(zeroedAccounts ? { accounts: zeroedAccounts } : {}),
    status: 'MIGRATED',
    legacyMigrationCompleted: true,
    legacyMigrationCompletedAt: nowIso,
    legacyBalanceZeroedAt: nowIso,
    legacyMigratedToUid: uid,
    legacyMigrationStatus: 'RETIRED_MIGRATED_TO_UID',
    updatedAt: nowIso,
    ...(!hasExistingPreMigrationSnapshot
      ? {
          preMigrationCheckingBalance: preChecking,
          preMigrationSavingsBalance: preSavings,
          preMigrationInvestedBalance: preInvested,
          preMigrationAccruedEarnings: preAccrued,
          preMigrationTotalBalance: preTotal,
          preMigrationAvailableBalance: preAvailable,
          preMigrationPendingBalance: prePending,
          preMigrationLoanBalance: preLoan,
          ...(Array.isArray(legacyData.accounts) ? { preMigrationAccounts: structuredClone(legacyData.accounts) } : {}),
        }
      : {}),
  };
}

export interface AccountMigrationResolution {
  status: 'READY' | 'MISSING' | 'CONFLICT' | 'OWNERSHIP_REJECTED';
  source: 'uid' | 'legacy' | 'none';
  authoritativeData: Record<string, any> | null;
  uidAccExists: boolean;
  uidAccData: Record<string, any> | null;
  legacyAccExists: boolean;
  legacyAccData: Record<string, any> | null;
  cleanPan: string;
  userData: Record<string, any> | null;
  uidMigrationFields: Record<string, any>;
  migratedFromLegacyNow: boolean;
  shouldRetireLegacy: boolean;
  conflictReason?: string;
  ownershipError?: string;
  applyLegacyRetirementInTransaction: (tx: FirebaseFirestore.Transaction) => void;
  applyConflictFlagsInTransaction: (tx: FirebaseFirestore.Transaction) => void;
}

/**
 * Transaction-safe single authoritative account resolver & atomic legacy migration planner.
 * Must be executed during the READ PHASE of a Firestore runTransaction before any tx.set().
 */
export async function resolveAndMigrateAuthoritativeAccountInTransaction(params: {
  transaction: FirebaseFirestore.Transaction;
  fs: Firestore;
  userId: string;
  nowIso?: string;
  prefetchedUserSnap?: { exists: boolean; data: () => Record<string, any> | undefined } | null;
  prefetchedUidAccSnap?: { exists: boolean; data: () => Record<string, any> | undefined } | null;
  fallbackAccountNumber?: string | null;
  fallbackEmail?: string | null;
  operationContext?: string;
  actorUid?: string;
  actorEmail?: string | null;
}): Promise<AccountMigrationResolution> {
  const {
    transaction,
    fs,
    userId,
    nowIso = new Date().toISOString(),
    prefetchedUserSnap,
    prefetchedUidAccSnap,
    fallbackAccountNumber,
    fallbackEmail,
    operationContext = 'account_operation',
    actorUid,
    actorEmail,
  } = params;

  const uidAccRef = fs.collection('accounts').doc(userId);
  const uidAccSnap = prefetchedUidAccSnap ?? (await transaction.get(uidAccRef));
  const uidAccExists = Boolean(uidAccSnap.exists);
  const uidAccData = uidAccExists ? (uidAccSnap.data() || null) : null;

  const noop = () => {};

  // 1. Check existing conflict lock on accounts/{uid}
  if (uidAccData && hasLegacyMigrationConflict(uidAccData)) {
    const cleanPan = sanitizeAccountNumber(
      uidAccData.conflictingLegacyAccountNumber || uidAccData.permanentAccountNumber || fallbackAccountNumber
    );
    const conflictReason =
      String(uidAccData.legacyConflictReason || '').trim() ||
      'Conflicting positive balances exist on both UID and legacy account documents; manual reconciliation is required before financial mutations can proceed.';
    return {
      status: 'CONFLICT',
      source: 'none',
      authoritativeData: null,
      uidAccExists,
      uidAccData,
      legacyAccExists: false,
      legacyAccData: null,
      cleanPan,
      userData: null,
      uidMigrationFields: {},
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      conflictReason,
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction: (tx: FirebaseFirestore.Transaction) => {
        const alertRef = fs.collection(RECONCILIATION_ALERTS_COLLECTION).doc(userId);
        tx.set(
          alertRef,
          {
            userId,
            status: 'OPEN',
            lastTriggeredAt: nowIso,
            operationContext,
          },
          { merge: true }
        );
      },
    };
  }

  // 2. Fast-path: already explicitly migrated to accounts/{uid}
  if (uidAccExists && uidAccData && hasExplicitLegacyMigrationCompleted(uidAccData)) {
    const cleanPan = sanitizeAccountNumber(
      uidAccData.permanentAccountNumber || uidAccData.accountNumber || fallbackAccountNumber
    );
    return {
      status: 'READY',
      source: 'uid',
      authoritativeData: uidAccData,
      uidAccExists: true,
      uidAccData,
      legacyAccExists: false,
      legacyAccData: null,
      cleanPan,
      userData: null,
      uidMigrationFields: {},
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction: noop,
    };
  }

  // 3. Read user profile & optional legacy document (strictly inside read phase)
  const userSnap = prefetchedUserSnap ?? (await transaction.get(fs.collection('users').doc(userId)));
  const userData = userSnap.exists ? (userSnap.data() || null) : null;

  const cleanPan = sanitizeAccountNumber(
    uidAccData?.permanentAccountNumber ||
      uidAccData?.accountNumber ||
      userData?.permanentAccountNumber ||
      userData?.accountNumber ||
      fallbackAccountNumber
  );

  const verifiedEmail =
    typeof userData?.email === 'string' && userData.email.trim()
      ? userData.email.trim()
      : typeof fallbackEmail === 'string' && fallbackEmail.trim()
      ? fallbackEmail.trim()
      : undefined;

  let legacyRef: FirebaseFirestore.DocumentReference | null = null;
  let legacyAccExists = false;
  let legacyAccData: Record<string, any> | null = null;

  if (cleanPan && cleanPan !== userId) {
    legacyRef = fs.collection('accounts').doc(cleanPan);
    const legacySnap = await transaction.get(legacyRef);
    if (legacySnap.exists) {
      legacyAccExists = true;
      legacyAccData = legacySnap.data() || null;
    }
  }

  // 4. No legacy document exists
  if (!legacyAccExists || !legacyAccData) {
    const uidMigrationFields: Record<string, any> = {
      legacyMigrationCompleted: true,
      legacyMigrationCompletedAt: nowIso,
      migratedFromLegacyAccount: null,
      legacyMigrationStatus: 'NO_LEGACY_DOC',
      legacyReconciliationRequired: false,
    };
    return {
      status: uidAccExists && uidAccData ? 'READY' : 'MISSING',
      source: uidAccExists && uidAccData ? 'uid' : 'none',
      authoritativeData: uidAccData,
      uidAccExists,
      uidAccData,
      legacyAccExists: false,
      legacyAccData: null,
      cleanPan,
      userData,
      uidMigrationFields,
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction: noop,
    };
  }

  // 5. Legacy document exists and is ALREADY retired
  if (isLegacyAccountRetired(legacyAccData)) {
    const migratedTarget = typeof legacyAccData.legacyMigratedToUid === 'string'
      ? legacyAccData.legacyMigratedToUid.trim()
      : '';
    if (migratedTarget && migratedTarget !== userId) {
      if (!uidAccExists || !hasAnyPositiveBalance(uidAccData)) {
        return {
          status: 'OWNERSHIP_REJECTED',
          source: 'none',
          authoritativeData: null,
          uidAccExists,
          uidAccData,
          legacyAccExists: true,
          legacyAccData,
          cleanPan,
          userData,
          uidMigrationFields: {},
          migratedFromLegacyNow: false,
          shouldRetireLegacy: false,
          ownershipError: 'Legacy account number is already retired under a different customer UID.',
          applyLegacyRetirementInTransaction: noop,
          applyConflictFlagsInTransaction: noop,
        };
      }
      return {
        status: 'READY',
        source: 'uid',
        authoritativeData: uidAccData,
        uidAccExists,
        uidAccData,
        legacyAccExists: true,
        legacyAccData,
        cleanPan,
        userData,
        uidMigrationFields: {
          legacyMigrationCompleted: true,
          legacyMigrationCompletedAt: nowIso,
          migratedFromLegacyAccount: null,
          legacyMigrationStatus: 'NO_LEGACY_DOC',
          legacyReconciliationRequired: false,
        },
        migratedFromLegacyNow: false,
        shouldRetireLegacy: false,
        applyLegacyRetirementInTransaction: noop,
        applyConflictFlagsInTransaction: noop,
      };
    }

    const uidMigrationFields: Record<string, any> = {
      legacyMigrationCompleted: true,
      legacyMigrationCompletedAt: legacyAccData.legacyMigrationCompletedAt || nowIso,
      migratedFromLegacyAccount: cleanPan,
      legacyMigrationStatus: 'MIGRATED',
      legacyReconciliationRequired: false,
    };

    return {
      status: uidAccExists && uidAccData ? 'READY' : 'MISSING',
      source: uidAccExists && uidAccData ? 'uid' : 'none',
      authoritativeData: uidAccData,
      uidAccExists,
      uidAccData,
      legacyAccExists: true,
      legacyAccData,
      cleanPan,
      userData,
      uidMigrationFields,
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction: noop,
    };
  }

  // 6. Active unretired legacy document exists — enforce strict ownership proof
  const uidHasPositive = hasAnyPositiveBalance(uidAccData);
  const legacyHasPositive = hasAnyPositiveBalance(legacyAccData);
  const ownership = verifyLegacyAccountOwnershipForMigration({
    uid: userId,
    cleanAccountNumber: cleanPan,
    legacyData: legacyAccData,
    userData,
    userEmail: verifiedEmail,
  });

  if (!ownership.verified) {
    // If UID already holds live funds and legacy is $0/unowned, never touch legacy and do not block UID;
    // otherwise reject so unauthorized or ambiguous legacy docs are never migrated or trusted.
    if (uidHasPositive && !legacyHasPositive && uidAccData) {
      return {
        status: 'READY',
        source: 'uid',
        authoritativeData: uidAccData,
        uidAccExists,
        uidAccData,
        legacyAccExists: true,
        legacyAccData,
        cleanPan,
        userData,
        uidMigrationFields: {},
        migratedFromLegacyNow: false,
        shouldRetireLegacy: false,
        applyLegacyRetirementInTransaction: noop,
        applyConflictFlagsInTransaction: noop,
      };
    }

    return {
      status: 'OWNERSHIP_REJECTED',
      source: 'none',
      authoritativeData: null,
      uidAccExists,
      uidAccData,
      legacyAccExists: true,
      legacyAccData,
      cleanPan,
      userData,
      uidMigrationFields: {},
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      ownershipError: ownership.reason || 'Legacy account ownership verification failed.',
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction: noop,
    };
  }

  // 7. CONFLICT: BOTH accounts/{uid} and unretired accounts/{pan} hold positive balances!
  //    Never auto-sum or overwrite either document. Flag for manual reconciliation & halt mutation.
  if (uidHasPositive && legacyHasPositive && uidAccData) {
    const uidMetrics = normalizeBalanceMetricsFromDoc(userId, uidAccData, cleanPan);
    const legacyMetrics = normalizeBalanceMetricsFromDoc(userId, legacyAccData, cleanPan);
    const conflictReason = `Conflicting positive balances detected on accounts/${userId} ($${uidMetrics.totalBalance.toFixed(
      2
    )}) and unretired legacy accounts/${cleanPan} ($${legacyMetrics.totalBalance.toFixed(
      2
    )}). Manual reconciliation required before executing ${operationContext}.`;

    const applyConflictFlagsInTransaction = (tx: FirebaseFirestore.Transaction) => {
      // Preserve ALL original balances on both accounts/{uid} and accounts/{pan}; only mark conflict metadata on UID doc
      tx.set(
        uidAccRef,
        {
          legacyReconciliationRequired: true,
          legacyMigrationStatus: 'CONFLICT_PENDING_RECONCILIATION',
          legacyConflictDetectedAt: nowIso,
          legacyConflictReason: conflictReason,
          conflictingLegacyAccountNumber: cleanPan,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      const alertRef = fs.collection(RECONCILIATION_ALERTS_COLLECTION).doc(userId);
      tx.set(
        alertRef,
        {
          id: userId,
          userId,
          legacyAccountNumber: cleanPan,
          status: 'OPEN',
          reason: conflictReason,
          operationContext,
          uidBalancesSnapshot: {
            checkingBalance: uidMetrics.checkingBalance,
            savingsBalance: uidMetrics.savingsBalance,
            investedBalance: uidMetrics.investedBalance,
            accruedEarnings: uidMetrics.accruedEarnings,
            totalBalance: uidMetrics.totalBalance,
          },
          legacyBalancesSnapshot: {
            checkingBalance: legacyMetrics.checkingBalance,
            savingsBalance: legacyMetrics.savingsBalance,
            investedBalance: legacyMetrics.investedBalance,
            accruedEarnings: legacyMetrics.accruedEarnings,
            totalBalance: legacyMetrics.totalBalance,
          },
          detectedAt: nowIso,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      const auditId = `aud_reconcile_${userId}`;
      const auditRef = fs.collection(ADMIN_AUDIT_LOGS_COLLECTION).doc(auditId);
      tx.set(
        auditRef,
        {
          id: auditId,
          category: 'BALANCE_RECONCILIATION',
          action: 'ACCOUNT_RECONCILIATION_REQUIRED',
          adminId: actorUid || 'SYSTEM_GUARD',
          adminName: actorEmail || actorUid || 'System Integrity Guard',
          actorUid: actorUid || 'SYSTEM_GUARD',
          actorEmail: actorEmail || null,
          actorRole: 'system',
          targetUserId: userId,
          targetAccountNumber: `•••• ${cleanPan.slice(-4)}`,
          reason: conflictReason,
          details: conflictReason,
          result: 'FAILED',
          ipAddress: '127.0.0.1',
          timestamp: nowIso,
        },
        { merge: true }
      );
    };

    return {
      status: 'CONFLICT',
      source: 'none',
      authoritativeData: null,
      uidAccExists: true,
      uidAccData,
      legacyAccExists: true,
      legacyAccData,
      cleanPan,
      userData,
      uidMigrationFields: {},
      migratedFromLegacyNow: false,
      shouldRetireLegacy: false,
      conflictReason,
      applyLegacyRetirementInTransaction: noop,
      applyConflictFlagsInTransaction,
    };
  }

  // 8. CLEAN MIGRATION OR ZERO-LEGACY RETIREMENT:
  //    Either (!uidHasPositive && legacyHasPositive) -> promote legacy balances to UID & retire legacy
  //    OR (!legacyHasPositive) -> use UID (if exists) or zeroed legacy & retire legacy
  const migratePositiveLegacy = !uidHasPositive && legacyHasPositive;
  const authoritativeData = migratePositiveLegacy ? legacyAccData : uidAccData || legacyAccData;
  const retirementPayload = buildLegacyRetirementPayload(legacyAccData, userId, nowIso);

  const uidMigrationFields: Record<string, any> = {
    migratedFromLegacyAccount: cleanPan,
    legacyMigrationCompleted: true,
    legacyMigrationCompletedAt: nowIso,
    legacyMigrationStatus: 'MIGRATED',
    legacyReconciliationRequired: false,
    ...(cleanPan ? { permanentAccountNumber: cleanPan } : {}),
  };

  return {
    status: 'READY',
    source: migratePositiveLegacy ? 'legacy' : uidAccData ? 'uid' : 'legacy',
    authoritativeData,
    uidAccExists,
    uidAccData,
    legacyAccExists: true,
    legacyAccData,
    cleanPan,
    userData,
    uidMigrationFields,
    migratedFromLegacyNow: true,
    shouldRetireLegacy: true,
    applyLegacyRetirementInTransaction: (tx: FirebaseFirestore.Transaction) => {
      if (legacyRef) {
        tx.set(legacyRef, retirementPayload, { merge: true });
      }
    },
    applyConflictFlagsInTransaction: noop,
  };
}

export interface MigrateLegacyToUidResult {
  status: 'MIGRATED' | 'ALREADY_MIGRATED' | 'NO_LEGACY' | 'CONFLICT' | 'OWNERSHIP_REJECTED';
  uid: string;
  legacyAccountNumber?: string;
  authoritativeData?: Record<string, any> | null;
  error?: string;
  errorCode?: string;
}

/**
 * Standalone atomic Firestore transaction that consolidates an owned legacy accounts/{pan}
 * document into accounts/{uid} and retires the legacy document cleanly.
 */
export async function migrateLegacyAccountToUid(params: {
  fs: Firestore;
  userId: string;
  fallbackAccountNumber?: string | null;
  fallbackEmail?: string | null;
  nowIso?: string;
  operationContext?: string;
}): Promise<MigrateLegacyToUidResult> {
  const {
    fs,
    userId,
    fallbackAccountNumber,
    fallbackEmail,
    nowIso = new Date().toISOString(),
    operationContext = 'explicit_legacy_migration',
  } = params;

  const outcome = await fs.runTransaction(async (transaction) => {
    const res = await resolveAndMigrateAuthoritativeAccountInTransaction({
      transaction,
      fs,
      userId,
      nowIso,
      fallbackAccountNumber,
      fallbackEmail,
      operationContext,
    });

    if (res.status === 'CONFLICT') {
      res.applyConflictFlagsInTransaction(transaction);
      return {
        status: 'CONFLICT' as const,
        uid: userId,
        legacyAccountNumber: res.cleanPan,
        error: res.conflictReason,
        errorCode: 'ACCOUNT_RECONCILIATION_REQUIRED',
      };
    }

    if (res.status === 'OWNERSHIP_REJECTED') {
      return {
        status: 'OWNERSHIP_REJECTED' as const,
        uid: userId,
        legacyAccountNumber: res.cleanPan,
        error: res.ownershipError || 'Legacy account ownership verification failed.',
        errorCode: 'LEGACY_OWNERSHIP_VERIFICATION_FAILED',
      };
    }

    if (res.status === 'MISSING' && !res.shouldRetireLegacy) {
      return {
        status: 'NO_LEGACY' as const,
        uid: userId,
        legacyAccountNumber: res.cleanPan || undefined,
        authoritativeData: null,
      };
    }

    const uidAccRef = fs.collection('accounts').doc(userId);

    if (res.shouldRetireLegacy && res.authoritativeData) {
      const normalized = normalizeBalanceMetricsFromDoc(userId, res.authoritativeData, res.cleanPan || undefined);
      const mergedUidPayload: Record<string, any> = {
        ...(res.uidAccData || {}),
        userId,
        permanentAccountNumber: res.cleanPan || res.uidAccData?.permanentAccountNumber || '1000000000',
        checkingBalance: normalized.checkingBalance,
        savingsBalance: normalized.savingsBalance,
        investedBalance: normalized.investedBalance,
        accruedEarnings: normalized.accruedEarnings,
        totalBalance: normalized.totalBalance,
        availableBalance: normalized.availableBalance,
        pendingBalance: normalized.pendingBalance,
        loanBalance: normalized.loanBalance ?? 0,
        accounts: normalized.accounts,
        ...res.uidMigrationFields,
        updatedAt: nowIso,
      };
      transaction.set(uidAccRef, mergedUidPayload, { merge: true });
      res.applyLegacyRetirementInTransaction(transaction);
      return {
        status: 'MIGRATED' as const,
        uid: userId,
        legacyAccountNumber: res.cleanPan || undefined,
        authoritativeData: mergedUidPayload,
      };
    }

    if (res.uidAccExists && res.uidAccData && !hasExplicitLegacyMigrationCompleted(res.uidAccData)) {
      const mergedUidPayload = {
        ...res.uidAccData,
        ...res.uidMigrationFields,
        updatedAt: nowIso,
      };
      transaction.set(uidAccRef, mergedUidPayload, { merge: true });
      return {
        status: 'NO_LEGACY' as const,
        uid: userId,
        legacyAccountNumber: res.cleanPan || undefined,
        authoritativeData: mergedUidPayload,
      };
    }

    return {
      status: 'ALREADY_MIGRATED' as const,
      uid: userId,
      legacyAccountNumber: res.cleanPan || undefined,
      authoritativeData: res.authoritativeData,
    };
  });

  return outcome;
}
