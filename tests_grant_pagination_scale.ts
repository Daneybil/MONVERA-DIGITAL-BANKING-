/**
 * MONVERA — FINAL NON-CARD VERIFICATION: GRANT PAGINATION SCALE & TIE-BREAKING
 *
 * Verifies:
 * 1. > 500 reserve-ledger records (650 records) in both ordered index mode AND missing-index fallback mode:
 *    returns exact newest entries in deterministic (timestamp DESC, id DESC) order without silent truncation.
 * 2. > 1,000 grant applications (1,150 records) in both ordered index mode AND missing-index fallback mode:
 *    full cursor traversal retrieves all 1,150 unique records in exact newest-first order with zero duplicates and zero missing records.
 * 3. Tied submittedAt timestamps across page boundaries:
 *    composite cursor (submittedAt::id) prevents skipping tied records on both ordered query (doc snapshot startAfter) and fallback mode.
 * 4. Deleted composite cursor anchor gracefully falls back without dropping tied records.
 * 5. Unambiguous timestamps still emit plain ISO submittedAt cursors (backward compatibility).
 * 6. Dual status + paymentStatus filtering is pushed down to Firestore query rather than dropped after limit.
 */
import assert from 'assert';
import {
  DEFAULT_GRANT_RESERVE_ID,
  GRANT_COLLECTION,
  GRANT_RESERVES_COLLECTION,
  GRANT_RESERVE_LEDGER_COLLECTION,
  getGrantFundingReserveLedger,
  listAdminGrantApplications,
} from './server/grantService';

interface DocSnapshotLike {
  id: string;
  exists: boolean;
  data: () => Record<string, any> | undefined;
}

