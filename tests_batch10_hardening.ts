import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  handleGetAdminCustomers,
  reconcileSupportMessageRecord,
} from './server';
import {
  createAdminSessionToken,
  verifyAdminSessionToken,
  evaluateRequireAdminAuth,
  isAdminSessionSaltMissingInProduction,
} from './server/authMiddleware';
import {
  getGrantFundingReserveLedger,
  listAdminGrantApplications,
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_RESERVE_LEDGER_COLLECTION,
  GRANT_COLLECTION,
} from './server/grantService';
import {
  reconcileClientChatMessage,
  clearSupportChatLocalCache,
} from './src/services/firestoreSync';

function createMockRes() {
  const res: any = {
    statusCode: 200,
    body: null,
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

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
    removeItem(k: string) {
      store.delete(k);
    },
    clear() {
      store.clear();
    },
    _dump() {
      return Object.fromEntries(store.entries());
    },
  };
}

function createReadOnlyDirectoryFirestore(
  users: Record<string, any>,
  accounts: Record<string, any>
) {
  let writeCount = 0;
  const makeSnap = (map: Record<string, any>) => {
    const entries = Object.entries(map);
    const docs = entries.map(([id, data]) => ({
      id,
      exists: true,
      data: () => ({ ...data }),
    }));
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
      forEach: (cb: (d: any) => void) => docs.forEach(cb),
    };
  };
  return {
    _getWriteCount: () => writeCount,
    collection: (name: string) => ({
      get: async () => {
        if (name === 'users') return makeSnap(users);
        if (name === 'accounts') return makeSnap(accounts);
        return makeSnap({});
      },
      doc: () => ({
        set: async () => { writeCount++; throw new Error('READ_ONLY_VIOLATION:set'); },
        update: async () => { writeCount++; throw new Error('READ_ONLY_VIOLATION:update'); },
        delete: async () => { writeCount++; throw new Error('READ_ONLY_VIOLATION:delete'); },
      }),
    }),
  };
}

