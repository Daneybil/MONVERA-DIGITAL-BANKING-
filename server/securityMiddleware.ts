import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

// Safe raster MIME types permitted for raw KYC document responses
export const ALLOWED_KYC_RASTER_MIME_TYPES = new Set<string>([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif',
]);

export function sanitizeKycImageMimeType(rawMime?: string): string | null {
  if (!rawMime || typeof rawMime !== 'string') return null;
  const normalized = rawMime.trim().toLowerCase().split(';')[0].trim();
  if (!ALLOWED_KYC_RASTER_MIME_TYPES.has(normalized)) return null;
  return normalized === 'image/jpg' ? 'image/jpeg' : normalized;
}

export function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.RAILWAY_ENVIRONMENT === 'production' ||
    process.env.VERCEL === '1' ||
    process.env.VERCEL_ENV === 'production'
  );
}

/**
 * Normalizes an origin URL (scheme + host + optional port) without trailing slash or path.
 */
function normalizeOrigin(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Builds the explicit trusted CORS origin allowlist from environment configuration.
 * Never returns wildcard '*' for credentialed requests.
 */
export function getTrustedCorsOrigins(): Set<string> {
  const allowed = new Set<string>();

  const envSources = [
    process.env.CORS_ALLOWED_ORIGINS,
    process.env.PUBLIC_APP_URL,
    process.env.FRONTEND_URL,
    process.env.APP_URL,
    process.env.VITE_APP_URL,
  ];

  for (const source of envSources) {
    if (!source) continue;
    for (const part of source.split(/[,;\s]+/)) {
      const normalized = normalizeOrigin(part);
      if (normalized) allowed.add(normalized);
    }
  }

  // Known Monvera production/preview deployment domains (exact origins only)
  const staticTrustedOrigins = [
    'https://monvera-digital-banking-production-6b9a206d.up.railway.app',
    'https://www.monveradigitalbanking.space',
    'https://monveradigitalbanking.space',
  ];
  for (const orig of staticTrustedOrigins) {
    const normalized = normalizeOrigin(orig);
    if (normalized) allowed.add(normalized);
  }

  // Allow explicit Vercel deployment URL if provided by platform
  if (process.env.VERCEL_URL) {
    const vercelOrig = normalizeOrigin(
      process.env.VERCEL_URL.startsWith('http')
        ? process.env.VERCEL_URL
        : `https://${process.env.VERCEL_URL}`
    );
    if (vercelOrig) allowed.add(vercelOrig);
  }

  // Allow explicit Railway public domain if provided by platform
  if (process.env.RAILWAY_PUBLIC_DOMAIN) {
    const railwayOrig = normalizeOrigin(
      process.env.RAILWAY_PUBLIC_DOMAIN.startsWith('http')
        ? process.env.RAILWAY_PUBLIC_DOMAIN
        : `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
    );
    if (railwayOrig) allowed.add(railwayOrig);
  }

  return allowed;
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function matchesSameRequestHost(origin: string, req: Request): boolean {
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
    const hostHeader = (req.headers.host || '').trim().toLowerCase();
    const effectiveHost = forwardedHost || hostHeader;
    if (!effectiveHost) return false;
    return parsedOrigin.host.toLowerCase() === effectiveHost;
  } catch {
    return false;
  }
}

/**
 * Evaluates whether a request Origin header is trusted.
 * Permits:
 * - Explicit origins in getTrustedCorsOrigins()
 * - Same-host origin matching X-Forwarded-Host / Host
 * - Localhost origins strictly outside production
 * Rejects arbitrary external origins and invalid Origin strings.
 */
export function isTrustedCorsOrigin(rawOrigin: string, req: Request): boolean {
  const normalized = normalizeOrigin(rawOrigin);
  if (!normalized) return false;

  const allowlist = getTrustedCorsOrigins();
  if (allowlist.has(normalized)) return true;

  if (matchesSameRequestHost(normalized, req)) return true;

  if (!isProductionRuntime() && isLocalhostOrigin(normalized)) return true;

  return false;
}

/**
 * Express CORS middleware using an explicit trusted-origin allowlist.
 * Never sets Access-Control-Allow-Origin: * with credentials or reflects arbitrary origins.
 */
export function createCorsMiddleware() {
  return (req: Request, res: Response, next: NextFunction) => {
    const rawOrigin = req.headers.origin;
    res.setHeader('Vary', 'Origin');

    if (rawOrigin) {
      if (typeof rawOrigin !== 'string' || !isTrustedCorsOrigin(rawOrigin, req)) {
        if (req.method === 'OPTIONS') {
          return res.status(403).json({
            success: false,
            errorCode: 'CORS_ORIGIN_FORBIDDEN',
            error: 'Origin is not permitted by CORS policy.',
          });
        }
        return res.status(403).json({
          success: false,
          errorCode: 'CORS_ORIGIN_FORBIDDEN',
          error: 'Origin is not permitted by CORS policy.',
        });
      }

      const normalized = normalizeOrigin(rawOrigin)!;
      res.setHeader('Access-Control-Allow-Origin', normalized);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Admin-Session, X-Admin-Console, X-Admin-Email'
      );
      res.setHeader('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }

    return next();
  };
}

/**
 * Standard HTTP security headers compatible with embedded preview iframes.
 * Intentionally avoids X-Frame-Options: DENY/SAMEORIGIN so platform preview iframes work cleanly.
 */
export function securityHeadersMiddleware(req: Request, res: Response, next: NextFunction) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');

  const isHttps =
    req.secure ||
    String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
  if (isProductionRuntime() && isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  return next();
}

// --- Admin Login Brute-Force Rate Limiter (In-Memory Sliding Window) ---

interface RateBucket {
  timestamps: number[];
}

export interface AdminLoginRateLimitOptions {
  windowMs?: number;
  maxAttemptsPerIp?: number;
  maxFailedAttemptsPerEmail?: number;
  nowFn?: () => number;
}

const DEFAULT_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_MAX_ATTEMPTS_PER_IP = 15;
const DEFAULT_MAX_FAILED_PER_EMAIL = 5;
const MAX_RATE_BUCKETS = 5000;

export class AdminLoginRateLimiter {
  private readonly ipBuckets = new Map<string, RateBucket>();
  private readonly emailBuckets = new Map<string, RateBucket>();
  private readonly windowMs: number;
  private readonly maxAttemptsPerIp: number;
  private readonly maxFailedAttemptsPerEmail: number;
  private readonly nowFn: () => number;

  constructor(options: AdminLoginRateLimitOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_RATE_WINDOW_MS;
    this.maxAttemptsPerIp = options.maxAttemptsPerIp ?? DEFAULT_MAX_ATTEMPTS_PER_IP;
    this.maxFailedAttemptsPerEmail = options.maxFailedAttemptsPerEmail ?? DEFAULT_MAX_FAILED_PER_EMAIL;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private pruneBucket(bucket: RateBucket | undefined, now: number): number[] {
    if (!bucket) return [];
    const cutoff = now - this.windowMs;
    return bucket.timestamps.filter((ts) => ts > cutoff);
  }

  private enforceMapBound(map: Map<string, RateBucket>, now: number) {
    if (map.size < MAX_RATE_BUCKETS) return;
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of map.entries()) {
      const alive = bucket.timestamps.filter((ts) => ts > cutoff);
      if (alive.length === 0) map.delete(key);
      else bucket.timestamps = alive;
    }
    if (map.size >= MAX_RATE_BUCKETS) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
  }

  public check(ip: string, email: string): { allowed: boolean; retryAfterSeconds: number; reason?: string } {
    const now = this.nowFn();
    const safeIp = (ip || 'unknown').trim().toLowerCase();
    const safeEmail = (email || '').trim().toLowerCase();

    const ipTs = this.pruneBucket(this.ipBuckets.get(safeIp), now);
    if (ipTs.length >= this.maxAttemptsPerIp) {
      const oldest = ipTs[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
        reason: 'IP_RATE_LIMITED',
      };
    }

    if (safeEmail) {
      const emailTs = this.pruneBucket(this.emailBuckets.get(safeEmail), now);
      if (emailTs.length >= this.maxFailedAttemptsPerEmail) {
        const oldest = emailTs[0];
        const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
        return {
          allowed: false,
          retryAfterSeconds,
          reason: 'EMAIL_RATE_LIMITED',
        };
      }
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  public recordAttempt(ip: string): void {
    const now = this.nowFn();
    const safeIp = (ip || 'unknown').trim().toLowerCase();
    this.enforceMapBound(this.ipBuckets, now);
    const ts = this.pruneBucket(this.ipBuckets.get(safeIp), now);
    ts.push(now);
    this.ipBuckets.set(safeIp, { timestamps: ts });
  }

  public recordFailure(email: string): void {
    const safeEmail = (email || '').trim().toLowerCase();
    if (!safeEmail) return;
    const now = this.nowFn();
    this.enforceMapBound(this.emailBuckets, now);
    const ts = this.pruneBucket(this.emailBuckets.get(safeEmail), now);
    ts.push(now);
    this.emailBuckets.set(safeEmail, { timestamps: ts });
  }

  public recordSuccess(email: string): void {
    const safeEmail = (email || '').trim().toLowerCase();
    if (!safeEmail) return;
    this.emailBuckets.delete(safeEmail);
  }

  public reset(): void {
    this.ipBuckets.clear();
    this.emailBuckets.clear();
  }
}

export const defaultAdminLoginRateLimiter = new AdminLoginRateLimiter();

/**
 * Extracts best-effort client IP from Express request (honoring first X-Forwarded-For entry).
 */
export function getClientIpAddress(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  if (Array.isArray(xff) && xff.length > 0 && typeof xff[0] === 'string') {
    return xff[0].split(',')[0].trim();
  }
  return req.socket?.remoteAddress || req.ip || 'unknown';
}

/**
 * Constant-time SHA-256 digest comparison so input length never leaks configured secret length.
 */
export function timingSafeSecretCompare(provided: string, expected: string): boolean {
  const providedHash = crypto.createHash('sha256').update(String(provided || ''), 'utf8').digest();
  const expectedHash = crypto.createHash('sha256').update(String(expected || ''), 'utf8').digest();
  return crypto.timingSafeEqual(providedHash, expectedHash);
}
