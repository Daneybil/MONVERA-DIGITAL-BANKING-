/**
 * MONVERA — CRITICAL LEGACY BALANCE INTEGRITY REPAIR & ADMIN AUDIT INTEGRATION TESTS (17 TESTS)
 *
 * Covers atomic legacy migration, strict ownership verification, conflict preservation/abort,
 * $0 post-migration persistence, all 11 non-card transaction paths + Welcome Reward + Check/Wire
 * services + Grant Programme + Auth Register recovery + Admin Audit Trail merge/sanitization.
 */
import assert from 'assert';
import type { Firestore } from 'firebase-admin/firestore';

import {
  selectAuthoritativeAccountDocData,
  createAccountSnapshotCoordinator,
  resolveClientAccountBalanceRead,
  hasExplicitLegacyMigrationCompleted,
  isLegacyAccountRetired,
} from './src/utils/balancePersistence';
import {
  migrateLegacyAccountToUid,
  RECONCILIATION_ALERTS_COLLECTION,
  ADMIN_AUDIT_LOGS_COLLECTION,
} from './server/accountMigration';
import {
  executeServerTransfer,
  executeServerInternalTransfer,
  executeServerWithdrawal,
  reverseServerFirestoreWithdrawal,
  executeServerDeposit,
  executeServerAdminTransfer,
  executeServerAdminDevFunding,
  executeServerLoanDisbursement,
  executeServerLoanRepayment,
  executeServerInvestmentCreation,
  executeServerInvestmentMaturity,
} from './server/firestoreTransactions';
import { evaluateAndProcessWelcomeReward } from './server/welcomeRewardService';
import { executeServerAdminCheckWithdrawal } from './server/adminCheckService';
import { executeServerWireCheckWithdrawal } from './server/wireCheckService';
import {
  reviewGrantApplication,
  updateGrantPaymentStatus,
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  DEFAULT_GRANT_RESERVE_ID,
} from './server/grantService';

// ---------------------------------------------------------------------------
// Strict Firestore-Faithful Mock (Queries + Read-Before-Write + OCC + Rollback)
// ---------------------------------------------------------------------------
type DocStore = Map<string, Map<string, { version: number; data: Record<string, any> }>>;

function cloneVal<T>(v: T): T {
  return v === undefined ? v : structuredClone(v);
}

function getNestedField(obj: Record<string, any>, fieldPath: string): any {
  return fieldPath.split('.').reduce((acc: any, key) => (acc && typeof acc === 'object' ? acc[key] : undefined), obj);
}

class MockDocRef {
  constructor(
    private store: DocStore,
    public readonly path: string
  ) {}

  get id(): string {
    const idx = this.path.lastIndexOf('/');
    return idx >= 0 ? this.path.slice(idx + 1) : this.path;
  }

  splitParentAndId(): { colPath: string; docId: string } {
    const idx = this.path.lastIndexOf('/');
    return {
      colPath: this.path.slice(0, idx),
      docId: this.path.slice(idx + 1),
    };
  }

  readRawEntry(): { version: number; data: Record<string, any> } | undefined {
    const { colPath, docId } = this.splitParentAndId();
    return this.store.get(colPath)?.get(docId);
  }

  async get() {
    const entry = this.readRawEntry();
    return {
      id: this.id,
      exists: entry !== undefined,
      ref: this,
      data: () => (entry ? cloneVal(entry.data) : undefined),
    };
  }

  async set(data: Record<string, any>, options?: { merge?: boolean }) {
    const { colPath, docId } = this.splitParentAndId();
    if (!this.store.has(colPath)) this.store.set(colPath, new Map());
    const col = this.store.get(colPath)!;
    const prev = col.get(docId);
    const nextData = options?.merge && prev ? { ...cloneVal(prev.data), ...cloneVal(data) } : cloneVal(data);
    col.set(docId, { version: (prev?.version || 0) + 1, data: nextData });
  }

  async create(data: Record<string, any>) {
    const { colPath, docId } = this.splitParentAndId();
    if (!this.store.has(colPath)) this.store.set(colPath, new Map());
    const col = this.store.get(colPath)!;
    if (col.has(docId)) {
      throw Object.assign(new Error(`ALREADY_EXISTS: ${this.path}`), { code: 6 });
    }
    col.set(docId, { version: 1, data: cloneVal(data) });
  }

  async delete() {
    const { colPath, docId } = this.splitParentAndId();
    this.store.get(colPath)?.delete(docId);
  }
}

interface FilterSpec {
  field: string;
  op: string;
  value: any;
}

class MockQuery {
  constructor(
    protected store: DocStore,
    public readonly colPath: string,
    protected filters: FilterSpec[] = [],
    protected orderField?: string,
    protected orderDir: 'asc' | 'desc' = 'asc',
    protected limitCount?: number
  ) {}

  where(field: string, op: string, value: any): MockQuery {
    return new MockQuery(
      this.store,
      this.colPath,
      [...this.filters, { field, op, value }],
      this.orderField,
      this.orderDir,
      this.limitCount
    );
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): MockQuery {
    return new MockQuery(this.store, this.colPath, this.filters, field, dir, this.limitCount);
  }

  limit(n: number): MockQuery {
    return new MockQuery(this.store, this.colPath, this.filters, this.orderField, this.orderDir, n);
  }

