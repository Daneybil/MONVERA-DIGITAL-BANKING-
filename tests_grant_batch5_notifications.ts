import assert from 'node:assert/strict';
import {
  createGrantApplication,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  buildGrantReceivedMessage,
  buildGrantApprovedMessage,
  buildGrantDisbursedMessage,
  formatGrantNotificationAmount,
  resolveGrantNotificationRecipientName,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import {
  persistCustomerNotificationDetailed,
  type PersistNotificationInput,
} from './server/services/notificationStore';
import {
  NOTIFICATION_OUTBOX_COLLECTION,
  prepareNotificationOutboxBatch,
  writePreparedNotificationOutboxBatchInTransaction,
  type CreateOutboxRecordInput,
} from './server/services/notificationOutbox';
import { db } from './server/db';
import {
  type CreateGrantApplicationPayload,
  type GrantDebitCardNetwork,
} from './src/types/grant';

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function createInMemoryFirestore(
  seed: Record<string, Record<string, Record<string, any>>> = {}
) {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let failNextCommit = false;
  let failNextDocWriteCollection: string | null = null;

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
      if (failNextDocWriteCollection === colName) {
        failNextDocWriteCollection = null;
        throw new Error(`SIMULATED_WRITE_FAILURE:${colName}`);
      }
      const prev = opts?.merge ? ensureCollection(colName).get(docId) || {} : {};
      ensureCollection(colName).set(docId, { ...clone(prev), ...clone(data) });
    },
    update: async (data: Record<string, any>) => {
      const prev = ensureCollection(colName).get(docId);
      if (prev === undefined) throw new Error(`NOT_FOUND: ${colName}/${docId}`);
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
            if (prev === undefined) throw new Error(`NOT_FOUND: ${ref.path}`);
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
      for (const write of pendingWrites) write();
      return result;
    },
    _getCol: (colName: string): Map<string, Record<string, any>> => ensureCollection(colName),
    _failNextCommit: () => {
      failNextCommit = true;
    },
    _failNextWriteOnCollection: (colName: string) => {
      failNextDocWriteCollection = colName;
    },
  };

  return firestore;
}

function seedCustomer(
  fs: ReturnType<typeof createInMemoryFirestore>,
  uid: string,
  fullName: string,
  accountNumber: string,
  checkingBalance = 1000
) {
  fs._getCol('users').set(uid, {
    uid,
    email: `${uid}@example.test`,
    fullName,
    kycFullName: fullName,
    role: 'customer',
    permanentAccountNumber: accountNumber,
    accountNumber,
  });
  fs._getCol('accounts').set(uid, {
    userId: uid,
    permanentAccountNumber: accountNumber,
    checkingBalance,
    savingsBalance: 0,
    investedBalance: 0,
    accruedEarnings: 0,
    totalBalance: checkingBalance,
    availableBalance: checkingBalance,
    pendingBalance: 0,
    loanBalance: 0,
    accounts: [
      { id: `acc_chk_${uid}`, type: 'CHECKING', accountNumber, balance: checkingBalance, status: 'ACTIVE' },
    ],
    creditedGrants: {},
  });
}

function seedReserve(
  fs: ReturnType<typeof createInMemoryFirestore>,
  availableBalance: number,
  active = true
) {
  fs._getCol(GRANT_RESERVES_COLLECTION).set(DEFAULT_GRANT_RESERVE_ID, {
    id: DEFAULT_GRANT_RESERVE_ID,
    name: 'Monvera Verified Grant Reserve',
    currency: 'USD',
    availableBalance,
    totalDeposited: availableBalance,
    totalDisbursed: 0,
    fundingSource: 'Verified Programme Endowment',
    verifiedFundingSource: active ? 'Monvera Authorized Grant Reserve' : null,
    fundingAuthorized: active,
    active,
    updatedAt: new Date().toISOString(),
  });
}

