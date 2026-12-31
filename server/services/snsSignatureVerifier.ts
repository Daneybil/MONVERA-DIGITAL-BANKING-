// Monvera Digital Banking — Fail-Closed Amazon SNS Cryptographic Signature Verifier
// Uses Node.js built-in crypto (X509Certificate + createVerify) and fetch with strict
// regional HTTPS pinning, redirect rejection, X.509 validity checks, and bounded TTL caching.

import crypto from 'crypto';

export const DEFAULT_SNS_ALLOWED_REGION = 'eu-north-1';
export const DEFAULT_SNS_ALLOWED_TOPIC_ARN = 'arn:aws:sns:eu-north-1:020031320236:monvera-email-events';

const MAX_CERT_BYTES = 64 * 1024;
const CERT_FETCH_TIMEOUT_MS = 5_000;
const CERT_CACHE_TTL_MS = 60 * 60 * 1000;
const CERT_CACHE_MAX_ENTRIES = 16;

export type SnsMessageType =
  | 'SubscriptionConfirmation'
  | 'Notification'
  | 'UnsubscribeConfirmation';

const ALLOWED_SNS_MESSAGE_TYPES = new Set<string>([
  'SubscriptionConfirmation',
  'Notification',
  'UnsubscribeConfirmation',
]);

const REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d$/i;

export interface SnsEnvelope {
  Type: SnsMessageType;
  MessageId: string;
  TopicArn: string;
  Message: string;
  Timestamp: string;
  SignatureVersion: string;
  Signature: string;
  SigningCertURL: string;
  Subject?: string;
  Token?: string;
  SubscribeURL?: string;
  UnsubscribeURL?: string;
}

export interface VerifySnsEnvelopeOptions {
  headerMessageType?: string;
  allowedTopicArn?: string;
  allowedRegion?: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
  bypassCertCache?: boolean;
}

export type VerifySnsEnvelopeResult =
  | { valid: true; envelope: SnsEnvelope }
  | { valid: false; httpStatus: 400 | 401 | 403; errorCode: string; error: string };

interface CachedCertificateEntry {
  pem: string;
  fetchedAtMs: number;
  validFromMs: number;
  validToMs: number;
}

const certCache = new Map<string, CachedCertificateEntry>();

export function clearSnsCertCacheForTests(): void {
  certCache.clear();
}

export function resolveAllowedSnsRegion(override?: string): string {
  const raw = override !== undefined ? override : process.env.AWS_REGION;
  const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return REGION_PATTERN.test(trimmed) ? trimmed : DEFAULT_SNS_ALLOWED_REGION;
}

export function resolveAllowedSnsTopicArn(override?: string): string {
  const raw = override !== undefined ? override : process.env.SNS_ALLOWED_TOPIC_ARN;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || DEFAULT_SNS_ALLOWED_TOPIC_ARN;
}

/**
 * Validates that an SNS URL (SigningCertURL or SubscribeURL) strictly points to
 * the expected regional AWS SNS HTTPS host with no port override, credentials,
 * or path traversal. When `requirePem` is true, also enforces a `.pem` path.
 */
export function validateSnsUrl(
  rawUrl: unknown,
  allowedRegion: string,
  options: { requirePem?: boolean } = {}
): { valid: true; url: string } | { valid: false; error: string } {
  if (typeof rawUrl !== 'string') {
    return { valid: false, error: 'SNS URL must be a string.' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { valid: false, error: 'SNS URL is empty or contains invalid characters.' };
  }
  if (trimmed.includes('..') || /%2e/i.test(trimmed) || trimmed.includes('\\')) {
    return { valid: false, error: 'SNS URL path traversal is not allowed.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: 'SNS URL is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, error: 'SNS URL must use HTTPS.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, error: 'SNS URL must not contain embedded credentials.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { valid: false, error: 'SNS URL must use the default HTTPS port.' };
  }

  const region = resolveAllowedSnsRegion(allowedRegion);
  const expectedHost = `sns.${region}.amazonaws.com`;
  if (parsed.hostname.toLowerCase() !== expectedHost) {
    return { valid: false, error: `SNS URL host must be ${expectedHost}.` };
  }

  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return { valid: false, error: 'SNS URL path contains invalid percent-encoding.' };
  }
  if (decodedPath.includes('..') || parsed.pathname.includes('\\')) {
    return { valid: false, error: 'SNS URL path traversal is not allowed.' };
  }

  if (options.requirePem) {
    if (!decodedPath.endsWith('.pem') || parsed.search || parsed.hash) {
      return { valid: false, error: 'SigningCertURL must reference a clean .pem certificate path.' };
    }
  }

  return { valid: true, url: parsed.toString() };
}

/**
 * Constructs the exact canonical string-to-sign defined by Amazon SNS.
 */
export function buildSnsStringToSign(envelope: SnsEnvelope): string {
  const fields: Array<keyof SnsEnvelope> =
    envelope.Type === 'Notification'
      ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
      : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];

  let canonical = '';
  for (const field of fields) {
    const value = envelope[field];
    if (typeof value === 'string') {
      canonical += `${field}\n${value}\n`;
    }
  }
  return canonical;
}

