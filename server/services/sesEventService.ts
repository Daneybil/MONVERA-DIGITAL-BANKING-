// Monvera Digital Banking — Atomic & Idempotent Amazon SES Event Processor
// Supports all 10 SES event categories: Send, Delivery, Bounce, Complaint, Reject,
// DeliveryDelay, Open, Click, Rendering Failure, and Subscription.
// Never processes SNS SubscriptionConfirmation or UnsubscribeConfirmation control messages.

import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, isFirebaseAdminConfigured } from '../firebaseAdmin';
import {
  EMAIL_DELIVERY_EVENTS_COLLECTION,
  EMAIL_MESSAGE_INDEX_COLLECTION,
  EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION,
  EMAIL_SUPPRESSIONS_COLLECTION,
  SUPPRESSION_CHECK_UNAVAILABLE_ERROR,
  computeEmailMessageIndexId,
  computeEmailSuppressionHash,
  resolveEmailSuppressionHashSalt,
  type EmailSubscriptionPreferenceRecord,
  type EmailSuppressionRecord,
  type EmailTopicPreferencesSnapshot,
} from './emailSuppressionService';

export type SesEventCategory =
  | 'Send'
  | 'Delivery'
  | 'Bounce'
  | 'Complaint'
  | 'Reject'
  | 'DeliveryDelay'
  | 'Open'
  | 'Click'
  | 'Rendering Failure'
  | 'Subscription';

const SUPPORTED_SES_EVENT_TYPES = new Map<string, SesEventCategory>([
  ['send', 'Send'],
  ['delivery', 'Delivery'],
  ['bounce', 'Bounce'],
  ['complaint', 'Complaint'],
  ['reject', 'Reject'],
  ['deliverydelay', 'DeliveryDelay'],
  ['open', 'Open'],
  ['click', 'Click'],
  ['rendering failure', 'Rendering Failure'],
  ['renderingfailure', 'Rendering Failure'],
  ['subscription', 'Subscription'],
]);

const MAX_RECIPIENTS_PER_EVENT = 25;

export interface ProcessSesEventOptions {
  firestore?: Firestore | null;
  isAdminConfigured?: () => boolean;
  saltOverride?: string;
  nowIso?: string;
}

export interface ProcessSesEventResult {
  ok: true;
  eventType: SesEventCategory;
  sesMessageId: string;
  createdCount: number;
  duplicateCount: number;
  suppressedCount: number;
  preferenceUpdatesCount: number;
}

export interface ProcessSesEventError {
  ok: false;
  httpStatus: 400 | 503;
  errorCode: string;
  error: string;
}

function sanitizeEventText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Strips query strings and fragments from click links to prevent leaking tokens or PII.
 */
function sanitizeClickLink(rawLink: unknown): { sanitizedLink?: string; linkHash?: string } {
  if (typeof rawLink !== 'string') return {};
  const trimmed = rawLink.trim();
  if (!trimmed) return {};
  const linkHash = crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex');
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return {
        sanitizedLink: `${parsed.origin}${parsed.pathname}`.slice(0, 240),
        linkHash,
      };
    }
  } catch {
    // Fall through to hash-only representation for non-URL values
  }
  return { linkHash };
}

function normalizeTopicPreferences(raw: unknown): EmailTopicPreferencesSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const unsubscribeAll = obj.unsubscribeAll === true;
  const rawList = Array.isArray(obj.topicSubscriptionStatus) ? obj.topicSubscriptionStatus : [];
  const topicSubscriptionStatus = rawList
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .slice(0, 50)
    .map((entry) => ({
      topicName: sanitizeEventText(entry.topicName, 120),
      subscriptionStatus: sanitizeEventText(entry.subscriptionStatus, 40),
    }))
    .filter((entry) => Boolean(entry.topicName));

  return {
    unsubscribeAll,
    topicSubscriptionStatus,
  };
}

function computeEventDocId(
  snsMessageId: string,
  sesMessageId: string,
  eventType: SesEventCategory,
  recipientKey: string
): string {
  return crypto
    .createHash('sha256')
    .update(`${snsMessageId}::${sesMessageId}::${eventType}::${recipientKey}`, 'utf8')
    .digest('hex');
}

