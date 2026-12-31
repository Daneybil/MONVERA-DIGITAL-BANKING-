// Monvera Digital Banking — Backend-Only Email Suppression, Preference & Message Index Service
// All collections accessed here fail closed to client SDKs under the existing default-deny
// rule in firestore.rules. No plaintext email addresses are stored as document IDs or logs.

import crypto from 'crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { adminFirestore, isFirebaseAdminConfigured } from '../firebaseAdmin';

export const EMAIL_SUPPRESSIONS_COLLECTION = 'email_suppressions';
export const EMAIL_SUBSCRIPTION_PREFERENCES_COLLECTION = 'email_subscription_preferences';
export const EMAIL_MESSAGE_INDEX_COLLECTION = 'email_message_index';
export const EMAIL_DELIVERY_EVENTS_COLLECTION = 'email_delivery_events';

/** Minimum required length for the stable production HMAC salt. */
export const MIN_EMAIL_SUPPRESSION_SALT_LENGTH = 16;

export const SUPPRESSION_CHECK_UNAVAILABLE_ERROR = 'SUPPRESSION_CHECK_UNAVAILABLE';

export type EmailSuppressionReason = 'HARD_BOUNCE' | 'COMPLAINT';

export interface EmailSuppressionRecord {
  emailHash: string;
  active: boolean;
  reason: EmailSuppressionReason;
  bounceSubType?: string;
  complaintFeedbackType?: string;
  complaintSubType?: string;
  diagnosticCodeSanitized?: string;
  sesMessageId?: string;
  sourceEventId: string;
  firstSuppressedAt: string;
  updatedAt: string;
}

export interface EmailSubscriptionTopicStatus {
  topicName: string;
  subscriptionStatus: string;
}

export interface EmailTopicPreferencesSnapshot {
  unsubscribeAll: boolean;
  topicSubscriptionStatus: EmailSubscriptionTopicStatus[];
}

export interface EmailSubscriptionPreferenceRecord {
  emailHash: string;
  contactListName?: string;
  source?: string;
  eventTimestamp?: string;
  newTopicPreferences?: EmailTopicPreferencesSnapshot;
  oldTopicPreferences?: EmailTopicPreferencesSnapshot;
  sesMessageId?: string;
  sourceEventId: string;
  updatedAt: string;
}

export interface EmailMessageIndexRecord {
  provider: string;
  messageId: string;
  dispatchLogId: string;
  userId: string;
  eventKey?: string;
  referenceNumber?: string;
  createdAt: string;
}

export type SuppressionSaltResolution =
  | { ok: true; salt: string }
  | { ok: false; error: typeof SUPPRESSION_CHECK_UNAVAILABLE_ERROR };

export type EmailSuppressionCheckResult =
  | { status: 'CLEAR'; suppressed: false; emailHash: string }
  | { status: 'SUPPRESSED'; suppressed: true; emailHash: string; reason?: string }
  | { status: 'SKIPPED_UNCONFIGURED'; suppressed: false }
  | { status: 'UNAVAILABLE'; suppressed: false; error: typeof SUPPRESSION_CHECK_UNAVAILABLE_ERROR };

export interface SuppressionServiceOptions {
  firestore?: Firestore | null;
  isAdminConfigured?: () => boolean;
  saltOverride?: string;
}

/**
 * Canonical email normalization shared identically by suppression creation,
 * subscription preference updates, and pre-send suppression lookups.
 */
export function normalizeEmailForSuppression(email: string): string {
  return String(email ?? '').trim().toLowerCase();
}

/**
 * Resolves the stable production HMAC salt from `EMAIL_SUPPRESSION_HASH_SALT`.
 * Never generates a random salt and never falls back to a hardcoded value.
 */
export function resolveEmailSuppressionHashSalt(saltOverride?: string): SuppressionSaltResolution {
  const raw = saltOverride !== undefined ? saltOverride : process.env.EMAIL_SUPPRESSION_HASH_SALT;
  if (typeof raw !== 'string') {
    return { ok: false, error: SUPPRESSION_CHECK_UNAVAILABLE_ERROR };
  }
  const trimmed = raw.trim();
  if (trimmed.length < MIN_EMAIL_SUPPRESSION_SALT_LENGTH || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: SUPPRESSION_CHECK_UNAVAILABLE_ERROR };
  }
  return { ok: true, salt: trimmed };
}

/**
 * Computes the deterministic HMAC-SHA256 email hash used as Firestore document IDs.
 * Throws `Error('SUPPRESSION_CHECK_UNAVAILABLE')` if the salt is missing or invalid.
 */
