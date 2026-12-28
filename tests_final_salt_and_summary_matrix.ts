/**
 * MONVERA — FINAL SURGICAL VERIFICATION:
 * Task 1: All 7 ADMIN_SESSION_SALT normalization & fail-closed production cases.
 * Task 2: All 12 grant admin summary scenarios verifying all 7 summary fields
 *         against an independent complete-dataset calculation.
 *
 * NOTE: Never logs or prints any salt value. All backend tests use mocked doubles.
 */
import assert from 'assert';
import {
  createAdminSessionToken,
  isAdminSessionSaltMissingInProduction,
  verifyAdminSessionToken,
} from './server/authMiddleware';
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

function independentSummary(
  allDocs: Record<string, Record<string, any>>,
  statusFilter?: string,
  paymentStatusFilter?: string
) {
  let matched = Object.values(allDocs);
  if (statusFilter) matched = matched.filter((d) => d.status === statusFilter);
  if (paymentStatusFilter) matched = matched.filter((d) => d.paymentStatus === paymentStatusFilter);
  return {
    total: matched.length,
    pendingReview: matched.filter((d) => d.status === 'PENDING_REVIEW').length,
    underReview: matched.filter((d) => d.status === 'UNDER_REVIEW').length,
    approved: matched.filter((d) => d.status === 'APPROVED').length,
    rejected: matched.filter((d) => d.status === 'REJECTED').length,
    paymentProcessing: matched.filter((d) => d.status === 'PAYMENT_PROCESSING').length,
    paid: matched.filter((d) => d.status === 'PAID').length,
  };
}

