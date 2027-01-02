// Monvera Digital Banking — Branded Password Reset Email & Action Handler Service
// Uses Firebase Admin SDK to generate genuine single-use password reset links,
// rewrites customer-facing links strictly to an approved MONVERA HTTPS origin
// (removing the default firebaseapp.com URL while preserving the real Firebase oobCode),
// and dispatches ONE professional green-and-white HTML + plain-text email via
// the existing emailService (Amazon SES eu-north-1 / existing configured provider).

import type { Request, Response } from 'express';
import { adminAuth, isFirebaseAdminConfigured } from '../firebaseAdmin';
import { getClientIpAddress } from '../securityMiddleware';
import {
  emailService,
  escapeHtml,
  type BrandedEmailDispatchParams,
  type EmailDispatchResult,
} from './emailService';
import type { SuppressionServiceOptions } from './emailSuppressionService';

export const DEFAULT_PASSWORD_RESET_BASE_URL = 'https://www.monveradigitalbanking.space';
export const DEFAULT_PASSWORD_RESET_SENDER =
  'MONVERA Digital Banking <support@monveradigitalbanking.space>';
export const MONVERA_SUPPORT_EMAIL = 'support@monveradigitalbanking.space';
export const PASSWORD_RESET_EMAIL_SUBJECT = 'Reset Your MONVERA Digital Banking Password';
export const GENERIC_RESET_RESPONSE_MESSAGE =
  'If an account is associated with that email address, password reset instructions have been sent.';

const RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_REQUESTS_PER_IP = 10;
const MAX_REQUESTS_PER_EMAIL = 3;
const MAX_RATE_BUCKETS = 2_000;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const STATIC_TRUSTED_ORIGINS = new Set<string>([
  'https://www.monveradigitalbanking.space',
  'https://monveradigitalbanking.space',
]);

export interface PasswordResetEmailTemplateInput {
  resetUrl: string;
  year?: number;
  logoUrl?: string;
  supportEmail?: string;
}

export interface PasswordResetEmailTemplateOutput {
  subject: string;
  html: string;
  text: string;
}

export interface PasswordResetAuthLike {
  generatePasswordResetLink(
    email: string,
    actionCodeSettings?: { url: string; handleCodeInApp?: boolean }
  ): Promise<string>;
}

export interface PasswordResetRequestDeps {
  auth?: PasswordResetAuthLike;
  isAdminConfigured?: () => boolean;
  sendBrandedEmailFn?: (
    params: BrandedEmailDispatchParams,
    options?: { suppressionOptions?: SuppressionServiceOptions }
  ) => Promise<EmailDispatchResult>;
  suppressionOptions?: SuppressionServiceOptions;
  rateLimiter?: PasswordResetRateLimiter;
  nowMs?: () => number;
  envOverride?: NodeJS.ProcessEnv;
}

interface RateBucket {
  timestamps: number[];
}

export class PasswordResetRateLimiter {
  private readonly ipBuckets = new Map<string, RateBucket>();
  private readonly emailBuckets = new Map<string, RateBucket>();
  private readonly windowMs: number;
  private readonly maxPerIp: number;
  private readonly maxPerEmail: number;
  private readonly nowFn: () => number;