function getCertificateValidityBounds(x509: crypto.X509Certificate): {
  validFromMs: number;
  validToMs: number;
} {
  const validFromMs =
    typeof (x509 as any).validFromDate?.getTime === 'function'
      ? (x509 as any).validFromDate.getTime()
      : Date.parse(x509.validFrom);
  const validToMs =
    typeof (x509 as any).validToDate?.getTime === 'function'
      ? (x509 as any).validToDate.getTime()
      : Date.parse(x509.validTo);
  return { validFromMs, validToMs };
}

async function fetchBoundedText(res: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = res.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error('CERT_TOO_LARGE');
    }
  }

  if (res.body && typeof (res.body as any).getReader === 'function') {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          throw new Error('CERT_TOO_LARGE');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  }

  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('CERT_TOO_LARGE');
  }
  return text;
}

function rememberCachedCert(url: string, entry: CachedCertificateEntry): void {
  if (certCache.size >= CERT_CACHE_MAX_ENTRIES) {
    const oldestKey = certCache.keys().next().value;
    if (oldestKey) {
      certCache.delete(oldestKey);
    }
  }
  certCache.set(url, entry);
}

async function fetchAndValidateSnsCertificate(
  certUrl: string,
  fetchImpl: typeof fetch,
  nowMs: number,
  bypassCertCache: boolean
): Promise<{ ok: true; x509: crypto.X509Certificate } | { ok: false; errorCode: string; error: string }> {
  if (!bypassCertCache) {
    const cached = certCache.get(certUrl);
    if (cached && nowMs - cached.fetchedAtMs < CERT_CACHE_TTL_MS) {
      if (nowMs < cached.validFromMs || nowMs > cached.validToMs) {
        certCache.delete(certUrl);
        return {
          ok: false,
          errorCode: 'SNS_CERT_EXPIRED',
          error: 'SNS signing certificate is expired or not yet valid.',
        };
      }
      try {
        const x509 = new crypto.X509Certificate(cached.pem);
        return { ok: true, x509 };
      } catch {
        certCache.delete(certUrl);
      }
    }
  }

  let res: Response;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(CERT_FETCH_TIMEOUT_MS)
        : undefined;
    res = await fetchImpl(certUrl, {
      method: 'GET',
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    const isRedirect = /redirect/i.test(msg);
    return {
      ok: false,
      errorCode: isRedirect ? 'SNS_CERT_REDIRECT_REJECTED' : 'SNS_CERT_FETCH_FAILED',
      error: isRedirect
        ? 'SNS signing certificate redirect was rejected.'
        : 'Failed to retrieve SNS signing certificate.',
    };
  }

  if (res.redirected || (res.status >= 300 && res.status < 400)) {
    return {
      ok: false,
      errorCode: 'SNS_CERT_REDIRECT_REJECTED',
      error: 'SNS signing certificate redirect was rejected.',
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      errorCode: 'SNS_CERT_FETCH_FAILED',
      error: `SNS signing certificate request returned HTTP ${res.status}.`,
    };
  }

  let pem: string;
  try {
    pem = await fetchBoundedText(res, MAX_CERT_BYTES);
  } catch {
    return {
      ok: false,
      errorCode: 'SNS_CERT_INVALID',
      error: 'SNS signing certificate exceeded maximum allowed size.',
    };
  }

  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(pem);
  } catch {
    return {
      ok: false,
      errorCode: 'SNS_CERT_INVALID',
      error: 'SNS signing certificate is not a valid X.509 certificate.',
    };
  }

  const { validFromMs, validToMs } = getCertificateValidityBounds(x509);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || nowMs < validFromMs || nowMs > validToMs) {
    return {
      ok: false,
      errorCode: 'SNS_CERT_EXPIRED',
      error: 'SNS signing certificate is expired or not yet valid.',
    };
  }

  if (!bypassCertCache) {
    rememberCachedCert(certUrl, {
      pem,
      fetchedAtMs: nowMs,
      validFromMs,
      validToMs,
    });
  }

  return { ok: true, x509 };
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === 'string' && val.length > 0;
}

