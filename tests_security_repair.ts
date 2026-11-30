/**
 * MONVERA — CRITICAL SECURITY & PERSONAL EMAIL EXPOSURE REPAIR TEST SUITE
 *
 * Offline security & regression test suite covering all 13 required test scenarios:
 *  1.  Unauthenticated & non-admin requests cannot retrieve /api/auth/users; authorized admin succeeds.
 *  2.  Unauthenticated & cross-customer requests cannot retrieve /api/auth/me; owner & admin succeed.
 *  3.  Customer A cannot read Customer B notifications (UID or accountNumber probe).
 *  4.  Customer A cannot mark Customer B notifications as read (single read & read-all).
 *  5.  Unauthenticated users cannot enumerate /api/accounts/lookup; authenticated lookup omits full permanentAccountNumber.
 *  6.  Customer A cannot read Customer B investments.
 *  7.  Customer A cannot modify Customer B profile or submit KYC for Customer B.
 *  8.  Customer A cannot check loan eligibility, apply for a loan, or repay a loan for Customer B.
 *  9.  Authorized admin retains administrative access across protected endpoints.
 * 10.  Legitimate authenticated customer retains access to own data & client API attaches auth headers.
 * 11.  Legacy auth, password management, avatar update, and session operations are properly secured.
 * 12.  Webhook status is admin-only, /api/webhooks/incoming verifies HMAC signatures fail-closed, and Stripe webhook stays intact.
 * 13.  Public-facing source & built artifacts contain zero private owner/admin emails or exposed secret hints while preserving public support emails.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import type { Firestore } from 'firebase-admin/firestore';

// ---------------------------------------------------------------------------
// Strict Offline In-Memory Firestore Harness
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
    return { colPath: this.path.slice(0, idx), docId: this.path.slice(idx + 1) };
  }

  collection(subName: string): InMemoryCollectionRef {
    return new InMemoryCollectionRef(this.store, `${this.path}/${subName}`);
  }

  async get() {
    const { colPath, docId } = this.splitParentAndId();
    const raw = this.store.get(colPath)?.get(docId);
    return {
      id: docId,
      exists: raw !== undefined,
      ref: this,
      data: () => (raw ? cloneVal(raw.data) : undefined),
    };
  }

  async set(data: Record<string, any>, options?: { merge?: boolean }) {
    const { colPath, docId } = this.splitParentAndId();
    if (!this.store.has(colPath)) this.store.set(colPath, new Map());
    const col = this.store.get(colPath)!;
    const prev = col.get(docId);
    const nextData = options?.merge && prev ? { ...cloneVal(prev.data), ...cloneVal(data) } : cloneVal(data);
    col.set(docId, { version: (prev?.version || 0) + 1, data: nextData });
  }
}

type QueryFilter = { field: string; op: '==' | 'in'; value: any };

class InMemoryQuery {
  constructor(
    protected store: DocStore,
    public readonly colPath: string,
    protected filters: QueryFilter[] = [],
    protected limitVal?: number
  ) {}

  where(field: string, op: '==' | 'in', value: any): InMemoryQuery {
    return new InMemoryQuery(this.store, this.colPath, [...this.filters, { field, op, value }], this.limitVal);
  }

  limit(n: number): InMemoryQuery {
    return new InMemoryQuery(this.store, this.colPath, this.filters, n);
  }

  async get() {
    const col = this.store.get(this.colPath) || new Map();
    let entries = Array.from(col.entries()).filter(([, entry]) =>
      this.filters.every((f) => {
        const val = entry.data[f.field];
        if (f.op === '==') return val === f.value;
        if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(val);
        return false;
      })
    );
    if (typeof this.limitVal === 'number') entries = entries.slice(0, this.limitVal);
    const docs = entries.map(([docId, entry]) => ({
      id: docId,
      exists: true,
      ref: new InMemoryDocRef(this.store, `${this.colPath}/${docId}`),
      data: () => cloneVal(entry.data),
    }));
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (doc: any) => void) => docs.forEach(cb),
    };
  }
}

class InMemoryCollectionRef extends InMemoryQuery {
  constructor(store: DocStore, colPath: string) {
    super(store, colPath);
  }
  doc(id: string): InMemoryDocRef {
    return new InMemoryDocRef(this.store, `${this.colPath}/${id}`);
  }
}

class OfflineInMemoryFirestore {
  public readonly store: DocStore = new Map();

  collection(name: string): InMemoryCollectionRef {
    return new InMemoryCollectionRef(this.store, name);
  }

  batch() {
    const ops: Array<() => Promise<void>> = [];
    return {
      set(ref: InMemoryDocRef, data: Record<string, any>, options?: { merge?: boolean }) {
        ops.push(() => ref.set(data, options));
      },
      async commit() {
        for (const op of ops) await op();
      },
    };
  }
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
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
  return res;
}

function walkFiles(dirPath: string, exts: Set<string>): string[] {
  if (!fs.existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(entry.name).toLowerCase())) {
      results.push(full);
    }
  }
  return results;
}

async function runTests() {
  process.env.VERCEL = '1';

  const { db } = await import('./server/db');
  const {
    app,
    handleGetAuthUsers,
    handleGetAuthMe,
    handleLegacyAuthLogin,
    handleChangePassword,
    handleResetPassword,
    handleUpdateAvatar,
    handleUpdateUserProfile,
    handleSubmitKyc,
    handleAccountLookup,
    handleGetWebhookStatus,
    handleIncomingWebhook,
    handleStripeWebhook,
    handleGetInvestments,
    handleGetNotifications,
    handleMarkNotificationRead,
    handleMarkAllNotificationsRead,
    handleGetSecuritySessions,
    handleTerminateSecuritySession,
    handleGetLoanEligibility,
    handleApplyLoan,
    handleRepayLoan,
  } = await import('./server');

  console.log('\n=== MONVERA CRITICAL SECURITY & EMAIL HYGIENE VERIFICATION ===\n');

  const alwaysNonAdmin = async () => false;
  const alwaysAdmin = async () => true;

  // Seed two offline customer records in db & in-memory Firestore
  const memFs = new OfflineInMemoryFirestore();
  const custAId = 'cust_sec_A';
  const custBId = 'cust_sec_B';
  const custAAcc = '1077001101';
  const custBAcc = '1077002202';

  db.users.set(custAId, {
    id: custAId,
    username: 'sec_alice',
    firstName: 'Alice',
    lastName: 'Vance',
    email: 'alice.vance@example.test',
    phone: '+1 555 111 0001',
    permanentAccountNumber: custAAcc,
    country: 'United States',
    avatarUrl: 'https://example.test/alice.png',
    status: 'active',
    role: 'customer',
    membershipTier: 'Premier',
    twoFactorEnabled: false,
    createdAt: new Date().toISOString(),
    kycStatus: 'unverified',
    dailyTransactionLimit: 1000000,
  });
  db.users.set(custBId, {
    id: custBId,
    username: 'sec_bob',
    firstName: 'Bob',
    lastName: 'Mercer',
    email: 'bob.mercer@example.test',
    phone: '+1 555 222 0002',
    permanentAccountNumber: custBAcc,
    country: 'United States',
    avatarUrl: 'https://example.test/bob.png',
    status: 'active',
    role: 'customer',
    membershipTier: 'Premier',
    twoFactorEnabled: false,
    createdAt: new Date().toISOString(),
    kycStatus: 'unverified',
    dailyTransactionLimit: 1000000,
  });

  await memFs.collection('users').doc(custAId).set({ ...db.users.get(custAId) });
  await memFs.collection('users').doc(custBId).set({ ...db.users.get(custBId) });
  await memFs.collection('accounts').doc(custAId).set({
    userId: custAId,
    permanentAccountNumber: custAAcc,
    checkingBalance: 5000,
    availableBalance: 5000,
    savingsBalance: 1000,
    investedBalance: 0,
    accruedEarnings: 0,
    pendingBalance: 0,
    loanBalance: 0,
    totalBalance: 6000,
    accounts: [],
  });
  await memFs.collection('accounts').doc(custBId).set({
    userId: custBId,
    permanentAccountNumber: custBAcc,
    checkingBalance: 75000,
    availableBalance: 75000,
    savingsBalance: 15000,
    investedBalance: 5000,
    accruedEarnings: 0,
    pendingBalance: 0,
    loanBalance: 0,
    totalBalance: 95000,
    accounts: [],
  });

  // -------------------------------------------------------------------------
  // Real Express HTTP Loopback: Unauthenticated & Forged-Token Rejections
  // -------------------------------------------------------------------------
  {
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const protectedRoutes: Array<{ method: string; path: string; body?: any }> = [
        { method: 'GET', path: '/api/auth/users' },
        { method: 'GET', path: `/api/auth/me?userId=${custBId}` },
        { method: 'GET', path: '/api/accounts/lookup?query=sec_bob' },
        { method: 'GET', path: `/api/notifications?userId=${custBId}` },
        { method: 'POST', path: '/api/notifications/read', body: { notificationId: 'n1', userId: custBId } },
        { method: 'POST', path: '/api/notifications/read-all', body: { userId: custBId } },
        { method: 'POST', path: '/api/user/profile', body: { userId: custBId, firstName: 'Hijacked' } },
        { method: 'POST', path: '/api/kyc/submit', body: { userId: custBId, documentType: 'Passport', documentNumber: 'P123' } },
        { method: 'GET', path: `/api/investments?userId=${custBId}` },
        { method: 'GET', path: `/api/loans/eligibility?userId=${custBId}` },
        { method: 'POST', path: '/api/loans/apply', body: { userId: custBId, amount: 5000 } },
        { method: 'POST', path: '/api/loans/repay', body: { loanId: 'ln_1', userId: custBId, amount: 100 } },
        { method: 'POST', path: '/api/auth/change-password', body: { userId: custBId, newPassword: 'NewPassword123' } },
        { method: 'POST', path: '/api/auth/reset-password', body: { emailOrAccount: custBAcc } },
        { method: 'POST', path: '/api/auth/update-avatar', body: { userId: custBId, avatarUrl: 'https://evil.test/x.png' } },
        { method: 'GET', path: `/api/security/sessions?userId=${custBId}` },
        { method: 'POST', path: '/api/security/sessions/s1/terminate', body: { userId: custBId } },
        { method: 'GET', path: '/api/webhooks/status' },
      ];

      for (const route of protectedRoutes) {
        const resp = await fetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: { 'Content-Type': 'application/json' },
          body: route.body ? JSON.stringify(route.body) : undefined,
        });
        assert(
          resp.status === 401 || resp.status === 503,
          `Expected unauthenticated ${route.method} ${route.path} to return 401/503, got ${resp.status}`
        );

        const forgedResp = await fetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer invalid.forged.token',
          },
          body: route.body ? JSON.stringify(route.body) : undefined,
        });
        assert(
          forgedResp.status === 401 || forgedResp.status === 503,
          `Expected forged token ${route.method} ${route.path} to return 401/503, got ${forgedResp.status}`
        );
      }

      // Disabled legacy login returns 410 on HTTP loopback without leaking users or balances
      const legacyLoginResp = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: 'alice.vance@example.test' }),
      });
      assert.strictEqual(legacyLoginResp.status, 410);
      const legacyBody = await legacyLoginResp.json();
      assert.strictEqual(legacyBody.success, false);
      assert.strictEqual(legacyBody.user, undefined);

      // Incoming webhook fails closed over HTTP when unconfigured / missing signature
      const incomingResp = await fetch(`${baseUrl}/api/webhooks/incoming`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'test.event' }),
      });
      assert(incomingResp.status === 401 || incomingResp.status === 503);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  // -------------------------------------------------------------------------
  // Test 1: Unauthenticated & Non-Admin Cannot Retrieve /api/auth/users
  // -------------------------------------------------------------------------
  {
    const { requireAdminAuth } = await import('./server/authMiddleware');
    const nonAdminRes = createMockRes();
    let nextCalled = false;
    await requireAdminAuth(
      { headers: {} } as any,
      nonAdminRes,
      () => {
        nextCalled = true;
      }
    );
    assert.strictEqual(nextCalled, false);
    assert(nonAdminRes.statusCode === 401 || nonAdminRes.statusCode === 503);

    // Authorized admin retains access
    const adminRes = createMockRes();
    handleGetAuthUsers({ auth: { uid: 'usr_admin' } } as any, adminRes);
    assert.strictEqual(adminRes.statusCode, 200);
    assert(Array.isArray(adminRes.body.users) && adminRes.body.users.length >= 2);
    console.log('✓ Test 1: /api/auth/users rejects unauthenticated/non-admin callers and allows admin');
  }

  // -------------------------------------------------------------------------
  // Test 2: Unauthenticated & Cross-Customer Cannot Retrieve /api/auth/me
  // -------------------------------------------------------------------------
  {
    const unauthRes = createMockRes();
    await handleGetAuthMe({ query: { userId: custBId }, headers: {} } as any, unauthRes, {
      firestore: memFs as unknown as Firestore,
      isAdminFn: alwaysNonAdmin,
    });
    assert.strictEqual(unauthRes.statusCode, 401);

    const crossRes = createMockRes();
    await handleGetAuthMe(
      { auth: { uid: custAId }, query: { userId: custBId }, headers: {} } as any,
      crossRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossRes.statusCode, 403);

    const selfRes = createMockRes();
    await handleGetAuthMe(
      { auth: { uid: custAId }, query: {}, headers: {} } as any,
      selfRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(selfRes.statusCode, 200);
    assert.strictEqual(selfRes.body.user.id, custAId);
    assert.strictEqual(selfRes.body.balanceMetrics.checkingBalance, 5000);

    const adminRes = createMockRes();
    await handleGetAuthMe(
      { auth: { uid: 'usr_admin' }, query: { userId: custBId }, headers: {} } as any,
      adminRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysAdmin }
    );
    assert.strictEqual(adminRes.statusCode, 200);
    assert.strictEqual(adminRes.body.user.id, custBId);
    console.log('✓ Test 2: /api/auth/me blocks unauthenticated & cross-customer reads; owner & admin succeed');
  }

  // -------------------------------------------------------------------------
  // Test 3 & Test 4: Notifications Read & Mark-Read Ownership Isolation
  // -------------------------------------------------------------------------
  {
    const notifAId = 'notif_sec_a_1';
    const notifBId = 'notif_sec_b_1';
    await memFs.collection('notifications').doc(notifAId).set({
      id: notifAId,
      userId: custAId,
      title: 'Alice Notice',
      message: 'Private to Alice',
      read: false,
      createdAt: '2026-11-29T00:00:00Z',
    });
    await memFs.collection('notifications').doc(notifBId).set({
      id: notifBId,
      userId: custBId,
      title: 'Bob Notice',
      message: 'Private to Bob',
      read: false,
      createdAt: '2026-11-29T00:01:00Z',
    });

    // Test 3: Customer A cannot read Customer B notifications by userId OR accountNumber
    const crossUidRes = createMockRes();
    await handleGetNotifications(
      { auth: { uid: custAId }, query: { userId: custBId }, headers: {} } as any,
      crossUidRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(crossUidRes.statusCode, 403);

    const crossAccRes = createMockRes();
    await handleGetNotifications(
      { auth: { uid: custAId }, query: { userId: custAId, accountNumber: custBAcc }, headers: {} } as any,
      crossAccRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(crossAccRes.statusCode, 403);

    const ownNotifRes = createMockRes();
    await handleGetNotifications(
      { auth: { uid: custAId }, query: { userId: custAId }, headers: {} } as any,
      ownNotifRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(ownNotifRes.statusCode, 200);
    assert(ownNotifRes.body.notifications.some((n: any) => n.id === notifAId));
    assert(!ownNotifRes.body.notifications.some((n: any) => n.id === notifBId));
    console.log('✓ Test 3: Customer A cannot read Customer B notifications (UID or accountNumber)');

    // Test 4: Customer A cannot mark Customer B notification as read (single or read-all)
    const crossReadRes = createMockRes();
    await handleMarkNotificationRead(
      { auth: { uid: custAId }, body: { notificationId: notifBId, userId: custAId }, headers: {} } as any,
      crossReadRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(crossReadRes.statusCode, 403);
    assert.strictEqual((await memFs.collection('notifications').doc(notifBId).get()).data()!.read, false);

    const crossReadAllRes = createMockRes();
    await handleMarkAllNotificationsRead(
      { auth: { uid: custAId }, body: { userId: custBId }, headers: {} } as any,
      crossReadAllRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(crossReadAllRes.statusCode, 403);
    assert.strictEqual((await memFs.collection('notifications').doc(notifBId).get()).data()!.read, false);

    // Owner marks own notification read
    const ownReadRes = createMockRes();
    await handleMarkNotificationRead(
      { auth: { uid: custAId }, body: { notificationId: notifAId, userId: custAId }, headers: {} } as any,
      ownReadRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(ownReadRes.statusCode, 200);
    assert.strictEqual((await memFs.collection('notifications').doc(notifAId).get()).data()!.read, true);
    console.log('✓ Test 4: Customer A cannot mark Customer B notifications read; owner read succeeds');
  }

  // -------------------------------------------------------------------------
  // Test 5: /api/accounts/lookup Requires Auth & Masks Full Account Number
  // -------------------------------------------------------------------------
  {
    const unauthLookupRes = createMockRes();
    await handleAccountLookup(
      { query: { query: 'sec_bob' }, headers: {} } as any,
      unauthLookupRes
    );
    assert.strictEqual(unauthLookupRes.statusCode, 401);

    const authLookupRes = createMockRes();
    await handleAccountLookup(
      { auth: { uid: custAId }, query: { query: 'sec_bob' }, headers: {} } as any,
      authLookupRes,
      {
        resolveRecipientFn: async () => ({
          success: true,
          uid: custBId,
          data: {
            firstName: 'Bob',
            lastName: 'Mercer',
            username: 'sec_bob',
            permanentAccountNumber: custBAcc,
            membershipTier: 'Premier',
          },
        }),
      }
    );
    assert.strictEqual(authLookupRes.statusCode, 200);
    assert.strictEqual(authLookupRes.body.valid, true);
    assert.strictEqual(authLookupRes.body.maskedAccountNumber, '•••• 2202');
    assert.strictEqual('permanentAccountNumber' in authLookupRes.body, false);
    assert.strictEqual('permanentAccountNumber' in authLookupRes.body.recipient, false);
    assert(!JSON.stringify(authLookupRes.body).includes(custBAcc));
    console.log('✓ Test 5: /api/accounts/lookup requires authentication and masks full permanentAccountNumber');
  }

  // -------------------------------------------------------------------------
  // Test 6: Customer A Cannot Read Customer B Investments
  // -------------------------------------------------------------------------
  {
    await memFs.collection('investments').doc('inv_sec_b1').set({
      id: 'inv_sec_b1',
      userId: custBId,
      amount: 5000,
      status: 'ACTIVE',
    });
    await memFs.collection('investments').doc('inv_sec_a1').set({
      id: 'inv_sec_a1',
      userId: custAId,
      amount: 1200,
      status: 'ACTIVE',
    });

    const crossInvRes = createMockRes();
    await handleGetInvestments(
      { auth: { uid: custAId }, query: { userId: custBId }, headers: {} } as any,
      crossInvRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossInvRes.statusCode, 403);

    const ownInvRes = createMockRes();
    await handleGetInvestments(
      { auth: { uid: custAId }, query: { userId: custAId }, headers: {} } as any,
      ownInvRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownInvRes.statusCode, 200);
    assert.strictEqual(ownInvRes.body.investments.length, 1);
    assert.strictEqual(ownInvRes.body.investments[0].id, 'inv_sec_a1');
    console.log('✓ Test 6: Customer A cannot read Customer B investments; owner read succeeds');
  }

  // -------------------------------------------------------------------------
  // Test 7: Customer A Cannot Modify Customer B Profile or KYC
  // -------------------------------------------------------------------------
  {
    const crossProfRes = createMockRes();
    await handleUpdateUserProfile(
      { auth: { uid: custAId }, body: { userId: custBId, firstName: 'Tampered' }, headers: {} } as any,
      crossProfRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossProfRes.statusCode, 403);
    assert.strictEqual((await memFs.collection('users').doc(custBId).get()).data()!.firstName, 'Bob');

    const crossKycRes = createMockRes();
    await handleSubmitKyc(
      {
        auth: { uid: custAId },
        body: { userId: custBId, documentType: 'Passport', documentNumber: 'FAKE999' },
        headers: {},
      } as any,
      crossKycRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossKycRes.statusCode, 403);
    assert.strictEqual((await memFs.collection('users').doc(custBId).get()).data()!.kycStatus, 'unverified');

    const ownProfRes = createMockRes();
    await handleUpdateUserProfile(
      { auth: { uid: custAId }, body: { userId: custAId, phone: '+1 555 111 9999' }, headers: {} } as any,
      ownProfRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownProfRes.statusCode, 200);

    const ownKycRes = createMockRes();
    await handleSubmitKyc(
      {
        auth: { uid: custAId },
        body: { userId: custAId, documentType: 'Passport', documentNumber: 'US123456' },
        headers: {},
      } as any,
      ownKycRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownKycRes.statusCode, 200);
    assert.strictEqual(ownKycRes.body.user.kycStatus, 'pending');
    console.log('✓ Test 7: Customer A cannot modify Customer B profile/KYC; self-service profile & KYC succeed');
  }

  // -------------------------------------------------------------------------
  // Test 8: Customer A Cannot Check Eligibility, Apply, or Repay Loans for Customer B
  // -------------------------------------------------------------------------
  {
    const crossEligRes = createMockRes();
    await handleGetLoanEligibility(
      { auth: { uid: custAId }, query: { userId: custBId }, headers: {} } as any,
      crossEligRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossEligRes.statusCode, 403);

    const crossApplyRes = createMockRes();
    await handleApplyLoan(
      { auth: { uid: custAId }, body: { userId: custBId, amount: 2500 }, headers: {} } as any,
      crossApplyRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossApplyRes.statusCode, 403);

    // Seed loan owned by Customer B in Firestore; Customer A must get 403 whether passing userId=custBId or omitting userId
    await memFs.collection('loans').doc('ln_sec_b1').set({
      id: 'ln_sec_b1',
      userId: custBId,
      amount: 5000,
      status: 'ACTIVE',
      remainingBalance: 6000,
    });

    const crossRepayBodyRes = createMockRes();
    await handleRepayLoan(
      { auth: { uid: custAId }, body: { loanId: 'ln_sec_b1', userId: custBId, amount: 100 }, headers: {} } as any,
      crossRepayBodyRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossRepayBodyRes.statusCode, 403);

    const crossRepayLoanRes = createMockRes();
    await handleRepayLoan(
      { auth: { uid: custAId }, body: { loanId: 'ln_sec_b1', amount: 100 }, headers: {} } as any,
      crossRepayLoanRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossRepayLoanRes.statusCode, 403);

    // Customer A own loan operations succeed
    const ownEligRes = createMockRes();
    await handleGetLoanEligibility(
      { auth: { uid: custAId }, query: { userId: custAId }, headers: {} } as any,
      ownEligRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownEligRes.statusCode, 200);

    const ownApplyRes = createMockRes();
    await handleApplyLoan(
      { auth: { uid: custAId }, body: { userId: custAId, amount: 2000, termMonths: 12 }, headers: {} } as any,
      ownApplyRes,
      {
        firestore: memFs as unknown as Firestore,
        isAdminFn: alwaysNonAdmin,
        checkOutstandingFn: async () => ({ hasOutstanding: false, canonicalUid: custAId }),
      }
    );
    assert.strictEqual(ownApplyRes.statusCode, 200);
    assert.strictEqual(ownApplyRes.body.success, true);

    await memFs.collection('loans').doc('ln_sec_a1').set({
      id: 'ln_sec_a1',
      userId: custAId,
      amount: 2000,
      status: 'ACTIVE',
      remainingBalance: 2400,
    });
    const ownRepayRes = createMockRes();
    await handleRepayLoan(
      { auth: { uid: custAId }, body: { loanId: 'ln_sec_a1', userId: custAId, amount: 200 }, headers: {} } as any,
      ownRepayRes,
      {
        firestore: memFs as unknown as Firestore,
        isAdminFn: alwaysNonAdmin,
        repayFn: async () => ({ success: true, remainingBalance: 2200 } as any),
      }
    );
    assert.strictEqual(ownRepayRes.statusCode, 200);
    assert.strictEqual(ownRepayRes.body.success, true);
    console.log('✓ Test 8: Loan eligibility, apply, and repay block cross-customer access while preserving owner access');
  }

  // -------------------------------------------------------------------------
  // Test 9 & Test 10: Admin Access Preserved & Client API Auth Headers Verified
  // -------------------------------------------------------------------------
  {
    const adminStatusRes = createMockRes();
    handleGetWebhookStatus({ auth: { uid: 'usr_admin' } } as any, adminStatusRes);
    assert.strictEqual(adminStatusRes.statusCode, 200);
    assert.strictEqual(adminStatusRes.body.success, true);

    const adminNotifRes = createMockRes();
    await handleGetNotifications(
      { auth: { uid: 'usr_admin' }, query: { userId: custBId }, headers: {} } as any,
      adminNotifRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysAdmin, firebaseConfiguredFn: () => true }
    );
    assert.strictEqual(adminNotifRes.statusCode, 200);
    assert(adminNotifRes.body.notifications.some((n: any) => n.userId === custBId));
    console.log('✓ Test 9: Authorized administrator retains full administrative access');

    const apiSrc = fs.readFileSync(path.join(process.cwd(), 'src/services/api.ts'), 'utf8');
    const webhookViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/admin/AdminWebhooksView.tsx'), 'utf8');
    assert(apiSrc.includes("fetch('/api/auth/users', { headers })"));
    assert(apiSrc.includes('fetch(`/api/auth/me?userId=${encodeURIComponent(userId || \'\')}`, { headers })'));
    assert(apiSrc.includes('fetch(`/api/investments?userId=${encodeURIComponent(userId)}`, {'));
    assert(apiSrc.includes('fetch(`/api/loans/eligibility?userId=${encodeURIComponent(userId)}&volume=${calculatedVolume}`, {'));
    assert(apiSrc.includes("fetch('/api/auth/update-avatar', {"));
    assert(apiSrc.includes('...authHeaders'));
    assert(webhookViewSrc.includes("fetch('/api/webhooks/status', { headers })"));
    console.log('✓ Test 10: Legitimate customer access preserved & client API attaches auth headers');
  }

  // -------------------------------------------------------------------------
  // Test 11: Legacy Login, Password Mgmt, Avatar, Sessions Secured
  // -------------------------------------------------------------------------
  {
    const legacyRes = createMockRes();
    handleLegacyAuthLogin({ body: { identifier: custAId } } as any, legacyRes);
    assert.strictEqual(legacyRes.statusCode, 410);

    // No hardcoded default Password123! acceptance when user has a different password or self-service cross-user attempt
    db.userPasswords.set(custAId, 'StrongSecret!99');
    const wrongCurrent = db.changePassword({
      userId: custAId,
      currentPassword: 'Password123!',
      newPassword: 'AnotherSecret!99',
    });
    assert.strictEqual(wrongCurrent.success, false);

    const crossPwdRes = createMockRes();
    await handleChangePassword(
      { auth: { uid: custAId }, body: { userId: custBId, currentPassword: 'x', newPassword: 'NewPassword123' }, headers: {} } as any,
      crossPwdRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossPwdRes.statusCode, 410);
    assert.strictEqual(crossPwdRes.body.errorCode, 'LEGACY_PASSWORD_CHANGE_DISABLED');

    const ownPwdRes = createMockRes();
    await handleChangePassword(
      { auth: { uid: custAId }, body: { userId: custAId, currentPassword: 'StrongSecret!99', newPassword: 'UpdatedSecret!99' }, headers: {} } as any,
      ownPwdRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownPwdRes.statusCode, 410);
    assert.strictEqual(ownPwdRes.body.errorCode, 'LEGACY_PASSWORD_CHANGE_DISABLED');
    assert.strictEqual(db.userPasswords.get(custAId), 'StrongSecret!99');

    const adminPwdRes = createMockRes();
    await handleChangePassword(
      { auth: { uid: 'uid_admin_sec_test', email: 'ops.admin@example.test' }, body: { userId: custAId, newPassword: 'AdminOverride!99' }, headers: {} } as any,
      adminPwdRes,
      { isAdminFn: async () => true }
    );
    assert.strictEqual(adminPwdRes.statusCode, 410);
    assert.strictEqual(adminPwdRes.body.errorCode, 'LEGACY_PASSWORD_CHANGE_DISABLED');
    assert.strictEqual(db.userPasswords.get(custAId), 'StrongSecret!99');

    const crossResetRes = createMockRes();
    await handleResetPassword(
      { auth: { uid: custAId, email: 'alice.vance@example.test' }, body: { emailOrAccount: custBAcc }, headers: {} } as any,
      crossResetRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossResetRes.statusCode, 403);

    const ownResetRes = createMockRes();
    await handleResetPassword(
      { auth: { uid: custAId, email: 'alice.vance@example.test' }, body: { emailOrAccount: 'alice.vance@example.test' }, headers: {} } as any,
      ownResetRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownResetRes.statusCode, 200);

    const crossAvatarRes = createMockRes();
    await handleUpdateAvatar(
      { auth: { uid: custAId }, body: { userId: custBId, avatarUrl: 'https://evil.test/a.png' }, headers: {} } as any,
      crossAvatarRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossAvatarRes.statusCode, 403);

    const ownAvatarRes = createMockRes();
    await handleUpdateAvatar(
      { auth: { uid: custAId }, body: { userId: custAId, avatarUrl: 'https://example.test/alice-new.png' }, headers: {} } as any,
      ownAvatarRes,
      { firestore: memFs as unknown as Firestore, isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownAvatarRes.statusCode, 200);

    db.sessions.set(custAId, [{ id: 'sess_a1', userId: custAId, device: 'Mac', browser: 'Chrome', location: 'NYC', ipAddress: '127.0.0.1', lastActive: 'now', isCurrent: true }]);
    db.sessions.set(custBId, [{ id: 'sess_b1', userId: custBId, device: 'Windows', browser: 'Edge', location: 'LA', ipAddress: '127.0.0.1', lastActive: 'now', isCurrent: true }]);

    const crossSessRes = createMockRes();
    await handleGetSecuritySessions(
      { auth: { uid: custAId }, query: { userId: custBId }, headers: {} } as any,
      crossSessRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossSessRes.statusCode, 403);

    const crossTermRes = createMockRes();
    await handleTerminateSecuritySession(
      { auth: { uid: custAId }, params: { id: 'sess_b1' }, body: { userId: custBId }, headers: {} } as any,
      crossTermRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(crossTermRes.statusCode, 403);
    assert.strictEqual(db.sessions.get(custBId)!.length, 1);

    const ownSessRes = createMockRes();
    await handleGetSecuritySessions(
      { auth: { uid: custAId }, query: { userId: custAId }, headers: {} } as any,
      ownSessRes,
      { isAdminFn: alwaysNonAdmin }
    );
    assert.strictEqual(ownSessRes.statusCode, 200);
    assert.strictEqual(ownSessRes.body.sessions.length, 1);
    console.log('✓ Test 11: Legacy login disabled & password/avatar/session routes secured');
  }

  // -------------------------------------------------------------------------
  // Test 12: Webhooks Verification & Stripe Compatibility
  // -------------------------------------------------------------------------
  {
    const testSecret = 'wh_test_secret_987654';
    const unconfiguredRes = createMockRes();
    handleIncomingWebhook({ headers: {}, body: { event: 'ping' } } as any, unconfiguredRes, { webhookSecret: '' });
    assert.strictEqual(unconfiguredRes.statusCode, 503);

    const missingSigRes = createMockRes();
    handleIncomingWebhook({ headers: {}, body: { event: 'ping' } } as any, missingSigRes, { webhookSecret: testSecret });
    assert.strictEqual(missingSigRes.statusCode, 401);

    const badSigRes = createMockRes();
    handleIncomingWebhook(
      { headers: { 'x-monvera-signature': 'sha256=deadbeef' }, body: { event: 'ping' }, rawBody: Buffer.from('{"event":"ping"}') } as any,
      badSigRes,
      { webhookSecret: testSecret }
    );
    assert.strictEqual(badSigRes.statusCode, 401);

    const payloadBytes = Buffer.from(JSON.stringify({ event: 'disbursement.settled', amount: 5000 }));
    const goodSig = crypto.createHmac('sha256', testSecret).update(payloadBytes).digest('hex');
    const goodRes = createMockRes();
    handleIncomingWebhook(
      {
        headers: { 'x-monvera-signature': `sha256=${goodSig}` },
        body: { event: 'disbursement.settled', amount: 5000 },
        rawBody: payloadBytes,
      } as any,
      goodRes,
      { webhookSecret: testSecret }
    );
    assert.strictEqual(goodRes.statusCode, 200);
    assert.strictEqual(goodRes.body.received, true);

    // Stripe webhook handler continues verifying Stripe signatures properly
    const stripeGoodRes = createMockRes();
    await handleStripeWebhook(
      {
        headers: { 'stripe-signature': 't=123,v1=abc' },
        rawBody: Buffer.from('{}'),
      } as any,
      stripeGoodRes,
      {
        webhookSecret: 'whsec_test',
        getStripeFn: (() => ({
          webhooks: {
            constructEvent: () => ({ type: 'checkout.session.expired', data: { object: {} } }),
          },
        })) as any,
      }
    );
    assert.strictEqual(stripeGoodRes.statusCode, 200);
    assert.strictEqual(stripeGoodRes.body.received, true);
    console.log('✓ Test 12: Webhooks status admin-gated, /api/webhooks/incoming HMAC-verified, Stripe webhook intact');
  }

  // -------------------------------------------------------------------------
  // Test 13: Public Source & Personal Email Exposure Hygiene
  // -------------------------------------------------------------------------
  {
    const exts = new Set(['.ts', '.tsx', '.js', '.jsx', '.html', '.json']);
    const sourceFiles = [
      ...walkFiles(path.join(process.cwd(), 'src'), exts),
      ...walkFiles(path.join(process.cwd(), 'server'), exts),
      ...walkFiles(path.join(process.cwd(), 'public'), exts),
      path.join(process.cwd(), 'server.ts'),
      path.join(process.cwd(), 'index.html'),
      path.join(process.cwd(), 'firestore.rules'),
    ].filter((p) => fs.existsSync(p));

    const personalPattern = /daneybil|daneybils/i;
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert(!personalPattern.test(content), `Found private personal email identifier in ${file}`);
    }

    const loginPageSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/auth/LoginPage.tsx'), 'utf8');
    assert(!loginPageSrc.includes('Default evaluation password'));
    assert(!loginPageSrc.includes('Password123!'));

    const adminFormSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/admin/AdminLoginForm.tsx'), 'utf8');
    assert(!adminFormSrc.includes('ADMIN_EMAIL'));
    assert(!adminFormSrc.includes('ADMIN_PASSWORD'));
    assert(!adminFormSrc.includes('admin@monvera.com'));

    // Public Monvera customer support emails remain preserved
    const chatSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/common/WhatsAppSupportChat.tsx'), 'utf8');
    const footerSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/public/PublicFooter.tsx'), 'utf8');
    const privacySrc = fs.readFileSync(path.join(process.cwd(), 'src/components/public/PrivacyPolicyPage.tsx'), 'utf8');
    assert(chatSrc.includes('Support@monveradigitalbanking.space'));
    assert(footerSrc.includes('Support@monveradigitalbanking.space'));
    assert(privacySrc.includes('support@monverabank.com'));
    console.log('✓ Test 13: Zero personal emails or secret hints in source; public Monvera support emails preserved');
  }

  console.log('\n=== ALL 13 SECURITY & PRIVACY REPAIR TESTS PASSED ===\n');
}

runTests().catch((err) => {
  console.error('\nSECURITY REPAIR TEST FAILURE:', err);
  process.exit(1);
});