function compareAscii(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function createFirestoreDouble(
  collections: Record<string, Record<string, Record<string, any>>>,
  opts: {
    throwIndexErrorOnOrdered?: boolean;
    throwIndexErrorOnDualFilter?: boolean;
    ignoreOrderAndReturnReversedDocOrder?: boolean;
  } = {}
) {
  const queryLog: Array<{ collection: string; ops: string[] }> = [];

  const getStore = (name: string) => {
    if (!collections[name]) collections[name] = {};
    return collections[name];
  };

  const makeSnap = (colName: string, id: string): DocSnapshotLike => {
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
    limitCount: number | null = null,
    ops: string[] = []
  ) => {
    const qObj: any = {
      where(field: string, op: string, val: any) {
        assert.equal(op, '==', `Unsupported op in double: ${op}`);
        return makeQuery(
          colName,
          [...filters, { field, val }],
          orderField,
          orderDir,
          startAfterArg,
          limitCount,
          [...ops, `where(${field}==${val})`]
        );
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return makeQuery(
          colName,
          filters,
          field,
          dir,
          startAfterArg,
          limitCount,
          [...ops, `orderBy(${field},${dir})`]
        );
      },
      startAfter(cursorVal: any) {
        const label =
          cursorVal && typeof cursorVal === 'object' && typeof cursorVal.id === 'string'
            ? `snap:${cursorVal.id}`
            : String(cursorVal);
        return makeQuery(
          colName,
          filters,
          orderField,
          orderDir,
          cursorVal,
          limitCount,
          [...ops, `startAfter(${label})`]
        );
      },
      limit(n: number) {
        return makeQuery(colName, filters, orderField, orderDir, startAfterArg, n, [...ops, `limit(${n})`]);
      },
      async get() {
        queryLog.push({ collection: colName, ops: [...ops] });

        if (orderField && opts.throwIndexErrorOnOrdered) {
          throw Object.assign(new Error('The query requires an index. (FAILED_PRECONDITION)'), { code: 9 });
        }
        if (orderField && opts.throwIndexErrorOnDualFilter && filters.length >= 2) {
          throw Object.assign(new Error('The query requires an index. (FAILED_PRECONDITION)'), { code: 9 });
        }

        const store = getStore(colName);
        let docs = Object.entries(store).map(([id, data]) => makeSnap(colName, id));

        for (const f of filters) {
          docs = docs.filter((d) => (d.data() || {})[f.field] === f.val);
        }

        if (orderField) {
          docs.sort((a, b) => {
            const va = String((a.data() || {})[orderField] || '');
            const vb = String((b.data() || {})[orderField] || '');
            const cmp = compareAscii(va, vb);
            const directed = orderDir === 'desc' ? -cmp : cmp;
            if (directed !== 0) return directed;
            // Match Firestore implicit __name__ tie-breaker
            const idCmp = compareAscii(a.id, b.id);
            return orderDir === 'desc' ? -idCmp : idCmp;
          });

          if (startAfterArg !== undefined) {
            if (typeof startAfterArg === 'object' && startAfterArg !== null && typeof startAfterArg.id === 'string') {
              const anchorData = (typeof startAfterArg.data === 'function' ? startAfterArg.data() : {}) || {};
              const anchorVal = String(anchorData[orderField] || '');
              const anchorId = startAfterArg.id;
              docs = docs.filter((d) => {
                const dv = String((d.data() || {})[orderField] || '');
                const cmp = compareAscii(dv, anchorVal);
                const directed = orderDir === 'desc' ? -cmp : cmp;
                if (directed > 0) return true;
                if (directed === 0) {
                  const idCmp = compareAscii(d.id, anchorId);
                  return (orderDir === 'desc' ? -idCmp : idCmp) > 0;
                }
                return false;
              });
            } else {
              const cursorVal = String(startAfterArg);
              docs = docs.filter((d) => {
                const dv = String((d.data() || {})[orderField] || '');
                const cmp = compareAscii(dv, cursorVal);
                return (orderDir === 'desc' ? -cmp : cmp) > 0;
              });
            }
          }
        } else if (opts.ignoreOrderAndReturnReversedDocOrder) {
          // Simulate worst-case unsorted Firestore doc-ID order where oldest records appear first
          docs.sort((a, b) => compareAscii(a.id, b.id));
        }

        if (limitCount !== null) {
          docs = docs.slice(0, limitCount);
        }

        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return qObj;
  };

  return {
    _queryLog: queryLog,
    collection(name: string) {
      const base = makeQuery(name);
      return {
        ...base,
        doc(id: string) {
          return {
            async get() {
              return makeSnap(name, id);
            },
          };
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

  console.log('=== GRANT PAGINATION SCALE & TIE-BREAKING VERIFICATION ===');

  // 1. > 500 reserve-ledger entries (650 records), worst-case unsorted doc-ID order on missing index
  await check('Reserve ledger (> 500 records): ordered query & missing-index fallback both return exact newest entries', async () => {
    const ledgerDocs: Record<string, any> = {};
    const baseMs = Date.parse('2026-01-01T00:00:00.000Z');
    // Oldest entries have lexicographically smallest IDs (rl_0001 .. rl_0650)
    for (let i = 1; i <= 650; i++) {
      const id = `rl_${String(i).padStart(4, '0')}`;
      ledgerDocs[id] = {
        reserveId: DEFAULT_GRANT_RESERVE_ID,
        action: 'RESERVE_DEPOSIT',
        amount: i,
        balanceAfter: i,
        timestamp: new Date(baseMs + i * 60_000).toISOString(),
      };
    }

    // Add 3 tied newest entries sharing exact timestamp of #650
    const tiedTs = new Date(baseMs + 700 * 60_000).toISOString();
    ledgerDocs['rl_9991_a'] = { reserveId: DEFAULT_GRANT_RESERVE_ID, action: 'RESERVE_DEPOSIT', amount: 1, balanceAfter: 1, timestamp: tiedTs };
    ledgerDocs['rl_9992_c'] = { reserveId: DEFAULT_GRANT_RESERVE_ID, action: 'RESERVE_DEPOSIT', amount: 2, balanceAfter: 2, timestamp: tiedTs };
    ledgerDocs['rl_9993_b'] = { reserveId: DEFAULT_GRANT_RESERVE_ID, action: 'RESERVE_DEPOSIT', amount: 3, balanceAfter: 3, timestamp: tiedTs };

    const fsOrdered = createFirestoreDouble({ [GRANT_RESERVE_LEDGER_COLLECTION]: ledgerDocs });
    const orderedRes = await getGrantFundingReserveLedger({ firestore: fsOrdered as any, isAdminConfigured: () => true }, 5);
    assert.equal(orderedRes.length, 5);
    assert.deepEqual(
      orderedRes.map((e) => e.id),
      ['rl_9993_b', 'rl_9992_c', 'rl_9991_a', 'rl_0650', 'rl_0649']
    );

    const fsFallback = createFirestoreDouble(
      { [GRANT_RESERVE_LEDGER_COLLECTION]: ledgerDocs },
      { throwIndexErrorOnOrdered: true, ignoreOrderAndReturnReversedDocOrder: true }
    );
    const fbRes = await getGrantFundingReserveLedger({ firestore: fsFallback as any, isAdminConfigured: () => true }, 5);
    assert.equal(fbRes.length, 5);
    assert.deepEqual(
      fbRes.map((e) => e.id),
      ['rl_9993_b', 'rl_9992_c', 'rl_9991_a', 'rl_0650', 'rl_0649']
    );
  });

  // 2. > 1,000 grant applications (1,150 records) — full cursor traversal in BOTH ordered & missing-index fallback modes
  const buildGrantScaleDataset = () => {
    const grantDocs: Record<string, any> = {};
    const baseMs = Date.parse('2025-01-01T00:00:00.000Z');
    for (let i = 1; i <= 1150; i++) {
      const id = `grnt_${String(i).padStart(4, '0')}`;
      // Force clusters of identical submittedAt timestamps every 50 records to stress page boundaries
      const bucket = i >= 100 && i <= 112 ? 9999 : i;
      grantDocs[id] = {
        id,
        referenceNumber: `MV-S-${String(i).padStart(4, '0')}`,
        userId: `u_${(i % 20) + 1}`,
        status: i % 3 === 0 ? 'APPROVED' : 'PENDING_REVIEW',
        paymentStatus: i % 6 === 0 ? 'PAID' : 'AWAITING_FUNDING',
        requestedAmount: 1000,
        submittedAt: new Date(baseMs + bucket * 60_000).toISOString(),
        updatedAt: new Date(baseMs + bucket * 60_000).toISOString(),
        auditTrail: [],
      };
    }
    return grantDocs;
  };

  const traverseAll = async (fsDouble: any, pageSize: number) => {
    const collected: Array<{ id: string; submittedAt: string }> = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;

    while (pages < 50) {
      pages++;
      const res = await listAdminGrantApplications(
        { firestore: fsDouble as any, isAdminConfigured: () => true },
        { limit: pageSize, cursor: cursor || undefined }
      );
      for (const app of res.applications) {
        assert.equal(seen.has(app.id), false, `Duplicate grant application encountered across pages: ${app.id}`);
        seen.add(app.id);
        collected.push({ id: app.id, submittedAt: app.submittedAt });
      }
      if (!res.pagination.hasMore) {
        assert.equal(res.pagination.nextCursor, null);
        break;
      }
      assert.ok(res.pagination.nextCursor, 'Expected nextCursor when hasMore is true');
      assert.notEqual(res.pagination.nextCursor, cursor, 'Cursor failed to advance');
      cursor = res.pagination.nextCursor;
    }

    // Verify newest-first + ASCII id DESC ordering across entire result set
    for (let i = 1; i < collected.length; i++) {
      const prevMs = new Date(collected[i - 1].submittedAt).getTime();
      const currMs = new Date(collected[i].submittedAt).getTime();
      assert.ok(prevMs >= currMs, `Out-of-order timestamp at index ${i}`);
      if (prevMs === currMs) {
        assert.ok(
          compareAscii(collected[i - 1].id, collected[i].id) > 0,
          `Out-of-order tie-breaker at index ${i}: ${collected[i - 1].id} vs ${collected[i].id}`
        );
      }
    }

    return { collected, pages };
  };

  await check('Grant applications (> 1,000 records, ordered index): retrieves all 1,150 records with zero duplicates & zero drops', async () => {
    const grantDocs = buildGrantScaleDataset();
    const fsOrdered = createFirestoreDouble({
      [GRANT_COLLECTION]: grantDocs,
      [GRANT_RESERVES_COLLECTION]: {},
      [GRANT_RESERVE_LEDGER_COLLECTION]: {},
      users: {},
    });
    const { collected, pages } = await traverseAll(fsOrdered, 100);
    assert.equal(collected.length, 1150, `Expected all 1150 records, got ${collected.length}`);
    assert.equal(pages, 12);
    // First 13 must be the tied bucket (bucket 9999) in descending ID order
    assert.equal(collected[0].id, 'grnt_0112');
    assert.equal(collected[12].id, 'grnt_0100');
    assert.equal(collected[13].id, 'grnt_1150');
    assert.equal(collected[collected.length - 1].id, 'grnt_0001');
  });

  await check('Grant applications (> 1,000 records, missing-index fallback): retrieves all 1,150 records with zero duplicates & zero drops', async () => {
    const grantDocs = buildGrantScaleDataset();
    const fsFallback = createFirestoreDouble(
      {
        [GRANT_COLLECTION]: grantDocs,
        [GRANT_RESERVES_COLLECTION]: {},
        [GRANT_RESERVE_LEDGER_COLLECTION]: {},
        users: {},
      },
      { throwIndexErrorOnOrdered: true, ignoreOrderAndReturnReversedDocOrder: true }
    );
    const { collected, pages } = await traverseAll(fsFallback, 100);
    assert.equal(collected.length, 1150, `Expected all 1150 records in fallback mode, got ${collected.length}`);
    assert.equal(pages, 12);
    assert.equal(collected[0].id, 'grnt_0112');
    assert.equal(collected[12].id, 'grnt_0100');
    assert.equal(collected[13].id, 'grnt_1150');
    assert.equal(collected[collected.length - 1].id, 'grnt_0001');
  });

  // 3. Tied timestamps specifically crossing a small page boundary (limit=2 with 5 identical submittedAt docs)
  await check('Composite cursor prevents skipped records on tied submittedAt boundary & preserves plain ISO cursor when unambiguous', async () => {
    const sharedTs = '2026-12-10T12:00:00.000Z';
    const olderTs = '2026-12-09T12:00:00.000Z';
    const grantDocs: Record<string, any> = {
      g_a: { id: 'g_a', referenceNumber: 'MV-1', userId: 'u1', status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', requestedAmount: 100, submittedAt: sharedTs, updatedAt: sharedTs, auditTrail: [] },
      g_b: { id: 'g_b', referenceNumber: 'MV-2', userId: 'u2', status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', requestedAmount: 100, submittedAt: sharedTs, updatedAt: sharedTs, auditTrail: [] },
      g_c: { id: 'g_c', referenceNumber: 'MV-3', userId: 'u3', status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', requestedAmount: 100, submittedAt: sharedTs, updatedAt: sharedTs, auditTrail: [] },
      g_d: { id: 'g_d', referenceNumber: 'MV-4', userId: 'u4', status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', requestedAmount: 100, submittedAt: sharedTs, updatedAt: sharedTs, auditTrail: [] },
      g_e: { id: 'g_e', referenceNumber: 'MV-5', userId: 'u5', status: 'PENDING_REVIEW', paymentStatus: 'AWAITING_FUNDING', requestedAmount: 100, submittedAt: olderTs, updatedAt: olderTs, auditTrail: [] },
    };

    const fsOrdered = createFirestoreDouble({ [GRANT_COLLECTION]: grantDocs });
    const p1 = await listAdminGrantApplications({ firestore: fsOrdered as any, isAdminConfigured: () => true }, { limit: 2 });
    assert.deepEqual(p1.applications.map((a) => a.id), ['g_d', 'g_c']);
    assert.equal(p1.pagination.hasMore, true);
    assert.equal(p1.pagination.nextCursor, `${sharedTs}::g_c`);

    const p2 = await listAdminGrantApplications(
      { firestore: fsOrdered as any, isAdminConfigured: () => true },
      { limit: 2, cursor: p1.pagination.nextCursor! }
    );
    assert.deepEqual(p2.applications.map((a) => a.id), ['g_b', 'g_a']);
    assert.equal(p2.pagination.hasMore, true);
    // Boundary between sharedTs and olderTs is unambiguous -> plain ISO cursor!
    assert.equal(p2.pagination.nextCursor, sharedTs);

    const p3 = await listAdminGrantApplications(
      { firestore: fsOrdered as any, isAdminConfigured: () => true },
      { limit: 2, cursor: p2.pagination.nextCursor! }
    );
    assert.deepEqual(p3.applications.map((a) => a.id), ['g_e']);
    assert.equal(p3.pagination.hasMore, false);
    assert.equal(p3.pagination.nextCursor, null);

    // Simulate deleted anchor g_c between page 1 and page 2
    const docsWithoutAnchor = { ...grantDocs };
    delete docsWithoutAnchor.g_c;
    const fsDeletedAnchor = createFirestoreDouble({ [GRANT_COLLECTION]: docsWithoutAnchor });
    const p2Deleted = await listAdminGrantApplications(
      { firestore: fsDeletedAnchor as any, isAdminConfigured: () => true },
      { limit: 2, cursor: `${sharedTs}::g_c` }
    );
    assert.deepEqual(p2Deleted.applications.map((a) => a.id), ['g_b', 'g_a']);
  });

  // 4. Dual status + paymentStatus filtering applied in Firestore query (and fallback when 3-field index missing)
  await check('Dual status + paymentStatus filter is applied to Firestore query without dropping matches behind limit', async () => {
    const grantDocs: Record<string, any> = {};
    const baseMs = Date.parse('2026-11-01T00:00:00.000Z');
    // 10 newer APPROVED + AWAITING_FUNDING records followed by 3 older APPROVED + PAID records
    for (let i = 1; i <= 10; i++) {
      const id = `g_wait_${String(i).padStart(2, '0')}`;
      grantDocs[id] = {
        id,
        referenceNumber: `MV-W-${i}`,
        userId: 'u1',
        status: 'APPROVED',
        paymentStatus: 'AWAITING_FUNDING',
        requestedAmount: 500,
        submittedAt: new Date(baseMs + (100 + i) * 60_000).toISOString(),
        updatedAt: new Date(baseMs + (100 + i) * 60_000).toISOString(),
        auditTrail: [],
      };
    }
    for (let i = 1; i <= 3; i++) {
      const id = `g_paid_${String(i).padStart(2, '0')}`;
      grantDocs[id] = {
        id,
        referenceNumber: `MV-P-${i}`,
        userId: 'u2',
        status: 'APPROVED',
        paymentStatus: 'PAID',
        requestedAmount: 500,
        submittedAt: new Date(baseMs + i * 60_000).toISOString(),
        updatedAt: new Date(baseMs + i * 60_000).toISOString(),
        auditTrail: [],
      };
    }

    const fsOrdered = createFirestoreDouble({ [GRANT_COLLECTION]: grantDocs });
    const resOrdered = await listAdminGrantApplications(
      { firestore: fsOrdered as any, isAdminConfigured: () => true },
      { status: 'APPROVED', paymentStatus: 'PAID', limit: 2 }
    );
    assert.deepEqual(resOrdered.applications.map((a) => a.id), ['g_paid_03', 'g_paid_02']);
    assert.equal(resOrdered.pagination.hasMore, true);
    const grantQueryOps = fsOrdered._queryLog.find((l) => l.collection === GRANT_COLLECTION)!.ops.join('|');
    assert.ok(grantQueryOps.includes('where(status==APPROVED)'));
    assert.ok(grantQueryOps.includes('where(paymentStatus==PAID)'));

    // Also verify missing 3-field composite index fallback
    const fsNoDualIdx = createFirestoreDouble({ [GRANT_COLLECTION]: grantDocs }, { throwIndexErrorOnDualFilter: true });
    const resFb = await listAdminGrantApplications(
      { firestore: fsNoDualIdx as any, isAdminConfigured: () => true },
      { status: 'APPROVED', paymentStatus: 'PAID', limit: 5 }
    );
    assert.deepEqual(resFb.applications.map((a) => a.id), ['g_paid_03', 'g_paid_02', 'g_paid_01']);
    assert.equal(resFb.pagination.hasMore, false);
  });

  console.log(`\nALL ${passed} GRANT PAGINATION SCALE & TIE-BREAKING TESTS PASSED.`);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
