/**
 * MONVERA DIGITAL BANKING — STAGE 1 NOTIFICATION RELIABILITY VERIFICATION SUITE
 *
 * Strictly offline test harness using mocked Firestore (strict read-before-write enforcement),
 * mocked FCM Messaging, and mocked browser Service Worker / Storage / Event globals.
 * Zero live Firebase mutations, zero real financial transactions, zero deployed changes.
 */
import assert from 'assert';
import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { Messaging } from 'firebase-admin/messaging';

process.env.VERCEL = '1';

import {
  executeServerTransfer,
  submitCardActivationRequest,
  approveCardActivationRequest,
  rejectCardActivationRequest,
} from './server/firestoreTransactions';
import {
  ServerNotificationDispatcher,
  areTransferParticipantsAllowlisted,
  formatSafePushContent,
  registerCustomerPushToken,
} from './server/services/notificationDispatcher';
import {
  NOTIFICATION_OUTBOX_COLLECTION,
  buildNotificationOutboxRecord,
  computeNotificationOutboxId,
} from './server/services/notificationOutbox';
import { NotificationOutboxWorker } from './server/services/notificationOutboxWorker';
import { PushNotificationService } from './src/services/pushNotificationService';
import { resolveForegroundPushRefreshPlan } from './src/context/AuthContext';
import {
  normalizePushPayload,
  buildNotificationNavTargetFromNormalized,
  parseNotificationDeepLinkFromUrl,
} from './src/utils/pushNotificationPayload';

// ---------------------------------------------------------------------------
// Strict Firestore-Faithful In-Memory Mock
// ---------------------------------------------------------------------------
type DocStore = Map<string, Map<string, { version: number; data: Record<string, any> }>>;

function cloneVal<T>(v: T): T {
  return v === undefined ? v : structuredClone(v);
}

class InMemoryDocRef {
  constructor(private store: DocStore, public readonly path: string) {}

  get id(): string {
    const parts = this.path.split('/');
    return parts[parts.length - 1];
  }

  public splitParentAndId(): { colPath: string; docId: string } {
    const idx = this.path.lastIndexOf('/');
    return {
      colPath: this.path.slice(0, idx),
      docId: this.path.slice(idx + 1),
    };
  }

  collection(subCol: string): InMemoryCollectionRef {
    return new InMemoryCollectionRef(this.store, `${this.path}/${subCol}`);
  }

  public readRawEntry(): { version: number; data: Record<string, any> } | undefined {
    const { colPath, docId } = this.splitParentAndId();
    return this.store.get(colPath)?.get(docId);
  }

  async get() {
    const { docId } = this.splitParentAndId();
    const raw = this.readRawEntry();
    return {
      id: docId,
      exists: raw !== undefined,
      ref: this,
      data: () => (raw ? cloneVal(raw.data) : undefined),
    };
  }

  async set(data: Record<string, any>, options?: { merge?: boolean }) {
    const { colPath, docId } = this.splitParentAndId();
    if (!this.store.has(colPath)) {
      this.store.set(colPath, new Map());
    }
    const col = this.store.get(colPath)!;
    const prev = col.get(docId);
    const nextData = options?.merge && prev ? { ...cloneVal(prev.data), ...cloneVal(data) } : cloneVal(data);
    col.set(docId, { version: (prev?.version || 0) + 1, data: nextData });
  }

  async delete() {
    const { colPath, docId } = this.splitParentAndId();
    this.store.get(colPath)?.delete(docId);
  }
}

type QueryFilter = { field: string; op: '==' | 'in' | '<=' | '>='; value: any };
type QueryOrder = { field: string; dir: 'asc' | 'desc' };

class InMemoryQuery {
  constructor(
    protected store: DocStore,
    public readonly colPath: string,
    protected filters: QueryFilter[] = [],
    protected orders: QueryOrder[] = [],
    protected limitVal?: number,
    protected startAfterCursor?: any
  ) {}

  where(field: string, op: '==' | 'in' | '<=' | '>=', value: any): InMemoryQuery {
    return new InMemoryQuery(
      this.store,
      this.colPath,
      [...this.filters, { field, op, value }],
      this.orders,
      this.limitVal,
      this.startAfterCursor
    );
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): InMemoryQuery {
    return new InMemoryQuery(
      this.store,
      this.colPath,
      this.filters,
      [...this.orders, { field, dir }],
      this.limitVal,
      this.startAfterCursor
    );
  }

  startAfter(cursor: any): InMemoryQuery {
    return new InMemoryQuery(this.store, this.colPath, this.filters, this.orders, this.limitVal, cursor);
  }

  limit(n: number): InMemoryQuery {
    return new InMemoryQuery(this.store, this.colPath, this.filters, this.orders, n, this.startAfterCursor);
  }

  async get() {
    const col = this.store.get(this.colPath) || new Map();
    let entries = Array.from(col.entries()).filter(([, entry]) => {
      return this.filters.every((f) => {
        const val = entry.data[f.field];
        if (f.op === '==') return val === f.value;
        if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
        if (f.op === '<=') return typeof val === 'string' && typeof f.value === 'string' && val <= f.value;
        if (f.op === '>=') return typeof val === 'string' && typeof f.value === 'string' && val >= f.value;
        return false;
      });
    });

    if (this.orders.length > 0) {
      entries = entries.sort((a, b) => {
        for (const o of this.orders) {
          const va = String(a[1].data[o.field] ?? '');
          const vb = String(b[1].data[o.field] ?? '');
          const cmp = va < vb ? -1 : va > vb ? 1 : 0;
          if (cmp !== 0) return o.dir === 'asc' ? cmp : -cmp;
        }
        const primaryDir = this.orders[0]?.dir || 'asc';
        const idCmp = a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
        return primaryDir === 'asc' ? idCmp : -idCmp;
      });
    }

    if (this.startAfterCursor !== undefined && this.startAfterCursor !== null && this.orders.length > 0) {
      const primary = this.orders[0];
      if (typeof this.startAfterCursor === 'object' && typeof this.startAfterCursor.id === 'string') {
        const cursorId = this.startAfterCursor.id;
        const idx = entries.findIndex(([id]) => id === cursorId);
        if (idx >= 0) {
          entries = entries.slice(idx + 1);
        }
      } else {
        const cv = String(this.startAfterCursor);
        entries = entries.filter(([, entry]) => {
          const ev = String(entry.data[primary.field] ?? '');
          return primary.dir === 'asc' ? ev > cv : ev < cv;
        });
      }
    }

    if (typeof this.limitVal === 'number') {
      entries = entries.slice(0, this.limitVal);
    }

    const docs = entries.map(([docId, entry]) => ({
      id: docId,
      exists: true,
      ref: new InMemoryDocRef(this.store, `${this.colPath}/${docId}`),
      data: () => cloneVal(entry.data),
    }));

    return { empty: docs.length === 0, size: docs.length, docs };
  }
}

