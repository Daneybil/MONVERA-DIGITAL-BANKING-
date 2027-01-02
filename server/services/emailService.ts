// Monvera Digital Banking — Server-Side Transactional Email Service
// Supports Resend, SendGrid, and standard transactional email providers
import { checkEmailSuppression, type SuppressionServiceOptions } from './emailSuppressionService';
import { sendEmailViaSes, type SesClientLike } from './sesClient';

export interface EmailDispatchParams {
  to: string;
  recipientName?: string;
  subject?: string;
  title?: string;
  body?: string;
  type: 'MONEY_RECEIVED' | 'MONEY_SENT' | 'SECURITY' | 'INVESTMENT' | 'SYSTEM';
  amount?: number;
  senderName?: string;
  referenceNumber?: string;
  eventKey?: string;
  accountMasked?: string;
  currency?: string;
  timestamp?: string;
  description?: string;
}

export interface EmailDispatchResult {
  success: boolean;
  delivered: boolean;
  status: 'SENT' | 'UNCONFIGURED_PROVIDER' | 'FAILED' | 'INVALID_EMAIL' | 'DUPLICATE_IGNORED' | 'DISABLED_BY_USER' | 'LEASE_LOST' | 'SKIPPED' | 'SUPPRESSED';
  messageId?: string;
  provider?: string;
  error?: string;
}

export interface BrandedEmailDispatchParams {
  to: string;
  from: string;
  subject: string;
  html: string;
  text: string;
}

/**
 * Escapes untrusted or dynamic values before interpolating into HTML email markup.
 */
