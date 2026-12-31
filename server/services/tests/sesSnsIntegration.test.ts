// Monvera Digital Banking — Amazon SES & SNS Integration Test Suite
// Covers SNS signature security, SSRF/redirect/cert checks, SNS vs. SES Subscription separation,
// atomic Firestore transactions, idempotency, HMAC salt fail-closed security, all 10 SES event
// categories, Resend/SendGrid regression, opt-in SES (no fallback), and outbox/dispatcher safety.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { emailService } from '../emailService';
import {
  EMAIL_DELIVERY_EVENTS_COLLECTION,
  EMAIL_MESSAGE_INDEX_COLLECTION,
  EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION,
  EMAIL_SUPPRESSIONS_COLLECTION,
  SUPPRESSION_CHECK_UNAVAILABLE_ERROR,
  checkEmailSuppression,
  computeEmailMessageIndexId,
  computeEmailSuppressionHash,
  normalizeEmailForSuppression,
} from '../emailSuppressionService';
import {
  ServerNotificationDispatcher,
  computeDispatchLogId,
} from '../notificationDispatcher';
import {
  evaluateOutboxAttemptOutcome,
  getUnfinishedOutboxChannels,
  type NotificationOutboxRecord,
} from '../notificationOutbox';
import {
  buildSnsStringToSign,
  clearSnsCertCacheForTests,
  validateSnsUrl,
  verifySnsEnvelope,
  type SnsEnvelope,
} from '../snsSignatureVerifier';
import { processSesEventNotification } from '../sesEventService';
import { createSesWebhookRouter, sesSnsTextBodyParser } from '../../sesWebhookRoutes';
import { sendEmailViaSes } from '../sesClient';

const TEST_SALT = 'monvera-test-stable-suppression-salt-2026-x9k2';
const TEST_TOPIC_ARN = 'arn:aws:sns:eu-north-1:020031320236:monvera-email-events';
const TEST_REGION = 'eu-north-1';
const TEST_CERT_URL = 'https://sns.eu-north-1.amazonaws.com/SimpleNotificationService-test.pem';
const TEST_SUBSCRIBE_URL = 'https://sns.eu-north-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=test&Token=abc';

interface TestCertPair {
  privateKeyPem: string;
  certPem: string;
}

function generateSelfSignedCert(days: number, startOffsetSeconds?: number): TestCertPair {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monvera-sns-cert-'));
  try {
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    const csrPath = path.join(tmpDir, 'req.csr');

    execFileSync('openssl', ['genrsa', '-out', keyPath, '2048'], { stdio: 'ignore' });
    if (startOffsetSeconds !== undefined) {
      execFileSync(
        'openssl',
        ['req', '-new', '-key', keyPath, '-subj', '/CN=sns.eu-north-1.amazonaws.com', '-out', csrPath],
        { stdio: 'ignore' }
      );
      const now = new Date();
      const notBefore = new Date(now.getTime() + startOffsetSeconds * 1000);
      const notAfter = new Date(notBefore.getTime() + days * 24 * 60 * 60 * 1000);
      const fmt = (d: Date) =>
        d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      execFileSync(
        'openssl',
        [
          'x509',
          '-req',
          '-in',
          csrPath,
          '-signkey',
          keyPath,
          '-out',
          certPath,
          '-not_before',
          fmt(notBefore),
          '-not_after',
          fmt(notAfter),
        ],
        { stdio: 'ignore' }
      );
    } else {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-new',
          '-nodes',
          '-key',
          keyPath,
          '-sha256',
          '-days',
          String(days),
          '-subj',
          '/CN=sns.eu-north-1.amazonaws.com',
          '-out',
          certPath,
        ],
        { stdio: 'ignore' }
      );
    }

    return {
      privateKeyPem: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function generateExpiredCertFallback(validCert: TestCertPair): { certPem: string; fakeFutureNowMs: number } {
  // Using a timestamp well past the valid certificate's validTo verifies expiration checking reliably across OpenSSL versions.
  const x509 = new crypto.X509Certificate(validCert.certPem);
  const validToMs = Date.parse(x509.validTo);
  return { certPem: validCert.certPem, fakeFutureNowMs: validToMs + 60_000 };
}

function signSnsEnvelope(
  partial: Omit<SnsEnvelope, 'Signature'>,
  privateKeyPem: string
): SnsEnvelope {
  const alg = partial.SignatureVersion === '1' ? 'RSA-SHA1' : 'RSA-SHA256';
  const stringToSign = buildSnsStringToSign(partial as SnsEnvelope);
  const signer = crypto.createSign(alg);
  signer.update(stringToSign, 'utf8');
  signer.end();
  return {
    ...partial,
    Signature: signer.sign(privateKeyPem, 'base64'),
  };
}

/**
 * In-memory Firestore mock enforcing transaction read-before-write ordering and rollback semantics.
 */
class MockFirestore {
  public docs = new Map<string, Record<string, any>>();
  public failWriteCollections = new Set<string>();
  public failReads = false;

  public resetFailures(): void {
    this.failWriteCollections.clear();
    this.failReads = false;
  }

  public totalDocCount(): number {
    return this.docs.size;
  }

  public collection(name: string) {
    return {
      doc: (id: string) => this.makeDocRef(`${name}/${id}`, name),
      get: async () => {
        if (this.failReads) throw new Error('MOCK_FIRESTORE_READ_ERROR');
        const prefix = `${name}/`;
        const matches: any[] = [];
        for (const [k, v] of this.docs.entries()) {
          if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) {
            matches.push({ id: k.slice(prefix.length), data: () => ({ ...v }) });
          }
        }
        return { empty: matches.length === 0, docs: matches };
      },
    };
  }

  private makeDocRef(fullPath: string, collectionName: string): any {
    return {
      path: fullPath,
      collectionName,
      collection: (sub: string) => this.collection(`${fullPath}/${sub}`),
      get: async () => {
        if (this.failReads) throw new Error('MOCK_FIRESTORE_READ_ERROR');
        const data = this.docs.get(fullPath);
        return {
          exists: data !== undefined,
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
        if (this.failWriteCollections.has(collectionName)) {
          throw new Error(`MOCK_WRITE_FAILED:${collectionName}`);
        }
        const existing = this.docs.get(fullPath);
        const next = opts?.merge && existing ? { ...existing, ...structuredClone(data) } : structuredClone(data);
        this.docs.set(fullPath, next);
      },
      delete: async () => {
        this.docs.delete(fullPath);
      },
    };
  }

  public async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const stagedWrites: Array<{ path: string; collectionName: string; data: Record<string, any>; merge: boolean }> = [];
    let wrote = false;

    const tx = {
      get: async (ref: any) => {
        if (wrote) {
          throw new Error('FIRESTORE_TRANSACTION_VIOLATION: Read after write in transaction');
        }
        return ref.get();
      },
      set: (ref: any, data: Record<string, any>, opts?: { merge?: boolean }) => {
        wrote = true;
        stagedWrites.push({
          path: ref.path,
          collectionName: ref.collectionName,
          data: structuredClone(data),
          merge: Boolean(opts?.merge),
        });
      },
      delete: (ref: any) => {
        wrote = true;
        stagedWrites.push({
          path: ref.path,
          collectionName: ref.collectionName,
          data: {},
          merge: false,
        });
      },
    };

    const result = await fn(tx);

    // Commit phase (if any staged write targets a failing collection, abort ALL writes atomically)
    for (const w of stagedWrites) {
      if (this.failWriteCollections.has(w.collectionName)) {
        throw new Error(`MOCK_TX_COMMIT_FAILED:${w.collectionName}`);
      }
    }
    for (const w of stagedWrites) {
      const existing = this.docs.get(w.path);
      const next = w.merge && existing ? { ...existing, ...w.data } : w.data;
      this.docs.set(w.path, next);
    }
    return result;
  }
}