  async get() {
    const entries = Array.from(this.store.get(this.colPath)?.entries() || []);
    let matched = entries
      .filter(([, entry]) => {
        return this.filters.every((f) => {
          const val = getNestedField(entry.data, f.field);
          if (f.op === '==') return val === f.value;
          if (f.op === '!=') return val !== f.value;
          if (f.op === 'in' && Array.isArray(f.value)) return f.value.includes(val);
          return false;
        });
      })
      .map(([docId, entry]) => {
        const ref = new MockDocRef(this.store, `${this.colPath}/${docId}`);
        return {
          id: docId,
          exists: true,
          ref,
          version: entry.version,
          data: () => cloneVal(entry.data),
        };
      });

    if (this.orderField) {
      const f = this.orderField;
      const mult = this.orderDir === 'desc' ? -1 : 1;
      matched.sort((a, b) => {
        const av = getNestedField(a.data(), f);
        const bv = getNestedField(b.data(), f);
        if (av === bv) return 0;
        return av > bv ? mult : -mult;
      });
    }

    if (typeof this.limitCount === 'number') {
      matched = matched.slice(0, this.limitCount);
    }

    return {
      empty: matched.length === 0,
      size: matched.length,
      docs: matched,
      forEach(cb: (d: any) => void) {
        matched.forEach(cb);
      },
    };
  }
}

class MockCollectionRef extends MockQuery {
  constructor(store: DocStore, colPath: string) {
    super(store, colPath);
  }

  doc(id: string): MockDocRef {
    return new MockDocRef(this.store, `${this.colPath}/${id}`);
  }
}

class MockFirestore {
  public store: DocStore = new Map();
  public throwOnCollectionGet: string | null = null;

  collection(name: string): MockCollectionRef {
    if (this.throwOnCollectionGet === name) {
      const broken = new MockCollectionRef(this.store, name);
      (broken as any).get = async () => {
        throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
      };
      (broken as any).orderBy = () => ({
        limit: () => ({
          get: async () => {
            throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
          },
        }),
        get: async () => {
          throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
        },
      });
      return broken;
    }
    return new MockCollectionRef(this.store, name);
  }

  getDoc(col: string, id: string): Record<string, any> | undefined {
    const raw = this.store.get(col)?.get(id);
    return raw ? cloneVal(raw.data) : undefined;
  }

  async setDoc(col: string, id: string, data: Record<string, any>) {
    await new MockDocRef(this.store, `${col}/${id}`).set(data);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let hasWritten = false;
      const readVersions = new Map<string, number>();
      const pendingOps: Array<
        | { type: 'set'; ref: MockDocRef; data: Record<string, any>; merge: boolean }
        | { type: 'delete'; ref: MockDocRef }
      > = [];

      const tx = {
        get: async (target: any) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads before writes.');
          }
          if (typeof target.splitParentAndId === 'function') {
            const ref = target as MockDocRef;
            const entry = ref.readRawEntry();
            if (!readVersions.has(ref.path)) {
              readVersions.set(ref.path, entry?.version ?? 0);
            }
            return {
              id: ref.id,
              exists: entry !== undefined,
              ref,
              data: () => (entry ? cloneVal(entry.data) : undefined),
            };
          } else {
            const q = target as MockQuery;
            const snap = await q.get();
            for (const d of snap.docs) {
              if (!readVersions.has(d.ref.path)) {
                readVersions.set(d.ref.path, d.version ?? 0);
              }
            }
            return snap;
          }
        },
        set: (ref: MockDocRef, data: Record<string, any>, opts?: { merge?: boolean }) => {
          hasWritten = true;
          pendingOps.push({ type: 'set', ref, data: cloneVal(data), merge: Boolean(opts?.merge) });
        },
        create: (ref: MockDocRef, data: Record<string, any>) => {
          hasWritten = true;
          pendingOps.push({ type: 'set', ref, data: cloneVal(data), merge: false });
        },
        delete: (ref: MockDocRef) => {
          hasWritten = true;
          pendingOps.push({ type: 'delete', ref });
        },
      };

      const result = await fn(tx);

      let conflicted = false;
      for (const [docPath, expectedVersion] of readVersions.entries()) {
        const idx = docPath.lastIndexOf('/');
        const colPath = docPath.slice(0, idx);
        const docId = docPath.slice(idx + 1);
        const currentVersion = this.store.get(colPath)?.get(docId)?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          conflicted = true;
          break;
        }
      }

      if (conflicted) {
        if (attempt < maxAttempts) continue;
        throw new Error('ABORTED: Transaction concurrency conflict');
      }

      for (const op of pendingOps) {
        if (op.type === 'delete') {
          await op.ref.delete();
        } else {
          await op.ref.set(op.data, { merge: op.merge });
        }
      }

      return result;
    }
    throw new Error('ABORTED: Max attempts reached');
  }
}

function createMockRes() {
  return {
    statusCode: 200,
    body: undefined as any,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.body = payload;
      return this;
    },
    send(payload: any) {
      this.body = payload;
      return this;
    },
  };
}