function normalizeEventType(payload: Record<string, unknown>): SesEventCategory | null {
  const raw =
    typeof payload.eventType === 'string' && payload.eventType.trim()
      ? payload.eventType
      : typeof payload.notificationType === 'string'
        ? payload.notificationType
        : '';
  const key = raw.trim().toLowerCase();
  return SUPPORTED_SES_EVENT_TYPES.get(key) || null;
}

function extractUniqueStrings(list: unknown, maxItems: number): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const dedupeKey = trimmed.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function resolveFirestore(options?: ProcessSesEventOptions): Firestore | null {
  if (options && 'firestore' in options) {
    return options.firestore || null;
  }
  const configured = options?.isAdminConfigured
    ? options.isAdminConfigured()
    : isFirebaseAdminConfigured();
  return configured ? adminFirestore : null;
}

interface PreparedRecipientOperation {
  eventDocId: string;
  recipientHash?: string;
  eventRecord: Record<string, unknown>;
  suppressionWrite?: {
    emailHash: string;
    reason: 'HARD_BOUNCE' | 'COMPLAINT';
    bounceSubType?: string;
    complaintFeedbackType?: string;
    complaintSubType?: string;
    diagnosticCodeSanitized?: string;
  };
  preferenceWrite?: {
    emailHash: string;
    record: Omit<EmailSubscriptionPreferenceRecord, 'updatedAt'>;
  };
}

/**
 * Parses and atomically records an Amazon SES event delivered inside a verified SNS Notification.
 *
 * Atomicity guarantees:
 * - For Bounce (Permanent), Complaint, and SES Subscription events, event idempotency
 *   (`email_delivery_events/{eventDocId}`), the corresponding suppression/preference write,
 *   and correlated `notification_dispatch_logs` metadata execute inside a single
 *   Firestore transaction (all reads before all writes).
 * - If `EMAIL_SUPPRESSION_HASH_SALT` is missing/invalid when hashing is required, or if
 *   Firestore fails transiently, NO partial record is committed and HTTP 503 is returned
 *   so Amazon SNS retries cleanly.
 */
