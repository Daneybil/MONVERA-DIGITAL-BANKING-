import assert from 'node:assert/strict';
import express from 'express';
import {
  createGrantApplication,
  getCustomerGrantApplicationsWithEligibility,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  evaluateCustomerGrantEligibility,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_ACTIVE_LOCKS_COLLECTION,
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import { createGrantRouter } from './server/grantRoutes';
import { normalizeMyGrantApplicationsResponse } from './src/services/grantApi';
import type { CreateGrantApplicationPayload, GrantDebitCardNetwork } from './src/types/grant';

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

/**
 * In-memory Firestore mock with optimistic-concurrency version tracking so
 * simultaneous `runTransaction` calls serialize & retry just like Firestore.
 */
function createConcurrentInMemoryFirestore() {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  const versions = new Map<string, number>();
  let commitQueue: Promise<void> = Promise.resolve();

  const ensureCollection = (name: string) => {
    if (!collections.has(name)) {
      collections.set(name, new Map());
    }
    return collections.get(name)!;
  };

  const docKey = (colName: string, docId: string) => `${colName}/${docId}`;
  const getVersion = (colName: string, docId: string) => versions.get(docKey(colName, docId)) || 0;
  const bumpVersion = (colName: string, docId: string) => {
    versions.set(docKey(colName, docId), getVersion(colName, docId) + 1);
  };

  const makeDocRef = (colName: string, docId: string): any => ({
    id: docId,
    path: docKey(colName, docId),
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
      bumpVersion(colName, docId);
    },
    update: async (data: Record<string, any>) => {
      const prev = ensureCollection(colName).get(docId);
      if (prev === undefined) throw new Error(`NOT_FOUND: ${colName}/${docId}`);
      ensureCollection(colName).set(docId, { ...clone(prev), ...clone(data) });
      bumpVersion(colName, docId);
    },
    delete: async () => {
      ensureCollection(colName).delete(docId);
      bumpVersion(colName, docId);
    },
  });

  const makeQuery = (colName: string, filters: Array<[string, string, any]> = []): any => ({
    __col: colName,
    where: (field: string, op: string, val: any) => makeQuery(colName, [...filters, [field, op, val]]),
    orderBy: () => makeQuery(colName, filters),
    limit: () => makeQuery(colName, filters),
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
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  const firestore: any = {
    collection: (colName: string) => ({
      doc: (docId?: string) =>
        makeDocRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 12)}`),
      where: (field: string, op: string, val: any) => makeQuery(colName, [[field, op, val]]),
      orderBy: () => makeQuery(colName),
      get: async () => makeQuery(colName).get(),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const MAX_RETRIES = 5;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        let hasWritten = false;
        const readVersions = new Map<string, number>();
        const pendingWrites: Array<{ col: string; id: string; apply: () => void }> = [];

        const tx = {
          get: async (refOrQuery: any) => {
            assert.equal(hasWritten, false, 'Firestore read-after-write violation detected');
            // Yield microtask so simultaneous calls overlap during the read phase
            await new Promise((resolve) => setTimeout(resolve, 5));
            if (typeof refOrQuery.id === 'string' && typeof refOrQuery.__col === 'string') {
              readVersions.set(docKey(refOrQuery.__col, refOrQuery.id), getVersion(refOrQuery.__col, refOrQuery.id));
            }
            return await refOrQuery.get();
          },
          set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
            hasWritten = true;
            pendingWrites.push({
              col: ref.__col,
              id: ref.id,
              apply: () => {
                const prev = opts?.merge ? ensureCollection(ref.__col).get(ref.id) || {} : {};
                ensureCollection(ref.__col).set(ref.id, { ...clone(prev), ...clone(data) });
                bumpVersion(ref.__col, ref.id);
              },
            });
          },
          update: (ref: any, data: Record<string, any>) => {
            hasWritten = true;
            pendingWrites.push({
              col: ref.__col,
              id: ref.id,
              apply: () => {
                const prev = ensureCollection(ref.__col).get(ref.id);
                if (prev === undefined) throw new Error(`NOT_FOUND: ${ref.path}`);
                ensureCollection(ref.__col).set(ref.id, { ...clone(prev), ...clone(data) });
                bumpVersion(ref.__col, ref.id);
              },
            });
          },
          delete: (ref: any) => {
            hasWritten = true;
            pendingWrites.push({
              col: ref.__col,
              id: ref.id,
              apply: () => {
                ensureCollection(ref.__col).delete(ref.id);
                bumpVersion(ref.__col, ref.id);
              },
            });
          },
        };

        const result = await fn(tx);

        // Atomic commit validation against read document versions
        let abortedForConflict = false;
        let release!: () => void;
        const prevCommit = commitQueue;
        commitQueue = new Promise<void>((resolve) => {
          release = resolve;
        });
        await prevCommit;
        try {
          for (const [key, versionAtRead] of readVersions.entries()) {
            const [col, id] = key.split('/');
            if (getVersion(col, id) !== versionAtRead) {
              abortedForConflict = true;
              break;
            }
          }
          if (!abortedForConflict) {
            for (const write of pendingWrites) {
              write.apply();
            }
            return result;
          }
        } finally {
          release();
        }
      }
      throw new Error('TRANSACTION_ABORTED_MAX_RETRIES');
    },
    _getCol: ensureCollection,
  };

  return firestore;
}

function seedCustomer(fs: ReturnType<typeof createConcurrentInMemoryFirestore>, uid: string, balance = 1000) {
  fs._getCol('users').set(uid, {
    uid,
    id: uid,
    email: `${uid}@example.test`,
    firstName: 'Jordan',
    lastName: 'Hayes',
    fullName: 'Jordan Hayes',
    permanentAccountNumber: '1000009999',
    role: 'customer',
    status: 'active',
  });
  fs._getCol('accounts').set(uid, {
    id: uid,
    userId: uid,
    permanentAccountNumber: '1000009999',
    checkingBalance: balance,
    savingsBalance: 0,
    totalBalance: balance,
    availableBalance: balance,
    investedBalance: 0,
    pendingBalance: 0,
    loanBalance: 0,
    accounts: [
      {
        id: `acc_chk_${uid}`,
        userId: uid,
        type: 'CHECKING',
        accountNumber: '1000009999',
        routingNumber: '021000021',
        currency: 'USD',
        balance,
        availableBalance: balance,
        investedBalance: 0,
        pendingBalance: 0,
        interestRateAPY: 1.25,
        status: 'ACTIVE',
        nickname: 'Monvera Premier Checking',
      },
    ],
  });
}

function seedReserve(
  fs: ReturnType<typeof createConcurrentInMemoryFirestore>,
  availableBalance: number,
  fundingAuthorized: boolean
) {
  fs._getCol(GRANT_RESERVES_COLLECTION).set(DEFAULT_GRANT_RESERVE_ID, {
    id: DEFAULT_GRANT_RESERVE_ID,
    fundingAuthorized,
    verifiedFundingSource: fundingAuthorized ? 'Monvera Authorized Grant Reserve' : null,
    availableBalance,
    totalDeposited: availableBalance,
    totalDisbursed: 0,
    currency: 'USD',
  });
}

function buildPayload(overrides: Partial<CreateGrantApplicationPayload> & Record<string, any> = {}): any {
  return {
    fullLegalName: 'Jordan Hayes',
    country: 'United States',
    email: 'jordan@example.test',
    phone: '+1 555 888 1234',
    residentialAddress: '200 Pine Street, Seattle, WA 98101',
    requestedAmount: 10000,
    purpose: 'Small Business Support',
    explanation: 'Funding will support workshop equipment purchases and essential operating stability this season.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA' as GrantDebitCardNetwork,
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

function createDeps(fs: ReturnType<typeof createConcurrentInMemoryFirestore>): GrantServiceDeps {
  return {
    firestore: fs,
    isAdminConfigured: () => true,
    now: () => new Date('2026-12-27T18:00:00.000Z'),
    prepareOutboxBatch: async (_tx, _fs, items) => ({
      readyItems: items.map((item, idx) => ({ item, idx } as any)),
      invalidItems: [],
    }),
    writeOutboxBatch: (_tx, batch) => ({
      writtenIds: batch.readyItems.map((entry: any) => String(entry.item?.eventKey || entry.idx)),
      skippedExistingIds: [],
      invalidItems: [],
      records: [],
    }),
    persistNotificationDetailed: async (input) => ({
      persistedToFirestore: true,
      notification: input as any,
    }),
  };
}

async function runTests() {
  console.log('=== MONVERA BATCH 6: ONE-TIME APPROVED GRANT ELIGIBILITY TESTS (MOCKED) ===');

  // 1. Customer with no previous application can apply
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_fresh');
    const deps = createDeps(fs);

    const eligBefore = await getCustomerGrantApplicationsWithEligibility('cust_fresh', deps);
    assert.equal(eligBefore.eligibility.canApply, true);
    assert.equal(eligBefore.eligibility.permanentlyIneligible, false);
    assert.equal(eligBefore.eligibility.reasonCode, 'ELIGIBLE');

    const created = await createGrantApplication(
      { authenticatedUid: 'cust_fresh', payload: buildPayload() },
      deps
    );
    assert.equal(created.status, 'PENDING_REVIEW');
    assert.equal(created.userId, 'cust_fresh');
    console.log('✓ Test 1 PASS: Customer with no previous application can apply');
  }

  // 2. Customer with a rejected application can apply again
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_rej_once');
    const deps = createDeps(fs);

    const first = await createGrantApplication(
      { authenticatedUid: 'cust_rej_once', payload: buildPayload({ requestedAmount: 5000 }) },
      deps
    );
    await reviewGrantApplication(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { decision: 'REJECT', rejectionReason: 'Insufficient supporting documentation.' },
      },
      deps
    );

    const elig = await getCustomerGrantApplicationsWithEligibility('cust_rej_once', deps);
    assert.equal(elig.eligibility.canApply, true);
    assert.equal(elig.eligibility.permanentlyIneligible, false);
    assert.equal(elig.eligibility.reasonCode, 'ELIGIBLE_AFTER_REJECTION');
    assert.equal(elig.eligibility.rejectedCount, 1);

    const second = await createGrantApplication(
      { authenticatedUid: 'cust_rej_once', payload: buildPayload({ requestedAmount: 7500 }) },
      deps
    );
    assert.notEqual(second.id, first.id);
    assert.equal(second.status, 'PENDING_REVIEW');
    console.log('✓ Test 2 PASS: Customer with a rejected application can apply again');
  }

  // 3. Customer with multiple rejected applications can apply again
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_rej_multi');
    const deps = createDeps(fs);

    const app1 = await createGrantApplication(
      { authenticatedUid: 'cust_rej_multi', payload: buildPayload({ requestedAmount: 4000 }) },
      deps
    );
    await reviewGrantApplication(
      {
        grantId: app1.id,
        adminUid: 'admin_1',
        payload: { decision: 'REJECT', rejectionReason: 'First review: incomplete details.' },
      },
      deps
    );

    const app2 = await createGrantApplication(
      { authenticatedUid: 'cust_rej_multi', payload: buildPayload({ requestedAmount: 6000 }) },
      deps
    );
    await reviewGrantApplication(
      {
        grantId: app2.id,
        adminUid: 'admin_1',
        payload: { decision: 'REJECT', rejectionReason: 'Second review: address mismatch.' },
      },
      deps
    );

    const elig = await getCustomerGrantApplicationsWithEligibility('cust_rej_multi', deps);
    assert.equal(elig.eligibility.canApply, true);
    assert.equal(elig.eligibility.permanentlyIneligible, false);
    assert.equal(elig.eligibility.reasonCode, 'ELIGIBLE_AFTER_REJECTION');
    assert.equal(elig.eligibility.rejectedCount, 2);

    const app3 = await createGrantApplication(
      { authenticatedUid: 'cust_rej_multi', payload: buildPayload({ requestedAmount: 8000 }) },
      deps
    );
    assert.equal(app3.status, 'PENDING_REVIEW');
    assert.equal(fs._getCol(GRANT_COLLECTION).size, 3);
    console.log('✓ Test 3 PASS: Customer with multiple rejected applications can apply again');
  }

  // 4. Customer with an approved application (even NOT yet disbursed) is permanently blocked
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_appr_held');
    seedReserve(fs, 0, false); // Unfunded => APPROVED, AWAITING_FUNDING (not disbursed)
    const deps = createDeps(fs);

    const first = await createGrantApplication(
      { authenticatedUid: 'cust_appr_held', payload: buildPayload({ requestedAmount: 15000 }) },
      deps
    );
    const approved = await reviewGrantApplication(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 12000 },
      },
      deps
    );
    assert.equal(approved.application.status, 'APPROVED');
    assert.equal(approved.application.credited, false);
    assert.equal(approved.application.paymentStatus, 'AWAITING_FUNDING');

    const lockDoc = fs._getCol(GRANT_ACTIVE_LOCKS_COLLECTION).get('cust_appr_held')!;
    assert.equal(lockDoc.hasApprovedGrant, true);

    const elig = await getCustomerGrantApplicationsWithEligibility('cust_appr_held', deps);
    assert.equal(elig.eligibility.canApply, false);
    assert.equal(elig.eligibility.permanentlyIneligible, true);
    assert.equal(elig.eligibility.reasonCode, 'ALREADY_APPROVED');
    assert.match(elig.eligibility.message || '', /already received grant approval/i);

    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_appr_held', payload: buildPayload() }, deps),
      (err: any) =>
        err.statusCode === 409 &&
        err.errorCode === 'PROGRAMME_GRANT_ALREADY_APPROVED' &&
        /already received grant approval/i.test(err.message)
    );

    // Also verify historical APPROVED record works even if grant_active_locks doc is missing / lacks flag
    const fsLegacy = createConcurrentInMemoryFirestore();
    seedCustomer(fsLegacy, 'cust_legacy_appr');
    fsLegacy._getCol(GRANT_COLLECTION).set('grnt_hist_appr_1', {
      id: 'grnt_hist_appr_1',
      referenceNumber: 'MV-GRNT-2025-OLD1',
      programmeId: 'monvera-christmas-new-year-grant-2026',
      userId: 'cust_legacy_appr',
      status: 'APPROVED',
      paymentStatus: 'AWAITING_FUNDING',
      credited: false,
      requestedAmount: 5000,
      approvedAmount: 5000,
      submittedAt: '2025-12-01T00:00:00.000Z',
    });
    const legacyDeps = createDeps(fsLegacy);
    const legacyElig = await getCustomerGrantApplicationsWithEligibility('cust_legacy_appr', legacyDeps);
    assert.equal(legacyElig.eligibility.canApply, false);
    assert.equal(legacyElig.eligibility.permanentlyIneligible, true);
    assert.equal(legacyElig.eligibility.reasonCode, 'ALREADY_APPROVED');
    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_legacy_appr', payload: buildPayload() }, legacyDeps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_APPROVED'
    );

    // Also verify API normalizer preserves eligibility payload cleanly
    const normalized = normalizeMyGrantApplicationsResponse(
      { success: true, applications: legacyElig.applications, eligibility: legacyElig.eligibility },
      200
    );
    assert.equal(normalized.eligibility?.permanentlyIneligible, true);
    assert.equal(normalized.eligibility?.reasonCode, 'ALREADY_APPROVED');
    console.log('✓ Test 4 PASS: Customer with approved (undisbursed & historical) application is permanently blocked');
  }

  // 5. Customer with a disbursed application is permanently blocked
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_disbursed', 250);
    seedReserve(fs, 100000, true);
    const deps = createDeps(fs);

    const first = await createGrantApplication(
      { authenticatedUid: 'cust_disbursed', payload: buildPayload({ requestedAmount: 5000 }) },
      deps
    );
    const approved = await reviewGrantApplication(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 5000 },
      },
      deps
    );
    assert.equal(approved.application.status, 'APPROVED');
    assert.equal(approved.creditedNow, false);

    const paid = await updateGrantPaymentStatus(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { paymentStatus: 'PAID' },
      },
      deps
    );
    assert.equal(paid.application.status, 'PAID');
    assert.equal(paid.creditedNow, true);

    const elig = await getCustomerGrantApplicationsWithEligibility('cust_disbursed', deps);
    assert.equal(elig.eligibility.canApply, false);
    assert.equal(elig.eligibility.permanentlyIneligible, true);
    assert.equal(elig.eligibility.reasonCode, 'ALREADY_PAID');

    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_disbursed', payload: buildPayload() }, deps),
      (err: any) =>
        err.statusCode === 409 &&
        err.errorCode === 'PROGRAMME_GRANT_ALREADY_PAID' &&
        /already received grant approval/i.test(err.message)
    );

    // Legacy status 'DISBURSED' also permanently blocks
    const legacyDisbElig = evaluateCustomerGrantEligibility(
      [{ id: 'grnt_legacy_disb', referenceNumber: 'MV-GRNT-LEGACY', status: 'DISBURSED' as any }],
      null
    );
    assert.equal(legacyDisbElig.canApply, false);
    assert.equal(legacyDisbElig.permanentlyIneligible, true);
    assert.equal(legacyDisbElig.reasonCode, 'ALREADY_PAID');
    console.log('✓ Test 5 PASS: Customer with disbursed/paid application is permanently blocked');
  }

  // 6. Customer cannot bypass restriction by changing client-supplied UID/userId in payload
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_approved_attacker');
    seedCustomer(fs, 'cust_innocent_other');
    seedReserve(fs, 0, false);
    const deps = createDeps(fs);

    const approvedApp = await createGrantApplication(
      { authenticatedUid: 'cust_approved_attacker', payload: buildPayload() },
      deps
    );
    await reviewGrantApplication(
      {
        grantId: approvedApp.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 10000 },
      },
      deps
    );

    // Forged userId / uid / authenticatedUid in request payload must be ignored
    await assert.rejects(
      () =>
        createGrantApplication(
          {
            authenticatedUid: 'cust_approved_attacker',
            payload: buildPayload({
              userId: 'cust_innocent_other',
              uid: 'cust_innocent_other',
              authenticatedUid: 'cust_innocent_other',
            }),
          },
          deps
        ),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_APPROVED'
    );

    // Verify innocent customer was NOT polluted with any application
    assert.equal(
      (await getCustomerGrantApplicationsWithEligibility('cust_innocent_other', deps)).applications.length,
      0
    );

    // Also test eligible customer passing another UID in body — record belongs strictly to authenticatedUid
    const createdByInnocent = await createGrantApplication(
      {
        authenticatedUid: 'cust_innocent_other',
        payload: buildPayload({ userId: 'some_other_uid', uid: 'some_other_uid' }),
      },
      deps
    );
    assert.equal(createdByInnocent.userId, 'cust_innocent_other');
    console.log('✓ Test 6 PASS: Client-supplied UID/userId cannot bypass restriction or impersonate another customer');
  }

  // 7. Two simultaneous application requests cannot bypass the restriction
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_race');
    const deps = createDeps(fs);

    const results = await Promise.allSettled([
      createGrantApplication({ authenticatedUid: 'cust_race', payload: buildPayload({ requestedAmount: 5000 }) }, deps),
      createGrantApplication({ authenticatedUid: 'cust_race', payload: buildPayload({ requestedAmount: 6000 }) }, deps),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    assert.equal(fulfilled.length, 1, `Expected exactly 1 concurrent submission to succeed, got ${fulfilled.length}`);
    assert.equal(rejected.length, 1, `Expected exactly 1 concurrent submission to be rejected, got ${rejected.length}`);
    assert.equal((rejected[0].reason as any)?.statusCode, 409);
    assert.equal(fs._getCol(GRANT_COLLECTION).size, 1);
    console.log('✓ Test 7 PASS: Two simultaneous submissions cannot bypass the eligibility lock (1 succeeded, 1 blocked 409)');
  }

  // 8. Unauthenticated user cannot submit a grant application (service + real Express route)
  {
    const fs = createConcurrentInMemoryFirestore();
    const deps = createDeps(fs);

    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: '', payload: buildPayload() }, deps),
      (err: any) => err.statusCode === 401 && err.errorCode === 'UNAUTHORIZED'
    );
    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: '   ', payload: buildPayload() }, deps),
      (err: any) => err.statusCode === 401 && err.errorCode === 'UNAUTHORIZED'
    );

    const app = express();
    app.use(express.json());
    app.use(createGrantRouter(deps));
    const server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const port = server.address().port;
      const postRes = await fetch(`http://127.0.0.1:${port}/api/grants/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload({ userId: 'cust_spoof' })),
      });
      assert.ok(
        postRes.status === 401 || postRes.status === 503,
        `Expected unauthenticated POST /api/grants/apply to return 401 or 503 (fail-closed), got ${postRes.status}`
      );
      const getRes = await fetch(`http://127.0.0.1:${port}/api/grants/my-applications`);
      assert.ok(
        getRes.status === 401 || getRes.status === 503,
        `Expected unauthenticated GET /api/grants/my-applications to return 401 or 503 (fail-closed), got ${getRes.status}`
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    console.log('✓ Test 8 PASS: Unauthenticated users are rejected (service 401 + route fail-closed)');
  }

  // 9. Existing customer historical grant records remain unchanged (incl. unclassified statuses)
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_hist_mixed');
    const deps = createDeps(fs);

    const histRejected = {
      id: 'grnt_hist_rej',
      referenceNumber: 'MV-GRNT-2025-REJ1',
      programmeId: 'monvera-christmas-new-year-grant-2026',
      userId: 'cust_hist_mixed',
      status: 'REJECTED',
      paymentStatus: 'NOT_INITIATED',
      rejectionReason: 'Historical rejection',
      requestedAmount: 3000,
      approvedAmount: null,
      credited: false,
      submittedAt: '2025-11-10T00:00:00.000Z',
    };
    const histUnclassified = {
      id: 'grnt_hist_unknown',
      referenceNumber: 'MV-GRNT-2024-UNK9',
      programmeId: 'monvera-christmas-new-year-grant-2026',
      userId: 'cust_hist_mixed',
      status: 'LEGACY_ARCHIVED_DRAFT',
      requestedAmount: 2000,
      submittedAt: '2024-12-01T00:00:00.000Z',
    };
    fs._getCol(GRANT_COLLECTION).set(histRejected.id, clone(histRejected));
    fs._getCol(GRANT_COLLECTION).set(histUnclassified.id, clone(histUnclassified));

    const eligCheck = await getCustomerGrantApplicationsWithEligibility('cust_hist_mixed', deps);
    // Unclassified historical record must NOT be falsely assumed approved/disbursed and MUST be reported
    assert.equal(eligCheck.eligibility.canApply, true);
    assert.equal(eligCheck.eligibility.permanentlyIneligible, false);
    assert.deepEqual(eligCheck.eligibility.unclassifiedRecordIds, ['grnt_hist_unknown']);

    // Verify historical records are byte-for-byte unchanged after eligibility read
    assert.deepEqual(fs._getCol(GRANT_COLLECTION).get(histRejected.id), histRejected);
    assert.deepEqual(fs._getCol(GRANT_COLLECTION).get(histUnclassified.id), histUnclassified);

    // Even after submitting a new application, historical records remain untouched
    await createGrantApplication({ authenticatedUid: 'cust_hist_mixed', payload: buildPayload() }, deps);
    assert.deepEqual(fs._getCol(GRANT_COLLECTION).get(histRejected.id), histRejected);
    assert.deepEqual(fs._getCol(GRANT_COLLECTION).get(histUnclassified.id), histUnclassified);
    console.log('✓ Test 9 PASS: Historical grant records remain unchanged and unclassified statuses are flagged, not invented');
  }

  // 10. Existing grant approval and disbursement functionality remains unaffected
  {
    const fs = createConcurrentInMemoryFirestore();
    seedCustomer(fs, 'cust_full_flow', 500);
    seedReserve(fs, 0, false);
    const deps = createDeps(fs);

    const app = await createGrantApplication(
      { authenticatedUid: 'cust_full_flow', payload: buildPayload({ requestedAmount: 20000 }) },
      deps
    );
    const heldApprove = await reviewGrantApplication(
      { grantId: app.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 15000 } },
      deps
    );
    assert.equal(heldApprove.application.status, 'APPROVED');
    assert.equal(heldApprove.application.paymentStatus, 'AWAITING_FUNDING');
    assert.equal(heldApprove.creditedNow, false);
    assert.equal(fs._getCol('accounts').get('cust_full_flow')!.checkingBalance, 500);

    // Reapplying while APPROVED held is blocked permanently
    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_full_flow', payload: buildPayload() }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_APPROVED'
    );

    // Now authorize reserve -> PAYMENT_PROCESSING -> PAID
    seedReserve(fs, 50000, true);
    const processing = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAYMENT_PROCESSING' } },
      deps
    );
    assert.equal(processing.application.status, 'PAYMENT_PROCESSING');

    // Reapplying while PAYMENT_PROCESSING is also blocked permanently
    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_full_flow', payload: buildPayload() }, deps),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_APPROVED'
    );

    const paid = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(paid.creditedNow, true);
    assert.equal(paid.application.status, 'PAID');
    assert.equal(fs._getCol('accounts').get('cust_full_flow')!.checkingBalance, 15500);
    assert.equal(fs._getCol(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 35000);

    // Duplicate PAID replay remains idempotent
    const replay = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(replay.creditedNow, false);
    assert.equal(replay.isDuplicateCredit, true);
    assert.equal(fs._getCol('accounts').get('cust_full_flow')!.checkingBalance, 15500);

    const finalLock = fs._getCol(GRANT_ACTIVE_LOCKS_COLLECTION).get('cust_full_flow')!;
    assert.equal(finalLock.hasApprovedGrant, true);
    assert.equal(finalLock.hasPaidGrant, true);

    console.log('✓ Test 10 PASS: Full grant approval, reserve deduction, disbursement, idempotency, and permanent lock flags preserved');
  }

  console.log('ALL 10/10 BATCH 6 GRANT ELIGIBILITY TESTS PASSED (MOCKED IN-MEMORY).');
}

runTests().catch((err) => {
  console.error('Batch 6 eligibility test suite failed:', err);
  process.exit(1);
});