class InMemoryCollectionRef extends InMemoryQuery {
  constructor(store: DocStore, colPath: string) {
    super(store, colPath);
  }

  doc(id?: string): InMemoryDocRef {
    const resolvedId = id || `auto_${Math.random().toString(36).slice(2, 12)}`;
    return new InMemoryDocRef(this.store, `${this.colPath}/${resolvedId}`);
  }
}

class StrictInMemoryFirestore {
  public readonly store: DocStore = new Map();

  collection(name: string): InMemoryCollectionRef {
    return new InMemoryCollectionRef(this.store, name);
  }

  async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    let hasWritten = false;
    const readVersions = new Map<string, number>();
    const pendingOps: Array<
      | { type: 'set'; ref: InMemoryDocRef; data: Record<string, any>; merge: boolean }
      | { type: 'delete'; ref: InMemoryDocRef }
    > = [];

    const tx = {
      get: async (refOrQuery: any) => {
        if (hasWritten) {
          throw new Error('Firestore transactions require all reads before writes.');
        }
        if (typeof refOrQuery?.readRawEntry !== 'function' && typeof refOrQuery?.get === 'function') {
          return refOrQuery.get();
        }
        const ref = refOrQuery as InMemoryDocRef;
        const entry = ref.readRawEntry();
        if (!readVersions.has(ref.path)) {
          readVersions.set(ref.path, entry?.version ?? 0);
        }
        const { docId } = ref.splitParentAndId();
        return {
          id: docId,
          exists: entry !== undefined,
          ref,
          data: () => (entry ? cloneVal(entry.data) : undefined),
        };
      },
      set: (ref: InMemoryDocRef, data: Record<string, any>, opts?: { merge?: boolean }) => {
        hasWritten = true;
        pendingOps.push({ type: 'set', ref, data: cloneVal(data), merge: Boolean(opts?.merge) });
      },
      create: (ref: InMemoryDocRef, data: Record<string, any>) => {
        hasWritten = true;
        pendingOps.push({ type: 'set', ref, data: cloneVal(data), merge: false });
      },
      update: (ref: InMemoryDocRef, data: Record<string, any>) => {
        hasWritten = true;
        pendingOps.push({ type: 'set', ref, data: cloneVal(data), merge: true });
      },
      delete: (ref: InMemoryDocRef) => {
        hasWritten = true;
        pendingOps.push({ type: 'delete', ref });
      },
    };

    const result = await fn(tx);
    for (const op of pendingOps) {
      if (op.type === 'set') {
        await op.ref.set(op.data, { merge: op.merge });
      } else {
        await op.ref.delete();
      }
    }
    return result;
  }
}

class InMemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function makeMockExpressRes() {
  const res: any = {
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
  };
  return res;
}

async function seedUserAndAccount(
  fs: StrictInMemoryFirestore,
  params: {
    uid: string;
    fullName: string;
    username: string;
    email: string;
    accountNumber: string;
    balance: number;
  }
) {
  await fs.collection('users').doc(params.uid).set({
    id: params.uid,
    fullName: params.fullName,
    username: params.username,
    email: params.email,
    permanentAccountNumber: params.accountNumber,
    kycStatus: 'VERIFIED',
    role: 'CUSTOMER',
    status: 'ACTIVE',
  });
  await fs.collection('accounts').doc(params.uid).set({
    userId: params.uid,
    permanentAccountNumber: params.accountNumber,
    checkingBalance: params.balance,
    availableBalance: params.balance,
    savingsBalance: 0,
    investedBalance: 0,
    accruedEarnings: 0,
    pendingBalance: 0,
    currency: 'USD',
    status: 'ACTIVE',
  });
}