function createQuerySpyFirestore(
  collections: Record<string, Record<string, any>>,
  options?: { throwIndexErrorOnOrdered?: boolean }
) {
  const queryLog: Array<{ col: string; ops: string[] }> = [];

  const makeQuery = (
    col: string,
    ops: string[] = [],
    filters: Array<[string, string, any]> = [],
    orderField?: string,
    orderDir?: 'asc' | 'desc',
    cursorVal?: any,
    limitVal?: number
  ): any => ({
    where: (field: string, op: string, val: any) =>
      makeQuery(col, [...ops, `where(${field}${op}${val})`], [...filters, [field, op, val]], orderField, orderDir, cursorVal, limitVal),
    orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
      makeQuery(col, [...ops, `orderBy(${field},${dir})`], filters, field, dir, cursorVal, limitVal),
    startAfter: (val: any) =>
      makeQuery(col, [...ops, `startAfter(${val})`], filters, orderField, orderDir, val, limitVal),
    limit: (n: number) =>
      makeQuery(col, [...ops, `limit(${n})`], filters, orderField, orderDir, cursorVal, n),
    get: async () => {
      queryLog.push({ col, ops });
      if (options?.throwIndexErrorOnOrdered && orderField) {
        const err: any = new Error('The query requires an index (FAILED_PRECONDITION).');
        err.code = 9;
        throw err;
      }
      let docs = Object.entries(collections[col] || {}).map(([id, data]) => ({
        id,
        exists: true,
        data: () => ({ ...data }),
      }));
      for (const [field, op, val] of filters) {
        if (op === '==') docs = docs.filter((d) => d.data()[field] === val);
      }
      if (orderField) {
        docs.sort((a, b) => {
          const av = String(a.data()[orderField] || '');
          const bv = String(b.data()[orderField] || '');
          return orderDir === 'desc' ? bv.localeCompare(av) : av.localeCompare(bv);
        });
      }
      if (cursorVal !== undefined && orderField) {
        const cStr = String(cursorVal);
        docs = docs.filter((d) => {
          const dv = String(d.data()[orderField] || '');
          return orderDir === 'desc' ? dv < cStr : dv > cStr;
        });
      }
      if (limitVal !== undefined) {
        docs = docs.slice(0, limitVal);
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    },
  });

  return {
    _queryLog: queryLog,
    collection: (col: string) => {
      const q = makeQuery(col);
      return {
        ...q,
        doc: (id: string) => ({
          id,
          get: async () => {
            const data = collections[col]?.[id];
            return { id, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
          },
        }),
      };
    },
  };
}

async function runTests() {
  console.log('Running MONVERA Batch 10 Security, Customer Directory & Reliability Tests (13 Cases)...\n');
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`✓ ${passed}. ${name}`);
  };

  // 1–4. Customer directory completeness, classification, admin exclusion, and read-only safety
  let dirResBody: any;
  const dirFs = createReadOnlyDirectoryFirestore(
    {
      uid_cust_full: {
        email: 'full@monvera.test',
        fullName: 'Full Customer',
        role: 'customer',
        permanentAccountNumber: '1111222233',
        createdAt: '2026-10-01T10:00:00.000Z',
      },
      uid_cust_pending: {
        email: 'pending@monvera.test',
        fullName: 'Pending Ledger',
        role: 'customer',
        createdAt: '2026-11-01T10:00:00.000Z',
      },
      uid_admin_doc: {
        email: 'admin@monvera.test',
        fullName: 'Platform Admin',
        role: 'admin',
      },
      uid_orphan: {
        email: 'orphan@monvera.test',
        fullName: 'Orphaned Profile',
        role: 'customer',
      },
    },
    {
      uid_cust_full: {
        userId: 'uid_cust_full',
        checkingBalance: 2500,
        totalBalance: 2500,
        availableBalance: 2500,
      },
    }
  );
  const mockAuth = {
    listUsers: async () => ({
      users: [
        { uid: 'uid_cust_full', email: 'full@monvera.test', emailVerified: true, metadata: { creationTime: '2026-10-01T10:00:00.000Z' } },
        { uid: 'uid_cust_pending', email: 'pending@monvera.test', emailVerified: true, metadata: { creationTime: '2026-11-01T10:00:00.000Z' } },
        { uid: 'uid_auth_only', email: 'authonly@monvera.test', displayName: 'Auth Only User', emailVerified: false, disabled: false, metadata: { creationTime: '2026-12-01T10:00:00.000Z' } },
        { uid: 'uid_admin_claim', email: 'ops@monvera.test', customClaims: { admin: true }, metadata: { creationTime: '2026-09-01T10:00:00.000Z' } },
        { uid: 'uid_super_claim', email: 'super@monvera.test', customClaims: { role: 'super_admin' }, metadata: { creationTime: '2026-09-01T10:00:00.000Z' } },
        { uid: 'uid_admin_doc', email: 'admin@monvera.test', metadata: { creationTime: '2026-09-01T10:00:00.000Z' } },
      ],
      pageToken: undefined,
    }),
  };

  await check('Firebase Auth-only users appear accurately with PENDING_PROVISIONING and zero invented balances', async () => {
    const res = createMockRes();
    await handleGetAdminCustomers(
      { auth: { uid: 'uid_caller_admin', email: 'caller@monvera.test' } } as any,
      res,
      {
        firestore: dirFs as any,
        adminAuth: mockAuth as any,
        isFirebaseAdminConfiguredFn: () => true,
        adminEmails: ['admin@monvera.test'],
        adminUids: ['uid_caller_admin'],
      }
    );
    assert.equal(res.statusCode, 200);
    dirResBody = res.body;
    assert.equal(dirResBody.authCrossCheckAvailable, true);
    assert.equal(dirResBody.authCrossCheckWarning, null);

    const authOnly = dirResBody.customers.find((c: any) => c.id === 'uid_auth_only');
    assert.ok(authOnly, 'Auth-only user must be included in customer directory');
    assert.equal(authOnly.accountClassification, 'PENDING_PROVISIONING');
    assert.equal(authOnly.profileExists, false);
    assert.equal(authOnly.hasAccountLedger, false);
    assert.equal(authOnly.authVerified, true);
    assert.equal(authOnly.email, 'authonly@monvera.test');
    assert.equal(authOnly.balanceMetrics.totalBalance, 0);
    assert.equal(authOnly.balanceMetrics.checkingBalance, 0);
    assert.equal(authOnly.permanentAccountNumber, undefined);
  });

  await check('Existing Firestore-backed customers and orphaned profiles remain accurately classified', () => {
    const full = dirResBody.customers.find((c: any) => c.id === 'uid_cust_full');
    const pending = dirResBody.customers.find((c: any) => c.id === 'uid_cust_pending');
    const orphan = dirResBody.orphanedProfiles.find((c: any) => c.id === 'uid_orphan');
    assert.equal(full.accountClassification, 'GENUINE');
    assert.equal(full.profileExists, true);
    assert.equal(full.balanceMetrics.checkingBalance, 2500);
    assert.equal(pending.accountClassification, 'PENDING_PROVISIONING');
    assert.equal(pending.profileExists, true);
    assert.equal(orphan.accountClassification, 'ORPHANED_PROFILE');
  });

  await check('Administrator and super-administrator accounts remain excluded', () => {
    const ids = new Set(dirResBody.customers.map((c: any) => c.id));
    assert.ok(!ids.has('uid_admin_doc'));
    assert.ok(!ids.has('uid_admin_claim'));
    assert.ok(!ids.has('uid_super_claim'));
    assert.ok(!ids.has('uid_caller_admin'));
  });

  await check('Customer directory performs zero writes (strictly read-only)', () => {
    assert.equal(dirFs._getWriteCount(), 0);
  });

  // 5 & 6. Support message readAt preservation & monotonic status progression (server + client)
  await check('Support message readAt and deliveredAt survive server & client cache reconciliation', () => {
    const serverMerged1 = reconcileSupportMessageRecord(
      { id: 'm1', userId: 'u1', status: 'read', readAt: '2026-12-28T01:00:00.000Z', message: 'Hi' },
      { id: 'm1', userId: 'u1', status: 'sent', message: 'Hi' }
    );
    assert.equal(serverMerged1.status, 'read');
    assert.equal(serverMerged1.readAt, '2026-12-28T01:00:00.000Z');

    const serverMerged2 = reconcileSupportMessageRecord(
      { id: 'm2', userId: 'u1', status: 'sent', message: 'Hi' },
      { id: 'm2', userId: 'u1', status: 'read', readAt: '2026-12-28T02:00:00.000Z', message: 'Hi' }
    );
    assert.equal(serverMerged2.status, 'read');
    assert.equal(serverMerged2.readAt, '2026-12-28T02:00:00.000Z');

    const clientMerged = reconcileClientChatMessage(
      { id: 'm3', userId: 'u1', sender: 'user', senderName: 'U', message: 'Hi', timestamp: '2026-12-28T00:00:00.000Z', status: 'read', readAt: '2026-12-28T03:00:00.000Z' } as any,
      { id: 'm3', userId: 'u1', sender: 'user', senderName: 'U', message: 'Hi', timestamp: '2026-12-28T00:00:00.000Z', status: 'delivered' } as any
    ) as any;
    assert.equal(clientMerged.status, 'read');
    assert.equal(clientMerged.readAt, '2026-12-28T03:00:00.000Z');
  });

  await check('Message status transitions remain strictly monotonic (sent -> delivered -> read)', () => {
    // Server: sent -> delivered -> read; never downgrade
    assert.equal(reconcileSupportMessageRecord({ status: 'sent' }, { status: 'delivered' }).status, 'delivered');
    assert.equal(reconcileSupportMessageRecord({ status: 'delivered' }, { status: 'sent' }).status, 'delivered');
    assert.equal(reconcileSupportMessageRecord({ status: 'delivered' }, { status: 'read' }).status, 'read');
    assert.equal(reconcileSupportMessageRecord({ status: 'read' }, { status: 'delivered' }).status, 'read');
    assert.equal(reconcileSupportMessageRecord({ status: 'read' }, { status: 'sent' }).status, 'read');

    // Client: sent -> delivered -> read; never downgrade
    const base = { id: 'm', userId: 'u', sender: 'user' as const, senderName: 'U', message: 'x', timestamp: '2026-12-28T00:00:00.000Z' };
    assert.equal(reconcileClientChatMessage({ ...base, status: 'sent' }, { ...base, status: 'delivered' }).status, 'delivered');
    assert.equal(reconcileClientChatMessage({ ...base, status: 'delivered' }, { ...base, status: 'sent' }).status, 'delivered');
    assert.equal(reconcileClientChatMessage({ ...base, status: 'delivered' }, { ...base, status: 'read' }).status, 'read');
    assert.equal(reconcileClientChatMessage({ ...base, status: 'read' }, { ...base, status: 'delivered' }).status, 'read');
  });

  // 7 & 8. Production admin session fail-closed without ADMIN_SESSION_SALT + works when configured
  const savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    RAILWAY_ENVIRONMENT: process.env.RAILWAY_ENVIRONMENT,
    VERCEL_ENV: process.env.VERCEL_ENV,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
    ADMIN_SESSION_SALT: process.env.ADMIN_SESSION_SALT,
    ADMIN_EMAILS: process.env.ADMIN_EMAILS,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };

  await check('Production admin sessions fail closed when ADMIN_SESSION_SALT is missing or equals legacy dev fallback', async () => {
    try {
      process.env.NODE_ENV = 'production';
      process.env.ADMIN_PASSWORD = 'TestProdPassword!2026';
      process.env.ADMIN_EMAILS = 'ops@monvera.test';
      delete process.env.ADMIN_SESSION_SALT;

      assert.equal(isAdminSessionSaltMissingInProduction(), true);
      assert.equal(createAdminSessionToken('uid_ops', 'ops@monvera.test'), null);
      const checkMissing = verifyAdminSessionToken('abc.def', 'uid_ops', 'ops@monvera.test');
      assert.equal(checkMissing.valid, false);
      assert.match(checkMissing.reason || '', /ADMIN_SESSION_SALT/);

      const res = createMockRes();
      await evaluateRequireAdminAuth(
        { headers: { authorization: 'Bearer tok' } } as any,
        res,
        () => { throw new Error('must not call next'); },
        { isFirebaseConfiguredFn: () => true, verifyIdTokenFn: async () => ({ uid: 'uid_ops', email: 'ops@monvera.test' }) }
      );
      assert.equal(res.statusCode, 503);
      assert.equal(res.body.errorCode, 'CONFIG_UNAVAILABLE');
      assert.ok(!JSON.stringify(res.body).includes('TestProdPassword!2026'));

      // Legacy static fallback must ALSO be rejected in production
      process.env.ADMIN_SESSION_SALT = 'monvera-admin-auth-secure-hmac-salt-v1';
      assert.equal(isAdminSessionSaltMissingInProduction(), true);
      assert.equal(createAdminSessionToken('uid_ops', 'ops@monvera.test'), null);
    } finally {
      restoreEnv();
    }
  });

  await check('Properly configured production admin authentication creates and verifies tokens normally', async () => {
    try {
      process.env.NODE_ENV = 'production';
      process.env.ADMIN_PASSWORD = 'TestProdPassword!2026';
      process.env.ADMIN_SESSION_SALT = 'b10-unique-high-entropy-salt-example-998877';
      process.env.ADMIN_EMAILS = 'ops@monvera.test';

      assert.equal(isAdminSessionSaltMissingInProduction(), false);
      const token = createAdminSessionToken('uid_ops', 'ops@monvera.test');
      assert.ok(token, 'Expected valid session token when dedicated salt is configured');
      const v = verifyAdminSessionToken(token!, 'uid_ops', 'ops@monvera.test');
      assert.equal(v.valid, true);

      let nextCalled = false;
      const res = createMockRes();
      await evaluateRequireAdminAuth(
        { headers: { authorization: 'Bearer tok', 'x-admin-session': token! } } as any,
        res,
        () => { nextCalled = true; },
        { isFirebaseConfiguredFn: () => true, verifyIdTokenFn: async () => ({ uid: 'uid_ops', email: 'ops@monvera.test', email_verified: true }) }
      );
      assert.equal(nextCalled, true);
    } finally {
      restoreEnv();
    }
  });

  // 9 & 10. Bounded grant reserve ledger & paginated/filtered grant application queries
  await check('getGrantFundingReserveLedger issues bounded ordered query and falls back safely on missing index', async () => {
    const ledgerDocs: Record<string, any> = {};
    for (let i = 1; i <= 10; i++) {
      ledgerDocs[`e_${i}`] = {
        reserveId: DEFAULT_GRANT_RESERVE_ID,
        action: 'RESERVE_DEPOSIT',
        amount: i * 100,
        balanceAfter: i * 100,
        timestamp: `2026-12-${String(i).padStart(2, '0')}T12:00:00.000Z`,
      };
    }
    ledgerDocs.other_reserve = {
      reserveId: 'other_reserve',
      action: 'RESERVE_DEPOSIT',
      amount: 999,
      balanceAfter: 999,
      timestamp: '2026-12-25T12:00:00.000Z',
    };

    const fsOk = createQuerySpyFirestore({ [GRANT_RESERVE_LEDGER_COLLECTION]: ledgerDocs });
    const entries = await getGrantFundingReserveLedger({ firestore: fsOk as any, isAdminConfigured: () => true }, 3);
    assert.equal(entries.length, 3);
    assert.equal(entries[0].id, 'e_10');
    assert.equal(entries[2].id, 'e_8');
    const ops = fsOk._queryLog[0].ops.join('|');
    assert.ok(ops.includes(`where(reserveId==${DEFAULT_GRANT_RESERVE_ID})`));
    assert.ok(ops.includes('orderBy(timestamp,desc)'));
    assert.ok(ops.includes('limit(3)'));

    // Missing composite index fallback
    const fsNoIdx = createQuerySpyFirestore({ [GRANT_RESERVE_LEDGER_COLLECTION]: ledgerDocs }, { throwIndexErrorOnOrdered: true });
    const fbEntries = await getGrantFundingReserveLedger({ firestore: fsNoIdx as any, isAdminConfigured: () => true }, 4);
    assert.equal(fbEntries.length, 4);
    assert.ok(fbEntries.every((e) => e.reserveId === DEFAULT_GRANT_RESERVE_ID));
  });

  await check('listAdminGrantApplications supports bounded pagination, cursor traversal, and status filtering', async () => {
    const grantDocs: Record<string, any> = {};
    for (let i = 1; i <= 6; i++) {
      grantDocs[`grnt_b10_${i}`] = {
        id: `grnt_b10_${i}`,
        referenceNumber: `MV-B10-${i}`,
        userId: `u_${i}`,
        status: i % 2 === 0 ? 'APPROVED' : 'PENDING_REVIEW',
        paymentStatus: 'AWAITING_FUNDING',
        requestedAmount: 5000,
        submittedAt: `2026-12-${String(i).padStart(2, '0')}T10:00:00.000Z`,
        updatedAt: `2026-12-${String(i).padStart(2, '0')}T10:00:00.000Z`,
        auditTrail: [],
      };
    }
    const fsGrants = createQuerySpyFirestore({
      [GRANT_COLLECTION]: grantDocs,
      users: { u_6: { username: 'alice_b10' } },
    });

    const page1 = await listAdminGrantApplications({ firestore: fsGrants as any, isAdminConfigured: () => true }, { limit: 2 });
    assert.equal(page1.applications.length, 2);
    assert.equal(page1.applications[0].id, 'grnt_b10_6');
    assert.equal(page1.applications[1].id, 'grnt_b10_5');
    assert.equal(page1.applications[0].applicantUsername, 'alice_b10');
    assert.equal(page1.pagination.hasMore, true);
    assert.equal(page1.pagination.nextCursor, '2026-12-05T10:00:00.000Z');

    const page2 = await listAdminGrantApplications(
      { firestore: fsGrants as any, isAdminConfigured: () => true },
      { limit: 2, cursor: page1.pagination.nextCursor! }
    );
    assert.equal(page2.applications.length, 2);
    assert.equal(page2.applications[0].id, 'grnt_b10_4');
    assert.equal(page2.applications[1].id, 'grnt_b10_3');

    const filtered = await listAdminGrantApplications(
      { firestore: fsGrants as any, isAdminConfigured: () => true },
      { status: 'APPROVED', limit: 10 }
    );
    assert.equal(filtered.applications.length, 3);
    assert.ok(filtered.applications.every((a) => a.status === 'APPROVED'));
    assert.equal(filtered.pagination.hasMore, false);
  });

  // 11 & 12. Support chat localStorage privacy on logout and user switch
  await check('clearSupportChatLocalCache removes user & global chat caches on logout without touching preferences', () => {
    const prevStorage = (globalThis as any).localStorage;
    const mem = createMemoryStorage();
    (globalThis as any).localStorage = mem;
    try {
      mem.setItem('monvera_chat_user_a', '[{"id":"m1","userId":"user_a"}]');
      mem.setItem('monvera_typing_user_a', '{"typing":true}');
      mem.setItem('monvera_all_chat_messages', '[{"id":"m1","userId":"user_a"}]');
      mem.setItem('monvera_notif_prefs_user_a', '{"email":true}');
      mem.setItem('monvera_theme', 'dark');

      clearSupportChatLocalCache({ userId: 'user_a' });
      assert.equal(mem.getItem('monvera_chat_user_a'), null);
      assert.equal(mem.getItem('monvera_typing_user_a'), null);
      assert.equal(mem.getItem('monvera_all_chat_messages'), null);
      assert.equal(mem.getItem('monvera_notif_prefs_user_a'), '{"email":true}');
      assert.equal(mem.getItem('monvera_theme'), 'dark');
    } finally {
      if (prevStorage === undefined) delete (globalThis as any).localStorage;
      else (globalThis as any).localStorage = prevStorage;
    }
  });

  await check('Switching authenticated users wipes previous user cached support conversations', () => {
    const prevStorage = (globalThis as any).localStorage;
    const mem = createMemoryStorage();
    (globalThis as any).localStorage = mem;
    try {
      mem.setItem('monvera_chat_user_a', '[{"id":"m1","userId":"user_a","message":"private"}]');
      mem.setItem('monvera_typing_user_a', '{"typing":true}');
      mem.setItem('monvera_all_chat_messages', '[{"id":"m1","userId":"user_a"}]');
      mem.setItem('monvera_chat_user_b', '[{"id":"m2","userId":"user_b","message":"own"}]');

      clearSupportChatLocalCache({ keepUserId: 'user_b' });
      assert.equal(mem.getItem('monvera_chat_user_a'), null);
      assert.equal(mem.getItem('monvera_typing_user_a'), null);
      assert.equal(mem.getItem('monvera_all_chat_messages'), null);
      assert.ok(mem.getItem('monvera_chat_user_b')?.includes('own'));
    } finally {
      if (prevStorage === undefined) delete (globalThis as any).localStorage;
      else (globalThis as any).localStorage = prevStorage;
    }
  });

  // 13. .env.example documentation accuracy (no real secrets)
  await check('.env.example documents NOTIFICATION_WORKER_ENABLED, ADMIN_SESSION_SALT, hosting limits, and supported providers with empty values', () => {
    const envExample = fs.readFileSync(path.resolve('.env.example'), 'utf-8');
    for (const key of [
      'NOTIFICATION_WORKER_ENABLED=',
      'ADMIN_SESSION_SALT=',
      'DISABLE_OUTBOUND_NOTIFICATIONS=',
      'NOTIFICATION_ALLOWLIST_MODE=',
      'NOTIFICATION_ALLOWLIST_UIDS=',
      'RESEND_API_KEY=',
      'SENDGRID_API_KEY=',
      'TWILIO_ACCOUNT_SID=',
      'TERMII_API_KEY=',
      'FCM_SERVER_KEY=',
    ]) {
      assert.ok(envExample.includes(key), `Missing documented key ${key}`);
      const line = envExample.split('\n').find((l) => l.startsWith(key))!;
      assert.equal(line.slice(key.length).trim(), '', `Placeholder ${key} must remain blank (no secrets)`);
    }
    assert.match(envExample, /Vercel|serverless/i, 'Hosting restriction must be documented');
    assert.match(envExample, /production/i, 'Production secret requirement must be documented');
  });

  console.log(`\nALL ${passed}/13 BATCH 10 HARDENING TESTS PASSED (MOCKED IN-MEMORY).`);
  process.exit(0);
}

runTests().catch((err) => {
  console.error('Batch 10 test failed:', err);
  process.exit(1);
});
