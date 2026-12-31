// Monvera Digital Banking — Amazon SNS Inbound Webhook Router (Option 1: Railway Express)
// Strictly separates SNS SubscriptionConfirmation / UnsubscribeConfirmation control messages
// from SES Notification email events. Fails closed on every security check.

import express, { Request, Response, Router } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import { getClientIpAddress } from './securityMiddleware';
import {
  confirmSnsSubscriptionUrl,
  verifySnsEnvelope,
  type VerifySnsEnvelopeOptions,
} from './services/snsSignatureVerifier';
import {
  processSesEventNotification,
  type ProcessSesEventOptions,
} from './services/sesEventService';

const MAX_SNS_BODY_BYTES = 256 * 1024;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_PER_IP_MAX = 120;
const RATE_LIMIT_GLOBAL_MAX = 600;
const RATE_LIMIT_MAX_BUCKETS = 2_000;

export interface SesWebhookRouterOptions {
  allowedTopicArn?: string;
  allowedRegion?: string;
  autoConfirmSubscription?: boolean;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  bypassCertCache?: boolean;
  firestore?: Firestore | null;
  isAdminConfigured?: () => boolean;
  saltOverride?: string;
  rateLimitPerIpMax?: number;
  rateLimitGlobalMax?: number;
}

class SlidingWindowRateLimiter {
  private buckets = new Map<string, number[]>();
  private globalTimestamps: number[] = [];

  constructor(
    private windowMs: number,
    private perIpMax: number,
    private globalMax: number
  ) {}

  public allow(ip: string, nowMs: number): boolean {
    const cutoff = nowMs - this.windowMs;
    this.globalTimestamps = this.globalTimestamps.filter((ts) => ts > cutoff);
    if (this.globalTimestamps.length >= this.globalMax) {
      return false;
    }

    const key = ip || 'unknown';
    let entries = (this.buckets.get(key) || []).filter((ts) => ts > cutoff);
    if (entries.length >= this.perIpMax) {
      this.buckets.set(key, entries);
      return false;
    }

    if (!this.buckets.has(key) && this.buckets.size >= RATE_LIMIT_MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey) this.buckets.delete(oldestKey);
    }

    entries.push(nowMs);
    this.buckets.set(key, entries);
    this.globalTimestamps.push(nowMs);
    return true;
  }
}

/**
 * Route-scoped text parser mounted BEFORE global `express.json()` in `server.ts`.
 * Amazon SNS sends JSON payloads with `Content-Type: text/plain; charset=UTF-8`.
 */
export const sesSnsTextBodyParser = express.text({
  type: ['text/plain', 'application/json'],
  limit: MAX_SNS_BODY_BYTES,
});

function parseRawSnsEnvelope(body: unknown): { ok: true; envelope: unknown } | { ok: false } {
  if (typeof body === 'string') {
    const trimmed = body.trim();
    if (!trimmed) return { ok: false };
    try {
      return { ok: true, envelope: JSON.parse(trimmed) };
    } catch {
      return { ok: false };
    }
  }
  if (Buffer.isBuffer(body)) {
    const trimmed = body.toString('utf8').trim();
    if (!trimmed) return { ok: false };
    try {
      return { ok: true, envelope: JSON.parse(trimmed) };
    } catch {
      return { ok: false };
    }
  }
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    return { ok: true, envelope: body };
  }
  return { ok: false };
}

