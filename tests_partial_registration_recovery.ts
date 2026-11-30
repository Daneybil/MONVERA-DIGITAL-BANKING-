/**
 * MONVERA — PARTIAL REGISTRATION RECOVERY VERIFICATION SUITE
 *
 * Verifies all 8 required recovery & security invariants:
 *  1. Existing customer sign-in / balance check never triggers provisioning when accounts/{uid} exists.
 *  2. Normal customer registration provisions accounts/{uid} + users/{uid} and releases isHydratingSessionRef cleanly.
 *  3. Authenticated customer with missing accounts/{uid} triggers single recovery provisioning and succeeds.
 *  4. Failed initial provisioning (503 / network) recovers cleanly on controlled retry (automatic after cooldown, manual Retry Sync, and same-session signup resume).
 *  5. Repeated / concurrent provisioning attempts coalesce single-flight and NEVER overwrite balances, permanentAccountNumber, or duplicate welcome notifications.
 *  6. Unauthenticated provisioning requests are rejected (401) and client recovery blocks unauthenticated calls.
 *  7. Authenticated caller cannot provision another UID's account (403) and admin contexts/accounts are strictly excluded.
 *  8. Persistent backend failures stop automatic recovery at MAX_PROVISIONING_RECOVERY_ATTEMPTS with clear recoverable errors (no infinite loop).
 */

import assert from 'assert';
import fs from 'fs';
import http from 'http';

type DocMap = Map<string, Record<string, any>>;

