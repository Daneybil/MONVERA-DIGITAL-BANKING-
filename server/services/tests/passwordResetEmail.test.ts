// Monvera Digital Banking — Branded Password Reset Email & Action Flow Tests
// Covers HTML/text rendering, official logo asset, green-and-white brand identity,
// custom-domain URL rewriting, rate limiting, enumeration protection, suppression handling,
// SES transport integration, secret/URL log hygiene, and duplicate-email prevention.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { emailService } from '../emailService';
import {
  DEFAULT_PASSWORD_RESET_SENDER,
  GENERIC_RESET_RESPONSE_MESSAGE,
  MONVERA_SUPPORT_EMAIL,
  PASSWORD_RESET_EMAIL_SUBJECT,
  PasswordResetRateLimiter,
  buildBrandedPasswordResetUrl,
  buildPasswordResetEmailTemplate,
  handlePasswordResetRequest,
  resolvePasswordResetLogoUrl,
  resolvePasswordResetSender,
} from '../passwordResetEmailService';

function createMockRes() {
  const headers = new Map<string, string>();
  let statusCode = 200;
  let body: any = null;
  const res: any = {
    setHeader: (k: string, v: string) => headers.set(k.toLowerCase(), String(v)),
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (payload: any) => {
      body = payload;
      return res;
    },
    getStatus: () => statusCode,
    getBody: () => body,
    getHeader: (k: string) => headers.get(k.toLowerCase()),
  };
  return res;
}