export function createSesWebhookRouter(options: SesWebhookRouterOptions = {}): Router {
  const router = Router();
  const limiter = new SlidingWindowRateLimiter(
    RATE_LIMIT_WINDOW_MS,
    options.rateLimitPerIpMax ?? RATE_LIMIT_PER_IP_MAX,
    options.rateLimitGlobalMax ?? RATE_LIMIT_GLOBAL_MAX
  );

  router.post('/ses-sns', async (req: Request, res: Response) => {
    const nowMs = options.nowMs ? options.nowMs() : Date.now();
    const clientIp = getClientIpAddress(req);
    if (!limiter.allow(clientIp, nowMs)) {
      return res.status(429).json({
        success: false,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        error: 'Too many SNS webhook requests.',
      });
    }

    const headerMsgType = req.headers['x-amz-sns-message-type'];
    if (typeof headerMsgType !== 'string' || !headerMsgType.trim()) {
      return res.status(400).json({
        success: false,
        errorCode: 'MISSING_SNS_MESSAGE_TYPE',
        error: 'Missing x-amz-sns-message-type header.',
      });
    }

    const parsedEnvelope = parseRawSnsEnvelope(req.body);
    if (!parsedEnvelope.ok) {
      return res.status(400).json({
        success: false,
        errorCode: 'MALFORMED_SNS_ENVELOPE',
        error: 'SNS request body must be valid JSON.',
      });
    }

    const verifyOpts: VerifySnsEnvelopeOptions = {
      headerMessageType: headerMsgType,
      allowedTopicArn: options.allowedTopicArn,
      allowedRegion: options.allowedRegion,
      fetchImpl: options.fetchImpl,
      nowMs,
      bypassCertCache: options.bypassCertCache,
    };

    const verified = await verifySnsEnvelope(parsedEnvelope.envelope, verifyOpts);
    if (verified.valid === false) {
      const failed = verified as { valid: false; httpStatus: 400 | 401 | 403; errorCode: string; error: string };
      return res.status(failed.httpStatus).json({
        success: false,
        errorCode: failed.errorCode,
        error: failed.error,
      });
    }

    const { envelope } = verified;

    // 1. SNS Control Message: SubscriptionConfirmation (never passed to SES event processor)
    if (envelope.Type === 'SubscriptionConfirmation') {
      const autoConfirm =
        options.autoConfirmSubscription !== undefined
          ? options.autoConfirmSubscription
          : process.env.SNS_AUTO_CONFIRM_SUBSCRIPTION === 'true';

      if (!autoConfirm) {
        console.log(
          `[SNS Webhook] Verified SubscriptionConfirmation received for topic=${envelope.TopicArn} messageId=${envelope.MessageId}; auto-confirm disabled.`
        );
        return res.status(200).json({
          success: true,
          messageType: 'SubscriptionConfirmation',
          confirmed: false,
        });
      }

      const confirmRes = await confirmSnsSubscriptionUrl(envelope.SubscribeURL || '', {
        allowedRegion: options.allowedRegion,
        fetchImpl: options.fetchImpl,
      });
      if (!confirmRes.confirmed) {
        console.error(
          `[SNS Webhook] SubscriptionConfirmation failed for messageId=${envelope.MessageId}: ${confirmRes.error}`
        );
        return res.status(502).json({
          success: false,
          errorCode: 'SNS_CONFIRMATION_FAILED',
          error: confirmRes.error || 'Subscription confirmation failed.',
        });
      }

      console.log(
        `[SNS Webhook] Subscription confirmed for topic=${envelope.TopicArn} messageId=${envelope.MessageId}.`
      );
      return res.status(200).json({
        success: true,
        messageType: 'SubscriptionConfirmation',
        confirmed: true,
      });
    }

    // 2. SNS Control Message: UnsubscribeConfirmation (log warning, never auto-resubscribe, never store as SES event)
    if (envelope.Type === 'UnsubscribeConfirmation') {
      console.warn(
        `[SNS Webhook] Verified UnsubscribeConfirmation received for topic=${envelope.TopicArn} messageId=${envelope.MessageId}. Automatic resubscription is disabled.`
      );
      return res.status(200).json({
        success: true,
        messageType: 'UnsubscribeConfirmation',
        resubscribed: false,
      });
    }

    // 3. SNS Notification containing an Amazon SES event JSON payload
    let innerPayload: unknown;
    try {
      innerPayload = JSON.parse(envelope.Message);
    } catch {
      return res.status(400).json({
        success: false,
        errorCode: 'MALFORMED_SES_EVENT',
        error: 'SNS Notification Message is not valid JSON.',
      });
    }

    const processOpts: ProcessSesEventOptions = {
      ...('firestore' in options ? { firestore: options.firestore } : {}),
      ...(options.isAdminConfigured ? { isAdminConfigured: options.isAdminConfigured } : {}),
      ...(options.saltOverride !== undefined ? { saltOverride: options.saltOverride } : {}),
    };

    const result = await processSesEventNotification(
      envelope.MessageId,
      innerPayload,
      processOpts
    );

    if (result.ok === false) {
      const failed = result as { ok: false; httpStatus: 400 | 503; errorCode: string; error: string };
      return res.status(failed.httpStatus).json({
        success: false,
        errorCode: failed.errorCode,
        error: failed.error,
      });
    }

    return res.status(200).json({
      success: true,
      messageType: 'Notification',
      eventType: result.eventType,
      sesMessageId: result.sesMessageId,
      createdCount: result.createdCount,
      duplicateCount: result.duplicateCount,
      suppressedCount: result.suppressedCount,
      preferenceUpdatesCount: result.preferenceUpdatesCount,
    });
  });

  return router;
}
