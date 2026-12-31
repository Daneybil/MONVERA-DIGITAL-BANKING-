// Monvera Digital Banking — Official Amazon SES v2 Outbound Email Client
// Uses @aws-sdk/client-sesv2 with lazy singleton initialization.
// Activated strictly when EMAIL_PROVIDER=ses. Never falls back to other providers.

import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';

export const DEFAULT_SES_REGION = 'eu-north-1';
export const DEFAULT_SES_CONFIGURATION_SET = 'my-first-configuration-set';
const SES_REQUEST_TIMEOUT_MS = 10_000;

export interface SesClientLike {
  send(command: SendEmailCommand, options?: { abortSignal?: AbortSignal }): Promise<{ MessageId?: string }>;
}

export interface SesSendInput {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  configurationSetName?: string;
  region?: string;
  clientOverride?: SesClientLike;
}

export interface SesSendOutcome {
  success: true;
  delivered: boolean;
  status: 'SENT' | 'FAILED';
  messageId?: string;
  provider: 'ses';
  error?: string;
}

let cachedClient: SESv2Client | null = null;
let cachedRegion: string | null = null;

function resolveSesRegion(override?: string): string {
  const raw = override !== undefined ? override : process.env.AWS_REGION;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || DEFAULT_SES_REGION;
}

function resolveConfigurationSetName(override?: string): string {
  const raw = override !== undefined ? override : process.env.SES_CONFIGURATION_SET;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || DEFAULT_SES_CONFIGURATION_SET;
}

function getOrCreateSesClient(region: string): SESv2Client {
  if (!cachedClient || cachedRegion !== region) {
    cachedClient = new SESv2Client({
      region,
      maxAttempts: 2,
    });
    cachedRegion = region;
  }
  return cachedClient;
}

function sanitizeSesErrorMessage(err: any): string {
  const raw = typeof err?.message === 'string' ? err.message : String(err || 'SES send failure');
  return raw
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim()
    .slice(0, 300);
}

/**
 * Dispatches a single transactional email via Amazon SES v2.
 * - Attaches the configured SES Configuration Set (`my-first-configuration-set` by default).
 * - Never logs plaintext recipient email addresses.
 * - Never throws and never triggers automatic fallback to another email provider.
 */
export async function sendEmailViaSes(input: SesSendInput): Promise<SesSendOutcome> {
  const region = resolveSesRegion(input.region);
  const configurationSetName = resolveConfigurationSetName(input.configurationSetName);

  const client: SesClientLike = input.clientOverride || getOrCreateSesClient(region);
  const abortSignal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(SES_REQUEST_TIMEOUT_MS)
      : undefined;

  const command = new SendEmailCommand({
    FromEmailAddress: input.from,
    Destination: {
      ToAddresses: [input.to],
    },
    ConfigurationSetName: configurationSetName,
    Content: {
      Simple: {
        Subject: {
          Data: input.subject,
          Charset: 'UTF-8',
        },
        Body: {
          Html: {
            Data: input.html,
            Charset: 'UTF-8',
          },
          Text: {
            Data: input.text,
            Charset: 'UTF-8',
          },
        },
      },
    },
  });

  try {
    const response = await client.send(command, abortSignal ? { abortSignal } : undefined);
    const messageId = typeof response?.MessageId === 'string' ? response.MessageId.trim() : '';
    if (!messageId) {
      return {
        success: true,
        delivered: false,
        status: 'FAILED',
        provider: 'ses',
        error: 'SES response did not include a MessageId.',
      };
    }

    console.log(`[Email Service] Amazon SES email dispatched (${region}, configSet=${configurationSetName}). ID: ${messageId}`);
    return {
      success: true,
      delivered: true,
      status: 'SENT',
      messageId,
      provider: 'ses',
    };
  } catch (err: any) {
    const safeError = sanitizeSesErrorMessage(err);
    console.error(`[Email Service] Amazon SES delivery error (${region}): ${safeError}`);
    return {
      success: true,
      delivered: false,
      status: 'FAILED',
      provider: 'ses',
      error: safeError,
    };
  }
}

/**
 * Resets cached client singleton (intended strictly for unit tests).
 */
export function resetSesClientCacheForTests(): void {
  cachedClient = null;
  cachedRegion = null;
}