function isValidBase64Signature(sig: string): boolean {
  if (!sig || sig.length > 4096) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(sig);
}

/**
 * Fully verifies an incoming Amazon SNS message envelope before any inner payload parsing
 * or database interaction. Fails closed on every check.
 */
export async function verifySnsEnvelope(
  rawEnvelope: unknown,
  options: VerifySnsEnvelopeOptions = {}
): Promise<VerifySnsEnvelopeResult> {
  if (!rawEnvelope || typeof rawEnvelope !== 'object' || Array.isArray(rawEnvelope)) {
    return {
      valid: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SNS_ENVELOPE',
      error: 'SNS payload must be a JSON object.',
    };
  }

  const data = rawEnvelope as Record<string, unknown>;
  const msgType = typeof data.Type === 'string' ? data.Type.trim() : '';
  if (!ALLOWED_SNS_MESSAGE_TYPES.has(msgType)) {
    return {
      valid: false,
      httpStatus: 400,
      errorCode: 'UNSUPPORTED_SNS_MESSAGE_TYPE',
      error: 'Unsupported or missing SNS message Type.',
    };
  }

  if (options.headerMessageType !== undefined) {
    const cleanHeader = String(options.headerMessageType || '').trim();
    if (!cleanHeader || cleanHeader !== msgType) {
      return {
        valid: false,
        httpStatus: 400,
        errorCode: 'SNS_MESSAGE_TYPE_MISMATCH',
        error: 'x-amz-sns-message-type header does not match payload Type.',
      };
    }
  }

  const requiredStringFields = [
    'MessageId',
    'TopicArn',
    'Message',
    'Timestamp',
    'SignatureVersion',
    'Signature',
    'SigningCertURL',
  ];
  for (const field of requiredStringFields) {
    if (!isNonEmptyString(data[field])) {
      return {
        valid: false,
        httpStatus: 400,
        errorCode: 'MALFORMED_SNS_ENVELOPE',
        error: `Missing required SNS field: ${field}.`,
      };
    }
  }

  const allowedTopicArn = resolveAllowedSnsTopicArn(options.allowedTopicArn);
  const topicArn = String(data.TopicArn).trim();
  if (topicArn !== allowedTopicArn) {
    return {
      valid: false,
      httpStatus: 403,
      errorCode: 'UNAPPROVED_SNS_TOPIC_ARN',
      error: 'SNS TopicArn is not authorized for this endpoint.',
    };
  }

  const sigVersion = String(data.SignatureVersion).trim();
  const hashAlgorithm =
    sigVersion === '1'
      ? 'RSA-SHA1'
      : sigVersion === '2'
        ? 'RSA-SHA256'
        : null;
  if (!hashAlgorithm) {
    return {
      valid: false,
      httpStatus: 400,
      errorCode: 'UNSUPPORTED_SNS_SIGNATURE_VERSION',
      error: 'Unsupported SNS SignatureVersion.',
    };
  }

  const allowedRegion = resolveAllowedSnsRegion(options.allowedRegion);
  const certUrlCheck = validateSnsUrl(data.SigningCertURL, allowedRegion, { requirePem: true });
  if (certUrlCheck.valid === false) {
    return {
      valid: false,
      httpStatus: 403,
      errorCode: 'INVALID_SNS_CERT_URL',
      error: (certUrlCheck as { valid: false; error: string }).error,
    };
  }

  if (msgType === 'SubscriptionConfirmation') {
    if (!isNonEmptyString(data.SubscribeURL) || !isNonEmptyString(data.Token)) {
      return {
        valid: false,
        httpStatus: 400,
        errorCode: 'MALFORMED_SNS_CONFIRMATION',
        error: 'SubscriptionConfirmation is missing SubscribeURL or Token.',
      };
    }
    const subUrlCheck = validateSnsUrl(data.SubscribeURL, allowedRegion, { requirePem: false });
    if (subUrlCheck.valid === false) {
      return {
        valid: false,
        httpStatus: 403,
        errorCode: 'INVALID_SNS_SUBSCRIBE_URL',
        error: (subUrlCheck as { valid: false; error: string }).error,
      };
    }
  }

  const signature = String(data.Signature).trim();
  if (!isValidBase64Signature(signature)) {
    return {
      valid: false,
      httpStatus: 401,
      errorCode: 'INVALID_SNS_SIGNATURE',
      error: 'SNS signature is malformed.',
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const nowMs = options.nowMs ?? Date.now();
  const certRes = await fetchAndValidateSnsCertificate(
    certUrlCheck.url,
    fetchImpl,
    nowMs,
    Boolean(options.bypassCertCache)
  );
  if (certRes.ok === false) {
    const failedCert = certRes as { ok: false; errorCode: string; error: string };
    return {
      valid: false,
      httpStatus: 403,
      errorCode: failedCert.errorCode,
      error: failedCert.error,
    };
  }

  const envelope: SnsEnvelope = {
    Type: msgType as SnsMessageType,
    MessageId: String(data.MessageId),
    TopicArn: topicArn,
    Message: String(data.Message),
    Timestamp: String(data.Timestamp),
    SignatureVersion: sigVersion,
    Signature: signature,
    SigningCertURL: certUrlCheck.url,
    ...(typeof data.Subject === 'string' ? { Subject: data.Subject } : {}),
    ...(typeof data.Token === 'string' ? { Token: data.Token } : {}),
    ...(typeof data.SubscribeURL === 'string' ? { SubscribeURL: data.SubscribeURL } : {}),
    ...(typeof data.UnsubscribeURL === 'string' ? { UnsubscribeURL: data.UnsubscribeURL } : {}),
  };

  let verified = false;
  try {
    const stringToSign = buildSnsStringToSign(envelope);
    const verifier = crypto.createVerify(hashAlgorithm);
    verifier.update(stringToSign, 'utf8');
    verifier.end();
    verified = verifier.verify(certRes.x509.publicKey, Buffer.from(signature, 'base64'));
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      valid: false,
      httpStatus: 401,
      errorCode: 'INVALID_SNS_SIGNATURE',
      error: 'SNS cryptographic signature verification failed.',
    };
  }

  return { valid: true, envelope };
}

/**
 * Safely confirms an SNS SubscriptionConfirmation handshake only after strict URL pinning
 * and redirect rejection.
 */
export async function confirmSnsSubscriptionUrl(
  rawSubscribeUrl: string,
  options: { allowedRegion?: string; fetchImpl?: typeof fetch } = {}
): Promise<{ confirmed: boolean; status?: number; error?: string }> {
  const allowedRegion = resolveAllowedSnsRegion(options.allowedRegion);
  const urlCheck = validateSnsUrl(rawSubscribeUrl, allowedRegion, { requirePem: false });
  if (urlCheck.valid === false) {
    return { confirmed: false, error: (urlCheck as { valid: false; error: string }).error };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(CERT_FETCH_TIMEOUT_MS)
        : undefined;
    const res = await fetchImpl(urlCheck.url, {
      method: 'GET',
      redirect: 'error',
      ...(signal ? { signal } : {}),
    });
    if (res.redirected || (res.status >= 300 && res.status < 400)) {
      return { confirmed: false, status: res.status, error: 'SubscribeURL redirect rejected.' };
    }
    if (!res.ok) {
      return { confirmed: false, status: res.status, error: `SubscribeURL returned HTTP ${res.status}.` };
    }
    return { confirmed: true, status: res.status };
  } catch (err: any) {
    return {
      confirmed: false,
      error: /redirect/i.test(String(err?.message || ''))
        ? 'SubscribeURL redirect rejected.'
        : 'Failed to confirm SNS subscription.',
    };
  }
}
