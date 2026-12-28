import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createGrantApplication,
  reviewGrantApplication,
  updateGrantPaymentStatus,
  buildGrantSubmittedSupportMessage,
  buildGrantApprovedSupportMessage,
  buildGrantDisbursedSupportMessage,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_RESERVES_COLLECTION,
  SUPPORT_MESSAGES_COLLECTION,
  type GrantServiceDeps,
} from './server/grantService';
import { emailService, escapeHtml } from './server/services/emailService';
import { smsService } from './server/services/smsService';
import {
  supportsMessageTemplateForDispatchType,
  getUnfinishedOutboxChannels,
  evaluateOutboxAttemptOutcome,
  type NotificationOutboxRecord,
} from './server/services/notificationOutbox';
import { persistCustomerNotificationDetailed } from './server/services/notificationStore';
import { isSafeClientAttachmentUrl } from './src/services/firestoreSync';
import { db } from './server/db';
import type { CreateGrantApplicationPayload, GrantDebitCardNetwork } from './src/types/grant';

function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function createInMemoryFirestore() {
  const collections = new Map<string, Map<string, Record<string, any>>>();
  let failNextCommit = false;
  let failNextWriteCol: string | null = null;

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
      return { id: docId, exists: data !== undefined, data: () => clone(data), ref: makeRef(colName, docId) };
    },
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      if (failNextWriteCol === colName) {
        failNextWriteCol = null;
        throw new Error(`SIMULATED_WRITE_ERROR:${colName}`);
      }
      const prev = opts?.merge ? ensureCol(colName).get(docId) || {} : {};
      ensureCol(colName).set(docId, { ...clone(prev), ...clone(data) });
    },
    update: async (data: Record<string, any>) => {
      const prev = ensureCol(colName).get(docId);
      if (!prev) throw new Error(`NOT_FOUND:${colName}/${docId}`);
      ensureCol(colName).set(docId, { ...clone(prev), ...clone(data) });
    },
    delete: async () => {
      ensureCol(colName).delete(docId);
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
        if (matched) docs.push({ id: docId, exists: true, data: () => clone(data), ref: makeRef(colName, docId) });
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  return {
    collection: (colName: string) => ({
      doc: (docId?: string) => makeRef(colName, docId || `auto_${Math.random().toString(36).slice(2, 10)}`),
      where: (field: string, op: string, val: any) => makeQuery(colName, [[field, op, val]]),
      orderBy: () => makeQuery(colName),
      get: async () => makeQuery(colName).get(),
    }),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      let wrote = false;
      const ops: Array<() => void> = [];
      const tx = {
        get: async (r: any) => {
          assert.equal(wrote, false, 'Firestore read-after-write violation');
          return r.get();
        },
        set: (r: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
          wrote = true;
          ops.push(() => {
            if (failNextWriteCol === r.__col) {
              failNextWriteCol = null;
              throw new Error(`SIMULATED_TX_WRITE_ERROR:${r.__col}`);
            }
            const prev = opts?.merge ? ensureCol(r.__col).get(r.id) || {} : {};
            ensureCol(r.__col).set(r.id, { ...clone(prev), ...clone(data) });
          });
        },
        update: (r: any, data: Record<string, any>) => {
          wrote = true;
          ops.push(() => {
            const prev = ensureCol(r.__col).get(r.id);
            if (!prev) throw new Error(`NOT_FOUND:${r.path}`);
            ensureCol(r.__col).set(r.id, { ...clone(prev), ...clone(data) });
          });
        },
        delete: (r: any) => {
          wrote = true;
          ops.push(() => ensureCol(r.__col).delete(r.id));
        },
      };
      const result = await fn(tx);
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error('SIMULATED_COMMIT_FAILURE');
      }
      for (const op of ops) op();
      return result;
    },
    _col: (name: string) => ensureCol(name),
    _failNextCommit: () => { failNextCommit = true; },
    _failNextWriteOnCollection: (col: string) => { failNextWriteCol = col; },
  };
}

