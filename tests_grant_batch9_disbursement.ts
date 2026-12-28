import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  createGrantApplication,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  getCustomerGrantApplicationsWithEligibility,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_RESERVES_COLLECTION,
  GRANT_RESERVE_LEDGER_COLLECTION,
  GRANT_LEDGER_COLLECTION,
  GRANT_ACTIVE_LOCKS_COLLECTION,
  SUPPORT_MESSAGES_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import { createGrantRouter } from './server/grantRoutes';
import { db } from './server/db';
import type { CreateGrantApplicationPayload, GrantDebitCardNetwork } from './src/types/grant';

function cloneWithSpecials<T>(value: T): T {
  if (value === undefined || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneWithSpecials(item)) as unknown as T;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value as Record<string, any>)) {
    out[k] = cloneWithSpecials(v);
  }
  return out as T;
}

/**
 * Concurrency-faithful in-memory Firestore supporting:
 * - Strict read-before-write enforcement
 * - Optimistic concurrency version checks with automatic transaction retry
 * - Atomic commit/rollback semantics
 * - Simulated commit failure & per-collection write failure
 */
function createConcurrentInMemoryFirestore() {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  const versions = new Map<string, number>();
  let failNextCommit = false;
  let failNextWriteCol: string | null = null;
  let commitPauseResolve: (() => void) | null = null;
  let commitPausePromise: Promise<void> | null = null;
  let commitCount = 0;

  const docKey = (col: string, id: string) => `${col}/${id}`;
  const getVersion = (col: string, id: string) => versions.get(docKey(col, id)) ?? 0;
  const bumpVersion = (col: string, id: string) => {
    const k = docKey(col, id);
    versions.set(k, (versions.get(k) ?? 0) + 1);
  };

  const ensureCol = (name: string) => {
    if (!collections.has(name)) collections.set(name, new Map());
    return collections.get(name)!;
  };

  const makeRef = (colName: string, docId: string): any => ({
    id: docId,
    path: `${colName}/${docId}`,
    __col: colName,
    get: async () => {
      const data = ensureCol(colName).get(docId);
      return {
        id: docId,
        exists: data !== undefined,
        data: () => cloneWithSpecials(data),
        ref: makeRef(colName, docId),
      };
    },
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      if (failNextWriteCol === colName) {
        failNextWriteCol = null;
        throw new Error(`SIMULATED_WRITE_ERROR:${colName}`);
      }
      const prev = opts?.merge ? ensureCol(colName).get(docId) || {} : {};
      ensureCol(colName).set(docId, { ...cloneWithSpecials(prev), ...cloneWithSpecials(data) });
      bumpVersion(colName, docId);
    },
    update: async (data: Record<string, any>) => {
      const prev = ensureCol(colName).get(docId);
      if (!prev) throw new Error(`NOT_FOUND:${colName}/${docId}`);
      ensureCol(colName).set(docId, { ...cloneWithSpecials(prev), ...cloneWithSpecials(data) });
      bumpVersion(colName, docId);
    },
    delete: async () => {
      ensureCol(colName).delete(docId);
      bumpVersion(colName, docId);
    },
  });

  const makeQuery = (colName: string, filters: Array<[string, string, any]> = []): any => ({
    where: (field: string, op: string, val: any) => makeQuery(colName, [...filters, [field, op, val]]),
    orderBy: () => makeQuery(colName, filters),
    limit: () => makeQuery(colName, filters),
    get: async () => {
      const docs: any[] = [];
      for (const [docId, data] of ensureCol(colName).entries()) {
        let matched = true;
        for (const [field, op, val] of filters) {
          if (op === '==' && data?.[field] !== val) matched = false;
          if (op === 'in' && (!Array.isArray(val) || !val.includes(data?.[field]))) matched = false;
        }
        if (matched) docs.push({ id: docId, exists: true, data: () => cloneWithSpecials(data), ref: makeRef(colName, docId) });
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  const firestore: any = {
    collection: (colName: string) => ({
      doc: (docId?: string) => makeRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 10)}`),
      where: (field: string, op: string, val: any) => makeQuery(colName, [[field, op, val]]),
      orderBy: () => makeQuery(colName),
      get: async () => makeQuery(colName).get(),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const maxAttempts = 5;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let wrote = false;
        const readVersions = new Map<string, number>();
        const ops: Array<{ col: string; id: string; apply: () => void }> = [];
        const tx = {
          get: async (refOrQuery: any) => {
            assert.equal(wrote, false, 'Firestore read-after-write violation');
            if (typeof refOrQuery.where === 'function' || !refOrQuery.__col) {
              return refOrQuery.get();
            }
            const k = docKey(refOrQuery.__col, refOrQuery.id);
            if (!readVersions.has(k)) {
              readVersions.set(k, getVersion(refOrQuery.__col, refOrQuery.id));
            }
            return refOrQuery.get();
          },
          set: (r: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
            wrote = true;
            ops.push({
              col: r.__col,
              id: r.id,
              apply: () => {
                if (failNextWriteCol === r.__col) {
                  failNextWriteCol = null;
                  throw new Error(`SIMULATED_TX_WRITE_ERROR:${r.__col}`);
                }
                const prev = opts?.merge ? ensureCol(r.__col).get(r.id) || {} : {};
                ensureCol(r.__col).set(r.id, { ...cloneWithSpecials(prev), ...cloneWithSpecials(data) });
                bumpVersion(r.__col, r.id);
              },
            });
          },
          update: (r: any, data: Record<string, any>) => {
            wrote = true;
            ops.push({
              col: r.__col,
              id: r.id,
              apply: () => {
                const prev = ensureCol(r.__col).get(r.id);
                if (!prev) throw new Error(`NOT_FOUND:${r.path}`);
                ensureCol(r.__col).set(r.id, { ...cloneWithSpecials(prev), ...cloneWithSpecials(data) });
                bumpVersion(r.__col, r.id);
              },
            });
          },
          delete: (r: any) => {
            wrote = true;
            ops.push({
              col: r.__col,
              id: r.id,
              apply: () => {
                ensureCol(r.__col).delete(r.id);
                bumpVersion(r.__col, r.id);
              },
            });
          },
        };

        const result = await fn(tx);

        // Allow concurrent tests to interleave between read and commit
        if (commitPausePromise && ops.length > 0) {
          await commitPausePromise;
        }

        // Verify read set versions (OCC conflict detection)
        let conflicted = false;
        for (const [k, v] of readVersions.entries()) {
          if ((versions.get(k) ?? 0) !== v) {
            conflicted = true;
            break;
          }
        }
        if (conflicted) {
          if (attempt === maxAttempts - 1) throw new Error('ABORTED: Transaction contention exhausted retries');
          continue;
        }

        if (ops.length > 0 && failNextCommit) {
          failNextCommit = false;
          throw new Error('SIMULATED_COMMIT_FAILURE');
        }

        for (const op of ops) op.apply();
        if (ops.length > 0) commitCount++;
        return result;
      }
    },
    _col: (name: string) => ensureCol(name),
    _failNextCommit: () => {
      failNextCommit = true;
    },
    _failNextWriteOnCollection: (col: string) => {
      failNextWriteCol = col;
    },
    _enableCommitPause: () => {
      commitPausePromise = new Promise<void>((res) => {
        commitPauseResolve = res;
      });
    },
    _releaseCommitPause: () => {
      if (commitPauseResolve) {
        commitPauseResolve();
        commitPauseResolve = null;
      }
      commitPausePromise = null;
    },
    _getCommitCount: () => commitCount,
  };

  return firestore;
}

function seedCustomer(
  fsMem: ReturnType<typeof createConcurrentInMemoryFirestore>,
  uid: string,
  fullName: string,
  acct: string,
  bal = 1000,
  extraAccFields: Record<string, any> = {}
) {
  fsMem._col('users').set(uid, {
    uid,
    email: `${uid}@monvera.test`,
    fullName,
    kycFullName: fullName,
    role: 'customer',
    permanentAccountNumber: acct,
    accountNumber: acct,
  });
  fsMem._col('accounts').set(uid, {
    userId: uid,
    permanentAccountNumber: acct,
    checkingBalance: bal,
    savingsBalance: 0,
    investedBalance: 0,
    accruedEarnings: 0,
    totalBalance: bal,
    availableBalance: bal,
    pendingBalance: 0,
    loanBalance: 0,
    accounts: [{ id: `chk_${uid}`, type: 'CHECKING', accountNumber: acct, balance: bal, availableBalance: bal, status: 'ACTIVE' }],
    creditedGrants: {},
    ...extraAccFields,
  });
}

function seedAdmin(fsMem: ReturnType<typeof createConcurrentInMemoryFirestore>, uid: string, acct = '9999000011', bal = 5000) {
  fsMem._col('users').set(uid, {
    uid,
    email: `${uid}@monvera.test`,
    fullName: 'Monvera Admin',
    role: 'admin',
    permanentAccountNumber: acct,
    accountNumber: acct,
  });
  fsMem._col('accounts').set(uid, {
    userId: uid,
    permanentAccountNumber: acct,
    checkingBalance: bal,
    savingsBalance: 0,
    investedBalance: 0,
    accruedEarnings: 0,
    totalBalance: bal,
    availableBalance: bal,
    pendingBalance: 0,
    loanBalance: 0,
    accounts: [{ id: `chk_${uid}`, type: 'CHECKING', accountNumber: acct, balance: bal, availableBalance: bal, status: 'ACTIVE' }],
    creditedGrants: {},
  });
}

function seedReserve(
  fsMem: ReturnType<typeof createConcurrentInMemoryFirestore>,
  available: number,
  active = true,
  extra: Record<string, any> = {}
) {
  fsMem._col(GRANT_RESERVES_COLLECTION).set(DEFAULT_GRANT_RESERVE_ID, {
    id: DEFAULT_GRANT_RESERVE_ID,
    name: 'Monvera Grant Reserve',
    currency: 'USD',
    availableBalance: available,
    totalDeposited: available,
    totalDisbursed: 0,
    fundingSource: 'Endowment',
    verifiedFundingSource: active ? 'Monvera Authorized Grant Reserve' : null,
    fundingAuthorized: active,
    active,
    updatedAt: new Date().toISOString(),
    ...extra,
  });
}

function makePayload(overrides: Partial<CreateGrantApplicationPayload> = {}): CreateGrantApplicationPayload {
  return {
    fullLegalName: 'Amara Okafor',
    country: 'United States',
    email: 'amara@monvera.test',
    phone: '+1 555 011 9090',
    residentialAddress: '200 Market St, San Francisco, CA 94105',
    requestedAmount: 15000,
    purpose: 'Business Expansion',
    explanation: 'Expanding local manufacturing equipment and hiring two permanent production associates.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA' as GrantDebitCardNetwork,
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

async function runTests() {
  console.log('Running MONVERA Batch 9 Grant Disbursement Failure Repair & Verification Tests (19 Cases)...\n');
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`✓ ${passed}. ${name}`);
  };

  const trackedSupportIds = new Set<string>();
  const trackSupport = (fsMem: ReturnType<typeof createConcurrentInMemoryFirestore>) => {
    for (const id of fsMem._col(SUPPORT_MESSAGES_COLLECTION).keys()) trackedSupportIds.add(id);
  };

  const fsMain = createConcurrentInMemoryFirestore();
  seedAdmin(fsMain, 'b9_admin_1', '9999000011', 5000);
  seedCustomer(fsMain, 'b9_cust_1', 'Amara Okafor', '3000001001', 1200);
  seedCustomer(fsMain, 'b9_cust_2', 'Daniel Mensah', '3000001002', 500);
  seedCustomer(fsMain, 'b9_cust_3', 'Sofia Martinez', '3000001003', 800, { creditedGrants: { grnt_prev_map_1: true } });
  seedCustomer(fsMain, 'b9_cust_4', 'Liam Chen', '3000001004', 800, { creditedGrants: ['grnt_prev_arr_1'] });
  seedCustomer(fsMain, 'b9_cust_5', 'Nadia Patel', '3000001005', 200);
  seedCustomer(fsMain, 'b9_cust_6', 'Victor Gomez', '3000001006', 400);
  seedCustomer(fsMain, 'b9_cust_7', 'Grace Lin', '3000001007', 600);
  seedCustomer(fsMain, 'b9_cust_8', 'Tobi Ade', '3000001008', 900);
  seedCustomer(fsMain, 'b9_cust_9', 'Hannah Brooks', '3000001009', 100);
  seedReserve(fsMain, 200000, true);

  const deps: GrantServiceDeps = { firestore: fsMain as any, isAdminConfigured: () => true };

  // 1. Stage 1 APPROVE with funded authorized reserve stays APPROVED / credited: false (NO auto-credit)
  let app1!: Awaited<ReturnType<typeof createGrantApplication>>;
  await check('Stage 1 APPROVE never auto-credits or debits reserve even when reserve is funded', async () => {
    app1 = await createGrantApplication(
      { authenticatedUid: 'b9_cust_1', payload: makePayload({ requestedAmount: 15000 }) },
      deps
    );
    const approveRes = await reviewGrantApplication(
      { grantId: app1.id, adminUid: 'b9_admin_1', adminEmail: 'b9_admin_1@monvera.test', payload: { decision: 'APPROVE', approvedAmount: 12000 } },
      deps
    );
    assert.equal(approveRes.creditedNow, false);
    assert.equal(approveRes.application.status, 'APPROVED');
    assert.equal(approveRes.application.paymentStatus, 'AWAITING_FUNDING');
    assert.equal(approveRes.application.credited, false);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.checkingBalance, 1200);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 200000);
    assert.equal(fsMain._col('transactions').get(`tx_grant_${app1.id}`), undefined);
    assert.equal(fsMain._col(GRANT_LEDGER_COLLECTION).get(`gle_${app1.id}`), undefined);
    assert.equal(fsMain._col(GRANT_RESERVE_LEDGER_COLLECTION).get(`grl_disb_${app1.id}`), undefined);
    const approvalMsg = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_approved_${app1.id}`);
    assert.ok(approvalMsg, 'Stage 1 approval support message must be sent');
    assert.ok(approvalMsg!.message.includes('not yet been credited'));
    trackSupport(fsMain);
  });

  // 2. Stage 2 PAID disburses atomically and persists all financial records
  await check('Stage 2 PAID atomically credits customer, debits reserve, and writes all ledgers + outbox', async () => {
    const res = await updateGrantPaymentStatus(
      { grantId: app1.id, adminUid: 'b9_admin_1', adminEmail: 'b9_admin_1@monvera.test', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(res.creditedNow, true);
    assert.equal(res.isDuplicateCredit, false);
    assert.equal(res.application.status, 'PAID');
    assert.equal(res.application.paymentStatus, 'PAID');
    assert.equal(res.application.credited, true);
    assert.equal(res.application.creditedAmount, 12000);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.checkingBalance, 13200);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.availableBalance, 13200);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.totalBalance, 13200);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 188000);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.totalDisbursed, 12000);
    assert.ok(fsMain._col('transactions').get(`tx_grant_${app1.id}`));
    assert.ok(fsMain._col(GRANT_LEDGER_COLLECTION).get(`gle_${app1.id}`));
    assert.ok(fsMain._col(GRANT_RESERVE_LEDGER_COLLECTION).get(`grl_disb_${app1.id}`));
    assert.equal(fsMain._col(GRANT_ACTIVE_LOCKS_COLLECTION).get('b9_cust_1')?.hasPaidGrant, true);
    const outboxDocs = Array.from(fsMain._col('notification_outbox').values()).filter(
      (o: any) => o.transactionId === `tx_grant_${app1.id}` && o.dispatchType === 'MONEY_RECEIVED'
    );
    assert.equal(outboxDocs.length, 1, 'MONEY_RECEIVED outbox record must be enqueued atomically');
    const audits = Array.from(fsMain._col('admin_audit_logs').values()).filter((a: any) => a.grantId === app1.id);
    assert.ok(audits.length >= 2, 'Central admin audit entries must exist');
    trackSupport(fsMain);
  });

  // 3. Exact approved amount credited (reduced approved amount < requested amount)
  await check('Exact reduced approved amount (not requested amount) is credited and recorded', () => {
    const tx = fsMain._col('transactions').get(`tx_grant_${app1.id}`)!;
    const gle = fsMain._col(GRANT_LEDGER_COLLECTION).get(`gle_${app1.id}`)!;
    const grl = fsMain._col(GRANT_RESERVE_LEDGER_COLLECTION).get(`grl_disb_${app1.id}`)!;
    assert.equal(tx.amount, 12000);
    assert.equal(gle.amount, 12000);
    assert.equal(grl.amount, -12000);
    assert.equal(tx.userId, 'b9_cust_1');
  });

  // 4. Admin account is NOT credited
  await check('Disbursement never credits the acting administrator account', () => {
    assert.equal(fsMain._col('accounts').get('b9_admin_1')!.checkingBalance, 5000);
    assert.equal(fsMain._col('accounts').get('b9_admin_1')!.totalBalance, 5000);
  });

  // 5. Legacy account migration uses authoritative effectivePan across account, tx, ledger, audit, and message
  await check('Legacy account migration persists authoritative effectivePan consistently everywhere', async () => {
    const legacyUid = 'b9_cust_legacy';
    const legacyPan = '4000005555';
    fsMain._col('users').set(legacyUid, {
      uid: legacyUid,
      email: 'legacy@monvera.test',
      fullName: 'Legacy Customer',
      role: 'customer',
      permanentAccountNumber: legacyPan,
      accountNumber: legacyPan,
    });
    // Legacy account stored under account number doc ID instead of UID
    fsMain._col('accounts').set(legacyPan, {
      userId: legacyUid,
      permanentAccountNumber: legacyPan,
      checkingBalance: 750,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 750,
      availableBalance: 750,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [{ id: `chk_${legacyPan}`, type: 'CHECKING', accountNumber: legacyPan, balance: 750, availableBalance: 750, status: 'ACTIVE' }],
    });
    const appLeg = await createGrantApplication(
      { authenticatedUid: legacyUid, payload: makePayload({ fullLegalName: 'Legacy Customer', email: 'legacy@monvera.test', requestedAmount: 5000 }) },
      deps
    );
    await reviewGrantApplication(
      { grantId: appLeg.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 5000 } },
      deps
    );
    const resLeg = await updateGrantPaymentStatus(
      { grantId: appLeg.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(resLeg.creditedNow, true);
    const migratedAcc = fsMain._col('accounts').get(legacyUid)!;
    const txLeg = fsMain._col('transactions').get(`tx_grant_${appLeg.id}`)!;
    const msgLeg = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_disbursed_tx_grant_${appLeg.id}`)!;
    assert.equal(migratedAcc.checkingBalance, 5750);
    assert.equal(migratedAcc.permanentAccountNumber, legacyPan);
    assert.equal(txLeg.recipientAccountNumber, legacyPan);
    assert.equal(msgLeg.userAccountNumber, legacyPan);
    trackSupport(fsMain);
  });

  // 6. creditedGrants object-map AND array formats both preserve existing keys and block duplicates
  await check('creditedGrants supports both object-map and array formats without dropping prior history', async () => {
    const appMap = await createGrantApplication(
      { authenticatedUid: 'b9_cust_3', payload: makePayload({ fullLegalName: 'Sofia Martinez', email: 'sofia@monvera.test', requestedAmount: 3000 }) },
      deps
    );
    await reviewGrantApplication({ grantId: appMap.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 3000 } }, deps);
    const resMap = await updateGrantPaymentStatus({ grantId: appMap.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(resMap.creditedNow, true);
    const cgMap = fsMain._col('accounts').get('b9_cust_3')!.creditedGrants;
    assert.equal(cgMap.grnt_prev_map_1, true, 'Existing object-map entry must be preserved');
    assert.ok(cgMap[appMap.id], 'New grantId must be added to object map');

    const appArr = await createGrantApplication(
      { authenticatedUid: 'b9_cust_4', payload: makePayload({ fullLegalName: 'Liam Chen', email: 'liam@monvera.test', requestedAmount: 3000 }) },
      deps
    );
    await reviewGrantApplication({ grantId: appArr.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 3000 } }, deps);
    const resArr = await updateGrantPaymentStatus({ grantId: appArr.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(resArr.creditedNow, true);
    const cgArr = fsMain._col('accounts').get('b9_cust_4')!.creditedGrants;
    assert.ok(Array.isArray(cgArr), 'Existing array format must stay array');
    assert.ok(cgArr.includes('grnt_prev_arr_1'), 'Existing array entry must be preserved');
    assert.ok(cgArr.includes(appArr.id), 'New grantId must be appended to array');

    // Verify pre-existing creditedGrants entry blocks duplicate credit on an APPROVED grant sharing that ID
    const dupId = 'grnt_prev_map_1';
    fsMain._col('grant_applications').set(dupId, {
      id: dupId,
      referenceNumber: 'MGP-DUP-MAP',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_3',
      fullLegalName: 'Sofia Martinez',
      email: 'sofia@monvera.test',
      permanentAccountNumber: '3000001003',
      requestedAmount: 2000,
      approvedAmount: 2000,
      currency: 'USD',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    const dupCheck = await updateGrantPaymentStatus({ grantId: dupId, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(dupCheck.creditedNow, false);
    assert.equal(dupCheck.isDuplicateCredit, true);
    assert.equal(fsMain._col('accounts').get('b9_cust_3')!.checkingBalance, 3800);
    trackSupport(fsMain);
  });

  // 7. Double-click / rapid repeated PAID calls credit only once
  await check('Rapid repeated PAID calls credit only once and return idempotent duplicate result', async () => {
    const resBefore = fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance;
    const r1 = await updateGrantPaymentStatus({ grantId: app1.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    const r2 = await updateGrantPaymentStatus({ grantId: app1.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(r1.creditedNow, false);
    assert.equal(r1.isDuplicateCredit, true);
    assert.equal(r2.creditedNow, false);
    assert.equal(r2.isDuplicateCredit, true);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.checkingBalance, 13200);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, resBefore);
  });

  // 8. Concurrent simultaneous Promise.all disbursement requests credit only once (OCC)
  await check('Concurrent simultaneous disbursement requests credit only once via transaction OCC', async () => {
    const appConc = await createGrantApplication(
      { authenticatedUid: 'b9_cust_2', payload: makePayload({ fullLegalName: 'Daniel Mensah', email: 'daniel@monvera.test', requestedAmount: 7000 }) },
      deps
    );
    await reviewGrantApplication({ grantId: appConc.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 7000 } }, deps);
    const balBefore = fsMain._col('accounts').get('b9_cust_2')!.checkingBalance;
    const resBefore = fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance;

    fsMain._enableCommitPause();
    const p1 = updateGrantPaymentStatus({ grantId: appConc.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    const p2 = updateGrantPaymentStatus({ grantId: appConc.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    await new Promise((r) => setTimeout(r, 20));
    fsMain._releaseCommitPause();

    const [a, b] = await Promise.all([p1, p2]);
    const creditedCount = [a, b].filter((r) => r.creditedNow).length;
    const dupCount = [a, b].filter((r) => r.isDuplicateCredit).length;
    assert.equal(creditedCount, 1, 'Exactly one concurrent request may credit');
    assert.equal(dupCount, 1, 'Second concurrent request must see duplicate protection');
    assert.equal(fsMain._col('accounts').get('b9_cust_2')!.checkingBalance, balBefore + 7000);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, resBefore - 7000);
    const disbMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter(
      (m: any) => m.id === `msg_grant_disbursed_tx_grant_${appConc.id}`
    );
    assert.equal(disbMsgs.length, 1);
    trackSupport(fsMain);
  });

  // 9. Retry on already-PAID grant with missing/tampered approvedAmount still returns truthful duplicate without failing
  await check('Already-PAID fast-path succeeds idempotently even if approvedAmount was subsequently tampered', async () => {
    const paidTamperId = 'grnt_b9_paid_tamper';
    fsMain._col('grant_applications').set(paidTamperId, {
      id: paidTamperId,
      referenceNumber: 'MGP-PAID-TAMPER',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_1',
      fullLegalName: 'Amara Okafor',
      email: 'amara@monvera.test',
      permanentAccountNumber: '3000001001',
      requestedAmount: 1000,
      approvedAmount: null,
      currency: 'USD',
      status: 'PAID',
      paymentStatus: 'PAID',
      credited: true,
      creditedTransactionId: `tx_grant_${paidTamperId}`,
      paymentReference: 'MV-GRNT-PAY-MGP-PAID-TAMPER',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    const res = await updateGrantPaymentStatus({ grantId: paidTamperId, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(res.creditedNow, false);
    assert.equal(res.isDuplicateCredit, true);
    assert.equal(fsMain._col('accounts').get('b9_cust_1')!.checkingBalance, 13200);
  });

  // 10. Partial prior ledger (gle_${id}) or reserve disbursement (grl_disb_${id}) reconciles without double-crediting
  await check('Partial prior grant_ledger_entries or grant_reserve_ledger reconciles to PAID without double credit', async () => {
    const partialLedgerId = 'grnt_b9_partial_gle';
    fsMain._col('grant_applications').set(partialLedgerId, {
      id: partialLedgerId,
      referenceNumber: 'MGP-PART-GLE',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_5',
      fullLegalName: 'Nadia Patel',
      email: 'nadia@monvera.test',
      permanentAccountNumber: '3000001005',
      requestedAmount: 2000,
      approvedAmount: 2000,
      currency: 'USD',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    fsMain._col(GRANT_LEDGER_COLLECTION).set(`gle_${partialLedgerId}`, { id: `gle_${partialLedgerId}`, amount: 2000 });
    const rGle = await updateGrantPaymentStatus({ grantId: partialLedgerId, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(rGle.creditedNow, false);
    assert.equal(rGle.isDuplicateCredit, true);
    assert.equal(rGle.application.status, 'PAID');
    assert.equal(fsMain._col('accounts').get('b9_cust_5')!.checkingBalance, 200);

    const partialResId = 'grnt_b9_partial_grl';
    fsMain._col('grant_applications').set(partialResId, {
      id: partialResId,
      referenceNumber: 'MGP-PART-GRL',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_5',
      fullLegalName: 'Nadia Patel',
      email: 'nadia@monvera.test',
      permanentAccountNumber: '3000001005',
      requestedAmount: 2000,
      approvedAmount: 2000,
      currency: 'USD',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    fsMain._col(GRANT_RESERVE_LEDGER_COLLECTION).set(`grl_disb_${partialResId}`, { id: `grl_disb_${partialResId}`, amount: -2000 });
    const rGrl = await updateGrantPaymentStatus({ grantId: partialResId, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(rGrl.creditedNow, false);
    assert.equal(rGrl.isDuplicateCredit, true);
    assert.equal(rGrl.application.status, 'PAID');
    assert.equal(fsMain._col('accounts').get('b9_cust_5')!.checkingBalance, 200);
  });

  // 11. Unauthorized or insufficient reserve rejects with 409 FUNDING_NOT_AUTHORIZED & grant remains retryable
  let appRetry!: Awaited<ReturnType<typeof createGrantApplication>>;
  await check('Unauthorized or insufficient reserve fails closed (409 FUNDING_NOT_AUTHORIZED) and stays retryable', async () => {
    appRetry = await createGrantApplication(
      { authenticatedUid: 'b9_cust_6', payload: makePayload({ fullLegalName: 'Victor Gomez', email: 'victor@monvera.test', requestedAmount: 5000 }) },
      deps
    );
    await reviewGrantApplication({ grantId: appRetry.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 5000 } }, deps);

    seedReserve(fsMain, 100000, false);
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appRetry.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'FUNDING_NOT_AUTHORIZED'
    );

    seedReserve(fsMain, 100, true);
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appRetry.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'FUNDING_NOT_AUTHORIZED'
    );

    assert.equal(fsMain._col('grant_applications').get(appRetry.id)!.status, 'APPROVED');
    assert.equal(fsMain._col('accounts').get('b9_cust_6')!.checkingBalance, 400);
    assert.equal(fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_disbursed_tx_grant_${appRetry.id}`), undefined);
    trackSupport(fsMain);
  });

  // 12. Transaction commit failure rolls back everything & sends no disbursement message; retry succeeds
  await check('Commit failure rolls back balance, reserve, ledger, and status; subsequent retry succeeds cleanly', async () => {
    seedReserve(fsMain, 50000, true);
    fsMain._failNextCommit();
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appRetry.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      /SIMULATED_COMMIT_FAILURE/
    );
    assert.equal(fsMain._col('accounts').get('b9_cust_6')!.checkingBalance, 400);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 50000);
    assert.equal(fsMain._col('grant_applications').get(appRetry.id)!.status, 'APPROVED');
    assert.equal(fsMain._col('transactions').get(`tx_grant_${appRetry.id}`), undefined);
    assert.equal(fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_disbursed_tx_grant_${appRetry.id}`), undefined);

    const retryOk = await updateGrantPaymentStatus({ grantId: appRetry.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(retryOk.creditedNow, true);
    assert.equal(fsMain._col('accounts').get('b9_cust_6')!.checkingBalance, 5400);
    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 45000);
    trackSupport(fsMain);
  });

  // 13. Corrupt/non-finite account balance rejects with 409 ACCOUNT_BALANCE_CORRUPT instead of writing NaN
  await check('Corrupt/non-finite account balance aborts with 409 ACCOUNT_BALANCE_CORRUPT instead of writing NaN', async () => {
    fsMain._col('accounts').set('b9_cust_corrupt', {
      userId: 'b9_cust_corrupt',
      permanentAccountNumber: '3000001099',
      checkingBalance: Number.NaN,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: Number.NaN,
      availableBalance: 0,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [{ id: 'chk_corrupt', type: 'CHECKING', accountNumber: '3000001099', balance: 0, status: 'ACTIVE' }],
    });
    fsMain._col('users').set('b9_cust_corrupt', {
      uid: 'b9_cust_corrupt',
      email: 'corrupt@monvera.test',
      fullName: 'Corrupt Account',
      role: 'customer',
      permanentAccountNumber: '3000001099',
    });
    const appCorruptId = 'grnt_b9_corrupt_1';
    fsMain._col('grant_applications').set(appCorruptId, {
      id: appCorruptId,
      referenceNumber: 'MGP-CORRUPT-1',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_corrupt',
      fullLegalName: 'Corrupt Account',
      email: 'corrupt@monvera.test',
      permanentAccountNumber: '3000001099',
      requestedAmount: 1000,
      approvedAmount: 1000,
      currency: 'USD',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    // Note: JSON doesn't preserve NaN in clone, so use raw NaN read bypass via custom wrapper
    const rawFs = createConcurrentInMemoryFirestore();
    seedReserve(rawFs, 50000, true);
    rawFs._col('grant_applications').set(appCorruptId, {
      id: appCorruptId,
      referenceNumber: 'MGP-CORRUPT-1',
      programmeId: 'monvera_grant_2026',
      userId: 'b9_cust_corrupt',
      fullLegalName: 'Corrupt Account',
      email: 'corrupt@monvera.test',
      permanentAccountNumber: '3000001099',
      requestedAmount: 1000,
      approvedAmount: 1000,
      currency: 'USD',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      auditTrail: [],
    });
    rawFs._col('users').set('b9_cust_corrupt', {
      uid: 'b9_cust_corrupt',
      email: 'corrupt@monvera.test',
      fullName: 'Corrupt Account',
      role: 'customer',
      permanentAccountNumber: '3000001099',
    });
    rawFs._col('accounts').set('b9_cust_corrupt', {
      userId: 'b9_cust_corrupt',
      permanentAccountNumber: '3000001099',
      checkingBalance: Number.NaN,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 0,
      availableBalance: 0,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [{ id: 'chk_corrupt', type: 'CHECKING', accountNumber: '3000001099', balance: 0, status: 'ACTIVE' }],
    });
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appCorruptId, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, { firestore: rawFs, isAdminConfigured: () => true }),
      (err: any) => err.statusCode === 409 && err.errorCode === 'ACCOUNT_BALANCE_CORRUPT'
    );
    assert.equal(rawFs._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 50000);
  });

  // 14. Invalid/tampered approvedAmount or requestedAmount rejects with 400
  await check('Invalid approvedAmount (null, 0, > $100,000, > requestedAmount) and invalid requestedAmount reject with 400', async () => {
    const cases: Array<[string, Record<string, any>]> = [
      ['null_approved', { requestedAmount: 5000, approvedAmount: null }],
      ['zero_approved', { requestedAmount: 5000, approvedAmount: 0 }],
      ['over_cap', { requestedAmount: 150000, approvedAmount: 150000 }],
      ['over_requested', { requestedAmount: 3000, approvedAmount: 4000 }],
      ['bad_requested', { requestedAmount: 0, approvedAmount: 1000 }],
    ];
    for (const [key, fields] of cases) {
      const id = `grnt_b9_bad_${key}`;
      fsMain._col('grant_applications').set(id, {
        id,
        referenceNumber: `MGP-BAD-${key}`,
        programmeId: 'monvera_grant_2026',
        userId: 'b9_cust_7',
        fullLegalName: 'Grace Lin',
        email: 'grace@monvera.test',
        permanentAccountNumber: '3000001007',
        currency: 'USD',
        status: 'APPROVED',
        paymentStatus: 'AWAITING_FUNDING',
        credited: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        auditTrail: [],
        ...fields,
      });
      await assert.rejects(
        () => updateGrantPaymentStatus({ grantId: id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
        (err: any) => err.statusCode === 400 && err.errorCode === 'INVALID_APPROVED_AMOUNT'
      );
    }
    assert.equal(fsMain._col('accounts').get('b9_cust_7')!.checkingBalance, 600);
  });

  // 15. Pending / Under Review / Rejected grants cannot be disbursed
  await check('Pending, Under Review, and Rejected grants reject disbursement with 409 INVALID_STATUS_TRANSITION', async () => {
    for (const st of ['PENDING_REVIEW', 'UNDER_REVIEW', 'REJECTED']) {
      const id = `grnt_b9_st_${st}`;
      fsMain._col('grant_applications').set(id, {
        id,
        referenceNumber: `MGP-ST-${st}`,
        programmeId: 'monvera_grant_2026',
        userId: 'b9_cust_7',
        fullLegalName: 'Grace Lin',
        email: 'grace@monvera.test',
        permanentAccountNumber: '3000001007',
        requestedAmount: 2000,
        approvedAmount: 2000,
        currency: 'USD',
        status: st,
        paymentStatus: 'AWAITING_FUNDING',
        credited: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        auditTrail: [],
      });
      await assert.rejects(
        () => updateGrantPaymentStatus({ grantId: id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
        (err: any) => err.statusCode === 409 && err.errorCode === 'INVALID_STATUS_TRANSITION'
      );
    }
  });

  // 16. Batch 8 disbursement support message details, non-blocking write failure, and zero duplicate
  await check('Disbursement support message contains exact fields and write failure does not roll back credit', async () => {
    const disbMsg1 = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_disbursed_tx_grant_${app1.id}`)!;
    assert.ok(disbMsg1.message.includes('Hello Amara Okafor,'));
    assert.ok(disbMsg1.message.includes('$12,000.00 USD'));
    assert.ok(disbMsg1.message.includes(app1.referenceNumber));
    assert.ok(disbMsg1.message.includes(`MV-GRNT-PAY-${app1.referenceNumber}`));

    const appNoMsg = await createGrantApplication(
      { authenticatedUid: 'b9_cust_8', payload: makePayload({ fullLegalName: 'Tobi Ade', email: 'tobi@monvera.test', requestedAmount: 2500 }) },
      deps
    );
    await reviewGrantApplication({ grantId: appNoMsg.id, adminUid: 'b9_admin_1', payload: { decision: 'APPROVE', approvedAmount: 2500 } }, deps);
    fsMain._failNextWriteOnCollection(SUPPORT_MESSAGES_COLLECTION);
    const paidNoMsg = await updateGrantPaymentStatus({ grantId: appNoMsg.id, adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps);
    assert.equal(paidNoMsg.creditedNow, true);
    assert.equal(fsMain._col('accounts').get('b9_cust_8')!.checkingBalance, 3400);
    trackSupport(fsMain);
  });

  // 17. Route auth protection on PATCH /api/admin/grants/:grantId/payment-status
  await check('PATCH /api/admin/grants/:grantId/payment-status enforces strict requireAdminAuth', async () => {
    const appExpress = express();
    appExpress.use(express.json());
    appExpress.use(createGrantRouter(deps));
    const server = http.createServer(appExpress);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const noAuth = await fetch(`${base}/api/admin/grants/${app1.id}/payment-status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paymentStatus: 'PAID' }),
      });
      const noAuthJson = await noAuth.json().catch(() => ({}));
      assert.ok([401, 503].includes(noAuth.status), `Missing Authorization must fail closed (401 or 503 when Admin SDK unconfigured), got ${noAuth.status}`);
      assert.notEqual(noAuthJson?.success, true, 'Unauthenticated request must never succeed');

      const badBearer = await fetch(`${base}/api/admin/grants/${app1.id}/payment-status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid_token' },
        body: JSON.stringify({ paymentStatus: 'PAID' }),
      });
      assert.ok([401, 403, 503].includes(badBearer.status), `Invalid token must fail closed, got ${badBearer.status}`);

      const noAdminSession = await fetch(`${base}/api/admin/grants/${app1.id}/payment-status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Session': '' },
        body: JSON.stringify({ paymentStatus: 'PAID' }),
      });
      assert.ok([401, 403, 503].includes(noAdminSession.status), `Empty admin session must fail closed, got ${noAdminSession.status}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 18. Legacy account conflict & unverified ownership fail closed without debiting reserve
  await check('Legacy account conflict (409) and ownership mismatch (403) fail closed without debiting reserve', async () => {
    const resBefore = fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance;

    // Conflict: both UID account and legacy account exist with different balances
    const confUid = 'b9_legacy_conflict';
    const confPan = '5000001111';
    fsMain._col('users').set(confUid, { uid: confUid, email: 'conf@monvera.test', fullName: 'Conflict User', role: 'customer', permanentAccountNumber: confPan });
    fsMain._col('accounts').set(confUid, { userId: confUid, permanentAccountNumber: confPan, checkingBalance: 100, totalBalance: 100, availableBalance: 100, accounts: [{ id: 'c1', type: 'CHECKING', accountNumber: confPan, balance: 100, status: 'ACTIVE' }] });
    fsMain._col('accounts').set(confPan, { userId: confUid, permanentAccountNumber: confPan, checkingBalance: 999, totalBalance: 999, availableBalance: 999, accounts: [{ id: 'c2', type: 'CHECKING', accountNumber: confPan, balance: 999, status: 'ACTIVE' }] });
    fsMain._col('grant_applications').set('grnt_b9_conf_app', {
      id: 'grnt_b9_conf_app', referenceNumber: 'MGP-CONF-1', programmeId: 'monvera_grant_2026', userId: confUid,
      fullLegalName: 'Conflict User', email: 'conf@monvera.test', permanentAccountNumber: confPan,
      requestedAmount: 1000, approvedAmount: 1000, currency: 'USD', status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING', credited: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), auditTrail: [],
    });
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: 'grnt_b9_conf_app', adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'ACCOUNT_RECONCILIATION_REQUIRED'
    );

    // Ownership mismatch: legacy doc owned by a different userId
    const ownUid = 'b9_legacy_unauth';
    const ownPan = '5000002222';
    fsMain._col('users').set(ownUid, { uid: ownUid, email: 'own@monvera.test', fullName: 'Own User', role: 'customer', permanentAccountNumber: ownPan });
    fsMain._col('accounts').set(ownPan, { userId: 'some_other_user', email: 'other@monvera.test', permanentAccountNumber: ownPan, checkingBalance: 500, totalBalance: 500, availableBalance: 500 });
    fsMain._col('grant_applications').set('grnt_b9_own_app', {
      id: 'grnt_b9_own_app', referenceNumber: 'MGP-OWN-1', programmeId: 'monvera_grant_2026', userId: ownUid,
      fullLegalName: 'Own User', email: 'own@monvera.test', permanentAccountNumber: ownPan,
      requestedAmount: 1000, approvedAmount: 1000, currency: 'USD', status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING', credited: false,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), auditTrail: [],
    });
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: 'grnt_b9_own_app', adminUid: 'b9_admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      (err: any) => err.statusCode === 403 && err.errorCode === 'LEGACY_OWNERSHIP_VERIFICATION_FAILED'
    );

    assert.equal(fsMain._col(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, resBefore);
  });

  // 19. Batch 6 permanent one-time grant eligibility lock remains enforced after two-stage Approve -> Disburse
  await check('Batch 6 permanent one-time grant eligibility lock stays enforced after two-stage Approve -> Disburse', async () => {
    const elig = await getCustomerGrantApplicationsWithEligibility('b9_cust_1', deps);
    assert.equal(elig.eligibility.canApply, false);
    assert.equal(elig.eligibility.permanentlyIneligible, true);
    assert.equal(elig.eligibility.reasonCode, 'ALREADY_PAID');

    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'b9_cust_1', payload: makePayload({ requestedAmount: 2000 }) }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_PAID'
    );
  });

  // Cleanup shared in-memory db cache
  for (const id of trackedSupportIds) db.supportMessages.delete(id);

  console.log(`\nALL ${passed}/19 BATCH 9 GRANT DISBURSEMENT TESTS PASSED (MOCKED IN-MEMORY).`);
}

runTests().catch((err) => {
  console.error('Batch 9 test failed:', err);
  process.exit(1);
});
