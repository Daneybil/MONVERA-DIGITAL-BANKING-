import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  handleGetAdminCustomers,
  handleAuthRegister,
  parseRegistrationTimestampMs,
  isSafeAttachmentUrl,
  handlePostSupportMessage,
  handleMarkSupportMessagesRead,
  READ_RECEIPT_MAX_BATCH_SIZE,
} from './server';
import { db as serverMemoryDb } from './server/db';

function makeMockFirestore(seed: Record<string, Record<string, any>> = {}) {
  const cols = new Map<string, Map<string, any>>();
  const ensureCol = (name: string) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name)!;
  };
  for (const [colName, docs] of Object.entries(seed)) {
    const col = ensureCol(colName);
    for (const [id, data] of Object.entries(docs)) {
      col.set(id, JSON.parse(JSON.stringify(data)));
    }
  }
  let failNextCommit = false;
  let failNextGet = false;
  const makeDocRef = (colName: string, docId: string): any => ({
    id: docId,
    path: `${colName}/${docId}`,
    get: async () => {
      if (failNextGet) {
        failNextGet = false;
        throw new Error('SIMULATED_FIRESTORE_READ_ERROR');
      }
      const data = ensureCol(colName).get(docId);
      return {
        id: docId,
        exists: data !== undefined,
        data: () => (data !== undefined ? JSON.parse(JSON.stringify(data)) : undefined),
      };
    },
    set: async (data: any, opts?: { merge?: boolean }) => {
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error('SIMULATED_FIRESTORE_WRITE_ERROR');
      }
      const prev = opts?.merge ? ensureCol(colName).get(docId) || {} : {};
      ensureCol(colName).set(docId, { ...prev, ...JSON.parse(JSON.stringify(data)) });
    },
    create: async (data: any) => {
      if (ensureCol(colName).has(docId)) {
        const err: any = new Error('ALREADY_EXISTS');
        err.code = 6;
        throw err;
      }
      ensureCol(colName).set(docId, JSON.parse(JSON.stringify(data)));
    },
  });
  const makeQuery = (colName: string, filters: Array<[string, string, any]> = []): any => ({
    where: (field: string, op: string, val: any) => makeQuery(colName, [...filters, [field, op, val]]),
    get: async () => {
      if (failNextGet) {
        failNextGet = false;
        throw new Error('SIMULATED_FIRESTORE_QUERY_ERROR');
      }
      const docs: any[] = [];
      for (const [id, data] of ensureCol(colName).entries()) {
        const match = filters.every(([f, op, v]) => (op === '==' ? data?.[f] === v : false));
        if (!match) continue;
        docs.push({
          id,
          exists: true,
          ref: makeDocRef(colName, id),
          data: () => JSON.parse(JSON.stringify(data)),
        });
      }
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb: (d: any) => void) => docs.forEach(cb),
      };
    },
  });
  return {
    collection: (colName: string) => ({
      doc: (id: string) => makeDocRef(colName, id),
      where: (field: string, op: string, val: any) => makeQuery(colName, [[field, op, val]]),
      get: async () => makeQuery(colName).get(),
    }),
    batch: () => {
      const ops: Array<{ ref: any; data: any; opts?: { merge?: boolean } }> = [];
      return {
        set: (ref: any, data: any, opts?: { merge?: boolean }) => ops.push({ ref, data, opts }),
        commit: async () => {
          if (failNextCommit) {
            failNextCommit = false;
            throw new Error('SIMULATED_FIRESTORE_BATCH_COMMIT_ERROR');
          }
          for (const op of ops) {
            await op.ref.set(op.data, op.opts);
          }
        },
      };
    },
    runTransaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> => {
      const pending: Array<{ ref: any; data: any; opts?: { merge?: boolean } }> = [];
      const tx = {
        get: (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: { merge?: boolean }) => pending.push({ ref, data, opts }),
      };
      const result = await fn(tx);
      if (failNextCommit) {
        failNextCommit = false;
        throw new Error('SIMULATED_FIRESTORE_TX_ERROR');
      }
      for (const op of pending) {
        await op.ref.set(op.data, op.opts);
      }
      return result;
    },
    _failNextCommit: () => {
      failNextCommit = true;
    },
    _failNextGet: () => {
      failNextGet = true;
    },
    _cols: cols,
  } as any;
}

function makeRes() {
  const state: { statusCode: number; body: any } = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: any) {
      state.body = payload;
      return res;
    },
  };
  return { res, state };
}

