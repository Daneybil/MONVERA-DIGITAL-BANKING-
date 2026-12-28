/**
 * MONVERA — SURGICAL NON-CARD TESTS
 * Task 1: Early production ADMIN_SESSION_SALT validation in handleAdminLogin.
 * Task 2: Complete filtered grant admin summary counts across pagination pages & filters.
 */
import assert from 'assert';
import { handleAdminLogin } from './server';
import { AdminLoginRateLimiter } from './server/securityMiddleware';
import {
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  GRANT_RESERVE_LEDGER_COLLECTION,
  listAdminGrantApplications,
} from './server/grantService';

function createMockRes() {
  const headers: Record<string, string> = {};
  const state = { statusCode: 200, body: null as any, headers };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: any) {
      state.body = payload;
      return res;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v);
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
  };
  return { res, state };
}

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function compareAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function createAggregateFirestoreDouble(
  collections: Record<string, Record<string, Record<string, any>>>,
  opts: { throwIndexErrorOnOrdered?: boolean; enableCount?: boolean } = {}
) {
  const countCalls: Array<{ collection: string; filters: Array<{ field: string; val: any }> }> = [];
  const enableCount = opts.enableCount !== false;

  const getStore = (name: string) => {
    if (!collections[name]) collections[name] = {};
    return collections[name];
  };

  const makeSnap = (colName: string, id: string) => {
    const store = getStore(colName);
    const has = Object.prototype.hasOwnProperty.call(store, id);
    return {
      id,
      exists: has,
      data: () => (has ? { ...store[id] } : undefined),
    };
  };

  const makeQuery = (
    colName: string,
    filters: Array<{ field: string; val: any }> = [],
    orderField: string | null = null,
    orderDir: 'asc' | 'desc' = 'desc',
    startAfterArg: any = undefined,
    limitCount: number | null = null
  ) => {
    const applyFilters = () => {
      let docs = Object.entries(getStore(colName)).map(([id]) => makeSnap(colName, id));
      for (const f of filters) {
        docs = docs.filter((d) => (d.data() || {})[f.field] === f.val);
      }
      return docs;
    };

    const qObj: any = {
      where(field: string, op: string, val: any) {
        assert.equal(op, '==');
        return makeQuery(colName, [...filters, { field, val }], orderField, orderDir, startAfterArg, limitCount);
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return makeQuery(colName, filters, field, dir, startAfterArg, limitCount);
      },
      startAfter(cursorVal: any) {
        return makeQuery(colName, filters, orderField, orderDir, cursorVal, limitCount);
      },
      limit(n: number) {
        return makeQuery(colName, filters, orderField, orderDir, startAfterArg, n);
      },
      async get() {
        if (orderField && opts.throwIndexErrorOnOrdered) {
          throw Object.assign(new Error('The query requires an index. (FAILED_PRECONDITION)'), { code: 9 });
        }
        let docs = applyFilters();
        if (orderField) {
          docs.sort((a, b) => {
            const va = String((a.data() || {})[orderField] || '');
            const vb = String((b.data() || {})[orderField] || '');
            const cmp = compareAscii(va, vb);
            const directed = orderDir === 'desc' ? -cmp : cmp;
            if (directed !== 0) return directed;
            return -compareAscii(a.id, b.id);
          });
          if (startAfterArg !== undefined) {
            if (typeof startAfterArg === 'object' && startAfterArg !== null && typeof startAfterArg.id === 'string') {
              const anchorData = (startAfterArg.data && startAfterArg.data()) || {};
              const anchorVal = String(anchorData[orderField] || '');
              const anchorId = startAfterArg.id;
              docs = docs.filter((d) => {
                const dv = String((d.data() || {})[orderField] || '');
                const cmp = compareAscii(dv, anchorVal);
                const directed = orderDir === 'desc' ? -cmp : cmp;
                if (directed > 0) return true;
                if (directed === 0) return -compareAscii(d.id, anchorId) > 0;
                return false;
              });
            } else {
              const cursorVal = String(startAfterArg);
              docs = docs.filter((d) => -compareAscii(String((d.data() || {})[orderField] || ''), cursorVal) > 0);
            }
          }
        }
        if (limitCount !== null) {
          docs = docs.slice(0, limitCount);
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };

    if (enableCount) {
      qObj.count = () => ({
        async get() {
          countCalls.push({ collection: colName, filters: [...filters] });
          const matched = applyFilters();
          return { data: () => ({ count: matched.length }) };
        },
      });
    }

    return qObj;
  };

  return {
    _countCalls: countCalls,
    collection(name: string) {
      const base = makeQuery(name);
      return {
        ...base,
        doc(id: string) {
          return { async get() { return makeSnap(name, id); } };
        },
      };
    },
  };
}

async function run() {
  let passed = 0;
  const check = async (label: string, fn: () => Promise<void>) => {
    await fn();
    passed++;
    console.log(`  ✓ ${label}`);
  };

  console.log('=== SURGICAL NON-CARD TESTS: TASK 1 (SALT) & TASK 2 (GRANT SUMMARY) ===');

  const prodBaseEnv = {
    NODE_ENV: 'production',
    ADMIN_EMAILS: 'admin-salt-test@monvera.test',
    ADMIN_PASSWORD: 'StrongProdPassword!2026',
  };

  const makeSpyAdminAuth = () => {
    const calls = { getUserByEmail: 0, createUser: 0, updateUser: 0, setCustomUserClaims: 0, createCustomToken: 0 };
    const client: any = {
      async getUserByEmail(email: string) {
        calls.getUserByEmail++;
        return { uid: 'uid_admin_salt', email, emailVerified: true, disabled: false };
      },
      async createUser(data: any) {
        calls.createUser++;
        return { uid: 'uid_admin_created', email: data.email, emailVerified: true, disabled: false };
      },
      async updateUser() {
        calls.updateUser++;
        return {};
      },
      async setCustomUserClaims() {
        calls.setCustomUserClaims++;
      },
      async createCustomToken() {
        calls.createCustomToken++;
        return 'mock_custom_token';
      },
    };
    return { calls, client };
  };

  // --- TASK 1 ---
  await check('Task 1.1: Production missing ADMIN_SESSION_SALT returns 503 CONFIG_UNAVAILABLE with zero Firebase Auth calls', async () => {
    await withEnv({ ...prodBaseEnv, ADMIN_SESSION_SALT: undefined }, async () => {
      const { calls, client } = makeSpyAdminAuth();
      const { res, state } = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-salt-test@monvera.test', password: 'StrongProdPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.1' } } as any,
        res,
        {
          rateLimiter: new AdminLoginRateLimiter(),
          configuredEmails: () => ['admin-salt-test@monvera.test'],
          configuredPassword: () => 'StrongProdPassword!2026',
          isFirebaseConfiguredFn: () => true,
          adminAuthClient: client,
        }
      );
      assert.equal(state.statusCode, 503);
      assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
      assert.match(String(state.body.error), /ADMIN_SESSION_SALT/);
      assert.deepEqual(calls, { getUserByEmail: 0, createUser: 0, updateUser: 0, setCustomUserClaims: 0, createCustomToken: 0 });
    });
  });

  await check('Task 1.2: Production legacy salt fails closed with 503 CONFIG_UNAVAILABLE and zero Firebase Auth calls', async () => {
    await withEnv({ ...prodBaseEnv, ADMIN_SESSION_SALT: 'monvera-admin-auth-secure-hmac-salt-v1' }, async () => {
      const { calls, client } = makeSpyAdminAuth();
      const { res, state } = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-salt-test@monvera.test', password: 'StrongProdPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.2' } } as any,
        res,
        {
          rateLimiter: new AdminLoginRateLimiter(),
          configuredEmails: () => ['admin-salt-test@monvera.test'],
          configuredPassword: () => 'StrongProdPassword!2026',
          isFirebaseConfiguredFn: () => true,
          adminAuthClient: client,
        }
      );
      assert.equal(state.statusCode, 503);
      assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
      assert.deepEqual(calls, { getUserByEmail: 0, createUser: 0, updateUser: 0, setCustomUserClaims: 0, createCustomToken: 0 });
    });
  });

  await check('Task 1.3: Production whitespace-only salt fails closed with 503 CONFIG_UNAVAILABLE and zero Firebase Auth calls', async () => {
    await withEnv({ ...prodBaseEnv, ADMIN_SESSION_SALT: '   ' }, async () => {
      const { calls, client } = makeSpyAdminAuth();
      const { res, state } = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-salt-test@monvera.test', password: 'StrongProdPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.3' } } as any,
        res,
        {
          rateLimiter: new AdminLoginRateLimiter(),
          configuredEmails: () => ['admin-salt-test@monvera.test'],
          configuredPassword: () => 'StrongProdPassword!2026',
          isFirebaseConfiguredFn: () => true,
          adminAuthClient: client,
        }
      );
      assert.equal(state.statusCode, 503);
      assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
      assert.deepEqual(calls, { getUserByEmail: 0, createUser: 0, updateUser: 0, setCustomUserClaims: 0, createCustomToken: 0 });
    });
  });

  await check('Task 1.4: Correctly configured production login succeeds normally and mints session + custom token', async () => {
    await withEnv({ ...prodBaseEnv, ADMIN_SESSION_SALT: 'valid-unique-production-salt-value-2026' }, async () => {
      const { calls, client } = makeSpyAdminAuth();
      const { res, state } = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-salt-test@monvera.test', password: 'StrongProdPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.4' } } as any,
        res,
        {
          rateLimiter: new AdminLoginRateLimiter(),
          configuredEmails: () => ['admin-salt-test@monvera.test'],
          configuredPassword: () => 'StrongProdPassword!2026',
          isFirebaseConfiguredFn: () => true,
          adminAuthClient: client,
        }
      );
      assert.equal(state.statusCode, 200);
      assert.equal(state.body.success, true);
      assert.equal(state.body.customToken, 'mock_custom_token');
      assert.ok(typeof state.body.adminSessionToken === 'string' && state.body.adminSessionToken.includes('.'));
      assert.equal(calls.getUserByEmail, 1);
      assert.equal(calls.createUser, 0);
      assert.equal(calls.updateUser, 0);
      assert.equal(calls.setCustomUserClaims, 1);
      assert.equal(calls.createCustomToken, 1);
    });
  });

  // --- TASK 2 ---
  const buildSummaryDataset = () => {
    const specs: Array<{ status: string; paymentStatus: string }> = [
      { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED' },
      { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED' },
      { status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'UNDER_REVIEW', paymentStatus: 'NOT_INITIATED' },
      { status: 'UNDER_REVIEW', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'APPROVED', paymentStatus: 'PAID' },
      { status: 'APPROVED', paymentStatus: 'FAILED' },
      { status: 'REJECTED', paymentStatus: 'NOT_INITIATED' },
      { status: 'PAYMENT_PROCESSING', paymentStatus: 'PAYMENT_PROCESSING' },
      { status: 'PAID', paymentStatus: 'PAID' },
      { status: 'PAID', paymentStatus: 'PAID' },
    ];
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const docs: Record<string, any> = {};
    specs.forEach((spec, idx) => {
      const id = `gs_${String(idx + 1).padStart(2, '0')}`;
      docs[id] = {
        id,
        referenceNumber: `MV-SUM-${idx + 1}`,
        userId: `u_${idx + 1}`,
        status: spec.status,
        paymentStatus: spec.paymentStatus,
        requestedAmount: 1000,
        submittedAt: new Date(baseMs + idx * 60_000).toISOString(),
        updatedAt: new Date(baseMs + idx * 60_000).toISOString(),
        auditTrail: [],
      };
    });
    return docs;
  };

  await check('Task 2.1: Unfiltered paginated list returns complete collection summary across page 1 and cursor page 2', async () => {
    const fsDouble = createAggregateFirestoreDouble({
      [GRANT_COLLECTION]: buildSummaryDataset(),
      [GRANT_RESERVES_COLLECTION]: {},
      [GRANT_RESERVE_LEDGER_COLLECTION]: {},
      users: {},
    });

    const page1 = await listAdminGrantApplications(
      { firestore: fsDouble as any, isAdminConfigured: () => true },
      { limit: 3 }
    );
    assert.equal(page1.applications.length, 3);
    assert.equal(page1.pagination.hasMore, true);
    assert.deepEqual(page1.summary, {
      total: 12,
      pendingReview: 3,
      underReview: 2,
      approved: 3,
      rejected: 1,
      paymentProcessing: 1,
      paid: 2,
    });
    assert.ok(fsDouble._countCalls.length > 0, 'Expected Firestore aggregate count() queries to be used');

    const page2 = await listAdminGrantApplications(
      { firestore: fsDouble as any, isAdminConfigured: () => true },
      { limit: 3, cursor: page1.pagination.nextCursor! }
    );
    assert.equal(page2.applications.length, 3);
    assert.equal(page2.pagination.hasMore, true);
    assert.deepEqual(page2.summary, page1.summary, 'Cursor continuation must preserve complete collection summary');
    // Verify no overlap between page1 and page2
    const ids1 = new Set(page1.applications.map((a) => a.id));
    assert.ok(page2.applications.every((a) => !ids1.has(a.id)));
  });

  await check('Task 2.2: status, paymentStatus, and combined filters produce exact complete summary counts', async () => {
    const fsDouble = createAggregateFirestoreDouble({
      [GRANT_COLLECTION]: buildSummaryDataset(),
      [GRANT_RESERVES_COLLECTION]: {},
      [GRANT_RESERVE_LEDGER_COLLECTION]: {},
      users: {},
    });

    // status filter only (3 APPROVED records, page limit 2)
    const statusRes = await listAdminGrantApplications(
      { firestore: fsDouble as any, isAdminConfigured: () => true },
      { status: 'APPROVED', limit: 2 }
    );
    assert.equal(statusRes.applications.length, 2);
    assert.equal(statusRes.pagination.hasMore, true);
    assert.deepEqual(statusRes.summary, {
      total: 3,
      pendingReview: 0,
      underReview: 0,
      approved: 3,
      rejected: 0,
      paymentProcessing: 0,
      paid: 0,
    });

    // paymentStatus filter only (3 PAID paymentStatus records: 1 APPROVED + 2 PAID, page limit 2)
    const payRes = await listAdminGrantApplications(
      { firestore: fsDouble as any, isAdminConfigured: () => true },
      { paymentStatus: 'PAID', limit: 2 }
    );
    assert.equal(payRes.applications.length, 2);
    assert.equal(payRes.pagination.hasMore, true);
    assert.deepEqual(payRes.summary, {
      total: 3,
      pendingReview: 0,
      underReview: 0,
      approved: 1,
      rejected: 0,
      paymentProcessing: 0,
      paid: 2,
    });

    // combined status + paymentStatus filter (1 APPROVED + PAID record)
    const comboRes = await listAdminGrantApplications(
      { firestore: fsDouble as any, isAdminConfigured: () => true },
      { status: 'APPROVED', paymentStatus: 'PAID', limit: 1 }
    );
    assert.equal(comboRes.applications.length, 1);
    assert.equal(comboRes.pagination.hasMore, false);
    assert.deepEqual(comboRes.summary, {
      total: 1,
      pendingReview: 0,
      underReview: 0,
      approved: 1,
      rejected: 0,
      paymentProcessing: 0,
      paid: 0,
    });
  });

  await check('Task 2.3: Missing-index fallback preserves exact complete summary on page 1 and cursor page 2 without extra reads', async () => {
    const fsFallback = createAggregateFirestoreDouble(
      {
        [GRANT_COLLECTION]: buildSummaryDataset(),
        [GRANT_RESERVES_COLLECTION]: {},
        [GRANT_RESERVE_LEDGER_COLLECTION]: {},
        users: {},
      },
      { throwIndexErrorOnOrdered: true }
    );

    const p1 = await listAdminGrantApplications(
      { firestore: fsFallback as any, isAdminConfigured: () => true },
      { limit: 4 }
    );
    const p2 = await listAdminGrantApplications(
      { firestore: fsFallback as any, isAdminConfigured: () => true },
      { limit: 4, cursor: p1.pagination.nextCursor! }
    );

    const expectedSummary = {
      total: 12,
      pendingReview: 3,
      underReview: 2,
      approved: 3,
      rejected: 1,
      paymentProcessing: 1,
      paid: 2,
    };
    assert.equal(p1.applications.length, 4);
    assert.equal(p2.applications.length, 4);
    assert.deepEqual(p1.summary, expectedSummary);
    assert.deepEqual(p2.summary, expectedSummary, 'Fallback cursor continuation must still return pre-cursor total summary');
    assert.equal(fsFallback._countCalls.length, 0, 'Fallback mode must not execute redundant count() queries');
  });

  console.log(`\nALL ${passed} SURGICAL NON-CARD TESTS PASSED.`);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
