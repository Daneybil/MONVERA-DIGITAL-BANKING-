import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import {
  createCorsMiddleware,
  securityHeadersMiddleware,
  sanitizeKycImageMimeType,
  AdminLoginRateLimiter,
  timingSafeSecretCompare,
} from './server/securityMiddleware';
import {
  handleGetKycDocument,
  handleAdminLogin,
  handleAdminDevFund,
  handleAdminDevTopup,
} from './server';
import { ServerNotificationDispatcher } from './server/services/notificationDispatcher';
import { emailService } from './server/services/emailService';
import { smsService } from './server/services/smsService';

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: any = undefined;
  let sent = false;
  const res: any = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = String(val);
      return res;
    },
    header(name: string, val: string) {
      headers[name.toLowerCase()] = String(val);
      return res;
    },
    json(payload: any) {
      body = payload;
      sent = true;
      return res;
    },
    send(payload: any) {
      body = payload;
      sent = true;
      return res;
    },
    sendStatus(code: number) {
      statusCode = code;
      sent = true;
      return res;
    },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getBody: () => body,
    isSent: () => sent,
  };
  return res as Response & {
    getStatus: () => number;
    getHeaders: () => Record<string, string>;
    getBody: () => any;
    isSent: () => boolean;
  };
}

function createInMemoryFirestore(seed: Record<string, Record<string, any>> = {}) {
  const store = new Map<string, Record<string, any>>();
  for (const [k, v] of Object.entries(seed)) store.set(k, { ...v });

  const makeDocRef = (fullPath: string): any => ({
    path: fullPath,
    id: fullPath.split('/').pop(),
    async get() {
      const val = store.get(fullPath);
      return {
        exists: val !== undefined,
        id: fullPath.split('/').pop(),
        data: () => (val ? { ...val } : undefined),
      };
    },
    async set(data: any, opts?: { merge?: boolean }) {
      const prev = opts?.merge ? store.get(fullPath) || {} : {};
      store.set(fullPath, { ...prev, ...data });
    },
    collection(sub: string) {
      return makeColRef(`${fullPath}/${sub}`);
    },
  });

  const makeColRef = (colPath: string): any => ({
    doc(id: string) {
      return makeDocRef(`${colPath}/${id}`);
    },
    where() {
      return this;
    },
    limit() {
      return this;
    },
    async get() {
      const docs: any[] = [];
      const prefix = `${colPath}/`;
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest.includes('/')) {
          docs.push({
            id: rest,
            exists: true,
            ref: makeDocRef(k),
            data: () => ({ ...v }),
          });
        }
      }
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });

  return {
    collection: (name: string) => makeColRef(name),
  };
}