async function postRawHttp(
  port: number,
  reqPath: string,
  body: string,
  headers: Record<string, string>
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-length': Buffer.byteLength(body, 'utf8'),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, json: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode || 0, json: { raw: data } });
          }
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function runTests() {
  let passed = 0;
  async function test(name: string, fn: () => Promise<void> | void) {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  }

  const savedEnv = { ...process.env };
  const origFetch = globalThis.fetch;
  const certPair = generateSelfSignedCert(2);
  const { fakeFutureNowMs } = generateExpiredCertFallback(certPair);

  const restoreEnv = () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);
    globalThis.fetch = origFetch;
  };

  try {
    // -------------------------------------------------------------------------
    // 1. SUPPRESSION HASH SECURITY
    // -------------------------------------------------------------------------
    await test('Suppression normalization & HMAC-SHA256 are identical across write and lookup', () => {
      assert.equal(normalizeEmailForSuppression('  Alice@Monvera.COM  '), 'alice@monvera.com');
      const h1 = computeEmailSuppressionHash('  Alice@Monvera.COM  ', TEST_SALT);
      const h2 = computeEmailSuppressionHash('alice@monvera.com', TEST_SALT);
      assert.equal(h1, h2);
      assert.match(h1, /^[a-f0-9]{64}$/);
    });

    await test('Missing, blank, or short EMAIL_SUPPRESSION_HASH_SALT fails closed with SUPPRESSION_CHECK_UNAVAILABLE', async () => {
      const mockFs = new MockFirestore();
      for (const badSalt of [undefined, '', '   ', 'too-short']) {
        const res = await checkEmailSuppression('alice@example.com', {
          firestore: mockFs as any,
          saltOverride: badSalt as any,
        });
        assert.equal(res.status, 'UNAVAILABLE');
        if (res.status === 'UNAVAILABLE') {
          assert.equal(res.error, SUPPRESSION_CHECK_UNAVAILABLE_ERROR);
        }
      }
      assert.throws(() => computeEmailSuppressionHash('alice@example.com', ''), /SUPPRESSION_CHECK_UNAVAILABLE/);
    });

    // -------------------------------------------------------------------------
    // 2. SNS SIGNATURE & URL SECURITY
    // -------------------------------------------------------------------------
    await test('validateSnsUrl rejects HTTP, wrong region, attacker host, non-.pem, port override, creds, traversal', () => {
      assert.equal(validateSnsUrl(TEST_CERT_URL, TEST_REGION, { requirePem: true }).valid, true);
      const badUrls = [
        'http://sns.eu-north-1.amazonaws.com/cert.pem',
        'https://sns.us-east-1.amazonaws.com/cert.pem',
        'https://evil.example.com/cert.pem',
        'https://sns.eu-north-1.amazonaws.com.evil.com/cert.pem',
        'https://sns.eu-north-1.amazonaws.com/cert.txt',
        'https://sns.eu-north-1.amazonaws.com:8443/cert.pem',
        'https://user:pass@sns.eu-north-1.amazonaws.com/cert.pem',
        'https://sns.eu-north-1.amazonaws.com/foo/../cert.pem',
        'https://sns.eu-north-1.amazonaws.com/cert.pem?x=1',
      ];
      for (const u of badUrls) {
        assert.equal(validateSnsUrl(u, TEST_REGION, { requirePem: true }).valid, false, `Expected reject: ${u}`);
      }
    });

    await test('verifySnsEnvelope accepts valid SignatureVersion 1 (SHA1) and 2 (SHA256)', async () => {
      clearSnsCertCacheForTests();
      const certFetch: typeof fetch = async () => new Response(certPair.certPem, { status: 200 });

      for (const version of ['1', '2']) {
        const env = signSnsEnvelope(
          {
            Type: 'Notification',
            MessageId: `sns-v${version}-1`,
            TopicArn: TEST_TOPIC_ARN,
            Message: JSON.stringify({ eventType: 'Send', mail: { messageId: 'ses-1' } }),
            Timestamp: new Date().toISOString(),
            SignatureVersion: version,
            SigningCertURL: TEST_CERT_URL,
          },
          certPair.privateKeyPem
        );
        const res = await verifySnsEnvelope(env, {
          headerMessageType: 'Notification',
          allowedTopicArn: TEST_TOPIC_ARN,
          allowedRegion: TEST_REGION,
          fetchImpl: certFetch,
        });
        assert.equal(res.valid, true, `Expected valid for SignatureVersion ${version}`);
      }
    });

    await test('verifySnsEnvelope rejects invalid signature, unapproved TopicArn, header mismatch, bad version', async () => {
      clearSnsCertCacheForTests();
      const certFetch: typeof fetch = async () => new Response(certPair.certPem, { status: 200 });

      const validEnv = signSnsEnvelope(
        {
          Type: 'Notification',
          MessageId: 'sns-tamper-1',
          TopicArn: TEST_TOPIC_ARN,
          Message: JSON.stringify({ eventType: 'Send', mail: { messageId: 'ses-1' } }),
          Timestamp: new Date().toISOString(),
          SignatureVersion: '2',
          SigningCertURL: TEST_CERT_URL,
        },
        certPair.privateKeyPem
      );

      // Tampered payload
      const tampered = await verifySnsEnvelope(
        { ...validEnv, Message: JSON.stringify({ eventType: 'Send', mail: { messageId: 'evil' } }) },
        { headerMessageType: 'Notification', allowedTopicArn: TEST_TOPIC_ARN, allowedRegion: TEST_REGION, fetchImpl: certFetch }
      );
      assert.equal(tampered.valid, false);
      if (!tampered.valid) assert.equal(tampered.httpStatus, 401);

      // Valid signature from unapproved TopicArn
      const wrongTopicEnv = signSnsEnvelope(
        {
          Type: 'Notification',
          MessageId: 'sns-topic-1',
          TopicArn: 'arn:aws:sns:eu-north-1:999999999999:attacker-topic',
          Message: JSON.stringify({ eventType: 'Send', mail: { messageId: 'ses-1' } }),
          Timestamp: new Date().toISOString(),
          SignatureVersion: '2',
          SigningCertURL: TEST_CERT_URL,
        },
        certPair.privateKeyPem
      );
      const wrongTopicRes = await verifySnsEnvelope(wrongTopicEnv, {
        headerMessageType: 'Notification',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: certFetch,
      });
      assert.equal(wrongTopicRes.valid, false);
      if (!wrongTopicRes.valid) assert.equal(wrongTopicRes.httpStatus, 403);

      // Header mismatch
      const mismatchRes = await verifySnsEnvelope(validEnv, {
        headerMessageType: 'SubscriptionConfirmation',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: certFetch,
      });
      assert.equal(mismatchRes.valid, false);

      // Unknown SignatureVersion
      const badVer = await verifySnsEnvelope(
        { ...validEnv, SignatureVersion: '3' },
        { headerMessageType: 'Notification', allowedTopicArn: TEST_TOPIC_ARN, allowedRegion: TEST_REGION, fetchImpl: certFetch }
      );
      assert.equal(badVer.valid, false);
    });

    await test('verifySnsEnvelope rejects expired certs, invalid PEM certs, and cert redirects', async () => {
      clearSnsCertCacheForTests();
      const env = signSnsEnvelope(
        {
          Type: 'Notification',
          MessageId: 'sns-cert-check',
          TopicArn: TEST_TOPIC_ARN,
          Message: JSON.stringify({ eventType: 'Send', mail: { messageId: 'ses-1' } }),
          Timestamp: new Date().toISOString(),
          SignatureVersion: '2',
          SigningCertURL: TEST_CERT_URL,
        },
        certPair.privateKeyPem
      );

      // Expired certificate check
      const expiredRes = await verifySnsEnvelope(env, {
        headerMessageType: 'Notification',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: async () => new Response(certPair.certPem, { status: 200 }),
        nowMs: fakeFutureNowMs,
        bypassCertCache: true,
      });
      assert.equal(expiredRes.valid, false);
      if (!expiredRes.valid) assert.equal(expiredRes.errorCode, 'SNS_CERT_EXPIRED');

      // Invalid PEM
      const invalidPemRes = await verifySnsEnvelope(env, {
        headerMessageType: 'Notification',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: async () => new Response('NOT A CERT', { status: 200 }),
        bypassCertCache: true,
      });
      assert.equal(invalidPemRes.valid, false);
      if (!invalidPemRes.valid) assert.equal(invalidPemRes.errorCode, 'SNS_CERT_INVALID');

      // Redirect response rejected
      const redirectRes = await verifySnsEnvelope(env, {
        headerMessageType: 'Notification',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: async () => new Response('', { status: 302, headers: { location: 'https://evil.example.com/cert.pem' } }),
        bypassCertCache: true,
      });
      assert.equal(redirectRes.valid, false);
      if (!redirectRes.valid) assert.equal(redirectRes.errorCode, 'SNS_CERT_REDIRECT_REJECTED');

      // Thrown redirect error rejected
      const redirectThrowRes = await verifySnsEnvelope(env, {
        headerMessageType: 'Notification',
        allowedTopicArn: TEST_TOPIC_ARN,
        allowedRegion: TEST_REGION,
        fetchImpl: async () => {
          throw new TypeError('uri requested responds with a redirect, redirect mode is set to error');
        },
        bypassCertCache: true,
      });
      assert.equal(redirectThrowRes.valid, false);
      if (!redirectThrowRes.valid) assert.equal(redirectThrowRes.errorCode, 'SNS_CERT_REDIRECT_REJECTED');
    });

    // -------------------------------------------------------------------------
    // 3. EXPRESS ROUTE, text/plain PARSING & SNS CONTROL VS SES SUBSCRIPTION
    // -------------------------------------------------------------------------
    await test('Express route parses text/plain, separates SNS control messages, and rejects malformed payloads without Firestore writes', async () => {
      clearSnsCertCacheForTests();
      const mockFs = new MockFirestore();
      const fetchedUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url === TEST_CERT_URL) {
          return new Response(certPair.certPem, { status: 200 });
        }
        if (url === TEST_SUBSCRIBE_URL) {
          return new Response('<ConfirmSubscriptionResponse/>', { status: 200 });
        }
        return new Response('unexpected', { status: 404 });
      };

      const app = express();
      app.use('/api/webhooks/ses-sns', sesSnsTextBodyParser);
      app.use(
        '/api/webhooks',
        createSesWebhookRouter({
          allowedTopicArn: TEST_TOPIC_ARN,
          allowedRegion: TEST_REGION,
          autoConfirmSubscription: false,
          fetchImpl: mockFetch,
          firestore: mockFs as any,
          saltOverride: TEST_SALT,
        })
      );
      app.use(express.json());

      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as any).port;

      try {
        // Malformed JSON body -> 400, zero Firestore writes
        const badBody = await postRawHttp(port, '/api/webhooks/ses-sns', '{not-json', {
          'content-type': 'text/plain; charset=UTF-8',
          'x-amz-sns-message-type': 'Notification',
        });
        assert.equal(badBody.status, 400);
        assert.equal(mockFs.totalDocCount(), 0);

        // Signed Notification with malformed inner Message -> 400, zero Firestore writes
        const badInnerEnv = signSnsEnvelope(
          {
            Type: 'Notification',
            MessageId: 'sns-bad-inner-1',
            TopicArn: TEST_TOPIC_ARN,
            Message: 'not-valid-inner-json',
            Timestamp: new Date().toISOString(),
            SignatureVersion: '2',
            SigningCertURL: TEST_CERT_URL,
          },
          certPair.privateKeyPem
        );
        const badInnerRes = await postRawHttp(
          port,
          '/api/webhooks/ses-sns',
          JSON.stringify(badInnerEnv),
          {
            'content-type': 'text/plain; charset=UTF-8',
            'x-amz-sns-message-type': 'Notification',
          }
        );
        assert.equal(badInnerRes.status, 400);
        assert.equal(mockFs.totalDocCount(), 0);

        // SNS SubscriptionConfirmation (auto-confirm false) -> 200, NOT confirmed, ZERO Firestore writes
        const subConfirmEnv = signSnsEnvelope(
          {
            Type: 'SubscriptionConfirmation',
            MessageId: 'sns-sub-confirm-1',
            TopicArn: TEST_TOPIC_ARN,
            Message: 'You have chosen to subscribe...',
            SubscribeURL: TEST_SUBSCRIBE_URL,
            Token: 'tok-123',
            Timestamp: new Date().toISOString(),
            SignatureVersion: '2',
            SigningCertURL: TEST_CERT_URL,
          },
          certPair.privateKeyPem
        );
        const subRes = await postRawHttp(
          port,
          '/api/webhooks/ses-sns',
          JSON.stringify(subConfirmEnv),
          {
            'content-type': 'text/plain; charset=UTF-8',
            'x-amz-sns-message-type': 'SubscriptionConfirmation',
          }
        );
        assert.equal(subRes.status, 200);
        assert.equal(subRes.json.confirmed, false);
        assert.equal(mockFs.totalDocCount(), 0);
        assert.equal(fetchedUrls.includes(TEST_SUBSCRIBE_URL), false);

        // SNS UnsubscribeConfirmation -> 200, NOT resubscribed, ZERO Firestore writes
        const unsubEnv = signSnsEnvelope(
          {
            Type: 'UnsubscribeConfirmation',
            MessageId: 'sns-unsub-confirm-1',
            TopicArn: TEST_TOPIC_ARN,
            Message: 'You have chosen to deactivate...',
            SubscribeURL: TEST_SUBSCRIBE_URL,
            Token: 'tok-456',
            Timestamp: new Date().toISOString(),
            SignatureVersion: '2',
            SigningCertURL: TEST_CERT_URL,
          },
          certPair.privateKeyPem
        );
        const unsubRes = await postRawHttp(
          port,
          '/api/webhooks/ses-sns',
          JSON.stringify(unsubEnv),
          {
            'content-type': 'text/plain; charset=UTF-8',
            'x-amz-sns-message-type': 'UnsubscribeConfirmation',
          }
        );
        assert.equal(unsubRes.status, 200);
        assert.equal(unsubRes.json.resubscribed, false);
        assert.equal(mockFs.totalDocCount(), 0);
      } finally {
        server.close();
      }
    });

    await test('SNS SubscriptionConfirmation with autoConfirmSubscription=true confirms pinned SubscribeURL without writing Firestore', async () => {
      clearSnsCertCacheForTests();
      const mockFs = new MockFirestore();
      let confirmedCalled = false;
      const app = express();
      app.use('/api/webhooks/ses-sns', sesSnsTextBodyParser);
      app.use(
        '/api/webhooks',
        createSesWebhookRouter({
          allowedTopicArn: TEST_TOPIC_ARN,
          allowedRegion: TEST_REGION,
          autoConfirmSubscription: true,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url === TEST_CERT_URL) return new Response(certPair.certPem, { status: 200 });
            if (url === TEST_SUBSCRIBE_URL) {
              confirmedCalled = true;
              return new Response('ok', { status: 200 });
            }
            return new Response('nope', { status: 404 });
          },
          firestore: mockFs as any,
          saltOverride: TEST_SALT,
        })
      );
      const server = await new Promise<http.Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
      });
      const port = (server.address() as any).port;
      try {
        const subEnv = signSnsEnvelope(
          {
            Type: 'SubscriptionConfirmation',
            MessageId: 'sns-sub-auto-1',
            TopicArn: TEST_TOPIC_ARN,
            Message: 'Confirm sub',
            SubscribeURL: TEST_SUBSCRIBE_URL,
            Token: 'tok-auto',
            Timestamp: new Date().toISOString(),
            SignatureVersion: '2',
            SigningCertURL: TEST_CERT_URL,
          },
          certPair.privateKeyPem
        );
        const res = await postRawHttp(port, '/api/webhooks/ses-sns', JSON.stringify(subEnv), {
          'content-type': 'text/plain; charset=UTF-8',
          'x-amz-sns-message-type': 'SubscriptionConfirmation',
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.confirmed, true);
        assert.equal(confirmedCalled, true);
        assert.equal(mockFs.totalDocCount(), 0);
      } finally {
        server.close();
      }
    });

    // -------------------------------------------------------------------------
    // 4. ALL 10 SES EVENT CATEGORIES, ATOMICITY & IDEMPOTENCY
    // -------------------------------------------------------------------------
    await test('All 10 SES event categories process accurately, minimize PII, enforce suppression rules, and correlate dispatch logs', async () => {
      const mockFs = new MockFirestore();
      const sesMsgId = 'ses-msg-all-10';
      const dispatchLogId = 'disp_log_1';
      mockFs.docs.set(`notification_dispatch_logs/${dispatchLogId}`, {
        emailStatus: 'SENT',
        emailMessageId: sesMsgId,
        emailProvider: 'ses',
      });
      const idxId = computeEmailMessageIndexId('ses', sesMsgId);
      mockFs.docs.set(`${EMAIL_MESSAGE_INDEX_COLLECTION}/${idxId}`, {
        provider: 'ses',
        messageId: sesMsgId,
        dispatchLogId,
        userId: 'u_1',
      });

      const opts = { firestore: mockFs as any, saltOverride: TEST_SALT };

      // 1. Send
      const r1 = await processSesEventNotification('sns-1', { eventType: 'Send', mail: { messageId: sesMsgId } }, opts);
      assert.equal(r1.ok && r1.createdCount === 1, true);

      // 2. Delivery
      const r2 = await processSesEventNotification(
        'sns-2',
        { eventType: 'Delivery', mail: { messageId: sesMsgId }, delivery: { timestamp: '2026-12-29T00:00:00Z', processingTimeMillis: 45, smtpResponse: '250 OK for user@example.com' } },
        opts
      );
      assert.equal(r2.ok && r2.createdCount === 1, true);
      assert.equal(mockFs.docs.get(`notification_dispatch_logs/${dispatchLogId}`)?.emailDeliveryStatus, 'DELIVERED');

      // 3a. Transient Bounce -> NOT suppressed
      const r3a = await processSesEventNotification(
        'sns-3a',
        {
          eventType: 'Bounce',
          mail: { messageId: sesMsgId },
          bounce: { bounceType: 'Transient', bounceSubType: 'MailboxFull', bouncedRecipients: [{ emailAddress: 'soft@example.com' }] },
        },
        opts
      );
      assert.equal(r3a.ok && r3a.suppressedCount === 0, true);
      assert.equal(
        mockFs.docs.has(`${EMAIL_SUPPRESSIONS_COLLECTION}/${computeEmailSuppressionHash('soft@example.com', TEST_SALT)}`),
        false
      );

      // 3b. Permanent Bounce -> SUPPRESSED atomically
      const hardHash = computeEmailSuppressionHash('hard@example.com', TEST_SALT);
      const r3b = await processSesEventNotification(
        'sns-3b',
        {
          eventType: 'Bounce',
          mail: { messageId: sesMsgId },
          bounce: {
            bounceType: 'Permanent',
            bounceSubType: 'General',
            bouncedRecipients: [{ emailAddress: 'HARD@Example.com', diagnosticCode: '550 user hard@example.com unknown' }],
          },
        },
        opts
      );
      assert.equal(r3b.ok && r3b.suppressedCount === 1, true);
      assert.equal(mockFs.docs.get(`${EMAIL_SUPPRESSIONS_COLLECTION}/${hardHash}`)?.reason, 'HARD_BOUNCE');
      assert.equal(
        String(mockFs.docs.get(`${EMAIL_SUPPRESSIONS_COLLECTION}/${hardHash}`)?.diagnosticCodeSanitized).includes('hard@example.com'),
        false
      );

      // Duplicate replay of permanent bounce -> 0 created, 1 duplicate, 0 suppressed
      const r3bDup = await processSesEventNotification(
        'sns-3b',
        {
          eventType: 'Bounce',
          mail: { messageId: sesMsgId },
          bounce: {
            bounceType: 'Permanent',
            bounceSubType: 'General',
            bouncedRecipients: [{ emailAddress: 'HARD@Example.com' }],
          },
        },
        opts
      );
      assert.equal(r3bDup.ok && r3bDup.createdCount === 0 && r3bDup.duplicateCount === 1 && r3bDup.suppressedCount === 0, true);

      // 4. Complaint -> SUPPRESSED, never downgraded by subsequent hard bounce
      const compHash = computeEmailSuppressionHash('comp@example.com', TEST_SALT);
      const r4 = await processSesEventNotification(
        'sns-4',
        {
          eventType: 'Complaint',
          mail: { messageId: sesMsgId },
          complaint: { complaintFeedbackType: 'abuse', complainedRecipients: [{ emailAddress: 'comp@example.com' }] },
        },
        opts
      );
      assert.equal(r4.ok && r4.suppressedCount === 1, true);
      assert.equal(mockFs.docs.get(`${EMAIL_SUPPRESSIONS_COLLECTION}/${compHash}`)?.reason, 'COMPLAINT');

      await processSesEventNotification(
        'sns-4-bounce',
        {
          eventType: 'Bounce',
          mail: { messageId: sesMsgId },
          bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'comp@example.com' }] },
        },
        opts
      );
      assert.equal(mockFs.docs.get(`${EMAIL_SUPPRESSIONS_COLLECTION}/${compHash}`)?.reason, 'COMPLAINT');

      // 5. Reject -> NOT suppressed
      const r5 = await processSesEventNotification(
        'sns-5',
        { eventType: 'Reject', mail: { messageId: sesMsgId }, reject: { reason: 'Bad content' } },
        opts
      );
      assert.equal(r5.ok && r5.suppressedCount === 0, true);

      // 6. DeliveryDelay -> DELAYED, NOT suppressed
      const r6 = await processSesEventNotification(
        'sns-6',
        {
          eventType: 'DeliveryDelay',
          mail: { messageId: sesMsgId },
          deliveryDelay: { delayType: 'MailboxFull', expirationTime: '2026-12-30T00:00:00Z' },
        },
        opts
      );
      assert.equal(r6.ok && r6.suppressedCount === 0, true);
      assert.equal(mockFs.docs.get(`notification_dispatch_logs/${dispatchLogId}`)?.emailDeliveryStatus, 'DELAYED');

      // 7. Open -> timestamp/count only, NO raw IP / userAgent
      const r7 = await processSesEventNotification(
        'sns-7',
        {
          eventType: 'Open',
          mail: { messageId: sesMsgId },
          open: { timestamp: '2026-12-29T01:00:00Z', ipAddress: '203.0.113.10', userAgent: 'SecretUA/1.0' },
        },
        opts
      );
      assert.equal(r7.ok && r7.createdCount === 1, true);
      assert.equal(mockFs.docs.get(`notification_dispatch_logs/${dispatchLogId}`)?.emailOpenCount, 1);

      // 8. Click -> query params stripped, NO raw IP / userAgent
      const r8 = await processSesEventNotification(
        'sns-8',
        {
          eventType: 'Click',
          mail: { messageId: sesMsgId },
          click: {
            timestamp: '2026-12-29T01:05:00Z',
            link: 'https://monvera.com/dashboard?token=super-secret-pii&uid=123',
            ipAddress: '203.0.113.10',
            userAgent: 'SecretUA/1.0',
          },
        },
        opts
      );
      assert.equal(r8.ok && r8.createdCount === 1, true);
      const clickDoc = Array.from(mockFs.docs.entries()).find(
        ([k, v]) => k.startsWith(`${EMAIL_DELIVERY_EVENTS_COLLECTION}/`) && v.category === 'CLICK'
      )?.[1];
      assert.equal(clickDoc?.sanitizedLink, 'https://monvera.com/dashboard');
      assert.equal(JSON.stringify(clickDoc).includes('super-secret-pii'), false);
      assert.equal(JSON.stringify(clickDoc).includes('203.0.113.10'), false);

      // 9. Rendering Failure -> RENDERING_FAILED, sanitized, NOT suppressed
      const r9 = await processSesEventNotification(
        'sns-9',
        {
          eventType: 'Rendering Failure',
          mail: { messageId: sesMsgId },
          failure: { templateName: 'MonveraNotice', errorMessage: 'Missing var for user@example.com' },
        },
        opts
      );
      assert.equal(r9.ok && r9.suppressedCount === 0, true);
      assert.equal(mockFs.docs.get(`notification_dispatch_logs/${dispatchLogId}`)?.emailDeliveryStatus, 'RENDERING_FAILED');

      // 10. SES Subscription event -> isolated in email_subscription_preferences, NOT in email_suppressions
      const subHash = computeEmailSuppressionHash('prefs@example.com', TEST_SALT);
      const r10 = await processSesEventNotification(
        'sns-10',
        {
          eventType: 'Subscription',
          mail: { messageId: sesMsgId, destination: ['prefs@example.com'] },
          subscription: {
            contactListName: 'MonveraUpdates',
            source: 'UnsubscribeHeader',
            timestamp: '2026-12-29T02:00:00Z',
            newTopicPreferences: {
              unsubscribeAll: true,
              topicSubscriptionStatus: [{ topicName: 'News', subscriptionStatus: 'OptOut' }],
            },
            oldTopicPreferences: {
              unsubscribeAll: false,
              topicSubscriptionStatus: [{ topicName: 'News', subscriptionStatus: 'OptIn' }],
            },
          },
        },
        opts
      );
      assert.equal(r10.ok && r10.preferenceUpdatesCount === 1 && r10.suppressedCount === 0, true);
      assert.equal(mockFs.docs.has(`${EMAIL_SUPPRESSIONS_COLLECTION}/${subHash}`), false);
      assert.equal(mockFs.docs.get(`${EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION}/${subHash}`)?.newTopicPreferences?.unsubscribeAll, true);

      // Legacy notificationType fallback
      const rLegacy = await processSesEventNotification(
        'sns-legacy',
        { notificationType: 'Delivery', mail: { messageId: sesMsgId }, delivery: { timestamp: '2026-12-29T03:00:00Z' } },
        opts
      );
      assert.equal(rLegacy.ok && rLegacy.eventType === 'Delivery' && rLegacy.createdCount === 1, true);
    });

    await test('Atomic rollback: failed suppression/preference write leaves ZERO event records and returns 503 for SNS retry', async () => {
      const mockFs = new MockFirestore();
      const opts = { firestore: mockFs as any, saltOverride: TEST_SALT };

      // Permanent bounce rollback
      mockFs.failWriteCollections.add(EMAIL_SUPPRESSIONS_COLLECTION);
      const failBounce = await processSesEventNotification(
        'sns-atomic-bounce',
        {
          eventType: 'Bounce',
          mail: { messageId: 'ses-atomic-1' },
          bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'atomic@example.com' }] },
        },
        opts
      );
      assert.equal(failBounce.ok, false);
      if (!failBounce.ok) assert.equal(failBounce.httpStatus, 503);
      assert.equal(mockFs.totalDocCount(), 0);

      // Retry succeeds cleanly after transient failure clears
      mockFs.resetFailures();
      const retryBounce = await processSesEventNotification(
        'sns-atomic-bounce',
        {
          eventType: 'Bounce',
          mail: { messageId: 'ses-atomic-1' },
          bounce: { bounceType: 'Permanent', bouncedRecipients: [{ emailAddress: 'atomic@example.com' }] },
        },
        opts
      );
      assert.equal(retryBounce.ok && retryBounce.createdCount === 1 && retryBounce.suppressedCount === 1, true);

      // SES Subscription rollback
      const beforeCount = mockFs.totalDocCount();
      mockFs.failWriteCollections.add(EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION);
      const failSub = await processSesEventNotification(
        'sns-atomic-sub',
        {
          eventType: 'Subscription',
          mail: { messageId: 'ses-atomic-2', destination: ['atomic-sub@example.com'] },
          subscription: { contactListName: 'List1', newTopicPreferences: { unsubscribeAll: true, topicSubscriptionStatus: [] } },
        },
        opts
      );
      assert.equal(failSub.ok, false);
      if (!failSub.ok) assert.equal(failSub.httpStatus, 503);
      assert.equal(mockFs.totalDocCount(), beforeCount);

      // Missing salt returns 503 and writes ZERO docs for Bounce/Complaint/Subscription
      const missingSaltRes = await processSesEventNotification(
        'sns-no-salt',
        {
          eventType: 'Complaint',
          mail: { messageId: 'ses-atomic-3' },
          complaint: { complainedRecipients: [{ emailAddress: 'nosalt@example.com' }] },
        },
        { firestore: mockFs as any, saltOverride: '' }
      );
      assert.equal(missingSaltRes.ok, false);
      if (!missingSaltRes.ok) {
        assert.equal(missingSaltRes.httpStatus, 503);
        assert.equal(missingSaltRes.errorCode, SUPPRESSION_CHECK_UNAVAILABLE_ERROR);
      }
      assert.equal(mockFs.totalDocCount(), beforeCount);
    });

    // -------------------------------------------------------------------------
    // 5. EXISTING PROVIDER REGRESSION & STRICT OPT-IN SES (NO FALLBACK)
    // -------------------------------------------------------------------------
    await test('Resend & SendGrid exact baseline behavior preserved; SES strictly opt-in with no fallback', async () => {
      try {
        delete process.env.EMAIL_PROVIDER;
        delete process.env.RESEND_API_KEY;
        delete process.env.SENDGRID_API_KEY;
        delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;
        const noFs = { firestore: null };

        // Exact unconfigured baseline
        const rUnconf = await emailService.sendTransactionalEmail(
          { to: 'a@example.com', type: 'SYSTEM', referenceNumber: 'POST-1', title: 'T', body: 'B' },
          { suppressionOptions: noFs }
        );
        assert.deepEqual(rUnconf, { success: true, delivered: false, status: 'UNCONFIGURED_PROVIDER', provider: 'none' });

        // Exact kill-switch baseline
        process.env.DISABLE_OUTBOUND_NOTIFICATIONS = 'true';
        const rKill = await emailService.sendTransactionalEmail(
          { to: 'a@example.com', type: 'SYSTEM', referenceNumber: 'POST-2', title: 'T', body: 'B' },
          { suppressionOptions: noFs }
        );
        assert.deepEqual(rKill, { success: true, delivered: false, status: 'SKIPPED', provider: 'disabled' });
        delete process.env.DISABLE_OUTBOUND_NOTIFICATIONS;

        // Exact Resend baseline (even with AWS vars set, unset EMAIL_PROVIDER never calls SES)
        process.env.AWS_REGION = 'eu-north-1';
        process.env.AWS_ACCESS_KEY_ID = 'fake';
        process.env.RESEND_API_KEY = 're_test';
        let sesCalls = 0;
        const mockSes = {
          send: async () => {
            sesCalls++;
            return { MessageId: 'ses-should-not-run' };
          },
        };
        globalThis.fetch = async () => new Response(JSON.stringify({ id: 're_msg_1' }), { status: 200 });
        const rResendOk = await emailService.sendTransactionalEmail(
          { to: 'b@example.com', type: 'SYSTEM', referenceNumber: 'POST-3', title: 'T', body: 'B' },
          { suppressionOptions: noFs, sesClientOverride: mockSes }
        );
        assert.deepEqual(rResendOk, { success: true, delivered: true, status: 'SENT', messageId: 're_msg_1', provider: 'resend' });
        assert.equal(sesCalls, 0);

        // Explicit EMAIL_PROVIDER=resend never falls back to SendGrid or SES
        process.env.EMAIL_PROVIDER = 'resend';
        process.env.SENDGRID_API_KEY = 'sg_test';
        globalThis.fetch = async () => new Response('bad key', { status: 401 });
        const rResendErr = await emailService.sendTransactionalEmail(
          { to: 'c@example.com', type: 'SYSTEM', referenceNumber: 'POST-4', title: 'T', body: 'B' },
          { suppressionOptions: noFs, sesClientOverride: mockSes }
        );
        assert.deepEqual(rResendErr, { success: true, delivered: false, status: 'FAILED', error: 'bad key', provider: 'resend' });
        assert.equal(sesCalls, 0);

        // Explicit EMAIL_PROVIDER=sendgrid never calls SES
        process.env.EMAIL_PROVIDER = 'sendgrid';
        globalThis.fetch = async () => new Response('', { status: 202 });
        const rSgOk = await emailService.sendTransactionalEmail(
          { to: 'd@example.com', type: 'SYSTEM', referenceNumber: 'POST-5', title: 'T', body: 'B' },
          { suppressionOptions: noFs, sesClientOverride: mockSes }
        );
        assert.deepEqual(rSgOk, { success: true, delivered: true, status: 'SENT', provider: 'sendgrid' });
        assert.equal(sesCalls, 0);

        globalThis.fetch = async () => new Response('sg err', { status: 500 });
        const rSgErr = await emailService.sendTransactionalEmail(
          { to: 'e@example.com', type: 'SYSTEM', referenceNumber: 'POST-6', title: 'T', body: 'B' },
          { suppressionOptions: noFs, sesClientOverride: mockSes }
        );
        assert.deepEqual(rSgErr, { success: true, delivered: false, status: 'FAILED', error: 'sg err', provider: 'sendgrid' });
        assert.equal(sesCalls, 0);

        // Explicit EMAIL_PROVIDER=ses uses configuration set my-first-configuration-set
        process.env.EMAIL_PROVIDER = 'ses';
        let capturedConfigSet: string | undefined;
        let fetchCalledOnSes = false;
        globalThis.fetch = async () => {
          fetchCalledOnSes = true;
          throw new Error('Fallback fetch must never run for SES');
        };
        const rSesOk = await emailService.sendTransactionalEmail(
          { to: 'f@example.com', type: 'SYSTEM', referenceNumber: 'POST-7', title: 'T', body: 'B' },
          {
            suppressionOptions: noFs,
            sesClientOverride: {
              send: async (cmd: any) => {
                capturedConfigSet = cmd.input.ConfigurationSetName;
                return { MessageId: 'ses-ok-123' };
              },
            },
          }
        );
        assert.equal(capturedConfigSet, 'my-first-configuration-set');
        assert.deepEqual(rSesOk, { success: true, delivered: true, status: 'SENT', messageId: 'ses-ok-123', provider: 'ses' });
        assert.equal(fetchCalledOnSes, false);

        // SES failure does NOT fall back to Resend or SendGrid
        const rSesFail = await sendEmailViaSes({
          from: 'notifications@monvera.com',
          to: 'g@example.com',
          subject: 'S',
          html: '<p>H</p>',
          text: 'T',
          clientOverride: {
            send: async () => {
              throw new Error('SES throttled for g@example.com');
            },
          },
        });
        assert.equal(rSesFail.delivered, false);
        assert.equal(rSesFail.status, 'FAILED');
        assert.equal(rSesFail.provider, 'ses');
        assert.equal(rSesFail.error?.includes('g@example.com'), false);
        assert.equal(fetchCalledOnSes, false);
      } finally {
        restoreEnv();
      }
    });

    await test('Universal pre-send suppression blocks SES, Resend, and SendGrid alike; missing salt fails closed', async () => {
      try {
        const mockFs = new MockFirestore();
        const blockedHash = computeEmailSuppressionHash('blocked@example.com', TEST_SALT);
        mockFs.docs.set(`${EMAIL_SUPPRESSIONS_COLLECTION}/${blockedHash}`, {
          emailHash: blockedHash,
          active: true,
          reason: 'HARD_BOUNCE',
        });

        let providerInvoked = false;
        globalThis.fetch = async () => {
          providerInvoked = true;
          return new Response('{}', { status: 200 });
        };
        const sesMock = {
          send: async () => {
            providerInvoked = true;
            return { MessageId: 'should-not-send' };
          },
        };

        process.env.RESEND_API_KEY = 're_test';
        process.env.SENDGRID_API_KEY = 'sg_test';
        for (const prov of ['ses', 'resend', 'sendgrid']) {
          process.env.EMAIL_PROVIDER = prov;
          const res = await emailService.sendTransactionalEmail(
            { to: 'BLOCKED@Example.com', type: 'SYSTEM', referenceNumber: `SUP-${prov}`, title: 'T', body: 'B' },
            { suppressionOptions: { firestore: mockFs as any, saltOverride: TEST_SALT }, sesClientOverride: sesMock }
          );
          assert.equal(res.status, 'SUPPRESSED', `Expected SUPPRESSED for provider ${prov}`);
          assert.equal(res.delivered, false);
          assert.equal(providerInvoked, false);
        }

        // Missing salt fails closed before provider invocation
        process.env.EMAIL_PROVIDER = 'resend';
        const failClosed = await emailService.sendTransactionalEmail(
          { to: 'clean@example.com', type: 'SYSTEM', referenceNumber: 'SUP-NOSALT', title: 'T', body: 'B' },
          { suppressionOptions: { firestore: mockFs as any, saltOverride: '' } }
        );
        assert.equal(failClosed.status, 'FAILED');
        assert.equal(failClosed.error, SUPPRESSION_CHECK_UNAVAILABLE_ERROR);
        assert.equal(providerInvoked, false);
      } finally {
        restoreEnv();
      }
    });

    // -------------------------------------------------------------------------
    // 6. OUTBOX & DISPATCHER REGRESSION
    // -------------------------------------------------------------------------
    await test('Notification outbox maps SUPPRESSED strictly to terminal FAILED_PERMANENT and settles cleanly to DISPATCHED', () => {
      const baseRecord: NotificationOutboxRecord = {
        id: 'ob-1',
        eventKey: 'tx-1:COMPLETED',
        transactionId: 'tx-1',
        referenceNumber: 'REF-1',
        userId: 'u_1',
        dispatchType: 'MONEY_RECEIVED',
        category: 'TRANSACTION',
        status: 'PROCESSING',
        pushStatus: 'SENT',
        smsStatus: 'DISABLED_BY_USER',
        emailStatus: 'PENDING',
        attemptCount: 1,
        maxAttempts: 8,
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
        nextAttemptAt: '2026-12-29T00:00:00Z',
        payload: {
          transactionId: 'tx-1',
          referenceNumber: 'REF-1',
          type: 'MONEY_RECEIVED',
          userId: 'u_1',
        },
      } as unknown as NotificationOutboxRecord;

      const evaluated = evaluateOutboxAttemptOutcome({
        outboxRecord: baseRecord,
        dispatchResult: {
          transactionId: 'tx-1',
          referenceNumber: 'REF-1',
          push: { attempted: false, delivered: false, status: 'DUPLICATE_IGNORED' },
          sms: { success: true, delivered: false, status: 'DISABLED_BY_USER' },
          email: { success: true, delivered: false, status: 'SUPPRESSED', provider: 'suppression' },
        },
        persistentLog: { pushStatus: 'SENT', smsStatus: 'DISABLED_BY_USER' },
      });

      assert.equal(evaluated.action, 'TRANSITION');
      assert.equal(evaluated.nextStatus, 'DISPATCHED');
      assert.equal(evaluated.emailStatus, 'FAILED_PERMANENT');

      const unfinished = getUnfinishedOutboxChannels({
        pushStatus: evaluated.pushStatus!,
        smsStatus: evaluated.smsStatus!,
        emailStatus: evaluated.emailStatus!,
        dispatchType: 'MONEY_RECEIVED',
      });
      assert.equal(unfinished.email, false);
    });

    await test('Dispatcher persists emailMessageId/emailProvider correlation, records message index, and preserves mandatory security mail despite Subscription unsubscribeAll', async () => {
      try {
        const mockFs = new MockFirestore();
        // Set unsubscribeAll in email_subscription_preferences for this user
        process.env.EMAIL_SUPPRESSION_HASH_SALT = TEST_SALT;
        const userEmail = 'member@example.com';
        const subHash = computeEmailSuppressionHash(userEmail, TEST_SALT);
        mockFs.docs.set(`${EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION}/${subHash}`, {
          emailHash: subHash,
          newTopicPreferences: { unsubscribeAll: true, topicSubscriptionStatus: [] },
        });

        process.env.EMAIL_PROVIDER = 'resend';
        process.env.RESEND_API_KEY = 're_test';
        globalThis.fetch = async () => new Response(JSON.stringify({ id: 're_corr_1' }), { status: 200 });

        const dispatcher = new ServerNotificationDispatcher({
          firestore: mockFs as any,
          isAdminConfigured: () => true,
          isMessagingConfigured: () => false,
        });

        const summary = await dispatcher.dispatch(
          {
            transactionId: 'sec-1',
            referenceNumber: 'SEC-REF-1',
            type: 'SECURITY',
            category: 'SECURITY',
            userId: 'u_sec_1',
            recipientEmail: userEmail,
            title: 'Security Alert',
            body: 'Password changed',
          },
          { allowlistUids: null, channels: { push: false, sms: false, email: true } }
        );

        assert.equal(summary.email.status, 'SENT');
        assert.equal(summary.email.messageId, 're_corr_1');

        const logId = computeDispatchLogId('u_sec_1', 'sec-1_SECURITY');
        const logDoc = mockFs.docs.get(`notification_dispatch_logs/${logId}`);
        assert.equal(logDoc?.emailMessageId, 're_corr_1');
        assert.equal(logDoc?.emailProvider, 'resend');

        const idxId = computeEmailMessageIndexId('resend', 're_corr_1');
        const idxDoc = mockFs.docs.get(`${EMAIL_MESSAGE_INDEX_COLLECTION}/${idxId}`);
        assert.equal(idxDoc?.dispatchLogId, logId);
        assert.equal(JSON.stringify(idxDoc).includes(userEmail), false);
      } finally {
        restoreEnv();
      }
    });

    console.log(`\nALL ${passed} SES/SNS INTEGRATION & REGRESSION TESTS PASSED.`);
  } finally {
    restoreEnv();
  }
}

runTests().catch((err) => {
  console.error('TEST_FAILURE:', err);
  process.exit(1);
});
