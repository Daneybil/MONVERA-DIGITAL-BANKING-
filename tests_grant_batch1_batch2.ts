import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createGrantApplication,
  listAdminGrantApplications,
  getGrantFundingReserveSummary,
  getGrantFundingReserveLedger,
  provisionGrantFundingReserve,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  toCustomerGrantView,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_RESERVES_COLLECTION,
  GRANT_RESERVE_LEDGER_COLLECTION,
  GRANT_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import { createGrantRouter } from './server/grantRoutes';
import { evaluateRequireAdminAuth } from './server/authMiddleware';
import type { CreateGrantApplicationPayload } from './src/types/grant';
import type { PersistNotificationInput } from './server/services/notificationStore';

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function createInMemoryFirestore(
  seed: Record<string, Record<string, Record<string, any>>> = {},
  options?: { failNextTransactionCommit?: boolean }
) {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let failNextCommit = Boolean(options?.failNextTransactionCommit);

  const ensureCollection = (name: string) => {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name)!;
  };

  for (const [colName, docs] of Object.entries(seed)) {
    const col = ensureCollection(colName);
    for (const [docId, data] of Object.entries(docs)) {
      col.set(docId, clone(data));
    }
  }

  const makeDocRef = (colName: string, docId: string): any => ({
    id: docId,
    path: `${colName}/${docId}`,
    __col: colName,
    get: async () => {
      const data = ensureCollection(colName).get(docId);
      return {
        id: docId,
        exists: data !== undefined,
        data: () => clone(data),
        ref: makeDocRef(colName, docId),
      };
    },
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const prev = opts?.merge ? ensureCollection(colName).get(docId) || {} : {};
      ensureCollection(colName).set(docId, { ...clone(prev), ...clone(data) });
    },
    update: async (data: Record<string, any>) => {
      const prev = ensureCollection(colName).get(docId);
      if (prev === undefined) {
        throw new Error(`NOT_FOUND: ${colName}/${docId}`);
      }
      ensureCollection(colName).set(docId, { ...clone(prev), ...clone(data) });
    },
    delete: async () => {
      ensureCollection(colName).delete(docId);
    },
  });

  const makeQuery = (colName: string, filters: Array<[string, string, any]> = [], orderField?: string, orderDir?: string): any => ({
    __col: colName,
    where: (field: string, op: string, val: any) => makeQuery(colName, [...filters, [field, op, val]], orderField, orderDir),
    orderBy: (field: string, dir = 'asc') => makeQuery(colName, filters, field, dir),
    limit: () => makeQuery(colName, filters, orderField, orderDir),
    get: async () => {
      const docs: any[] = [];
      for (const [docId, data] of ensureCollection(colName).entries()) {
        let matched = true;
        for (const [field, op, val] of filters) {
          if (op === '==' && data?.[field] !== val) matched = false;
          if (op === 'in' && (!Array.isArray(val) || !val.includes(data?.[field]))) matched = false;
        }
        if (matched) {
          docs.push({
            id: docId,
            exists: true,
            data: () => clone(data),
            ref: makeDocRef(colName, docId),
          });
        }
      }
      if (orderField) {
        docs.sort((a, b) => {
          const av = String(a.data()?.[orderField] ?? '');
          const bv = String(b.data()?.[orderField] ?? '');
          return orderDir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  const firestore: any = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        makeDocRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 12)}`),
      where: (field: string, op: string, val: any) => makeQuery(colName, [[field, op, val]]),
      orderBy: (field: string, dir = 'asc') => makeQuery(colName, [], field, dir),
      get: async () => makeQuery(colName).get(),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      let hasWritten = false;
      const pendingWrites: Array<() => void> = [];
      const tx = {
        get: async (refOrQuery: any) => {
          assert.equal(hasWritten, false, 'Firestore read-after-write violation detected');
          return await refOrQuery.get();
        },
        set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          hasWritten = true;
          pendingWrites.push(() => {
            const prev = opts?.merge ? ensureCollection(ref.__col).get(ref.id) || {} : {};
            ensureCollection(ref.__col).set(ref.id, { ...clone(prev), ...clone(data) });
          });
        },
        update: (ref: any, data: Record<string, any>) => {
          hasWritten = true;
          pendingWrites.push(() => {
            const prev = ensureCollection(ref.__col).get(ref.id);
            if (prev === undefined) {
              throw new Error(`NOT_FOUND: ${ref.path}`);
            }
            ensureCollection(ref.__col).set(ref.id, { ...clone(prev), ...clone(data) });
          });
        },
        delete: (ref: any) => {
          hasWritten = true;
          pendingWrites.push(() => {
            ensureCollection(ref.__col).delete(ref.id);
          });
        },
      };

      const result = await fn(tx);
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error('SIMULATED_TRANSACTION_COMMIT_FAILURE');
      }
      for (const write of pendingWrites) {
        write();
      }
      return result;
    },
    _getCol: ensureCollection,
  };

  return firestore;
}

function buildDeps(firestore: any, notifications: PersistNotificationInput[] = [], outboxEvents: Array<Record<string, any>> = []): GrantServiceDeps {
  return {
    firestore,
    isAdminConfigured: () => true,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    prepareOutboxBatch: async (_tx, _fs, items) => {
      outboxEvents.push(...items.map((item) => clone(item)));
      return {
        readyItems: items.map((item, idx) => ({ item, idx } as any)),
        invalidItems: [],
      };
    },
    writeOutboxBatch: (_tx, batch) => ({
      writtenIds: batch.readyItems.map((entry: any) => String(entry.item?.eventKey || entry.idx)),
      skippedExistingIds: [],
      invalidItems: [],
      records: [],
    }),
    persistNotificationDetailed: async (input) => {
      notifications.push(clone(input));
      return { persistedToFirestore: true, notification: { id: `notif_${notifications.length}`, ...input } as any };
    },
  };
}

function seedCustomer(firestore: any, uid: string, overrides: Record<string, any> = {}) {
  const checkingBalance = overrides.checkingBalance ?? 500;
  const savingsBalance = overrides.savingsBalance ?? 200;
  const totalBalance = checkingBalance + savingsBalance;
  firestore._getCol('users').set(uid, {
    id: uid,
    uid,
    email: `${uid}@example.com`,
    firstName: 'Ada',
    lastName: 'Lovelace',
    fullName: 'Ada Lovelace',
    permanentAccountNumber: '1002003004',
    role: 'customer',
    status: 'active',
    checkingBalance,
    savingsBalance,
    availableBalance: totalBalance,
    totalBalance,
    ...overrides,
  });
  firestore._getCol('accounts').set(uid, {
    id: uid,
    userId: uid,
    checkingBalance,
    savingsBalance,
    totalBalance,
    availableBalance: totalBalance,
    investedBalance: 0,
    pendingBalance: 0,
    accounts: [
      {
        id: `acc_chk_${uid}`,
        userId: uid,
        type: 'CHECKING',
        accountNumber: '1002003004',
        routingNumber: '021000021',
        currency: 'USD',
        balance: checkingBalance,
        availableBalance: checkingBalance,
        investedBalance: 0,
        pendingBalance: 0,
        interestRateAPY: 1.25,
        status: 'ACTIVE',
        nickname: 'Monvera Premier Checking',
      },
      {
        id: `acc_sav_${uid}`,
        userId: uid,
        type: 'SAVINGS',
        accountNumber: '2003004005',
        routingNumber: '021000021',
        currency: 'USD',
        balance: savingsBalance,
        availableBalance: savingsBalance,
        investedBalance: 0,
        pendingBalance: 0,
        interestRateAPY: 4.5,
        status: 'ACTIVE',
        nickname: 'Monvera High-Yield Savings',
      },
    ],
  });
}

function baseUser(uid: string, overrides: Record<string, any> = {}) {
  return {
    id: uid,
    uid,
    email: `${uid}@example.com`,
    firstName: 'Ada',
    lastName: 'Lovelace',
    permanentAccountNumber: '1002003004',
    checkingBalance: 500,
    savingsBalance: 200,
    availableBalance: 700,
    totalBalance: 700,
    ...overrides,
  };
}

function baseApplicationPayload(overrides: Partial<CreateGrantApplicationPayload> = {}): CreateGrantApplicationPayload {
  return {
    fullLegalName: 'Ada Lovelace',
    country: 'United Kingdom',
    email: 'ada@example.com',
    phone: '+44 20 7946 0958',
    residentialAddress: '10 Downing St, London',
    requestedAmount: 5000,
    purpose: 'Community engineering lab equipment',
    explanation: 'Funding open-access computing benches and educational kits for local youth.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA',
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
}

async function run() {
  // 1. Reserve provisioning validation & deposit (no blind overwrite, duplicate ref rejected)
  await test('Batch 1: Reserve deposit validation, cumulative top-up, and duplicate reference rejection', async () => {
    const fsDb = createInMemoryFirestore();
    const deps = buildDeps(fsDb);

    // Invalid amount
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: {
              mode: 'DEPOSIT',
              amount: 0,
              verifiedFundingSource: 'Monvera Treasury',
              fundingReference: 'TR-REF-001',
            },
          },
          deps
        ),
      (err: any) => err?.statusCode === 400
    );

    // Missing source
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: {
              mode: 'DEPOSIT',
              amount: 10000,
              verifiedFundingSource: 'A',
              fundingReference: 'TR-REF-001',
            },
          },
          deps
        ),
      (err: any) => err?.statusCode === 400
    );

    // Unconfirmed explicit authorization on deposit rejected
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: {
              mode: 'DEPOSIT',
              amount: 10000,
              verifiedFundingSource: 'Monvera Treasury',
              fundingReference: 'TR-REF-001',
              authorizeUsage: true,
              confirmExplicitAuthorization: false,
            },
          },
          deps
        ),
      (err: any) => err?.statusCode === 400
    );

    // Valid first deposit (without authorization yet)
    const dep1 = await provisionGrantFundingReserve(
      {
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: {
          mode: 'DEPOSIT',
          amount: 10000,
          verifiedFundingSource: 'Monvera Treasury Account',
          fundingReference: 'TR-REF-001',
          notes: 'Initial verified tranche',
        },
      },
      deps
    );
    assert.equal(dep1.fundingReserve.availableBalance, 10000);
    assert.equal(dep1.fundingReserve.totalDeposited, 10000);
    assert.equal(dep1.fundingReserve.fundingAuthorized, false);

    // Duplicate funding reference rejected (409)
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: {
              mode: 'DEPOSIT',
              amount: 5000,
              verifiedFundingSource: 'Monvera Treasury Account',
              fundingReference: 'TR-REF-001',
            },
          },
          deps
        ),
      (err: any) => err?.statusCode === 409 && err?.errorCode === 'DUPLICATE_FUNDING_REFERENCE'
    );

    // Cumulative top-up (does NOT overwrite previous 10,000)
    const dep2 = await provisionGrantFundingReserve(
      {
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: {
          mode: 'DEPOSIT',
          amount: 2500.5,
          verifiedFundingSource: 'Monvera Treasury Account',
          fundingReference: 'TR-REF-002',
        },
      },
      deps
    );
    assert.equal(dep2.fundingReserve.availableBalance, 12500.5);
    assert.equal(dep2.fundingReserve.totalDeposited, 12500.5);
    assert.equal(dep2.fundingReserve.latestFundingReference, 'TR-REF-002');
    assert.equal(fsDb._getCol('admin_audit_logs').size, 2);
    assert.equal(fsDb._getCol(GRANT_RESERVE_LEDGER_COLLECTION).size, 2);
  });

  // 2. Authorization & revocation controls
  await test('Batch 1: Empty reserve cannot be authorized; explicit authorize and revoke work safely', async () => {
    const emptyDb = createInMemoryFirestore();
    const emptyDeps = buildDeps(emptyDb);
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: { mode: 'AUTHORIZE', confirmExplicitAuthorization: true },
          },
          emptyDeps
        ),
      (err: any) => err?.statusCode === 409 && err?.errorCode === 'RESERVE_EMPTY_OR_MISSING'
    );

    const fsDb = createInMemoryFirestore();
    const deps = buildDeps(fsDb);
    await provisionGrantFundingReserve(
      {
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: {
          mode: 'DEPOSIT',
          amount: 15000,
          verifiedFundingSource: 'Treasury Escrow',
          fundingReference: 'TR-ESC-001',
        },
      },
      deps
    );

    // Must explicitly confirm authorization
    await assert.rejects(
      () =>
        provisionGrantFundingReserve(
          {
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: { mode: 'AUTHORIZE', confirmExplicitAuthorization: false },
          },
          deps
        ),
      (err: any) => err?.statusCode === 400
    );

    const authRes = await provisionGrantFundingReserve(
      {
        adminUid: 'admin_2',
        adminEmail: 'treasury@monvera.test',
        payload: { mode: 'AUTHORIZE', confirmExplicitAuthorization: true, notes: 'Approved by committee' },
      },
      deps
    );
    assert.equal(authRes.fundingReserve.fundingAuthorized, true);
    assert.equal(authRes.fundingReserve.authorizedByUid, 'admin_2');
    assert.equal(authRes.fundingReserve.availableBalance, 15000);

    const revRes = await provisionGrantFundingReserve(
      {
        adminUid: 'admin_3',
        adminEmail: 'risk@monvera.test',
        payload: { mode: 'REVOKE', notes: 'Temporary reconciliation pause' },
      },
      deps
    );
    assert.equal(revRes.fundingReserve.fundingAuthorized, false);
    assert.equal(revRes.fundingReserve.revokedByUid, 'admin_3');
    assert.equal(revRes.fundingReserve.availableBalance, 15000); // Balance preserved
  });

  // 3. Full funded disbursement flow + reserve ledger reconciliation + duplicate credit prevention
  await test('Batch 1: Insufficient/unprovisioned reserve holds approval; authorized reserve credits atomically and prevents duplicates', async () => {
    const notifications: PersistNotificationInput[] = [];
    const outboxEvents: Array<Record<string, any>> = [];
    const fsDb = createInMemoryFirestore();
    seedCustomer(fsDb, 'usr_grant_1', { username: 'ada_love' });
    const deps = buildDeps(fsDb, notifications, outboxEvents);

    const created = await createGrantApplication(
      {
        authenticatedUid: 'usr_grant_1',
        authenticatedEmail: 'ada@example.com',
        payload: baseApplicationPayload({ requestedAmount: 5000 }),
      },
      deps
    );

    // Approve with NO reserve -> safely held AWAITING_FUNDING
    const held = await reviewGrantApplication(
      {
        grantId: created.id,
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: { decision: 'APPROVE', approvedAmount: 4000, reviewNotes: 'INTERNAL_SECRET_NOTE' },
      },
      deps
    );
    assert.equal(held.application.status, 'APPROVED');
    assert.equal(held.application.paymentStatus, 'AWAITING_FUNDING');
    assert.equal(held.creditedNow, false);
    assert.equal(fsDb._getCol('users').get('usr_grant_1').checkingBalance, 500);

    // Deposit insufficient authorized funds ($3,000 < $4,000)
    await provisionGrantFundingReserve(
      {
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: {
          mode: 'DEPOSIT',
          amount: 3000,
          verifiedFundingSource: 'Monvera Treasury',
          fundingReference: 'TR-PART-1',
          authorizeUsage: true,
          confirmExplicitAuthorization: true,
        },
      },
      deps
    );

    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          {
            grantId: created.id,
            adminUid: 'admin_1',
            adminEmail: 'admin@monvera.test',
            payload: { paymentStatus: 'PAID' },
          },
          deps
        ),
      (err: any) => err?.statusCode === 409 && err?.errorCode === 'FUNDING_NOT_AUTHORIZED'
    );

    // Top up reserve with $2,000 (total $5,000 >= $4,000, authorization preserved)
    const topup = await provisionGrantFundingReserve(
      {
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: {
          mode: 'DEPOSIT',
          amount: 2000,
          verifiedFundingSource: 'Monvera Treasury',
          fundingReference: 'TR-PART-2',
        },
      },
      deps
    );
    assert.equal(topup.fundingReserve.availableBalance, 5000);
    assert.equal(topup.fundingReserve.fundingAuthorized, true);

    // Execute PAID -> atomic credit + deterministic tx + reserve debit + ledger entry
    const paid = await updateGrantPaymentStatus(
      {
        grantId: created.id,
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: { paymentStatus: 'PAID' },
      },
      deps
    );
    assert.equal(paid.creditedNow, true);
    assert.equal(paid.isDuplicateCredit, false);
    assert.equal(paid.application.status, 'PAID');
    assert.equal(paid.application.creditedAmount, 4000);
    assert.equal(paid.application.creditedTransactionId, `tx_grant_${created.id}`);

    const acctAfter = fsDb._getCol('accounts').get('usr_grant_1');
    assert.equal(acctAfter.checkingBalance, 4500);
    assert.equal(acctAfter.availableBalance, 4700);
    assert.equal(acctAfter.totalBalance, 4700);
    assert.ok(outboxEvents.some((e) => e.dispatchType === 'MONEY_RECEIVED'), 'Expected MONEY_RECEIVED outbox event');

    const reserveSummary = await getGrantFundingReserveSummary(deps);
    assert.equal(reserveSummary.availableBalance, 1000);
    assert.equal(reserveSummary.totalDeposited, 5000);
    assert.equal(reserveSummary.totalDisbursed, 4000);

    const ledger = await getGrantFundingReserveLedger(deps);
    const disbEntry = ledger.find((e) => e.action === 'RESERVE_DISBURSEMENT');
    assert.ok(disbEntry, 'Expected RESERVE_DISBURSEMENT entry in grant_reserve_ledger');
    assert.equal(disbEntry.amount, -4000);
    assert.equal(disbEntry.balanceAfter, 1000);

    // Duplicate PAID call must NOT double-credit customer or double-debit reserve
    const dup = await updateGrantPaymentStatus(
      {
        grantId: created.id,
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: { paymentStatus: 'PAID' },
      },
      deps
    );
    assert.equal(dup.creditedNow, false);
    assert.equal(dup.isDuplicateCredit, true);
    assert.equal(fsDb._getCol('accounts').get('usr_grant_1').checkingBalance, 4500);
    assert.equal(fsDb._getCol(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID).availableBalance, 1000);
    assert.equal(
      Array.from(fsDb._getCol(GRANT_RESERVE_LEDGER_COLLECTION).values()).filter(
        (e: any) => e.action === 'RESERVE_DISBURSEMENT'
      ).length,
      1
    );

    // Customer view must redact internal reviewNotes
    const customerSafe = toCustomerGrantView(fsDb._getCol(GRANT_COLLECTION).get(created.id) as any);
    assert.equal((customerSafe as any).reviewNotes, undefined);
    assert.equal(JSON.stringify(customerSafe).includes('INTERNAL_SECRET_NOTE'), false);
  });

  // 4. Rollback safety when transaction commit fails
  await test('Batch 1: Failed commit rolls back reserve debit and grant status cleanly', async () => {
    const fsDb = createInMemoryFirestore({
      [GRANT_RESERVES_COLLECTION]: {
        [DEFAULT_GRANT_RESERVE_ID]: {
          reserveId: DEFAULT_GRANT_RESERVE_ID,
          fundingAuthorized: true,
          verifiedFundingSource: 'Monvera Treasury',
          availableBalance: 10000,
          totalDeposited: 10000,
          totalDisbursed: 0,
          currency: 'USD',
        },
      },
    });
    seedCustomer(fsDb, 'usr_rb', { username: 'rollback_user' });
    const deps = buildDeps(fsDb);
    const app = await createGrantApplication(
      {
        authenticatedUid: 'usr_rb',
        authenticatedEmail: 'rb@example.com',
        payload: baseApplicationPayload({ requestedAmount: 2000 }),
      },
      deps
    );
    await reviewGrantApplication(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        adminEmail: 'admin@monvera.test',
        payload: { decision: 'APPROVE', approvedAmount: 2000 },
      },
      buildDeps(createInMemoryFirestore())
    ).catch(() => {});

    // Use a fresh DB with pre-approved app and failNextTransactionCommit on PAID
    const rbDb = createInMemoryFirestore(
      {
        users: { usr_rb: baseUser('usr_rb') },
        [GRANT_COLLECTION]: {
          [app.id]: {
            ...fsDb._getCol(GRANT_COLLECTION).get(app.id),
            status: 'APPROVED',
            approvedAmount: 2000,
            paymentStatus: 'AWAITING_FUNDING',
          },
        },
        [GRANT_RESERVES_COLLECTION]: {
          [DEFAULT_GRANT_RESERVE_ID]: {
            reserveId: DEFAULT_GRANT_RESERVE_ID,
            fundingAuthorized: true,
            verifiedFundingSource: 'Monvera Treasury',
            availableBalance: 10000,
            totalDeposited: 10000,
            totalDisbursed: 0,
            currency: 'USD',
          },
        },
      },
      { failNextTransactionCommit: true }
    );
    seedCustomer(rbDb, 'usr_rb', { username: 'rollback_user' });

    await assert.rejects(() =>
      updateGrantPaymentStatus(
        {
          grantId: app.id,
          adminUid: 'admin_1',
          adminEmail: 'admin@monvera.test',
          payload: { paymentStatus: 'PAID' },
        },
        buildDeps(rbDb)
      )
    );

    assert.equal(rbDb._getCol('accounts').get('usr_rb').checkingBalance, 500);
    assert.equal(rbDb._getCol(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID).availableBalance, 10000);
    assert.equal(rbDb._getCol(GRANT_COLLECTION).get(app.id).status, 'APPROVED');
    assert.equal(rbDb._getCol(GRANT_RESERVE_LEDGER_COLLECTION).size, 0);
  });

  // 5. Batch 1 route authorization guard check
  await test('Batch 1: Reserve admin route is protected by requireAdminAuth and rejects unauthenticated/non-admin callers', async () => {
    const router = createGrantRouter();
    const layers = (router as any).stack || [];
    const provisionLayer = layers.find((l: any) => l?.route?.path === '/api/admin/grants/reserve/provision');
    const historyLayer = layers.find((l: any) => l?.route?.path === '/api/admin/grants/reserve/history');
    assert.ok(provisionLayer, 'Expected POST /api/admin/grants/reserve/provision route');
    assert.ok(historyLayer, 'Expected GET /api/admin/grants/reserve/history route');
    assert.ok(provisionLayer.route.stack.length >= 2, 'Expected requireAdminAuth middleware before handler');
    assert.ok(historyLayer.route.stack.length >= 2, 'Expected requireAdminAuth middleware before handler');

    const prevAdminPwd = process.env.ADMIN_PASSWORD;
    const prevAdminEmails = process.env.ADMIN_EMAILS;
    process.env.ADMIN_PASSWORD = 'test-only-admin-secret-not-prod';
    process.env.ADMIN_EMAILS = 'admin@monvera.test';

    const makeRes = () => {
      const state: { statusCode: number; body: any } = { statusCode: 200, body: null };
      const res: any = {
        status(code: number) {
          state.statusCode = code;
          return res;
        },
        json(payload: any) {
          state.body = payload;
          return res;
        },
      };
      return { res, state };
    };

    try {
      // Unauthenticated caller -> 401
      {
        const { res, state } = makeRes();
        let nextCalled = false;
        await evaluateRequireAdminAuth(
          { headers: {} } as any,
          res,
          () => {
            nextCalled = true;
          },
          { isFirebaseConfiguredFn: () => true }
        );
        assert.equal(nextCalled, false);
        assert.equal(state.statusCode, 401);
      }

      // Authenticated non-admin caller -> 403
      {
        const { res, state } = makeRes();
        let nextCalled = false;
        await evaluateRequireAdminAuth(
          { headers: { authorization: 'Bearer fake-customer-token' } } as any,
          res,
          () => {
            nextCalled = true;
          },
          {
            isFirebaseConfiguredFn: () => true,
            verifyIdTokenFn: async () => ({
              uid: 'cust_1',
              email: 'cust@example.com',
              email_verified: true,
            }),
          }
        );
        assert.equal(nextCalled, false);
        assert.equal(state.statusCode, 403);
      }
    } finally {
      if (prevAdminPwd === undefined) delete process.env.ADMIN_PASSWORD;
      else process.env.ADMIN_PASSWORD = prevAdminPwd;
      if (prevAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdminEmails;
    }
  });

  // 6. Batch 2: Applicant username enrichment strictly from users/{uid} (null when missing, never invented)
  await test('Batch 2: listAdminGrantApplications enriches applicantUsername from users/{uid} and returns null when missing', async () => {
    const fsDb = createInMemoryFirestore({
      users: {
        usr_with_uname: baseUser('usr_with_uname', { username: '  j_smith  ' }),
        usr_without_uname: baseUser('usr_without_uname', { username: '' }),
      },
    });
    const deps = buildDeps(fsDb);

    await createGrantApplication(
      {
        authenticatedUid: 'usr_with_uname',
        authenticatedEmail: 'jsmith@example.com',
        payload: baseApplicationPayload({ fullLegalName: 'Jane Smith', email: 'jsmith@example.com' }),
      },
      deps
    );
    await createGrantApplication(
      {
        authenticatedUid: 'usr_without_uname',
        authenticatedEmail: 'nouser@example.com',
        payload: baseApplicationPayload({ fullLegalName: 'No Username', email: 'nouser@example.com' }),
      },
      deps
    );

    const list = await listAdminGrantApplications(deps);
    assert.equal(list.applications.length, 2);
    const withU = list.applications.find((a) => a.userId === 'usr_with_uname');
    const withoutU = list.applications.find((a) => a.userId === 'usr_without_uname');
    assert.equal(withU?.applicantUsername, 'j_smith');
    assert.equal(withoutU?.applicantUsername, null);
    assert.ok(Array.isArray(list.reserveHistory));
  });

  // 7. Batch 2: Static verification of Bug A & Bug B fixes and direct navigation wiring
  await test('Batch 2: Bug A (server reply attribution) and Bug B (unread flags & admin notice senderId) patches verified', () => {
    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    assert.ok(
      serverSrc.includes("const replyActorUid = isCallerAdmin ? (callerUid || 'monvera_admin') : effectiveUserId;"),
      'Expected POST /api/support/reply to attribute admin replies to callerUid'
    );
    assert.ok(
      serverSrc.includes("adminFirestore.collection('users').doc(callerUid).get()"),
      'Expected admin reply sender lookup to read users/{callerUid}, not customer doc'
    );

    const syncSrc = fs.readFileSync('src/services/firestoreSync.ts', 'utf8');
    assert.ok(
      syncSrc.includes("['ADMIN', 'SUPPORT_REP', 'COMPLIANCE'].includes(reply.senderRole)"),
      'Expected sendSupportReply unread flag to handle ADMIN, SUPPORT_REP, and COMPLIANCE'
    );
    assert.ok(
      syncSrc.includes("senderId: params.adminAuthorName ? (params.adminAuthorId || 'monvera_support') : params.userId"),
      'Expected createSupportTicket not to stamp customer userId as senderId for admin-authored notices'
    );

    const grantViewSrc = fs.readFileSync('src/components/admin/AdminGrantApplicationsView.tsx', 'utf8');
    assert.ok(grantViewSrc.includes('Message Applicant'), 'Expected Message Applicant button in grant view');
    assert.ok(grantViewSrc.includes('Username unavailable'), 'Expected neutral fallback for missing username');
    assert.ok(grantViewSrc.includes('Funding Reserve Controls'), 'Expected Funding Reserve Controls panel');

    const supportViewSrc = fs.readFileSync('src/components/admin/AdminSupportView.tsx', 'utf8');
    assert.ok(supportViewSrc.includes('initialApplicantContext'), 'Expected initialApplicantContext prop');
    assert.ok(supportViewSrc.includes('adminAuthorId: currentUser?.id'), 'Expected adminAuthorId passed on notice creation');
    assert.ok(
      supportViewSrc.includes('Internal review notes are not attached to messages'),
      'Expected non-sensitive grant context banner'
    );
  });

  console.log(`\nALL ${passed} BATCH 1 & BATCH 2 ISOLATED TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
