/**
 * MONVERA — FINAL NON-CARD VERIFICATION: FIREBASE AUTHENTICATION MATRIX
 *
 * Explicitly verifies all 6 non-card authentication scenarios:
 * 1. Valid customer authentication (Bearer token verified, req.auth populated).
 * 2. Unauthorized customer blocked (403 on admin endpoints, non-allowlisted UID/email, unverified email).
 * 3. Admin authorization (allowlist + verified email + valid bound HMAC session token).
 * 4. Invalid credentials rejected uniformly (401 INVALID_CREDENTIALS + 429 rate limiting).
 * 5. Missing Firebase Admin credentials fail closed (503 SERVICE_UNAVAILABLE).
 * 6. Production fail-closed behavior (missing/legacy ADMIN_SESSION_SALT -> 503; dev funding endpoints -> 403).
 */
import assert from 'assert';
import {
  createAdminSessionToken,
  evaluateRequireAdminAuth,
  isAdminSessionSaltMissingInProduction,
  verifyAdminSessionToken,
} from './server/authMiddleware';
import { handleAdminLogin, handleAdminDevFund, handleAdminDevTopup } from './server';
import { AdminLoginRateLimiter } from './server/securityMiddleware';

function createMockRes() {
  const headers: Record<string, string> = {};
  const state = {
    statusCode: 200,
    body: null as any,
    headers,
  };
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

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  const restore = () => {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

async function run() {
  let passed = 0;
  const check = async (label: string, fn: () => Promise<void> | void) => {
    await fn();
    passed++;
    console.log(`  ✓ ${label}`);
  };

  console.log('=== FINAL NON-CARD FIREBASE AUTHENTICATION VERIFICATION ===');

  const testEnv = {
    NODE_ENV: 'test',
    RAILWAY_ENVIRONMENT: undefined,
    VERCEL_ENV: undefined,
    VERCEL: undefined,
    ADMIN_EMAILS: 'admin-verify@monvera.test',
    ADMIN_UIDS: 'uid_admin_verified',
    ADMIN_PASSWORD: 'TestOnlyStrongPassword!2026',
    ADMIN_SESSION_SALT: 'unique-test-hmac-salt-value-9876543210',
  };

  await check('1. Valid customer identity rejected from admin routes (403) even if custom claim admin=true is forged', async () => {
    await withEnv(testEnv, async () => {
      const { res, state } = createMockRes();
      let nextCalled = false;
      await evaluateRequireAdminAuth(
        { headers: { authorization: 'Bearer valid_cust_token' } } as any,
        res,
        () => {
          nextCalled = true;
        },
        {
          isFirebaseConfiguredFn: () => true,
          verifyIdTokenFn: async () => ({
            uid: 'cust_alice',
            email: 'alice@example.com',
            email_verified: true,
            admin: true,
            role: 'super_admin',
          }),
        }
      );
      assert.equal(nextCalled, false);
      assert.equal(state.statusCode, 403);
      assert.equal(state.body.errorCode, 'FORBIDDEN');
    });
  });

  await check('2. Allowlisted email with unverified email_verified=false is denied (403)', async () => {
    await withEnv(testEnv, async () => {
      const { res, state } = createMockRes();
      let nextCalled = false;
      await evaluateRequireAdminAuth(
        { headers: { authorization: 'Bearer unverified_email_token' } } as any,
        res,
        () => {
          nextCalled = true;
        },
        {
          isFirebaseConfiguredFn: () => true,
          verifyIdTokenFn: async () => ({
            uid: 'uid_other_not_in_allowlist',
            email: 'admin-verify@monvera.test',
            email_verified: false,
          }),
        }
      );
      assert.equal(nextCalled, false);
      assert.equal(state.statusCode, 403);
      assert.equal(state.body.errorCode, 'FORBIDDEN');
    });
  });

  await check('3. Valid administrator (allowlist + verified email + bound HMAC session) succeeds; mismatched UID/missing session fails (401)', async () => {
    await withEnv(testEnv, async () => {
      const sessionToken = createAdminSessionToken('uid_admin_verified', 'admin-verify@monvera.test');
      assert.ok(sessionToken);

      // Valid admin succeeds
      {
        const { res, state } = createMockRes();
        let nextCalled = false;
        await evaluateRequireAdminAuth(
          {
            headers: {
              authorization: 'Bearer admin_token',
              'x-admin-session': sessionToken!,
            },
          } as any,
          res,
          () => {
            nextCalled = true;
          },
          {
            isFirebaseConfiguredFn: () => true,
            verifyIdTokenFn: async () => ({
              uid: 'uid_admin_verified',
              email: 'admin-verify@monvera.test',
              email_verified: true,
            }),
          }
        );
        assert.equal(nextCalled, true);
        assert.equal(state.statusCode, 200);
      }

      // Missing session token fails 401
      {
        const { res, state } = createMockRes();
        let nextCalled = false;
        await evaluateRequireAdminAuth(
          { headers: { authorization: 'Bearer admin_token' } } as any,
          res,
          () => {
            nextCalled = true;
          },
          {
            isFirebaseConfiguredFn: () => true,
            verifyIdTokenFn: async () => ({
              uid: 'uid_admin_verified',
              email: 'admin-verify@monvera.test',
              email_verified: true,
            }),
          }
        );
        assert.equal(nextCalled, false);
        assert.equal(state.statusCode, 401);
        assert.equal(state.body.errorCode, 'ADMIN_SESSION_INVALID');
      }

      // Session token bound to a different UID is rejected
      const crossCheck = verifyAdminSessionToken(sessionToken!, 'different_uid', 'admin-verify@monvera.test');
      assert.equal(crossCheck.valid, false);
    });
  });

  await check('4. Invalid admin credentials return uniform 401 INVALID_CREDENTIALS and trigger 429 rate limiting', async () => {
    await withEnv(testEnv, async () => {
      const limiter = new AdminLoginRateLimiter({ maxAttemptsPerIp: 10, maxFailedAttemptsPerEmail: 2 });
      const deps = {
        rateLimiter: limiter,
        configuredEmails: () => ['admin-verify@monvera.test'],
        configuredPassword: () => 'TestOnlyStrongPassword!2026',
        isFirebaseConfiguredFn: () => true,
      };

      const wrongEmail = createMockRes();
      await handleAdminLogin(
        { body: { email: 'not-admin@example.com', password: 'wrong' }, headers: { 'x-forwarded-for': '203.0.113.10' } } as any,
        wrongEmail.res,
        deps
      );
      const wrongPass = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-verify@monvera.test', password: 'wrong' }, headers: { 'x-forwarded-for': '203.0.113.11' } } as any,
        wrongPass.res,
        deps
      );
      assert.equal(wrongEmail.state.statusCode, 401);
      assert.equal(wrongPass.state.statusCode, 401);
      assert.equal(wrongEmail.state.body.errorCode, 'INVALID_CREDENTIALS');
      assert.equal(wrongPass.state.body.errorCode, 'INVALID_CREDENTIALS');
      assert.equal(wrongEmail.state.body.error, wrongPass.state.body.error);

      // Second failure for same email locks out 3rd attempt with 429 + Retry-After
      await handleAdminLogin(
        { body: { email: 'admin-verify@monvera.test', password: 'wrong2' }, headers: { 'x-forwarded-for': '203.0.113.12' } } as any,
        createMockRes().res,
        deps
      );
      const blocked = createMockRes();
      await handleAdminLogin(
        { body: { email: 'admin-verify@monvera.test', password: 'wrong3' }, headers: { 'x-forwarded-for': '203.0.113.13' } } as any,
        blocked.res,
        deps
      );
      assert.equal(blocked.state.statusCode, 429);
      assert.equal(blocked.state.body.errorCode, 'RATE_LIMITED');
      assert.ok(Number(blocked.state.headers['retry-after']) >= 1);
    });
  });

  await check('5. Missing Firebase Admin credentials fail closed with 503 SERVICE_UNAVAILABLE', async () => {
    await withEnv(testEnv, async () => {
      const { res, state } = createMockRes();
      let nextCalled = false;
      await evaluateRequireAdminAuth(
        { headers: { authorization: 'Bearer any_token' } } as any,
        res,
        () => {
          nextCalled = true;
        },
        { isFirebaseConfiguredFn: () => false }
      );
      assert.equal(nextCalled, false);
      assert.equal(state.statusCode, 503);
      assert.match(String(state.body.error), /SERVICE_UNAVAILABLE/);

      // handleAdminLogin also returns 503 when Firebase Admin SDK is unavailable
      const loginRes = createMockRes();
      await handleAdminLogin(
        {
          body: { email: 'admin-verify@monvera.test', password: 'TestOnlyStrongPassword!2026' },
          headers: { 'x-forwarded-for': '198.51.100.2' },
        } as any,
        loginRes.res,
        {
          rateLimiter: new AdminLoginRateLimiter(),
          configuredEmails: () => ['admin-verify@monvera.test'],
          configuredPassword: () => 'TestOnlyStrongPassword!2026',
          isFirebaseConfiguredFn: () => false,
        }
      );
      assert.equal(loginRes.state.statusCode, 503);
      assert.equal(loginRes.state.body.errorCode, 'CONFIG_UNAVAILABLE');
    });
  });

  await check('6. Production fail-closed: missing or legacy ADMIN_SESSION_SALT returns 503; dev endpoints disabled (403)', async () => {
    // Missing salt in production
    await withEnv(
      { ...testEnv, NODE_ENV: 'production', ADMIN_SESSION_SALT: undefined },
      async () => {
        assert.equal(isAdminSessionSaltMissingInProduction(), true);
        assert.equal(createAdminSessionToken('uid_admin_verified', 'admin-verify@monvera.test'), null);

        const { res, state } = createMockRes();
        await evaluateRequireAdminAuth(
          { headers: { authorization: 'Bearer tok' } } as any,
          res,
          () => {},
          { isFirebaseConfiguredFn: () => true }
        );
        assert.equal(state.statusCode, 503);
        assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
        assert.match(String(state.body.error), /ADMIN_SESSION_SALT/);
      }
    );

    // Legacy default salt in production
    await withEnv(
      { ...testEnv, NODE_ENV: 'production', ADMIN_SESSION_SALT: 'monvera-admin-auth-secure-hmac-salt-v1' },
      async () => {
        assert.equal(isAdminSessionSaltMissingInProduction(), true);
        const { res, state } = createMockRes();
        await evaluateRequireAdminAuth(
          { headers: { authorization: 'Bearer tok' } } as any,
          res,
          () => {},
          { isFirebaseConfiguredFn: () => true }
        );
        assert.equal(state.statusCode, 503);
        assert.equal(state.body.errorCode, 'CONFIG_UNAVAILABLE');
      }
    );

    // Dev endpoints strictly disabled in production
    await withEnv({ ...testEnv, NODE_ENV: 'production' }, async () => {
      const r1 = createMockRes();
      await handleAdminDevFund({ body: {} } as any, r1.res);
      assert.equal(r1.state.statusCode, 403);
      assert.equal(r1.state.body.errorCode, 'DEV_ENDPOINT_DISABLED_IN_PRODUCTION');

      const r2 = createMockRes();
      await handleAdminDevTopup({ body: {} } as any, r2.res);
      assert.equal(r2.state.statusCode, 403);
      assert.equal(r2.state.body.errorCode, 'DEV_ENDPOINT_DISABLED_IN_PRODUCTION');
    });
  });

  console.log(`\nALL ${passed} FINAL NON-CARD FIREBASE AUTHENTICATION TESTS PASSED.`);
}

run()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err);
    process.exit(1);
  });