async function runTests() {
  const savedEnv = { ...process.env };
  const origEmailSend = emailService.sendTransactionalEmail.bind(emailService);
  const origSmsSend = smsService.sendTransactionSms.bind(smsService);

  try {
    // 1. CORS explicit allowlist & credential safety
    {
      process.env.CORS_ALLOWED_ORIGINS = 'https://app.monvera.example';
      const cors = createCorsMiddleware();

      // Untrusted origin rejected (GET & OPTIONS)
      let nextCalled = false;
      const evilRes = createMockRes();
      cors(
        { method: 'GET', headers: { origin: 'https://evil.attacker.com', host: 'api.monvera.example' } } as Request,
        evilRes,
        () => { nextCalled = true; }
      );
      assert.strictEqual(nextCalled, false);
      assert.strictEqual(evilRes.getStatus(), 403);
      assert.strictEqual(evilRes.getBody()?.errorCode, 'CORS_ORIGIN_FORBIDDEN');
      assert.strictEqual(evilRes.getHeaders()['access-control-allow-origin'], undefined);
      assert.strictEqual(evilRes.getHeaders()['access-control-allow-credentials'], undefined);

      const evilPreRes = createMockRes();
      cors(
        { method: 'OPTIONS', headers: { origin: 'https://evil.attacker.com', host: 'api.monvera.example' } } as Request,
        evilPreRes,
        () => { nextCalled = true; }
      );
      assert.strictEqual(evilPreRes.getStatus(), 403);

      // Trusted origin allowed with credentials + Vary: Origin
      nextCalled = false;
      const goodRes = createMockRes();
      cors(
        { method: 'GET', headers: { origin: 'https://app.monvera.example', host: 'api.monvera.example' } } as Request,
        goodRes,
        () => { nextCalled = true; }
      );
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(goodRes.getHeaders()['access-control-allow-origin'], 'https://app.monvera.example');
      assert.strictEqual(goodRes.getHeaders()['access-control-allow-credentials'], 'true');
      assert.strictEqual(goodRes.getHeaders()['vary'], 'Origin');

      // Missing Origin passes without wildcard '*' + credentials
      nextCalled = false;
      const noOriginRes = createMockRes();
      cors(
        { method: 'GET', headers: { host: 'api.monvera.example' } } as Request,
        noOriginRes,
        () => { nextCalled = true; }
      );
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(noOriginRes.getHeaders()['access-control-allow-origin'], undefined);
      assert.strictEqual(noOriginRes.getHeaders()['access-control-allow-credentials'], undefined);

      // Same-host allowed
      nextCalled = false;
      const sameHostRes = createMockRes();
      cors(
        { method: 'GET', headers: { origin: 'https://api.monvera.example', host: 'api.monvera.example' } } as Request,
        sameHostRes,
        () => { nextCalled = true; }
      );
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(sameHostRes.getHeaders()['access-control-allow-origin'], 'https://api.monvera.example');
      console.log('✓ Test 1 PASS: CORS explicit trusted-origin allowlist rejects untrusted origins & omits wildcard credentials');
    }

    // 2. HTTP security headers & endpoint-specific body limits
    {
      const prevTest2NodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      const secRes = createMockRes();
      let nextCalled = false;
      securityHeadersMiddleware(
        { secure: true, headers: { 'x-forwarded-proto': 'https' } } as unknown as Request,
        secRes,
        () => { nextCalled = true; }
      );
      if (prevTest2NodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevTest2NodeEnv;
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(secRes.getHeaders()['x-content-type-options'], 'nosniff');
      assert.strictEqual(secRes.getHeaders()['referrer-policy'], 'strict-origin-when-cross-origin');
      assert.strictEqual(secRes.getHeaders()['x-permitted-cross-domain-policies'], 'none');
      assert.strictEqual(secRes.getHeaders()['x-frame-options'], undefined, 'Must not block preview iframes');
      assert.match(secRes.getHeaders()['strict-transport-security'] || '', /max-age=31536000/);

      const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
      assert.match(serverSrc, /app\.disable\('x-powered-by'\)/);
      assert.match(serverSrc, /limit:\s*'2mb'/);
      assert.match(serverSrc, /app\.use\('\/api\/kyc\/submit',\s*express\.json\(\{\s*limit:\s*'25mb'\s*\}\)\)/);
      assert.match(serverSrc, /app\.use\('\/api\/support\/messages',\s*express\.json\(\{\s*limit:\s*'10mb'\s*\}\)\)/);
      assert.match(serverSrc, /app\.use\('\/api\/auth\/update-avatar',\s*express\.json\(\{\s*limit:\s*'5mb'\s*\}\)\)/);
      console.log('✓ Test 2 PASS: HTTP security headers & endpoint-specific JSON body limits verified');
    }

    // 3. KYC header-only auth, safe raster MIME types, and nosniff
    {
      assert.strictEqual(sanitizeKycImageMimeType('image/jpeg'), 'image/jpeg');
      assert.strictEqual(sanitizeKycImageMimeType('image/png'), 'image/png');
      assert.strictEqual(sanitizeKycImageMimeType('image/webp'), 'image/webp');
      assert.strictEqual(sanitizeKycImageMimeType('image/svg+xml'), null);
      assert.strictEqual(sanitizeKycImageMimeType('text/html'), null);

      const mockFs = createInMemoryFirestore({
        'users/cust_a/kyc_documents/front': {
          imageBase64: 'data:image/png;base64,iVBORw0KGgo=',
          uploadedAt: '2026-12-01T00:00:00.000Z',
        },
        'users/cust_a/kyc_documents/address': {
          imageBase64: 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+',
          uploadedAt: '2026-12-01T00:00:00.000Z',
        },
      });

      // Unauthenticated with query param token/adminSession MUST be rejected with 401
      const unauthRes = createMockRes();
      await handleGetKycDocument(
        {
          params: { userId: 'cust_a', docType: 'front' },
          query: { token: 'fake_query_token', adminSession: 'fake_query_session', raw: 'true' },
          headers: {},
        } as any,
        unauthRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(unauthRes.getStatus(), 401);

      // Cross-customer rejected 403
      const crossRes = createMockRes();
      await handleGetKycDocument(
        {
          params: { userId: 'cust_a', docType: 'front' },
          query: { raw: 'true' },
          headers: {},
          auth: { uid: 'cust_b', email: 'b@example.com' },
        } as any,
        crossRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(crossRes.getStatus(), 403);

      // Authorized owner gets safe PNG with nosniff
      const ownerRes = createMockRes();
      await handleGetKycDocument(
        {
          params: { userId: 'cust_a', docType: 'front' },
          query: { raw: 'true' },
          headers: {},
          auth: { uid: 'cust_a', email: 'a@example.com' },
        } as any,
        ownerRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(ownerRes.getStatus(), 200);
      assert.strictEqual(ownerRes.getHeaders()['content-type'], 'image/png');
      assert.strictEqual(ownerRes.getHeaders()['x-content-type-options'], 'nosniff');
      assert.match(ownerRes.getHeaders()['cache-control'] || '', /no-store/);

      // SVG data URL blocked with 415 in both raw and JSON mode
      const svgRawRes = createMockRes();
      await handleGetKycDocument(
        {
          params: { userId: 'cust_a', docType: 'address' },
          query: { raw: 'true' },
          headers: {},
          auth: { uid: 'cust_a', email: 'a@example.com' },
        } as any,
        svgRawRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(svgRawRes.getStatus(), 415);

      const svgJsonRes = createMockRes();
      await handleGetKycDocument(
        {
          params: { userId: 'cust_a', docType: 'address' },
          query: {},
          headers: {},
          auth: { uid: 'cust_a', email: 'a@example.com' },
        } as any,
        svgJsonRes,
        { firestore: mockFs as any, isAdminFn: async () => false }
      );
      assert.strictEqual(svgJsonRes.getStatus(), 415);

      console.log('✓ Test 3 PASS: KYC endpoint enforces header-only auth, owner/admin access, raster MIME allowlist, and nosniff');
    }

    // 4. Admin login rate limiting & email enumeration defense
    {
      assert.strictEqual(timingSafeSecretCompare('correct-secret', 'correct-secret'), true);
      assert.strictEqual(timingSafeSecretCompare('short', 'much-longer-secret'), false);

      let nowMs = 1_000_000;
      const limiter = new AdminLoginRateLimiter({
        windowMs: 60_000,
        maxAttemptsPerIp: 10,
        maxFailedAttemptsPerEmail: 3,
        nowFn: () => nowMs,
      });

      const unknownEmailRes = createMockRes();
      await handleAdminLogin(
        { body: { email: 'notadmin@example.com', password: 'wrong' }, headers: { 'x-forwarded-for': '10.0.0.1' }, socket: {} } as any,
        unknownEmailRes,
        {
          rateLimiter: limiter,
          configuredEmails: () => ['admin@monvera.example'],
          configuredPassword: () => 'SuperSecret123!',
          isFirebaseConfiguredFn: () => false,
        }
      );

      const wrongPwRes = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin@monvera.example', password: 'wrong' }, headers: { 'x-forwarded-for': '10.0.0.2' }, socket: {} } as any,
        wrongPwRes,
        {
          rateLimiter: limiter,
          configuredEmails: () => ['admin@monvera.example'],
          configuredPassword: () => 'SuperSecret123!',
          isFirebaseConfiguredFn: () => false,
        }
      );

      // Identical status, errorCode, and message (no email enumeration!)
      assert.strictEqual(unknownEmailRes.getStatus(), 401);
      assert.strictEqual(wrongPwRes.getStatus(), 401);
      assert.strictEqual(unknownEmailRes.getBody().errorCode, 'INVALID_CREDENTIALS');
      assert.strictEqual(wrongPwRes.getBody().errorCode, 'INVALID_CREDENTIALS');
      assert.strictEqual(unknownEmailRes.getBody().error, wrongPwRes.getBody().error);

      // Exhaust per-email limit (already 1 failure for admin@monvera.example)
      for (let i = 0; i < 2; i++) {
        const r = createMockRes();
        await handleAdminLogin(
          { body: { email: 'admin@monvera.example', password: 'wrong' }, headers: { 'x-forwarded-for': `10.0.0.${i + 3}` }, socket: {} } as any,
          r,
          {
            rateLimiter: limiter,
            configuredEmails: () => ['admin@monvera.example'],
            configuredPassword: () => 'SuperSecret123!',
            isFirebaseConfiguredFn: () => false,
          }
        );
        assert.strictEqual(r.getStatus(), 401);
      }

      const throttledRes = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin@monvera.example', password: 'SuperSecret123!' }, headers: { 'x-forwarded-for': '10.0.0.9' }, socket: {} } as any,
        throttledRes,
        {
          rateLimiter: limiter,
          configuredEmails: () => ['admin@monvera.example'],
          configuredPassword: () => 'SuperSecret123!',
          isFirebaseConfiguredFn: () => false,
        }
      );
      assert.strictEqual(throttledRes.getStatus(), 429);
      assert.strictEqual(throttledRes.getBody().errorCode, 'RATE_LIMITED');
      assert.ok(Number(throttledRes.getHeaders()['retry-after']) >= 1);

      console.log('✓ Test 4 PASS: Admin login prevents email enumeration and enforces sliding-window rate limits (429)');
    }

    // 5. Dev funding & top-up disabled in production
    {
      process.env.NODE_ENV = 'production';
      const fundRes = createMockRes();
      await handleAdminDevFund(
        { auth: { uid: 'adm_1' }, body: { targetUserId: 'u1', amount: 100 } } as any,
        fundRes
      );
      assert.strictEqual(fundRes.getStatus(), 403);
      assert.strictEqual(fundRes.getBody().errorCode, 'DEV_ENDPOINT_DISABLED_IN_PRODUCTION');

      const topupRes = createMockRes();
      handleAdminDevTopup(
        { auth: { uid: 'adm_1' }, body: { amount: 1000 } } as any,
        topupRes
      );
      assert.strictEqual(topupRes.getStatus(), 403);
      assert.strictEqual(topupRes.getBody().errorCode, 'DEV_ENDPOINT_DISABLED_IN_PRODUCTION');
      console.log('✓ Test 5 PASS: Dev funding and top-up endpoints fail closed (403) in production');
    }

    // 6. Notification SYSTEM policy: grant lifecycle SYSTEM sends Email/SMS; generic SYSTEM does NOT
    {
      const emailCalls: any[] = [];
      const smsCalls: any[] = [];
      emailService.sendTransactionalEmail = async (p: any) => {
        emailCalls.push(p);
        return { success: true, delivered: true, status: 'SENT', provider: 'mock' } as any;
      };
      smsService.sendTransactionSms = async (p: any) => {
        smsCalls.push(p);
        return { success: true, delivered: true, status: 'SENT', provider: 'mock' } as any;
      };

      const fsMem = createInMemoryFirestore({
        'users/u_notif': { email: 'u@example.com', phone: '+15550001111' },
      });
      const dispatcher = new ServerNotificationDispatcher({
        firestore: fsMem as any,
        isAdminConfigured: () => true,
        isMessagingConfigured: () => false,
      });

      const genericRes = await dispatcher.dispatch({
        transactionId: 'tx_sys_generic',
        referenceNumber: 'REF-GEN-1',
        eventKey: 'generic_system_notice:1',
        type: 'SYSTEM',
        userId: 'u_notif',
        recipientEmail: 'u@example.com',
        recipientPhone: '+15550001111',
        title: 'Generic Notice',
        body: 'Generic system info',
      });
      assert.strictEqual(genericRes.sms.delivered, false);
      assert.strictEqual(genericRes.sms.status, 'UNCONFIGURED_PROVIDER');
      assert.strictEqual(genericRes.email.delivered, false);
      assert.strictEqual(genericRes.email.status, 'UNCONFIGURED_PROVIDER');
      assert.strictEqual(smsCalls.length, 0);
      assert.strictEqual(emailCalls.length, 0);

      const grantRes = await dispatcher.dispatch({
        transactionId: 'grnt_abc123',
        referenceNumber: 'MVG-2026-0001',
        eventKey: 'grnt_abc123:APPROVED',
        type: 'SYSTEM',
        userId: 'u_notif',
        recipientEmail: 'u@example.com',
        recipientPhone: '+15550001111',
        title: 'Grant Application Approved — Monvera',
        body: 'Your grant application was approved.',
        actionUrl: '/dashboard?view=grants',
      });
      assert.strictEqual(grantRes.sms.delivered, true);
      assert.strictEqual(grantRes.email.delivered, true);
      assert.strictEqual(smsCalls.length, 1);
      assert.strictEqual(emailCalls.length, 1);

      console.log('✓ Test 6 PASS: SYSTEM notification policy blocks generic SYSTEM SMS/Email while preserving grant lifecycle alerts');
    }

    // 7. Firestore rules, indexes & pagination wiring static checks (non-card)
    {
      const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
      assert.match(rules, /'permanentAccountNumber'/);
      assert.match(rules, /'hasApprovedGrant'/);
      assert.match(rules, /docId in \['front', 'back', 'address', 'selfie', 'ssn'\]/);
      assert.match(rules, /'assignedTo', 'adminNotes', 'resolution', 'resolvedAt', 'resolvedBy'/);
      assert.match(rules, /request\.resource\.data\.get\('principal', null\) == resource\.data\.get\('principal', null\)/);
      assert.match(rules, /request\.resource\.data\.get\('interestRate', null\) == resource\.data\.get\('interestRate', null\)/);
      // Confirm card rules remain intact and untouched
      assert.match(rules, /match \/cards\/\{cardId\} \{/);
      assert.match(rules, /match \/card_activation_requests\/\{requestId\} \{/);

      const indexes = JSON.parse(fs.readFileSync(path.resolve('firestore.indexes.json'), 'utf8'));
      const indexKeys = (indexes.indexes || []).map(
        (idx: any) =>
          `${idx.collectionGroup}:${idx.fields.map((f: any) => `${f.fieldPath}:${f.order}`).join(',')}`
      );
      assert.ok(indexKeys.includes('grant_reserve_ledger:reserveId:ASCENDING,timestamp:DESCENDING'));
      assert.ok(indexKeys.includes('grant_applications:status:ASCENDING,submittedAt:DESCENDING'));
      assert.ok(indexKeys.includes('grant_applications:paymentStatus:ASCENDING,submittedAt:DESCENDING'));
      assert.ok(indexKeys.includes('grant_applications:status:ASCENDING,paymentStatus:ASCENDING,submittedAt:DESCENDING'));

      const grantApiSrc = fs.readFileSync(path.resolve('src/services/grantApi.ts'), 'utf8');
      assert.match(grantApiSrc, /query\.set\('cursor', params\.cursor\)/);
      assert.match(grantApiSrc, /query\.set\('limit', String\(params\.limit\)\)/);

      const grantViewSrc = fs.readFileSync(path.resolve('src/components/admin/AdminGrantApplicationsView.tsx'), 'utf8');
      assert.match(grantViewSrc, /Load More Applications/);
      assert.match(grantViewSrc, /mergeApplicationsDeduped/);
      assert.match(grantViewSrc, /End of records/);

      console.log('✓ Test 7 PASS: Non-card Firestore rules, composite indexes, and grant admin pagination wiring verified');
    }

    console.log('\nALL 7/7 NON-CARD SECURITY HARDENING TESTS PASSED.');
    process.exit(0);
  } finally {
    emailService.sendTransactionalEmail = origEmailSend;
    smsService.sendTransactionSms = origSmsSend;
    process.env = savedEnv;
  }
}

runTests().catch((err) => {
  console.error('❌ Non-card security hardening test failed:', err);
  process.exit(1);
});
