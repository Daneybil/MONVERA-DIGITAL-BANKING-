import assert from 'node:assert/strict';
import {
  createGrantApplication,
  listCustomerGrantApplications,
  getCustomerGrantApplicationById,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  toCustomerGrantView,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import { sanitizePushActionView } from './src/utils/pushNotificationPayload';
import {
  MONVERA_GRANT_PROGRAMME_CONFIG,
  type CreateGrantApplicationPayload,
  type GrantDebitCardNetwork,
} from './src/types/grant';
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
    _setFailNextCommit: (val: boolean) => {
      failNextCommit = val;
    },
  };

  return firestore;
}

function buildPayload(overrides: Partial<CreateGrantApplicationPayload> & Record<string, any> = {}): any {
  return {
    fullLegalName: 'Ada Lovelace',
    country: 'United States',
    email: 'ada@example.com',
    phone: '+15551234567',
    residentialAddress: '100 Congress Ave, Austin, TX',
    requestedAmount: 75000,
    purpose: 'Small Business Equipment Expansion',
    explanation: 'Purchasing local workshop machinery and expanding neighborhood staffing capacity.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA',
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

function createDeps(
  firestore: any,
  overrides?: Partial<GrantServiceDeps> & {
    capturedNotifications?: PersistNotificationInput[];
    capturedOutboxEvents?: Array<Record<string, any>>;
  }
) {
  const capturedNotifications = overrides?.capturedNotifications || [];
  const capturedOutboxEvents = overrides?.capturedOutboxEvents || [];

  const deps: GrantServiceDeps = {
    firestore,
    isAdminConfigured: () => true,
    now: () => new Date('2026-12-26T12:00:00.000Z'),
    prepareOutboxBatch: async (_tx, _fs, items) => {
      capturedOutboxEvents.push(...items.map((item) => clone(item)));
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
      capturedNotifications.push(clone(input));
      return { persistedToFirestore: true, notification: input as any };
    },
    ...overrides,
  };

  return { deps, capturedNotifications, capturedOutboxEvents };
}

function seedCustomer(firestore: any, uid: string, checkingBalance = 500) {
  firestore._getCol('users').set(uid, {
    id: uid,
    email: `${uid}@example.com`,
    firstName: 'Ada',
    lastName: 'Lovelace',
    fullName: 'Ada Lovelace',
    permanentAccountNumber: '1234567890',
    role: 'customer',
    status: 'active',
    checkingBalance,
    savingsBalance: 0,
    totalBalance: checkingBalance,
  });
  firestore._getCol('accounts').set(uid, {
    id: uid,
    userId: uid,
    checkingBalance,
    savingsBalance: 0,
    totalBalance: checkingBalance,
    availableBalance: checkingBalance,
    investedBalance: 0,
    pendingBalance: 0,
    accounts: [
      {
        id: `acc_chk_${uid}`,
        userId: uid,
        type: 'CHECKING',
        accountNumber: '1234567890',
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
    ],
  });
}

function seedAuthorizedReserve(firestore: any, availableBalance = 250000) {
  firestore._getCol(GRANT_RESERVES_COLLECTION).set(DEFAULT_GRANT_RESERVE_ID, {
    id: DEFAULT_GRANT_RESERVE_ID,
    fundingAuthorized: true,
    verifiedFundingSource: 'Monvera Authorized Grant Reserve',
    availableBalance,
  });
}

async function runGrantTestSuite() {
  console.log('=== MONVERA DEDICATED GRANT PROGRAMME AUTOMATED TEST SUITE ===');

  // 1. Customer submission, validation & confirmation reference
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_val');
    const { deps, capturedNotifications, capturedOutboxEvents } = createDeps(fs);

    const invalidCases: Array<[Record<string, any>, string]> = [
      [{ fullLegalName: 'A' }, 'INVALID_FULL_NAME'],
      [{ country: 'Invalid Utopia' }, 'INVALID_COUNTRY'],
      [{ email: 'not-an-email' }, 'INVALID_EMAIL'],
      [{ phone: '123' }, 'INVALID_PHONE'],
      [{ residentialAddress: '123' }, 'INVALID_ADDRESS'],
      [{ purpose: 'Hi' }, 'INVALID_PURPOSE'],
      [{ explanation: 'Too short' }, 'INVALID_EXPLANATION'],
      [{ hasSupportedDebitCard: false }, 'DEBIT_CARD_ELIGIBILITY_REQUIRED'],
      [{ declarationsAccepted: false }, 'DECLARATIONS_REQUIRED'],
      [{ consentAccepted: false }, 'CONSENT_REQUIRED'],
      [{ internationalComplianceAcknowledged: false }, 'COMPLIANCE_ACK_REQUIRED'],
    ];

    for (const [override, expectedCode] of invalidCases) {
      await assert.rejects(
        () => createGrantApplication({ authenticatedUid: 'cust_val', payload: buildPayload(override) }, deps),
        (err: any) => err.statusCode === 400 && err.errorCode === expectedCode
      );
    }

    const created = await createGrantApplication(
      { authenticatedUid: 'cust_val', payload: buildPayload({ requestedAmount: 15000 }) },
      deps
    );
    assert.ok(created.id.startsWith('grnt_'));
    assert.ok(created.referenceNumber.length >= 8);
    assert.equal(created.status, 'PENDING_REVIEW');
    assert.equal(created.requestedAmount, 15000);
    assert.equal(capturedNotifications[0].id, `notif_grant_submitted_${created.id}`);
    assert.equal(capturedNotifications[0].actionView, 'grants');
    assert.equal(capturedOutboxEvents[0].eventKey, `${created.id}:SUBMITTED`);
    assert.equal(capturedOutboxEvents[0].payload?.actionUrl, '/dashboard?view=grants');

    const ownList = await listCustomerGrantApplications('cust_val', deps);
    assert.equal(ownList.length, 1);
    const otherList = await listCustomerGrantApplications('cust_other', deps);
    assert.equal(otherList.length, 0);
    await assert.rejects(
      () => getCustomerGrantApplicationById('cust_other', created.id, deps),
      (err: any) => err.statusCode === 403 || err.statusCode === 404
    );
    console.log('✓ 1. Customer submission, field validation, confirmation ref & ownership isolation verified');
  }

  // 2. Duplicate application prevention (active lock & already paid)
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_dup');
    const { deps } = createDeps(fs);

    await createGrantApplication({ authenticatedUid: 'cust_dup', payload: buildPayload() }, deps);
    await assert.rejects(
      () => createGrantApplication({ authenticatedUid: 'cust_dup', payload: buildPayload() }, deps),
      (err: any) => err.statusCode === 409
    );

    const fsPaid = createInMemoryFirestore();
    seedCustomer(fsPaid, 'cust_paid_dup');
    seedAuthorizedReserve(fsPaid, 100000);
    const { deps: paidDeps } = createDeps(fsPaid);
    const first = await createGrantApplication(
      { authenticatedUid: 'cust_paid_dup', payload: buildPayload({ requestedAmount: 5000 }) },
      paidDeps
    );
    const approvedFirst = await reviewGrantApplication(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 5000 },
      },
      paidDeps
    );
    assert.equal(approvedFirst.creditedNow, false);
    assert.equal(approvedFirst.application.status, 'APPROVED');
    await updateGrantPaymentStatus(
      {
        grantId: first.id,
        adminUid: 'admin_1',
        payload: { paymentStatus: 'PAID' },
      },
      paidDeps
    );
    await assert.rejects(
      () =>
        createGrantApplication(
          { authenticatedUid: 'cust_paid_dup', payload: buildPayload({ requestedAmount: 5000 }) },
          paidDeps
        ),
      (err: any) => err.statusCode === 409 && err.errorCode === 'PROGRAMME_GRANT_ALREADY_PAID'
    );
    console.log('✓ 2. Duplicate application prevention (active lock & already-paid guard) verified');
  }

  // 3. Supported card networks & Verve rejection
  {
    const validNetworks: GrantDebitCardNetwork[] = [
      'VISA',
      'MASTERCARD',
      'AMEX',
      'DISCOVER',
      'UNIONPAY',
      'OTHER_SUPPORTED',
    ];
    for (const network of validNetworks) {
      const fs = createInMemoryFirestore();
      seedCustomer(fs, `cust_${network}`);
      const { deps } = createDeps(fs);
      const app = await createGrantApplication(
        { authenticatedUid: `cust_${network}`, payload: buildPayload({ debitCardNetwork: network }) },
        deps
      );
      assert.equal(app.debitCardNetwork, network);
    }

    const fsVerve = createInMemoryFirestore();
    seedCustomer(fsVerve, 'cust_verve');
    const { deps } = createDeps(fsVerve);
    await assert.rejects(
      () =>
        createGrantApplication(
          { authenticatedUid: 'cust_verve', payload: buildPayload({ debitCardNetwork: 'VERVE' as any }) },
          deps
        ),
      (err: any) => err.statusCode === 400 && err.errorCode === 'INVALID_CARD_NETWORK'
    );
    console.log('✓ 3. All 6 supported card networks accepted (incl. OTHER_SUPPORTED) and VERVE rejected');
  }

  // 4. $1,000–$100,000 application & approval limits
  {
    assert.equal(MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd, 1000);
    assert.equal(MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd, 100000);

    for (const okAmt of [1000, 100000]) {
      const fs = createInMemoryFirestore();
      seedCustomer(fs, `cust_ok_${okAmt}`);
      const { deps } = createDeps(fs);
      const app = await createGrantApplication(
        { authenticatedUid: `cust_ok_${okAmt}`, payload: buildPayload({ requestedAmount: okAmt }) },
        deps
      );
      assert.equal(app.requestedAmount, okAmt);
    }

    for (const badAmt of [999.99, 100000.01, -500, Number.NaN]) {
      const fs = createInMemoryFirestore();
      seedCustomer(fs, 'cust_bad_amt');
      const { deps } = createDeps(fs);
      await assert.rejects(
        () =>
          createGrantApplication(
            { authenticatedUid: 'cust_bad_amt', payload: buildPayload({ requestedAmount: badAmt }) },
            deps
          ),
        (err: any) => err.statusCode === 400
      );
    }
    console.log('✓ 4. Grant amount limits ($1,000–$100,000 USD) strictly enforced');
  }

  // 5–10. Full lifecycle, reduced approval, <= requestedAmount, rejection reason, privacy, all 6 notifications, failure resilience
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_life', 500);
    const { deps, capturedNotifications, capturedOutboxEvents } = createDeps(fs);

    // Submitted
    const app = await createGrantApplication(
      { authenticatedUid: 'cust_life', payload: buildPayload({ requestedAmount: 75000 }) },
      deps
    );

    // Under Review
    await reviewGrantApplication(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        payload: { decision: 'UNDER_REVIEW', reviewNotes: 'PRIVATE_REVIEW_MEMO_UR' },
      },
      deps
    );

    // Cannot approve above requestedAmount
    await assert.rejects(
      () =>
        reviewGrantApplication(
          {
            grantId: app.id,
            adminUid: 'admin_1',
            payload: { decision: 'APPROVE', approvedAmount: 75001 },
          },
          deps
        ),
      (err: any) => err.statusCode === 400 && err.errorCode === 'APPROVED_EXCEEDS_REQUESTED'
    );

    // Reduced approval ($20,000 < $75,000) with NO reserve -> AWAITING_FUNDING (held)
    const heldApprove = await reviewGrantApplication(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 20000, reviewNotes: 'PRIVATE_APPROVAL_MEMO' },
      },
      deps
    );
    assert.equal(heldApprove.creditedNow, false);
    assert.equal(heldApprove.application.paymentStatus, 'AWAITING_FUNDING');

    // Customer view privacy
    const customerView = toCustomerGrantView(fs._getCol(GRANT_COLLECTION).get(app.id) as any);
    assert.equal(customerView.reviewNotesCustomerVisible, null);
    assert.ok(!('reviewNotes' in customerView));
    assert.equal(customerView.rejectionReason, null);

    // Unfunded reserve blocks PAYMENT_PROCESSING and PAID
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAYMENT_PROCESSING' } },
          deps
        ),
      (err: any) => err.statusCode === 409 && err.errorCode === 'FUNDING_NOT_AUTHORIZED'
    );

    // Authorize reserve, test PAYMENT_PROCESSING with simulated notification persistence failure
    seedAuthorizedReserve(fs, 200000);
    const { deps: failingNotifDeps, capturedNotifications: failedNotifs } = createDeps(fs, {
      persistNotificationDetailed: async (input) => {
        failedNotifs.push(clone(input));
        return { persistedToFirestore: false, notification: input as any, error: 'SIMULATED_NOTIFICATION_OUTAGE' };
      },
    });
    const procRes = await updateGrantPaymentStatus(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        payload: { paymentStatus: 'PAYMENT_PROCESSING', reviewNotes: 'PRIVATE_PROC_NOTE' },
      },
      failingNotifDeps
    );
    assert.equal(procRes.application.paymentStatus, 'PAYMENT_PROCESSING');
    assert.equal(failedNotifs[0].id, `notif_grant_processing_${app.id}`);
    assert.equal(failedNotifs[0].actionView, 'grants');
    assert.ok(!JSON.stringify(failedNotifs[0]).includes('PRIVATE_PROC_NOTE'));

    // Tampered approvedAmount > $100,000 blocked in updateGrantPaymentStatus
    fs._getCol(GRANT_COLLECTION).get(app.id)!.approvedAmount = 125000;
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          deps
        ),
      (err: any) => err.statusCode === 400
    );
    fs._getCol(GRANT_COLLECTION).get(app.id)!.approvedAmount = 20000;

    // PAID disbursement + MONEY_RECEIVED outbox / TRANSACTION in-app + actionView 'grants'
    const paidRes = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(paidRes.creditedNow, true);
    assert.equal(paidRes.isDuplicateCredit, false);
    assert.equal(paidRes.application.paymentStatus, 'PAID');
    assert.equal(fs._getCol('accounts').get('cust_life')!.checkingBalance, 20500);

    // Duplicate PAID replay does not double-credit or emit duplicate notification
    const notifCountBeforeReplay = capturedNotifications.length;
    const replayRes = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(replayRes.creditedNow, false);
    assert.equal(replayRes.isDuplicateCredit, true);
    assert.equal(fs._getCol('accounts').get('cust_life')!.checkingBalance, 20500);
    assert.equal(capturedNotifications.length, notifCountBeforeReplay);

    // Verify all captured notifications route to 'grants' and leak zero private notes
    const serializedAll = JSON.stringify({ capturedNotifications, capturedOutboxEvents });
    assert.ok(!serializedAll.includes('PRIVATE_REVIEW_MEMO_UR'));
    assert.ok(!serializedAll.includes('PRIVATE_APPROVAL_MEMO'));
    assert.ok(!serializedAll.includes('PRIVATE_PROC_NOTE'));

    for (const notif of capturedNotifications) {
      assert.equal(notif.actionView, 'grants');
      assert.equal(sanitizePushActionView(notif.actionView), 'grants');
      assert.equal(notif.userId, 'cust_life');
    }

    const paidNotif = capturedNotifications.at(-1)!;
    assert.equal(paidNotif.type, 'TRANSACTION');
    assert.ok(paidNotif.id!.startsWith('notif_grant_'));
    const paidOutbox = capturedOutboxEvents.find((e) => e.dispatchType === 'MONEY_RECEIVED');
    assert.ok(paidOutbox, 'Expected MONEY_RECEIVED outbox event on PAID grant disbursement');
    assert.equal(paidOutbox!.payload?.actionUrl, '/dashboard?view=transactions');

    const approvedNotif = capturedNotifications.find((n) => n.id === `notif_grant_approved_${app.id}`);
    assert.ok(approvedNotif);
    assert.ok(approvedNotif!.message.includes('20,000.00'));
    assert.ok(approvedNotif!.message.includes('75,000.00'));

    console.log('✓ 5. Lifecycle, reduced approval, <= requestedAmount, privacy, 6 notifications, failure resilience, reserve guard & duplicate PAID protection verified');
  }

  // 6. Rejection reason validation, visibility & zero internal note leak
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_rej');
    const { deps, capturedNotifications } = createDeps(fs);

    const app = await createGrantApplication(
      { authenticatedUid: 'cust_rej', payload: buildPayload({ requestedAmount: 10000 }) },
      deps
    );
    await assert.rejects(
      () =>
        reviewGrantApplication(
          { grantId: app.id, adminUid: 'admin_1', payload: { decision: 'REJECT', rejectionReason: 'no' } },
          deps
        ),
      (err: any) => err.statusCode === 400 && err.errorCode === 'REJECTION_REASON_REQUIRED'
    );

    await reviewGrantApplication(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        payload: {
          decision: 'REJECT',
          rejectionReason: 'Unable to verify applicant documentation.',
          reviewNotes: 'PRIVATE_RISK_FLAG_XYZ',
        },
      },
      deps
    );

    const rejNotif = capturedNotifications.find((n) => n.id === `notif_grant_rejected_${app.id}`);
    assert.ok(rejNotif);
    assert.equal(rejNotif!.actionView, 'grants');
    assert.ok(rejNotif!.message.includes('Unable to verify applicant documentation.'));
    assert.ok(!JSON.stringify(rejNotif).includes('PRIVATE_RISK_FLAG_XYZ'));
    const customerView = toCustomerGrantView(fs._getCol(GRANT_COLLECTION).get(app.id) as any);
    assert.equal(customerView.rejectionReason, 'Unable to verify applicant documentation.');
    assert.equal(customerView.reviewNotesCustomerVisible, null);
    console.log('✓ 6. Rejection reason enforcement & internal note redaction verified');
  }

  // 7. Full-amount funded approval, PAID timing on failed commit & ledger reconciliation conflict
  {
    // 7a. Failed transaction commit must NOT emit PAID notification
    const fsFail = createInMemoryFirestore();
    seedCustomer(fsFail, 'cust_commit_fail', 100);
    seedAuthorizedReserve(fsFail, 150000);
    const { deps: failDeps, capturedNotifications: failNotifs } = createDeps(fsFail);
    const appFail = await createGrantApplication(
      { authenticatedUid: 'cust_commit_fail', payload: buildPayload({ requestedAmount: 100000 }) },
      failDeps
    );
    const approvedFail = await reviewGrantApplication(
      { grantId: appFail.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 100000 } },
      failDeps
    );
    assert.equal(approvedFail.creditedNow, false);
    fsFail._setFailNextCommit(true);
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: appFail.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          failDeps
        ),
      /SIMULATED_TRANSACTION_COMMIT_FAILURE/
    );
    assert.ok(!failNotifs.some((n) => n.type === 'TRANSACTION' && n.id?.startsWith('notif_grant_')));
    assert.equal(fsFail._getCol('accounts').get('cust_commit_fail')!.checkingBalance, 100);

    // 7b. Reconciliation conflict (canonical accounts/{uid} vs legacy accounts/{permanentAccountNumber}) blocks payout with 409 and emits zero PAID notification
    const fsConflict = createInMemoryFirestore();
    seedCustomer(fsConflict, 'cust_conflict', 500);
    fsConflict._getCol('accounts').set('1234567890', {
      id: '1234567890',
      userId: 'cust_conflict',
      checkingBalance: 200,
      savingsBalance: 0,
      totalBalance: 200,
      availableBalance: 200,
    });
    seedAuthorizedReserve(fsConflict, 150000);
    const { deps: conflictDeps, capturedNotifications: conflictNotifs } = createDeps(fsConflict);
    const appConflict = await createGrantApplication(
      { authenticatedUid: 'cust_conflict', payload: buildPayload({ requestedAmount: 10000 }) },
      conflictDeps
    );
    const approvedConflict = await reviewGrantApplication(
      { grantId: appConflict.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 10000 } },
      conflictDeps
    );
    assert.equal(approvedConflict.creditedNow, false);
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: appConflict.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          conflictDeps
        ),
      (err: any) => err.statusCode === 409 && err.errorCode === 'ACCOUNT_RECONCILIATION_REQUIRED'
    );
    assert.equal(fsConflict._getCol(GRANT_RESERVES_COLLECTION).get(DEFAULT_GRANT_RESERVE_ID)!.availableBalance, 150000);
    assert.equal(fsConflict._getCol('accounts').get('cust_conflict')!.checkingBalance, 500);
    assert.equal(fsConflict._getCol('accounts').get('1234567890')!.checkingBalance, 200);
    assert.ok(!conflictNotifs.some((n) => n.type === 'TRANSACTION' && n.id?.startsWith('notif_grant_')));
    console.log('✓ 7. Full-amount commit-failure safety & ledger reconciliation conflict protection verified');
  }

  // 8. Sensitive card data rejection
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_sens');
    const { deps } = createDeps(fs);

    for (const forbiddenKey of ['cardNumber', 'cvv', 'cvc', 'pin', 'otp', 'password']) {
      await assert.rejects(
        () =>
          createGrantApplication(
            {
              authenticatedUid: 'cust_sens',
              payload: buildPayload({ [forbiddenKey]: '4111111111111111' }),
            },
            deps
          ),
        (err: any) => err.statusCode === 400 && err.errorCode === 'SENSITIVE_CARD_DATA_REJECTED'
      );
    }
    console.log('✓ 8. Deep sensitive card data rejection verified');
  }

  console.log('ALL 8/8 MONVERA GRANT PROGRAMME AUTOMATED TEST SUITES PASSED.');
}

runGrantTestSuite().catch((err) => {
  console.error('Grant programme test suite failed:', err);
  process.exit(1);
});