function seedCustomer(fsMem: ReturnType<typeof createInMemoryFirestore>, uid: string, fullName: string, acct: string, bal = 1000) {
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
    accounts: [{ id: `chk_${uid}`, type: 'CHECKING', accountNumber: acct, balance: bal, status: 'ACTIVE' }],
    creditedGrants: {},
  });
}

function seedReserve(fsMem: ReturnType<typeof createInMemoryFirestore>, available: number, active = true) {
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
  });
}

function makePayload(overrides: Partial<CreateGrantApplicationPayload> = {}): CreateGrantApplicationPayload {
  return {
    fullLegalName: 'Kemi Adeyemi',
    country: 'United States',
    email: 'kemi@monvera.test',
    phone: '+1 555 010 2020',
    residentialAddress: '100 Pine St, San Francisco, CA 94111',
    requestedAmount: 25000,
    purpose: 'Business Expansion',
    explanation: 'Working capital to expand retail distribution and hire two full-time team members safely.',
    hasSupportedDebitCard: true,
    debitCardNetwork: 'VISA' as GrantDebitCardNetwork,
    declarationsAccepted: true,
    consentAccepted: true,
    internationalComplianceAcknowledged: true,
    ...overrides,
  };
}

function makeBaseOutbox(overrides: Partial<NotificationOutboxRecord> = {}): NotificationOutboxRecord {
  return {
    id: 'outbox_test_1',
    userId: 'cust_outbox_1',
    transactionId: 'grant_1',
    referenceNumber: 'MGP-2026-1001',
    eventKey: 'grant_1:SUBMITTED',
    lifecycleStage: 'SUBMITTED',
    dispatchType: 'SYSTEM',
    category: 'SYSTEM',
    status: 'PROCESSING',
    pushStatus: 'PENDING',
    smsStatus: 'PENDING',
    emailStatus: 'PENDING',
    attemptCount: 1,
    maxAttempts: 5,
    failureClassification: 'NONE',
    nextAttemptAt: '2026-12-27T00:00:00.000Z',
    leaseOwner: 'worker_1',
    leaseExpiresAt: '2026-12-27T00:05:00.000Z',
    lastError: null,
    dispatchedAt: null,
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    payload: {
      title: 'Grant Application Received — Monvera',
      body: 'Hello Kemi, your grant application has been received.',
      actionUrl: '/dashboard?view=grants',
      amount: 25000,
      currency: 'USD',
    },
    ...overrides,
  } as NotificationOutboxRecord;
}