async function runTests() {
  process.env.VERCEL = '1';
  const { handleToggleCardFreeze } = await import('./server');
  console.log('=== MONVERA STAGE 1 NOTIFICATION RELIABILITY VERIFICATION SUITE ===\n');

  // -------------------------------------------------------------------------
  // TEST 1: C2C Transfer atomic dual notifications, idempotent replay,
  // non-fatal notification failure, and listener fallback plan (Part A)
  // -------------------------------------------------------------------------
  {
    const fs = new StrictInMemoryFirestore();
    await seedUserAndAccount(fs, {
      uid: 'uid_sender_1',
      fullName: 'Alice Sender',
      username: 'alice_s',
      email: 'alice@example.com',
      accountNumber: '110011004411',
      balance: 1000,
    });
    await seedUserAndAccount(fs, {
      uid: 'uid_recip_1',
      fullName: 'Bob Receiver',
      username: 'bob_r',
      email: 'bob@example.com',
      accountNumber: '220022008822',
      balance: 250,
    });

    const refKey = 'MV-TRF-STAGE1-001';
    const res1 = await executeServerTransfer(
      {
        senderUid: 'uid_sender_1',
        recipientIdentifier: '220022008822',
        recipientUserId: 'uid_recip_1',
        recipientAccountNumber: '220022008822',
        amount: 125.5,
        description: 'Rent Share',
        referenceNumber: refKey,
      },
      {
        firestore: fs as unknown as Firestore,
        isAdminConfigured: () => true,
      }
    );

    assert.strictEqual(res1.success, true, 'C2C transfer must succeed');
    assert.strictEqual(Boolean(res1.isDuplicate), false, 'First execution must not be flagged duplicate');
    assert.strictEqual(res1.senderNotification?.id, `notif_trf_db_${refKey}_uid_sender_1`);
    assert.strictEqual(res1.senderNotification?.type, 'TRANSACTION');
    assert.strictEqual(res1.senderNotification?.metadata?.eventType, 'MONEY_SENT');
    assert.strictEqual(res1.senderNotification?.userId, 'uid_sender_1');
    assert.strictEqual(res1.recipientNotification?.id, `notif_trf_cr_${refKey}_uid_recip_1`);
    assert.strictEqual(res1.recipientNotification?.type, 'TRANSACTION');
    assert.strictEqual(res1.recipientNotification?.metadata?.eventType, 'MONEY_RECEIVED');
    assert.strictEqual(res1.recipientNotification?.userId, 'uid_recip_1');
    assert.strictEqual(res1.notificationStatus?.senderPersisted, true);
    assert.strictEqual(res1.notificationStatus?.recipientPersisted, true);

    const senderNotifSnap = await fs.collection('notifications').doc(`notif_trf_db_${refKey}_uid_sender_1`).get();
    const recipNotifSnap = await fs.collection('notifications').doc(`notif_trf_cr_${refKey}_uid_recip_1`).get();
    assert.strictEqual(senderNotifSnap.exists, true, 'Sender notification must be persisted atomically');
    assert.strictEqual(recipNotifSnap.exists, true, 'Recipient notification must be persisted atomically');
    assert.strictEqual(senderNotifSnap.data()?.actionView, 'transactions');
    assert.strictEqual(recipNotifSnap.data()?.actionView, 'transactions');

    // Mark sender notification as read, then replay identical transfer -> read state preserved, zero duplicate
    await fs.collection('notifications').doc(`notif_trf_db_${refKey}_uid_sender_1`).set({ read: true }, { merge: true });
    const resReplay = await executeServerTransfer(
      {
        senderUid: 'uid_sender_1',
        recipientIdentifier: '220022008822',
        recipientUserId: 'uid_recip_1',
        recipientAccountNumber: '220022008822',
        amount: 125.5,
        description: 'Rent Share',
        referenceNumber: refKey,
      },
      {
        firestore: fs as unknown as Firestore,
        isAdminConfigured: () => true,
      }
    );
    assert.strictEqual(resReplay.success, true);
    assert.strictEqual(resReplay.isDuplicate, true);
    const afterReplaySnap = await fs.collection('notifications').doc(`notif_trf_db_${refKey}_uid_sender_1`).get();
    assert.strictEqual(afterReplaySnap.data()?.read, true, 'Replay must not clobber existing notification read state');

    // Post-commit notification persistence failure must NOT fail a settled transfer
    const warnCalls: string[] = [];
    const origWarn = console.warn;
    const origErr = console.error;
    console.warn = (...args: any[]) => warnCalls.push(args.join(' '));
    console.error = (...args: any[]) => warnCalls.push(args.join(' '));
    try {
      const resNotifFail = await executeServerTransfer(
        {
          senderUid: 'uid_sender_1',
          recipientIdentifier: '220022008822',
          recipientUserId: 'uid_recip_1',
          recipientAccountNumber: '220022008822',
          amount: 50,
          description: 'Groceries',
          referenceNumber: 'MV-TRF-STAGE1-002',
        },
        {
          firestore: fs as unknown as Firestore,
          isAdminConfigured: () => true,
          persistNotificationDetailed: async () => {
            throw new Error('Simulated notification store outage');
          },
        }
      );
      assert.strictEqual(resNotifFail.success, true, 'Notification outage must never fail settled transfer');
      assert.strictEqual(resNotifFail.notificationStatus?.senderPersisted, false);
      assert.strictEqual(resNotifFail.notificationStatus?.recipientPersisted, false);
      assert.ok(
        resNotifFail.notificationStatus?.warning?.includes('Simulated notification store outage'),
        'Warning must capture notification persistence error'
      );
      const senderAccAfter = await fs.collection('accounts').doc('uid_sender_1').get();
      assert.strictEqual(senderAccAfter.data()?.checkingBalance, 1000 - 125.5 - 50);
    } finally {
      console.warn = origWarn;
      console.error = origErr;
    }

    // Listener error fallback plan check
    const errorPlan = resolveForegroundPushRefreshPlan({
      userId: 'uid_sender_1',
      hasActiveNotificationsListener: false,
      isBalanceCached: false,
      hasBalanceMetrics: true,
      balanceOwnerUid: 'uid_sender_1',
    });
    assert.strictEqual(errorPlan.shouldRefreshNotifications, true, 'Cleared listener state triggers REST notification refresh');

    const healthyPlan = resolveForegroundPushRefreshPlan({
      userId: 'uid_sender_1',
      hasActiveNotificationsListener: true,
      isBalanceCached: false,
      hasBalanceMetrics: true,
      balanceOwnerUid: 'uid_sender_1',
    });
    assert.strictEqual(healthyPlan.shouldRefreshNotifications, false, 'Healthy snapshot listener suppresses redundant REST polling');

    console.log('✓ Test 1 (Part A): C2C atomic notifications, replay idempotency, non-fatal fallback & listener recovery verified');
  }

  // -------------------------------------------------------------------------
  // TEST 2: Push Dispatcher & Outbox Worker Hardening + Observability (Part B)
  // -------------------------------------------------------------------------
  {
    const fs = new StrictInMemoryFirestore();
    await seedUserAndAccount(fs, {
      uid: 'uid_push_a',
      fullName: 'Push User A',
      username: 'push_a',
      email: 'pusha@example.com',
      accountNumber: '330033001111',
      balance: 900,
    });
    await seedUserAndAccount(fs, {
      uid: 'uid_push_b',
      fullName: 'Push User B',
      username: 'push_b',
      email: 'pushb@example.com',
      accountNumber: '330033002222',
      balance: 900,
    });

    // C2C allowlist parity
    const partialAllow = new Set(['uid_push_a']);
    const c2cPair = { senderUserId: 'uid_push_a', recipientUserId: 'uid_push_b' };
    assert.strictEqual(areTransferParticipantsAllowlisted(c2cPair, partialAllow), false);
    assert.strictEqual(areTransferParticipantsAllowlisted(c2cPair, null), true);
    assert.strictEqual(
      areTransferParticipantsAllowlisted(c2cPair, new Set(['uid_push_a', 'uid_push_b'])),
      true
    );

    // User preferences enforcement (stored in users/{uid}/notificationPreferences/settings)
    await fs
      .collection('users')
      .doc('uid_push_a')
      .collection('notificationPreferences')
      .doc('settings')
      .set({ pushEnabled: true, transactionAlerts: false, securityAlerts: true });
    const validTokenA = `fcm_token_a_${crypto.randomBytes(18).toString('hex')}`;
    const regA = await registerCustomerPushToken({ uid: 'uid_push_a', token: validTokenA, platform: 'web' }, fs as unknown as Firestore);
    assert.strictEqual(regA.success, true);

    const sentBatches: any[] = [];
    let simulatePermanentInvalid = false;
    const mockMessaging = {
      sendEachForMulticast: async (message: any) => {
        sentBatches.push(message);
        if (simulatePermanentInvalid) {
          return {
            successCount: 0,
            failureCount: message.tokens.length,
            responses: message.tokens.map(() => ({
              success: false,
              error: { code: 'messaging/registration-token-not-registered', message: 'NotRegistered' },
            })),
          };
        }
        return {
          successCount: message.tokens.length,
          failureCount: 0,
          responses: message.tokens.map(() => ({ success: true, messageId: `msg_${Date.now()}` })),
        };
      },
    } as unknown as Messaging;

    const dispatcher = new ServerNotificationDispatcher({
      firestore: fs as unknown as Firestore,
      messaging: mockMessaging,
      isAdminConfigured: () => true,
      isMessagingConfigured: () => true,
    });

    // TRANSACTION alert skipped when transactionAlerts === false
    const txSkipped = await dispatcher.dispatch({
      transactionId: 'tx_pref_1',
      referenceNumber: 'MV-PREF-1',
      eventKey: 'evt_pref_tx_1',
      type: 'MONEY_RECEIVED',
      category: 'TRANSACTION',
      userId: 'uid_push_a',
      amount: 25,
      currency: 'USD',
      direction: 'CREDIT',
      recipientName: 'Push User A',
    });
    assert.strictEqual(txSkipped.push.status, 'DISABLED_BY_USER');
    assert.strictEqual(sentBatches.length, 0);

    // SECURITY alert MUST bypass transactionAlerts === false when pushEnabled === true
    const secDelivered = await dispatcher.dispatch({
      transactionId: 'sec_pref_1',
      referenceNumber: 'MV-SEC-1',
      eventKey: 'evt_pref_sec_1',
      type: 'SECURITY',
      category: 'SECURITY',
      userId: 'uid_push_a',
      title: 'Card Frozen',
      body: 'Your Monvera card ending in 4242 has been frozen.',
      direction: 'INFO',
      actionUrl: '/dashboard?view=cards',
    });
    assert.strictEqual(secDelivered.push.delivered, true);
    assert.strictEqual(sentBatches.length, 1);

    // Permanent invalid token cleanup -> NO_ACTIVE_TOKENS + token pruned
    simulatePermanentInvalid = true;
    const prunedRes = await dispatcher.dispatch({
      transactionId: 'sec_prune_1',
      referenceNumber: 'MV-SEC-PRUNE-1',
      eventKey: 'evt_prune_obs_1',
      type: 'SECURITY',
      category: 'SECURITY',
      userId: 'uid_push_a',
      title: 'Security Notice',
      body: 'Security update for card 4242',
      direction: 'INFO',
      actionUrl: '/dashboard?view=cards',
    });
    assert.strictEqual(prunedRes.push.status, 'NO_ACTIVE_TOKENS');
    assert.strictEqual(prunedRes.push.removedInvalidTokens, 1);
    const tokenColAfterPrune = await fs.collection('user_push_tokens').where('userId', '==', 'uid_push_a').get();
    assert.strictEqual(tokenColAfterPrune.size, 0, 'Invalid FCM token must be pruned from user_push_tokens');

    // Transient FCM failure observability -> FAILED status + lastError in dispatch log + console.warn (no token leak)
    const validTokenA2 = `fcm_token_a2_${crypto.randomBytes(18).toString('hex')}`;
    await registerCustomerPushToken({ uid: 'uid_push_a', token: validTokenA2, platform: 'web' }, fs as unknown as Firestore);
    const origSend = (mockMessaging as any).sendEachForMulticast;
    (mockMessaging as any).sendEachForMulticast = async (message: any) => {
      sentBatches.push(message);
      return {
        successCount: 0,
        failureCount: message.tokens.length,
        responses: message.tokens.map(() => ({
          success: false,
          error: { code: 'messaging/internal-error', message: 'Transient FCM backend error' },
        })),
      };
    };
    const obsWarns: string[] = [];
    const origWarn2 = console.warn;
    console.warn = (...args: any[]) =>
      obsWarns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    try {
      const failedRes = await dispatcher.dispatch({
        transactionId: 'sec_fail_1',
        referenceNumber: 'MV-SEC-FAIL-1',
        eventKey: 'evt_fail_obs_1',
        type: 'SECURITY',
        category: 'SECURITY',
        userId: 'uid_push_a',
        title: 'Security Notice',
        body: 'Security update for card 4242',
        direction: 'INFO',
        actionUrl: '/dashboard?view=cards',
      });
      assert.strictEqual(failedRes.push.status, 'FAILED');
    } finally {
      console.warn = origWarn2;
      (mockMessaging as any).sendEachForMulticast = origSend;
    }
    assert.ok(
      obsWarns.some((w) => w.includes('FAILED') && !w.includes(validTokenA2)),
      'Push FAILED warning must be logged without exposing raw FCM token'
    );
    const dispatchLogs = await fs.collection('notification_dispatch_logs').where('userId', '==', 'uid_push_a').get();
    const failLog = dispatchLogs.docs.map((d) => d.data()).find((d) => d.pushStatus === 'FAILED');
    assert.ok(failLog?.lastError && String(failLog.lastError).includes('messaging/internal-error'), 'Dispatch log must record lastError on FAILED');

    // Outbox Worker NO_ACTIVE_TOKENS retry -> registers token -> delivers once
    const prevVercel = process.env.VERCEL;
    const prevWorkerEnabled = process.env.NOTIFICATION_WORKER_ENABLED;
    delete process.env.VERCEL;
    process.env.NOTIFICATION_WORKER_ENABLED = 'true';
    simulatePermanentInvalid = false;
    try {
      const createdAtIso = new Date().toISOString();
      const outboxId = computeNotificationOutboxId(
        'uid_push_b',
        'evt_outbox_retry_stage1',
        'MONEY_RECEIVED'
      );
      const outboxRecord = buildNotificationOutboxRecord({
        eventKey: 'evt_outbox_retry_stage1',
        userId: 'uid_push_b',
        transactionId: 'tx_outbox_stage1',
        referenceNumber: 'MV-OUTBOX-1',
        lifecycleStage: 'COMPLETED',
        dispatchType: 'MONEY_RECEIVED',
        category: 'TRANSACTION',
        nowIso: createdAtIso,
        payload: {
          direction: 'CREDIT',
          amount: 80,
          currency: 'USD',
          senderName: 'Alice',
          recipientName: 'Push User B',
          accountMasked: 'MVB •••• 2222',
          actionUrl: '/dashboard?view=transactions&transactionId=tx_outbox_stage1&referenceId=MV-OUTBOX-1',
        },
      });
      await fs.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outboxId).set(outboxRecord);

      let fakeNow = Date.now() + 1000;
      const worker = new NotificationOutboxWorker({
        firestore: fs as unknown as Firestore,
        isAdminConfigured: () => true,
        dispatcher,
        minCreatedAt: new Date(Date.now() - 60_000).toISOString(),
        allowlistModeRaw: 'OPEN',
        nowFn: () => fakeNow,
      });

      const workerWarns: string[] = [];
      const origWarn3 = console.warn;
      console.warn = (...args: any[]) =>
        workerWarns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      try {
        // First tick: uid_push_b has NO_ACTIVE_TOKENS -> transitions to FAILED_RETRYABLE + logs warning
        const tick1 = await worker.runTick();
        assert.strictEqual(tick1.executed, true, `tick1 skipped: ${tick1.skippedReason}`);
        assert.strictEqual(tick1.retryScheduledCount, 1);
      } finally {
        console.warn = origWarn3;
      }
      assert.ok(
        workerWarns.some((w) => w.includes('Record scheduled for retry') && w.includes('NO_ACTIVE_TOKENS')),
        'Worker must log warning when outbox record enters FAILED_RETRYABLE'
      );

      // Register token for uid_push_b and advance past backoff
      const validTokenB = `fcm_token_b_${crypto.randomBytes(18).toString('hex')}`;
      await registerCustomerPushToken({ uid: 'uid_push_b', token: validTokenB, platform: 'web' }, fs as unknown as Firestore);
      fakeNow += 120_000;

      const sentBeforeTick2 = sentBatches.length;
      const tick2 = await worker.runTick();
      assert.strictEqual(tick2.executed, true);
      assert.strictEqual(tick2.dispatchedCount, 1);
      assert.strictEqual(sentBatches.length, sentBeforeTick2 + 1, 'Outbox retry must deliver push exactly once');

      const outboxAfter = (await fs.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outboxId).get()).data();
      assert.strictEqual(outboxAfter?.status, 'DISPATCHED');

      // Third tick: already dispatched, zero duplicate delivery
      fakeNow += 60_000;
      const tick3 = await worker.runTick();
      assert.strictEqual(tick3.dispatchedCount, 0);
      assert.strictEqual(sentBatches.length, sentBeforeTick2 + 1);
    } finally {
      if (prevVercel !== undefined) process.env.VERCEL = prevVercel;
      if (prevWorkerEnabled !== undefined) process.env.NOTIFICATION_WORKER_ENABLED = prevWorkerEnabled;
      else delete process.env.NOTIFICATION_WORKER_ENABLED;
    }

    console.log('✓ Test 2 (Part B): Allowlist parity, preferences, token pruning, observability & outbox NO_ACTIVE_TOKENS recovery verified');
  }

  // -------------------------------------------------------------------------
  // TESTS 3 & 4: Card Activation Submission, Approval & Rejection (Part C)
  // -------------------------------------------------------------------------
  {
    const fs = new StrictInMemoryFirestore();
    await seedUserAndAccount(fs, {
      uid: 'uid_card_act_1',
      fullName: 'Clara Cardholder',
      username: 'clara_c',
      email: 'clara@example.com',
      accountNumber: '440044007788',
      balance: 600,
    });
    await seedUserAndAccount(fs, {
      uid: 'uid_card_act_2',
      fullName: 'Carl Reject',
      username: 'carl_r',
      email: 'carl@example.com',
      accountNumber: '440044009900',
      balance: 400,
    });

    const dispatchedEvents: any[] = [];
    const spyDispatcher = {
      dispatch: async (event: any) => {
        dispatchedEvents.push(event);
        return {
          transactionId: event.transactionId,
          referenceNumber: event.referenceNumber,
          push: { attempted: true, delivered: true, status: 'SENT' },
          sms: { success: false, delivered: false, status: 'SKIPPED' as const },
          email: { success: false, delivered: false, status: 'SKIPPED' as const },
        };
      },
      dispatchNotification: async (payload: any) => {
        dispatchedEvents.push(payload);
        return undefined;
      },
    };

    const secretActivationCode = 'MV-SECRET-9988';
    const subRes = await submitCardActivationRequest(
      {
        userId: 'uid_card_act_1',
        activationCode: secretActivationCode,
        cardBrand: 'VISA',
        requestId: 'req_act_stage1_001',
      },
      {
        firestore: fs as unknown as Firestore,
        isAdminConfigured: () => true,
        notificationDispatcher: spyDispatcher,
      }
    );
    assert.strictEqual(subRes.success, true);
    assert.strictEqual(dispatchedEvents.length, 1);
    assert.strictEqual(dispatchedEvents[0].eventKey, 'notif_card_act_sub_req_act_stage1_001');
    assert.strictEqual(dispatchedEvents[0].category, 'SECURITY');
    assert.strictEqual(dispatchedEvents[0].actionModal, 'withdraw');
    assert.strictEqual(dispatchedEvents[0].actionSection, 'ACTIVATION');
    assert.ok(
      !String(dispatchedEvents[0].title || '').includes(secretActivationCode) &&
        !String(dispatchedEvents[0].body || '').includes(secretActivationCode),
      'Submission push must NOT expose raw activationCode'
    );
    const subNotif = await fs.collection('notifications').doc('notif_card_act_sub_req_act_stage1_001').get();
    assert.strictEqual(subNotif.exists, true);

    // Approve activation
    const appRes = await approveCardActivationRequest('admin_stage1', 'req_act_stage1_001', {
      firestore: fs as unknown as Firestore,
      isAdminConfigured: () => true,
      notificationDispatcher: spyDispatcher,
    });
    assert.strictEqual(appRes.success, true);
    assert.strictEqual(dispatchedEvents.length, 2);
    assert.strictEqual(dispatchedEvents[1].eventKey, 'notif_card_act_app_req_act_stage1_001');
    assert.strictEqual(dispatchedEvents[1].actionModal, 'withdraw');
    assert.strictEqual(dispatchedEvents[1].actionSection, 'ACTIVATION');
    const appNotif = await fs.collection('notifications').doc('notif_card_act_app_req_act_stage1_001').get();
    assert.strictEqual(appNotif.exists, true);

    // Submit & Reject a second customer's request (also verify non-fatal push failure keeps operation successful)
    const subRes2 = await submitCardActivationRequest(
      {
        userId: 'uid_card_act_2',
        activationCode: 'MV-SECOND-5544',
        requestId: 'req_act_stage1_002',
      },
      {
        firestore: fs as unknown as Firestore,
        isAdminConfigured: () => true,
        notificationDispatcher: spyDispatcher,
      }
    );
    assert.strictEqual(subRes2.success, true);
    const rejRes = await rejectCardActivationRequest('admin_stage1', 'req_act_stage1_002', 'Code verification mismatch', {
      firestore: fs as unknown as Firestore,
      isAdminConfigured: () => true,
      notificationDispatcher: {
        dispatch: async () => {
          throw new Error('FCM temporary failure');
        },
        dispatchNotification: async () => {
          throw new Error('FCM temporary failure');
        },
      },
    });
    assert.strictEqual(rejRes.success, true, 'Push failure must not fail committed rejection');
    assert.ok(rejRes.notificationWarning?.includes('FCM temporary failure'));
    const rejNotif = await fs.collection('notifications').doc('notif_card_act_rej_req_act_stage1_002').get();
    assert.strictEqual(rejNotif.exists, true);

    console.log('✓ Tests 3 & 4 (Part C): Card activation submit/approve/reject push + in-app + secret redaction + non-fatal fallback verified');
  }

  // -------------------------------------------------------------------------
  // TEST 5: Card Freeze & Unfreeze Security Push + Ownership Check (Part C)
  // -------------------------------------------------------------------------
  {
    const fs = new StrictInMemoryFirestore();
    await seedUserAndAccount(fs, {
      uid: 'uid_card_owner',
      fullName: 'Dana Freeze',
      username: 'dana_f',
      email: 'dana@example.com',
      accountNumber: '550055003344',
      balance: 500,
    });
    await fs.collection('cards').doc('card_freeze_001').set({
      id: 'card_freeze_001',
      userId: 'uid_card_owner',
      status: 'ACTIVE',
      cardTier: 'Monvera Platinum',
      maskedNumber: '•••• •••• •••• 4242',
    });

    const freezeDispatches: any[] = [];
    const freezeDeps = {
      firestore: fs as unknown as any,
      isAdminConfigured: () => true,
      isAdminFn: async () => false,
      notificationDispatcher: {
        dispatch: async (event: any) => {
          freezeDispatches.push(event);
          return {
            transactionId: event.transactionId,
            referenceNumber: event.referenceNumber,
            push: { attempted: true, delivered: true, status: 'SENT' },
            sms: { success: false, delivered: false, status: 'SKIPPED' as const },
            email: { success: false, delivered: false, status: 'SKIPPED' as const },
          };
        },
      },
    };

    // Non-owner blocked with 403
    const res403 = makeMockExpressRes();
    await handleToggleCardFreeze(
      { params: { id: 'card_freeze_001' }, auth: { uid: 'uid_attacker', email: 'att@example.com' }, headers: {} } as any,
      res403,
      freezeDeps
    );
    assert.strictEqual(res403.statusCode, 403);
    assert.strictEqual(freezeDispatches.length, 0);

    // Owner freezes card
    const resFreeze = makeMockExpressRes();
    await handleToggleCardFreeze(
      { params: { id: 'card_freeze_001' }, auth: { uid: 'uid_card_owner', email: 'dana@example.com' }, headers: {} } as any,
      resFreeze,
      freezeDeps
    );
    assert.strictEqual(resFreeze.statusCode, 200);
    assert.strictEqual(resFreeze.body?.card?.status, 'FROZEN');
    assert.strictEqual(freezeDispatches.length, 1);
    assert.strictEqual(freezeDispatches[0].category, 'SECURITY');
    assert.strictEqual(freezeDispatches[0].actionUrl, '/dashboard?view=cards');
    assert.ok(freezeDispatches[0].body.includes('4242'));
    assert.ok(!freezeDispatches[0].eventKey.includes('undefined'));

    // Owner unfreezes card
    const resUnfreeze = makeMockExpressRes();
    await handleToggleCardFreeze(
      { params: { id: 'card_freeze_001' }, auth: { uid: 'uid_card_owner', email: 'dana@example.com' }, headers: {} } as any,
      resUnfreeze,
      freezeDeps
    );
    assert.strictEqual(resUnfreeze.statusCode, 200);
    assert.strictEqual(resUnfreeze.body?.card?.status, 'ACTIVE');
    assert.strictEqual(freezeDispatches.length, 2);
    assert.strictEqual(freezeDispatches[1].title, 'Card Reactivated');
    assert.ok(freezeDispatches[1].body.includes('4242') && freezeDispatches[1].body.includes('unlocked'));

    // Notification failure remains non-fatal
    const resWarn = makeMockExpressRes();
    await handleToggleCardFreeze(
      { params: { id: 'card_freeze_001' }, auth: { uid: 'uid_card_owner', email: 'dana@example.com' }, headers: {} } as any,
      resWarn,
      {
        ...freezeDeps,
        notificationDispatcher: {
          dispatch: async () => {
            throw new Error('Dispatch unavailable');
          },
        },
      }
    );
    assert.strictEqual(resWarn.statusCode, 200);
    assert.strictEqual(resWarn.body?.card?.status, 'FROZEN');
    assert.ok(resWarn.body?.notificationWarning?.includes('Dispatch unavailable'));

    console.log('✓ Test 5 (Part C): Card freeze/unfreeze ownership guard, masked security alerts & non-fatal warnings verified');
  }

  // -------------------------------------------------------------------------
  // TEST 6: Foreground Pending OS Notification Persistence, Retry Recovery &
  // monvera_push_status_updated Sync Event (Part D)
  // -------------------------------------------------------------------------
  {
    const memSession = new InMemoryStorage();
    const dispatchedWindowEvents: Array<{ type: string; detail: any }> = [];
    const prevWindow = (globalThis as any).window;
    const prevSession = (globalThis as any).sessionStorage;
    const prevDoc = (globalThis as any).document;
    const prevCustomEvent = (globalThis as any).CustomEvent;

    class MockCustomEvent {
      public readonly type: string;
      public readonly detail: any;
      constructor(type: string, init?: { detail?: any }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }

    (globalThis as any).sessionStorage = memSession;
    (globalThis as any).CustomEvent = MockCustomEvent;
    (globalThis as any).document = { hidden: false };
    (globalThis as any).window = {
      location: { origin: 'https://monvera.test', pathname: '/dashboard', search: '' },
      sessionStorage: memSession,
      matchMedia: (query: string) => ({ matches: query === '(display-mode: standalone)' }),
      dispatchEvent: (ev: any) => {
        dispatchedWindowEvents.push({ type: ev.type, detail: ev.detail });
        return true;
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    try {
      let incomingHandler: ((payload: any) => void) | null = null;
      let swReady = false;
      const shownOsCalls: Array<{ title: string; options: any }> = [];
      const mockSwReg = {
        active: { state: 'activated' },
        showNotification: async (title: string, options: any) => {
          shownOsCalls.push({ title, options });
        },
      } as unknown as ServiceWorkerRegistration;

      // Step A: SW initially not active -> foreground OS notification queues to sessionStorage
      const pushSvc1 = new PushNotificationService({
        getCurrentUid: () => 'uid_sw_recover',
        getNotificationPermissionFn: () => 'granted',
        ensureActiveSwFn: async () => (swReady ? mockSwReg : null),
        subscribeOnMessageFn: (handler) => {
          incomingHandler = handler;
          return () => {};
        },
        osRecoveryRetryDelayMs: 60_000, // keep queued on instance 1
      });

      pushSvc1.listenToForegroundMessages(() => {});
      incomingHandler!({
        fcmMessageId: 'fcm_recover_001',
        notification: {
          title: 'Card Activation Approved',
          body: 'Your debit card activation is ready.',
        },
        data: {
          eventKey: 'evt_sw_recover_001',
          actionView: 'cards',
          actionModal: 'withdraw',
          actionSection: 'ACTIVATION',
          url: '/dashboard?view=cards&actionModal=withdraw&actionSection=ACTIVATION',
        },
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(shownOsCalls.length, 0, 'OS alert cannot display while SW registration is missing');
      const rawQueued = memSession.getItem('monvera_pending_os_notifications');
      assert.ok(rawQueued && rawQueued.includes('evt_sw_recover_001'), 'Pending OS alert must persist in sessionStorage');

      // Step B: Simulate fresh PushNotificationService instance hydrating from sessionStorage, SW becomes ready -> bounded retry delivers once!
      swReady = true;
      const pushSvc2 = new PushNotificationService({
        getCurrentUid: () => 'uid_sw_recover',
        getNotificationPermissionFn: () => 'granted',
        ensureActiveSwFn: async () => mockSwReg,
        osRecoveryRetryDelayMs: 15,
      });

      await new Promise((r) => setTimeout(r, 80));
      assert.strictEqual(shownOsCalls.length, 1, 'Re-hydrated pending OS notification must flush once SW recovers');
      assert.strictEqual(shownOsCalls[0].options?.data?.actionModal, 'withdraw');
      assert.strictEqual(shownOsCalls[0].options?.data?.actionSection, 'ACTIVATION');
      assert.strictEqual(memSession.getItem('monvera_pending_os_notifications'), null, 'Flushed queue must clear sessionStorage');

      // Step C: Token registration emits monvera_push_status_updated for AuthContext sync state
      const pushSvcToken = new PushNotificationService({
        getCurrentUid: () => 'uid_sw_recover',
        getIdToken: async () => 'fake_id_token',
        postPushEndpoint: async () => true,
        isSupportedFn: async () => true,
        ensureActiveSwFn: async () => mockSwReg,
        acquireFcmTokenFn: async () => `fcm_sync_${crypto.randomBytes(16).toString('hex')}`,
        getNotificationPermissionFn: () => 'granted',
      });
      const syncedToken = await pushSvcToken.syncTokenForUser('uid_sw_recover');
      assert.ok(syncedToken, 'Token sync should succeed');
      const statusEvent = dispatchedWindowEvents.find((e) => e.type === 'monvera_push_status_updated');
      assert.ok(statusEvent, 'saveTokenToFirestore must dispatch monvera_push_status_updated');
      assert.strictEqual(statusEvent?.detail?.userId, 'uid_sw_recover');
      assert.strictEqual(statusEvent?.detail?.status, 'granted');
    } finally {
      (globalThis as any).window = prevWindow;
      (globalThis as any).sessionStorage = prevSession;
      (globalThis as any).document = prevDoc;
      (globalThis as any).CustomEvent = prevCustomEvent;
    }

    console.log('✓ Test 6 (Part D): Pending OS queue persistence across reload, bounded SW retry recovery & token sync event verified');
  }

  // -------------------------------------------------------------------------
  // TEST 7: Deep-Link Payload Propagation & View/Modal Routing (Part D)
  // -------------------------------------------------------------------------
  {
    // A) C2C transaction -> view=transactions
    const c2cFormatted = formatSafePushContent({
      transactionId: 'tx_dl_c2c_1',
      referenceNumber: 'MV-DL-1',
      type: 'MONEY_RECEIVED',
      category: 'TRANSACTION',
      userId: 'uid_dl_1',
      amount: 150,
      currency: 'USD',
      direction: 'CREDIT',
      senderName: 'Alice',
      recipientName: 'Bob',
      actionUrl: '/dashboard?view=transactions&transactionId=tx_dl_c2c_1&referenceId=MV-DL-1',
    });
    const c2cNorm = normalizePushPayload({
      data: {
        ...c2cFormatted,
        referenceId: c2cFormatted.safeRef,
        url: c2cFormatted.url,
        actionView: c2cFormatted.actionView,
      },
    });
    const c2cTarget = buildNotificationNavTargetFromNormalized(c2cNorm);
    assert.strictEqual(c2cTarget.actionView, 'transactions');
    assert.strictEqual(c2cTarget.actionModal, undefined);
    assert.strictEqual(c2cTarget.actionRecordId, 'tx_dl_c2c_1');
    assert.strictEqual(c2cTarget.referenceNumber, 'MV-DL-1');

    // B) Card freeze -> view=cards, no modal
    const frzFormatted = formatSafePushContent({
      transactionId: 'notif_frz_1',
      referenceNumber: 'card_1',
      type: 'SECURITY',
      category: 'SECURITY',
      userId: 'uid_dl_1',
      title: 'Card Frozen',
      body: 'Card ending in 4242 frozen',
      actionUrl: '/dashboard?view=cards',
    });
    assert.strictEqual(frzFormatted.actionView, 'cards');
    const frzParsed = parseNotificationDeepLinkFromUrl('/dashboard', frzFormatted.url.split('?')[1]);
    assert.strictEqual(frzParsed?.actionView, 'cards');
    assert.strictEqual(frzParsed?.actionModal, undefined);

    // C) Card activation -> view=cards, actionModal=withdraw, actionSection=ACTIVATION
    const actFormatted = formatSafePushContent({
      transactionId: 'notif_act_1',
      referenceNumber: 'req_1',
      type: 'SECURITY',
      category: 'SECURITY',
      userId: 'uid_dl_1',
      title: 'Card Activated',
      body: 'Your card activation request is approved.',
      actionUrl: '/dashboard?view=cards&actionModal=withdraw&actionSection=ACTIVATION',
      actionModal: 'withdraw',
      actionSection: 'ACTIVATION',
    });
    assert.strictEqual(actFormatted.actionView, 'cards');
    assert.strictEqual(actFormatted.actionModal, 'withdraw');
    assert.strictEqual(actFormatted.actionSection, 'ACTIVATION');
    const actParsed = parseNotificationDeepLinkFromUrl('/dashboard', actFormatted.url.split('?')[1]);
    assert.strictEqual(actParsed?.actionView, 'cards');
    assert.strictEqual(actParsed?.actionModal, 'withdraw');
    assert.strictEqual(actParsed?.actionSection, 'ACTIVATION');

    // D) Card issuance (TRANSACTION fee) preserves Test M invariant -> view=transactions
    const issFormatted = formatSafePushContent({
      transactionId: 'tx_iss_fee_1',
      referenceNumber: 'card_iss_1',
      type: 'SYSTEM',
      category: 'TRANSACTION',
      userId: 'uid_dl_1',
      amount: 100,
      currency: 'USD',
      direction: 'DEBIT',
      actionUrl: '/dashboard?view=cards&referenceId=card_iss_1',
    });
    assert.strictEqual(issFormatted.actionView, 'transactions');
    assert.ok(issFormatted.url.includes('view=transactions'));

    console.log('✓ Test 7 (Part D): Deep-link URL/data propagation across C2C, card freeze, card activation & card issuance verified');
  }

  console.log('\nALL STAGE 1 NOTIFICATION RELIABILITY TESTS PASSED (7/7 SUITES).');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\nTEST FAILURE:', err);
    process.exit(1);
  });