  constructor(options?: {
    windowMs?: number;
    maxPerIp?: number;
    maxPerEmail?: number;
    nowFn?: () => number;
  }) {
    this.windowMs = options?.windowMs ?? RATE_WINDOW_MS;
    this.maxPerIp = options?.maxPerIp ?? MAX_REQUESTS_PER_IP;
    this.maxPerEmail = options?.maxPerEmail ?? MAX_REQUESTS_PER_EMAIL;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private prune(bucket: RateBucket | undefined, now: number): number[] {
    if (!bucket) return [];
    const cutoff = now - this.windowMs;
    return bucket.timestamps.filter((ts) => ts > cutoff);
  }

  private boundMap(map: Map<string, RateBucket>, now: number): void {
    if (map.size < MAX_RATE_BUCKETS) return;
    const cutoff = now - this.windowMs;
    for (const [key, bucket] of map.entries()) {
      const alive = bucket.timestamps.filter((ts) => ts > cutoff);
      if (alive.length === 0) map.delete(key);
      else bucket.timestamps = alive;
    }
    if (map.size >= MAX_RATE_BUCKETS) {
      const oldest = map.keys().next().value;
      if (oldest) map.delete(oldest);
    }
  }

  public checkAndRecord(
    ip: string,
    normalizedEmail: string
  ): { allowed: boolean; retryAfterSeconds: number; reason?: 'IP' | 'EMAIL' } {
    const now = this.nowFn();
    const safeIp = String(ip || 'unknown').trim().toLowerCase();
    const safeEmail = String(normalizedEmail || '').trim().toLowerCase();

    const ipTs = this.prune(this.ipBuckets.get(safeIp), now);
    if (ipTs.length >= this.maxPerIp) {
      const retryAfterSeconds = Math.max(1, Math.ceil((ipTs[0] + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds, reason: 'IP' };
    }

    if (safeEmail) {
      const emailTs = this.prune(this.emailBuckets.get(safeEmail), now);
      if (emailTs.length >= this.maxPerEmail) {
        const retryAfterSeconds = Math.max(1, Math.ceil((emailTs[0] + this.windowMs - now) / 1000));
        return { allowed: false, retryAfterSeconds, reason: 'EMAIL' };
      }
    }

    this.boundMap(this.ipBuckets, now);
    ipTs.push(now);
    this.ipBuckets.set(safeIp, { timestamps: ipTs });

    if (safeEmail) {
      this.boundMap(this.emailBuckets, now);
      const nextEmailTs = this.prune(this.emailBuckets.get(safeEmail), now);
      nextEmailTs.push(now);
      this.emailBuckets.set(safeEmail, { timestamps: nextEmailTs });
    }

    return { allowed: true, retryAfterSeconds: 0 };
  }

  public reset(): void {
    this.ipBuckets.clear();
    this.emailBuckets.clear();
  }
}

export const defaultPasswordResetRateLimiter = new PasswordResetRateLimiter();

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

function isProductionEnv(env: NodeJS.ProcessEnv): boolean {
  return (
    env.NODE_ENV === 'production' ||
    env.RAILWAY_ENVIRONMENT === 'production' ||
    env.VERCEL_ENV === 'production'
  );
}

function parseSafeOrigin(raw: string | undefined, allowHttpLocalhost: boolean): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === 'https:') {
      return parsed.origin.toLowerCase();
    }
    if (allowHttpLocalhost && parsed.protocol === 'http:' && isLocalHostname(parsed.hostname)) {
      return parsed.origin.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolves the verified public HTTPS origin used for branded password-reset links.
 * Strictly server-controlled; never reads any URL or host from user request input.
 */
export function resolvePasswordResetBaseOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const allowLocal = !isProductionEnv(env);
  const candidates = [
    env.PASSWORD_RESET_ACTION_URL,
    env.PUBLIC_APP_URL,
    env.FRONTEND_URL,
    env.APP_URL,
  ];
  for (const raw of candidates) {
    const origin = parseSafeOrigin(raw, allowLocal);
    if (!origin) continue;
    // Allow explicit trusted static origins, any explicit env-configured HTTPS custom domain,
    // or localhost strictly outside production.
    return origin;
  }
  return DEFAULT_PASSWORD_RESET_BASE_URL;
}

/**
 * Resolves the publicly accessible HTTPS URL for the authentic official MONVERA logo PNG
 * (`public/apple-touch-icon.png` — 180x180 official M+V monogram).
 */
export function resolvePasswordResetLogoUrl(env: NodeJS.ProcessEnv = process.env): string {
  const explicitLogo = parseSafeOrigin(env.EMAIL_LOGO_URL, false);
  if (explicitLogo && env.EMAIL_LOGO_URL) {
    try {
      const parsed = new URL(env.EMAIL_LOGO_URL.trim());
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        return parsed.toString();
      }
    } catch {
      // Fall through to official MONVERA domain asset
    }
  }
  const baseOrigin = resolvePasswordResetBaseOrigin(env);
  try {
    const parsedBase = new URL(baseOrigin);
    if (parsedBase.protocol === 'https:' && !isLocalHostname(parsedBase.hostname)) {
      return `${parsedBase.origin}/apple-touch-icon.png`;
    }
  } catch {
    // Fall through
  }
  return `${DEFAULT_PASSWORD_RESET_BASE_URL}/apple-touch-icon.png`;
}

/**
 * Resolves the approved sender address for password reset emails.
 */
export function resolvePasswordResetSender(env: NodeJS.ProcessEnv = process.env): string {
  const specific = typeof env.PASSWORD_RESET_EMAIL_FROM === 'string' ? env.PASSWORD_RESET_EMAIL_FROM.trim() : '';
  if (specific) return specific;
  const globalFrom = typeof env.EMAIL_FROM === 'string' ? env.EMAIL_FROM.trim() : '';
  if (globalFrom) return globalFrom;
  return DEFAULT_PASSWORD_RESET_SENDER;
}

function isAllowedActionOrigin(origin: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = origin.toLowerCase();
  if (STATIC_TRUSTED_ORIGINS.has(normalized)) return true;
  const allowLocal = !isProductionEnv(env);
  const envOrigins = [
    parseSafeOrigin(env.PASSWORD_RESET_ACTION_URL, allowLocal),
    parseSafeOrigin(env.PUBLIC_APP_URL, allowLocal),
    parseSafeOrigin(env.FRONTEND_URL, allowLocal),
    parseSafeOrigin(env.APP_URL, allowLocal),
  ].filter((v): v is string => Boolean(v));
  return envOrigins.includes(normalized);
}

/**
 * Converts a genuine Firebase Admin SDK password-reset link into a customer-facing
 * MONVERA-branded action URL while preserving the authentic Firebase `oobCode`, `mode`,
 * and optional `lang` parameters.
 *
 * - Default mode: routes to `{baseOrigin}/auth/action?mode=resetPassword&oobCode=...`
 *   so the MONVERA SPA completes the reset via Firebase Client Auth (`verifyPasswordResetCode`
 *   + `confirmPasswordReset`).
 * - Custom Firebase Hosting auth domain mode: when `PASSWORD_RESET_USE_FIREBASE_CUSTOM_DOMAIN=true`
 *   and `PASSWORD_RESET_ACTION_URL` is configured (e.g. `https://auth.monveradigitalbanking.space/__/auth/action`),
 *   rewrites strictly to that verified Firebase Hosting action endpoint (preserving `apiKey` if present).
 *
 * Throws if the supplied URL is missing a valid `oobCode` or points to an unapproved origin.
 */
export function buildBrandedPasswordResetUrl(
  firebaseGeneratedLink: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  let firebaseUrl: URL;
  try {
    firebaseUrl = new URL(firebaseGeneratedLink);
  } catch {
    throw new Error('INVALID_FIREBASE_RESET_LINK');
  }

  const mode = (firebaseUrl.searchParams.get('mode') || '').trim();
  const oobCode = (firebaseUrl.searchParams.get('oobCode') || '').trim();
  const lang = (firebaseUrl.searchParams.get('lang') || '').trim();
  const apiKey = (firebaseUrl.searchParams.get('apiKey') || '').trim();

  if (mode !== 'resetPassword' || !oobCode) {
    throw new Error('MISSING_FIREBASE_RESET_CODE');
  }

  const useFirebaseHostedHandler =
    String(env.PASSWORD_RESET_USE_FIREBASE_CUSTOM_DOMAIN || '').trim().toLowerCase() === 'true';

  let targetUrl: URL;
  if (useFirebaseHostedHandler && env.PASSWORD_RESET_ACTION_URL) {
    const parsedAction = new URL(env.PASSWORD_RESET_ACTION_URL.trim());
    if (
      parsedAction.protocol !== 'https:' ||
      parsedAction.username ||
      parsedAction.password ||
      !isAllowedActionOrigin(parsedAction.origin, env)
    ) {
      throw new Error('UNAPPROVED_PASSWORD_RESET_ORIGIN');
    }
    targetUrl = new URL(parsedAction.pathname || '/__/auth/action', parsedAction.origin);
    targetUrl.searchParams.set('mode', 'resetPassword');
    targetUrl.searchParams.set('oobCode', oobCode);
    if (apiKey) targetUrl.searchParams.set('apiKey', apiKey);
    if (lang) targetUrl.searchParams.set('lang', lang);
  } else {
    const baseOrigin = resolvePasswordResetBaseOrigin(env);
    if (!isAllowedActionOrigin(baseOrigin, env)) {
      throw new Error('UNAPPROVED_PASSWORD_RESET_ORIGIN');
    }
    targetUrl = new URL('/auth/action', baseOrigin);
    targetUrl.searchParams.set('mode', 'resetPassword');
    targetUrl.searchParams.set('oobCode', oobCode);
    if (lang) targetUrl.searchParams.set('lang', lang);
  }

  return targetUrl.toString();
}

/**
 * Generates the corporate-grade green-and-white MONVERA Digital Banking
 * password-reset HTML email (with Outlook VML button compatibility, inline CSS,
 * mobile responsiveness, and full image-off readability) plus a plain-text alternative.
 */
export function buildPasswordResetEmailTemplate(
  input: PasswordResetEmailTemplateInput
): PasswordResetEmailTemplateOutput {
  const year = input.year ?? new Date().getUTCFullYear();
  const supportEmail = input.supportEmail || MONVERA_SUPPORT_EMAIL;
  const logoUrl = input.logoUrl || resolvePasswordResetLogoUrl();
  const resetUrl = String(input.resetUrl || '').trim();

  const safeResetUrl = escapeHtml(resetUrl);
  const safeLogoUrl = escapeHtml(logoUrl);
  const safeSupportEmail = escapeHtml(supportEmail);
  const safeYear = escapeHtml(String(year));

  const subject = PASSWORD_RESET_EMAIL_SUBJECT;

  const text = [
    'MONVERA DIGITAL BANKING',
    'Reset Your Password',
    '------------------------------------------------------------',
    '',
    'Hello,',
    '',
    'We received a request to reset the password associated with your MONVERA Digital Banking account.',
    '',
    'To continue, please use the secure link below to create a new password:',
    '',
    resetUrl,
    '',
    'For your security, this link is intended only for you and should not be shared with anyone.',
    '',
    'If you did not request a password reset, you can safely ignore this email. Your account password will remain unchanged.',
    '',
    'Thank you for choosing MONVERA Digital Banking.',
    'Your security and trust are important to us.',
    '',
    '------------------------------------------------------------',
    'MONVERA DIGITAL BANKING',
    'Secure Banking. Simplified.',
    '',
    `Customer Support: ${supportEmail}`,
    '',
    `© ${year} MONVERA Digital Banking. All rights reserved.`,
    '',
    'Security Reminder: MONVERA will never ask you to disclose your password or confidential authentication codes by email.',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="x-apple-disable-message-reformatting" />
  <meta name="color-scheme" content="light only" />
  <meta name="supported-color-schemes" content="light only" />
  <title>${escapeHtml(subject)}</title>
  <!--[if mso]>
  <noscript>
    <xml>
      <o:OfficeDocumentSettings>
        <o:AllowPNG/>
        <o:PixelsPerInch>96</o:PixelsPerInch>
      </o:OfficeDocumentSettings>
    </xml>
  </noscript>
  <![endif]-->
  <style type="text/css">
    body, table, td, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
    table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
    img { -ms-interpolation-mode: bicubic; border: 0; height: auto; line-height: 100%; outline: none; text-decoration: none; }
    body { margin: 0 !important; padding: 0 !important; width: 100% !important; background-color: #f4f7f5; }
    @media only screen and (max-width: 620px) {
      .mv-container { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
      .mv-pad { padding-left: 24px !important; padding-right: 24px !important; }
      .mv-heading { font-size: 22px !important; }
      .mv-btn { width: 100% !important; display: block !important; box-sizing: border-box !important; }
    }
  </style>
</head>
<body style="margin:0; padding:0; background-color:#f4f7f5; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#1e2925;">
  <!-- Preheader text (hidden preview snippet) -->
  <div style="display:none; font-size:1px; color:#f4f7f5; line-height:1px; max-height:0px; max-width:0px; opacity:0; overflow:hidden; mso-hide:all;">
    Use this secure link to reset the password for your MONVERA Digital Banking account.
  </div>

  <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#f4f7f5" style="background-color:#f4f7f5;">
    <tr>
      <td align="center" style="padding:36px 12px 44px 12px;">
        <!--[if mso]>
        <table role="presentation" align="center" border="0" cellspacing="0" cellpadding="0" width="600">
        <tr>
        <td>
        <![endif]-->
        <table role="presentation" class="mv-container" cellpadding="0" cellspacing="0" border="0" width="100%" bgcolor="#ffffff" style="max-width:600px; width:100%; background-color:#ffffff; border:1px solid #dce5df; border-radius:12px; overflow:hidden; border-collapse:separate;">
          <!-- Primary Deep MONVERA Green Institutional Top Bar -->
          <tr>
            <td height="5" bgcolor="#064e3b" style="height:5px; line-height:5px; font-size:5px; background-color:#064e3b;">&nbsp;</td>
          </tr>

          <!-- Clean White Corporate Header with Official MONVERA Logo -->
          <tr>
            <td class="mv-pad" bgcolor="#ffffff" style="background-color:#ffffff; padding:28px 40px 24px 40px; border-bottom:1px solid #e2e8e4;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%">
                <tr>
                  <td width="52" valign="middle" style="width:52px; padding-right:14px;">
                    <img
                      src="${safeLogoUrl}"
                      alt="MONVERA Digital Banking"
                      width="44"
                      height="44"
                      style="display:block; width:44px; height:44px; border-radius:10px; border:0; outline:none; background-color:#064e3b; color:#ffffff; font-size:12px; font-weight:700; text-align:center; line-height:44px;"
                    />
                  </td>
                  <td valign="middle" style="font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
                    <div style="font-size:19px; font-weight:800; letter-spacing:0.12em; color:#064e3b; line-height:1.15; text-transform:uppercase;">
                      MONVERA
                    </div>
                    <div style="font-size:10px; font-weight:700; letter-spacing:0.2em; color:#047857; line-height:1.4; text-transform:uppercase; margin-top:2px;">
                      DIGITAL BANKING
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td class="mv-pad" bgcolor="#ffffff" style="background-color:#ffffff; padding:36px 40px 32px 40px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
              <div style="font-size:11px; font-weight:700; letter-spacing:0.12em; text-transform:uppercase; color:#047857; margin:0 0 8px 0;">
                Account Security
              </div>

              <h1 class="mv-heading" style="margin:0 0 22px 0; font-size:25px; font-weight:700; line-height:1.28; color:#0f2922; letter-spacing:-0.015em;">
                Reset Your Password
              </h1>

              <p style="margin:0 0 16px 0; font-size:15px; line-height:1.65; color:#1e2925;">
                Hello,
              </p>

              <p style="margin:0 0 16px 0; font-size:15px; line-height:1.65; color:#1e2925;">
                We received a request to reset the password associated with your MONVERA Digital Banking account.
              </p>

              <p style="margin:0 0 28px 0; font-size:15px; line-height:1.65; color:#1e2925;">
                To continue, please use the secure button below to create a new password.
              </p>

              <!-- Bulletproof CTA Button (Desktop, Mobile & Outlook VML) -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 28px 0; width:100%;">
                <tr>
                  <td align="left">
                    <!--[if mso]>
                    <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${safeResetUrl}" style="height:48px;v-text-anchor:middle;width:248px;" arcsize="16%" stroke="f" fillcolor="#064e3b">
                      <w:anchorlock/>
                      <center style="color:#ffffff;font-family:'Segoe UI',Arial,sans-serif;font-size:14px;font-weight:bold;letter-spacing:0.06em;">RESET MY PASSWORD</center>
                    </v:roundrect>
                    <![endif]-->
                    <!--[if !mso]><!-->
                    <a
                      class="mv-btn"
                      href="${safeResetUrl}"
                      target="_blank"
                      rel="noopener noreferrer"
                      style="display:inline-block; background-color:#064e3b; color:#ffffff; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size:14px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; text-decoration:none; text-align:center; padding:15px 32px; border-radius:8px; line-height:1.2; mso-hide:all;"
                    >RESET MY PASSWORD</a>
                    <!--<![endif]-->
                  </td>
                </tr>
              </table>

              <!-- Subtle Light-Green Security Notice -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="margin:0 0 24px 0;">
                <tr>
                  <td bgcolor="#f0f7f4" style="background-color:#f0f7f4; border-left:3px solid #047857; border-radius:0 6px 6px 0; padding:14px 18px; font-size:13.5px; line-height:1.6; color:#1e3a30;">
                    For your security, this link is intended only for you and should not be shared with anyone.
                  </td>
                </tr>
              </table>

              <p style="margin:0 0 24px 0; font-size:14.5px; line-height:1.65; color:#33453f;">
                If you did not request a password reset, you can safely ignore this email. Your account password will remain unchanged.
              </p>

              <p style="margin:0 0 6px 0; font-size:14.5px; line-height:1.6; color:#1e2925;">
                Thank you for choosing MONVERA Digital Banking.
              </p>
              <p style="margin:0 0 26px 0; font-size:14.5px; line-height:1.6; color:#1e2925;">
                Your security and trust are important to us.
              </p>

              <!-- Direct link fallback for restrictive email clients -->
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-top:1px solid #e2e8e4;">
                <tr>
                  <td style="padding-top:18px; font-size:12px; line-height:1.6; color:#5c6e67;">
                    If the button above does not work, copy and paste this secure link into your browser:
                    <br />
                    <a href="${safeResetUrl}" target="_blank" rel="noopener noreferrer" style="color:#064e3b; text-decoration:underline; word-break:break-all; overflow-wrap:anywhere;">${safeResetUrl}</a>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Corporate Footer -->
          <tr>
            <td class="mv-pad" bgcolor="#f7faf8" style="background-color:#f7faf8; border-top:1px solid #e2e8e4; padding:26px 40px 30px 40px; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
              <div style="font-size:12px; font-weight:800; letter-spacing:0.12em; color:#064e3b; text-transform:uppercase; margin:0 0 4px 0;">
                MONVERA DIGITAL BANKING
              </div>
              <div style="font-size:12.5px; font-weight:500; color:#4b5e57; margin:0 0 14px 0;">
                Secure Banking. Simplified.
              </div>

              <div style="font-size:12.5px; line-height:1.6; color:#3b4d46; margin:0 0 14px 0;">
                Customer Support:<br />
                <a href="mailto:${safeSupportEmail}" style="color:#064e3b; font-weight:600; text-decoration:none;">${safeSupportEmail}</a>
              </div>

              <div style="border-top:1px solid #dce5df; padding-top:14px; font-size:11.5px; line-height:1.6; color:#5c6e67;">
                <div style="margin:0 0 6px 0;">
                  &copy; ${safeYear} MONVERA Digital Banking. All rights reserved.
                </div>
                <div>
                  MONVERA will never ask you to disclose your password or confidential authentication codes by email.
                </div>
              </div>
            </td>
          </tr>
        </table>
        <!--[if mso]>
        </td>
        </tr>
        </table>
        <![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

/**
 * Public, enumeration-safe, rate-limited password reset request handler:
 *   POST /api/auth/request-password-reset
 *
 * 1. Validates email format & applies IP + email sliding-window rate limits.
 * 2. Generates a genuine single-use Firebase password-reset link via Admin SDK.
 * 3. Rewrites the link to the verified MONVERA HTTPS origin (no firebaseapp.com exposed).
 * 4. Sends ONE branded HTML + plain-text email via existing emailService (Amazon SES).
 * 5. Never reveals whether an account exists, never logs reset URLs or oobCodes.
 */
export async function handlePasswordResetRequest(
  req: Request,
  res: Response,
  deps: PasswordResetRequestDeps = {}
): Promise<Response> {
  const env = deps.envOverride || process.env;
  const rawEmail = typeof req.body?.email === 'string' ? req.body.email : '';
  const normalizedEmail = rawEmail.trim().toLowerCase();

  if (!normalizedEmail || normalizedEmail.length > MAX_EMAIL_LENGTH || !EMAIL_FORMAT_REGEX.test(normalizedEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please enter a valid email address.',
    });
  }

  const limiter = deps.rateLimiter || defaultPasswordResetRateLimiter;
  const clientIp = getClientIpAddress(req);
  const rateCheck = limiter.checkAndRecord(clientIp, normalizedEmail);
  if (!rateCheck.allowed) {
    res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: 'Too many password reset requests. Please wait a few minutes before trying again.',
    });
  }

  if (env.DISABLE_OUTBOUND_NOTIFICATIONS === 'true') {
    return res.status(200).json({
      success: true,
      message: GENERIC_RESET_RESPONSE_MESSAGE,
    });
  }

  const checkConfigured = deps.isAdminConfigured || isFirebaseAdminConfigured;
  if (!deps.auth && !checkConfigured()) {
    console.error('[Password Reset] Firebase Admin Auth is unavailable.');
    return res.status(503).json({
      success: false,
      error: 'Password reset service is temporarily unavailable. Please try again later.',
    });
  }

  const authClient: PasswordResetAuthLike = deps.auth || adminAuth;
  const baseOrigin = resolvePasswordResetBaseOrigin(env);
  const continueUrl = `${baseOrigin}/`;

  let firebaseResetLink: string;
  try {
    firebaseResetLink = await authClient.generatePasswordResetLink(normalizedEmail, {
      url: continueUrl,
      handleCodeInApp: false,
    });
  } catch (err: any) {
    const code = String(err?.code || '');
    if (code === 'auth/user-not-found') {
      // Enumeration protection: identical response whether or not account exists
      return res.status(200).json({
        success: true,
        message: GENERIC_RESET_RESPONSE_MESSAGE,
      });
    }
    if (code === 'auth/invalid-email') {
      return res.status(400).json({
        success: false,
        error: 'Please enter a valid email address.',
      });
    }
    if (code === 'auth/too-many-requests') {
      return res.status(429).json({
        success: false,
        error: 'Too many password reset requests. Please wait a few minutes before trying again.',
      });
    }
    console.error(`[Password Reset] Failed to generate reset link (code=${code || 'unknown'}).`);
    return res.status(503).json({
      success: false,
      error: 'Password reset service is temporarily unavailable. Please try again later.',
    });
  }

  let brandedResetUrl: string;
  try {
    brandedResetUrl = buildBrandedPasswordResetUrl(firebaseResetLink, env);
  } catch (err: any) {
    console.error(`[Password Reset] Reset URL formatting rejected (code=${err?.message || 'unknown'}).`);
    return res.status(503).json({
      success: false,
      error: 'Password reset service is temporarily unavailable. Please try again later.',
    });
  }

  const logoUrl = resolvePasswordResetLogoUrl(env);
  const fromAddress = resolvePasswordResetSender(env);
  const year = new Date(deps.nowMs ? deps.nowMs() : Date.now()).getUTCFullYear();
  const { subject, html, text } = buildPasswordResetEmailTemplate({
    resetUrl: brandedResetUrl,
    year,
    logoUrl,
    supportEmail: MONVERA_SUPPORT_EMAIL,
  });

  const sendFn = deps.sendBrandedEmailFn || emailService.sendBrandedEmail.bind(emailService);
  const dispatch = await sendFn(
    {
      to: normalizedEmail,
      from: fromAddress,
      subject,
      html,
      text,
    },
    deps.suppressionOptions ? { suppressionOptions: deps.suppressionOptions } : undefined
  );

  if (dispatch.status === 'SUPPRESSED') {
    // Enumeration protection: do not reveal suppression state to unauthenticated callers
    console.log('[Password Reset] Recipient is suppressed; returning generic response.');
    return res.status(200).json({
      success: true,
      message: GENERIC_RESET_RESPONSE_MESSAGE,
    });
  }

  if (dispatch.status === 'SKIPPED') {
    return res.status(200).json({
      success: true,
      message: GENERIC_RESET_RESPONSE_MESSAGE,
    });
  }

  if (!dispatch.delivered || dispatch.status !== 'SENT') {
    console.error(
      `[Password Reset] Email dispatch failed (provider=${dispatch.provider || 'unknown'}, status=${dispatch.status}).`
    );
    return res.status(503).json({
      success: false,
      error: 'Unable to send password reset email right now. Please try again later.',
    });
  }

  // Never log recipient email, reset URL, or Firebase oobCode
  console.log(
    `[Password Reset] Branded reset email dispatched via ${dispatch.provider || 'unknown'}${dispatch.messageId ? ` (id=${dispatch.messageId})` : ''}.`
  );

  return res.status(200).json({
    success: true,
    message: GENERIC_RESET_RESPONSE_MESSAGE,
  });
}