function createMockReq(body: Record<string, any>, ip = '198.51.100.10') {
  return {
    body,
    headers: { 'x-forwarded-for': ip },
    socket: { remoteAddress: ip },
    ip,
  } as any;
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  const savedEnv = { ...process.env };
  const restoreEnv = () => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  };

  try {
    await test('Official logo asset exists and URL defaults to HTTPS monveradigitalbanking.space/apple-touch-icon.png', () => {
      assert.equal(fs.existsSync('public/apple-touch-icon.png'), true);
      const url = resolvePasswordResetLogoUrl({} as NodeJS.ProcessEnv);
      assert.equal(url, 'https://www.monveradigitalbanking.space/apple-touch-icon.png');
      const sender = resolvePasswordResetSender({} as NodeJS.ProcessEnv);
      assert.equal(sender, DEFAULT_PASSWORD_RESET_SENDER);
      assert.equal(sender.includes(MONVERA_SUPPORT_EMAIL), true);
    });

    await test('Branded HTML and plain-text email render approved wording, colours, logo, Outlook VML, and clean footer', () => {
      const sampleUrl = 'https://www.monveradigitalbanking.space/auth/action?mode=resetPassword&oobCode=RealCode_123';
      const { subject, html, text } = buildPasswordResetEmailTemplate({
        resetUrl: sampleUrl,
        year: 2027,
        logoUrl: 'https://www.monveradigitalbanking.space/apple-touch-icon.png',
      });

      assert.equal(subject, PASSWORD_RESET_EMAIL_SUBJECT);
      assert.equal(subject, 'Reset Your MONVERA Digital Banking Password');

      // HTML checks
      assert.equal(html.includes('https://www.monveradigitalbanking.space/apple-touch-icon.png'), true);
      assert.equal(html.includes('#064e3b'), true);
      assert.equal(html.includes('#ffffff'), true);
      assert.equal(html.includes('#f0f7f4'), true);
      assert.equal(html.includes('#047857'), true);
      assert.equal(html.includes('Reset Your Password'), true);
      assert.equal(html.includes('RESET MY PASSWORD'), true);
      assert.equal(html.includes('v:roundrect'), true);
      assert.equal(html.includes('Secure Banking. Simplified.'), true);
      assert.equal(html.includes('support@monveradigitalbanking.space'), true);
      assert.equal(html.includes('2027 MONVERA Digital Banking. All rights reserved.'), true);
      assert.equal(html.includes('MONVERA will never ask you to disclose your password or confidential authentication codes by email.'), true);
      assert.equal(html.includes('firebaseapp.com'), false);
      assert.equal(html.includes('oobCode=RealCode_123'), true);

      // Plain-text alternative checks
      assert.equal(text.includes('Reset Your Password'), true);
      assert.equal(text.includes(sampleUrl), true);
      assert.equal(text.includes('support@monveradigitalbanking.space'), true);
      assert.equal(text.includes('© 2027 MONVERA Digital Banking. All rights reserved.'), true);
      assert.equal(text.includes('firebaseapp.com'), false);
    });

    await test('HTML template escapes dynamic URL and logo attributes against injection', () => {
      const { html } = buildPasswordResetEmailTemplate({
        resetUrl: 'https://www.monveradigitalbanking.space/auth/action?mode=resetPassword&oobCode=abc"><script>alert(1)</script>',
        logoUrl: 'https://www.monveradigitalbanking.space/logo.png?x="><img src=x>',
        year: 2027,
      });
      assert.equal(html.includes('<script>alert(1)</script>'), false);
      assert.equal(html.includes('&lt;script&gt;'), true);
      assert.equal(html.includes('"><img src=x>'), false);
    });

    await test('buildBrandedPasswordResetUrl removes firebaseapp.com while preserving genuine Firebase oobCode', () => {
      const firebaseLink =
        'https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=GENUINE_OOB_XYZ_99&apiKey=AIzaTest&lang=en';
      const branded = buildBrandedPasswordResetUrl(firebaseLink, {} as NodeJS.ProcessEnv);
      const parsed = new URL(branded);
      assert.equal(parsed.origin, 'https://www.monveradigitalbanking.space');
      assert.equal(parsed.pathname, '/auth/action');
      assert.equal(parsed.searchParams.get('mode'), 'resetPassword');
      assert.equal(parsed.searchParams.get('oobCode'), 'GENUINE_OOB_XYZ_99');
      assert.equal(parsed.searchParams.get('lang'), 'en');
      assert.equal(branded.includes('firebaseapp.com'), false);

      // Optional Firebase Hosting custom auth domain mode
      const customHosted = buildBrandedPasswordResetUrl(firebaseLink, {
        PASSWORD_RESET_USE_FIREBASE_CUSTOM_DOMAIN: 'true',
        PASSWORD_RESET_ACTION_URL: 'https://auth.monveradigitalbanking.space/__/auth/action',
      } as NodeJS.ProcessEnv);
      const parsedCustom = new URL(customHosted);
      assert.equal(parsedCustom.origin, 'https://auth.monveradigitalbanking.space');
      assert.equal(parsedCustom.pathname, '/__/auth/action');
      assert.equal(parsedCustom.searchParams.get('oobCode'), 'GENUINE_OOB_XYZ_99');
      assert.equal(parsedCustom.searchParams.get('apiKey'), 'AIzaTest');

      // Rejects missing oobCode and wrong mode
      assert.throws(() =>
        buildBrandedPasswordResetUrl('https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=123', {} as NodeJS.ProcessEnv)
      );
      assert.throws(() =>
        buildBrandedPasswordResetUrl('https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword', {} as NodeJS.ProcessEnv)
      );
    });

    await test('Endpoint validates email, enforces rate limits, hides account existence, and never logs reset URL or oobCode', async () => {
      const secretOob = 'SUPER_SECRET_OOB_CODE_DO_NOT_LOG_777';
      let capturedEmail: any = null;
      const loggedLines: string[] = [];
      const origLog = console.log;
      const origErr = console.error;
      console.log = (...args: any[]) => loggedLines.push(args.join(' '));
      console.error = (...args: any[]) => loggedLines.push(args.join(' '));

      try {
        const limiter = new PasswordResetRateLimiter({ maxPerIp: 5, maxPerEmail: 2 });

        // Invalid email -> 400
        const badRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'not-an-email' }), badRes, {
          rateLimiter: limiter,
        });
        assert.equal(badRes.getStatus(), 400);

        // Existing user -> 200 generic message, dispatches branded email once
        const okRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'Customer@Example.com' }), okRes, {
          rateLimiter: limiter,
          envOverride: {} as NodeJS.ProcessEnv,
          auth: {
            generatePasswordResetLink: async (email) => {
              assert.equal(email, 'customer@example.com');
              return `https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=${secretOob}&lang=en`;
            },
          },
          sendBrandedEmailFn: async (params) => {
            capturedEmail = params;
            return { success: true, delivered: true, status: 'SENT', messageId: 'ses-reset-1', provider: 'ses' };
          },
        });
        assert.equal(okRes.getStatus(), 200);
        assert.deepEqual(okRes.getBody(), { success: true, message: GENERIC_RESET_RESPONSE_MESSAGE });
        assert.equal(capturedEmail.from, DEFAULT_PASSWORD_RESET_SENDER);
        assert.equal(capturedEmail.subject, PASSWORD_RESET_EMAIL_SUBJECT);
        assert.equal(capturedEmail.html.includes('firebaseapp.com'), false);
        assert.equal(capturedEmail.html.includes(secretOob), true);

        // Non-existent user -> exact same 200 generic response (no account enumeration)
        const notFoundRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'missing@example.com' }), notFoundRes, {
          rateLimiter: limiter,
          envOverride: {} as NodeJS.ProcessEnv,
          auth: {
            generatePasswordResetLink: async () => {
              const e: any = new Error('User not found');
              e.code = 'auth/user-not-found';
              throw e;
            },
          },
          sendBrandedEmailFn: async () => {
            throw new Error('Should not send for unknown user');
          },
        });
        assert.equal(notFoundRes.getStatus(), 200);
        assert.deepEqual(notFoundRes.getBody(), okRes.getBody());

        // Suppressed recipient -> exact same 200 generic response
        const supRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'suppressed@example.com' }), supRes, {
          rateLimiter: limiter,
          envOverride: {} as NodeJS.ProcessEnv,
          auth: {
            generatePasswordResetLink: async () =>
              'https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=ANOTHER_SECRET',
          },
          sendBrandedEmailFn: async () => ({
            success: true,
            delivered: false,
            status: 'SUPPRESSED',
            provider: 'suppression',
          }),
        });
        assert.equal(supRes.getStatus(), 200);
        assert.deepEqual(supRes.getBody(), okRes.getBody());

        // Second request for customer@example.com allowed; third request rate-limited -> 429
        const secondRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'customer@example.com' }), secondRes, {
          rateLimiter: limiter,
          envOverride: {} as NodeJS.ProcessEnv,
          auth: {
            generatePasswordResetLink: async () =>
              `https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=${secretOob}`,
          },
          sendBrandedEmailFn: async () => ({
            success: true,
            delivered: true,
            status: 'SENT',
            messageId: 'ses-reset-2',
            provider: 'ses',
          }),
        });
        assert.equal(secondRes.getStatus(), 200);

        const thirdRes = createMockRes();
        await handlePasswordResetRequest(createMockReq({ email: 'customer@example.com' }), thirdRes, {
          rateLimiter: limiter,
          envOverride: {} as NodeJS.ProcessEnv,
          auth: { generatePasswordResetLink: async () => { throw new Error('Should not be called'); } },
        });
        assert.equal(thirdRes.getStatus(), 429);
        assert.ok(thirdRes.getHeader('retry-after'));

        // Log hygiene: secret oobCode, reset URL, and recipient email must never be logged
        const combinedLogs = loggedLines.join('\n');
        assert.equal(combinedLogs.includes(secretOob), false);
        assert.equal(combinedLogs.includes('ANOTHER_SECRET'), false);
        assert.equal(combinedLogs.includes('customer@example.com'), false);
        assert.equal(combinedLogs.includes('firebaseapp.com'), false);
      } finally {
        console.log = origLog;
        console.error = origErr;
      }
    });

    await test('Provider failure returns 503 instead of claiming email was sent', async () => {
      const failRes = createMockRes();
      await handlePasswordResetRequest(createMockReq({ email: 'user@example.com' }, '198.51.100.55'), failRes, {
        rateLimiter: new PasswordResetRateLimiter(),
        envOverride: {} as NodeJS.ProcessEnv,
        auth: {
          generatePasswordResetLink: async () =>
            'https://monvera-digital-banking.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=FAIL_OOB_1',
        },
        sendBrandedEmailFn: async () => ({
          success: true,
          delivered: false,
          status: 'UNCONFIGURED_PROVIDER',
          provider: 'none',
        }),
      });
      assert.equal(failRes.getStatus(), 503);
      assert.equal(failRes.getBody().success, false);
    });

    await test('emailService.sendBrandedEmail dispatches through existing SES client with sender & configuration set', async () => {
      try {
        process.env.EMAIL_PROVIDER = 'ses';
        let capturedCmd: any = null;
        const result = await emailService.sendBrandedEmail(
          {
            to: 'client@example.com',
            from: DEFAULT_PASSWORD_RESET_SENDER,
            subject: PASSWORD_RESET_EMAIL_SUBJECT,
            html: '<p>Reset</p>',
            text: 'Reset',
          },
          {
            suppressionOptions: { firestore: null },
            sesClientOverride: {
              send: async (cmd: any) => {
                capturedCmd = cmd.input;
                return { MessageId: 'ses-branded-999' };
              },
            },
          }
        );
        assert.equal(result.delivered, true);
        assert.equal(result.status, 'SENT');
        assert.equal(result.provider, 'ses');
        assert.equal(result.messageId, 'ses-branded-999');
        assert.equal(capturedCmd.FromEmailAddress, DEFAULT_PASSWORD_RESET_SENDER);
        assert.equal(capturedCmd.ConfigurationSetName, 'my-first-configuration-set');
        assert.equal(capturedCmd.Content.Simple.Subject.Data, PASSWORD_RESET_EMAIL_SUBJECT);
      } finally {
        restoreEnv();
      }
    });

    await test('Duplicate-email prevention: AuthContext no longer invokes client-side sendPasswordResetEmail', () => {
      const authCtxSrc = fs.readFileSync('src/context/AuthContext.tsx', 'utf8');
      assert.equal(authCtxSrc.includes('sendPasswordResetEmail(auth'), false);
      assert.equal(authCtxSrc.includes('api.requestPasswordReset('), true);
    });

    console.log(`\nALL ${passed} BRANDED PASSWORD RESET EMAIL TESTS PASSED.`);
  } finally {
    restoreEnv();
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILURE:', err);
  process.exit(1);
});