async function runTests() {
  console.log('Running MONVERA Batch 8 Grant Lifecycle Notifications & Support Delivery Tests (19 Cases)...\n');
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`✓ ${passed}. ${name}`);
  };

  // Clear any prior test support messages from in-memory db
  const createdMsgIds: string[] = [];
  const trackMsgs = (fsMem: ReturnType<typeof createInMemoryFirestore>) => {
    for (const id of fsMem._col(SUPPORT_MESSAGES_COLLECTION).keys()) {
      if (!createdMsgIds.includes(id)) createdMsgIds.push(id);
    }
  };

  const fsMain = createInMemoryFirestore();
  seedCustomer(fsMain, 'b8_cust_a', 'Kemi Adeyemi', '2000001111', 1000);
  seedCustomer(fsMain, 'b8_cust_b', 'Omar Hassan', '2000002222', 2000);
  seedCustomer(fsMain, 'b8_cust_c', 'Elena Cruz', '2000003333', 500);
  seedCustomer(fsMain, 'b8_cust_d', 'David Kim', '2000004444', 300);
  seedReserve(fsMain, 0, false);

  // Pre-seed an existing normal support conversation to verify preservation
  fsMain._col(SUPPORT_MESSAGES_COLLECTION).set('msg_existing_chat_1', {
    id: 'msg_existing_chat_1',
    userId: 'b8_cust_a',
    sender: 'user',
    senderName: 'Kemi Adeyemi',
    senderRole: 'CUSTOMER',
    message: 'Hi support, quick question about my account.',
    timestamp: '2026-12-20T09:00:00.000Z',
    status: 'read',
  });

  const deps: GrantServiceDeps = { firestore: fsMain as any, isAdminConfigured: () => true };

  // 1. Grant submission creates system support message with actual name/amount/reference
  let appA!: Awaited<ReturnType<typeof createGrantApplication>>;
  await check('Submission creates professional system message in existing support_messages', async () => {
    appA = await createGrantApplication({ authenticatedUid: 'b8_cust_a', payload: makePayload() }, deps);
    const msgId = `msg_grant_submitted_${appA.id}`;
    const msg = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(msgId);
    assert.ok(msg, 'Submitted support message must exist');
    assert.equal(msg!.userId, 'b8_cust_a');
    assert.equal(msg!.sender, 'support');
    assert.equal(msg!.senderRole, 'SYSTEM');
    assert.equal(msg!.senderName, 'MONVERA Digital Banking');
    assert.equal(msg!.status, 'sent');
    assert.ok(msg!.message.includes('Hello Kemi Adeyemi,'));
    assert.ok(msg!.message.includes(`Application Reference: ${appA.referenceNumber}`));
    assert.ok(msg!.message.includes('$25,000.00 USD'));
    assert.ok(msg!.message.includes('pending review'));
    assert.ok(msg!.message.includes('Thank you for choosing MONVERA Digital Banking.'));
    assert.ok(!msg!.message.toLowerCase().includes('approved'));
    assert.ok(!msg!.message.toLowerCase().includes('credited'));
    assert.ok(db.supportMessages.has(msgId), 'In-memory support cache must also receive message');
    trackMsgs(fsMain);
  });

  // 2. Rejected application creates NO approval or disbursement support message
  await check('Rejection creates zero approval or disbursement support messages', async () => {
    const rejApp = await createGrantApplication(
      { authenticatedUid: 'b8_cust_b', payload: makePayload({ fullLegalName: 'Omar Hassan', email: 'omar@monvera.test', requestedAmount: 10000 }) },
      deps
    );
    await reviewGrantApplication(
      { grantId: rejApp.id, adminUid: 'admin_1', payload: { decision: 'REJECT', rejectionReason: 'Incomplete documentation.' } },
      deps
    );
    const bMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter((m) => m.userId === 'b8_cust_b');
    assert.equal(bMsgs.filter((m) => m.eventType === 'GRANT_APPROVED').length, 0);
    assert.equal(bMsgs.filter((m) => m.eventType === 'GRANT_DISBURSEMENT').length, 0);
    trackMsgs(fsMain);
  });

  // 3. Approval (held without disbursement) creates approval support message without claiming credit
  await check('Held approval creates approval support message without claiming funds are credited', async () => {
    const approved = await reviewGrantApplication(
      { grantId: appA.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 18500 } },
      deps
    );
    assert.equal(approved.creditedNow, false);
    assert.equal(approved.application.status, 'APPROVED');
    const msg = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_approved_${appA.id}`);
    assert.ok(msg, 'Approval support message must exist');
    assert.equal(msg!.sender, 'support');
    assert.equal(msg!.senderRole, 'SYSTEM');
    assert.ok(msg!.message.includes('Hello Kemi Adeyemi,'));
    assert.ok(msg!.message.includes('approved'));
    assert.ok(msg!.message.includes('not yet been credited'));
    assert.ok(msg!.message.includes(appA.referenceNumber));
    assert.ok(msg!.message.includes('Thank you for choosing MONVERA Digital Banking.'));
    trackMsgs(fsMain);
  });

  // 4. Reduced approved amount is accurately shown instead of requested amount
  await check('Reduced approved amount is accurately communicated in approval support message', () => {
    const msg = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get(`msg_grant_approved_${appA.id}`)!;
    assert.ok(msg.message.includes('Approved Amount: $18,500.00 USD'));
    assert.ok(msg.message.includes('adjusted from your requested $25,000.00 USD'));
  });

  // 5. Failed disbursement (unauthorized/insufficient reserve or tx commit error) sends NO disbursement message
  await check('Failed disbursement produces zero disbursement support messages', async () => {
    seedReserve(fsMain, 0, false);
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appA.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      /not yet formally authorized|reserve|fund/i
    );
    seedReserve(fsMain, 100, true);
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appA.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      /insufficient|reserve|fund/i
    );
    seedReserve(fsMain, 50000, true);
    fsMain._failNextCommit();
    await assert.rejects(
      () => updateGrantPaymentStatus({ grantId: appA.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } }, deps),
      /SIMULATED_COMMIT_FAILURE/
    );
    const disbMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter(
      (m) => m.userId === 'b8_cust_a' && m.eventType === 'GRANT_DISBURSEMENT'
    );
    assert.equal(disbMsgs.length, 0);
    assert.equal(fsMain._col('accounts').get('b8_cust_a')!.checkingBalance, 1000);
  });

  // 6. Successful disbursement (two-step PAID) creates message ONLY after balance credit & ledger write
  let paymentRefA = '';
  await check('Disbursement creates support message only after account credit and ledger persistence', async () => {
    const res = await updateGrantPaymentStatus(
      { grantId: appA.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(res.creditedNow, true);
    paymentRefA = res.application.paymentReference!;
    assert.equal(fsMain._col('accounts').get('b8_cust_a')!.checkingBalance, 19500);
    const disbMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter(
      (m) => m.userId === 'b8_cust_a' && m.eventType === 'GRANT_DISBURSEMENT'
    );
    assert.equal(disbMsgs.length, 1);
    assert.ok(disbMsgs[0].message.includes('Good news! Your MONVERA grant disbursement has been successfully completed and credited'));
    assert.ok(disbMsgs[0].message.includes('$18,500.00 USD'));
    assert.ok(disbMsgs[0].message.includes(paymentRefA));
    assert.ok(disbMsgs[0].message.includes(appA.referenceNumber));
    trackMsgs(fsMain);
  });

  // 7. Duplicate disbursement retry sends NO duplicate message or credit
  await check('Duplicate disbursement retry produces zero duplicate support messages or credits', async () => {
    const replay = await updateGrantPaymentStatus(
      { grantId: appA.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(replay.creditedNow, false);
    assert.equal(replay.isDuplicateCredit, true);
    const disbMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter(
      (m) => m.userId === 'b8_cust_a' && m.eventType === 'GRANT_DISBURSEMENT'
    );
    assert.equal(disbMsgs.length, 1);
    assert.equal(fsMain._col('accounts').get('b8_cust_a')!.checkingBalance, 19500);
  });

  // 8. Funded Stage 1 APPROVE stays APPROVED (no credit); Stage 2 PAID credits & sends disbursement message
  await check('Funded approve stays separate from disburse and sends accurate stage messages', async () => {
    const appC = await createGrantApplication(
      { authenticatedUid: 'b8_cust_c', payload: makePayload({ fullLegalName: 'Elena Cruz', email: 'elena@monvera.test', requestedAmount: 9000 }) },
      deps
    );
    const approvedC = await reviewGrantApplication(
      { grantId: appC.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 9000 } },
      deps
    );
    assert.equal(approvedC.creditedNow, false);
    assert.equal(approvedC.application.status, 'APPROVED');
    assert.equal(fsMain._col('accounts').get('b8_cust_c')!.checkingBalance, 500);

    const paidC = await updateGrantPaymentStatus(
      { grantId: appC.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(paidC.creditedNow, true);
    assert.equal(fsMain._col('accounts').get('b8_cust_c')!.checkingBalance, 9500);
    const cMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter((m) => m.userId === 'b8_cust_c');
    assert.equal(cMsgs.filter((m) => m.eventType === 'GRANT_APPROVED').length, 1);
    assert.equal(cMsgs.filter((m) => m.eventType === 'GRANT_DISBURSEMENT').length, 1);
    trackMsgs(fsMain);
  });

  // 9. Strict UID isolation & preservation of existing conversations
  await check('Customer messages remain strictly UID-isolated and preserve pre-existing conversations', () => {
    assert.ok(fsMain._col(SUPPORT_MESSAGES_COLLECTION).has('msg_existing_chat_1'));
    const existing = fsMain._col(SUPPORT_MESSAGES_COLLECTION).get('msg_existing_chat_1')!;
    assert.equal(existing.message, 'Hi support, quick question about my account.');
    const aMsgs = Array.from(fsMain._col(SUPPORT_MESSAGES_COLLECTION).values()).filter((m) => m.userId === 'b8_cust_a');
    assert.ok(aMsgs.every((m) => !m.message.includes('Omar') && !m.message.includes('Elena')));
  });

  // 10. Support message write failure does NOT roll back committed grant operations
  await check('Support message persistence failure never rolls back committed grant application or credit', async () => {
    fsMain._failNextWriteOnCollection(SUPPORT_MESSAGES_COLLECTION);
    const appD = await createGrantApplication(
      { authenticatedUid: 'b8_cust_d', payload: makePayload({ fullLegalName: 'David Kim', email: 'david@monvera.test', requestedAmount: 4000 }) },
      deps
    );
    assert.equal(fsMain._col('grant_applications').get(appD.id)?.status, 'PENDING_REVIEW');
    const approvedD = await reviewGrantApplication(
      { grantId: appD.id, adminUid: 'admin_1', payload: { decision: 'APPROVE', approvedAmount: 4000 } },
      deps
    );
    assert.equal(approvedD.creditedNow, false);
    assert.equal(fsMain._col('accounts').get('b8_cust_d')!.checkingBalance, 300);

    fsMain._failNextWriteOnCollection(SUPPORT_MESSAGES_COLLECTION);
    const paidD = await updateGrantPaymentStatus(
      { grantId: appD.id, adminUid: 'admin_1', payload: { paymentStatus: 'PAID' } },
      deps
    );
    assert.equal(paidD.creditedNow, true);
    assert.equal(fsMain._col('accounts').get('b8_cust_d')!.checkingBalance, 4300);
    trackMsgs(fsMain);
  });

  // 11. SYSTEM template support enabled for grant events (while admin_test_outbox stays push-only)
  await check('SYSTEM template support works for grant events while keeping admin_test_outbox push-only', () => {
    assert.equal(supportsMessageTemplateForDispatchType('SYSTEM', 'grant_1:SUBMITTED'), true);
    assert.equal(supportsMessageTemplateForDispatchType('SYSTEM', 'grant_1:APPROVED'), true);
    assert.equal(supportsMessageTemplateForDispatchType('SYSTEM', 'admin_test_outbox:smoke1'), false);
    const chGrant = getUnfinishedOutboxChannels({
      dispatchType: 'SYSTEM',
      eventKey: 'grant_1:SUBMITTED',
      pushStatus: 'SENT',
      smsStatus: 'UNCONFIGURED_PROVIDER',
      emailStatus: 'UNCONFIGURED_PROVIDER',
    });
    assert.equal(chGrant.sms, true);
    assert.equal(chGrant.email, true);
    const chSmoke = getUnfinishedOutboxChannels({
      dispatchType: 'SYSTEM',
      eventKey: 'admin_test_outbox:smoke1',
      pushStatus: 'SENT',
      smsStatus: 'UNCONFIGURED_PROVIDER',
      emailStatus: 'UNCONFIGURED_PROVIDER',
    });
    assert.equal(chSmoke.sms, false);
    assert.equal(chSmoke.email, false);
  });

  // 12. Grant-specific payloads & MONVERA Digital Banking fallback (no Bennett Johnson)
  await check('Email and SMS templates preserve grant payload details and remove Bennett Johnson fallback', () => {
    const emailGrant = emailService.buildEmailContent({
      to: 'kemi@monvera.test',
      recipientName: 'Kemi Adeyemi',
      type: 'SYSTEM',
      title: 'Grant Application Received — Monvera',
      body: buildGrantSubmittedSupportMessage({
        recipientName: 'Kemi Adeyemi',
        referenceNumber: 'MGP-2026-8800',
        requestedAmount: 12000,
        currency: 'USD',
      }),
      referenceNumber: 'MGP-2026-8800',
      amount: 12000,
      currency: 'USD',
    });
    assert.ok(emailGrant.html.includes('MGP-2026-8800'));
    assert.ok(emailGrant.html.includes('$12,000.00'));
    assert.ok(emailGrant.html.includes('pending review'));
    assert.ok(!emailGrant.html.includes('Bennett Johnson'));
    assert.ok(!emailGrant.text.includes('Bennett Johnson'));

    const emailCreditNoSender = emailService.buildEmailContent({
      to: 'kemi@monvera.test',
      recipientName: 'Kemi Adeyemi',
      type: 'MONEY_RECEIVED',
      referenceNumber: 'TX-8801',
      amount: 500,
      currency: 'NGN',
    });
    assert.ok(emailCreditNoSender.html.includes('MONVERA Digital Banking'));
    assert.ok(emailCreditNoSender.html.includes('₦500.00'));
    assert.ok(emailCreditNoSender.html.includes('NGN'));
    assert.ok(!emailCreditNoSender.html.includes('Bennett Johnson'));
    assert.ok(!emailCreditNoSender.text.includes('Bennett Johnson'));

    const smsCreditNoSender = smsService.buildSmsText({
      to: '+15550001111',
      type: 'MONEY_RECEIVED',
      amount: 500,
      currency: 'NGN',
      referenceNumber: 'TX-8801',
    });
    assert.ok(smsCreditNoSender.includes('MONVERA Digital Banking'));
    assert.ok(smsCreditNoSender.includes('₦500.00'));
    assert.ok(!smsCreditNoSender.includes('Bennett Johnson'));

    const smsSystem = smsService.buildSmsText({
      to: '+15550001111',
      type: 'SYSTEM',
      title: 'Grant Approved',
      body: 'Congratulations! Grant MGP-2026-8800 approved for $12,000.00 USD.',
      referenceNumber: 'MGP-2026-8800',
      amount: 12000,
      currency: 'USD',
    });
    assert.ok(smsSystem.includes('MGP-2026-8800'));
    assert.ok(smsSystem.includes('$12,000.00 USD'));
  });

  // 13. Email HTML escaping & XSS/injection resistance
  await check('Email HTML template escapes all dynamic fields against HTML/script injection', () => {
    assert.equal(escapeHtml(`<script>"&'</script>`), '&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;');
    const xssPayload = `<img src=x onerror="alert('xss')">&<b>bold</b>`;
    const rendered = emailService.buildEmailContent({
      to: 'xss@monvera.test',
      recipientName: xssPayload,
      senderName: `<script>alert(1)</script>`,
      title: `Notice <svg onload=alert(2)>`,
      body: `Hello ${xssPayload}\nLine 2`,
      description: `Desc <iframe src="evil"></iframe>`,
      referenceNumber: `REF<script>3</script>`,
      accountMasked: `MVB"><script>4</script>`,
      type: 'SYSTEM',
      amount: 100,
      currency: 'USD',
    });
    assert.ok(!rendered.html.includes('<script>'));
    assert.ok(!rendered.html.includes('<img src=x'));
    assert.ok(!rendered.html.includes('<svg onload='));
    assert.ok(!rendered.html.includes('<iframe'));
    assert.ok(rendered.html.includes('&lt;script&gt;'));
    assert.ok(rendered.html.includes('&lt;img src=x'));
    assert.ok(rendered.html.includes('&lt;svg onload='));
    assert.ok(rendered.html.includes('&lt;iframe'));
    assert.ok(rendered.html.includes('<br>Line 2'));
  });

  // 14. Unconfigured optional FCM does NOT poison successful Email/SMS into DEAD_LETTER
  await check('Unconfigured optional FCM does not force successful email or SMS delivery into DEAD_LETTER', () => {
    const emailOkOutcome = evaluateOutboxAttemptOutcome({
      outboxRecord: makeBaseOutbox({ attemptCount: 5, maxAttempts: 5 }),
      dispatchResult: {
        transactionId: 'grant_1',
        referenceNumber: 'MGP-2026-1001',
        push: { attempted: false, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        sms: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        email: { success: true, delivered: true, status: 'SENT' },
      },
      persistentLog: { emailStatus: 'SENT' },
    });
    assert.equal(emailOkOutcome.nextStatus, 'DISPATCHED');
    assert.equal(emailOkOutcome.failureClassification, 'MISSING_CONFIGURATION');
    assert.equal(emailOkOutcome.emailStatus, 'SENT');

    const smsOkOutcome = evaluateOutboxAttemptOutcome({
      outboxRecord: makeBaseOutbox({ attemptCount: 5, maxAttempts: 5 }),
      dispatchResult: {
        transactionId: 'grant_1',
        referenceNumber: 'MGP-2026-1001',
        push: { attempted: false, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        sms: { success: true, delivered: true, status: 'SENT' },
        email: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
      },
      persistentLog: { smsStatus: 'SENT' },
    });
    assert.equal(smsOkOutcome.nextStatus, 'DISPATCHED');
    assert.equal(smsOkOutcome.smsStatus, 'SENT');
  });

  // 15. When NO channel succeeds, outbox is NOT falsely marked DISPATCHED
  await check('Outbox is never marked DISPATCHED when zero channels succeed and providers are unconfigured', () => {
    const allUnconfRetry = evaluateOutboxAttemptOutcome({
      outboxRecord: makeBaseOutbox({ attemptCount: 1, maxAttempts: 5 }),
      dispatchResult: {
        transactionId: 'grant_1',
        referenceNumber: 'MGP-2026-1001',
        push: { attempted: false, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        sms: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        email: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
      },
    });
    assert.equal(allUnconfRetry.nextStatus, 'FAILED_RETRYABLE');
    assert.equal(allUnconfRetry.dispatchedAt, null);
    assert.equal(allUnconfRetry.failureClassification, 'MISSING_CONFIGURATION');

    const allUnconfMax = evaluateOutboxAttemptOutcome({
      outboxRecord: makeBaseOutbox({ attemptCount: 5, maxAttempts: 5 }),
      dispatchResult: {
        transactionId: 'grant_1',
        referenceNumber: 'MGP-2026-1001',
        push: { attempted: false, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        sms: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
        email: { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER' },
      },
    });
    assert.equal(allUnconfMax.nextStatus, 'DEAD_LETTER');
    assert.equal(allUnconfMax.dispatchedAt, null);
  });

  // 16. Explicit non-secret error reason when notificationStore returns persistedToFirestore: false
  await check('notificationStore returns explicit error code when persistedToFirestore is false', async () => {
    const unconf = await persistCustomerNotificationDetailed(
      {
        id: 'notif_b8_unconf_test',
        userId: 'b8_cust_a',
        title: 'Test Notice',
        message: 'Testing explicit error.',
        type: 'SYSTEM',
        severity: 'info',
      },
      { firestore: undefined, isAdminConfigured: () => false }
    );
    assert.equal(unconf.persistedToFirestore, false);
    assert.equal(unconf.error, 'FIREBASE_ADMIN_UNCONFIGURED');

    const noFs = await persistCustomerNotificationDetailed(
      {
        id: 'notif_b8_nofs_test',
        userId: 'b8_cust_a',
        title: 'Test Notice',
        message: 'Testing explicit error.',
        type: 'SYSTEM',
        severity: 'info',
      },
      { firestore: null as any, isAdminConfigured: () => true }
    );
    assert.equal(noFs.persistedToFirestore, false);
    assert.ok(
      typeof noFs.error === 'string' &&
        (noFs.error === 'FIRESTORE_INSTANCE_UNAVAILABLE' || noFs.error.includes('Firestore is unavailable')),
      `Expected explicit non-secret Firestore unavailable error, got: ${String(noFs.error)}`
    );

    db.notifications = db.notifications.filter(
      (n) => n.id !== 'notif_b8_unconf_test' && n.id !== 'notif_b8_nofs_test'
    );
  });

  // 17. Hardened notifications/{notificationId} rule blocks client create/delete and restricts update to read/readAt
  await check('firestore.rules hardens notifications collection against client forge, delete, and field tampering', () => {
    const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf-8');
    const match = rules.match(/match \/notifications\/\{notificationId\}\s*\{([\s\S]*?)\n    \}/);
    assert.ok(match, 'notifications rule block must exist');
    const block = match![1];
    assert.ok(/allow create:\s*if isAdmin\(\);/.test(block), 'create must be admin-only');
    assert.ok(/allow delete:\s*if isAdmin\(\);/.test(block), 'delete must be admin-only');
    assert.ok(
      block.includes("affectedKeys().hasOnly(['read', 'readAt'])"),
      'customer update must be limited strictly to read/readAt'
    );
  });

  // 18. Client fallback attachment URL validation rejects unsafe schemes matching server
  await check('Client fallback attachment URL validation rejects javascript:, data:image/svg, data:text/html, and http://', () => {
    assert.equal(isSafeClientAttachmentUrl('https://storage.example.com/receipt.png'), true);
    assert.equal(isSafeClientAttachmentUrl('data:image/png;base64,iVBORw0KGgo='), true);
    assert.equal(isSafeClientAttachmentUrl('data:application/pdf;base64,JVBERi0xLjQK'), true);
    assert.equal(isSafeClientAttachmentUrl('javascript:alert(1)'), false);
    assert.equal(isSafeClientAttachmentUrl('vbscript:msgbox(1)'), false);
    assert.equal(isSafeClientAttachmentUrl('data:image/svg+xml;base64,PHN2Zz4='), false);
    assert.equal(isSafeClientAttachmentUrl('data:text/html;base64,PHNjcmlwdD4='), false);
    assert.equal(isSafeClientAttachmentUrl('http://insecure.example.com/doc.pdf'), false);
    assert.equal(isSafeClientAttachmentUrl(''), false);
    assert.equal(isSafeClientAttachmentUrl(null), false);
  });

  // 19. Pure builders produce clean blank-name-safe messages matching exact tone
  await check('Support message builders handle missing names cleanly without awkward punctuation', () => {
    const s = buildGrantSubmittedSupportMessage({ recipientName: '', referenceNumber: 'MGP-1', requestedAmount: 500 });
    assert.ok(s.startsWith('Hello,\n'));
    assert.ok(!s.includes('Hello ,'));
    const a = buildGrantApprovedSupportMessage({ recipientName: '  ', referenceNumber: 'MGP-1', approvedAmount: 500 });
    assert.ok(a.startsWith('Hello,\n'));
    assert.ok(a.includes('not yet been credited'));
    const d = buildGrantDisbursedSupportMessage({ recipientName: '', referenceNumber: 'MGP-1', amount: 500, paymentReference: 'PAY-9' });
    assert.ok(d.startsWith('Hello,\n'));
    assert.ok(d.includes('Payment Reference: PAY-9'));
  });

  // Cleanup test support messages from shared in-memory db cache
  for (const id of createdMsgIds) db.supportMessages.delete(id);

  console.log(`\nALL ${passed}/19 BATCH 8 GRANT NOTIFICATION & SUPPORT DELIVERY TESTS PASSED (MOCKED IN-MEMORY).`);
}

runTests().catch((err) => {
  console.error('Batch 8 test failed:', err);
  process.exit(1);
});
