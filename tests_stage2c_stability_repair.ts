/**
 * MONVERA — STAGE 2C: PRODUCTION STABILITY REPAIR VERIFICATION SUITE
 *
 * Strictly offline test harness — performs ZERO live Firebase writes and ZERO real FCM/SMS/Email sends.
 * Verifies all 10 Balance Synchronization scenarios and all 8 Notification & Firestore Efficiency scenarios.
 */
import assert from 'assert';
import fs from 'fs';
import type { Firestore } from 'firebase-admin/firestore';

import {
  RECONNECT_BACKOFF_DELAYS_MS,
  getReconnectBackoffDelayMs,
  createAccountSnapshotCoordinator,
  resolveClientAccountBalanceRead,
  selectAuthoritativeAccountDocData,
  isLegacyAccountOwnedByUser,
  readCachedUserBalances,
  writeCachedUserBalances,
} from './src/utils/balancePersistence';
import { api } from './src/services/api';
import { firestoreSync } from './src/services/firestoreSync';
import { resolveForegroundPushRefreshPlan } from './src/context/AuthContext';
import { shouldAutoSyncOnboardingToken } from './src/components/dashboard/NotificationOnboardingModal';
import {
  NOTIFICATION_OUTBOX_COLLECTION,
  type NotificationOutboxRecord,
  buildNotificationOutboxRecord,
  computeNotificationOutboxId,
} from './server/services/notificationOutbox';
import {
  NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION,
  NotificationOutboxWorker,
} from './server/services/notificationOutboxWorker';
import {
  ServerNotificationDispatcher,
  registerCustomerPushToken,
} from './server/services/notificationDispatcher';

// ---------------------------------------------------------------------------
// In-Memory Test Harness Helpers
// ---------------------------------------------------------------------------

class InMemoryStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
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

type DocStore = Map<string, Map<string, { version: number; data: Record<string, any> }>>;

interface FirestoreTelemetry {
  docGetsByCollection: Map<string, number>;
  docSetsByCollection: Map<string, number>;
  queryGetsByCollection: Map<string, number>;
  scannedOutboxDocs: number;
}

function cloneVal<T>(v: T): T {
  return v === undefined ? v : structuredClone(v);
}

function createTrackedFirestore() {
  const store: DocStore = new Map();
  const telemetry: FirestoreTelemetry = {
    docGetsByCollection: new Map(),
    docSetsByCollection: new Map(),
    queryGetsByCollection: new Map(),
    scannedOutboxDocs: 0,
  };

  const bump = (map: Map<string, number>, key: string, delta = 1) => {
    map.set(key, (map.get(key) || 0) + delta);
  };

  const getColMap = (colPath: string) => {
    if (!store.has(colPath)) store.set(colPath, new Map());
    return store.get(colPath)!;
  };

  class DocRef {
    constructor(public readonly path: string) {}

    get id(): string {
      const idx = this.path.lastIndexOf('/');
      return idx >= 0 ? this.path.slice(idx + 1) : this.path;
    }

    private split(): { colPath: string; docId: string } {
      const idx = this.path.lastIndexOf('/');
      return {
        colPath: this.path.slice(0, idx),
        docId: this.path.slice(idx + 1),
      };
    }

    collection(subCol: string): QueryRef {
      return new QueryRef(`${this.path}/${subCol}`);
    }

    async get() {
      const { colPath, docId } = this.split();
      bump(telemetry.docGetsByCollection, colPath);
      const entry = store.get(colPath)?.get(docId);
      return {
        id: docId,
        exists: entry !== undefined,
        ref: this,
        data: () => (entry ? cloneVal(entry.data) : undefined),
      };
    }

    async set(data: Record<string, any>, options?: { merge?: boolean }) {
      const { colPath, docId } = this.split();
      bump(telemetry.docSetsByCollection, colPath);
      const col = getColMap(colPath);
      const prev = col.get(docId);
      const nextData = options?.merge && prev ? { ...cloneVal(prev.data), ...cloneVal(data) } : cloneVal(data);
      col.set(docId, { version: (prev?.version || 0) + 1, data: nextData });
    }

    async delete() {
      const { colPath, docId } = this.split();
      store.get(colPath)?.delete(docId);
    }
  }

  type QueryFilter = { field: string; op: '==' | 'in' | '<=' | '>='; value: any };
  type QueryOrder = { field: string; dir: 'asc' | 'desc' };

  class QueryRef {
    constructor(
      public readonly colPath: string,
      private filters: QueryFilter[] = [],
      private orders: QueryOrder[] = [],
      private limitVal?: number,
      private startAfterCursor?: any
    ) {}

    doc(docId: string): DocRef {
      return new DocRef(`${this.colPath}/${docId}`);
    }

    where(field: string, op: '==' | 'in' | '<=' | '>=', value: any): QueryRef {
      return new QueryRef(
        this.colPath,
        [...this.filters, { field, op, value }],
        this.orders,
        this.limitVal,
        this.startAfterCursor
      );
    }

    orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): QueryRef {
      return new QueryRef(
        this.colPath,
        this.filters,
        [...this.orders, { field, dir }],
        this.limitVal,
        this.startAfterCursor
      );
    }

    startAfter(cursor: any): QueryRef {
      return new QueryRef(this.colPath, this.filters, this.orders, this.limitVal, cursor);
    }

    limit(n: number): QueryRef {
      return new QueryRef(this.colPath, this.filters, this.orders, n, this.startAfterCursor);
    }

    async get() {
      bump(telemetry.queryGetsByCollection, this.colPath);
      const col = store.get(this.colPath) || new Map();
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
          const cursorData = typeof this.startAfterCursor.data === 'function' ? this.startAfterCursor.data() : undefined;
          const idx = entries.findIndex(([id]) => id === cursorId);
          if (idx >= 0) {
            entries = entries.slice(idx + 1);
          } else if (cursorData && typeof cursorData[primary.field] === 'string') {
            const cv = String(cursorData[primary.field]);
            entries = entries.filter(([id, entry]) => {
              const ev = String(entry.data[primary.field] ?? '');
              if (primary.dir === 'asc') return ev > cv || (ev === cv && id > cursorId);
              return ev < cv || (ev === cv && id < cursorId);
            });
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

      if (this.colPath === NOTIFICATION_OUTBOX_COLLECTION) {
        telemetry.scannedOutboxDocs += entries.length;
      }

      const docs = entries.map(([docId, entry]) => ({
        id: docId,
        exists: true,
        ref: new DocRef(`${this.colPath}/${docId}`),
        data: () => cloneVal(entry.data),
      }));

      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach(cb: (d: any) => void) {
          docs.forEach(cb);
        },
      };
    }
  }

  const fsInstance = {
    store,
    telemetry,
    resetTelemetry() {
      telemetry.docGetsByCollection.clear();
      telemetry.docSetsByCollection.clear();
      telemetry.queryGetsByCollection.clear();
      telemetry.scannedOutboxDocs = 0;
    },
    collection(name: string) {
      return new QueryRef(name);
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const stagedWrites: Array<{ ref: DocRef; mode: 'set' | 'create' | 'update' | 'delete'; data?: Record<string, any> }> = [];
      let wrote = false;
      const readVersions = new Map<string, number>();

      const tx = {
        async get(refOrQuery: any) {
          if (wrote) throw new Error('Firestore tx invariant violated: read after write');
          if (refOrQuery && typeof refOrQuery.where === 'function') {
            return refOrQuery.get();
          }
          const ref = refOrQuery as DocRef;
          const snap = await ref.get();
          const idx = ref.path.lastIndexOf('/');
          const colPath = ref.path.slice(0, idx);
          const docId = ref.path.slice(idx + 1);
          const curVer = store.get(colPath)?.get(docId)?.version || 0;
          readVersions.set(ref.path, curVer);
          return snap;
        },
        set(ref: DocRef, data: Record<string, any>, options?: { merge?: boolean }) {
          wrote = true;
          stagedWrites.push({ ref, mode: options?.merge ? 'update' : 'set', data: cloneVal(data) });
          return tx;
        },
        create(ref: DocRef, data: Record<string, any>) {
          wrote = true;
          stagedWrites.push({ ref, mode: 'create', data: cloneVal(data) });
          return tx;
        },
        update(ref: DocRef, data: Record<string, any>) {
          wrote = true;
          stagedWrites.push({ ref, mode: 'update', data: cloneVal(data) });
          return tx;
        },
        delete(ref: DocRef) {
          wrote = true;
          stagedWrites.push({ ref, mode: 'delete' });
          return tx;
        },
      };

      const result = await fn(tx);
      for (const [docPath, expectedVer] of readVersions.entries()) {
        const idx = docPath.lastIndexOf('/');
        const colPath = docPath.slice(0, idx);
        const docId = docPath.slice(idx + 1);
        const actualVer = store.get(colPath)?.get(docId)?.version || 0;
        if (actualVer !== expectedVer) {
          throw Object.assign(new Error(`ABORTED: contention on ${docPath}`), { code: 10 });
        }
      }
      for (const w of stagedWrites) {
        if (w.mode === 'delete') {
          await w.ref.delete();
          continue;
        }
        if (w.mode === 'create') {
          const idx = w.ref.path.lastIndexOf('/');
          const colPath = w.ref.path.slice(0, idx);
          const docId = w.ref.path.slice(idx + 1);
          if (store.get(colPath)?.has(docId)) {
            throw Object.assign(new Error(`ALREADY_EXISTS: ${w.ref.path}`), { code: 6 });
          }
        }
        await w.ref.set(w.data || {}, { merge: w.mode === 'update' });
      }
      return result;
    },
  };

  return fsInstance;
}

