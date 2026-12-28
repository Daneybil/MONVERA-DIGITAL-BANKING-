/**
 * MONVERA — FOCUSED VERIFICATION: GRANT SUMMARY COMPLETENESS REPORTING (summaryScope)
 *
 * Verifies all 14 required checks:
 * 1. Successful Firestore aggregation returns COMPLETE.
 * 2. Complete summary counts represent all matching records.
 * 3. Aggregation failure returns PAGE_ONLY (and missing count() on paginated query returns PAGE_ONLY).
 * 4. Page-only counts are never represented as COMPLETE totals.
 * 5. UI component clearly identifies PAGE_ONLY figures with warning & current-page labels.
 * 6. UI component displays COMPLETE figures normally.
 * 7. Missing, null, or unrecognized summaryScope is conservatively normalized to PAGE_ONLY.
 * 8. Existing status filters remain unchanged.
 * 9. Existing paymentStatus filters remain unchanged.
 * 10. Existing combined filters remain unchanged.
 * 11. Existing pagination and cursor behavior remain unchanged.
 * 12. Existing timestamp tie handling remains unchanged.
 * 13. No unbounded fallback collection scan is introduced on aggregation failure.
 * 14. GET /api/admin/grants route forwards summaryScope cleanly.
 */
import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { normalizeGrantAdminSummaryScope } from './src/types/grant';
import {
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  GRANT_RESERVE_LEDGER_COLLECTION,
  listAdminGrantApplications,
} from './server/grantService';
import { createGrantRouter } from './server/grantRoutes';

function compareAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function buildDataset() {
  const specs: Array<{ status: string; paymentStatus: string; tie?: boolean }> = [
    { status: 'PENDING_REVIEW', paymentStatus: 'NOT_INITIATED', tie: true },
    { status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', tie: true },
    { status: 'PENDING_REVIEW', paymentStatus: 'FAILED' },
    { status: 'UNDER_REVIEW', paymentStatus: 'NOT_INITIATED', tie: true },
    { status: 'UNDER_REVIEW', paymentStatus: 'AWAITING_FUNDING' },
    { status: 'APPROVED', paymentStatus: 'AWAITING_FUNDING', tie: true },
    { status: 'APPROVED', paymentStatus: 'PAID' },
    { status: 'APPROVED', paymentStatus: 'FAILED' },
    { status: 'REJECTED', paymentStatus: 'NOT_INITIATED' },
    { status: 'PAYMENT_PROCESSING', paymentStatus: 'PAYMENT_PROCESSING' },
    { status: 'PAID', paymentStatus: 'PAID' },
    { status: 'PAID', paymentStatus: 'PAID' },
  ];
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const sharedTs = '2026-12-20T12:00:00.000Z';
  const docs: Record<string, Record<string, any>> = {};
  specs.forEach((s, i) => {
    const id = `gs_scope_${String(i + 1).padStart(2, '0')}`;
    const ts = s.tie ? sharedTs : new Date(baseMs + i * 60_000).toISOString();
    docs[id] = {
      id,
      referenceNumber: `MV-SC-${i + 1}`,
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
}

function createGrantDouble(
  grantDocs: Record<string, Record<string, any>>,
  opts: {
    throwIndexError?: boolean;
    throwCountError?: boolean;
    omitCountMethod?: boolean;
    returnNullCount?: boolean;
  } = {}
) {
  const docReadCounts: number[] = [];
  const countCalls: number[] = [];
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
        if (orderField && opts.throwIndexError) {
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
        if (colName === GRANT_COLLECTION) docReadCounts.push(docs.length);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };

    if (!opts.omitCountMethod) {
      qObj.count = () => ({
        async get() {
          if (colName === GRANT_COLLECTION) {
            countCalls.push(1);
            if (opts.throwCountError) {
              throw new Error('SIMULATED_AGGREGATION_ERROR');
            }
            if (opts.returnNullCount) {
              return { data: () => ({ count: null }) };
            }
          }
          return { data: () => ({ count: applyFilters().length }) };
        },
      });
    }

    return qObj;
  };

  return {
    _docReadCounts: docReadCounts,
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
  const check = async (label: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`  ✓ ${label}`);
  };

  console.log('=== GRANT SUMMARY COMPLETENESS REPORTING (summaryScope) VERIFICATION ===');
  const dataset = buildDataset();
  const fullExpected = {
    total: 12,
    pendingReview: 3,
    underReview: 2,
    approved: 3,
    rejected: 1,
    paymentProcessing: 1,
    paid: 2,
  };

  await check('1 & 2. Successful Firestore aggregation returns summaryScope=COMPLETE with exact full counts', async () => {
    const db = createGrantDouble(dataset);
    const res = await listAdminGrantApplications({ firestore: db as any, isAdminConfigured: () => true }, { limit: 3 });
    assert.equal(res.summaryScope, 'COMPLETE');
    assert.equal(res.applications.length, 3);
    assert.deepEqual(res.summary, fullExpected);
    assert.ok(db._countCalls.length > 0);
  });

  await check('3, 4 & 13. Aggregation failure, missing count(), and null count return PAGE_ONLY with NO unbounded scan', async () => {
    const dbThrow = createGrantDouble(dataset, { throwCountError: true });
    const rThrow = await listAdminGrantApplications({ firestore: dbThrow as any, isAdminConfigured: () => true }, { limit: 3 });
    assert.equal(rThrow.summaryScope, 'PAGE_ONLY');
    assert.equal(rThrow.summary.total, 3);
    assert.deepEqual(dbThrow._docReadCounts, [4]); // strictly limit+1, never full collection

    const dbOmit = createGrantDouble(dataset, { omitCountMethod: true });
    const rOmit = await listAdminGrantApplications({ firestore: dbOmit as any, isAdminConfigured: () => true }, { limit: 3 });
    assert.equal(rOmit.summaryScope, 'PAGE_ONLY');
    assert.equal(rOmit.summary.total, 3);
    assert.deepEqual(dbOmit._docReadCounts, [4]);

    const dbNull = createGrantDouble(dataset, { returnNullCount: true });
    const rNull = await listAdminGrantApplications({ firestore: dbNull as any, isAdminConfigured: () => true }, { limit: 3 });
    assert.equal(rNull.summaryScope, 'PAGE_ONLY');
    assert.equal(rNull.summary.total, 3);
    assert.deepEqual(dbNull._docReadCounts, [4]);
  });

  await check('Single complete page and missing-index fallback both return summaryScope=COMPLETE', async () => {
    const dbSingle = createGrantDouble(dataset, { throwCountError: true });
    const rSingle = await listAdminGrantApplications({ firestore: dbSingle as any, isAdminConfigured: () => true }, { limit: 50 });
    assert.equal(rSingle.summaryScope, 'COMPLETE');
    assert.deepEqual(rSingle.summary, fullExpected);

    const dbFallback = createGrantDouble(dataset, { throwIndexError: true });
    const rFb1 = await listAdminGrantApplications({ firestore: dbFallback as any, isAdminConfigured: () => true }, { limit: 3 });
    const rFb2 = await listAdminGrantApplications(
      { firestore: dbFallback as any, isAdminConfigured: () => true },
      { limit: 3, cursor: rFb1.pagination.nextCursor! }
    );
    assert.equal(rFb1.summaryScope, 'COMPLETE');
    assert.equal(rFb2.summaryScope, 'COMPLETE');
    assert.deepEqual(rFb1.summary, fullExpected);
    assert.deepEqual(rFb2.summary, fullExpected);
  });

  await check('7. normalizeGrantAdminSummaryScope handles missing, null, and unrecognized values conservatively', () => {
    assert.equal(normalizeGrantAdminSummaryScope('COMPLETE'), 'COMPLETE');
    assert.equal(normalizeGrantAdminSummaryScope('PAGE_ONLY'), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope(undefined), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope(null), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope(''), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope('complete'), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope('PARTIAL'), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope(123), 'PAGE_ONLY');
    assert.equal(normalizeGrantAdminSummaryScope({}), 'PAGE_ONLY');
  });

  await check('8, 9, 10, 11 & 12. Filters, pagination, composite cursors, and timestamp tie handling remain intact with COMPLETE scope', async () => {
    const db = createGrantDouble(dataset);
    const seen = new Set<string>();
    let cursor: string | null = null;
    let sawCompositeCursor = false;

    for (let p = 0; p < 10; p++) {
      const res = await listAdminGrantApplications(
        { firestore: db as any, isAdminConfigured: () => true },
        { limit: 3, cursor: cursor || undefined }
      );
      assert.equal(res.summaryScope, 'COMPLETE');
      assert.deepEqual(res.summary, fullExpected);
      for (const a of res.applications) {
        assert.equal(seen.has(a.id), false);
        seen.add(a.id);
      }
      if (!res.pagination.hasMore) break;
      cursor = res.pagination.nextCursor;
      if (cursor && cursor.includes('::')) sawCompositeCursor = true;
    }
    assert.equal(seen.size, 12);
    assert.equal(sawCompositeCursor, true);

    const statusOnly = await listAdminGrantApplications({ firestore: db as any, isAdminConfigured: () => true }, { status: 'APPROVED', limit: 2 });
    assert.equal(statusOnly.summaryScope, 'COMPLETE');
    assert.equal(statusOnly.summary.total, 3);
    assert.equal(statusOnly.summary.approved, 3);

    const payOnly = await listAdminGrantApplications({ firestore: db as any, isAdminConfigured: () => true }, { paymentStatus: 'PAID', limit: 2 });
    assert.equal(payOnly.summaryScope, 'COMPLETE');
    assert.equal(payOnly.summary.total, 3);
    assert.equal(payOnly.summary.approved, 1);
    assert.equal(payOnly.summary.paid, 2);

    const combined = await listAdminGrantApplications(
      { firestore: db as any, isAdminConfigured: () => true },
      { status: 'APPROVED', paymentStatus: 'PAID', limit: 1 }
    );
    assert.equal(combined.summaryScope, 'COMPLETE');
    assert.equal(combined.summary.total, 1);
    assert.equal(combined.summary.approved, 1);
  });

  await check('14. GET /api/admin/grants route forwards summaryScope for both COMPLETE and PAGE_ONLY', async () => {
    const invokeRoute = async (throwCountError: boolean) => {
      const db = createGrantDouble(dataset, { throwCountError });
      const router = createGrantRouter({
        firestore: db as any,
        isAdminConfigured: () => true,
      });
      const layer = (router as any).stack.find(
        (s: any) => s.route && s.route.path === '/api/admin/grants' && s.route.methods.get
      );
      assert.ok(layer, 'Expected GET /api/admin/grants route');
      const handler = layer.route.stack[layer.route.stack.length - 1].handle;
      let statusCode = 200;
      let jsonBody: any = null;
      const req: any = { query: { limit: '3' }, auth: { uid: 'adm_1' } };
      const res: any = {
        status(c: number) { statusCode = c; return res; },
        json(b: any) { jsonBody = b; return res; },
      };
      await handler(req, res);
      return { statusCode, jsonBody };
    };

    const okRes = await invokeRoute(false);
    assert.equal(okRes.statusCode, 200);
    assert.equal(okRes.jsonBody.summaryScope, 'COMPLETE');
    assert.equal(okRes.jsonBody.summary.total, 12);

    const partialRes = await invokeRoute(true);
    assert.equal(partialRes.statusCode, 200);
    assert.equal(partialRes.jsonBody.summaryScope, 'PAGE_ONLY');
    assert.equal(partialRes.jsonBody.summary.total, 3);
  });

  await check('5 & 6. AdminGrantApplicationsView preserves COMPLETE labels and clearly warns/relabels on PAGE_ONLY or unknown scope', () => {
    const uiSrc = fs.readFileSync(path.resolve('src/components/admin/AdminGrantApplicationsView.tsx'), 'utf8');
    assert.match(uiSrc, /normalizeGrantAdminSummaryScope\(res\.summaryScope\)/);
    assert.match(uiSrc, /const isPageOnlySummary = summaryScope !== 'COMPLETE'/);
    assert.match(uiSrc, /Current-page counts only:/);
    assert.match(uiSrc, /Complete filtered totals are temporarily unavailable/);
    assert.match(uiSrc, /isPageOnlySummary \? 'Applications Shown' : 'Total Applications'/);
    assert.match(uiSrc, /isPageOnlySummary \? 'Paid \(Current Page\)' : 'Paid Applications'/);
    assert.match(uiSrc, /if \(incomingScope === 'COMPLETE' && res\.summary\)/);
  });

  console.log(`\nALL ${passed} GRANT SUMMARY COMPLETENESS (summaryScope) TESTS PASSED.`);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