export function escapeHtml(value: unknown): string {
  const str = String(value ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatEmailCurrencyAmount(amount: number, currency: string): string {
  const safeCurrency = currency.trim().toUpperCase() || 'USD';
  const formatted = amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (safeCurrency === 'USD') return `$${formatted}`;
  if (safeCurrency === 'NGN') return `₦${formatted}`;
  if (safeCurrency === 'EUR') return `€${formatted}`;
  if (safeCurrency === 'GBP') return `£${formatted}`;
  return `${formatted}`;
}

class EmailService {
  private sentCache = new Set<string>();

  /**
   * Validate standard email format
   */
  public isValidEmail(email: string): boolean {
    if (!email) return false;
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return re.test(email.trim());
  }

  /**
   * Build safe, escaped HTML and plain-text email content without dispatching.
   */
  public buildEmailContent(params: EmailDispatchParams): { subject: string; html: string; text: string } {
    const { html, text } = this.generateHtmlTemplate(params);
    const subject =
      params.subject ||
      (params.type === 'MONEY_RECEIVED'
        ? params.title || 'Money Received — Monvera Digital Bank'
        : params.type === 'SYSTEM'
          ? params.title || 'MONVERA Digital Banking Notification'
          : params.type === 'SECURITY'
            ? params.title || 'Security Alert — Monvera Digital Bank'
            : params.title || 'Transaction Confirmation — Monvera');
    return { subject, html, text };
  }

  /**
   * Generate high-contrast, luxury Monvera HTML email
   */
  private generateHtmlTemplate(params: EmailDispatchParams): { html: string; text: string } {
    const currency = (params.currency || 'USD').trim().toUpperCase() || 'USD';
    const hasPositiveAmount = typeof params.amount === 'number' && Number.isFinite(params.amount) && params.amount > 0;
    const amountStr =
      params.amount !== undefined && Number.isFinite(params.amount)
        ? formatEmailCurrencyAmount(params.amount, currency)
        : '';
    const dateStr = params.timestamp
      ? new Date(params.timestamp).toUTCString()
      : new Date().toUTCString();
    const ref = params.referenceNumber || `MV-${Date.now().toString().slice(-6)}`;
    const recipient = params.recipientName || 'Monvera Client';
    const senderDisplay = params.senderName || 'MONVERA Digital Banking';
    const accountDisplay = params.accountMasked || 'Monvera Premier Checking';
    const isCredit = params.type === 'MONEY_RECEIVED';
    const isDebit = params.type === 'MONEY_SENT';
    const isSecurity = params.type === 'SECURITY';
    const isSystem = params.type === 'SYSTEM';
    const isGrantContext =
      String(params.senderName || '').toLowerCase().includes('grant') ||
      String(params.description || '').toLowerCase().includes('grant') ||
      String(params.title || '').toLowerCase().includes('grant');

    const title = isSystem
      ? params.title || 'Account Notification'
      : isCredit
        ? isGrantContext && params.title
          ? params.title
          : 'Money Received'
        : isDebit
          ? 'Money Sent'
          : isSecurity
            ? 'Security Alert'
            : params.title || 'Account Notice';

    const highlightColor = isCredit ? '#10b981' : isSystem ? '#38bdf8' : isSecurity ? '#f59e0b' : '#38bdf8';
    const badgeText = isSystem
      ? 'OFFICIAL NOTICE'
      : isCredit
        ? isGrantContext
          ? 'GRANT CREDIT'
          : 'CREDIT NOTICE'
        : isDebit
          ? 'DEBIT NOTICE'
          : isSecurity
            ? 'SECURITY ALERT'
            : 'ACCOUNT NOTICE';
    const sectionLabel = isSystem
      ? 'Official Account Notification'
      : isSecurity
        ? 'Account Security Notice'
        : 'Transaction Confirmation';
    const statusLabel = isSystem ? 'STATUS: UPDATE' : isSecurity ? 'STATUS: ALERT' : 'STATUS: COMPLETED';
    const dynamicBody =
      typeof params.body === 'string' && params.body.trim()
        ? params.body.trim()
        : typeof params.description === 'string' && params.description.trim()
          ? params.description.trim()
          : '';

    const leadText = isSystem
      ? dynamicBody || `You have a new notification from MONVERA Digital Banking regarding reference ${ref}.`
      : isSecurity
        ? dynamicBody || 'New activity or sign-in was detected on your Monvera account. If this was not you, lock your cards immediately.'
        : isCredit
          ? dynamicBody || `You have received ${amountStr} ${currency} into your Monvera account.`
          : `You have sent ${amountStr} ${currency} from your Monvera account.`;

    const detailsTextLines = [
      `• Reference: ${ref}`,
      ...(hasPositiveAmount ? [`• Amount: ${amountStr} ${currency}`] : []),
      ...(isCredit
        ? [`• Sender: ${senderDisplay}`]
        : isDebit
          ? [`• Recipient: ${recipient}`]
          : [`• Recipient: ${recipient}`]),
      `• Account: ${accountDisplay}`,
      `• Date & Time: ${dateStr}`,
      `• Status: ${isSystem ? 'UPDATE' : isSecurity ? 'ALERT' : 'COMPLETED'}`,
    ];

    const textFallback = `
MONVERA Digital Banking — ${title}
--------------------------------------------------
Dear ${recipient},

${leadText}

Details:
${detailsTextLines.join('\n')}

Security Note:
MONVERA Digital Banking staff will NEVER ask for your password, PIN, or two-factor authentication codes.
--------------------------------------------------
MONVERA Digital Banking | Premier Private Wealth & Treasury
    `.trim();

    const safeTitle = escapeHtml(title);
    const safeBadgeText = escapeHtml(badgeText);
    const safeSectionLabel = escapeHtml(sectionLabel);
    const safeRef = escapeHtml(ref);
    const safeRecipient = escapeHtml(recipient);
    const safeSender = escapeHtml(senderDisplay);
    const safeAccount = escapeHtml(accountDisplay);
    const safeDate = escapeHtml(dateStr);
    const safeCurrency = escapeHtml(currency);
    const safeAmountStr = escapeHtml(amountStr);
    const safeStatusLabel = escapeHtml(statusLabel);
    const safeLeadHtml = escapeHtml(leadText).replace(/\r?\n/g, '<br>');
    const safeDescriptionHtml =
      params.description && params.description.trim() && params.description.trim() !== leadText
        ? `<div style="margin-top: 8px; font-size: 13px; color: #cbd5e1;">${escapeHtml(params.description.trim())}</div>`
        : '';

    const amountCardHtml = hasPositiveAmount
      ? `
              <!-- Amount Card -->
              <div style="background-color: #020617; border: 1px solid #1e293b; border-radius: 12px; padding: 24px; text-align: center; margin-bottom: 24px;">
                <div style="font-size: 12px; color: #94a3b8; font-weight: 600; text-transform: uppercase; letter-spacing: 0.5px;">${isSystem ? 'Referenced Amount' : 'Total Settled Amount'}</div>
                <div style="font-size: 38px; font-weight: 900; color: ${highlightColor}; margin: 8px 0;">${isCredit ? '+' : isDebit ? '-' : ''}${safeAmountStr} <span style="font-size: 16px; color: #64748b; font-weight: 600;">${safeCurrency}</span></div>
                <div style="display: inline-block; padding: 4px 10px; background-color: #1e293b; border-radius: 6px; font-size: 11px; color: #cbd5e1; font-family: monospace;">${safeStatusLabel}</div>
              </div>`
      : '';

    const messageCardHtml =
      isSystem || isSecurity || (isCredit && isGrantContext && dynamicBody)
        ? `
              <div style="background-color: #020617; border: 1px solid #1e293b; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px; font-size: 14px; line-height: 1.65; color: #e2e8f0;">
                ${safeLeadHtml}
                ${safeDescriptionHtml}
              </div>`
        : '';

    const counterpartyLabel = isCredit ? 'Sender' : 'Recipient';
    const counterpartyValue = isCredit ? safeSender : safeRecipient;

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeTitle} — Monvera</title>
</head>
<body style="margin: 0; padding: 0; background-color: #030712; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f9fafb;">
  <table width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color: #030712; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table width="100%" max-width="600" border="0" cellspacing="0" cellpadding="0" style="max-width: 560px; background-color: #0f172a; border-radius: 16px; border: 1px solid #1e293b; overflow: hidden; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.7);">
          <!-- Header -->
          <tr>
            <td style="padding: 32px 32px 24px 32px; background: linear-gradient(180deg, #1e293b 0%, #0f172a 100%); border-bottom: 1px solid #334155;">
              <table width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td>
                    <div style="font-size: 20px; font-weight: 900; letter-spacing: 2px; color: #ffffff;">MONVERA</div>
                    <div style="font-size: 11px; letter-spacing: 1px; color: #10b981; font-weight: 700; text-transform: uppercase;">Private Wealth &amp; Digital Banking</div>
                  </td>
                  <td align="right">
                    <span style="display: inline-block; padding: 6px 12px; background-color: rgba(16, 185, 129, 0.15); border: 1px solid #10b981; border-radius: 9999px; font-size: 11px; font-weight: 800; color: #34d399; letter-spacing: 0.5px;">${safeBadgeText}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding: 36px 32px 24px 32px;">
              <div style="font-size: 13px; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 1px;">${safeSectionLabel}</div>
              <h1 style="margin: 8px 0 24px 0; font-size: 26px; font-weight: 800; color: #ffffff;">${safeTitle}</h1>

              ${messageCardHtml}
              ${amountCardHtml}

              <!-- Transaction Meta Table -->
              <table width="100%" border="0" cellspacing="0" cellpadding="0" style="font-size: 14px; margin-bottom: 28px;">
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #94a3b8;">Reference Number</td>
                  <td align="right" style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #f1f5f9; font-weight: 700; font-family: monospace;">${safeRef}</td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #94a3b8;">${counterpartyLabel}</td>
                  <td align="right" style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #f1f5f9; font-weight: 600;">${counterpartyValue}</td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #94a3b8;">Beneficiary Account</td>
                  <td align="right" style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #f1f5f9; font-weight: 600;">${safeAccount}</td>
                </tr>
                <tr>
                  <td style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #94a3b8;">Timestamp</td>
                  <td align="right" style="padding: 10px 0; border-bottom: 1px solid #1e293b; color: #f1f5f9; font-weight: 600;">${safeDate}</td>
                </tr>
              </table>

              <!-- Security Box -->
              <div style="background-color: rgba(30, 41, 59, 0.5); border-left: 3px solid #10b981; padding: 14px 16px; border-radius: 4px; font-size: 12px; line-height: 1.6; color: #94a3b8;">
                <strong style="color: #f1f5f9;">Security Protection Notice:</strong> MONVERA Digital Banking will never contact you requesting your online banking password, debit card PIN, or two-factor authentication codes.
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 24px 32px 32px 32px; background-color: #0b0f19; border-top: 1px solid #1e293b; text-align: center; font-size: 11px; color: #64748b; line-height: 1.5;">
              <div>Monvera Global Banking Systems Inc. • 200 Park Avenue, New York, NY 10166</div>
              <div style="margin-top: 4px;">Automated transactional notice. Please do not reply directly to this message.</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
    `.trim();

    return { html, text: textFallback };
  }

  /**
   * Dispatch transactional email with deduplication and fail-safe behavior
   */
  public async sendTransactionalEmail(
    params: EmailDispatchParams,
    options?: {
      suppressionOptions?: SuppressionServiceOptions;
      sesClientOverride?: SesClientLike;
    }
  ): Promise<EmailDispatchResult> {
    if (process.env.DISABLE_OUTBOUND_NOTIFICATIONS === 'true') {
      return {
        success: true,
        delivered: false,
        status: 'SKIPPED',
        provider: 'disabled',
      };
    }

    const cleanEventKey = typeof params.eventKey === 'string' ? params.eventKey.trim() : '';
    const dedupeIdentity = cleanEventKey || params.referenceNumber || '';
    const dedupeKey = dedupeIdentity ? `${dedupeIdentity}_${params.type}_EMAIL_${params.to}` : '';
    if (dedupeIdentity && this.sentCache.has(dedupeKey)) {
      console.log(`[Email Service] Deduplication prevented duplicate email for identity: ${dedupeIdentity}`);
      return { success: true, delivered: false, status: 'DUPLICATE_IGNORED' };
    }

    if (!this.isValidEmail(params.to)) {
      console.warn(`[Email Service] Invalid email address: "${params.to}". Skipping email.`);
      return { success: true, delivered: false, status: 'INVALID_EMAIL', error: 'Invalid recipient email' };
    }

    // Universal pre-send suppression check executed before ANY provider (SES, Resend, or SendGrid)
    const suppression = await checkEmailSuppression(params.to, options?.suppressionOptions);
    if (suppression.status === 'UNAVAILABLE') {
      return {
        success: true,
        delivered: false,
        status: 'FAILED',
        error: suppression.error,
        provider: 'suppression',
      };
    }
    if (suppression.suppressed) {
      console.log('[Email Service] Suppressed recipient skipped prior to provider dispatch.');
      return {
        success: true,
        delivered: false,
        status: 'SUPPRESSED',
        provider: 'suppression',
      };
    }

    const { subject, html, text } = this.buildEmailContent(params);

    const explicitProvider = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const resendKey = process.env.RESEND_API_KEY;
    const sendgridKey = process.env.SENDGRID_API_KEY;
    const fromAddress = process.env.EMAIL_FROM || 'Monvera Digital Bank <notifications@monvera.com>';
    const requestTimeoutSignal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(10_000)
        : undefined;

    try {
      if (explicitProvider === 'ses') {
        // Explicit opt-in Amazon SES v2 dispatch (no automatic fallback to other providers)
        const sesResult = await sendEmailViaSes({
          from: fromAddress,
          to: params.to,
          subject,
          html,
          text,
          clientOverride: options?.sesClientOverride,
        });
        if (sesResult.delivered && sesResult.status === 'SENT' && dedupeIdentity) {
          this.sentCache.add(dedupeKey);
        }
        return sesResult;
      }

      if ((explicitProvider === 'resend' || !explicitProvider) && resendKey) {
        // Send via Resend REST API
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [params.to],
            subject,
            html,
            text,
          }),
          ...(requestTimeoutSignal ? { signal: requestTimeoutSignal } : {}),
        });

        if (res.ok) {
          const json: any = await res.json();
          if (dedupeIdentity) this.sentCache.add(dedupeKey);
          console.log(`[Email Service] Resend email dispatched to ${params.to}. ID: ${json.id}`);
          return { success: true, delivered: true, status: 'SENT', messageId: json.id, provider: 'resend' };
        } else {
          const errText = await res.text();
          console.error(`[Email Service] Resend API error: ${errText}`);
          return { success: true, delivered: false, status: 'FAILED', error: errText, provider: 'resend' };
        }
      } else if ((explicitProvider === 'sendgrid' || !explicitProvider) && sendgridKey) {
        // Send via SendGrid v3 API
        const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sendgridKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: params.to }] }],
            from: { email: fromAddress.match(/<(.+)>/)?.[1] || fromAddress, name: 'Monvera Digital Bank' },
            subject,
            content: [
              { type: 'text/plain', value: text },
              { type: 'text/html', value: html },
            ],
          }),
          ...(requestTimeoutSignal ? { signal: requestTimeoutSignal } : {}),
        });

        if (res.ok || res.status === 202) {
          if (dedupeIdentity) this.sentCache.add(dedupeKey);
          console.log(`[Email Service] SendGrid email sent to ${params.to}`);
          return { success: true, delivered: true, status: 'SENT', provider: 'sendgrid' };
        } else {
          const errText = await res.text();
          console.error(`[Email Service] SendGrid API error: ${errText}`);
          return { success: true, delivered: false, status: 'FAILED', error: errText, provider: 'sendgrid' };
        }
      } else {
        // Provider credentials not set in environment:
        // Do NOT cache UNCONFIGURED_PROVIDER in sentCache so future retries can recover when configured.
        console.log(`[Email Service - Staging/Ready] Transactional email skipped for ${params.to}: "${subject}" (RESEND_API_KEY / SENDGRID_API_KEY not configured in .env)`);
        return {
          success: true,
          delivered: false,
          status: 'UNCONFIGURED_PROVIDER',
          provider: 'none',
        };
      }
    } catch (err: any) {
      console.error('[Email Service] Internal delivery failure:', err?.message || err);
      // Ensure financial transactions are never compromised
      return { success: true, delivered: false, status: 'FAILED', error: err?.message };
    }
  }

  /**
   * Dispatch a pre-rendered branded HTML + plain-text email (such as password reset)
   * through the existing approved provider infrastructure (Amazon SES, Resend, or SendGrid)
   * with the same universal pre-send suppression check and zero duplicate credentials.
   * Never logs recipient addresses, URLs, or secrets.
   */
  public async sendBrandedEmail(
    params: BrandedEmailDispatchParams,
    options?: {
      suppressionOptions?: SuppressionServiceOptions;
      sesClientOverride?: SesClientLike;
    }
  ): Promise<EmailDispatchResult> {
    if (process.env.DISABLE_OUTBOUND_NOTIFICATIONS === 'true') {
      return {
        success: true,
        delivered: false,
        status: 'SKIPPED',
        provider: 'disabled',
      };
    }

    const to = String(params.to || '').trim();
    if (!this.isValidEmail(to)) {
      return {
        success: true,
        delivered: false,
        status: 'INVALID_EMAIL',
        error: 'Invalid recipient email',
      };
    }

    const suppression = await checkEmailSuppression(to, options?.suppressionOptions);
    if (suppression.status === 'UNAVAILABLE') {
      return {
        success: true,
        delivered: false,
        status: 'FAILED',
        error: suppression.error,
        provider: 'suppression',
      };
    }
    if (suppression.suppressed) {
      return {
        success: true,
        delivered: false,
        status: 'SUPPRESSED',
        provider: 'suppression',
      };
    }

    const explicitProvider = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
    const resendKey = process.env.RESEND_API_KEY;
    const sendgridKey = process.env.SENDGRID_API_KEY;
    const hasAwsCreds = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
    const fromAddress = String(params.from || '').trim() || process.env.EMAIL_FROM || 'MONVERA Digital Banking <support@monveradigitalbanking.space>';
    const requestTimeoutSignal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(10_000)
        : undefined;

    try {
      // Explicit EMAIL_PROVIDER=ses (no fallback), or SES credentials present with no other provider configured
      if (
        explicitProvider === 'ses' ||
        (!explicitProvider && !resendKey && !sendgridKey && hasAwsCreds)
      ) {
        return await sendEmailViaSes({
          from: fromAddress,
          to,
          subject: params.subject,
          html: params.html,
          text: params.text,
          clientOverride: options?.sesClientOverride,
        });
      }

      if ((explicitProvider === 'resend' || !explicitProvider) && resendKey) {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [to],
            subject: params.subject,
            html: params.html,
            text: params.text,
          }),
          ...(requestTimeoutSignal ? { signal: requestTimeoutSignal } : {}),
        });
        if (res.ok) {
          const json: any = await res.json();
          return { success: true, delivered: true, status: 'SENT', messageId: json.id, provider: 'resend' };
        }
        return { success: true, delivered: false, status: 'FAILED', error: `HTTP ${res.status}`, provider: 'resend' };
      }

      if ((explicitProvider === 'sendgrid' || !explicitProvider) && sendgridKey) {
        const res = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${sendgridKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            personalizations: [{ to: [{ email: to }] }],
            from: {
              email: fromAddress.match(/<(.+)>/)?.[1] || fromAddress,
              name: fromAddress.match(/^([^<]+)</)?.[1]?.trim() || 'MONVERA Digital Banking',
            },
            subject: params.subject,
            content: [
              { type: 'text/plain', value: params.text },
              { type: 'text/html', value: params.html },
            ],
          }),
          ...(requestTimeoutSignal ? { signal: requestTimeoutSignal } : {}),
        });
        if (res.ok || res.status === 202) {
          return { success: true, delivered: true, status: 'SENT', provider: 'sendgrid' };
        }
        return { success: true, delivered: false, status: 'FAILED', error: `HTTP ${res.status}`, provider: 'sendgrid' };
      }

      return {
        success: true,
        delivered: false,
        status: 'UNCONFIGURED_PROVIDER',
        provider: 'none',
      };
    } catch (err: any) {
      console.error('[Email Service] Branded email delivery failure:', err?.code || err?.name || 'unknown');
      return { success: true, delivered: false, status: 'FAILED', error: 'PROVIDER_ERROR' };
    }
  }
}

export const emailService = new EmailService();