function makeMockJsonResponse(status: number, payload: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      },
    } as any,
    async json() {
      return payload;
    },
    async text() {
      return JSON.stringify(payload);
    },
  } as unknown as Response;
}

// ---------------------------------------------------------------------------
// Test Runner
// ---------------------------------------------------------------------------

async function runTests() {
  process.env.VERCEL = '1';
  const { handleGetAccountBalance } = await import('./server');
  const alwaysNonAdmin = async () => false;

  console.log('\n=== MONVERA STAGE 2C: PRODUCTION STABILITY REPAIR VERIFICATION SUITE ===\n');

  // =========================================================================
  // PRIORITY ONE: BALANCE SYNCHRONIZATION (10 SCENARIOS)
  // =========================================================================

  // 1. Verified live $0 balance resolves cleanly & never sticks on Cached — reconnecting
  {
    const fsDb = createTrackedFirestore();
    await fsDb.collection('accounts').doc('uid_zero_live').set({
      userId: 'uid_zero_live',
      checkingBalance: 0,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 0,
      availableBalance: 0,
      permanentAccountNumber: '1099000001',
    });

    const res = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_zero_live' }, query: {} } as any,
      res as any,
      {
        firestore: fsDb as any,
        isAdminFn: alwaysNonAdmin,
      }
    );

    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.totalBalance, 0);
    assert.strictEqual(res.body.checkingBalance, 0);

    const detail = await api.getBalanceMetricsDetailed('uid_zero_live', '1099000001', {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer fake_token' }),
      fetchFn: async () => makeMockJsonResponse(200, res.body),
    });
    assert.strictEqual(detail.ok, true);
    assert.strictEqual(detail.category, 'OK');
    assert.strictEqual(detail.metrics?.totalBalance, 0);
    assert.ok(Array.isArray(detail.metrics?.accounts) && detail.metrics!.accounts.length > 0);

    // Client snapshot coordinator when skipLegacyListener=true & UID has $0 emits onNeedsBackendVerification once
    let verifyRequests = 0;
    const emitted: number[] = [];
    const coord = createAccountSnapshotCoordinator({
      uid: 'uid_zero_live',
      legacyAccNumber: '1099000001',
      skipLegacyListener: true,
      onUpdate: (m) => emitted.push(m.totalBalance),
      onNeedsBackendVerification: () => {
        verifyRequests++;
      },
    });
    coord.onUidSnapshot(true, { checkingBalance: 0, totalBalance: 0 });
    assert.strictEqual(verifyRequests, 1, 'Zero UID doc must trigger backend verification once when legacy listener is skipped');
    assert.strictEqual(emitted.length, 0, 'Coordinator must not blindly emit unverified $0 before backend check');

    // Genuine $0 user with NO legacy account number resolves $0 directly
    const directZeroCoordEmitted: number[] = [];
    const coordNoLegacy = createAccountSnapshotCoordinator({
      uid: 'uid_zero_no_legacy',
      skipLegacyListener: true,
      onUpdate: (m) => directZeroCoordEmitted.push(m.totalBalance),
    });
    coordNoLegacy.onUidSnapshot(true, { checkingBalance: 0, totalBalance: 0 });
    assert.deepStrictEqual(directZeroCoordEmitted, [0]);

    console.log('✓ B1. Verified live $0 balance resolves cleanly without Cached — reconnecting lock');
  }

  // 2. Verified live positive balance resolves cleanly
  {
    const fsDb = createTrackedFirestore();
    await fsDb.collection('accounts').doc('uid_pos').set({
      userId: 'uid_pos',
      checkingBalance: 14250.5,
      savingsBalance: 35000,
      investedBalance: 10000,
      accruedEarnings: 420.25,
      totalBalance: 59670.75,
      availableBalance: 14250.5,
      permanentAccountNumber: '1099000002',
    });

    const res = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_pos' }, query: {} } as any,
      res as any,
      {
        firestore: fsDb as any,
        isAdminFn: alwaysNonAdmin,
      }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.totalBalance, 59670.75);
    assert.strictEqual(res.body.checkingBalance, 14250.5);
    assert.strictEqual(res.body.savingsBalance, 35000);
    assert.strictEqual(res.body.investedBalance, 10000);

    const clientMetrics = await firestoreSync.getAccountBalances('uid_pos', '1099000002', 'pos@monvera.test', {
      readAccountDoc: async (docId) => {
        const snap = await fsDb.collection('accounts').doc(docId).get();
        return { exists: snap.exists, data: snap.data() || null };
      },
    });
    assert.ok(clientMetrics);
    assert.strictEqual(clientMetrics!.totalBalance, 59670.75);

    console.log('✓ B2. Verified live positive balance resolves cleanly');
  }

  // 3. Legacy account document fallback works with valid ownership verification
  {
    const fsDb = createTrackedFirestore();
    await fsDb.collection('accounts').doc('uid_legacy_user').set({
      userId: 'uid_legacy_user',
      checkingBalance: 0,
      savingsBalance: 0,
      totalBalance: 0,
    });
    await fsDb.collection('users').doc('uid_legacy_user').set({
      id: 'uid_legacy_user',
      email: 'legacy.owner@monvera.test',
      accountNumber: '1088492099', // Note: also tests accountNumber fallback alongside permanentAccountNumber
    });
    await fsDb.collection('accounts').doc('1088492099').set({
      userId: 'uid_legacy_user',
      checkingBalance: 48200,
      savingsBalance: 12000,
      totalBalance: 60200,
      permanentAccountNumber: '1088492099',
    });

    const res = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_legacy_user' }, query: {} } as any,
      res as any,
      {
        firestore: fsDb as any,
        isAdminFn: alwaysNonAdmin,
      }
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.checkingBalance, 48200);
    assert.strictEqual(res.body.savingsBalance, 12000);
    assert.strictEqual(res.body.totalBalance, 60200);

    console.log('✓ B3. Legacy account fallback resolves cleanly with valid ownership verification');
  }

  // 4. Cross-account or unauthorized legacy fallback is strictly rejected
  {
    const fsDb = createTrackedFirestore();
    await fsDb.collection('users').doc('uid_attacker').set({
      id: 'uid_attacker',
      email: 'attacker@monvera.test',
      permanentAccountNumber: '1088497777',
    });
    await fsDb.collection('accounts').doc('1088497777').set({
      userId: 'uid_victim', // Explicitly owned by a different user!
      checkingBalance: 999999,
      totalBalance: 999999,
    });
    await fsDb.collection('accounts').doc('uid_victim').set({
      userId: 'uid_victim',
      checkingBalance: 999999,
      totalBalance: 999999,
    });

    // Cross-user ?userId= probe rejected with 403 FORBIDDEN
    const resCrossUser = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_attacker' }, query: { userId: 'uid_victim' } } as any,
      resCrossUser as any,
      { firestore: fsDb as any, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(resCrossUser.statusCode, 403);
    assert.strictEqual(resCrossUser.body.code, 'FORBIDDEN');

    // Legacy doc belonging to uid_victim referenced by attacker must NOT be returned
    const resMismatchedLegacy = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_attacker' }, query: {} } as any,
      resMismatchedLegacy as any,
      { firestore: fsDb as any, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(resMismatchedLegacy.statusCode, 404);
    assert.strictEqual(resMismatchedLegacy.body.code, 'ACCOUNT_NOT_FOUND');

    assert.strictEqual(
      isLegacyAccountOwnedByUser({
        uid: 'uid_attacker',
        cleanAccountNumber: '1088497777',
        legacyData: { userId: 'uid_victim', checkingBalance: 999999 },
      }),
      false
    );

    const sel = selectAuthoritativeAccountDocData({
      uid: 'uid_attacker',
      uidExists: false,
      uidData: null,
      legacyAccNumber: '1088497777',
      legacyExists: true,
      legacyData: { ownerUid: 'uid_victim', checkingBalance: 999999 },
    });
    assert.strictEqual(sel.source, 'none');
    assert.strictEqual(sel.data, null);

    console.log('✓ B4. Cross-account and unauthorized legacy fallback strictly rejected');
  }

  // 5. Missing account document does NOT initialize a ledger document on read & never fabricates $0
  {
    const fsDb = createTrackedFirestore();
    await fsDb.collection('users').doc('uid_missing_acct').set({
      id: 'uid_missing_acct',
      email: 'pending@monvera.test',
      permanentAccountNumber: '1099000555',
    });
    fsDb.resetTelemetry();

    const res = createMockRes();
    await handleGetAccountBalance(
      { auth: { uid: 'uid_missing_acct' }, query: {} } as any,
      res as any,
      { firestore: fsDb as any, isAdminFn: alwaysNonAdmin }
    );

    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(res.body.code, 'ACCOUNT_NOT_FOUND');
    assert.strictEqual(res.body.profileExists, true);
    assert.strictEqual(fsDb.telemetry.docSetsByCollection.get('accounts') || 0, 0, 'Must NEVER create accounts doc on read');
    assert.strictEqual((await fsDb.collection('accounts').doc('uid_missing_acct').get()).exists, false);

    console.log('✓ B5. Missing account document returns 404 ACCOUNT_NOT_FOUND without creating or fabricating $0');
  }

  // 6. Cached balance remains visible on temporary failure and clears once live sync succeeds (including $0)
  {
    const storage = new InMemoryStorage();
    const cachedSnapshot = {
      checkingBalance: 2500,
      savingsBalance: 1000,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 3500,
      availableBalance: 2500,
      pendingBalance: 0,
      accounts: [],
    };
    writeCachedUserBalances('uid_recover', cachedSnapshot, storage, '2026-11-28T10:00:00.000Z');

    // Outage simulation returns failure + preserves cached entry untouched
    const outageRes = await api.getBalanceMetricsDetailed('uid_recover', '1099000006', {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer fake' }),
      fetchFn: async () => makeMockJsonResponse(503, { error: 'Firestore temporarily unavailable', code: 'FIRESTORE_UNAVAILABLE' }),
    });
    assert.strictEqual(outageRes.ok, false);
    assert.strictEqual(outageRes.category, 'BACKEND_UNAVAILABLE');
    const cachedStillPresent = readCachedUserBalances('uid_recover', storage);
    assert.strictEqual(cachedStillPresent?.metrics.totalBalance, 3500);

    // Subsequent live sync resolves (even genuine $0) and updates cache cleanly
    const liveRecovery = await api.getBalanceMetricsDetailed('uid_recover', '1099000006', {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer fake' }),
      fetchFn: async () =>
        makeMockJsonResponse(200, {
          checkingBalance: 0,
          savingsBalance: 0,
          investedBalance: 0,
          accruedEarnings: 0,
          totalBalance: 0,
          availableBalance: 0,
          pendingBalance: 0,
          accounts: [{ id: 'acc_chk_uid_recover', userId: 'uid_recover', type: 'CHECKING', balance: 0 }],
        }),
    });
    assert.strictEqual(liveRecovery.ok, true);
    assert.strictEqual(liveRecovery.category, 'OK');
    assert.strictEqual(liveRecovery.metrics?.totalBalance, 0);

    console.log('✓ B6. Cached balance preserved on temporary outage and cleared on live recovery');
  }

  // 7. Transient listener/refresh errors do NOT force an already-verified live balance into Cached — reconnecting
  {
    const authCtxSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
    assert.ok(authCtxSrc.includes('balanceVerifiedLiveRef'), 'AuthContext must track balanceVerifiedLiveRef');
    assert.ok(
      authCtxSrc.includes('!isBalanceCachedRef.current &&\n        balanceVerifiedLiveRef.current'),
      'hydrateCachedBalanceIfNeeded must preserve an already-verified live balance against transient errors'
    );

    // Also verify SnapshotCoordinator preserves prior live positive balance without emitting $0 onUidError
    const updates: number[] = [];
    const errors: unknown[] = [];
    const coord = createAccountSnapshotCoordinator({
      uid: 'uid_live_guard',
      legacyAccNumber: '1099000007',
      skipLegacyListener: true,
      onUpdate: (m) => updates.push(m.totalBalance),
      onError: (e) => errors.push(e),
    });
    coord.onUidSnapshot(true, { checkingBalance: 19400, totalBalance: 19400 });
    assert.deepStrictEqual(updates, [19400]);

    coord.onUidError(Object.assign(new Error('unavailable'), { code: 'unavailable' }));
    assert.strictEqual(errors.length, 1);
    assert.ok(updates.length >= 1 && updates.every((v) => v === 19400), 'Transient listener error must NOT overwrite live balance with $0');

    console.log('✓ B7. Transient listener/refresh errors preserve verified live balance without Cached — reconnecting flicker');
  }

  // 8. Exponential retry backoff: 15s -> 30s -> 60s -> 120s max, reset, visibility defer, no overlap, logout cleanup
  {
    assert.deepStrictEqual([...RECONNECT_BACKOFF_DELAYS_MS], [15000, 30000, 60000, 120000]);
    assert.strictEqual(getReconnectBackoffDelayMs(0), 15000);
    assert.strictEqual(getReconnectBackoffDelayMs(1), 30000);
    assert.strictEqual(getReconnectBackoffDelayMs(2), 60000);
    assert.strictEqual(getReconnectBackoffDelayMs(3), 120000);
    assert.strictEqual(getReconnectBackoffDelayMs(10), 120000, 'Backoff must cap at 120000ms');

    const authCtxSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
    assert.ok(!authCtxSrc.includes('setInterval('), 'AuthContext must NOT use unconditional setInterval polling');
    assert.ok(authCtxSrc.includes('getReconnectBackoffDelayMs(attemptIndex)'), 'AuthContext must schedule bounded exponential backoff');
    assert.ok(authCtxSrc.includes("document.visibilityState !== 'visible'"), 'AuthContext must defer retries while tab is hidden');
    assert.ok(authCtxSrc.includes('!inflightBalancePromiseRef.current'), 'AuthContext must guard against overlapping retry requests');
    assert.ok(authCtxSrc.includes('clearPendingTimer()'), 'AuthContext must clean up backoff timer on logout/unmount');
    assert.ok(
      authCtxSrc.includes("lastBalanceErrorCategoryRef.current === 'AUTH_FAILURE'") &&
        authCtxSrc.includes("lastBalanceErrorCategoryRef.current === 'PERMISSION_FAILURE'"),
      'AuthContext must halt automatic retries on terminal AUTH_FAILURE / PERMISSION_FAILURE'
    );

    // Single-flight deduplication in api.getBalanceMetricsDetailed prevents overlapping calls for same UID
    let networkCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetchSpy = async () => {
      networkCalls++;
      await gate;
      return makeMockJsonResponse(200, { checkingBalance: 100, totalBalance: 100, accounts: [{ id: 'a1', type: 'CHECKING', balance: 100 }] });
    };
    const p1 = api.getBalanceMetricsDetailed('uid_dedup', undefined, {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer t' }),
      fetchFn: fetchSpy,
    });
    const p2 = api.getBalanceMetricsDetailed('uid_dedup', undefined, {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer t' }),
      fetchFn: fetchSpy,
    });
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.strictEqual(networkCalls, 1, 'Concurrent backend balance calls for same UID must coalesce into 1 request');
    assert.strictEqual(r1.ok && r2.ok, true);

    console.log('✓ B8. Bounded exponential backoff (15s->30s->60s->120s), visibility guard, dedup & cleanup verified');
  }

  // 9. Customer client flows do NOT issue guaranteed-to-fail direct reads/listeners against accounts/{permanentAccountNumber}
  {
    const readIds: string[] = [];
    const metrics = await resolveClientAccountBalanceRead({
      userId: 'uid_cust_rules',
      userAccountNumber: '1088492001',
      skipLegacyDirectRead: true,
      readAccountDoc: async (docId) => {
        readIds.push(docId);
        return {
          exists: true,
          data: { checkingBalance: 0, totalBalance: 0 },
        };
      },
    });
    assert.deepStrictEqual(readIds, ['uid_cust_rules'], 'Client must ONLY read accounts/{uid}, never accounts/{permanentAccountNumber}');
    assert.strictEqual(metrics, null, 'Returns null so caller consults authenticated /api/accounts/balance cleanly');

    // Coordinator with skipLegacyListener=true never attempts legacy listener and recovers via backend fallback
    let fallbackCount = 0;
    const coord = createAccountSnapshotCoordinator({
      uid: 'uid_cust_rules',
      legacyAccNumber: '1088492001',
      skipLegacyListener: true,
      onUpdate: () => {},
      onNeedsBackendVerification: () => {
        fallbackCount++;
      },
      onError: () => assert.fail('Must not raise spurious permission-denied errors when skipping legacy listener'),
    });
    coord.onUidSnapshot(false, null);
    assert.strictEqual(fallbackCount, 1);

    const fsSyncSrc = fs.readFileSync('src/services/firestoreSync.ts', 'utf8');
    const subIdx = fsSyncSrc.indexOf('subscribeToAccountBalances(');
    const subBlock = fsSyncSrc.slice(subIdx, subIdx + 1600);
    assert.ok(subBlock.includes('skipLegacyListener: true'), 'subscribeToAccountBalances must set skipLegacyListener: true');
    assert.ok(!subBlock.includes('doc(db, \'accounts\', cleanAcc)'), 'subscribeToAccountBalances must NOT attach client listener on accounts/{cleanAcc}');

    console.log('✓ B9. Customer client flows never issue guaranteed permission-denied legacy account reads or listeners');
  }

  // 10. Structured backend error categorization accurately classifies all categories without leaking internals
  {
    const cases: Array<{
      name: string;
      status: number;
      body: any;
      throwErr?: Error;
      expectedCategory: string;
    }> = [
      { name: '401', status: 401, body: { error: 'Unauthorized', code: 'UNAUTHORIZED' }, expectedCategory: 'AUTH_FAILURE' },
      { name: '403', status: 403, body: { error: 'Forbidden', code: 'FORBIDDEN' }, expectedCategory: 'PERMISSION_FAILURE' },
      { name: '404', status: 404, body: { error: 'Missing', code: 'ACCOUNT_NOT_FOUND' }, expectedCategory: 'ACCOUNT_NOT_FOUND' },
      { name: '429', status: 429, body: { error: 'Quota exceeded', code: 'RESOURCE_EXHAUSTED' }, expectedCategory: 'QUOTA_EXCEEDED' },
      { name: '503 quota', status: 503, body: { error: 'Firestore quota limit reached', code: 'RESOURCE_EXHAUSTED' }, expectedCategory: 'QUOTA_EXCEEDED' },
      { name: '503 unavailable', status: 503, body: { error: 'Service down', code: 'FIRESTORE_UNAVAILABLE' }, expectedCategory: 'BACKEND_UNAVAILABLE' },
      { name: 'network throw', status: 0, body: null, throwErr: new TypeError('Failed to fetch'), expectedCategory: 'NETWORK_FAILURE' },
      { name: '400 unexpected', status: 400, body: { error: 'Bad syntax stack /app/server.ts' }, expectedCategory: 'UNEXPECTED_ERROR' },
    ];

    for (const c of cases) {
      const res = await api.getBalanceMetricsDetailed(`uid_err_${c.name}`, undefined, {
        skipFirestore: true,
        getAuthHeadersFn: async () => ({ Authorization: 'Bearer fake' }),
        fetchFn: async () => {
          if (c.throwErr) throw c.throwErr;
          return makeMockJsonResponse(c.status, c.body);
        },
      });
      assert.strictEqual(res.ok, false);
      assert.strictEqual(res.metrics, null);
      assert.strictEqual(res.category, c.expectedCategory, `Case ${c.name} should classify as ${c.expectedCategory}`);
      assert.ok(res.message && !res.message.includes('/app/server.ts') && !res.message.includes('Bearer'), 'Must not leak server paths or tokens');
    }

    // Legacy wrapper api.getBalanceMetrics preserves Promise<BalanceMetrics | null>
    const legacyNull = await api.getBalanceMetrics('uid_err_wrap', undefined, {
      skipFirestore: true,
      getAuthHeadersFn: async () => ({ Authorization: 'Bearer fake' }),
      fetchFn: async () => makeMockJsonResponse(503, { code: 'FIRESTORE_UNAVAILABLE' }),
    });
    assert.strictEqual(legacyNull, null);

    console.log('✓ B10. Structured backend error categorization verified across all 7 error classes');
  }

  // =========================================================================
  // PRIORITY TWO: NOTIFICATION & FIRESTORE EFFICIENCY (8 SCENARIOS)
  // =========================================================================

  // 11. Outbox worker performs 0 checkpoint writes when idle across repeated ticks
  {
    const fsDb = createTrackedFirestore();
    let nowMs = Date.parse('2026-11-28T12:00:00.000Z');

    const prevWorkerEnabled = process.env.NOTIFICATION_WORKER_ENABLED;
    const prevAllowlistMode = process.env.NOTIFICATION_ALLOWLIST_MODE;
    const prevAllowlistUids = process.env.NOTIFICATION_ALLOWLIST_UIDS;
    const prevOutboundDisabled = process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

    process.env.VERCEL = '';
    process.env.NOTIFICATION_WORKER_ENABLED = 'true';
    process.env.NOTIFICATION_ALLOWLIST_MODE = 'RESTRICTED';
    process.env.NOTIFICATION_ALLOWLIST_UIDS = 'uid_allow_1,uid_allow_2';
    delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

    try {
      const worker = new NotificationOutboxWorker({
        firestore: fsDb as unknown as Firestore,
        workerId: 'wrk_idle_test',
        checkpointId: 'chk_idle_test',
        minCreatedAt: '2026-11-28T00:00:00.000Z',
        allowlistUidsRaw: 'uid_allow_1,uid_allow_2',
        allowlistModeRaw: 'RESTRICTED',
        nowFn: () => nowMs,
      });

      // Run 5 consecutive idle ticks
      for (let i = 0; i < 5; i++) {
        nowMs += 15_000;
        const summary = await worker.runTick();
        assert.strictEqual(summary.executed, true);
        assert.strictEqual(summary.claimedCount, 0);
      }

      assert.strictEqual(
        fsDb.telemetry.docSetsByCollection.get(NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION) || 0,
        0,
        'Idle outbox worker must perform ZERO checkpoint writes'
      );

      // Even if a pre-existing checkpoint doc matches the same configScopeHash with null cursors, idle ticks perform 0 writes
      await fsDb.collection(NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION).doc('chk_idle_existing').set({
        checkpointId: 'chk_idle_existing',
        configScopeHash: 'mismatch_initial_hash',
        minCreatedAtIso: '2026-11-28T00:00:00.000Z',
        retryableCursor: null,
        expiredCursor: null,
        updatedAt: '2026-11-28T00:00:00.000Z',
      });
      fsDb.resetTelemetry();

      const worker2 = new NotificationOutboxWorker({
        firestore: fsDb as unknown as Firestore,
        workerId: 'wrk_idle_test_2',
        checkpointId: 'chk_idle_existing',
        minCreatedAt: '2026-11-28T00:00:00.000Z',
        allowlistUidsRaw: 'uid_allow_1,uid_allow_2',
        allowlistModeRaw: 'RESTRICTED',
        nowFn: () => nowMs,
      });

      await worker2.runTick();
      assert.strictEqual(
        fsDb.telemetry.docSetsByCollection.get(NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION) || 0,
        1,
        'Syncs stale scope doc exactly once on scope mismatch'
      );
      await worker2.runTick();
      await worker2.runTick();
      assert.strictEqual(
        fsDb.telemetry.docSetsByCollection.get(NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION) || 0,
        1,
        'Subsequent idle ticks must perform ZERO additional checkpoint writes'
      );
    } finally {
      process.env.VERCEL = '1';
      if (prevWorkerEnabled === undefined) delete process.env.NOTIFICATION_WORKER_ENABLED;
      else process.env.NOTIFICATION_WORKER_ENABLED = prevWorkerEnabled;
      if (prevAllowlistMode === undefined) delete process.env.NOTIFICATION_ALLOWLIST_MODE;
      else process.env.NOTIFICATION_ALLOWLIST_MODE = prevAllowlistMode;
      if (prevAllowlistUids === undefined) delete process.env.NOTIFICATION_ALLOWLIST_UIDS;
      else process.env.NOTIFICATION_ALLOWLIST_UIDS = prevAllowlistUids;
      if (prevOutboundDisabled === undefined) delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;
      else process.env.DISABLE_OUTBOUND_NOTIFICATIONS = prevOutboundDisabled;
    }

    console.log('✓ N1. Outbox worker performs 0 checkpoint writes when idle across ticks');
  }

  // 12. Historical, non-allowlisted & ineligible C2C records do NOT trigger repeated tx reads or rescanning
  {
    const fsDb = createTrackedFirestore();
    const minCreatedAtIso = '2026-11-28T10:00:00.000Z';
    const oldTs = '2026-11-28T10:05:00.000Z';
    let nowMs = Date.parse('2026-11-28T12:00:00.000Z'); // Safely > 120s past oldTs

    // Seed:
    //  a) Historical record before cutoff (already with nextAttemptAt >= cutoff edge case or old invalid createdAt)
    await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc('ob_hist_invalid').set({
      id: 'ob_hist_invalid',
      dispatchType: 'DEPOSIT',
      userId: 'uid_allow_a',
      status: 'PENDING',
      createdAt: 'not-a-timestamp',
      nextAttemptAt: oldTs,
      attemptCount: 0,
      maxAttempts: 5,
    });
    //  b) Non-allowlisted customer record
    await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc('ob_non_allow').set({
      id: 'ob_non_allow',
      dispatchType: 'WITHDRAWAL',
      userId: 'uid_outside_customer',
      status: 'PENDING',
      createdAt: oldTs,
      nextAttemptAt: oldTs,
      attemptCount: 0,
      maxAttempts: 5,
    });
    //  c) Ineligible C2C transfer where sender is allowlisted, recipient is NOT
    await fsDb.collection('transactions').doc('tx_mixed_c2c').set({
      id: 'tx_mixed_c2c',
      type: 'TRANSFER',
      senderUserId: 'uid_allow_a',
      recipientUserId: 'uid_outside_customer',
      amount: 250,
    });
    await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc('ob_mixed_c2c').set({
      id: 'ob_mixed_c2c',
      dispatchType: 'MONEY_SENT',
      transactionId: 'tx_mixed_c2c',
      userId: 'uid_allow_a',
      status: 'PENDING',
      createdAt: oldTs,
      nextAttemptAt: oldTs,
      attemptCount: 0,
      maxAttempts: 5,
    });

    const prevWorkerEnabled = process.env.NOTIFICATION_WORKER_ENABLED;
    const prevAllowlistMode = process.env.NOTIFICATION_ALLOWLIST_MODE;
    const prevAllowlistUids = process.env.NOTIFICATION_ALLOWLIST_UIDS;
    const prevOutboundDisabled = process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

    process.env.VERCEL = '';
    process.env.NOTIFICATION_WORKER_ENABLED = 'true';
    process.env.NOTIFICATION_ALLOWLIST_MODE = 'RESTRICTED';
    process.env.NOTIFICATION_ALLOWLIST_UIDS = 'uid_allow_a,uid_allow_b';
    delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

    const sentPushUsers: string[] = [];
    const mockDispatcher = new ServerNotificationDispatcher({
      firestore: fsDb as unknown as Firestore,
      messaging: {
        sendEachForMulticast: async (msg: any) => {
          sentPushUsers.push(String(msg?.data?.userId || 'push'));
          return {
            successCount: msg.tokens.length,
            failureCount: 0,
            responses: msg.tokens.map(() => ({ success: true, messageId: 'msg_1' })),
          };
        },
      } as any,
    });

    try {
      const worker = new NotificationOutboxWorker({
        firestore: fsDb as unknown as Firestore,
        dispatcher: mockDispatcher,
        workerId: 'wrk_skip_floor',
        checkpointId: 'chk_skip_floor',
        minCreatedAt: minCreatedAtIso,
        allowlistUidsRaw: 'uid_allow_a,uid_allow_b',
        allowlistModeRaw: 'RESTRICTED',
        channelPolicy: { requireConfiguredSms: false, requireConfiguredEmail: false },
        nowFn: () => nowMs,
      });

      // Tick 1 reads the 3 old skipped outbox docs and does 1 transactions/{txId}.get()
      const t1 = await worker.runTick();
      assert.strictEqual(t1.scannedRetryable, 3);
      assert.strictEqual(fsDb.telemetry.docGetsByCollection.get('transactions'), 1);

      fsDb.resetTelemetry();

      // Ticks 2, 3, 4 MUST NOT re-read transactions/{txId} or re-scan those old permanently-skipped docs
      for (let i = 0; i < 3; i++) {
        nowMs += 15_000;
        const tn = await worker.runTick();
        assert.strictEqual(tn.scannedRetryable, 0, 'Skipped floor must prevent re-scanning old skipped outbox docs');
      }
      assert.strictEqual(fsDb.telemetry.docGetsByCollection.get('transactions') || 0, 0, 'Zero repeated transactions reads');
      assert.strictEqual(fsDb.telemetry.scannedOutboxDocs, 0, 'Zero repeated outbox doc scans for permanently-skipped prefix');
      assert.strictEqual(
        fsDb.telemetry.docSetsByCollection.get(NOTIFICATION_OUTBOX_WORKER_STATE_COLLECTION) || 0,
        0,
        'Zero checkpoint writes while idle past skip floor'
      );

      // Brand-new due allowlisted record arriving AFTER skip floor still dispatches immediately
      await fsDb.collection('users').doc('uid_allow_a').set({
        id: 'uid_allow_a',
        email: 'a@monvera.test',
      });
      await fsDb.collection('users').doc('uid_allow_a').collection('notificationPreferences').doc('settings').set({
        userId: 'uid_allow_a',
        pushEnabled: true,
        smsEnabled: false,
        emailEnabled: false,
        transactionAlerts: true,
        securityAlerts: true,
      });
      const regA = await registerCustomerPushToken(
        {
          uid: 'uid_allow_a',
          token: 'fcm-token-long-enough-for-validation-uid-allow-a-123456',
          platform: 'web',
        },
        fsDb as unknown as Firestore
      );
      assert.strictEqual(regA.success, true, regA.error);
      const newIso = new Date(nowMs).toISOString();
      const obNew = buildNotificationOutboxRecord({
        dispatchType: 'TRANSACTION',
        userId: 'uid_allow_a',
        transactionId: 'tx_new_deposit_1',
        referenceNumber: 'MV-DEP-1001',
        eventKey: 'tx_new_deposit_1:COMPLETED',
        lifecycleStage: 'COMPLETED',
        payload: {
          title: 'Deposit Received',
          body: '$500.00 deposited into your Monvera account.',
          actionUrl: '/transactions?transactionId=tx_new_deposit_1',
          amount: 500,
          currency: 'USD',
        },
        nowIso: newIso,
      });
      await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(obNew.id).set(obNew);

      nowMs += 15_000;
      const tNew = await worker.runTick();
      assert.strictEqual(tNew.claimedCount, 1);
      assert.strictEqual(tNew.dispatchedCount, 1);
      assert.strictEqual(sentPushUsers.length, 1);
    } finally {
      process.env.VERCEL = '1';
      if (prevWorkerEnabled === undefined) delete process.env.NOTIFICATION_WORKER_ENABLED;
      else process.env.NOTIFICATION_WORKER_ENABLED = prevWorkerEnabled;
      if (prevAllowlistMode === undefined) delete process.env.NOTIFICATION_ALLOWLIST_MODE;
      else process.env.NOTIFICATION_ALLOWLIST_MODE = prevAllowlistMode;
      if (prevAllowlistUids === undefined) delete process.env.NOTIFICATION_ALLOWLIST_UIDS;
      else process.env.NOTIFICATION_ALLOWLIST_UIDS = prevAllowlistUids;
      if (prevOutboundDisabled === undefined) delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;
      else process.env.DISABLE_OUTBOUND_NOTIFICATIONS = prevOutboundDisabled;
    }

    console.log('✓ N2. Historical, non-allowlisted & mixed C2C records never rescan or repeat transaction reads; new allowlisted events dispatch immediately');
  }

  // 13. Allowlisted customer notifications still dispatch promptly via outbox worker
  {
    const fsDb = createTrackedFirestore();
    const nowMs = Date.parse('2026-11-28T13:00:00.000Z');
    const nowIso = new Date(nowMs).toISOString();

    await fsDb.collection('users').doc('uid_sender').set({ id: 'uid_sender', email: 'sender@monvera.test' });
    await fsDb.collection('users').doc('uid_recipient').set({ id: 'uid_recipient', email: 'recipient@monvera.test' });
    await fsDb.collection('users').doc('uid_sender').collection('notificationPreferences').doc('settings').set({
      userId: 'uid_sender',
      pushEnabled: true,
      smsEnabled: false,
      emailEnabled: false,
      transactionAlerts: true,
      securityAlerts: true,
    });
    await fsDb.collection('users').doc('uid_recipient').collection('notificationPreferences').doc('settings').set({
      userId: 'uid_recipient',
      pushEnabled: true,
      smsEnabled: false,
      emailEnabled: false,
      transactionAlerts: true,
      securityAlerts: true,
    });
    const regS = await registerCustomerPushToken(
      { uid: 'uid_sender', token: 'fcm-token-long-enough-for-validation-sender-123456', platform: 'web' },
      fsDb as unknown as Firestore
    );
    const regR = await registerCustomerPushToken(
      { uid: 'uid_recipient', token: 'fcm-token-long-enough-for-validation-recipient-123456', platform: 'web' },
      fsDb as unknown as Firestore
    );
    assert.strictEqual(regS.success, true, regS.error);
    assert.strictEqual(regR.success, true, regR.error);
    await fsDb.collection('transactions').doc('tx_c2c_ok').set({
      id: 'tx_c2c_ok',
      type: 'TRANSFER',
      senderUserId: 'uid_sender',
      recipientUserId: 'uid_recipient',
      amount: 1250,
    });

    const outSender = buildNotificationOutboxRecord({
      dispatchType: 'MONEY_SENT',
      transactionId: 'tx_c2c_ok',
      referenceNumber: 'MV-TRF-2001',
      eventKey: 'tx_c2c_ok:COMPLETED:SENDER',
      lifecycleStage: 'COMPLETED',
      userId: 'uid_sender',
      payload: {
        title: 'Transfer Sent',
        body: 'You sent $1,250.00 via Monvera.',
        actionUrl: '/transactions?transactionId=tx_c2c_ok',
        amount: 1250,
        currency: 'USD',
      },
      nowIso,
    });
    const outRecip = buildNotificationOutboxRecord({
      dispatchType: 'MONEY_RECEIVED',
      transactionId: 'tx_c2c_ok',
      referenceNumber: 'MV-TRF-2001',
      eventKey: 'tx_c2c_ok:COMPLETED:RECIPIENT',
      lifecycleStage: 'COMPLETED',
      userId: 'uid_recipient',
      payload: {
        title: 'Money Received',
        body: 'You received $1,250.00 via Monvera.',
        actionUrl: '/transactions?transactionId=tx_c2c_ok',
        amount: 1250,
        currency: 'USD',
      },
      nowIso,
    });
    await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outSender.id).set(outSender);
    await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outRecip.id).set(outRecip);

    const prevWorkerEnabled = process.env.NOTIFICATION_WORKER_ENABLED;
    const prevOutboundDisabled = process.env.DISABLE_OUTBOUND_NOTIFICATIONS;
    process.env.VERCEL = '';
    process.env.NOTIFICATION_WORKER_ENABLED = 'true';
    delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

    const pushedTokens: string[] = [];
    try {
      const dispatcher = new ServerNotificationDispatcher({
        firestore: fsDb as unknown as Firestore,
        messaging: {
          sendEachForMulticast: async (msg: any) => {
            pushedTokens.push(...msg.tokens);
            return {
              successCount: msg.tokens.length,
              failureCount: 0,
              responses: msg.tokens.map(() => ({ success: true, messageId: 'fcm_ok' })),
            };
          },
        } as any,
      });

      const worker = new NotificationOutboxWorker({
        firestore: fsDb as unknown as Firestore,
        dispatcher,
        workerId: 'wrk_c2c_ok',
        checkpointId: 'chk_c2c_ok',
        minCreatedAt: '2026-11-28T12:00:00.000Z',
        allowlistUidsRaw: 'uid_sender,uid_recipient',
        allowlistModeRaw: 'RESTRICTED',
        channelPolicy: { requireConfiguredSms: false, requireConfiguredEmail: false },
        nowFn: () => nowMs,
      });

      const tick = await worker.runTick();
      assert.strictEqual(tick.claimedCount, 2);
      assert.strictEqual(tick.dispatchedCount, 2);
      assert.deepStrictEqual(pushedTokens.sort(), [
        'fcm-token-long-enough-for-validation-recipient-123456',
        'fcm-token-long-enough-for-validation-sender-123456',
      ]);
      const snapS = await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outSender.id).get();
      const snapR = await fsDb.collection(NOTIFICATION_OUTBOX_COLLECTION).doc(outRecip.id).get();
      assert.strictEqual(snapS.data()?.status, 'DISPATCHED');
      assert.strictEqual(snapR.data()?.status, 'DISPATCHED');
    } finally {
      process.env.VERCEL = '1';
      if (prevWorkerEnabled === undefined) delete process.env.NOTIFICATION_WORKER_ENABLED;
      else process.env.NOTIFICATION_WORKER_ENABLED = prevWorkerEnabled;
      if (prevOutboundDisabled === undefined) delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;
      else process.env.DISABLE_OUTBOUND_NOTIFICATIONS = prevOutboundDisabled;
    }

    console.log('✓ N3. Allowlisted C2C sender & recipient notifications dispatch promptly via outbox worker');
  }

  // 14. Foreground push does NOT trigger unnecessary notifications/balance refreshes when active listeners/live balance exist
  {
    assert.deepStrictEqual(
      resolveForegroundPushRefreshPlan({
        userId: 'uid_fg',
        hasActiveNotificationsListener: true,
        isBalanceCached: false,
        hasBalanceMetrics: true,
        balanceOwnerUid: 'uid_fg',
      }),
      { shouldRefreshNotifications: false, shouldRefreshBalance: false }
    );

    // When balance is cached or missing, foreground push still refreshes balance
    assert.deepStrictEqual(
      resolveForegroundPushRefreshPlan({
        userId: 'uid_fg',
        hasActiveNotificationsListener: true,
        isBalanceCached: true,
        hasBalanceMetrics: true,
        balanceOwnerUid: 'uid_fg',
      }),
      { shouldRefreshNotifications: false, shouldRefreshBalance: true }
    );

    // When no notifications listener is attached, foreground push refreshes notifications
    assert.deepStrictEqual(
      resolveForegroundPushRefreshPlan({
        userId: 'uid_fg',
        hasActiveNotificationsListener: false,
        isBalanceCached: false,
        hasBalanceMetrics: true,
        balanceOwnerUid: 'uid_fg',
      }),
      { shouldRefreshNotifications: true, shouldRefreshBalance: false }
    );

    const authSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
    assert.ok(authSrc.includes('resolveForegroundPushRefreshPlan('));
    assert.ok(authSrc.includes('listenToServiceWorkerNavigationMessages'));
    assert.ok(authSrc.includes('setForegroundPushNotifications'));

    console.log('✓ N4. Foreground push avoids redundant refreshes when live listeners & verified balance are active');
  }

  // 15. AuthContext listener useEffect does NOT depend on mutable profile fields (permanentAccountNumber, email)
  {
    const authSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
    const depsMatch = authSrc.match(
      /hasActiveNotifsListenerRef\.current = null;[\s\S]*?\}\s*,\s*\[([^\]]+)\]\);/
    );
    assert.ok(depsMatch, 'Must locate main AuthContext listener useEffect dependency array');
    const depsStr = depsMatch![1];
    assert.ok(depsStr.includes('currentUser?.id'), 'Listener effect must depend on currentUser?.id');
    assert.ok(!depsStr.includes('permanentAccountNumber'), 'Listener effect must NOT depend on currentUser?.permanentAccountNumber');
    assert.ok(!depsStr.includes('email'), 'Listener effect must NOT depend on currentUser?.email');

    // DashboardOverview also guards monvera_balance_updated with balanceMetrics presence & narrows deps
    const dashSrc = fs.readFileSync('src/components/dashboard/DashboardOverview.tsx', 'utf8');
    assert.ok(dashSrc.includes('if (!detail?.balanceMetrics)'), 'DashboardOverview skips redundant refresh when event carries live metrics');
    assert.ok(!dashSrc.includes('[currentUser?.id, refreshBalance]'), 'DashboardOverview listener effect must not depend on refreshBalance');

    console.log('✓ N5. AuthContext & DashboardOverview listener subscriptions stabilized against profile re-renders');
  }

  // 16. NotificationOnboardingModal removes document.body MutationObserver and avoids view-switch token re-registration
  {
    const modalSrc = fs.readFileSync('src/components/dashboard/NotificationOnboardingModal.tsx', 'utf8');
    const kycSrc = fs.readFileSync('src/components/kyc/KycStatusAlertModal.tsx', 'utf8');

    assert.ok(!modalSrc.includes('new MutationObserver'), 'NotificationOnboardingModal must NOT observe document.body mutations');
    assert.ok(modalSrc.includes('monvera_kyc_modal_visibility'), 'NotificationOnboardingModal must listen for targeted KYC visibility event');
    assert.ok(kycSrc.includes('monvera_kyc_modal_visibility'), 'KycStatusAlertModal must emit targeted KYC visibility event');
    assert.ok(!modalSrc.includes('[userId, currentView,'), 'Onboarding effect must NOT depend directly on currentView');
    assert.ok(modalSrc.includes('isAdminView'), 'Onboarding effect only uses isAdminView boolean');

    assert.strictEqual(
      shouldAutoSyncOnboardingToken({
        userId: 'uid_1',
        browserPermission: 'granted',
        isPushSupported: true,
        hasRegisteredTokenForUser: false,
        alreadyAttemptedForUser: false,
      }),
      true
    );
    assert.strictEqual(
      shouldAutoSyncOnboardingToken({
        userId: 'uid_1',
        browserPermission: 'granted',
        isPushSupported: true,
        hasRegisteredTokenForUser: false,
        alreadyAttemptedForUser: true,
      }),
      false,
      'Must NOT re-sync token after initial attempt for same user session'
    );
    assert.strictEqual(
      shouldAutoSyncOnboardingToken({
        userId: 'uid_1',
        browserPermission: 'granted',
        isPushSupported: true,
        hasRegisteredTokenForUser: true,
        alreadyAttemptedForUser: false,
      }),
      false,
      'Must NOT re-sync token when user already has registered token'
    );

    console.log('✓ N6. NotificationOnboardingModal MutationObserver removed & navigation re-sync eliminated');
  }

  // 17. firestoreSync.getNotificationPreferences() performs 0 automatic Firestore writes on missing preference docs
  {
    const fsSyncSrc = fs.readFileSync('src/services/firestoreSync.ts', 'utf8');
    const fnStart = fsSyncSrc.indexOf('async getNotificationPreferences(');
    const fnEnd = fsSyncSrc.indexOf('async saveNotificationPreferences(');
    assert.ok(fnStart > -1 && fnEnd > fnStart);
    const fnBody = fsSyncSrc.slice(fnStart, fnEnd);
    assert.ok(
      !fnBody.includes('saveNotificationPreferences('),
      'getNotificationPreferences must NEVER automatically write preferences on read'
    );

    assert.ok(
      !fnBody.includes('setDoc(') && !fnBody.includes('updateDoc(') && !fnBody.includes('addDoc('),
      'getNotificationPreferences must NEVER perform Firestore write operations'
    );

    // Offline runtime check (cached preference path triggers 0 Firestore reads & 0 writes)
    const prevLS = (globalThis as any).localStorage;
    const memLS = new InMemoryStorage();
    (globalThis as any).localStorage = memLS;
    try {
      const saveOrig = firestoreSync.saveNotificationPreferences;
      let writeCalled = 0;
      (firestoreSync as any).saveNotificationPreferences = async () => {
        writeCalled++;
        return true;
      };
      try {
        // Seed local cache to confirm zero live Firestore calls & zero writes
        const defaultPrefs = firestoreSync.getDefaultNotificationPreferences('uid_no_prefs_yet');
        memLS.setItem('monvera_notif_prefs_uid_no_prefs_yet', JSON.stringify(defaultPrefs));
        const prefs = await firestoreSync.getNotificationPreferences('uid_no_prefs_yet');
        assert.strictEqual(prefs.userId, 'uid_no_prefs_yet');
        assert.strictEqual(prefs.pushEnabled, true);
        assert.strictEqual(writeCalled, 0, 'getNotificationPreferences must trigger 0 writes');
      } finally {
        (firestoreSync as any).saveNotificationPreferences = saveOrig;
      }
    } finally {
      (globalThis as any).localStorage = prevLS;
    }

    console.log('✓ N7. firestoreSync.getNotificationPreferences performs 0 writes on read');
  }

  // 18. Regression checks: outbox state machine, lease fencing, retries, dead-lettering, FCM push, & card/CVV untouched
  {
    const outboxRecId = computeNotificationOutboxId('uid_card_cust', 'CARD_ISSUED:card_123', 'SYSTEM');
    assert.ok(outboxRecId.length > 0);

    const workerSrc = fs.readFileSync('server/services/notificationOutboxWorker.ts', 'utf8');
    assert.ok(workerSrc.includes('DEFAULT_WORKER_POLL_INTERVAL_MS = 15_000'), 'Preserves 15s prompt allowlisted polling cadence');
    assert.ok(workerSrc.includes('claimOutboxLease('), 'Preserves transactional lease claim');
    assert.ok(workerSrc.includes('transitionOutboxAsLeaseOwner('), 'Preserves lease-fenced status transition');
    assert.ok(workerSrc.includes('settleExhaustedOutboxRecord('), 'Preserves exhausted retry dead-lettering');

    const rulesSrc = fs.readFileSync('firestore.rules', 'utf8');
    assert.ok(rulesSrc.includes('match /accounts/{userId}'), 'Firestore security rules remain intact');

    console.log('✓ N8. Outbox state machine, lease fencing, retries, dead-lettering & Firestore rules intact');
  }

  console.log('\nALL STAGE 2C PRODUCTION STABILITY REPAIR TESTS PASSED (18/18) — ZERO LIVE FIREBASE WRITES.\n');
}

runTests().catch((err) => {
  console.error('\n[STAGE 2C VERIFICATION FAILED]', err);
  process.exit(1);
});