export async function processSesEventNotification(
  snsMessageId: string,
  rawPayload: unknown,
  options: ProcessSesEventOptions = {}
): Promise<ProcessSesEventResult | ProcessSesEventError> {
  if (!snsMessageId || typeof snsMessageId !== 'string' || !snsMessageId.trim()) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'SNS MessageId is required.',
    };
  }

  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'SES event payload must be a JSON object.',
    };
  }

  const payload = rawPayload as Record<string, unknown>;
  const eventType = normalizeEventType(payload);
  if (!eventType) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'UNSUPPORTED_SES_EVENT_TYPE',
      error: 'Unsupported or missing SES eventType.',
    };
  }

  const mail = payload.mail;
  if (!mail || typeof mail !== 'object' || Array.isArray(mail)) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'SES event payload is missing mail metadata.',
    };
  }
  const mailObj = mail as Record<string, unknown>;
  const sesMessageId = typeof mailObj.messageId === 'string' ? mailObj.messageId.trim() : '';
  if (!sesMessageId) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'SES event mail.messageId is required.',
    };
  }

  const fs = resolveFirestore(options);
  if (!fs) {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'FIRESTORE_UNAVAILABLE',
      error: 'Firestore backend is unavailable to persist SES event.',
    };
  }

  const nowIso = options.nowIso || new Date().toISOString();
  const mailTimestamp = typeof mailObj.timestamp === 'string' ? mailObj.timestamp : undefined;
  const destinations = extractUniqueStrings(mailObj.destination, MAX_RECIPIENTS_PER_EVENT);

  // Determine whether this event strictly requires the stable suppression salt.
  const bounceObj =
    payload.bounce && typeof payload.bounce === 'object' && !Array.isArray(payload.bounce)
      ? (payload.bounce as Record<string, unknown>)
      : null;
  const complaintObj =
    payload.complaint && typeof payload.complaint === 'object' && !Array.isArray(payload.complaint)
      ? (payload.complaint as Record<string, unknown>)
      : null;
  const deliveryObj =
    payload.delivery && typeof payload.delivery === 'object' && !Array.isArray(payload.delivery)
      ? (payload.delivery as Record<string, unknown>)
      : null;
  const rejectObj =
    payload.reject && typeof payload.reject === 'object' && !Array.isArray(payload.reject)
      ? (payload.reject as Record<string, unknown>)
      : null;
  const delayObj =
    payload.deliveryDelay &&
    typeof payload.deliveryDelay === 'object' &&
    !Array.isArray(payload.deliveryDelay)
      ? (payload.deliveryDelay as Record<string, unknown>)
      : null;
  const openObj =
    payload.open && typeof payload.open === 'object' && !Array.isArray(payload.open)
      ? (payload.open as Record<string, unknown>)
      : null;
  const clickObj =
    payload.click && typeof payload.click === 'object' && !Array.isArray(payload.click)
      ? (payload.click as Record<string, unknown>)
      : null;
  const failureObj =
    payload.failure && typeof payload.failure === 'object' && !Array.isArray(payload.failure)
      ? (payload.failure as Record<string, unknown>)
      : null;
  const subscriptionObj =
    payload.subscription &&
    typeof payload.subscription === 'object' &&
    !Array.isArray(payload.subscription)
      ? (payload.subscription as Record<string, unknown>)
      : null;

  const isPermanentBounce =
    eventType === 'Bounce' &&
    String(bounceObj?.bounceType || '').trim().toLowerCase() === 'permanent';

  const requiresSalt =
    isPermanentBounce || eventType === 'Complaint' || eventType === 'Subscription';

  const saltResolution = resolveEmailSuppressionHashSalt(options.saltOverride);
  if (requiresSalt && !saltResolution.ok) {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: SUPPRESSION_CHECK_UNAVAILABLE_ERROR,
      error: 'Email suppression salt is unavailable; event deferred for retry.',
    };
  }

  const hashRecipientIfPossible = (email: string): string | undefined => {
    if (!saltResolution.ok) return undefined;
    try {
      return computeEmailSuppressionHash(email, saltResolution.salt);
    } catch {
      return undefined;
    }
  };

  const hashRecipientRequired = (email: string): string => {
    return computeEmailSuppressionHash(email, options.saltOverride);
  };

  // Validate required category-specific payload shapes BEFORE touching Firestore.
  if (eventType === 'Bounce' && !bounceObj) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'Bounce event is missing bounce object.',
    };
  }
  if (eventType === 'Complaint' && !complaintObj) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'Complaint event is missing complaint object.',
    };
  }
  if (eventType === 'Subscription' && !subscriptionObj) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'SES Subscription event is missing subscription object.',
    };
  }
  if (eventType === 'Rendering Failure' && !failureObj) {
    return {
      ok: false,
      httpStatus: 400,
      errorCode: 'MALFORMED_SES_EVENT',
      error: 'Rendering Failure event is missing failure object.',
    };
  }

  const operations: PreparedRecipientOperation[] = [];
  let dispatchDeliveryStatus: string | undefined;
  let dispatchEventTimestamp: string | undefined = mailTimestamp || nowIso;

  const baseEventFields = {
    snsMessageId,
    sesMessageId,
    eventType,
    mailTimestamp: mailTimestamp || null,
    processedAt: nowIso,
  };

  if (eventType === 'Send') {
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'SEND',
      },
    });
  } else if (eventType === 'Delivery') {
    const processingTimeMillis =
      typeof deliveryObj?.processingTimeMillis === 'number' &&
      Number.isFinite(deliveryObj.processingTimeMillis)
        ? deliveryObj.processingTimeMillis
        : undefined;
    dispatchDeliveryStatus = 'DELIVERED';
    dispatchEventTimestamp =
      typeof deliveryObj?.timestamp === 'string' ? deliveryObj.timestamp : dispatchEventTimestamp;
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'DELIVERY',
        eventTimestamp: dispatchEventTimestamp,
        ...(processingTimeMillis !== undefined ? { processingTimeMillis } : {}),
        ...(deliveryObj?.smtpResponse
          ? { smtpResponse: sanitizeEventText(deliveryObj.smtpResponse, 240) }
          : {}),
      },
    });
  } else if (eventType === 'Bounce') {
    const bounceType = sanitizeEventText(bounceObj?.bounceType, 40) || 'Undetermined';
    const bounceSubType = sanitizeEventText(bounceObj?.bounceSubType, 60) || undefined;
    const isHard = bounceType.toLowerCase() === 'permanent';
    dispatchDeliveryStatus = isHard ? 'BOUNCED_PERMANENT' : 'BOUNCED_TRANSIENT';
    dispatchEventTimestamp =
      typeof bounceObj?.timestamp === 'string' ? bounceObj.timestamp : dispatchEventTimestamp;

    const bouncedRecipientsRaw = Array.isArray(bounceObj?.bouncedRecipients)
      ? bounceObj!.bouncedRecipients.slice(0, MAX_RECIPIENTS_PER_EVENT)
      : [];

    if (isHard && bouncedRecipientsRaw.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'MALFORMED_SES_EVENT',
        error: 'Permanent Bounce event has no bouncedRecipients.',
      };
    }

    if (bouncedRecipientsRaw.length === 0) {
      operations.push({
        eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
        eventRecord: {
          ...baseEventFields,
          category: 'BOUNCE',
          bounceType,
          ...(bounceSubType ? { bounceSubType } : {}),
          suppressed: false,
          eventTimestamp: dispatchEventTimestamp,
        },
      });
    } else {
      for (let i = 0; i < bouncedRecipientsRaw.length; i++) {
        const entry = bouncedRecipientsRaw[i];
        const recObj =
          entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
        const emailAddr = typeof recObj.emailAddress === 'string' ? recObj.emailAddress.trim() : '';
        if (!emailAddr) {
          if (isHard) {
            return {
              ok: false,
              httpStatus: 400,
              errorCode: 'MALFORMED_SES_EVENT',
              error: 'Permanent Bounce recipient entry is missing emailAddress.',
            };
          }
          continue;
        }
        const emailHash = isHard
          ? hashRecipientRequired(emailAddr)
          : hashRecipientIfPossible(emailAddr);
        const recipientKey = emailHash || crypto.createHash('sha256').update(emailAddr.toLowerCase()).digest('hex');
        const diagnosticCodeSanitized = recObj.diagnosticCode
          ? sanitizeEventText(recObj.diagnosticCode, 240)
          : undefined;
        const statusCode = recObj.status ? sanitizeEventText(recObj.status, 32) : undefined;
        const eventDocId = computeEventDocId(snsMessageId, sesMessageId, eventType, recipientKey);

        operations.push({
          eventDocId,
          ...(emailHash ? { recipientHash: emailHash } : {}),
          eventRecord: {
            ...baseEventFields,
            category: 'BOUNCE',
            bounceType,
            ...(bounceSubType ? { bounceSubType } : {}),
            ...(statusCode ? { statusCode } : {}),
            ...(diagnosticCodeSanitized ? { diagnosticCodeSanitized } : {}),
            ...(emailHash ? { recipientHash: emailHash } : {}),
            suppressed: isHard,
            eventTimestamp: dispatchEventTimestamp,
          },
          ...(isHard && emailHash
            ? {
                suppressionWrite: {
                  emailHash,
                  reason: 'HARD_BOUNCE',
                  ...(bounceSubType ? { bounceSubType } : {}),
                  ...(diagnosticCodeSanitized ? { diagnosticCodeSanitized } : {}),
                },
              }
            : {}),
        });
      }
    }
  } else if (eventType === 'Complaint') {
    const complaintFeedbackType = complaintObj?.complaintFeedbackType
      ? sanitizeEventText(complaintObj.complaintFeedbackType, 60)
      : undefined;
    const complaintSubType = complaintObj?.complaintSubType
      ? sanitizeEventText(complaintObj.complaintSubType, 60)
      : undefined;
    dispatchDeliveryStatus = 'COMPLAINED';
    dispatchEventTimestamp =
      typeof complaintObj?.timestamp === 'string' ? complaintObj.timestamp : dispatchEventTimestamp;

    const complainedRecipientsRaw = Array.isArray(complaintObj?.complainedRecipients)
      ? complaintObj!.complainedRecipients.slice(0, MAX_RECIPIENTS_PER_EVENT)
      : [];

    if (complainedRecipientsRaw.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'MALFORMED_SES_EVENT',
        error: 'Complaint event has no complainedRecipients.',
      };
    }

    for (const entry of complainedRecipientsRaw) {
      const recObj = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      const emailAddr = typeof recObj.emailAddress === 'string' ? recObj.emailAddress.trim() : '';
      if (!emailAddr) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'MALFORMED_SES_EVENT',
          error: 'Complaint recipient entry is missing emailAddress.',
        };
      }
      const emailHash = hashRecipientRequired(emailAddr);
      const eventDocId = computeEventDocId(snsMessageId, sesMessageId, eventType, emailHash);

      operations.push({
        eventDocId,
        recipientHash: emailHash,
        eventRecord: {
          ...baseEventFields,
          category: 'COMPLAINT',
          ...(complaintFeedbackType ? { complaintFeedbackType } : {}),
          ...(complaintSubType ? { complaintSubType } : {}),
          recipientHash: emailHash,
          suppressed: true,
          eventTimestamp: dispatchEventTimestamp,
        },
        suppressionWrite: {
          emailHash,
          reason: 'COMPLAINT',
          ...(complaintFeedbackType ? { complaintFeedbackType } : {}),
          ...(complaintSubType ? { complaintSubType } : {}),
        },
      });
    }
  } else if (eventType === 'Reject') {
    dispatchDeliveryStatus = 'REJECTED';
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'REJECT',
        ...(rejectObj?.reason ? { reason: sanitizeEventText(rejectObj.reason, 240) } : {}),
        suppressed: false,
      },
    });
  } else if (eventType === 'DeliveryDelay') {
    const delayType = delayObj?.delayType ? sanitizeEventText(delayObj.delayType, 60) : undefined;
    const expirationTime =
      typeof delayObj?.expirationTime === 'string' ? delayObj.expirationTime : undefined;
    dispatchDeliveryStatus = 'DELAYED';
    dispatchEventTimestamp =
      typeof delayObj?.timestamp === 'string' ? delayObj.timestamp : dispatchEventTimestamp;

    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'DELIVERY_DELAY',
        ...(delayType ? { delayType } : {}),
        ...(expirationTime ? { expirationTime } : {}),
        suppressed: false,
        temporaryDelay: true,
        eventTimestamp: dispatchEventTimestamp,
      },
    });
  } else if (eventType === 'Open') {
    // Store timestamp/counter metadata only — omit raw client IP and full user-agent PII.
    dispatchEventTimestamp =
      typeof openObj?.timestamp === 'string' ? openObj.timestamp : dispatchEventTimestamp;
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'OPEN',
        eventTimestamp: dispatchEventTimestamp,
      },
    });
  } else if (eventType === 'Click') {
    // Strip query parameters and fragments; omit raw client IP and full user-agent PII.
    dispatchEventTimestamp =
      typeof clickObj?.timestamp === 'string' ? clickObj.timestamp : dispatchEventTimestamp;
    const { sanitizedLink, linkHash } = sanitizeClickLink(clickObj?.link);
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'CLICK',
        eventTimestamp: dispatchEventTimestamp,
        ...(sanitizedLink ? { sanitizedLink } : {}),
        ...(linkHash ? { linkHash } : {}),
      },
    });
  } else if (eventType === 'Rendering Failure') {
    const templateName = sanitizeEventText(failureObj?.templateName, 120) || 'unknown';
    const errorMessage = sanitizeEventText(failureObj?.errorMessage, 320) || 'Template rendering failed';
    dispatchDeliveryStatus = 'RENDERING_FAILED';
    console.error(
      `[SES Event] Rendering Failure for messageId=${sesMessageId} template=${templateName}: ${errorMessage}`
    );
    operations.push({
      eventDocId: computeEventDocId(snsMessageId, sesMessageId, eventType, 'event'),
      eventRecord: {
        ...baseEventFields,
        category: 'RENDERING_FAILURE',
        templateName,
        errorMessage,
        suppressed: false,
      },
    });
  } else if (eventType === 'Subscription') {
    if (destinations.length === 0) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'MALFORMED_SES_EVENT',
        error: 'SES Subscription event has no mail.destination recipients.',
      };
    }

    const contactListName = subscriptionObj?.contactListName
      ? sanitizeEventText(subscriptionObj.contactListName, 120)
      : undefined;
    const source = subscriptionObj?.source
      ? sanitizeEventText(subscriptionObj.source, 80)
      : undefined;
    const eventTimestamp =
      typeof subscriptionObj?.timestamp === 'string' ? subscriptionObj.timestamp : nowIso;
    const newTopicPreferences = normalizeTopicPreferences(subscriptionObj?.newTopicPreferences);
    const oldTopicPreferences = normalizeTopicPreferences(subscriptionObj?.oldTopicPreferences);
    dispatchEventTimestamp = eventTimestamp;

    for (const destEmail of destinations) {
      const emailHash = hashRecipientRequired(destEmail);
      const eventDocId = computeEventDocId(snsMessageId, sesMessageId, eventType, emailHash);

      operations.push({
        eventDocId,
        recipientHash: emailHash,
        eventRecord: {
          ...baseEventFields,
          category: 'SUBSCRIPTION',
          recipientHash: emailHash,
          ...(contactListName ? { contactListName } : {}),
          ...(source ? { source } : {}),
          ...(newTopicPreferences ? { newTopicPreferences } : {}),
          ...(oldTopicPreferences ? { oldTopicPreferences } : {}),
          eventTimestamp,
          suppressed: false,
        },
        preferenceWrite: {
          emailHash,
          record: {
            emailHash,
            ...(contactListName ? { contactListName } : {}),
            ...(source ? { source } : {}),
            eventTimestamp,
            ...(newTopicPreferences ? { newTopicPreferences } : {}),
            ...(oldTopicPreferences ? { oldTopicPreferences } : {}),
            sesMessageId,
            sourceEventId: eventDocId,
          },
        },
      });
    }
  }

  if (operations.length === 0) {
    return {
      ok: true,
      eventType,
      sesMessageId,
      createdCount: 0,
      duplicateCount: 0,
      suppressedCount: 0,
      preferenceUpdatesCount: 0,
    };
  }

  const msgIndexDocId = computeEmailMessageIndexId('ses', sesMessageId);
  const msgIndexRef = fs.collection(EMAIL_MESSAGE_INDEX_COLLECTION).doc(msgIndexDocId);

  try {
    const txOutcome = await fs.runTransaction(async (tx) => {
      // ALL READS STRICTLY BEFORE ALL WRITES
      const eventRefs = operations.map((op) =>
        fs.collection(EMAIL_DELIVERY_EVENTS_COLLECTION).doc(op.eventDocId)
      );
      const eventSnaps = await Promise.all(eventRefs.map((ref) => tx.get(ref)));

      const msgIndexSnap = await tx.get(msgIndexRef);
      const dispatchLogId = msgIndexSnap.exists
        ? String(msgIndexSnap.data()?.dispatchLogId || '').trim()
        : '';
      const dispatchLogRef = dispatchLogId
        ? fs.collection('notification_dispatch_logs').doc(dispatchLogId)
        : null;
      const dispatchLogSnap = dispatchLogRef ? await tx.get(dispatchLogRef) : null;

      // Read existing suppression documents for new non-duplicate permanent bounce / complaint ops.
      const suppressionSnapshots = new Map<string, FirebaseFirestore.DocumentSnapshot>();
      for (let i = 0; i < operations.length; i++) {
        if (eventSnaps[i].exists) continue;
        const sw = operations[i].suppressionWrite;
        if (sw && !suppressionSnapshots.has(sw.emailHash)) {
          const ref = fs.collection(EMAIL_SUPPRESSIONS_COLLECTION).doc(sw.emailHash);
          suppressionSnapshots.set(sw.emailHash, await tx.get(ref));
        }
      }

      // Compute which operations are genuinely new.
      let createdCount = 0;
      let duplicateCount = 0;
      let suppressedCount = 0;
      let preferenceUpdatesCount = 0;

      for (let i = 0; i < operations.length; i++) {
        const op = operations[i];
        const snap = eventSnaps[i];
        if (snap.exists) {
          duplicateCount++;
          continue;
        }

        createdCount++;
        tx.set(eventRefs[i], op.eventRecord);

        if (op.suppressionWrite) {
          const sw = op.suppressionWrite;
          const supRef = fs.collection(EMAIL_SUPPRESSIONS_COLLECTION).doc(sw.emailHash);
          const existingSnap = suppressionSnapshots.get(sw.emailHash);
          const existingData = existingSnap?.exists ? existingSnap.data() || {} : {};
          const existingReason = existingData.reason as string | undefined;
          // Never downgrade a COMPLAINT suppression to a HARD_BOUNCE.
          const resolvedReason: 'HARD_BOUNCE' | 'COMPLAINT' =
            existingReason === 'COMPLAINT' || sw.reason === 'COMPLAINT'
              ? 'COMPLAINT'
              : 'HARD_BOUNCE';

          const suppressionDoc: EmailSuppressionRecord = {
            emailHash: sw.emailHash,
            active: true,
            reason: resolvedReason,
            ...(sw.bounceSubType ? { bounceSubType: sw.bounceSubType } : {}),
            ...(sw.complaintFeedbackType
              ? { complaintFeedbackType: sw.complaintFeedbackType }
              : {}),
            ...(sw.complaintSubType ? { complaintSubType: sw.complaintSubType } : {}),
            ...(sw.diagnosticCodeSanitized
              ? { diagnosticCodeSanitized: sw.diagnosticCodeSanitized }
              : {}),
            sesMessageId,
            sourceEventId: op.eventDocId,
            firstSuppressedAt:
              typeof existingData.firstSuppressedAt === 'string'
                ? existingData.firstSuppressedAt
                : nowIso,
            updatedAt: nowIso,
          };
          tx.set(supRef, suppressionDoc, { merge: true });
          suppressedCount++;
        }

        if (op.preferenceWrite) {
          const pw = op.preferenceWrite;
          const prefRef = fs
            .collection(EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION)
            .doc(pw.emailHash);
          const prefDoc: EmailSubscriptionPreferenceRecord = {
            ...pw.record,
            updatedAt: nowIso,
          };
          tx.set(prefRef, prefDoc, { merge: true });
          preferenceUpdatesCount++;
        }
      }

      // Only update dispatch log correlation if at least one new event was recorded.
      if (createdCount > 0 && dispatchLogRef && dispatchLogSnap?.exists) {
        const existingLog = dispatchLogSnap.data() || {};
        const patch: Record<string, unknown> = {
          emailLastEvent: eventType.toUpperCase().replace(/\s+/g, '_'),
          emailLastEventAt: dispatchEventTimestamp || nowIso,
          updatedAt: nowIso,
        };
        if (dispatchDeliveryStatus) {
          patch.emailDeliveryStatus = dispatchDeliveryStatus;
        }
        if (eventType === 'Delivery') {
          patch.emailDeliveredAt = dispatchEventTimestamp || nowIso;
        } else if (eventType === 'Open') {
          const prevCount = typeof existingLog.emailOpenCount === 'number' ? existingLog.emailOpenCount : 0;
          patch.emailOpenedAt = dispatchEventTimestamp || nowIso;
          patch.emailOpenCount = prevCount + 1;
        } else if (eventType === 'Click') {
          const prevCount = typeof existingLog.emailClickCount === 'number' ? existingLog.emailClickCount : 0;
          patch.emailClickedAt = dispatchEventTimestamp || nowIso;
          patch.emailClickCount = prevCount + 1;
        }
        tx.set(dispatchLogRef, patch, { merge: true });
      }

      return {
        createdCount,
        duplicateCount,
        suppressedCount,
        preferenceUpdatesCount,
      };
    });

    return {
      ok: true,
      eventType,
      sesMessageId,
      ...txOutcome,
    };
  } catch (err: any) {
    console.error(`[SES Event] Atomic Firestore transaction failed for ${eventType}:`, err?.message || err);
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'SES_EVENT_PERSISTENCE_FAILED',
      error: 'Failed to atomically persist SES event; retry requested.',
    };
  }
}