async function seedLegacyCustomer(
  fsMem: MockFirestore,
  uid: string,
  pan: string,
  opts?: {
    email?: string;
    firstName?: string;
    lastName?: string;
    legacyChecking?: number;
    legacySavings?: number;
    legacyInvested?: number;
    legacyAccrued?: number;
    legacyLoan?: number;
    uidChecking?: number | null; // null => omit accounts/{uid}
    legacyOwnerField?: string;
    omitLegacyOwner?: boolean;
    omitUserDoc?: boolean;
  }
) {
  const email = opts?.email ?? `${uid}@monvera.test`;
  const firstName = opts?.firstName ?? 'Elena';
  const lastName = opts?.lastName ?? 'Vance';

  if (!opts?.omitUserDoc) {
    await fsMem.setDoc('users', uid, {
      id: uid,
      uid,
      firstName,
      lastName,
      fullName: `${firstName} ${lastName}`,
      username: uid,
      email,
      permanentAccountNumber: pan,
      accountNumber: pan,
      status: 'active',
      kycStatus: 'verified',
      role: 'customer',
      createdAt: '2025-01-01T00:00:00.000Z',
    });
  }

  const lChk = opts?.legacyChecking ?? 1000;
  const lSav = opts?.legacySavings ?? 0;
  const lInv = opts?.legacyInvested ?? 0;
  const lAcc = opts?.legacyAccrued ?? 0;
  const lLoan = opts?.legacyLoan ?? 0;
  const lTotal = Number((lChk + lSav + lInv + lAcc).toFixed(2));

  const legacyDoc: Record<string, any> = {
    permanentAccountNumber: pan,
    email,
    checkingBalance: lChk,
    savingsBalance: lSav,
    investedBalance: lInv,
    accruedEarnings: lAcc,
    totalBalance: lTotal,
    availableBalance: lChk,
    pendingBalance: 0,
    loanBalance: lLoan,
    accounts: [
      {
        id: `acc_chk_${uid}`,
        type: 'CHECKING',
        accountNumber: pan,
        routingNumber: '021000021',
        currency: 'USD',
        balance: lChk,
        availableBalance: lChk,
        investedBalance: 0,
        status: 'ACTIVE',
      },
      {
        id: `acc_sav_${uid}`,
        type: 'SAVINGS',
        accountNumber: `${pan.slice(0, 7)}991`,
        routingNumber: '021000021',
        currency: 'USD',
        balance: lSav,
        availableBalance: lSav,
        investedBalance: 0,
        status: 'ACTIVE',
      },
    ],
  };

  if (!opts?.omitLegacyOwner) {
    legacyDoc.userId = opts?.legacyOwnerField ?? uid;
  }

  await fsMem.setDoc('accounts', pan, legacyDoc);

  if (opts?.uidChecking !== null && opts?.uidChecking !== undefined) {
    const uChk = opts.uidChecking;
    await fsMem.setDoc('accounts', uid, {
      userId: uid,
      permanentAccountNumber: pan,
      checkingBalance: uChk,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: uChk,
      availableBalance: uChk,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [
        {
          id: `acc_chk_${uid}`,
          userId: uid,
          type: 'CHECKING',
          accountNumber: pan,
          routingNumber: '021000021',
          currency: 'USD',
          balance: uChk,
          availableBalance: uChk,
          status: 'ACTIVE',
        },
        {
          id: `acc_sav_${uid}`,
          userId: uid,
          type: 'SAVINGS',
          accountNumber: `${pan.slice(0, 7)}991`,
          routingNumber: '021000021',
          currency: 'USD',
          balance: 0,
          availableBalance: 0,
          status: 'ACTIVE',
        },
      ],
    });
  }
}

function assertLegacyRetiredZero(fsMem: MockFirestore, pan: string, uid: string) {
  const legacy = fsMem.getDoc('accounts', pan);
  assert(legacy, `Expected legacy accounts/${pan} to still exist as retired record`);
  assert.strictEqual(legacy!.checkingBalance, 0, `Legacy ${pan} checkingBalance must be 0`);
  assert.strictEqual(legacy!.savingsBalance, 0, `Legacy ${pan} savingsBalance must be 0`);
  assert.strictEqual(legacy!.investedBalance, 0, `Legacy ${pan} investedBalance must be 0`);
  assert.strictEqual(legacy!.accruedEarnings, 0, `Legacy ${pan} accruedEarnings must be 0`);
  assert.strictEqual(legacy!.totalBalance, 0, `Legacy ${pan} totalBalance must be 0`);
  assert.strictEqual(legacy!.availableBalance, 0, `Legacy ${pan} availableBalance must be 0`);
  assert.strictEqual(legacy!.status, 'MIGRATED');
  assert.strictEqual(legacy!.legacyMigrationCompleted, true);
  assert.strictEqual(legacy!.legacyMigratedToUid, uid);
  assert.strictEqual(isLegacyAccountRetired(legacy), true);
}

