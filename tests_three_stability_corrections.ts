/**
 * MONVERA — THREE TARGETED STABILITY CORRECTIONS VERIFICATION SUITE
 *
 * Covers all 12 targeted verification scenarios:
 *  1. Healthy subscribeToAllChatMessages() does NOT run unconditional 12s polling and cleans up cleanly.
 *  2. Unavailable/errored subscribeToAllChatMessages() uses visibility-aware fallback polling without duplicates and cleans up cleanly.
 *  3. Normal customer session AuthContext.fetchUsers / fetchAdminUsersIfAuthorized NEVER queries firestoreSync.getAllUsers().
 *  4. Verified authorized admin session preserves customer-list fetching cleanly.
 *  5. registerUser() sets isHydratingSessionRef BEFORE createUserWithEmailAndPassword, releases in finally on success & failure, and hydrates session cleanly.
 *  6. api.register() sends Firebase Bearer auth and surfaces network/non-JSON/HTTP errors cleanly (never fakes success).
 *  7. Backend POST /api/auth/register enforces verified auth, binds strictly to req.auth.uid, and creates Firestore accounts/{userId} + users/{userId}.
 *  8. Backend POST /api/auth/register fails explicitly (503/500) when Firestore provisioning fails (never returns 200 success).
 *  9. Backend POST /api/auth/register retries for same user are idempotent and never overwrite existing balances.
 * 10. Cache-less customer (balanceMetrics === null) receives bounded 15s->30s->60s->120s reconnect backoff on transient errors and recovers cleanly.
 * 11. AUTH_FAILURE / PERMISSION_FAILURE never auto-retry; ACCOUNT_NOT_FOUND retries bounded max 3 times then stops cleanly.
 * 12. DashboardOverview displays safe user-facing balanceSyncError guidance (no internals leaked), keeps Retry Sync, and preserves existing cached/funded behavior.
 */

import assert from 'assert';
import fs from 'fs';
import http from 'http';

type DocMap = Map<string, Record<string, any>>;