export function computeEmailSuppressionHash(email: string, saltOverride?: string): string {
  const saltRes = resolveEmailSuppressionHashSalt(saltOverride);
  if (!saltRes.ok) {
    throw new Error(SUPPRESSION_CHECK_UNAVAILABLE_ERROR);
  }
  const normalized = normalizeEmailForSuppression(email);
  if (!normalized) {
    throw new Error('INVALID_EMAIL_FOR_HASH');
  }
  return crypto.createHmac('sha256', saltRes.salt).update(normalized, 'utf8').digest('hex');
}

/**
 * Deterministic reverse-lookup document ID linking a provider messageId back to a dispatch log.
 */
export function computeEmailMessageIndexId(provider: string, messageId: string): string {
  const cleanProvider = String(provider || '').trim().toLowerCase();
  const cleanMsgId = String(messageId || '').trim();
  return crypto.createHash('sha256').update(`${cleanProvider}::${cleanMsgId}`, 'utf8').digest('hex');
}

function resolveFirestore(options?: SuppressionServiceOptions): { configured: boolean; firestore: Firestore | null } {
  if (options && 'firestore' in options) {
    return { configured: Boolean(options.firestore), firestore: options.firestore || null };
  }
  const configured = options?.isAdminConfigured
    ? options.isAdminConfigured()
    : isFirebaseAdminConfigured();
  return { configured, firestore: configured ? adminFirestore : null };
}

/**
 * Pre-send universal suppression check executed before ANY email provider (SES, Resend, SendGrid).
 * - If Firestore is not configured (e.g. isolated local dev), returns `SKIPPED_UNCONFIGURED`.
 * - If Firestore IS configured and `EMAIL_SUPPRESSION_HASH_SALT` is missing/invalid,
 *   fails closed with `UNAVAILABLE` (`SUPPRESSION_CHECK_UNAVAILABLE`).
 * - If Firestore read fails transiently, fails closed with `UNAVAILABLE`.
 */
export async function checkEmailSuppression(
  email: string,
  options?: SuppressionServiceOptions
): Promise<EmailSuppressionCheckResult> {
  const { configured, firestore } = resolveFirestore(options);
  if (!configured || !firestore) {
    return { status: 'SKIPPED_UNCONFIGURED', suppressed: false };
  }

  let emailHash: string;
  try {
    emailHash = computeEmailSuppressionHash(email, options?.saltOverride);
  } catch {
    return {
      status: 'UNAVAILABLE',
      suppressed: false,
      error: SUPPRESSION_CHECK_UNAVAILABLE_ERROR,
    };
  }

  try {
    const snap = await firestore.collection(EMAIL_SUPPRESSIONS_COLLECTION).doc(emailHash).get();
    if (snap.exists) {
      const data = snap.data() || {};
      if (data.active === true) {
        return {
          status: 'SUPPRESSED',
          suppressed: true,
          emailHash,
          reason: typeof data.reason === 'string' ? data.reason : undefined,
        };
      }
    }
    return { status: 'CLEAR', suppressed: false, emailHash };
  } catch (err: any) {
    console.error('[Email Suppression] Lookup unavailable:', err?.message || err);
    return {
      status: 'UNAVAILABLE',
      suppressed: false,
      error: SUPPRESSION_CHECK_UNAVAILABLE_ERROR,
    };
  }
}

/**
 * Stores a minimal reverse-lookup index from provider + messageId to dispatchLogId
 * so incoming SES/SNS events can correlate safely without storing plaintext emails.
 */
export async function recordEmailMessageIndex(
  input: {
    provider: string;
    messageId: string;
    dispatchLogId: string;
    userId: string;
    eventKey?: string;
    referenceNumber?: string;
  },
  firestoreOverride?: Firestore | null
): Promise<boolean> {
  const provider = String(input.provider || '').trim().toLowerCase();
  const messageId = String(input.messageId || '').trim();
  const dispatchLogId = String(input.dispatchLogId || '').trim();
  if (!provider || !messageId || !dispatchLogId) {
    return false;
  }

  const fs =
    firestoreOverride !== undefined
      ? firestoreOverride
      : isFirebaseAdminConfigured()
        ? adminFirestore
        : null;
  if (!fs) {
    return false;
  }

  try {
    const indexId = computeEmailMessageIndexId(provider, messageId);
    const record: EmailMessageIndexRecord = {
      provider,
      messageId,
      dispatchLogId,
      userId: String(input.userId || '').trim(),
      ...(input.eventKey ? { eventKey: String(input.eventKey).trim() } : {}),
      ...(input.referenceNumber ? { referenceNumber: String(input.referenceNumber).trim() } : {}),
      createdAt: new Date().toISOString(),
    };
    await fs.collection(EMAIL_MESSAGE_INDEX_COLLECTION).doc(indexId).set(record, { merge: true });
    return true;
  } catch (err: any) {
    console.warn('[Email Suppression] Message index note:', err?.message || err);
    return false;
  }
}