// Mirror of the hardened firestore.rules support_messages evaluator (static contract check + behavioral matrix)
// NOTE: This is a JS rule mirror, NOT live Firebase Emulator execution.
function evalSupportRules(params: {
  op: 'read' | 'create' | 'update' | 'delete';
  auth: { uid: string; token?: { admin?: boolean; role?: string; email?: string } } | null;
  existing?: Record<string, any> | null;
  incoming?: Record<string, any> | null;
}): boolean {
  const isSignedIn = params.auth !== null && !!params.auth.uid;
  const isAdmin =
    isSignedIn &&
    (params.auth!.token?.admin === true ||
      params.auth!.token?.role === 'admin' ||
      params.auth!.token?.role === 'super_admin');

  if (isAdmin) return true;
  if (!isSignedIn) return false;
  const uid = params.auth!.uid;

  if (params.op === 'read') {
    return !!params.existing && params.existing.userId === uid;
  }
  if (params.op === 'create') {
    const req = params.incoming || {};
    const allowedCreateKeys = new Set([
      'id',
      'userId',
      'sender',
      'senderId',
      'senderRole',
      'userEmail',
      'userAccountNumber',
      'message',
      'timestamp',
      'status',
      'syncedAt',
      'attachmentUrl',
      'attachmentType',
      'attachmentName',
      'attachmentSize',
    ]);
    const hasOnlyAllowedKeys = Object.keys(req).every((k) => allowedCreateKeys.has(k));
    const roleOk =
      !('senderRole' in req) ||
      ['user', 'USER', 'customer', 'Customer', 'CUSTOMER'].includes(req.senderRole);
    const senderIdOk = !('senderId' in req) || req.senderId === uid;
    const emailOk =
      !('userEmail' in req) ||
      (typeof req.userEmail === 'string' &&
        req.userEmail.toLowerCase() === (params.auth!.token?.email || '').toLowerCase());
    const idOk = !('id' in req) || typeof req.id === 'string';
    const acctOk = !('userAccountNumber' in req) || typeof req.userAccountNumber === 'string';
    const msgOk = !('message' in req) || typeof req.message === 'string';
    const tsOk = !('timestamp' in req) || typeof req.timestamp === 'string';
    const syncOk = !('syncedAt' in req) || typeof req.syncedAt === 'string';
    const attUrlOk = !('attachmentUrl' in req) || typeof req.attachmentUrl === 'string';
    const attTypeOk =
      !('attachmentType' in req) || req.attachmentType === 'image' || req.attachmentType === 'document';
    const attNameOk = !('attachmentName' in req) || typeof req.attachmentName === 'string';
    const attSizeOk = !('attachmentSize' in req) || typeof req.attachmentSize === 'number';
    const statusOk = (req.status ?? 'sent') === 'sent';
    const noPrivilegedKeys = !('senderName' in req) && !('readAt' in req) && !('senderAvatar' in req);
    return (
      hasOnlyAllowedKeys &&
      req.userId === uid &&
      req.sender === 'user' &&
      roleOk &&
      senderIdOk &&
      emailOk &&
      idOk &&
      acctOk &&
      msgOk &&
      tsOk &&
      syncOk &&
      attUrlOk &&
      attTypeOk &&
      attNameOk &&
      attSizeOk &&
      statusOk &&
      noPrivilegedKeys
    );
  }
  if (params.op === 'update') {
    const ex = params.existing;
    const req = params.incoming;
    if (!ex || !req || ex.userId !== uid || req.userId !== uid) return false;
    if (ex.sender === 'support') {
      const allKeys = new Set([...Object.keys(ex), ...Object.keys(req)]);
      const diffKeys = Array.from(allKeys).filter((k) => ex[k] !== req[k]);
      const onlyReadKeys = diffKeys.every((k) => k === 'status' || k === 'readAt');
      return onlyReadKeys && req.status === 'read';
    }
    if (ex.sender === 'user') {
      const allowedUpdateKeys = new Set([
        'message',
        'timestamp',
        'syncedAt',
        'attachmentUrl',
        'attachmentType',
        'attachmentName',
        'attachmentSize',
      ]);
      const allKeys = new Set([...Object.keys(ex), ...Object.keys(req)]);
      const diffKeys = Array.from(allKeys).filter((k) => ex[k] !== req[k]);
      const onlyEditableKeys = diffKeys.every((k) => allowedUpdateKeys.has(k));
      const immutableFields = [
        'sender',
        'senderRole',
        'senderName',
        'senderAvatar',
        'senderId',
        'userEmail',
        'userAccountNumber',
        'status',
        'readAt',
      ];
      return (
        onlyEditableKeys &&
        req.sender === 'user' &&
        immutableFields.every((k) => (req[k] ?? null) === (ex[k] ?? null))
      );
    }
    return false;
  }
  if (params.op === 'delete') {
    return !!params.existing && params.existing.userId === uid && params.existing.sender === 'user';
  }
  return false;
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}] ${name}`);
}

async function run() {
  // ===== BATCH 3 TESTS =====

  await test('Batch 3: Authoritative Firebase Auth cross-check, admin/super_admin exclusion, incomplete profile preservation, Pending Provisioning & Orphaned classification', async () => {
    const fsDb = makeMockFirestore({
      users: {
        uid_newest: {
          email: 'newest@example.com',
          firstName: 'Nova',
          lastName: 'User',
          role: 'customer',
          createdAt: '2026-01-01T00:00:00.000Z', // Older Firestore date — Auth creationTime MUST win!
        },
        uid_older: {
          email: 'older@example.com',
          firstName: 'Old',
          lastName: 'User',
          role: 'customer',
          permanentAccountNumber: '1011121314',
          createdAt: '2026-02-01T00:00:00.000Z',
        },
        uid_pending_prov: {
          email: 'pending@example.com',
          firstName: 'Pending',
          lastName: 'Ledger',
          role: 'customer',
          // Missing optional phone, address, photo, KYC status & missing accounts/{uid} ledger
          createdAt: '2026-06-01T00:00:00.000Z',
        },
        uid_orphan: {
          email: 'orphan@example.com',
          firstName: 'Orphan',
          lastName: 'Profile',
          role: 'customer',
          createdAt: '2026-10-01T00:00:00.000Z',
        },
        uid_admin_caller: {
          email: 'admin@monvera.test',
          firstName: 'Exec',
          lastName: 'Admin',
          role: 'admin',
          createdAt: '2026-12-01T00:00:00.000Z',
        },
        uid_super_admin: {
          email: 'super@monvera.test',
          firstName: 'Super',
          lastName: 'Admin',
          role: 'super_admin',
          createdAt: '2026-12-10T00:00:00.000Z',
        },
        uid_missing_ts: {
          email: 'nots@example.com',
          firstName: 'No',
          lastName: 'Timestamp',
          role: 'customer',
          createdAt: 'not-a-valid-date',
        },
      },
      accounts: {
        uid_newest: { userId: 'uid_newest', checkingBalance: 1200, savingsBalance: 300, totalBalance: 1500, availableBalance: 1500, accounts: [] },
        uid_older: { userId: 'uid_older', checkingBalance: 5000, savingsBalance: 0, totalBalance: 5000, availableBalance: 5000, accounts: [] },
        uid_missing_ts: { userId: 'uid_missing_ts', checkingBalance: 100, savingsBalance: 0, totalBalance: 100, availableBalance: 100, accounts: [] },
      },
    });

    const mockAuth = {
      listUsers: async () => ({
        users: [
          { uid: 'uid_newest', email: 'newest@example.com', metadata: { creationTime: '2026-12-20T10:00:00.000Z' } },
          { uid: 'uid_older', email: 'older@example.com', metadata: { creationTime: '2025-05-01T10:00:00.000Z' } },
          { uid: 'uid_pending_prov', email: 'pending@example.com', metadata: { creationTime: '2026-06-15T10:00:00.000Z' } },
          { uid: 'uid_missing_ts', email: 'nots@example.com', metadata: { creationTime: 'invalid-date' } },
          { uid: 'uid_admin_caller', email: 'admin@monvera.test', customClaims: { admin: true }, metadata: { creationTime: '2026-12-25T10:00:00.000Z' } },
          { uid: 'uid_super_admin', email: 'super@monvera.test', customClaims: { role: 'super_admin' }, metadata: { creationTime: '2026-12-25T12:00:00.000Z' } },
        ],
      }),
    };

    const memSizeBefore = serverMemoryDb.users.size;
    const { res, state } = makeRes();

    await handleGetAdminCustomers(
      { auth: { uid: 'uid_admin_caller', email: 'admin@monvera.test' } } as any,
      res,
      {
        firestore: fsDb,
        adminAuth: mockAuth,
        isFirebaseAdminConfiguredFn: () => true,
        adminEmails: ['admin@monvera.test'],
      }
    );

    assert.equal(state.statusCode, 200);
    assert.equal(state.body.success, true);
    assert.equal(state.body.authCrossCheckAvailable, true);

    const customers: any[] = state.body.customers;
    const orphaned: any[] = state.body.orphanedProfiles;

    // Admin & super_admin excluded; orphan excluded from verified customers list
    assert.deepEqual(
      customers.map((c) => c.id),
      ['uid_newest', 'uid_pending_prov', 'uid_older', 'uid_missing_ts']
    );

    // Check classifications
    assert.equal(customers[0].accountClassification, 'GENUINE');
    assert.equal(customers[0].authCreatedAt, '2026-12-20T10:00:00.000Z');
    assert.equal(customers[1].accountClassification, 'PENDING_PROVISIONING');
    assert.equal(customers[1].hasAccountLedger, false);
    assert.equal(customers[2].accountClassification, 'GENUINE');
    // Invalid/missing timestamps MUST evaluate to 0 and sort LAST (never Date.now())
    assert.equal(customers[3].registrationTimestampMs, 0);

    // Orphaned profile preserved separately, NOT deleted and NOT presented as verified customer
    assert.equal(orphaned.length, 1);
    assert.equal(orphaned[0].id, 'uid_orphan');
    assert.equal(orphaned[0].accountClassification, 'ORPHANED_PROFILE');
    assert.equal(fsDb._cols.get('users').has('uid_orphan'), true);

    // GET MUST NOT mutate in-memory db.users
    assert.equal(serverMemoryDb.users.size, memSizeBefore);
    assert.equal(serverMemoryDb.users.has('uid_newest'), false);
    assert.equal(serverMemoryDb.users.has('uid_pending_prov'), false);
  });

  await test('Batch 3: parseRegistrationTimestampMs handles missing/invalid inputs safely and handleAuthRegister ignores client createdAt', async () => {
    assert.equal(parseRegistrationTimestampMs(''), 0);
    assert.equal(parseRegistrationTimestampMs('invalid'), 0);
    assert.equal(parseRegistrationTimestampMs(null), 0);
    assert.equal(parseRegistrationTimestampMs(undefined), 0);
    assert.equal(parseRegistrationTimestampMs(NaN), 0);
    assert.equal(parseRegistrationTimestampMs(-100), 0);
    assert.ok(parseRegistrationTimestampMs('2026-12-26T00:00:00.000Z') > 0);

    const fsDb = makeMockFirestore();
    const { res, state } = makeRes();
    const beforeMs = Date.now();
    await handleAuthRegister(
      {
        auth: { uid: 'uid_fresh_reg', email: 'fresh@example.com' },
        body: {
          firstName: 'Fresh',
          lastName: 'Customer',
          email: 'fresh@example.com',
          createdAt: '1999-01-01T00:00:00.000Z', // Client spoof attempt MUST be ignored
        },
        headers: {},
      } as any,
      res,
      {
        firestore: fsDb,
        isFirebaseAdminConfiguredFn: () => true,
        isAdminFn: async () => false,
      }
    );
    const afterMs = Date.now();
    assert.equal(state.statusCode, 200);
    const savedCreatedAtMs = Date.parse(state.body.user.createdAt);
    assert.ok(savedCreatedAtMs >= beforeMs - 1000 && savedCreatedAtMs <= afterMs + 1000, 'Expected server-authoritative registration timestamp');
    // Clean up test entry from shared in-memory store
    serverMemoryDb.users.delete('uid_fresh_reg');
    for (const [k, v] of serverMemoryDb.accounts.entries()) {
      if (v.userId === 'uid_fresh_reg') serverMemoryDb.accounts.delete(k);
    }
  });

  await test('Batch 3: AdminDashboard removes localStorage directory & logged-in admin injection; AdminCustomersView sorts newest-first & formats invalid dates safely', () => {
    const dashSrc = fs.readFileSync('src/components/admin/AdminDashboard.tsx', 'utf8');
    assert.equal(dashSrc.includes("localStorage.getItem('monvera_accounts_directory')"), false, 'AdminDashboard must not inject localStorage accounts directory');
    assert.ok(dashSrc.includes('loggedInAdminUid && u.id === loggedInAdminUid'), 'AdminDashboard must exclude logged-in admin');
    assert.ok(dashSrc.includes("u.role === 'admin' || u.role === 'super_admin'"), 'AdminDashboard must exclude admin and super_admin');

    const custViewSrc = fs.readFileSync('src/components/admin/AdminCustomersView.tsx', 'utf8');
    assert.ok(custViewSrc.includes('Pending Provisioning'), 'AdminCustomersView must show Pending Provisioning status');
    assert.ok(custViewSrc.includes("return '—';"), 'AdminCustomersView must never render Invalid Date');
    assert.ok(custViewSrc.includes('dedupedByUid'), 'AdminCustomersView must deduplicate by UID before sorting/filtering');
    assert.ok(custViewSrc.includes('getRegistrationTimestampMs(b) - getRegistrationTimestampMs(a)'), 'AdminCustomersView must sort newest-first after filtering');
  });

  // ===== BATCH 4 TESTS =====

  await test('Batch 4: Firestore support_messages rules block unauth, cross-customer reads, sender spoofing, role escalation, and deleting support replies while permitting legitimate chat & read receipts', () => {
    const rulesSrc = fs.readFileSync('firestore.rules', 'utf8');
    assert.ok(rulesSrc.includes("request.resource.data.get('sender', '') == 'user'"), 'Rules must enforce sender==user on customer create');
    assert.ok(rulesSrc.includes("request.resource.data.diff(resource.data).affectedKeys().hasOnly(['status', 'readAt'])"), 'Rules must restrict customer updates on support messages to status/readAt');
    assert.ok(rulesSrc.includes("resource.data.get('sender', '') == 'user'"), 'Rules must block customer deletion of support replies');

    const custA = { uid: 'cust_A', token: { email: 'alice@example.com' } };
    const custB = { uid: 'cust_B', token: { email: 'bob@example.com' } };
    const admin = { uid: 'admin_1', token: { admin: true } };

    // Unauthenticated blocked
    assert.equal(evalSupportRules({ op: 'read', auth: null, existing: { userId: 'cust_A', sender: 'user' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: null, incoming: { userId: 'cust_A', sender: 'user' } }), false);

    // Cross-customer blocked
    assert.equal(evalSupportRules({ op: 'read', auth: custA, existing: { userId: 'cust_B', sender: 'user' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_B', sender: 'user' } }), false);

    // Sender & role spoofing blocked
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'support' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'system' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'user', senderRole: 'ADMIN' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'user', senderRole: 'SUPPORT_REP' } }), false);

    // Legitimate customer create allowed — allowlisted WhatsAppSupportChat text & attachment payloads (no untrusted senderName)
    const exactWidgetTextPayload = {
      id: 'msg_user_1',
      userId: 'cust_A',
      userEmail: 'alice@example.com',
      userAccountNumber: '1012345678',
      sender: 'user',
      senderRole: 'Customer',
      message: 'Hi!',
      timestamp: '2026-12-26T00:00:00.000Z',
      status: 'sent',
      syncedAt: '2026-12-26T00:00:00.000Z',
    };
    const exactWidgetAttachmentPayload = {
      ...exactWidgetTextPayload,
      id: 'msg_file_1',
      attachmentUrl: 'data:image/png;base64,iVBORw0KGgo=',
      attachmentType: 'image',
      attachmentName: 'id.png',
      attachmentSize: 2048,
    };
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: exactWidgetTextPayload }), true);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: exactWidgetAttachmentPayload }), true);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'user', message: 'Hi!' } }), true);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { userId: 'cust_A', sender: 'user', senderRole: 'CUSTOMER', message: 'Hi!' } }), true);

    // Privileged fields, spoofed senderName, spoofed userEmail, extra keys & invalid initial status blocked on customer create
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, senderName: 'Monvera Support Specialist' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, userEmail: 'ceo@monvera.test' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, isAdmin: true } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, unexpectedField: 'inject' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, status: 'read' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, readAt: '2026-12-26T00:00:00Z' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, senderAvatar: 'https://evil.test/a.png' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, senderId: 'admin_1' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custA, incoming: { ...exactWidgetTextPayload, senderRole: 'Specialist' } }), false);
    assert.equal(evalSupportRules({ op: 'create', auth: custB, incoming: exactWidgetTextPayload }), false);

    // Support reply cannot be deleted or content-altered by customer
    const supportMsg = { userId: 'cust_A', sender: 'support', message: 'Official reply', status: 'sent' };
    assert.equal(evalSupportRules({ op: 'delete', auth: custA, existing: supportMsg }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: supportMsg, incoming: { ...supportMsg, message: 'Tampered' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: supportMsg, incoming: { ...supportMsg, sender: 'user' } }), false);

    // Customer CAN mark support reply as read (status='read' + readAt)
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: supportMsg, incoming: { ...supportMsg, status: 'read', readAt: '2026-12-26T00:00:00Z' } }), true);

    // Customer cannot alter immutable sender/account/status fields or inject extra keys on own message, while retry/text edit works
    const custMsg = { userId: 'cust_A', sender: 'user', senderRole: 'Customer', senderName: 'Alice', userEmail: 'alice@example.com', userAccountNumber: '1012345678', status: 'sent', message: 'Hello' };
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, message: 'Hello (edited)' } }), true);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, sender: 'support' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, senderName: 'Monvera Admin' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, senderAvatar: 'https://evil.test/x.png' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, userEmail: 'spoof@example.com' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, userAccountNumber: '9999999999' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, status: 'read' } }), false);
    assert.equal(evalSupportRules({ op: 'update', auth: custA, existing: custMsg, incoming: { ...custMsg, injectedKey: 'bad' } }), false);
    assert.equal(evalSupportRules({ op: 'delete', auth: custA, existing: custMsg }), true);

    // Admin retains full authorized access
    assert.equal(evalSupportRules({ op: 'create', auth: admin, incoming: { userId: 'cust_A', sender: 'support', senderRole: 'ADMIN', senderName: 'Monvera Support Specialist' } }), true);
    assert.equal(evalSupportRules({ op: 'update', auth: admin, existing: supportMsg, incoming: { ...supportMsg, message: 'Updated' } }), true);
    assert.equal(evalSupportRules({ op: 'delete', auth: admin, existing: supportMsg }), true);
  });

  await test('Batch 4: All 4 support routes require mandatory requireFirebaseAuth, POST /api/support/messages allowlists fields (no ...msg spread), and stale localStorage chat merging is removed', () => {
    const serverSrc = fs.readFileSync('server.ts', 'utf8');
    assert.ok(serverSrc.includes("app.post('/api/support/reply', requireFirebaseAuth"), 'POST /api/support/reply must use requireFirebaseAuth');
    assert.ok(serverSrc.includes("app.get('/api/support/messages', requireFirebaseAuth"), 'GET /api/support/messages must use requireFirebaseAuth');
    assert.ok(serverSrc.includes("app.post('/api/support/messages', requireFirebaseAuth"), 'POST /api/support/messages must use requireFirebaseAuth');
    assert.ok(serverSrc.includes("app.post('/api/support/messages/read', requireFirebaseAuth"), 'POST /api/support/messages/read must use requireFirebaseAuth');
    assert.equal(serverSrc.includes("app.post('/api/support/reply', optionalFirebaseAuth"), false);
    assert.equal(serverSrc.includes("app.get('/api/support/messages', optionalFirebaseAuth"), false);
    assert.equal(serverSrc.includes("app.post('/api/support/messages', optionalFirebaseAuth"), false);
    assert.equal(serverSrc.includes("app.post('/api/support/messages/read', optionalFirebaseAuth"), false);
    assert.ok(serverSrc.includes('Customers cannot create support- or admin-authored messages'), 'POST /api/support/messages must reject spoofed sender');

    const postMsgStart = serverSrc.indexOf('export async function handlePostSupportMessage(');
    const postMsgEnd = serverSrc.indexOf('export async function handleMarkSupportMessagesRead(');
    const postMsgSlice = serverSrc.slice(postMsgStart, postMsgEnd);
    assert.equal(postMsgSlice.includes('...msg'), false, 'handlePostSupportMessage must never spread untrusted ...msg');
    assert.ok(postMsgSlice.includes("senderRole: isCallerAdmin ? safeAdminRole : 'CUSTOMER'"), 'Must derive customer senderRole from verified auth');
    assert.ok(postMsgSlice.includes("status: 'sent'"), 'Must force initial status to sent');
    assert.ok(postMsgSlice.includes('isSafeAttachmentUrl'), 'Must validate attachment URL schemes');
    assert.ok(postMsgSlice.includes('mergeSupportRetryMessage'), 'Must preserve status & immutable fields on retry');

    const rulesSrc = fs.readFileSync('firestore.rules', 'utf8');
    assert.ok(rulesSrc.includes("'Customer'"), 'firestore.rules must permit exact WhatsAppSupportChat senderRole Customer');
    assert.ok(rulesSrc.includes("request.resource.data.get('status', 'sent') == 'sent'"), 'firestore.rules must enforce initial status sent on customer create');
    assert.ok(rulesSrc.includes("request.resource.data.keys().hasOnly(["), 'firestore.rules must enforce strict key allowlist on customer create');
    assert.ok(rulesSrc.includes("!('senderName' in request.resource.data)"), 'firestore.rules must reject customer-supplied senderName on direct create');

    const syncSrc = fs.readFileSync('src/services/firestoreSync.ts', 'utf8');
    const fnStart = syncSrc.indexOf('subscribeToAllChatMessages(');
    const fnSlice = syncSrc.slice(fnStart, fnStart + 2500);
    assert.equal(fnSlice.includes('getLocalAll'), false, 'subscribeToAllChatMessages must not merge arbitrary stale localStorage threads');
    assert.equal(syncSrc.includes('Immediate emission from local cache only'), false, 'Stale local cache comment must be corrected');

    const chatSrc = fs.readFileSync('src/components/common/WhatsAppSupportChat.tsx', 'utf8');
    assert.equal(chatSrc.includes('firestoreSync.saveChatMessage(defaultWelcome[0])'), false, 'Client widget must not persist fake support-authored welcome messages');
  });

  await test('Correction 2: Incomplete Auth pagination and Auth listUsers failure accurately return authCrossCheckAvailable=false with warning and preserve records', async () => {
    const fsDb = makeMockFirestore({
      users: {
        uid_keep: { email: 'keep@example.com', firstName: 'Keep', lastName: 'User', role: 'customer', createdAt: '2026-06-01T00:00:00.000Z' },
      },
      accounts: {
        uid_keep: { userId: 'uid_keep', checkingBalance: 500, savingsBalance: 0, totalBalance: 500, availableBalance: 500, accounts: [] },
      },
    });

    // Case A: Pagination exhausted cap with pageToken remaining
    let pageCalls = 0;
    const incompleteAuth = {
      listUsers: async () => {
        pageCalls += 1;
        return { users: [{ uid: 'uid_keep', email: 'keep@example.com', metadata: { creationTime: '2026-06-01T00:00:00.000Z' } }], pageToken: `token_${pageCalls}` };
      },
    };
    const r1 = makeRes();
    await handleGetAdminCustomers(
      { auth: { uid: 'uid_admin', email: 'admin@monvera.test' } } as any,
      r1.res,
      { firestore: fsDb, adminAuth: incompleteAuth, isFirebaseAdminConfiguredFn: () => true }
    );
    assert.equal(r1.state.statusCode, 200);
    assert.equal(r1.state.body.authCrossCheckAvailable, false);
    assert.ok(String(r1.state.body.authCrossCheckWarning || '').includes('incomplete'));
    assert.equal(r1.state.body.customers.length, 1);
    assert.equal(r1.state.body.customers[0].accountClassification, 'UNVERIFIED_AUTH');

    // Case B: listUsers throws
    const failingAuth = {
      listUsers: async () => {
        const err: any = new Error('IAM_DENIED');
        err.code = 'auth/insufficient-permission';
        throw err;
      },
    };
    const r2 = makeRes();
    await handleGetAdminCustomers(
      { auth: { uid: 'uid_admin', email: 'admin@monvera.test' } } as any,
      r2.res,
      { firestore: fsDb, adminAuth: failingAuth, isFirebaseAdminConfiguredFn: () => true }
    );
    assert.equal(r2.state.statusCode, 200);
    assert.equal(r2.state.body.authCrossCheckAvailable, false);
    assert.ok(String(r2.state.body.authCrossCheckWarning || '').includes('unavailable'));
    assert.equal(r2.state.body.customers.length, 1);
  });

  await test('Correction 3 & 6: Safe initials, deduplicated counts/liquidity, warning banner, orphaned UI, and authoritative Auth timestamp precedence', () => {
    const custViewSrc = fs.readFileSync('src/components/admin/AdminCustomersView.tsx', 'utf8');
    assert.ok(custViewSrc.includes('getSafeInitials(cust.firstName, cust.lastName, cust.email)'), 'Must use safe initials helper');
    assert.equal(custViewSrc.includes('{cust.firstName[0]}'), false, 'Must not index firstName[0] unsafely');
    assert.ok(custViewSrc.includes('{dedupedByUid.length} registered banking clients'), 'Header count must use dedupedByUid');
    assert.ok(custViewSrc.includes('${dedupedByUid'), 'Liquidity summary must use dedupedByUid');
    assert.ok(custViewSrc.includes('Firebase Authentication Cross-Check Incomplete'), 'Must display Auth cross-check warning banner');
    assert.ok(custViewSrc.includes('Unverified / Orphaned Firestore Profiles'), 'Must render read-only orphaned profiles section');

    const dashSrc = fs.readFileSync('src/components/admin/AdminDashboard.tsx', 'utf8');
    assert.equal(dashSrc.includes('Math.max(\n          resolveCustomerRegistrationMs'), false, 'mergeCustomers must not use Math.max to override Auth timestamp');
    assert.ok(dashSrc.includes('existingAuthMs > 0'), 'mergeCustomers must prioritize existing valid Auth timestamp');
    assert.ok(dashSrc.includes('incomingAuthMs > 0'), 'mergeCustomers must prioritize incoming valid Auth timestamp');

    // Behavioral check matching AdminDashboard timestamp precedence rules
    const pickEffectiveMs = (existing: any, incoming: any): number => {
      const parseAuth = (u: any) => {
        if (typeof u?.authCreatedAt === 'string' && u.authCreatedAt.trim()) {
          const ms = Date.parse(u.authCreatedAt.trim());
          return Number.isFinite(ms) && ms > 0 ? ms : 0;
        }
        return 0;
      };
      const resolveAny = (u: any) => {
        const a = parseAuth(u);
        if (a > 0) return a;
        const n = Number(u?.registrationTimestampMs);
        if (Number.isFinite(n) && n > 0) return n;
        if (typeof u?.createdAt === 'string' && u.createdAt.trim()) {
          const c = Date.parse(u.createdAt.trim());
          return Number.isFinite(c) && c > 0 ? c : 0;
        }
        return 0;
      };
      const exAuth = parseAuth(existing);
      const inAuth = parseAuth(incoming);
      return exAuth > 0 ? exAuth : inAuth > 0 ? inAuth : (resolveAny(existing) || resolveAny(incoming));
    };

    // 1. Valid Auth + earlier Firestore -> Auth wins
    assert.equal(
      pickEffectiveMs({ authCreatedAt: '2026-05-01T00:00:00.000Z' }, { createdAt: '2025-01-01T00:00:00.000Z' }),
      Date.parse('2026-05-01T00:00:00.000Z')
    );
    // 2. Valid Auth + later Firestore -> Auth still wins
    assert.equal(
      pickEffectiveMs({ authCreatedAt: '2025-05-01T00:00:00.000Z' }, { createdAt: '2026-12-01T00:00:00.000Z' }),
      Date.parse('2025-05-01T00:00:00.000Z')
    );
    // 3. Missing Auth + valid Firestore -> Firestore fallback wins
    assert.equal(
      pickEffectiveMs({ authCreatedAt: null, createdAt: '' }, { authCreatedAt: null, createdAt: '2026-03-10T00:00:00.000Z' }),
      Date.parse('2026-03-10T00:00:00.000Z')
    );
    // 4. Both missing/invalid -> 0 (never Date.now())
    assert.equal(
      pickEffectiveMs({ authCreatedAt: 'bad', createdAt: null }, { authCreatedAt: null, createdAt: 'invalid' }),
      0
    );
  });

  // ===== FINAL HARDENING REGRESSION TESTS (FINDINGS 2, 3, 4) =====

  await test('Finding 2: isSafeAttachmentUrl accepts valid raster images, documents & HTTPS URLs while rejecting SVG data URIs and unsafe schemes', () => {
    // Accepted safe image data URIs
    assert.equal(isSafeAttachmentUrl('data:image/png;base64,iVBORw0KGgo='), true);
    assert.equal(isSafeAttachmentUrl('data:image/jpeg;base64,/9j/4AAQSkZJRg=='), true);
    assert.equal(isSafeAttachmentUrl('data:image/webp;base64,UklGRh4AAABXRUJQ'), true);
    assert.equal(isSafeAttachmentUrl('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'), true);
    // Accepted safe document data URIs
    assert.equal(isSafeAttachmentUrl('data:application/pdf;base64,JVBERi0xLjQK'), true);
    assert.equal(isSafeAttachmentUrl('data:text/plain;charset=utf-8;base64,SGVsbG8='), true);
    // Accepted valid HTTPS URLs
    assert.equal(isSafeAttachmentUrl('https://firebasestorage.googleapis.com/v0/b/monvera/o/proof.png'), true);
    assert.equal(isSafeAttachmentUrl('https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150'), true);
    // Rejected SVG data URI variants
    assert.equal(isSafeAttachmentUrl('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), false);
    assert.equal(isSafeAttachmentUrl('DATA:IMAGE/SVG+XML;BASE64,PHN2Zz48L3N2Zz4='), false);
    assert.equal(isSafeAttachmentUrl('data:image/svg+xml;charset=utf-8;base64,PHN2Zz4='), false);
    assert.equal(isSafeAttachmentUrl('data:image/svg+xml,<svg onload=alert(1)>'), false);
    assert.equal(isSafeAttachmentUrl('data:image/svg;base64,PHN2Zz4='), false);
    // Rejected unsafe URL schemes & malformed URLs
    assert.equal(isSafeAttachmentUrl('javascript:alert(1)'), false);
    assert.equal(isSafeAttachmentUrl('vbscript:msgbox(1)'), false);
    assert.equal(isSafeAttachmentUrl('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=='), false);
    assert.equal(isSafeAttachmentUrl('http://insecure.example.com/proof.png'), false);
    assert.equal(isSafeAttachmentUrl('file:///etc/passwd'), false);
    assert.equal(isSafeAttachmentUrl('https://'), false);
    assert.equal(isSafeAttachmentUrl(''), false);
    assert.equal(isSafeAttachmentUrl(null), false);
  });

  await test('Finding 3: handlePostSupportMessage preserves read status, ownership, and immutable identity across retries and blocks cross-customer message ID overwrite', async () => {
    const fsDb = makeMockFirestore({
      users: {
        uid_a: { firstName: 'Alice', lastName: 'Monvera', email: 'alice@example.com', permanentAccountNumber: '1001112223' },
        uid_b: { firstName: 'Bob', lastName: 'Other', email: 'bob@example.com', permanentAccountNumber: '1004445556' },
      },
    });
    const deps = {
      firestore: fsDb,
      isFirebaseAdminConfiguredFn: () => true,
      isCallerAdministratorFn: async (uid: string) => uid === 'uid_admin',
    };

    const msgId = 'msg_retry_test_1';
    try {
      // 1. New message creation
      const rCreate = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: {
            id: msgId,
            userId: 'uid_a',
            sender: 'user',
            senderName: 'Spoofed Admin',
            senderRole: 'Customer',
            message: 'Initial message',
            timestamp: '2026-12-26T12:00:00.000Z',
            status: 'sent',
          },
        } as any,
        rCreate.res,
        deps
      );
      assert.equal(rCreate.state.statusCode, 200);
      assert.equal(rCreate.state.body.firestorePersisted, true);
      assert.equal(rCreate.state.body.deduplicated, false);
      assert.equal(rCreate.state.body.message.status, 'sent');
      assert.equal(rCreate.state.body.message.senderName, 'Alice Monvera');
      assert.equal(rCreate.state.body.message.senderRole, 'CUSTOMER');

      // 2. Retry of an already-sent message (idempotent, no duplicate)
      const rRetrySent = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_a', sender: 'user', message: 'Initial message', status: 'sent' },
        } as any,
        rRetrySent.res,
        deps
      );
      assert.equal(rRetrySent.state.statusCode, 200);
      assert.equal(rRetrySent.state.body.deduplicated, true);
      assert.equal(rRetrySent.state.body.message.status, 'sent');
      assert.equal(fsDb._cols.get('support_messages').size, 1);

      // Simulate admin marking message as read
      const savedReadAt = '2026-12-26T12:05:00.000Z';
      const existing = fsDb._cols.get('support_messages').get(msgId);
      fsDb._cols.get('support_messages').set(msgId, { ...existing, status: 'read', readAt: savedReadAt });
      serverMemoryDb.supportMessages.set(msgId, { ...existing, status: 'read', readAt: savedReadAt });

      // 3. Retry of an already-read message MUST NOT downgrade to 'sent'
      const rRetryRead = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: {
            id: msgId,
            userId: 'uid_a',
            sender: 'user',
            senderName: 'Another Spoof',
            message: 'Initial message',
            status: 'sent',
          },
        } as any,
        rRetryRead.res,
        deps
      );
      assert.equal(rRetryRead.state.statusCode, 200);
      assert.equal(rRetryRead.state.body.deduplicated, true);
      assert.equal(rRetryRead.state.body.message.status, 'read');
      assert.equal(rRetryRead.state.body.message.readAt, savedReadAt);
      assert.equal(rRetryRead.state.body.message.senderName, 'Alice Monvera');
      assert.equal(fsDb._cols.get('support_messages').get(msgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(msgId).status, 'read');

      // 4. Repeated retry of the same message ID stays 'read' and creates no duplicate
      const rRetryAgain = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_a', sender: 'user', message: 'Initial message', status: 'sent' },
        } as any,
        rRetryAgain.res,
        deps
      );
      assert.equal(rRetryAgain.state.statusCode, 200);
      assert.equal(rRetryAgain.state.body.message.status, 'read');
      assert.equal(rRetryAgain.state.body.message.readAt, savedReadAt);
      assert.equal(fsDb._cols.get('support_messages').size, 1);

      // 5. Cross-customer retry using Customer A's message ID MUST return 403
      const rCrossCust = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_b', email: 'bob@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_b', sender: 'user', message: 'Hijack attempt', status: 'sent' },
        } as any,
        rCrossCust.res,
        deps
      );
      assert.equal(rCrossCust.state.statusCode, 403);
      assert.equal(fsDb._cols.get('support_messages').get(msgId).userId, 'uid_a');
      assert.equal(fsDb._cols.get('support_messages').get(msgId).message, 'Initial message');
    } finally {
      serverMemoryDb.supportMessages.delete(msgId);
    }
  });

  await test('Finding 4: handleMarkSupportMessagesRead commits Firestore before mutating memory, returns 500 on failure, blocks cross-customer access, allows admin & recovers on retry', async () => {
    const custMsgId = 'msg_read_test_cust';
    const supportMsgId = 'msg_read_test_supp';
    const fsDb = makeMockFirestore({
      support_messages: {
        [custMsgId]: { id: custMsgId, userId: 'uid_a', sender: 'user', message: 'Need help', status: 'sent' },
        [supportMsgId]: { id: supportMsgId, userId: 'uid_a', sender: 'support', message: 'How can we help?', status: 'sent' },
      },
    });
    serverMemoryDb.supportMessages.set(custMsgId, { id: custMsgId, userId: 'uid_a', sender: 'user', message: 'Need help', status: 'sent' });
    serverMemoryDb.supportMessages.set(supportMsgId, { id: supportMsgId, userId: 'uid_a', sender: 'support', message: 'How can we help?', status: 'sent' });

    const deps = {
      firestore: fsDb,
      isFirebaseAdminConfiguredFn: () => true,
      isCallerAdministratorFn: async (uid: string) => uid === 'uid_admin',
    };

    try {
      // 1. Customer attempting to mark another customer's messages as read -> 403
      const rForbidden = makeRes();
      await handleMarkSupportMessagesRead(
        { auth: { uid: 'uid_b', email: 'bob@example.com' }, headers: {}, body: { userId: 'uid_a', role: 'user' } } as any,
        rForbidden.res,
        deps
      );
      assert.equal(rForbidden.state.statusCode, 403);
      assert.equal(fsDb._cols.get('support_messages').get(supportMsgId).status, 'sent');
      assert.equal(serverMemoryDb.supportMessages.get(supportMsgId).status, 'sent');

      // 2. Firestore write failure -> HTTP 500, in-memory MUST NOT be falsely marked 'read'
      fsDb._failNextCommit();
      const rFail = makeRes();
      await handleMarkSupportMessagesRead(
        { auth: { uid: 'uid_a', email: 'alice@example.com' }, headers: {}, body: { userId: 'uid_a', role: 'user' } } as any,
        rFail.res,
        deps
      );
      assert.equal(rFail.state.statusCode, 500);
      assert.equal(rFail.state.body.success, false);
      assert.equal(fsDb._cols.get('support_messages').get(supportMsgId).status, 'sent');
      assert.equal(serverMemoryDb.supportMessages.get(supportMsgId).status, 'sent');

      // 3. Retry after failed read-receipt write -> HTTP 200 and both Firestore + memory updated
      const rRetryOk = makeRes();
      await handleMarkSupportMessagesRead(
        { auth: { uid: 'uid_a', email: 'alice@example.com' }, headers: {}, body: { userId: 'uid_a', role: 'user' } } as any,
        rRetryOk.res,
        deps
      );
      assert.equal(rRetryOk.state.statusCode, 200);
      assert.equal(rRetryOk.state.body.success, true);
      assert.equal(rRetryOk.state.body.updatedCount, 1);
      assert.equal(fsDb._cols.get('support_messages').get(supportMsgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(supportMsgId).status, 'read');
      // Customer's own message remains 'sent' until admin reads it
      assert.equal(fsDb._cols.get('support_messages').get(custMsgId).status, 'sent');

      // 4. Administrator marking customer messages as read -> HTTP 200 and persisted
      const rAdminOk = makeRes();
      await handleMarkSupportMessagesRead(
        { auth: { uid: 'uid_admin', email: 'admin@monvera.test' }, headers: {}, body: { userId: 'uid_a', role: 'admin' } } as any,
        rAdminOk.res,
        deps
      );
      assert.equal(rAdminOk.state.statusCode, 200);
      assert.equal(rAdminOk.state.body.success, true);
      assert.equal(rAdminOk.state.body.updatedCount, 1);
      assert.equal(fsDb._cols.get('support_messages').get(custMsgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(custMsgId).status, 'read');
    } finally {
      serverMemoryDb.supportMessages.delete(custMsgId);
      serverMemoryDb.supportMessages.delete(supportMsgId);
    }
  });

  // ===== FINAL TARGETED HARDENING REGRESSION TESTS (CACHE CONSISTENCY & BATCH SAFETY) =====

  await test('Cache Consistency: concurrent read receipt after tx commit, tx contention retry, delivered/read monotonicity, readAt preservation & Firestore/cache convergence', async () => {
    assert.equal(READ_RECEIPT_MAX_BATCH_SIZE, 450);

    const msgId = 'msg_cache_race_1';
    const delivId = 'msg_cache_deliv_1';
    const savedReadAt = '2026-12-26T23:10:00.000Z';

    const store = new Map<string, Map<string, any>>();
    const ensure = (c: string) => {
      if (!store.has(c)) store.set(c, new Map());
      return store.get(c)!;
    };
    ensure('users').set('uid_a', { firstName: 'Alice', lastName: 'Race', email: 'alice@example.com', permanentAccountNumber: '1009998887' });

    let injectReadAfterCommit = false;
    let injectTxContention = false;
    let txAttempts = 0;

    const makeRef = (c: string, id: string): any => ({
      id,
      get: async () => {
        const d = ensure(c).get(id);
        return { id, exists: d !== undefined, data: () => (d !== undefined ? JSON.parse(JSON.stringify(d)) : undefined) };
      },
      set: async (data: any, opts?: { merge?: boolean }) => {
        const prev = opts?.merge ? ensure(c).get(id) || {} : {};
        ensure(c).set(id, { ...prev, ...JSON.parse(JSON.stringify(data)) });
      },
    });

    const raceFs: any = {
      collection: (c: string) => ({ doc: (id: string) => makeRef(c, id) }),
      runTransaction: async (fn: any) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          txAttempts += 1;
          const pending: Array<{ ref: any; data: any; opts?: { merge?: boolean } }> = [];
          const tx = {
            get: (ref: any) => ref.get(),
            set: (ref: any, data: any, opts?: { merge?: boolean }) => pending.push({ ref, data, opts }),
          };
          const out = await fn(tx);
          if (injectTxContention) {
            injectTxContention = false;
            const cur = ensure('support_messages').get(msgId) || { id: msgId, userId: 'uid_a', sender: 'user', senderName: 'Alice Race', senderRole: 'CUSTOMER', message: 'Hi', timestamp: '2026-12-26T23:09:00.000Z', status: 'sent' };
            ensure('support_messages').set(msgId, { ...cur, status: 'read', readAt: savedReadAt });
            continue;
          }
          for (const op of pending) await op.ref.set(op.data, op.opts);
          if (injectReadAfterCommit) {
            injectReadAfterCommit = false;
            // Simulate concurrent read receipt committing to Firestore AND cache right BEFORE post-commit cache reconciliation
            const cur = ensure('support_messages').get(msgId);
            const readDoc = { ...cur, status: 'read', readAt: savedReadAt };
            ensure('support_messages').set(msgId, readDoc);
            serverMemoryDb.supportMessages.set(msgId, readDoc);
          }
          return out;
        }
        throw new Error('TX_RETRY_EXHAUSTED');
      },
    };

    const deps = {
      firestore: raceFs,
      isFirebaseAdminConfiguredFn: () => true,
      isCallerAdministratorFn: async (uid: string) => uid === 'uid_admin',
    };

    try {
      // 1. Create followed by concurrent read receipt between tx commit and cache write
      injectReadAfterCommit = true;
      const r1 = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_a', sender: 'user', message: 'Race check', timestamp: '2026-12-26T23:09:00.000Z', status: 'sent' },
        } as any,
        r1.res,
        deps
      );
      assert.equal(r1.state.statusCode, 200);
      assert.equal(r1.state.body.message.status, 'read');
      assert.equal(r1.state.body.message.readAt, savedReadAt);
      assert.equal(ensure('support_messages').get(msgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(msgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(msgId).readAt, savedReadAt);

      // 2. Retry with stale in-memory cache ('sent') while Firestore holds 'read' -> cache converges to 'read'
      serverMemoryDb.supportMessages.set(msgId, { ...ensure('support_messages').get(msgId), status: 'sent', readAt: undefined });
      const r2 = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_a', sender: 'user', message: 'Race check', status: 'sent' },
        } as any,
        r2.res,
        deps
      );
      assert.equal(r2.state.statusCode, 200);
      assert.equal(r2.state.body.deduplicated, true);
      assert.equal(r2.state.body.message.status, 'read');
      assert.equal(r2.state.body.message.readAt, savedReadAt);
      assert.equal(serverMemoryDb.supportMessages.get(msgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(msgId).readAt, savedReadAt);

      // 3. Transaction contention retry after conflicting read receipt update
      ensure('support_messages').set(msgId, { ...ensure('support_messages').get(msgId), status: 'sent', readAt: undefined });
      serverMemoryDb.supportMessages.delete(msgId);
      injectTxContention = true;
      txAttempts = 0;
      const r3 = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: msgId, userId: 'uid_a', sender: 'user', message: 'Race check', status: 'sent' },
        } as any,
        r3.res,
        deps
      );
      assert.equal(r3.state.statusCode, 200);
      assert.equal(txAttempts, 2);
      assert.equal(r3.state.body.message.status, 'read');
      assert.equal(r3.state.body.message.readAt, savedReadAt);
      assert.equal(ensure('support_messages').get(msgId).status, 'read');
      assert.equal(serverMemoryDb.supportMessages.get(msgId).status, 'read');

      // 4. Delivered message retry never downgrades to 'sent'
      ensure('support_messages').set(delivId, {
        id: delivId,
        userId: 'uid_a',
        sender: 'user',
        senderId: 'uid_a',
        senderName: 'Alice Race',
        senderRole: 'CUSTOMER',
        message: 'Delivered msg',
        timestamp: '2026-12-26T23:09:00.000Z',
        status: 'delivered',
      });
      const rDeliv = makeRes();
      await handlePostSupportMessage(
        {
          auth: { uid: 'uid_a', email: 'alice@example.com' },
          headers: {},
          body: { id: delivId, userId: 'uid_a', sender: 'user', message: 'Delivered msg', status: 'sent' },
        } as any,
        rDeliv.res,
        deps
      );
      assert.equal(rDeliv.state.statusCode, 200);
      assert.equal(rDeliv.state.body.message.status, 'delivered');
      assert.equal(ensure('support_messages').get(delivId).status, 'delivered');
      assert.equal(serverMemoryDb.supportMessages.get(delivId).status, 'delivered');
    } finally {
      serverMemoryDb.supportMessages.delete(msgId);
      serverMemoryDb.supportMessages.delete(delivId);
    }
  });

  await test('Read-Receipt Batch Safety: 0, 1, 450, 451, 500, 950 messages, first/later batch failures, partial retry recovery, cache safety & cross-customer isolation', async () => {
    function makeBatchMockFs(count: number, extraForeignDoc = false) {
      const docs = new Map<string, any>();
      for (let i = 0; i < count; i++) {
        const id = `batch_msg_${i}`;
        docs.set(id, { id, userId: 'uid_batch_a', sender: 'support', message: `m${i}`, status: 'sent' });
      }
      if (extraForeignDoc) {
        docs.set('batch_foreign_1', { id: 'batch_foreign_1', userId: 'uid_batch_b', sender: 'support', message: 'foreign', status: 'sent' });
      }
      const batchSizes: number[] = [];
      let failAtBatch: number | null = null;
      let commitCallCount = 0;
      const fsObj: any = {
        collection: () => ({
          where: () => ({
            where: () => ({
              get: async () => {
                const list = Array.from(docs.entries()).map(([id, data]) => ({
                  id,
                  exists: true,
                  ref: { id },
                  data: () => JSON.parse(JSON.stringify(data)),
                }));
                return { empty: list.length === 0, size: list.length, docs: list };
              },
            }),
          }),
        }),
        batch: () => {
          const ops: Array<{ ref: { id: string }; data: any }> = [];
          return {
            set: (ref: { id: string }, data: any) => ops.push({ ref, data }),
            commit: async () => {
              commitCallCount += 1;
              batchSizes.push(ops.length);
              if (ops.length > 500) {
                throw new Error('FIRESTORE_BATCH_LIMIT_EXCEEDED');
              }
              if (failAtBatch !== null && commitCallCount === failAtBatch) {
                const err: any = new Error('SIMULATED_BATCH_FAILURE');
                err.code = 'unavailable';
                throw err;
              }
              for (const op of ops) {
                docs.set(op.ref.id, { ...docs.get(op.ref.id), ...op.data });
              }
            },
          };
        },
      };
      return {
        fsObj,
        docs,
        batchSizes,
        setFailAtBatch: (n: number | null) => {
          failAtBatch = n;
          commitCallCount = 0;
          batchSizes.length = 0;
        },
      };
    }

    const seedMem = (docs: Map<string, any>) => {
      for (const [id, data] of docs.entries()) {
        serverMemoryDb.supportMessages.set(id, { ...data });
      }
    };
    const clearMem = (docs: Map<string, any>) => {
      for (const id of docs.keys()) {
        serverMemoryDb.supportMessages.delete(id);
      }
    };

    const sizes = [
      { count: 0, expectedBatches: [] },
      { count: 1, expectedBatches: [1] },
      { count: 450, expectedBatches: [450] },
      { count: 451, expectedBatches: [450, 1] },
      { count: 500, expectedBatches: [450, 50] },
      { count: 950, expectedBatches: [450, 450, 50] },
    ];

    for (const tc of sizes) {
      const m = makeBatchMockFs(tc.count, true);
      seedMem(m.docs);
      try {
        const r = makeRes();
        await handleMarkSupportMessagesRead(
          { auth: { uid: 'uid_batch_a', email: 'a@example.com' }, headers: {}, body: { userId: 'uid_batch_a', role: 'user' } } as any,
          r.res,
          { firestore: m.fsObj, isFirebaseAdminConfiguredFn: () => true, isCallerAdministratorFn: async () => false }
        );
        assert.equal(r.state.statusCode, 200, `count=${tc.count}`);
        assert.equal(r.state.body.success, true);
        assert.equal(r.state.body.updatedCount, tc.count);
        assert.equal(r.state.body.totalBatches, tc.expectedBatches.length);
        assert.equal(r.state.body.committedBatches, tc.expectedBatches.length);
        assert.deepEqual(m.batchSizes, tc.expectedBatches, `batch split mismatch for count=${tc.count}`);
        // Foreign customer doc MUST remain untouched even though mock query returned it
        assert.equal(m.docs.get('batch_foreign_1').status, 'sent');
        assert.equal(serverMemoryDb.supportMessages.get('batch_foreign_1').status, 'sent');
        for (let i = 0; i < tc.count; i++) {
          assert.equal(m.docs.get(`batch_msg_${i}`).status, 'read');
          assert.equal(serverMemoryDb.supportMessages.get(`batch_msg_${i}`).status, 'read');
        }
      } finally {
        clearMem(m.docs);
      }
    }

    // Failure in FIRST batch (500 messages): zero Firestore writes, zero cache mutations
    {
      const m = makeBatchMockFs(500);
      seedMem(m.docs);
      m.setFailAtBatch(1);
      try {
        const r = makeRes();
        await handleMarkSupportMessagesRead(
          { auth: { uid: 'uid_batch_a', email: 'a@example.com' }, headers: {}, body: { userId: 'uid_batch_a', role: 'user' } } as any,
          r.res,
          { firestore: m.fsObj, isFirebaseAdminConfiguredFn: () => true, isCallerAdministratorFn: async () => false }
        );
        assert.equal(r.state.statusCode, 500);
        assert.equal(r.state.body.success, false);
        assert.equal(r.state.body.partialFailure, false);
        assert.equal(r.state.body.totalBatches, 2);
        assert.equal(r.state.body.committedBatches, 0);
        assert.equal(r.state.body.failedBatchIndex, 1);
        assert.equal(r.state.body.updatedCount, 0);
        assert.equal(r.state.body.pendingCount, 500);
        for (let i = 0; i < 500; i++) {
          assert.equal(m.docs.get(`batch_msg_${i}`).status, 'sent');
          assert.equal(serverMemoryDb.supportMessages.get(`batch_msg_${i}`).status, 'sent');
        }
      } finally {
        clearMem(m.docs);
      }
    }

    // Failure in SECOND batch (500 messages): batch 1 (450) persisted & cached, batch 2 (50) untouched, retry completes only 50 & preserves batch 1 readAt
    {
      const m = makeBatchMockFs(500);
      seedMem(m.docs);
      m.setFailAtBatch(2);
      try {
        const rFail = makeRes();
        await handleMarkSupportMessagesRead(
          { auth: { uid: 'uid_batch_a', email: 'a@example.com' }, headers: {}, body: { userId: 'uid_batch_a', role: 'user' } } as any,
          rFail.res,
          { firestore: m.fsObj, isFirebaseAdminConfiguredFn: () => true, isCallerAdministratorFn: async () => false }
        );
        assert.equal(rFail.state.statusCode, 500);
        assert.equal(rFail.state.body.success, false);
        assert.equal(rFail.state.body.partialFailure, true);
        assert.equal(rFail.state.body.totalBatches, 2);
        assert.equal(rFail.state.body.committedBatches, 1);
        assert.equal(rFail.state.body.failedBatchIndex, 2);
        assert.equal(rFail.state.body.updatedCount, 450);
        assert.equal(rFail.state.body.pendingCount, 50);
        // Diagnostics must not leak private message content or customer email
        assert.equal(JSON.stringify(rFail.state.body).includes('a@example.com'), false);
        assert.equal(JSON.stringify(rFail.state.body).includes('m499'), false);

        const firstBatchReadAt = m.docs.get('batch_msg_0').readAt;
        assert.ok(firstBatchReadAt);
        for (let i = 0; i < 450; i++) {
          assert.equal(m.docs.get(`batch_msg_${i}`).status, 'read');
          assert.equal(serverMemoryDb.supportMessages.get(`batch_msg_${i}`).status, 'read');
        }
        for (let i = 450; i < 500; i++) {
          assert.equal(m.docs.get(`batch_msg_${i}`).status, 'sent');
          assert.equal(serverMemoryDb.supportMessages.get(`batch_msg_${i}`).status, 'sent');
        }

        // Retry after partial success -> commits only remaining 50 and preserves batch 1 readAt
        m.setFailAtBatch(null);
        const rRetry = makeRes();
        await handleMarkSupportMessagesRead(
          { auth: { uid: 'uid_batch_a', email: 'a@example.com' }, headers: {}, body: { userId: 'uid_batch_a', role: 'user' } } as any,
          rRetry.res,
          { firestore: m.fsObj, isFirebaseAdminConfiguredFn: () => true, isCallerAdministratorFn: async () => false }
        );
        assert.equal(rRetry.state.statusCode, 200);
        assert.equal(rRetry.state.body.success, true);
        assert.equal(rRetry.state.body.updatedCount, 50);
        assert.equal(rRetry.state.body.totalBatches, 1);
        assert.equal(rRetry.state.body.committedBatches, 1);
        assert.deepEqual(m.batchSizes, [50]);
        assert.equal(m.docs.get('batch_msg_0').readAt, firstBatchReadAt);
        for (let i = 0; i < 500; i++) {
          assert.equal(m.docs.get(`batch_msg_${i}`).status, 'read');
          assert.equal(serverMemoryDb.supportMessages.get(`batch_msg_${i}`).status, 'read');
        }
      } finally {
        clearMem(m.docs);
      }
    }
  });

  console.log(`\nALL ${passed} BATCH 3 & BATCH 4 ISOLATED TESTS PASSED.`);
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