async function runTests() {
  process.env.VERCEL = '1';
  const {
    handleGetAccountBalance,
    handleGetAuthMe,
    handleAuthRegister,
    handleGetAdminAuditLogs,
  } = await import('./server');
  let passed = 0;
  const noopNotify = async () => ({ id: 'n_test', persisted: false });

  // -------------------------------------------------------------------------
  // 1. Legacy $1,000 -> UID migration preserves balance, captures preMigration*, retires legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_1', '1011111111', { legacyChecking: 1000, uidChecking: 0 });
    const res = await migrateLegacyAccountToUid({
      fs: fsMem as unknown as Firestore,
      userId: 'uid_1',
    });
    assert.strictEqual(res.status, 'MIGRATED');
    const uidAcc = fsMem.getDoc('accounts', 'uid_1')!;
    const legAcc = fsMem.getDoc('accounts', '1011111111')!;
    assert.strictEqual(uidAcc.checkingBalance, 1000);
    assert.strictEqual(uidAcc.totalBalance, 1000);
    assert.strictEqual(uidAcc.legacyMigrationCompleted, true);
    assert.strictEqual(uidAcc.migratedFromLegacyAccount, '1011111111');
    assert.strictEqual(hasExplicitLegacyMigrationCompleted(uidAcc), true);
    assertLegacyRetiredZero(fsMem, '1011111111', 'uid_1');
    assert.strictEqual(legAcc.preMigrationCheckingBalance, 1000);
    assert.strictEqual(legAcc.preMigrationTotalBalance, 1000);
    passed++;
  }

  // -------------------------------------------------------------------------
  // 2. Missing independent ownership proof (PAN-only match) rejected 403
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_2', '1022222222', {
      legacyChecking: 1500,
      uidChecking: 0,
      omitLegacyOwner: true,
    });
    // Strip email from legacy doc & omit userId so ONLY PAN matches
    const legRaw = fsMem.getDoc('accounts', '1022222222')!;
    delete legRaw.email;
    await fsMem.setDoc('accounts', '1022222222', legRaw);

    const migRes = await migrateLegacyAccountToUid({
      fs: fsMem as unknown as Firestore,
      userId: 'uid_2',
    });
    assert.strictEqual(migRes.status, 'OWNERSHIP_REJECTED');
    assert.strictEqual(migRes.errorCode, 'LEGACY_OWNERSHIP_VERIFICATION_FAILED');
    assert.strictEqual(fsMem.getDoc('accounts', '1022222222')!.checkingBalance, 1500);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_2')!.checkingBalance, 0);
    passed++;
  }

  // -------------------------------------------------------------------------
  // 3. Foreign userId on legacy doc rejected & legacy untouched
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_3', '1033333333', {
      legacyChecking: 2500,
      uidChecking: 0,
      legacyOwnerField: 'uid_foreign_other',
    });
    const migRes = await migrateLegacyAccountToUid({
      fs: fsMem as unknown as Firestore,
      userId: 'uid_3',
    });
    assert.strictEqual(migRes.status, 'OWNERSHIP_REJECTED');
    assert.strictEqual(fsMem.getDoc('accounts', '1033333333')!.checkingBalance, 2500);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_3')!.checkingBalance, 0);
    passed++;
  }

  // -------------------------------------------------------------------------
  // 4. Conflicting positive balances preserves both, flags conflict, writes alert & audit, aborts 409
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_4', '1044444444', {
      legacyChecking: 200,
      uidChecking: 500,
    });
    const depRes = await executeServerDeposit(
      { userId: 'uid_4', amount: 100, method: 'CARD', providerPaymentId: 'pi_conflict_4' },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(depRes.success, false);
    assert.strictEqual(depRes.errorCode, 'ACCOUNT_RECONCILIATION_REQUIRED');
    const uidAcc = fsMem.getDoc('accounts', 'uid_4')!;
    const legAcc = fsMem.getDoc('accounts', '1044444444')!;
    assert.strictEqual(uidAcc.checkingBalance, 500);
    assert.strictEqual(legAcc.checkingBalance, 200);
    assert.strictEqual(uidAcc.legacyReconciliationRequired, true);
    assert.strictEqual(uidAcc.legacyMigrationStatus, 'CONFLICT_PENDING_RECONCILIATION');
    const alert = fsMem.getDoc(RECONCILIATION_ALERTS_COLLECTION, 'uid_4')!;
    assert.strictEqual(alert.status, 'OPEN');
    assert.strictEqual(alert.uidBalancesSnapshot.totalBalance, 500);
    assert.strictEqual(alert.legacyBalancesSnapshot.totalBalance, 200);
    const audit = fsMem.getDoc(ADMIN_AUDIT_LOGS_COLLECTION, 'aud_reconcile_uid_4')!;
    assert.strictEqual(audit.action, 'ACCOUNT_RECONCILIATION_REQUIRED');
    assert.strictEqual(audit.result, 'FAILED');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 5. Migrated $0 UID stays $0 across shared selectors, snapshot coordinator, /balance, /auth/me
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_5', '1055555555', { legacyChecking: 1000, uidChecking: 0 });
    await migrateLegacyAccountToUid({ fs: fsMem as unknown as Firestore, userId: 'uid_5' });
    // Withdraw all $1,000 -> UID reaches legitimate $0.00
    const wRes = await executeServerWithdrawal(
      {
        userId: 'uid_5',
        amount: 1000,
        sourceAccountType: 'CHECKING',
        destinationType: 'CARD',
        destinationLabel: 'External Payout',
        accountOrIban: 'PAYOUT-001',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(wRes.success, true, `Withdrawal failed: ${JSON.stringify(wRes)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_5')!.checkingBalance, 0);

    // Even if a stale legacy doc still somehow carried balance or preMigrationCheckingBalance:
    const uidData = fsMem.getDoc('accounts', 'uid_5')!;
    const fakeStaleLegacy = { checkingBalance: 1000, totalBalance: 1000, userId: 'uid_5', permanentAccountNumber: '1055555555' };
    const sel = selectAuthoritativeAccountDocData({
      uid: 'uid_5',
      uidExists: true,
      uidData,
      legacyAccNumber: '1055555555',
      legacyExists: true,
      legacyData: fakeStaleLegacy,
    });
    assert.strictEqual(sel.source, 'uid');
    assert.strictEqual(sel.data!.checkingBalance, 0);

    const clientRead = await resolveClientAccountBalanceRead({
      userId: 'uid_5',
      userAccountNumber: '1055555555',
      readAccountDoc: async (docId) => {
        const d = docId === 'uid_5' ? uidData : fakeStaleLegacy;
        return { exists: true, data: d };
      },
    });
    assert.strictEqual(clientRead!.checkingBalance, 0);

    let coordMetrics: any = null;
    const coord = createAccountSnapshotCoordinator({
      uid: 'uid_5',
      legacyAccNumber: '1055555555',
      onUpdate: (m) => { coordMetrics = m; },
    });
    coord.onUidSnapshot(true, uidData);
    coord.onLegacySnapshot(true, fakeStaleLegacy);
    assert.strictEqual(coordMetrics.checkingBalance, 0);

    const resBal = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_5', email: 'uid_5@monvera.test' }, query: {} } as any,
      resBal as any,
      { firestore: fsMem as unknown as Firestore, isAdminFn: async () => false }
    );
    assert.strictEqual(resBal.statusCode, 200);
    assert.strictEqual(resBal.body.checkingBalance, 0);

    const resMe = createMockRes();
    await handleGetAuthMe(
      { auth: { uid: 'uid_5', email: 'uid_5@monvera.test' }, query: {}, headers: {} } as any,
      resMe as any,
      { firestore: fsMem as unknown as Firestore, isAdminFn: async () => false }
    );
    assert.strictEqual(resMe.statusCode, 200);
    assert.strictEqual(resMe.body.balanceMetrics.checkingBalance, 0);
    passed++;
  }

  // -------------------------------------------------------------------------
  // 6. Ordinary deposit onto legacy $1,000 -> $1,500 UID, legacy retired $0
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_6', '1066666666', { legacyChecking: 1000, uidChecking: 0 });
    const dep = await executeServerDeposit(
      { userId: 'uid_6', amount: 500, method: 'CARD', providerPaymentId: 'pi_dep_6' },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(dep.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_6')!.checkingBalance, 1500);
    assertLegacyRetiredZero(fsMem, '1066666666', 'uid_6');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 7. Withdrawal + 12h reversal on legacy ($1,000 -> $800 -> $1,000), legacy retired
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_7', '1077777777', { legacyChecking: 1000, uidChecking: null });
    const w = await executeServerWithdrawal(
      {
        userId: 'uid_7',
        amount: 200,
        sourceAccountType: 'CHECKING',
        destinationType: 'CARD',
        destinationLabel: 'External Payout',
        accountOrIban: 'PAYOUT-001',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(w.success, true, `Withdrawal failed: ${JSON.stringify(w)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_7')!.checkingBalance, 800);
    assertLegacyRetiredZero(fsMem, '1077777777', 'uid_7');

    const rev = await reverseServerFirestoreWithdrawal(w.transaction!.id, 'uid_7', {
      firestore: fsMem as unknown as Firestore,
      isAdminConfigured: () => true,
    });
    assert.strictEqual(rev.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_7')!.checkingBalance, 1000);
    assertLegacyRetiredZero(fsMem, '1077777777', 'uid_7');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 8. Internal transfer Checking <-> Savings uses legacy balance & retires legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_8', '1088888888', {
      legacyChecking: 1200,
      legacySavings: 300,
      uidChecking: 0,
    });
    const itRes = await executeServerInternalTransfer(
      {
        userId: 'uid_8',
        fromAccountType: 'CHECKING',
        toAccountType: 'SAVINGS',
        amount: 200,
        idempotencyKey: 'int_tx_8',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(itRes.success, true, `Internal transfer failed: ${JSON.stringify(itRes)}`);
    const uidAcc = fsMem.getDoc('accounts', 'uid_8')!;
    assert.strictEqual(uidAcc.checkingBalance, 1000);
    assert.strictEqual(uidAcc.savingsBalance, 500);
    assertLegacyRetiredZero(fsMem, '1088888888', 'uid_8');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 9. C2C transfer between legacy sender & legacy recipient migrates both cleanly
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_9s', '1099999901', { legacyChecking: 1000, uidChecking: 0 });
    await seedLegacyCustomer(fsMem, 'uid_9r', '1099999902', { legacyChecking: 400, uidChecking: 0 });
    const c2c = await executeServerTransfer(
      {
        senderUid: 'uid_9s',
        recipientIdentifier: '1099999902',
        recipientUserId: 'uid_9r',
        recipientAccountNumber: '1099999902',
        amount: 250,
        description: 'Legacy C2C',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(c2c.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_9s')!.checkingBalance, 750);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_9r')!.checkingBalance, 650);
    assertLegacyRetiredZero(fsMem, '1099999901', 'uid_9s');
    assertLegacyRetiredZero(fsMem, '1099999902', 'uid_9r');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 10. Admin transfer & admin dev funding credit on top of legacy & retire legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_10a', '1010101001', { legacyChecking: 600, uidChecking: 0 });
    const admTx = await executeServerAdminTransfer(
      {
        adminId: 'usr_admin',
        targetIdentifier: 'uid_10a',
        amount: 400,
        description: 'Admin credit',
        clientRequestId: 'adm_tx_10',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(admTx.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_10a')!.checkingBalance, 1000);
    assertLegacyRetiredZero(fsMem, '1010101001', 'uid_10a');

    await seedLegacyCustomer(fsMem, 'uid_10b', '1010101002', { legacyChecking: 300, uidChecking: 0 });
    const devTx = await executeServerAdminDevFunding(
      {
        adminId: 'usr_admin',
        targetUserId: 'uid_10b',
        amount: 700,
        reason: 'Dev test',
        targetAccountType: 'CHECKING',
        referenceId: 'dev_tx_10',
      },
      { firestore: fsMem as unknown as Firestore }
    );
    assert.strictEqual(devTx.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_10b')!.checkingBalance, 1000);
    assertLegacyRetiredZero(fsMem, '1010101002', 'uid_10b');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 11. Loan disbursement & loan repayment on legacy balance & retire legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_11a', '1011111001', { legacyChecking: 500, uidChecking: 0 });
    await fsMem.setDoc('loans', 'ln_11a', {
      id: 'ln_11a',
      userId: 'uid_11a',
      applicantName: 'Elena Vance',
      permanentAccountNumber: '1011111001',
      amount: 1000,
      termMonths: 12,
      interestRateAPR: 6,
      status: 'PENDING',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const ldRes = await executeServerLoanDisbursement(
      { loanId: 'ln_11a', adminId: 'usr_admin' },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(ldRes.success, true, `Loan disbursement failed: ${JSON.stringify(ldRes)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_11a')!.checkingBalance, 1500);
    assertLegacyRetiredZero(fsMem, '1011111001', 'uid_11a');

    await seedLegacyCustomer(fsMem, 'uid_11b', '1011111002', {
      legacyChecking: 1200,
      legacyLoan: 800,
      uidChecking: 0,
    });
    await fsMem.setDoc('loans', 'ln_11b', {
      id: 'ln_11b',
      userId: 'uid_11b',
      applicantName: 'Elena Vance',
      permanentAccountNumber: '1011111002',
      amount: 800,
      remainingBalance: 800,
      totalRepaid: 0,
      termMonths: 12,
      interestRateAPR: 6,
      status: 'ACTIVE',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const lrRes = await executeServerLoanRepayment(
      { loanId: 'ln_11b', userId: 'uid_11b', amount: 300 },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(lrRes.success, true, `Loan repayment failed: ${JSON.stringify(lrRes)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_11b')!.checkingBalance, 900);
    assertLegacyRetiredZero(fsMem, '1011111002', 'uid_11b');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 12. Investment creation & maturity on legacy balance & retire legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_12a', '1012121001', { legacyChecking: 2000, uidChecking: 0 });
    const icRes = await executeServerInvestmentCreation(
      {
        userId: 'uid_12a',
        authenticatedUid: 'uid_12a',
        termDays: 60,
        amount: 500,
        clientRequestId: 'inv_req_12a',
      },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(icRes.success, true, `Investment creation failed: ${JSON.stringify(icRes)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_12a')!.checkingBalance, 1500);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_12a')!.investedBalance, 500);
    assertLegacyRetiredZero(fsMem, '1012121001', 'uid_12a');

    await seedLegacyCustomer(fsMem, 'uid_12b', '1012121002', {
      legacyChecking: 400,
      legacyInvested: 1000,
      uidChecking: 0,
    });
    await fsMem.setDoc('investments', 'inv_12b', {
      id: 'inv_12b',
      userId: 'uid_12b',
      amount: 1000,
      expectedYield: 80,
      expectedMaturityValue: 1080,
      termDays: 30,
      status: 'ACTIVE',
      startDate: '2025-01-01T00:00:00.000Z',
      maturityDate: '2025-02-01T00:00:00.000Z',
      createdAt: '2025-01-01T00:00:00.000Z',
    });
    const imRes = await executeServerInvestmentMaturity(
      { investmentId: 'inv_12b', userId: 'uid_12b', authenticatedUid: 'uid_12b' },
      { firestore: fsMem as unknown as Firestore, isAdminConfigured: () => true }
    );
    assert.strictEqual(imRes.success, true, `Investment maturity failed: ${JSON.stringify(imRes)}`);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_12b')!.checkingBalance, 1480);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_12b')!.investedBalance, 0);
    assertLegacyRetiredZero(fsMem, '1012121002', 'uid_12b');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 13. Welcome reward payout ($1,000) onto legacy balance & retire legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_13', '1013131313', { legacyChecking: 10000, uidChecking: 0 });
    await fsMem.setDoc('transactions', 'tx_dep_13', {
      id: 'tx_dep_13',
      userId: 'uid_13',
      type: 'DEPOSIT',
      amount: 10000,
      currency: 'USD',
      status: 'COMPLETED',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const rwd = await evaluateAndProcessWelcomeReward('uid_13', {
      firestore: fsMem as unknown as Firestore,
      isAdminConfigured: () => true,
      persistNotification: noopNotify as any,
    });
    assert.strictEqual(rwd.status, 'PAID');
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_13')!.checkingBalance, 11000);
    assertLegacyRetiredZero(fsMem, '1013131313', 'uid_13');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 14. Check withdrawals (Admin Check & Wire Check) debit legacy & retire legacy
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_14a', '1014141001', { legacyChecking: 1500, uidChecking: 0 });
    const chkRes = await executeServerAdminCheckWithdrawal(
      {
        adminUid: 'usr_admin',
        adminEmail: 'admin@monvera.test',
        customerIdentifier: 'uid_14a',
        sourceAccountType: 'CHECKING',
        checkNumber: 'CHK-14001',
        payeeName: 'Acme Properties',
        amount: 400,
        idempotencyKey: 'chk_idemp_14a',
      },
      { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
    );
    assert.strictEqual(chkRes.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_14a')!.checkingBalance, 1100);
    assertLegacyRetiredZero(fsMem, '1014141001', 'uid_14a');

    await seedLegacyCustomer(fsMem, 'uid_14b', '1014141002', { legacyChecking: 2000, uidChecking: 0 });
    const wchkRes = await executeServerWireCheckWithdrawal(
      {
        userId: 'uid_14b',
        bankName: 'Regions Bank',
        destinationBankAccountNumber: '1234567890',
        destinationBankRoutingNumber: '021000021',
        fullLegalName: 'Elena Vance',
        residentialAddress: '100 Main St, New York, NY 10001',
        email: 'uid_14b@monvera.test',
        phoneNumber: '+15551234567',
        sourceAccountType: 'CHECKING',
        amount: 600,
        idempotencyKey: 'wchk_idemp_14b',
      },
      { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
    );
    assert.strictEqual(wchkRes.success, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_14b')!.checkingBalance, 1400);
    assertLegacyRetiredZero(fsMem, '1014141002', 'uid_14b');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 15. Grant Programme credits $2,000 onto $1,000 legacy -> $3,000 UID, debits reserve, retires legacy;
  //     conflict halts cleanly without reserve debit
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_15a', '1015151001', { legacyChecking: 1000, uidChecking: 0 });
    await fsMem.setDoc(GRANT_RESERVES_COLLECTION, DEFAULT_GRANT_RESERVE_ID, {
      id: DEFAULT_GRANT_RESERVE_ID,
      fundingAuthorized: true,
      verifiedFundingSource: 'Monvera Reserve Pool',
      availableBalance: 10000,
      disbursedBalance: 0,
      creditedGrantCount: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await fsMem.setDoc(GRANT_COLLECTION, 'grnt_15a0', {
      id: 'grnt_15a0',
      referenceNumber: 'MV-GRNT-2026-15A',
      programmeId: DEFAULT_GRANT_RESERVE_ID,
      userId: 'uid_15a',
      permanentAccountNumber: '1015151001',
      fullLegalName: 'Elena Vance',
      country: 'United States',
      countryCode: 'US',
      email: 'uid_15a@monvera.test',
      phone: '+15550001111',
      residentialAddress: '100 Main St',
      requestedAmount: 2000,
      approvedAmount: null,
      currency: 'USD',
      purpose: 'Expansion',
      explanation: 'Grant purpose explanation',
      hasSupportedDebitCard: true,
      debitCardNetwork: 'VISA',
      declarationsAccepted: true,
      consentAccepted: true,
      internationalComplianceAcknowledged: true,
      status: 'PENDING_REVIEW',
      paymentStatus: 'PENDING_REVIEW',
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
      auditTrail: [],
      submittedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const grAppr = await reviewGrantApplication(
      {
        grantId: 'grnt_15a0',
        adminUid: 'usr_admin',
        adminEmail: 'admin@monvera.test',
        payload: { decision: 'APPROVE', approvedAmount: 2000, reviewNotes: 'Approved' },
      },
      { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
    );
    assert.strictEqual(grAppr.creditedNow, false);
    assert.strictEqual(grAppr.application.status, 'APPROVED');

    const grRes = await updateGrantPaymentStatus(
      {
        grantId: 'grnt_15a0',
        adminUid: 'usr_admin',
        adminEmail: 'admin@monvera.test',
        payload: { paymentStatus: 'PAID', reviewNotes: 'Disbursed' },
      },
      { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
    );
    assert.strictEqual(grRes.creditedNow, true);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_15a')!.checkingBalance, 3000);
    assert.strictEqual(fsMem.getDoc(GRANT_RESERVES_COLLECTION, DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 8000);
    assertLegacyRetiredZero(fsMem, '1015151001', 'uid_15a');

    // Conflict case on Grant Programme halts without debiting reserve
    await seedLegacyCustomer(fsMem, 'uid_15b', '1015151002', { legacyChecking: 200, uidChecking: 500 });
    await fsMem.setDoc(GRANT_COLLECTION, 'grnt_15b0', {
      ...fsMem.getDoc(GRANT_COLLECTION, 'grnt_15a0')!,
      id: 'grnt_15b0',
      referenceNumber: 'MV-GRNT-2026-15B',
      userId: 'uid_15b',
      permanentAccountNumber: '1015151002',
      email: 'uid_15b@monvera.test',
      status: 'PENDING_REVIEW',
      paymentStatus: 'PENDING_REVIEW',
      credited: false,
      creditedAmount: null,
      creditedTransactionId: null,
      paidAt: null,
    });
    await reviewGrantApplication(
      {
        grantId: 'grnt_15b0',
        adminUid: 'usr_admin',
        adminEmail: 'admin@monvera.test',
        payload: { decision: 'APPROVE', approvedAmount: 2000 },
      },
      { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
    );
    let grantConflictErr: any = null;
    try {
      await updateGrantPaymentStatus(
        {
          grantId: 'grnt_15b0',
          adminUid: 'usr_admin',
          adminEmail: 'admin@monvera.test',
          payload: { paymentStatus: 'PAID' },
        },
        { firestore: fsMem as unknown as Firestore, persistNotification: noopNotify as any }
      );
    } catch (e) {
      grantConflictErr = e;
    }
    assert(grantConflictErr, 'Expected conflict error on grant disbursement');
    assert.strictEqual(grantConflictErr.errorCode, 'ACCOUNT_RECONCILIATION_REQUIRED');
    assert.strictEqual(fsMem.getDoc(GRANT_RESERVES_COLLECTION, DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 8000);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_15b')!.checkingBalance, 500);
    assert.strictEqual(fsMem.getDoc('accounts', '1015151002')!.checkingBalance, 200);
    passed++;
  }

  // -------------------------------------------------------------------------
  // 16. Registration recovery consolidates legacy atomically without zeroing it
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await seedLegacyCustomer(fsMem, 'uid_16', '1016161616', {
      legacyChecking: 2750,
      uidChecking: null, // UID doc absent before registration recovery
    });
    const resReg = createMockRes();
    await handleAuthRegister(
      {
        auth: { uid: 'uid_16', email: 'uid_16@monvera.test' },
        headers: {},
        body: {
          recovery: true,
          firstName: 'Elena',
          lastName: 'Vance',
          email: 'uid_16@monvera.test',
          permanentAccountNumber: '1016161616',
        },
      } as any,
      resReg as any,
      { firestore: fsMem as unknown as Firestore, isAdminFn: async () => false }
    );
    assert.strictEqual(resReg.statusCode, 200);
    assert.strictEqual(resReg.body.balanceMetrics.checkingBalance, 2750);
    assert.strictEqual(fsMem.getDoc('accounts', 'uid_16')!.checkingBalance, 2750);
    assertLegacyRetiredZero(fsMem, '1016161616', 'uid_16');
    passed++;
  }

  // -------------------------------------------------------------------------
  // 17. GET /api/admin/audit-logs merges Firestore + memory newest-first, deduplicates & sanitizes
  // -------------------------------------------------------------------------
  {
    const fsMem = new MockFirestore();
    await fsMem.setDoc(ADMIN_AUDIT_LOGS_COLLECTION, 'aud_fs_1', {
      id: 'aud_fs_1',
      adminId: 'usr_admin',
      adminName: 'admin@monvera.test',
      action: 'GRANT_CREDITED',
      targetUserId: 'uid_15a',
      targetAccountNumber: '1015151001',
      amount: 2000,
      reason: 'Grant credited cleanly',
      ipAddress: '10.0.0.1',
      result: 'SUCCESS',
      timestamp: '2026-12-13T10:00:00.000Z',
      secretInternalToken: 'MUST_NOT_LEAK',
    });
    await fsMem.setDoc(ADMIN_AUDIT_LOGS_COLLECTION, 'aud_dup', {
      id: 'aud_dup',
      adminId: 'SYSTEM_GUARD',
      adminName: 'System Integrity Guard',
      action: 'ACCOUNT_RECONCILIATION_REQUIRED',
      targetUserId: 'uid_4',
      targetAccountNumber: '1044444444',
      reason: 'Conflict detected',
      result: 'FAILED',
      timestamp: '2026-12-13T11:00:00.000Z',
    });

    const memLogs = [
      {
        id: 'aud_dup',
        adminId: 'MEM',
        adminName: 'Duplicate Should Be Ignored',
        action: 'OTHER',
        reason: 'Old duplicate',
        timestamp: '2026-12-12T00:00:00.000Z',
        ipAddress: '127.0.0.1',
        result: 'SUCCESS' as const,
      },
      {
        id: 'aud_mem_2',
        adminId: 'usr_admin',
        adminName: 'Super Admin',
        action: 'KYC_APPROVED',
        targetUserId: 'uid_1',
        reason: 'Verified ID',
        timestamp: '2026-12-13T09:00:00.000Z',
        ipAddress: '127.0.0.1',
        result: 'SUCCESS' as const,
      },
    ];

    const resAudit = createMockRes();
    await handleGetAdminAuditLogs({} as any, resAudit as any, {
      firestore: fsMem as unknown as Firestore,
      memoryAuditLogs: memLogs,
    });
    assert.strictEqual(resAudit.statusCode, 200);
    const logs = resAudit.body.auditLogs as any[];
    assert.strictEqual(logs.length, 3);
    assert.deepStrictEqual(
      logs.map((l) => l.id),
      ['aud_dup', 'aud_fs_1', 'aud_mem_2']
    );
    assert.strictEqual(logs[0].result, 'FAILED');
    assert.strictEqual(logs[1].targetAccountNumber, '•••• 1001');
    assert.strictEqual('secretInternalToken' in logs[1], false);

    // Safe fallback if Firestore throws
    fsMem.throwOnCollectionGet = ADMIN_AUDIT_LOGS_COLLECTION;
    const resFallback = createMockRes();
    await handleGetAdminAuditLogs({} as any, resFallback as any, {
      firestore: fsMem as unknown as Firestore,
      memoryAuditLogs: memLogs,
    });
    assert.strictEqual(resFallback.statusCode, 200);
    assert.strictEqual(resFallback.body.auditLogs.length, 2);
    passed++;
  }

  console.log(`ALL ${passed}/17 LEGACY MIGRATION & ADMIN AUDIT INTEGRATION TESTS PASSED.`);
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