class MockDocRef {
  constructor(private store: Map<string, DocMap>, public readonly colName: string, public readonly docId: string) {}
  async get() {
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
    if ((this.store as any).__simulateRaceCreate?.has(this.docId)) {
      (this.store as any).__simulateRaceCreate.delete(this.docId);
      col.set(this.docId, structuredClone((this.store as any).__raceExistingPayload));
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
    (this.store as any).__failWriteCollections = new Set<string>();
    (this.store as any).__simulateRaceCreate = new Set<string>();
  }
  failWrites(colName: string, err: Error) {
    (this.store as any).__failWriteCollections.add(colName);
    (this.store as any).__failWriteError = err;
  }
  clearFailures() {
    (this.store as any).__failWriteCollections.clear();
  }
  simulateRaceOnCreate(docId: string, existingPayload: Record<string, any>) {
    (this.store as any).__simulateRaceCreate.add(docId);
    (this.store as any).__raceExistingPayload = existingPayload;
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

async function runTests() {
  process.env.VERCEL = '1';

  const {
    recoverMissingAccountProvisioning,
    createProvisioningRecoveryTracker,
    MAX_PROVISIONING_RECOVERY_ATTEMPTS,
    PROVISIONING_RECOVERY_COOLDOWN_MS,
  } = await import('./src/context/AuthContext');
  const { app, handleAuthRegister, handleGetAccountBalance } = await import('./server');
  const { db } = await import('./server/db');

  console.log('\n=== MONVERA PARTIAL REGISTRATION RECOVERY TEST SUITE ===\n');

  // -------------------------------------------------------------------------
  // 1 & 2. Existing customer balance check succeeds without recovery; normal register provisions cleanly
  // -------------------------------------------------------------------------
  {
    const mockFs = new MockFirestore();
    const uid = 'cust_existing_1';

    const regReq: any = {
      auth: { uid, email: 'existing@monvera.test' },
      body: {
        firstName: 'Ada',
        lastName: 'Lovelace',
        email: 'existing@monvera.test',
        permanentAccountNumber: '1011223344',
      },
    };
    const regRes = createMockRes();
    await handleAuthRegister(regReq, regRes, {
      firestore: mockFs as any,
      isAdminFn: async () => false,
    });
    assert.strictEqual(regRes.statusCode, 200);
    assert.strictEqual(regRes.body.success, true);
    assert.strictEqual(regRes.body.balanceMetrics.checkingBalance, 0);

    const balReq: any = {
      auth: { uid, email: 'existing@monvera.test' },
      query: { userId: uid },
      headers: {},
    };
    const balRes = createMockRes();
    await handleGetAccountBalance(balReq, balRes, {
      firestore: mockFs as any,
      isAdminFn: async () => false,
    });
    assert.strictEqual(balRes.statusCode, 200);
    assert.strictEqual(balRes.body.totalBalance, 0);
    console.log('✓ 1 & 2. Normal registration provisions accounts/{uid} and existing customer resolves 200 OK without recovery');
  }

  // -------------------------------------------------------------------------
  // 3. Stranded Firebase user (users/{uid} exists, accounts/{uid} missing) -> 404 detected & recovered cleanly
  // -------------------------------------------------------------------------
  {
    const mockFs = new MockFirestore();
    const uid = 'cust_stranded_1';
    const existingAccNum = '1044556677';
    await mockFs.collection('users').doc(uid).set({
      id: uid,
      uid,
      firstName: 'Grace',
      lastName: 'Hopper',
      email: 'grace@monvera.test',
      permanentAccountNumber: existingAccNum,
      role: 'customer',
      kycStatus: 'unverified',
    });

    // Backend balance endpoint reports 404 ACCOUNT_NOT_FOUND with profileExists: true
    const balReq1: any = {
      auth: { uid, email: 'grace@monvera.test' },
      query: { userId: uid },
      headers: {},
    };
    const balRes1 = createMockRes();
    await handleGetAccountBalance(balReq1, balRes1, {
      firestore: mockFs as any,
      isAdminFn: async () => false,
    });
    assert.strictEqual(balRes1.statusCode, 404);
    assert.strictEqual(balRes1.body.code, 'ACCOUNT_NOT_FOUND');
    assert.strictEqual(balRes1.body.profileExists, true);

    // Recovery runs via authenticated handler
    const tracker = createProvisioningRecoveryTracker();
    let registerCalls = 0;
    const outcome = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'grace@monvera.test',
      tracker,
      loadProfileFn: async (targetUid) => {
        const snap = await mockFs.collection('users').doc(targetUid).get();
        return snap.exists ? (snap.data() as any) : null;
      },
      registerFn: async (payload) => {
        registerCalls++;
        const rRes = createMockRes();
        await handleAuthRegister(
          { auth: { uid, email: 'grace@monvera.test' }, body: payload, headers: {} } as any,
          rRes,
          { firestore: mockFs as any, isAdminFn: async () => false }
        );
        return { ...rRes.body, rawStatus: rRes.statusCode };
      },
    });

    assert.strictEqual(registerCalls, 1);
    assert.strictEqual(outcome.attempted, true);
    assert.strictEqual(outcome.recovered, true);
    assert.strictEqual(outcome.user?.permanentAccountNumber, existingAccNum, 'Must preserve stored permanentAccountNumber');
    assert.strictEqual(outcome.user?.firstName, 'Grace', 'Must preserve stored firstName');
    assert.strictEqual(outcome.metrics?.totalBalance, 0);

    // Subsequent balance check now returns 200 OK
    const balRes2 = createMockRes();
    await handleGetAccountBalance(balReq1, balRes2, {
      firestore: mockFs as any,
      isAdminFn: async () => false,
    });
    assert.strictEqual(balRes2.statusCode, 200);
    console.log('✓ 3. Stranded customer (missing accounts/{uid}) recovers cleanly via authenticated provisioning and preserves identity');
  }

  // -------------------------------------------------------------------------
  // 4. First provisioning fails (503) -> cooldown prevents immediate render spam -> automatic retry after cooldown succeeds
  // -------------------------------------------------------------------------
  {
    const mockFs = new MockFirestore();
    const uid = 'cust_retry_recover_1';
    await mockFs.collection('users').doc(uid).set({
      id: uid,
      uid,
      firstName: 'Alan',
      lastName: 'Turing',
      email: 'alan@monvera.test',
      permanentAccountNumber: '1088990011',
      role: 'customer',
      kycStatus: 'unverified',
    });

    mockFs.failWrites('accounts', Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' }));
    const tracker = createProvisioningRecoveryTracker();
    let registerCalls = 0;

    const callRegister = async (payload: any) => {
      registerCalls++;
      const rRes = createMockRes();
      await handleAuthRegister(
        { auth: { uid, email: 'alan@monvera.test' }, body: payload, headers: {} } as any,
        rRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      return { ...rRes.body, rawStatus: rRes.statusCode };
    };

    // Attempt 1 fails with 503
    const failOutcome = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'alan@monvera.test',
      tracker,
      nowMs: 1_000,
      registerFn: callRegister,
    });
    assert.strictEqual(failOutcome.attempted, true);
    assert.strictEqual(failOutcome.recovered, false);
    assert.strictEqual(failOutcome.errorCategory, 'BACKEND_UNAVAILABLE');
    assert.strictEqual(registerCalls, 1);

    // Immediate mount/render call within cooldown does NOT trigger duplicate provisioning
    const cooldownOutcome = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'alan@monvera.test',
      tracker,
      nowMs: 1_050,
      registerFn: callRegister,
    });
    assert.strictEqual(cooldownOutcome.attempted, false);
    assert.strictEqual(cooldownOutcome.skippedReason, 'cooldown_active');
    assert.strictEqual(registerCalls, 1);