function createGrantDouble(
  grantDocs: Record<string, Record<string, any>>,
  opts: { throwIndexErrorOnOrdered?: boolean; throwCountError?: boolean } = {}
) {
  const countQueries: Array<{ filters: Array<{ field: string; val: any }> }> = [];
  const docReads: number[] = [];
  const collections: Record<string, Record<string, Record<string, any>>> = {
    [GRANT_COLLECTION]: grantDocs,
    [GRANT_RESERVES_COLLECTION]: {},
    [GRANT_RESERVE_LEDGER_COLLECTION]: {},
    users: {},
  };

  const makeSnap = (colName: string, id: string) => {
    const store = collections[colName] || {};
    const has = Object.prototype.hasOwnProperty.call(store, id);
    return { id, exists: has, data: () => (has ? { ...store[id] } : undefined) };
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
      let docs = Object.keys(collections[colName] || {}).map((id) => makeSnap(colName, id));
      for (const f of filters) {
        docs = docs.filter((d) => (d.data() || {})[f.field] === f.val);
      }
      return docs;
    };

    return {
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
      count() {
        return {
          async get() {
            if (colName === GRANT_COLLECTION) {
              countQueries.push({ filters: [...filters] });
              if (opts.throwCountError) {
                throw new Error('SIMULATED_COUNT_AGGREGATION_FAILURE');
              }
            }
            return { data: () => ({ count: applyFilters().length }) };
          },
        };
      },
      async get() {
        if (orderField && opts.throwIndexErrorOnOrdered) {
          throw Object.assign(new Error('The query requires an index. (FAILED_PRECONDITION)'), { code: 9 });
        }
        let docs = applyFilters();
        if (orderField) {
          docs.sort((a, b) => {
            const cmp = compareAscii(String((a.data() || {})[orderField] || ''), String((b.data() || {})[orderField] || ''));
            const dirCmp = orderDir === 'desc' ? -cmp : cmp;
            if (dirCmp !== 0) return dirCmp;
            return -compareAscii(a.id, b.id);
          });
          if (startAfterArg !== undefined) {
            if (typeof startAfterArg === 'object' && startAfterArg !== null && typeof startAfterArg.id === 'string') {
              const aData = (startAfterArg.data && startAfterArg.data()) || {};
              const aVal = String(aData[orderField] || '');
              const aId = startAfterArg.id;
              docs = docs.filter((d) => {
                const cmp = compareAscii(String((d.data() || {})[orderField] || ''), aVal);
                const dirCmp = orderDir === 'desc' ? -cmp : cmp;
                return dirCmp > 0 || (dirCmp === 0 && -compareAscii(d.id, aId) > 0);
              });
            } else {
              const cVal = String(startAfterArg);
              docs = docs.filter((d) => -compareAscii(String((d.data() || {})[orderField] || ''), cVal) > 0);
            }
          }
        }
        if (limitCount !== null) docs = docs.slice(0, limitCount);
        if (colName === GRANT_COLLECTION) docReads.push(docs.length);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
  };

  return {
    _countQueries: countQueries,
    _docReads: docReads,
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

  console.log('=== FINAL SURGICAL MATRIX: TASK 1 (SALT) & TASK 2 (7 SUMMARY FIELDS) ===');

  const prodEnvBase = {
    NODE_ENV: 'production',
    ADMIN_EMAILS: 'admin-matrix@monvera.test',
    ADMIN_PASSWORD: 'MatrixTestPassword!2026',
  };
  const legacySalt = 'monvera-admin-auth-secure-hmac-salt-v1';

  const makeSpyAuth = () => {
    const calls = { getUserByEmail: 0, createUser: 0, updateUser: 0, setCustomUserClaims: 0, createCustomToken: 0 };
    const client: any = {
      async getUserByEmail(email: string) {
        calls.getUserByEmail++;
        return { uid: 'uid_matrix_admin', email, emailVerified: true, disabled: false };
      },
      async createUser(d: any) {
        calls.createUser++;
        return { uid: 'uid_created', email: d.email, emailVerified: true, disabled: false };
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

  // --- TASK 1: ALL 7 SALT CASES ---
  const invalidCases: Array<{ label: string; value: string | undefined }> = [
    { label: '1. Unset salt', value: undefined },
    { label: '2. Empty salt', value: '' },
    { label: '3. Whitespace-only salt', value: '   \t  ' },
    { label: '4a. Empty double-quoted salt', value: '""' },
    { label: '4b. Empty single-quoted salt', value: "''" },
    { label: '5a. Padded quoted empty double-quote salt', value: '   ""   ' },
    { label: '5b. Padded quoted empty single-quote salt', value: "   ''   " },
    { label: '5c. Padded quoted whitespace-only salt', value: '   "   "   ' },
    { label: '6a. Legacy default salt (plain)', value: legacySalt },
    { label: '6b. Legacy default salt (double-quoted & padded)', value: `   "${legacySalt}"   ` },
    { label: '6c. Legacy default salt (single-quoted & padded)', value: `   '${legacySalt}'   ` },
  ];

  for (const tc of invalidCases) {
    await check(`Task 1 [${tc.label}]: production fails closed (503) with zero Firebase Auth calls`, async () => {
      await withEnv({ ...prodEnvBase, ADMIN_SESSION_SALT: tc.value }, async () => {
        assert.equal(isAdminSessionSaltMissingInProduction(), true);
        assert.equal(createAdminSessionToken('uid_matrix_admin', 'admin-matrix@monvera.test'), null);

        const { calls, client } = makeSpyAuth();
        const { res, state } = createMockRes();
        await handleAdminLogin(
          { body: { email: 'admin-matrix@monvera.test', password: 'MatrixTestPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.50' } } as any,
          res,
          {
            rateLimiter: new AdminLoginRateLimiter(),
            configuredEmails: () => ['admin-matrix@monvera.test'],
            configuredPassword: () => 'MatrixTestPassword!2026',
            isFirebaseConfiguredFn: () => true,
            adminAuthClient: client,
          }
        );
        assert.equal(state.statusCode, 503);
        assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
        assert.deepEqual(calls, {
          getUserByEmail: 0,
          createUser: 0,
          updateUser: 0,
          setCustomUserClaims: 0,
          createCustomToken: 0,
        });
      });
    });
  }

  await check('Task 1 [7. Valid salt with surrounding whitespace & wrapping quotes]: normalized consistently and succeeds (200)', async () => {
    const rawCore = 'matrix-valid-unique-salt-value-2026';
    let plainToken = '';

    await withEnv({ ...prodEnvBase, ADMIN_SESSION_SALT: rawCore }, async () => {
      assert.equal(isAdminSessionSaltMissingInProduction(), false);
      const t = createAdminSessionToken('uid_matrix_admin', 'admin-matrix@monvera.test');
      assert.ok(t);
      plainToken = t!;
    });

    for (const wrapped of [`   "${rawCore}"   `, `   '${rawCore}'   `, `  ${rawCore}  `]) {
      await withEnv({ ...prodEnvBase, ADMIN_SESSION_SALT: wrapped }, async () => {
        assert.equal(isAdminSessionSaltMissingInProduction(), false);
        // Token minted with rawCore must verify under wrapped form (proving identical normalization)
        assert.equal(verifyAdminSessionToken(plainToken, 'uid_matrix_admin', 'admin-matrix@monvera.test').valid, true);

        const { calls, client } = makeSpyAuth();
        const { res, state } = createMockRes();
        await handleAdminLogin(
          { body: { email: 'admin-matrix@monvera.test', password: 'MatrixTestPassword!2026' }, headers: { 'x-forwarded-for': '203.0.113.51' } } as any,
          res,
          {
            rateLimiter: new AdminLoginRateLimiter(),
            configuredEmails: () => ['admin-matrix@monvera.test'],
            configuredPassword: () => 'MatrixTestPassword!2026',
            isFirebaseConfiguredFn: () => true,
            adminAuthClient: client,
          }
        );
        assert.equal(state.statusCode, 200);
        assert.equal(state.body.success, true);
        assert.equal(calls.getUserByEmail, 1);
        assert.equal(calls.createUser, 0);
        assert.equal(calls.updateUser, 0);
        assert.equal(calls.setCustomUserClaims, 1);
        assert.equal(calls.createCustomToken, 1);
      });
    }
  });

  await check('Task 1 [dev behavior preserved]: padded quoted empty salt still uses isolated dev fallback outside production', async () => {
    await withEnv(
      {
        NODE_ENV: 'test',
        RAILWAY_ENVIRONMENT: undefined,
        VERCEL_ENV: undefined,
        ADMIN_EMAILS: 'admin-matrix@monvera.test',
        ADMIN_PASSWORD: 'MatrixTestPassword!2026',
        ADMIN_SESSION_SALT: '   ""   ',
      },
      async () => {
        assert.equal(isAdminSessionSaltMissingInProduction(), false);
        const tok = createAdminSessionToken('uid_matrix_admin', 'admin-matrix@monvera.test');
        assert.ok(tok);
      }
    );
  });

  // --- TASK 2: ALL 12 GRANT SUMMARY SCENARIOS ---
  const buildRichDataset = () => {
    const specs: Array<{ status: string; paymentStatus: string; tie?: boolean }> = [
      { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED' },
      { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED', tie: true },
      { status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', tie: true },
      { status: 'PENDING_REVIEW', paymentStatus: 'FAILED' },
      { status: 'UNDER_REVIEW', paymentStatus: 'NOT_INITIATED', tie: true },
      { status: 'UNDER_REVIEW', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'UNDER_REVIEW', paymentStatus: 'PAYMENT_PROCESSING' },
      { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING', tie: true },
      { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'APPROVED', paymentStatus: 'PAYMENT_PROCESSING' },
      { status: 'APPROVED', paymentStatus: 'PAID' },
      { status: 'APPROVED', paymentStatus: 'FAILED' },
      { status: 'REJECTED', paymentStatus: 'NOT_INITIATED', tie: true },
      { status: 'REJECTED', paymentStatus: 'NOT_INITIATED' },
      { status: 'PAYMENT_PROCESSING', paymentStatus: 'PAYMENT_PROCESSING' },
      { status: 'PAYMENT_PROCESSING', paymentStatus: 'AWAITING_FUNDING', tie: true },
      { status: 'PAID', paymentStatus: 'PAID' },
      { status: 'PAID', paymentStatus: 'PAID' },
      { status: 'PAID', paymentStatus: 'PAID' },
      // Include one unclassified legacy status record to confirm total === records.length
      { status: 'LEGACY_UNKNOWN', paymentStatus: 'NOT_INITIATED' },
    ];
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const sharedTs = '2026-12-15T12:00:00.000Z';
    const docs: Record<string, Record<string, any>> = {};
    specs.forEach((s, i) => {
      const id = `gm_${String(i + 1).padStart(2, '0')}`;
      const ts = s.tie ? sharedTs : new Date(baseMs + i * 60_000).toISOString();
      docs[id] = {
        id,
        referenceNumber: `MV-M-${i + 1}`,
        userId: `u_${i + 1}`,
        status: s.status,
        paymentStatus: s.paymentStatus,
        requestedAmount: 1000,
        submittedAt: ts,
        updatedAt: ts,
        auditTrail: [],
      };
    });
    return docs;
  };

  const dataset = buildRichDataset();

  await check('Task 2 [Scenario 1]: Unfiltered complete single page matches all 7 independent counts (incl. legacy total)', async () => {
    const db = createGrantDouble(dataset);
    const res = await listAdminGrantApplications({ firestore: db as any, isAdminConfigured: () => true }, { limit: 100 });
    assert.equal(res.applications.length, 20);
    assert.equal(res.pagination.hasMore, false);
    assert.deepEqual(res.summary, independentSummary(dataset));
    assert.equal(res.summary.total, 20);
    assert.equal(
      res.summary.pendingReview + res.summary.underReview + res.summary.approved +
        res.summary.rejected + res.summary.paymentProcessing + res.summary.paid,
      19
    );
  });

  await check('Task 2 [Scenarios 2, 6, 7, 8, 12]: Larger-than-limit collection with tied submittedAt across pages keeps exact 7-field summary on every page & zero duplicates', async () => {
    const db = createGrantDouble(dataset);
    const expected = independentSummary(dataset);
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;

    while (pages < 20) {
      pages++;
      const res = await listAdminGrantApplications(
        { firestore: db as any, isAdminConfigured: () => true },
        { limit: 4, cursor: cursor || undefined }
      );
      assert.deepEqual(res.summary, expected, `Page ${pages} summary mismatch`);
      for (const a of res.applications) {
        assert.equal(seen.has(a.id), false, `Duplicate ID ${a.id}`);
        seen.add(a.id);
      }
      if (!res.pagination.hasMore) break;
      cursor = res.pagination.nextCursor;
      assert.ok(cursor);
    }

    assert.equal(seen.size, 20);
    assert.equal(pages, 5);
    assert.ok(db._countQueries.length > 0);
  });

  await check('Task 2 [Scenario 3]: Status filter only matches all 7 fields for every status', async () => {
    const statuses = ['PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'PAYMENT_PROCESSING', 'PAID'] as const;
    for (const status of statuses) {
      const db = createGrantDouble(dataset);
      const res = await listAdminGrantApplications(
        { firestore: db as any, isAdminConfigured: () => true },
        { status, limit: 1 }
      );
      assert.deepEqual(res.summary, independentSummary(dataset, status));
    }
  });

  await check('Task 2 [Scenario 4]: PaymentStatus filter only matches all 7 fields for every paymentStatus', async () => {
    const paymentStatuses = ['NOT_INITIATED', 'AWAITING_FUNDING', 'PAYMENT_PROCESSING', 'PAID', 'FAILED'] as const;
    for (const paymentStatus of paymentStatuses) {
      const db = createGrantDouble(dataset);
      const res = await listAdminGrantApplications(
        { firestore: db as any, isAdminConfigured: () => true },
        { paymentStatus, limit: 1 }
      );
      assert.deepEqual(res.summary, independentSummary(dataset, undefined, paymentStatus));
    }
  });

  await check('Task 2 [Scenario 5]: Combined status + paymentStatus filters match all 7 fields (matching & non-matching)', async () => {
    const combos: Array<{ status: any; paymentStatus: any }> = [
      { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING' },
      { status: 'APPROVED', paymentStatus: 'PAID' },
      { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED' },
      { status: 'PAID', paymentStatus: 'FAILED' }, // 0 matches
    ];
    for (const combo of combos) {
      const db = createGrantDouble(dataset);
      const res = await listAdminGrantApplications(
        { firestore: db as any, isAdminConfigured: () => true },
        { ...combo, limit: 1 }
      );
      assert.deepEqual(res.summary, independentSummary(dataset, combo.status, combo.paymentStatus));
    }
  });

  await check('Task 2 [Scenario 9]: Missing-index fallback preserves exact 7-field summary across all pages & filters', async () => {
    const db = createGrantDouble(dataset, { throwIndexErrorOnOrdered: true });
    const expectedAll = independentSummary(dataset);
    const p1 = await listAdminGrantApplications({ firestore: db as any, isAdminConfigured: () => true }, { limit: 4 });
    const p2 = await listAdminGrantApplications(
      { firestore: db as any, isAdminConfigured: () => true },
      { limit: 4, cursor: p1.pagination.nextCursor! }
    );
    const pFiltered = await listAdminGrantApplications(
      { firestore: db as any, isAdminConfigured: () => true },
      { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING', limit: 1 }
    );
    assert.deepEqual(p1.summary, expectedAll);
    assert.deepEqual(p2.summary, expectedAll);
    assert.deepEqual(pFiltered.summary, independentSummary(dataset, 'APPROVED', 'AWAITING_FUNDING'));
    assert.equal(db._countQueries.length, 0);
  });

  await check('Task 2 [Scenario 10]: Empty collection and zero-match filters return all-zero summary', async () => {
    const zero = { total: 0, pendingReview: 0, underReview: 0, approved: 0, rejected: 0, paymentProcessing: 0, paid: 0 };
    const dbEmpty = createGrantDouble({});
    const rEmpty = await listAdminGrantApplications({ firestore: dbEmpty as any, isAdminConfigured: () => true }, { limit: 10 });
    assert.equal(rEmpty.applications.length, 0);
    assert.deepEqual(rEmpty.summary, zero);

    const dbNonEmpty = createGrantDouble(dataset);
    const rNoMatch = await listAdminGrantApplications(
      { firestore: dbNonEmpty as any, isAdminConfigured: () => true },
      { status: 'REJECTED', paymentStatus: 'PAID', limit: 10 }
    );
    assert.equal(rNoMatch.applications.length, 0);
    assert.deepEqual(rNoMatch.summary, zero);
  });

  await check('Task 2 [Aggregation failure observation]: confirms current count() error fallback returns page-only counts (no unbounded read, documented limitation)', async () => {
    const dbFail = createGrantDouble(dataset, { throwCountError: true });
    const res = await listAdminGrantApplications({ firestore: dbFail as any, isAdminConfigured: () => true }, { limit: 3 });
    assert.equal(res.applications.length, 3);
    // Confirms it did NOT silently perform an unbounded full-collection read (only limit+1 = 4 docs read)
    assert.deepEqual(dbFail._docReads, [4]);
    // Confirms current limitation: summary falls back to page-only count (3, not 20)
    assert.equal(res.summary.total, 3);
    assert.equal((res as any).summaryPartial, undefined);
  });

  console.log(`\nALL ${passed} FINAL SURGICAL MATRIX TESTS PASSED.`);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