function buildPayload(overrides: Partial<CreateGrantApplicationPayload> = {}): CreateGrantApplicationPayload {
  return {
    fullLegalName: 'Adaeze Okafor',
    country: 'United States',
    email: 'adaeze@example.test',
    phone: '+1 555 210 9900',
    residentialAddress: '450 Market Street, Suite 12, San Francisco, CA 94105',
    requestedAmount: 15000,
    purpose: 'Small Business Support',
    explanation:
      'Funding will expand inventory, purchase reliable packaging equipment, and cover seasonal fulfillment costs.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA' as GrantDebitCardNetwork,
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

function createDeps(
  fs: ReturnType<typeof createInMemoryFirestore>,
  options?: { failPersist?: boolean }
) {
  const capturedNotifications: PersistNotificationInput[] = [];
  const capturedOutboxEvents: CreateOutboxRecordInput[] = [];

  const deps: GrantServiceDeps = {
    firestore: fs,
    isAdminConfigured: () => true,
    persistNotificationDetailed: async (input) => {
      if (options?.failPersist) {
        return { notification: null, persistedToFirestore: false, error: 'SIMULATED_NOTIFY_FAILURE' };
      }
      capturedNotifications.push(clone(input));
      return {
        notification: {
          ...input,
          read: false,
          createdAt: input.createdAt || new Date().toISOString(),
        } as any,
        persistedToFirestore: true,
      };
    },
    prepareOutboxBatch: async (tx, firestore, inputs) => {
      for (const item of inputs) {
        capturedOutboxEvents.push(clone(item as CreateOutboxRecordInput));
      }
      return await prepareNotificationOutboxBatch(tx, firestore, inputs);
    },
    writeOutboxBatch: writePreparedNotificationOutboxBatchInTransaction,
  };

  return { deps, capturedNotifications, capturedOutboxEvents };
}

async function runTests() {
  console.log('Running Monvera Batch 5 Grant Lifecycle Notification Tests (Mocked In-Memory)...');

  // 1. Formatting, personalization & blank/missing-name safety
  {
    assert.equal(formatGrantNotificationAmount(15000, 'USD'), '$15,000.00 USD');
    assert.equal(formatGrantNotificationAmount(15000, 'NGN'), '₦15,000.00 NGN');
    assert.equal(resolveGrantNotificationRecipientName('  Adaeze\n  Okafor  '), 'Adaeze Okafor');
    assert.equal(resolveGrantNotificationRecipientName('   ', 'Fallback User'), 'Fallback User');
    assert.equal(resolveGrantNotificationRecipientName('', ''), '');

    const blankReceived = buildGrantReceivedMessage({
      recipientName: '',
      referenceNumber: 'MGP-2026-0001',
      requestedAmount: 5000,
    });
    assert.ok(blankReceived.startsWith('Hello, your MONVERA grant application'));
    assert.ok(!blankReceived.includes('Hello ,'));
    assert.ok(!blankReceived.includes('approval'));
    assert.ok(blankReceived.endsWith('Thank you for choosing MONVERA.'));

    const blankApproved = buildGrantApprovedMessage({
      recipientName: '',
      referenceNumber: 'MGP-2026-0001',
      approvedAmount: 5000,
    });
    assert.ok(blankApproved.startsWith('Congratulations! Your MONVERA grant application'));
    assert.ok(!blankApproved.includes('has been credited'));
    assert.ok(!blankApproved.includes('already paid'));

    const blankDisbursed = buildGrantDisbursedMessage({
      recipientName: '',
      referenceNumber: 'MGP-2026-0001',
      amount: 5000,
      paymentReference: 'PAY-1',
    });
    assert.ok(blankDisbursed.startsWith('Hello, your MONVERA grant disbursement'));
    assert.ok(blankDisbursed.includes('successfully completed and credited'));

    console.log('✓ 1. Pure formatting, currency accuracy (USD/NGN), personalization & blank-name safety');
  }

  // 2. Grant application received notification (success, failure, duplicate, cross-customer isolation)
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_b5_a', 'Adaeze Okafor', '1000001111');
    seedCustomer(fs, 'cust_b5_b', 'Daniel Brooks', '1000002222');
    const { deps, capturedNotifications, capturedOutboxEvents } = createDeps(fs);

    // Failed submission (validation error) produces zero notifications and zero outbox records
    await assert.rejects(
      () =>
        createGrantApplication(
          {
            authenticatedUid: 'cust_b5_a',
            payload: buildPayload({ requestedAmount: -50 }),
          },
          deps
        ),
      /amount/i
    );
    assert.equal(capturedNotifications.length, 0);
    assert.equal(capturedOutboxEvents.length, 0);

    // Failed transaction commit produces zero notifications and zero persisted outbox records
    fs._failNextCommit();
    await assert.rejects(
      () =>
        createGrantApplication(
          {
            authenticatedUid: 'cust_b5_a',
            payload: buildPayload({ fullLegalName: 'Adaeze Okafor', requestedAmount: 12000 }),
          },
          deps
        ),
      /SIMULATED_TRANSACTION_COMMIT_FAILURE/
    );
    assert.equal(capturedNotifications.length, 0);
    assert.equal(fs._getCol(NOTIFICATION_OUTBOX_COLLECTION).size, 0);

    // Successful submission produces exactly 1 personalized notification & 1 PENDING outbox item
    const appA = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_a',
        payload: buildPayload({ fullLegalName: 'Adaeze Okafor', requestedAmount: 12000 }),
      },
      deps
    );
    assert.ok(appA.id && appA.referenceNumber);
    assert.equal(capturedNotifications.length, 1);
    const recNotif = capturedNotifications[0];
    assert.equal(recNotif.userId, 'cust_b5_a');
    assert.equal(recNotif.id, `notif_grant_submitted_${appA.id}`);
    assert.equal(recNotif.referenceId, appA.referenceNumber);
    assert.equal(recNotif.actionView, 'grants');
    assert.ok(recNotif.message.includes('Hello Adaeze Okafor,'));
    assert.ok(recNotif.message.includes(appA.referenceNumber));
    assert.ok(recNotif.message.includes('$12,000.00 USD'));
    assert.ok(recNotif.message.toLowerCase().includes('pending review'));
    assert.ok(!recNotif.message.toLowerCase().includes('approved'));
    assert.ok(!recNotif.message.toLowerCase().includes('credited'));
    assert.ok(recNotif.message.endsWith('Thank you for choosing MONVERA.'));

    const recOutboxDocs = Array.from(
      fs._getCol(NOTIFICATION_OUTBOX_COLLECTION).values()
    ) as Record<string, any>[];
    assert.equal(recOutboxDocs.length, 1);
    assert.equal(recOutboxDocs[0].userId, 'cust_b5_a');
    assert.equal(recOutboxDocs[0].status, 'PENDING');
    assert.equal(recOutboxDocs[0].eventKey, `${appA.id}:SUBMITTED`);
    assert.equal(recOutboxDocs[0].payload.body, recNotif.message);

    // Duplicate active submission fails and creates zero extra notifications
    await assert.rejects(
      () =>
        createGrantApplication(
          {
            authenticatedUid: 'cust_b5_a',
            payload: buildPayload({ fullLegalName: 'Adaeze Okafor', requestedAmount: 5000 }),
          },
          deps
        ),
      /already have an active grant application/i
    );
    assert.equal(capturedNotifications.length, 1);

    // Customer B cannot see Customer A's notification (strict UID isolation)
    const appB = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_b',
        payload: buildPayload({
          fullLegalName: 'Daniel Brooks',
          email: 'daniel@example.test',
          requestedAmount: 8000,
        }),
      },
      deps
    );
    assert.equal(capturedNotifications.filter((n) => n.userId === 'cust_b5_b').length, 1);
    assert.ok(capturedNotifications.find((n) => n.id === `notif_grant_submitted_${appB.id}`)!.message.includes('Hello Daniel Brooks,'));
    assert.ok(!capturedNotifications.find((n) => n.id === `notif_grant_submitted_${appB.id}`)!.message.includes('Adaeze'));

    console.log('✓ 2. Grant application received notification: personalized, non-approval wording, failure/duplicate/isolation guards');
  }

  // 3. Grant approved notification (genuine approval, reduced amount, non-paid wording, rejected/pending/duplicate)
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_b5_appr', 'Chidi Eze', '1000003333', 500);
    seedCustomer(fs, 'cust_b5_rej', 'Grace Lin', '1000004444', 500);
    seedReserve(fs, 0, false); // Unfunded reserve => approval persists APPROVED without crediting
    const { deps, capturedNotifications } = createDeps(fs);

    const app = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_appr',
        payload: buildPayload({ fullLegalName: 'Chidi Eze', requestedAmount: 25000 }),
      },
      deps
    );
    const rejApp = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_rej',
        payload: buildPayload({ fullLegalName: 'Grace Lin', email: 'grace@example.test', requestedAmount: 10000 }),
      },
      deps
    );

    // Moving to UNDER_REVIEW does NOT send approval notification
    await reviewGrantApplication(
      { grantId: app.id, adminUid: 'admin_1', payload: { decision: 'UNDER_REVIEW' } },
      deps
    );
    assert.ok(!capturedNotifications.some((n) => n.metadata?.eventType === 'GRANT_APPROVED'));

    // Rejecting application does NOT send approval notification
    await reviewGrantApplication(
      {
        grantId: rejApp.id,
        adminUid: 'admin_1',
        payload: { decision: 'REJECT', rejectionReason: 'Incomplete verification documents.' },
      },
      deps
    );
    assert.ok(
      !capturedNotifications.some(
        (n) => n.userId === 'cust_b5_rej' && n.metadata?.eventType === 'GRANT_APPROVED'
      )
    );

    // Genuine reduced approval (no funded reserve) => 1 personalized APPROVED notification, NOT marked paid
    const approvedRes = await reviewGrantApplication(
      {
        grantId: app.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 18000 },
      },
      deps
    );
    assert.equal(approvedRes.creditedNow, false);
    assert.equal(approvedRes.application.status, 'APPROVED');

    const apprNotifs = capturedNotifications.filter(
      (n) => n.userId === 'cust_b5_appr' && n.metadata?.eventType === 'GRANT_APPROVED'
    );
    assert.equal(apprNotifs.length, 1);
    const apprNotif = apprNotifs[0];
    assert.equal(apprNotif.id, `notif_grant_approved_${app.id}`);
    assert.ok(apprNotif.message.includes('Congratulations, Chidi Eze!'));
    assert.ok(apprNotif.message.includes('$18,000.00 USD'));
    assert.ok(apprNotif.message.includes('$25,000.00 USD'));
    assert.ok(apprNotif.message.includes('another notification once disbursement is completed'));
    assert.ok(!apprNotif.message.toLowerCase().includes('has been credited'));
    assert.ok(apprNotif.message.endsWith('Thank you for choosing MONVERA.'));

    // Repeated approval attempt is rejected with zero duplicate approval notifications
    await assert.rejects(
      () =>
        reviewGrantApplication(
          { grantId: app.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 18000 } },
          deps
        ),
      /cannot be approved|status|invalid/i
    );
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_APPROVED').length,
      1
    );

    // Verify customer balance unchanged and no disbursement notification fired
    assert.equal(fs._getCol('accounts').get('cust_b5_appr')!.checkingBalance, 500);
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_DISBURSEMENT').length,
      0
    );

    // Outbox event exists and remains PENDING (not prematurely marked DELIVERED)
    const approvedOutbox = (
      Array.from(fs._getCol(NOTIFICATION_OUTBOX_COLLECTION).values()) as Record<string, any>[]
    ).find((d) => d.eventKey === `${app.id}:APPROVED`);
    assert.ok(approvedOutbox);
    assert.equal(approvedOutbox!.status, 'PENDING');
    assert.equal(approvedOutbox!.payload.body, apprNotif.message);

    console.log('✓ 3. Grant approved notification: personalized, reduced-amount accurate, non-paid wording, no false/duplicate alerts');
  }

  // 4. Grant disbursed notification: both paths, processing/failed/tx-fail/duplicate guards
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_b5_d1', 'Amara Mensah', '1000005555', 1000);
    seedCustomer(fs, 'cust_b5_d2', 'Noah Patel', '1000006666', 250);
    seedReserve(fs, 50000, true);
    const { deps, capturedNotifications } = createDeps(fs);

    // Path A: Two-step APPROVE (held) -> PAYMENT_PROCESSING -> PAID
    seedReserve(fs, 0, false);
    const app1 = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_d1',
        payload: buildPayload({ fullLegalName: 'Amara Mensah', requestedAmount: 20000 }),
      },
      deps
    );
    await reviewGrantApplication(
      { grantId: app1.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 14000 } },
      deps
    );

    // Fund reserve before entering PAYMENT_PROCESSING (which enforces funding authorization)
    seedReserve(fs, 50000, true);
    // PAYMENT_PROCESSING must NOT emit GRANT_DISBURSEMENT
    await updateGrantPaymentStatus(
      { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAYMENT_PROCESSING' } },
      deps
    );
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_DISBURSEMENT').length,
      0
    );

    // Unauthorized reserve failure must NOT emit GRANT_DISBURSEMENT
    seedReserve(fs, 0, false);
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          deps
        ),
      /not yet formally authorized|reserve|fund/i
    );
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_DISBURSEMENT').length,
      0
    );

    // Insufficient reserve balance failure must NOT emit GRANT_DISBURSEMENT
    seedReserve(fs, 100, true);
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          deps
        ),
      /insufficient|reserve|fund/i
    );
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_DISBURSEMENT').length,
      0
    );

    // Fund reserve, then simulate transaction commit failure => must NOT emit GRANT_DISBURSEMENT
    seedReserve(fs, 50000, true);
    fs._failNextCommit();
    await assert.rejects(
      () =>
        updateGrantPaymentStatus(
          { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
          deps
        ),
      /SIMULATED_TRANSACTION_COMMIT_FAILURE/
    );
    assert.equal(
      capturedNotifications.filter((n) => n.metadata?.eventType === 'GRANT_DISBURSEMENT').length,
      0
    );
    assert.equal(fs._getCol('accounts').get('cust_b5_d1')!.checkingBalance, 1000);

    // Real committed disbursement via updateGrantPaymentStatus
    const paid1 = await updateGrantPaymentStatus(
      { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(paid1.creditedNow, true);
    assert.equal(fs._getCol('accounts').get('cust_b5_d1')!.checkingBalance, 15000);
    const disb1List = capturedNotifications.filter(
      (n) => n.userId === 'cust_b5_d1' && n.metadata?.eventType === 'GRANT_DISBURSEMENT'
    );
    assert.equal(disb1List.length, 1);
    const disb1 = disb1List[0];
    assert.ok(disb1.message.includes('Hello Amara Mensah,'));
    assert.ok(disb1.message.includes('$14,000.00 USD'));
    assert.ok(disb1.message.includes('$20,000.00 USD')); // reduced-amount note carried through!
    assert.ok(disb1.message.includes('successfully completed and credited'));
    assert.ok(disb1.message.includes(paid1.application.paymentReference!));
    assert.ok(disb1.message.endsWith('Thank you for choosing MONVERA.'));

    // Duplicate PAID retry produces zero duplicate credit and zero duplicate notification
    const replay1 = await updateGrantPaymentStatus(
      { grantId: app1.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(replay1.creditedNow, false);
    assert.equal(replay1.isDuplicateCredit, true);
    assert.equal(fs._getCol('accounts').get('cust_b5_d1')!.checkingBalance, 15000);
    assert.equal(
      capturedNotifications.filter(
        (n) => n.userId === 'cust_b5_d1' && n.metadata?.eventType === 'GRANT_DISBURSEMENT'
      ).length,
      1
    );

    // Path B: Funded reserve — Stage 1 APPROVE records APPROVED without auto-crediting; Stage 2 PAID credits atomically
    const app2 = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_d2',
        payload: buildPayload({
          fullLegalName: 'Noah Patel',
          email: 'noah@example.test',
          requestedAmount: 9000,
        }),
      },
      deps
    );
    const stage1Approved = await reviewGrantApplication(
      {
        grantId: app2.id,
        adminUid: 'admin_1',
        payload: { decision: 'APPROVE', approvedAmount: 9000 },
      },
      deps
    );
    assert.equal(stage1Approved.creditedNow, false);
    assert.equal(stage1Approved.application.status, 'APPROVED');
    assert.equal(fs._getCol('accounts').get('cust_b5_d2')!.checkingBalance, 250);

    const immediatePaid = await updateGrantPaymentStatus(
      {
        grantId: app2.id,
        adminUid: 'admin_1',
        payload: { paymentStatus: 'PAID' },
      },
      deps
    );
    assert.equal(immediatePaid.creditedNow, true);
    assert.equal(immediatePaid.application.status, 'PAID');
    assert.equal(fs._getCol('accounts').get('cust_b5_d2')!.checkingBalance, 9250);
    const disb2List = capturedNotifications.filter(
      (n) => n.userId === 'cust_b5_d2' && n.metadata?.eventType === 'GRANT_DISBURSEMENT'
    );
    assert.equal(disb2List.length, 1);
    assert.ok(disb2List[0].message.includes('Hello Noah Patel,'));
    assert.ok(disb2List[0].message.includes('$9,000.00 USD'));
    assert.ok(disb2List[0].message.includes('successfully completed and credited'));
    // Stage 1 emitted GRANT_APPROVED before disbursement (no credit claimed); Stage 2 emitted GRANT_DISBURSEMENT
    assert.equal(
      capturedNotifications.filter(
        (n) => n.userId === 'cust_b5_d2' && n.metadata?.eventType === 'GRANT_APPROVED'
      ).length,
      1
    );

    const outbox2 = (
      Array.from(fs._getCol(NOTIFICATION_OUTBOX_COLLECTION).values()) as Record<string, any>[]
    ).find((d) => d.userId === 'cust_b5_d2' && d.dispatchType === 'MONEY_RECEIVED');
    assert.ok(outbox2);
    assert.equal(outbox2!.status, 'PENDING');
    assert.ok(outbox2!.payload.body.includes('Hello Noah Patel,'));
    assert.ok(outbox2!.payload.body.includes('$9,000.00 USD'));
    assert.ok(outbox2!.payload.body.includes('Checking (MVB •••• 6666)'));
    assert.ok(outbox2!.payload.body.includes(immediatePaid.application.paymentReference!));
    assert.ok(outbox2!.payload.body.endsWith('Thank you for choosing MONVERA.'));

    console.log('✓ 4. Grant disbursed notification: two-stage APPROVE -> PAID separation, processing/reserve/commit-fail/duplicate guards verified');
  }

  // 5. Notification failure resilience: does NOT roll back committed grant approval or disbursement
  {
    const fs = createInMemoryFirestore();
    seedCustomer(fs, 'cust_b5_res', 'Sofia Mendes', '1000007777', 300);
    seedReserve(fs, 20000, true);
    const { deps } = createDeps(fs, { failPersist: true });

    const app = await createGrantApplication(
      {
        authenticatedUid: 'cust_b5_res',
        payload: buildPayload({
          fullLegalName: 'Sofia Mendes',
          email: 'sofia@example.test',
          requestedAmount: 5000,
        }),
      },
      deps
    );
    const storedApp = fs._getCol(GRANT_COLLECTION).get(app.id);
    assert.equal(storedApp?.status, 'PENDING_REVIEW');

    const approveRes = await reviewGrantApplication(
      { grantId: app.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 5000 } },
      deps
    );
    assert.equal(approveRes.creditedNow, false);
    assert.equal(approveRes.application.status, 'APPROVED');
    assert.equal(fs._getCol('accounts').get('cust_b5_res')!.checkingBalance, 300);

    const res = await updateGrantPaymentStatus(
      { grantId: app.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(res.creditedNow, true);
    assert.equal(fs._getCol('accounts').get('cust_b5_res')!.checkingBalance, 5300);

    // Durable outbox events are STILL persisted as PENDING for later delivery/retry
    const outboxDocs = (
      Array.from(fs._getCol(NOTIFICATION_OUTBOX_COLLECTION).values()) as Record<string, any>[]
    ).filter((d) => d.userId === 'cust_b5_res');
    assert.equal(outboxDocs.length, 3); // SUBMITTED + APPROVED + MONEY_RECEIVED
    assert.ok(outboxDocs.every((d) => d.status === 'PENDING'));

    console.log('✓ 5. Notification dispatch failure never rolls back grant commit; outbox stays durable PENDING');
  }

  // 6. Store idempotency, read-state & createdAt preservation, restart recovery, and outbox dedup
  {
    const fs = createInMemoryFirestore();
    const origTime = '2026-12-20T10:00:00.000Z';
    const retryTime = '2026-12-20T10:05:00.000Z';
    const notifId = 'notif_grant_b5_idem_1';

    const first = await persistCustomerNotificationDetailed(
      {
        id: notifId,
        userId: 'cust_b5_store',
        title: 'Grant Application Received',
        message: buildGrantReceivedMessage({
          recipientName: 'Leo Vance',
          referenceNumber: 'MGP-2026-9999',
          requestedAmount: 7500,
        }),
        type: 'SYSTEM',
        severity: 'info',
        createdAt: origTime,
        referenceId: 'MGP-2026-9999',
        actionView: 'grants',
      },
      { firestore: fs, isAdminConfigured: () => true }
    );
    assert.equal(first.persistedToFirestore, true);

    // Customer marks notification as read in Firestore
    await fs.collection('notifications').doc(notifId).update({ read: true });
    // Simulate process restart by clearing in-memory cache entry
    db.notifications = db.notifications.filter((n) => n.id !== notifId);

    // Retry write after restart must preserve read: true and original createdAt
    const retried = await persistCustomerNotificationDetailed(
      {
        id: notifId,
        userId: 'cust_b5_store',
        title: 'Grant Application Received',
        message: buildGrantReceivedMessage({
          recipientName: 'Leo Vance',
          referenceNumber: 'MGP-2026-9999',
          requestedAmount: 7500,
        }),
        type: 'SYSTEM',
        severity: 'info',
        createdAt: retryTime,
        referenceId: 'MGP-2026-9999',
        actionView: 'grants',
      },
      { firestore: fs, isAdminConfigured: () => true }
    );
    assert.equal(retried.persistedToFirestore, true);
    const persistedDoc = fs._getCol('notifications').get(notifId)!;
    assert.equal(persistedDoc.read, true);
    assert.equal(persistedDoc.createdAt, origTime);
    assert.equal(fs._getCol('notifications').size, 1);

    // Outbox batch duplicate eventKey deduplication
    const eventInput: CreateOutboxRecordInput = {
      userId: 'cust_b5_store',
      transactionId: 'tx_idem_1',
      referenceNumber: 'MGP-2026-9999',
      eventKey: 'tx_idem_1:COMPLETED',
      lifecycleStage: 'COMPLETED',
      dispatchType: 'MONEY_RECEIVED',
      category: 'TRANSACTION',
      nowIso: origTime,
      payload: {
        title: 'Grant Disbursed — Monvera',
        body: buildGrantDisbursedMessage({
          recipientName: 'Leo Vance',
          referenceNumber: 'MGP-2026-9999',
          amount: 7500,
          paymentReference: 'PAY-IDEM-1',
        }),
        description: 'Monvera Grant Disbursement',
        direction: 'CREDIT',
        actionUrl: '/dashboard?view=transactions',
        amount: 7500,
        currency: 'USD',
      },
    };
    const res1 = await fs.runTransaction(async (tx: any) => {
      const batch = await prepareNotificationOutboxBatch(tx, fs, [eventInput, eventInput]);
      return writePreparedNotificationOutboxBatchInTransaction(tx, batch);
    });
    assert.equal(res1.writtenIds.length, 1);
    assert.equal(res1.skippedExistingIds.length, 0);

    const res2 = await fs.runTransaction(async (tx: any) => {
      const batch = await prepareNotificationOutboxBatch(tx, fs, [eventInput]);
      return writePreparedNotificationOutboxBatchInTransaction(tx, batch);
    });
    assert.equal(res2.writtenIds.length, 0);
    assert.equal(res2.skippedExistingIds.length, 1);

    // Clean up memory cache entry introduced by this isolated test
    db.notifications = db.notifications.filter((n) => n.id !== notifId);

    console.log('✓ 6. Idempotent notification retry, read/createdAt preservation, restart recovery & outbox eventKey dedup');
  }

  console.log('ALL 6 BATCH 5 GRANT NOTIFICATION TESTS PASSED (MOCKED IN-MEMORY).');
}

runTests().catch((err) => {
  console.error('Batch 5 notification test failed:', err);
  process.exit(1);
});