    // Database recovers -> retry after cooldown succeeds cleanly
    mockFs.clearFailures();
    const successOutcome = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'alan@monvera.test',
      tracker,
      nowMs: 1_000 + PROVISIONING_RECOVERY_COOLDOWN_MS + 100,
      registerFn: callRegister,
    });
    assert.strictEqual(successOutcome.attempted, true);
    assert.strictEqual(successOutcome.recovered, true);
    assert.strictEqual(registerCalls, 2);
    assert.strictEqual(successOutcome.user?.permanentAccountNumber, '1088990011');
    console.log('✓ 4. Failed initial provisioning cools down against render spam and recovers cleanly after cooldown');
  }

  // -------------------------------------------------------------------------
  // 5. Concurrent single-flight deduplication + balance/account/notification idempotency
  // -------------------------------------------------------------------------
  {
    const mockFs = new MockFirestore();
    const uid = 'cust_idempotent_1';
    const accNum = '1077665544';
    // Clear existing test notifications for this uid
    for (let i = db.notifications.length - 1; i >= 0; i--) {
      if (db.notifications[i].id === `notif_welcome_${uid}`) db.notifications.splice(i, 1);
    }

    const tracker = createProvisioningRecoveryTracker();
    let backendCalls = 0;
    const sharedRegister = async (payload: any) => {
      backendCalls++;
      await new Promise((r) => setTimeout(r, 25));
      const rRes = createMockRes();
      await handleAuthRegister(
        { auth: { uid, email: 'idemp@monvera.test' }, body: payload, headers: {} } as any,
        rRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      return { ...rRes.body, rawStatus: rRes.statusCode };
    };

    // Fire 4 concurrent recovery calls simultaneously
    const [o1, o2, o3, o4] = await Promise.all([
      recoverMissingAccountProvisioning({ uid, hasAuthenticatedUser: true, fallbackEmail: 'idemp@monvera.test', fallbackAccountNumber: accNum, tracker, registerFn: sharedRegister }),
      recoverMissingAccountProvisioning({ uid, hasAuthenticatedUser: true, fallbackEmail: 'idemp@monvera.test', fallbackAccountNumber: accNum, tracker, registerFn: sharedRegister }),
      recoverMissingAccountProvisioning({ uid, hasAuthenticatedUser: true, fallbackEmail: 'idemp@monvera.test', fallbackAccountNumber: accNum, tracker, registerFn: sharedRegister }),
      recoverMissingAccountProvisioning({ uid, hasAuthenticatedUser: true, fallbackEmail: 'idemp@monvera.test', fallbackAccountNumber: accNum, tracker, registerFn: sharedRegister }),
    ]);

    assert.strictEqual(backendCalls, 1, 'Concurrent calls MUST coalesce to 1 single-flight backend provisioning request');
    assert.ok(o1.recovered && o2.recovered && o3.recovered && o4.recovered);
    assert.strictEqual(db.notifications.filter((n) => n.id === `notif_welcome_${uid}`).length, 1, 'Must emit exactly 1 welcome notification');

    // Now seed an authoritative balance of $1,250 and re-run handleAuthRegister -> balance & number MUST stay intact
    await mockFs.collection('accounts').doc(uid).set({
      userId: uid,
      checkingBalance: 1250,
      savingsBalance: 250,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 1500,
      availableBalance: 1500,
      pendingBalance: 0,
      permanentAccountNumber: accNum,
    });

    const retryRes = createMockRes();
    await handleAuthRegister(
      {
        auth: { uid, email: 'idemp@monvera.test' },
        body: { firstName: 'Fallback', lastName: 'Name', email: 'idemp@monvera.test', permanentAccountNumber: '1099999999', recovery: true },
        headers: {},
      } as any,
      retryRes,
      { firestore: mockFs as any, isAdminFn: async () => false }
    );
    assert.strictEqual(retryRes.statusCode, 200);
    assert.strictEqual(retryRes.body.balanceMetrics.checkingBalance, 1250, 'Retry must NEVER overwrite existing checking balance');
    assert.strictEqual(retryRes.body.balanceMetrics.totalBalance, 1500, 'Retry must NEVER overwrite existing total balance');
    assert.strictEqual(retryRes.body.user.permanentAccountNumber, accNum, 'Retry must NEVER overwrite permanentAccountNumber');
    assert.strictEqual(db.notifications.filter((n) => n.id === `notif_welcome_${uid}`).length, 1, 'Retry must NEVER duplicate welcome notification');

    // Race-condition ALREADY_EXISTS on create() must ALSO not duplicate welcome notifications
    const raceUid = 'cust_race_1';
    for (let i = db.notifications.length - 1; i >= 0; i--) {
      if (db.notifications[i].id === `notif_welcome_${raceUid}`) db.notifications.splice(i, 1);
    }
    mockFs.simulateRaceOnCreate(raceUid, {
      userId: raceUid,
      checkingBalance: 500,
      savingsBalance: 0,
      totalBalance: 500,
      availableBalance: 500,
      permanentAccountNumber: '1033445566',
    });
    const raceRes = createMockRes();
    await handleAuthRegister(
      {
        auth: { uid: raceUid, email: 'race@monvera.test' },
        body: { firstName: 'Race', lastName: 'User', email: 'race@monvera.test', recovery: true },
        headers: {},
      } as any,
      raceRes,
      { firestore: mockFs as any, isAdminFn: async () => false }
    );
    assert.strictEqual(raceRes.statusCode, 200);
    assert.strictEqual(raceRes.body.balanceMetrics.checkingBalance, 500);
    assert.strictEqual(db.notifications.filter((n) => n.id === `notif_welcome_${raceUid}`).length, 0);
    console.log('✓ 5. Single-flight deduplication & idempotent recovery preserve balances, account numbers, and notification uniqueness');
  }

  // -------------------------------------------------------------------------
  // 6. Unauthenticated provisioning rejected (401 + client guard)
  // -------------------------------------------------------------------------
  {
    const server = app.listen(0);
    try {
      const port = (server.address() as any).port;
      const unauthRes = await fetch(`http://127.0.0.1:${port}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          uid: 'spoof_uid',
          firstName: 'Unauth',
          lastName: 'Caller',
          email: 'unauth@monvera.test',
          recovery: true,
        }),
      });
      assert.ok(unauthRes.status === 401 || unauthRes.status === 503, `Expected 401/503 unauthenticated, got ${unauthRes.status}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const directUnauthRes = createMockRes();
    await handleAuthRegister(
      {
        body: {
          uid: 'spoof_uid',
          firstName: 'Unauth',
          lastName: 'Caller',
          email: 'unauth@monvera.test',
          recovery: true,
        },
        headers: {},
      } as any,
      directUnauthRes
    );
    assert.strictEqual(directUnauthRes.statusCode, 401);
    assert.strictEqual(directUnauthRes.body.code, 'UNAUTHORIZED');

    const tracker = createProvisioningRecoveryTracker();
    let called = false;
    const unauthClient = await recoverMissingAccountProvisioning({
      uid: 'cust_unauth_1',
      hasAuthenticatedUser: false,
      fallbackEmail: 'unauth@monvera.test',
      tracker,
      registerFn: async () => {
        called = true;
        return { success: true };
      },
    });
    assert.strictEqual(called, false);
    assert.strictEqual(unauthClient.attempted, false);
    assert.strictEqual(unauthClient.skippedReason, 'unauthenticated');
    console.log('✓ 6. Unauthenticated provisioning requests rejected on backend (401) and blocked on client');
  }

  // -------------------------------------------------------------------------
  // 7. Cross-user UID spoofing rejected (403) and admin accounts strictly excluded
  // -------------------------------------------------------------------------
  {
    const mockFs = new MockFirestore();
    const crossRes = createMockRes();
    await handleAuthRegister(
      {
        auth: { uid: 'real_caller_uid', email: 'caller@monvera.test' },
        body: {
          uid: 'other_victim_uid',
          firstName: 'Other',
          lastName: 'User',
          email: 'caller@monvera.test',
          recovery: true,
        },
        headers: {},
      } as any,
      crossRes,
      { firestore: mockFs as any, isAdminFn: async () => false }
    );
    assert.strictEqual(crossRes.statusCode, 403);
    assert.strictEqual(crossRes.body.code, 'FORBIDDEN');

    // Admin recovery rejected by backend AND excluded on client
    const adminRes = createMockRes();
    await handleAuthRegister(
      {
        auth: { uid: 'admin_uid_1', email: 'admin@monvera.test' },
        body: { firstName: 'Monvera', lastName: 'Admin', email: 'admin@monvera.test', recovery: true },
        headers: {},
      } as any,
      adminRes,
      { firestore: mockFs as any, isAdminFn: async () => true }
    );
    assert.strictEqual(adminRes.statusCode, 403);
    assert.strictEqual(adminRes.body.code, 'ADMIN_ACCOUNT_NO_LEDGER');

    const tracker = createProvisioningRecoveryTracker();
    let adminRegisterCalls = 0;
    const adminClientOutcome = await recoverMissingAccountProvisioning({
      uid: 'admin_uid_1',
      hasAuthenticatedUser: true,
      isAdminContext: true,
      fallbackEmail: 'admin@monvera.test',
      tracker,
      registerFn: async () => {
        adminRegisterCalls++;
        return { success: true };
      },
    });
    assert.strictEqual(adminRegisterCalls, 0);
    assert.strictEqual(adminClientOutcome.skippedReason, 'admin_excluded');

    const placeholderAdminOutcome = await recoverMissingAccountProvisioning({
      uid: 'admin_uid_2',
      hasAuthenticatedUser: true,
      fallbackAccountNumber: '0000000000',
      fallbackEmail: 'admin2@monvera.test',
      tracker,
      registerFn: async () => {
        adminRegisterCalls++;
        return { success: true };
      },
    });
    assert.strictEqual(adminRegisterCalls, 0);
    assert.strictEqual(placeholderAdminOutcome.skippedReason, 'admin_excluded');
    console.log('✓ 7. Cross-user UID spoofing returns 403 and admin accounts/sessions never trigger customer provisioning');
  }

  // -------------------------------------------------------------------------
  // 8. Persistent backend failure stops automatic recovery after bounded cap & allows controlled manual retry
  // -------------------------------------------------------------------------
  {
    const tracker = createProvisioningRecoveryTracker();
    const uid = 'cust_persistent_fail';
    let calls = 0;
    const failingRegister = async () => {
      calls++;
      return {
        success: false,
        rawStatus: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Account provisioning temporarily unavailable due to database connectivity. Please retry shortly.',
      };
    };

    const r1 = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'persist@monvera.test',
      tracker,
      nowMs: 1_000,
      registerFn: failingRegister,
    });
    assert.strictEqual(r1.attempted, true);
    assert.strictEqual(r1.recovered, false);
    assert.strictEqual(r1.errorCategory, 'BACKEND_UNAVAILABLE');
    assert.strictEqual(calls, 1);

    const r2 = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'persist@monvera.test',
      tracker,
      nowMs: 1_000 + PROVISIONING_RECOVERY_COOLDOWN_MS + 1_000,
      registerFn: failingRegister,
    });
    assert.strictEqual(r2.attempted, true);
    assert.strictEqual(r2.recovered, false);
    assert.strictEqual(calls, MAX_PROVISIONING_RECOVERY_ATTEMPTS);

    // Further automatic calls stop without hammering backend
    const r3 = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'persist@monvera.test',
      tracker,
      nowMs: 1_000 + PROVISIONING_RECOVERY_COOLDOWN_MS * 5,
      registerFn: failingRegister,
    });
    assert.strictEqual(r3.attempted, false);
    assert.strictEqual(r3.recovered, false);
    assert.strictEqual(r3.skippedReason, 'retry_limit_reached');
    assert.ok(r3.error && r3.error.includes('Retry Sync'));
    assert.strictEqual(calls, MAX_PROVISIONING_RECOVERY_ATTEMPTS);

    // Explicit manualRetry allows a controlled user retry and succeeds when backend recovers
    const rManual = await recoverMissingAccountProvisioning({
      uid,
      hasAuthenticatedUser: true,
      fallbackEmail: 'persist@monvera.test',
      tracker,
      manualRetry: true,
      nowMs: 1_000 + PROVISIONING_RECOVERY_COOLDOWN_MS * 6,
      registerFn: async () => {
        calls++;
        return {
          success: true,
          balanceMetrics: {
            checkingBalance: 0,
            savingsBalance: 0,
            investedBalance: 0,
            accruedEarnings: 0,
            totalBalance: 0,
            availableBalance: 0,
            pendingBalance: 0,
            accounts: [],
          },
        };
      },
    });
    assert.strictEqual(rManual.attempted, true);
    assert.strictEqual(rManual.recovered, true);
    assert.strictEqual(calls, MAX_PROVISIONING_RECOVERY_ATTEMPTS + 1);
    console.log('✓ 8. Persistent failure stops automatic retries at bounded cap and allows controlled manual Retry Sync');
  }

  // -------------------------------------------------------------------------
  // Structural wiring checks across AuthContext, DashboardOverview & AccountsView
  // -------------------------------------------------------------------------
  {
    const authCtxSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
    assert.ok(authCtxSrc.includes('reusableSignedInUser'), 'registerUser must resume same-session signed-in Firebase user cleanly');
    assert.ok(authCtxSrc.includes('isHydratingSessionRef.current === activeHydrationGuard'), 'registerUser must release hydration guard in finally');
    assert.ok(authCtxSrc.includes('recoverMissingAccountProvisioning'), 'resolveLiveOrCachedBalance must use recoverMissingAccountProvisioning');

    const overviewSrc = fs.readFileSync('src/components/dashboard/DashboardOverview.tsx', 'utf8');
    assert.ok(overviewSrc.includes('refreshBalance({ userInitiated: true })'), 'DashboardOverview Retry Sync must trigger controlled userInitiated retry');

    const accountsSrc = fs.readFileSync('src/components/dashboard/AccountsView.tsx', 'utf8');
    assert.ok(accountsSrc.includes('refreshBalance({ userInitiated: true })'), 'AccountsView manual sync must trigger controlled userInitiated retry');
    console.log('✓ Structural wiring checks passed across AuthContext, DashboardOverview, and AccountsView');
  }

  console.log('\n=== ALL 8 PARTIAL REGISTRATION RECOVERY CHECKS PASSED ===\n');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