class MockDocRef {
  constructor(private store: Map<string, DocMap>, public readonly colName: string, public readonly docId: string) {}
  async get() {
    if ((this.store as any).__failReadCollections?.has(this.colName)) {
      throw (this.store as any).__failReadError || Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    }
    const data = this.store.get(this.colName)?.get(this.docId);
    return {
      id: this.docId,
      exists: data !== undefined,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }
  async create(payload: Record<string, any>) {
    if ((this.store as any).__failWriteCollections?.has(this.colName)) {
      throw (this.store as any).__failWriteError || Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    }
    if (!this.store.has(this.colName)) this.store.set(this.colName, new Map());
    const col = this.store.get(this.colName)!;
    if (col.has(this.docId)) {
      throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
    }
    col.set(this.docId, structuredClone(payload));
  }
  async set(payload: Record<string, any>, opts?: { merge?: boolean }) {
    if ((this.store as any).__failWriteCollections?.has(this.colName)) {
      throw (this.store as any).__failWriteError || Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' });
    }
    if (!this.store.has(this.colName)) this.store.set(this.colName, new Map());
    const col = this.store.get(this.colName)!;
    const prev = col.get(this.docId);
    const next = opts?.merge && prev ? { ...structuredClone(prev), ...structuredClone(payload) } : structuredClone(payload);
    col.set(this.docId, next);
  }
}

class MockFirestore {
  public store = new Map<string, DocMap>();
  constructor() {
    (this.store as any).__failReadCollections = new Set<string>();
    (this.store as any).__failWriteCollections = new Set<string>();
  }
  failWrites(colName: string, err: Error) {
    (this.store as any).__failWriteCollections.add(colName);
    (this.store as any).__failWriteError = err;
  }
  clearFailures() {
    (this.store as any).__failReadCollections.clear();
    (this.store as any).__failWriteCollections.clear();
  }
  collection(name: string) {
    return {
      doc: (id: string) => new MockDocRef(this.store, name, id),
    };
  }
}

function createMockRes() {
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

function makeResponse(status: number, bodyText: string, contentType = 'application/json'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: {
      get: (k: string) => (k.toLowerCase() === 'content-type' ? contentType : null),
    },
    text: async () => bodyText,
    json: async () => JSON.parse(bodyText),
  } as unknown as Response;
}

async function runTests() {
  process.env.VERCEL = '1';

  const { firestoreSync } = await import('./src/services/firestoreSync');
  const { api } = await import('./src/services/api');
  const {
    fetchAdminUsersIfAuthorized,
    getBalanceReconnectPolicy,
    MAX_ACCOUNT_NOT_FOUND_RETRIES,
  } = await import('./src/context/AuthContext');
  const { formatSafeBalanceSyncBannerMessage } = await import('./src/components/dashboard/DashboardOverview');
  const { app, handleAuthRegister, handleGetAccountBalance } = await import('./server');
  const { db } = await import('./server/db');

  console.log('\n=== MONVERA THREE TARGETED STABILITY CORRECTIONS TEST SUITE ===\n');

  // Preserve & restore minimal globals safely for DOM visibility simulation
  const origWindow = (globalThis as any).window;
  const origDocument = (globalThis as any).document;
  const origLocalStorage = (globalThis as any).localStorage;

  try {
    // -----------------------------------------------------------------------
    // Setup controllable timer + visibility harness
    // -----------------------------------------------------------------------
    const memStorage = new Map<string, string>();
    (globalThis as any).localStorage = {
      get length() {
        return memStorage.size;
      },
      key: (i: number) => Array.from(memStorage.keys())[i] ?? null,
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => memStorage.set(k, String(v)),
      removeItem: (k: string) => memStorage.delete(k),
    };

    const windowListeners = new Map<string, Set<Function>>();
    const docListeners = new Map<string, Set<Function>>();
    const activeIntervals = new Map<number, { fn: Function; ms: number }>();
    let nextTimerId = 1;
    let currentVisibility: 'visible' | 'hidden' = 'visible';

    (globalThis as any).window = {
      addEventListener: (evt: string, cb: Function) => {
        if (!windowListeners.has(evt)) windowListeners.set(evt, new Set());
        windowListeners.get(evt)!.add(cb);
      },
      removeEventListener: (evt: string, cb: Function) => {
        windowListeners.get(evt)?.delete(cb);
      },
      setInterval: (fn: Function, ms: number) => {
        const id = nextTimerId++;
        activeIntervals.set(id, { fn, ms });
        return id;
      },
      clearInterval: (id: number) => {
        activeIntervals.delete(id);
      },
    };
    (globalThis as any).document = {
      get visibilityState() {
        return currentVisibility;
      },
      addEventListener: (evt: string, cb: Function) => {
        if (!docListeners.has(evt)) docListeners.set(evt, new Set());
        docListeners.get(evt)!.add(cb);
      },
      removeEventListener: (evt: string, cb: Function) => {
        docListeners.get(evt)?.delete(cb);
      },
    };

    const emitVisibility = (state: 'visible' | 'hidden') => {
      currentVisibility = state;
      for (const cb of docListeners.get('visibilitychange') || []) {
        cb();
      }
    };

    // -----------------------------------------------------------------------
    // 1. Healthy subscribeToAllChatMessages() performs ZERO polling & cleans up
    // -----------------------------------------------------------------------
    {
      let backendPollCount = 0;
      let firestoreUnsubCount = 0;
      let capturedOnNext: ((snap: any) => void) | null = null;
      const updates: any[][] = [];

      const unsub = firestoreSync.subscribeToAllChatMessages(
        (msgs) => updates.push(msgs),
        () => assert.fail('Healthy listener must not report error'),
        {
          firestoreDb: { collection: () => ({}) },
          onSnapshotFn: (_ref: any, onNext: any) => {
            capturedOnNext = onNext;
            return () => {
              firestoreUnsubCount++;
            };
          },
          fetchBackendMessagesFn: async () => {
            backendPollCount++;
            return [];
          },
        }
      );

      assert.strictEqual(backendPollCount, 0, 'Healthy listener must NOT fetch /api/support/messages on mount');
      assert.strictEqual(activeIntervals.size, 0, 'Healthy listener must NOT register any 12s setInterval timer');

      capturedOnNext!({
        forEach: (cb: any) =>
          cb({
            id: 'msg_1',
            data: () => ({
              id: 'msg_1',
              userId: 'cust_1',
              sender: 'user',
              text: 'Hello',
              timestamp: '2026-11-30T10:00:00.000Z',
              status: 'sent',
            }),
          }),
      });
      assert.strictEqual(backendPollCount, 0);
      assert.strictEqual(activeIntervals.size, 0);
      assert.strictEqual(updates[updates.length - 1].length, 1);

      unsub();
      assert.strictEqual(firestoreUnsubCount, 1, 'Unsubscribe must tear down Firestore listener');
      assert.strictEqual(activeIntervals.size, 0);
      assert.strictEqual(docListeners.get('visibilitychange')?.size || 0, 0, 'Must clean up visibility listener');
      assert.strictEqual(windowListeners.get('storage')?.size || 0, 0, 'Must clean up storage listener');
      console.log('✓ 1. Healthy subscribeToAllChatMessages() skips polling & cleans up listeners');
    }

    // -----------------------------------------------------------------------
    // 2. Fallback polling activates on error/unavailable, obeys visibilityState, deduplicates & cleans up
    // -----------------------------------------------------------------------
    {
      let backendPollCount = 0;
      let capturedOnNext: ((snap: any) => void) | null = null;
      let capturedOnErr: ((err: any) => void) | null = null;
      const errors: string[] = [];

      const unsub = firestoreSync.subscribeToAllChatMessages(
        () => {},
        (msg) => errors.push(msg),
        {
          firestoreDb: { collection: () => ({}) },
          onSnapshotFn: (_ref: any, onNext: any, onErr: any) => {
            capturedOnNext = onNext;
            capturedOnErr = onErr;
            return () => {};
          },
          fetchBackendMessagesFn: async () => {
            backendPollCount++;
            return [];
          },
        }
      );

      // Trigger Firestore listener failure twice -> only ONE interval must exist
      capturedOnErr!(new Error('quota'));
      capturedOnErr!(new Error('quota'));
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(activeIntervals.size, 1, 'Duplicate fallback intervals must never be created');
      assert.strictEqual(backendPollCount, 1);
      assert.ok(errors.length >= 1);

      // While hidden -> interval tick must pause polling
      emitVisibility('hidden');
      const intervalEntry = Array.from(activeIntervals.values())[0];
      intervalEntry.fn();
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(backendPollCount, 1, 'Fallback polling must pause while tab is hidden');

      // When tab becomes visible -> resumes cleanly
      emitVisibility('visible');
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(backendPollCount, 2, 'Fallback polling must resume cleanly when visible');

      // Healthy snapshot later recovers -> stops fallback interval
      capturedOnNext!({ forEach: () => {} });
      assert.strictEqual(activeIntervals.size, 0, 'Recovered snapshot must stop fallback polling');

      unsub();
      assert.strictEqual(activeIntervals.size, 0);
      assert.strictEqual(docListeners.get('visibilitychange')?.size || 0, 0);
      console.log('✓ 2. Error fallback polling pauses when hidden, resumes when visible, deduplicates & cleans up');
    }

    // -----------------------------------------------------------------------
    // 3. Normal customer session NEVER calls firestoreSync.getAllUsers()
    // -----------------------------------------------------------------------
    {
      let firestoreListCalled = 0;
      let adminApiCalled = 0;

      // Case A: Authenticated customer without admin token
      const resCustomer = await fetchAdminUsersIfAuthorized({
        hasAuthUser: true,
        hasAdminSessionToken: false,
        verifyAdminSession: async () => ({ isAdmin: false }),
        getUsersApi: async () => {
          adminApiCalled++;
          return { users: [] };
        },
        getAllUsersFirestore: async () => {
          firestoreListCalled++;
          return [{ id: 'leak' } as any];
        },
      });
      assert.strictEqual(resCustomer, null);
      assert.strictEqual(adminApiCalled, 0);
      assert.strictEqual(firestoreListCalled, 0, 'Customer session must NEVER call getAllUsers()');

      // Case B: Authenticated customer with stale/invalid admin token rejected by backend
      const resRejected = await fetchAdminUsersIfAuthorized({
        hasAuthUser: true,
        hasAdminSessionToken: true,
        verifyAdminSession: async () => ({ isAdmin: false }),
        getUsersApi: async () => {
          adminApiCalled++;
          return { users: [] };
        },
        getAllUsersFirestore: async () => {
          firestoreListCalled++;
          return [{ id: 'leak' } as any];
        },
      });
      assert.strictEqual(resRejected, null);
      assert.strictEqual(firestoreListCalled, 0, 'Non-admin verification must NEVER fall back to getAllUsers()');
      console.log('✓ 3. Customer session never queries or falls back to firestoreSync.getAllUsers()');
    }

    // -----------------------------------------------------------------------
    // 4. Verified authorized admin preserves customer-list functionality
    // -----------------------------------------------------------------------
    {
      const adminUsers = await fetchAdminUsersIfAuthorized({
        hasAuthUser: true,
        hasAdminSessionToken: true,
        verifyAdminSession: async () => ({ isAdmin: true }),
        getUsersApi: async () => ({ users: [{ id: 'cust_1', email: 'c1@test.com' } as any] }),
        getAllUsersFirestore: async () => [],
      });
      assert.strictEqual(adminUsers?.length, 1);
      assert.strictEqual(adminUsers?.[0].id, 'cust_1');
      console.log('✓ 4. Verified authorized admin retains customer-list functionality');
    }

    // -----------------------------------------------------------------------
    // 5. registerUser() hydration race guard & session completion guarantees
    // -----------------------------------------------------------------------
    {
      const authCtxSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
      const regStart = authCtxSrc.indexOf('const registerUser = async');
      const regEnd = authCtxSrc.indexOf('const markAllNotificationsAsRead', regStart);
      const regBlock = authCtxSrc.slice(regStart, regEnd);

      const guardIdx = regBlock.indexOf('isHydratingSessionRef.current = activeHydrationGuard');
      const createAuthIdx = regBlock.indexOf('createUserWithEmailAndPassword(');
      const finallyIdx = regBlock.indexOf('} finally {');
      assert.ok(guardIdx > 0 && createAuthIdx > guardIdx, 'isHydratingSessionRef must be set BEFORE createUserWithEmailAndPassword');
      assert.ok(finallyIdx > createAuthIdx && regBlock.slice(finallyIdx).includes('isHydratingSessionRef.current = null'), 'Guard must release in finally');
      assert.ok(regBlock.includes('if (!serverRes.success)'), 'registerUser must halt cleanly if backend provisioning fails');
      assert.ok(
        regBlock.includes('applyLiveBalanceMetrics(uid, serverRes.balanceMetrics)') &&
          regBlock.includes('resolveLiveOrCachedBalance('),
        'registerUser must explicitly hydrate live balances without waiting on a skipped auth event'
      );
      assert.ok(!regBlock.includes('await fetchUsers()'), 'Customer signup must not call admin fetchUsers()');
      console.log('✓ 5. registerUser() sets pre-auth race guard, releases in finally, fails cleanly & hydrates session');
    }

    // -----------------------------------------------------------------------
    // 6. api.register() sends Firebase Bearer auth & never turns errors/HTML/network throws into success
    // -----------------------------------------------------------------------
    {
      let seenAuthHeader = '';
      const networkFail = await api.register(
        { firstName: 'Jane', lastName: 'Doe', email: 'jane@monvera.test' },
        {
          getAuthHeadersFn: async () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer token_123' }),
          fetchFn: async (_ep, init) => {
            seenAuthHeader = (init?.headers as any)?.Authorization || '';
            throw new TypeError('Failed to fetch');
          },
        }
      );
      assert.strictEqual(seenAuthHeader, 'Bearer token_123');
      assert.strictEqual(networkFail.success, false, 'Network throw must return success: false');
      assert.ok(networkFail.error && networkFail.error.length > 0);

      const htmlFail = await api.register(
        { firstName: 'Jane', lastName: 'Doe', email: 'jane@monvera.test' },
        {
          getAuthHeadersFn: async () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer token_123' }),
          fetchFn: async () => makeResponse(200, '<!doctype html><html><body>SPA</body></html>', 'text/html'),
        }
      );
      assert.strictEqual(htmlFail.success, false, 'Non-JSON HTML response must return success: false');

      const server503 = await api.register(
        { firstName: 'Jane', lastName: 'Doe', email: 'jane@monvera.test' },
        {
          getAuthHeadersFn: async () => ({ 'Content-Type': 'application/json', Authorization: 'Bearer token_123' }),
          fetchFn: async () => makeResponse(503, JSON.stringify({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore down' })),
        }
      );
      assert.strictEqual(server503.success, false);
      assert.strictEqual(server503.code, 'FIRESTORE_UNAVAILABLE');
      console.log('✓ 6. api.register() attaches Bearer auth and surfaces network, HTML, and 5xx errors honestly');
    }

    // -----------------------------------------------------------------------
    // 7, 8, 9. Backend /api/auth/register auth, UID binding, Firestore failure & idempotency
    // -----------------------------------------------------------------------
    {
      // 7a. Loopback unauthenticated request is rejected (401 or 503 if Admin unconfigured)
      const srv = http.createServer(app);
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const port = (srv.address() as any).port;
      try {
        const unauthRes = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ firstName: 'A', lastName: 'B', email: 'a@b.test' }),
        });
        assert.ok(unauthRes.status === 401 || unauthRes.status === 503, `Expected 401/503 unauthenticated, got ${unauthRes.status}`);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // 7b. Mismatched caller-supplied uid rejected with 403 FORBIDDEN
      const mockFs = new MockFirestore();
      const spoofRes = createMockRes();
      await handleAuthRegister(
        {
          auth: { uid: 'uid_real', email: 'real@monvera.test' },
          body: { uid: 'uid_victim', firstName: 'Real', lastName: 'User', email: 'real@monvera.test' },
        } as any,
        spoofRes,
        { firestore: mockFs as any }
      );
      assert.strictEqual(spoofRes.statusCode, 403);
      assert.strictEqual(spoofRes.body.success, false);

      // 7c. Missing Firebase Admin config fails closed with 503
      const noAdminRes = createMockRes();
      await handleAuthRegister(
        {
          auth: { uid: 'uid_no_admin', email: 'noadmin@monvera.test' },
          body: { firstName: 'Real', lastName: 'User', email: 'noadmin@monvera.test' },
        } as any,
        noAdminRes,
        { isFirebaseAdminConfiguredFn: () => false }
      );
      assert.strictEqual(noAdminRes.statusCode, 503);
      assert.strictEqual(noAdminRes.body.success, false);

      // 8. Firestore accounts/{uid} write failure returns 503 (never 200 success)
      mockFs.failWrites('accounts', Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' }));
      const fsFailRes = createMockRes();
      await handleAuthRegister(
        {
          auth: { uid: 'uid_fs_fail', email: 'fsfail@monvera.test' },
          body: { uid: 'uid_fs_fail', firstName: 'Fail', lastName: 'Test', email: 'fsfail@monvera.test' },
        } as any,
        fsFailRes,
        { firestore: mockFs as any }
      );
      assert.strictEqual(fsFailRes.statusCode, 503);
      assert.strictEqual(fsFailRes.body.success, false);
      assert.strictEqual(fsFailRes.body.code, 'FIRESTORE_UNAVAILABLE');
      mockFs.clearFailures();

      // 7d. Valid registration creates Firestore accounts/{uid} and users/{uid} and /api/accounts/balance succeeds immediately
      db.users.delete('uid_fresh_cust');
      const okRes = createMockRes();
      await handleAuthRegister(
        {
          auth: { uid: 'uid_fresh_cust', email: 'fresh@monvera.test' },
          body: { uid: 'uid_fresh_cust', firstName: 'Fresh', lastName: 'Customer', email: 'fresh@monvera.test' },
        } as any,
        okRes,
        { firestore: mockFs as any }
      );
      assert.strictEqual(okRes.statusCode, 200);
      assert.strictEqual(okRes.body.success, true);
      assert.strictEqual(okRes.body.balanceMetrics.totalBalance, 0);
      assert.ok(mockFs.store.get('accounts')?.has('uid_fresh_cust'), 'Firestore accounts/{uid} must exist');
      assert.ok(mockFs.store.get('users')?.has('uid_fresh_cust'), 'Firestore users/{uid} must exist');

      const balRes = createMockRes();
      await handleGetAccountBalance(
        { auth: { uid: 'uid_fresh_cust' }, query: {} } as any,
        balRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(balRes.statusCode, 200);
      assert.strictEqual(balRes.body.totalBalance, 0);

      // 9. Funded account + retry registration is idempotent and NEVER resets/overwrites existing balances
      const fundedAcc = mockFs.store.get('accounts')!.get('uid_fresh_cust')!;
      const origAccNum = fundedAcc.permanentAccountNumber;
      fundedAcc.checkingBalance = 15000;
      fundedAcc.availableBalance = 15000;
      fundedAcc.totalBalance = 15000;
      fundedAcc.accounts[0].balance = 15000;
      fundedAcc.accounts[0].availableBalance = 15000;

      const retryRes = createMockRes();
      await handleAuthRegister(
        {
          auth: { uid: 'uid_fresh_cust', email: 'fresh@monvera.test' },
          body: { uid: 'uid_fresh_cust', firstName: 'Fresh', lastName: 'Customer', email: 'fresh@monvera.test', permanentAccountNumber: '1099999999' },
        } as any,
        retryRes,
        { firestore: mockFs as any }
      );
      assert.strictEqual(retryRes.statusCode, 200);
      assert.strictEqual(retryRes.body.success, true);
      assert.strictEqual(retryRes.body.balanceMetrics.totalBalance, 15000, 'Retry must preserve existing $15,000 balance');
      assert.strictEqual(retryRes.body.user.permanentAccountNumber, origAccNum, 'Retry must preserve existing permanentAccountNumber');
      console.log('✓ 7, 8, 9. Backend register auth, UID binding, Firestore failure handling, and balance-preserving idempotency verified');
    }

    // -----------------------------------------------------------------------
    // 10 & 11. Reconnect backoff policy for cache-less customers, terminal stop, & ACCOUNT_NOT_FOUND cap
    // -----------------------------------------------------------------------
    {
      // 10. Cache-less customer (balanceMetrics === null, isBalanceCached === false) on transient errors
      const retryDelays: number[] = [];
      for (let i = 0; i <= 4; i++) {
        const policy = getBalanceReconnectPolicy({
          uid: 'uid_new_no_cache',
          isBalanceCached: false,
          hasBalanceMetrics: false,
          balanceSyncError: 'Live Monvera ledger is temporarily reconnecting',
          errorCategory: 'BACKEND_UNAVAILABLE',
          attemptIndex: i,
        });
        assert.strictEqual(policy.shouldSchedule, true);
        retryDelays.push(policy.delayMs!);
      }
      assert.deepStrictEqual(retryDelays, [15000, 30000, 60000, 120000, 120000]);

      // Once recovered to live metrics (even $0), backoff stops
      const recoveredPolicy = getBalanceReconnectPolicy({
        uid: 'uid_new_no_cache',
        isBalanceCached: false,
        hasBalanceMetrics: true,
        balanceSyncError: null,
        errorCategory: 'OK',
        attemptIndex: 0,
      });
      assert.strictEqual(recoveredPolicy.shouldSchedule, false);

      // 11a. AUTH_FAILURE and PERMISSION_FAILURE NEVER retry
      for (const terminalCat of ['AUTH_FAILURE', 'PERMISSION_FAILURE'] as const) {
        const p = getBalanceReconnectPolicy({
          uid: 'uid_term',
          isBalanceCached: false,
          hasBalanceMetrics: false,
          balanceSyncError: 'Auth required',
          errorCategory: terminalCat,
          attemptIndex: 0,
        });
        assert.strictEqual(p.shouldSchedule, false, `${terminalCat} must NEVER schedule automatic retry`);
      }

      // 11b. ACCOUNT_NOT_FOUND retries bounded max MAX_ACCOUNT_NOT_FOUND_RETRIES (3) then stops cleanly
      for (let i = 0; i < MAX_ACCOUNT_NOT_FOUND_RETRIES; i++) {
        const p = getBalanceReconnectPolicy({
          uid: 'uid_missing',
          isBalanceCached: false,
          hasBalanceMetrics: false,
          balanceSyncError: 'Account ledger record is pending provisioning',
          errorCategory: 'ACCOUNT_NOT_FOUND',
          attemptIndex: i,
        });
        assert.strictEqual(p.shouldSchedule, true);
        assert.strictEqual(p.isExhaustedAccountNotFound, false);
      }
      const exhausted = getBalanceReconnectPolicy({
        uid: 'uid_missing',
        isBalanceCached: false,
        hasBalanceMetrics: false,
        balanceSyncError: 'Account ledger record is pending provisioning',
        errorCategory: 'ACCOUNT_NOT_FOUND',
        attemptIndex: MAX_ACCOUNT_NOT_FOUND_RETRIES,
      });
      assert.strictEqual(exhausted.shouldSchedule, false);
      assert.strictEqual(exhausted.isExhaustedAccountNotFound, true);
      console.log('✓ 10 & 11. Bounded backoff (15s->30s->60s->120s) for cache-less customers, terminal halt, and bounded 404 cap verified');
    }

    // -----------------------------------------------------------------------
    // 12. DashboardOverview banner & sanitization
    // -----------------------------------------------------------------------
    {
      const cachedBanner = formatSafeBalanceSyncBannerMessage({
        hasDisplayableBalance: true,
        isShowingCached: true,
        balanceSyncError: 'Backend down',
      });
      assert.ok(cachedBanner.includes('Cached — reconnecting'));

      const missingAccBanner = formatSafeBalanceSyncBannerMessage({
        hasDisplayableBalance: false,
        isShowingCached: false,
        balanceSyncError: 'Your account ledger could not be located yet. Please select Retry Sync or contact Monvera Support.',
      });
      assert.ok(missingAccBanner.includes('could not be located'));

      const sanitizedBanner = formatSafeBalanceSyncBannerMessage({
        hasDisplayableBalance: false,
        isShowingCached: false,
        balanceSyncError: 'Error at /app/server.ts:450 FIREBASE_PRIVATE_KEY Bearer secret123',
      });
      assert.ok(!sanitizedBanner.includes('/app/server.ts'));
      assert.ok(!sanitizedBanner.includes('FIREBASE_PRIVATE_KEY'));
      assert.ok(!sanitizedBanner.includes('secret123'));

      const defaultBanner = formatSafeBalanceSyncBannerMessage({
        hasDisplayableBalance: false,
        isShowingCached: false,
        balanceSyncError: null,
      });
      assert.ok(defaultBanner.includes('Retrieving authoritative ledger balances'));

      const overviewSrc = fs.readFileSync('src/components/dashboard/DashboardOverview.tsx', 'utf8');
      assert.ok(overviewSrc.includes('Retry Sync'));
      assert.ok(overviewSrc.includes('formatSafeBalanceSyncBannerMessage'));
      console.log('✓ 12. DashboardOverview displays safe balanceSyncError guidance, keeps Retry Sync, and preserves cached behavior');
    }

    console.log('\nALL 12 STABILITY CORRECTION SCENARIOS PASSED!\n');
  } finally {
    (globalThis as any).window = origWindow;
    (globalThis as any).document = origDocument;
    (globalThis as any).localStorage = origLocalStorage;
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILURE:', err);
  process.exit(1);
});
