import {
  doc,
  setDoc,
  getDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  serverTimestamp,
  runTransaction,
  limit,
  orderBy,
} from 'firebase/firestore';
import { db, auth } from './firebase';
import { UserProfile, Transaction, InvestmentPlan, InvestmentTermDays, LoanApplication, CardItem, NotificationItem, NotificationPreferences, ChatMessage } from '../types';
import type { BalanceMetrics } from './api';
import {
  sanitizeAccountNumber,
  hasAnyPositiveBalance,
  selectAuthoritativeAccountDocData,
  normalizeBalanceMetricsFromDoc,
  createAccountSnapshotCoordinator,
  resolveClientAccountBalanceRead,
  isFirestorePermissionDeniedError,
} from '../utils/balancePersistence';

// Double-investment prevention lock for concurrent clicks/requests
const inFlightInvestmentLocks = new Set<string>();

const CLIENT_CHAT_STATUS_RANK: Record<string, number> = {
  sent: 1,
  delivered: 2,
  read: 3,
};

export function reconcileClientChatMessage(existing: ChatMessage, incoming: ChatMessage): ChatMessage {
  const existingRank = CLIENT_CHAT_STATUS_RANK[existing.status || ''] || 0;
  const incomingRank = CLIENT_CHAT_STATUS_RANK[incoming.status || ''] || 0;
  const resolvedStatus =
    incomingRank > existingRank
      ? incoming.status
      : existingRank > incomingRank
        ? existing.status
        : existing.status || incoming.status;

  const resolvedReadAt = (existing as any).readAt || (incoming as any).readAt;
  const resolvedDeliveredAt = (existing as any).deliveredAt || (incoming as any).deliveredAt;
  const merged: ChatMessage & { readAt?: string; deliveredAt?: string } = {
    ...existing,
    ...incoming,
    status: resolvedStatus,
  };
  if (resolvedReadAt) merged.readAt = resolvedReadAt;
  if (resolvedDeliveredAt) merged.deliveredAt = resolvedDeliveredAt;
  return merged;
}

export function clearSupportChatLocalCache(options?: { userId?: string; keepUserId?: string }): void {
  if (typeof localStorage === 'undefined') return;
  try {
    // Always remove shared/global chat cache to prevent cross-user leakage on shared devices
    localStorage.removeItem('monvera_all_chat_messages');

    const keepUserId = options?.keepUserId?.trim();
    const targetUserId = options?.userId?.trim();
    if (targetUserId) {
      localStorage.removeItem(`monvera_chat_${targetUserId}`);
      localStorage.removeItem(`monvera_typing_${targetUserId}`);
    }

    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key.startsWith('monvera_chat_') || key.startsWith('monvera_typing_')) {
        const keepChatKey = keepUserId ? `monvera_chat_${keepUserId}` : null;
        const keepTypingKey = keepUserId ? `monvera_typing_${keepUserId}` : null;
        if (key !== keepChatKey && key !== keepTypingKey) {
          keysToRemove.push(key);
        }
      }
    }
    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage access errors in restricted browser contexts
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
    },
    operationType,
    path,
  };
  console.error('[Firestore Error]', JSON.stringify(errInfo));
  return errInfo;
}

export const FAKE_ACCOUNT_IDS = new Set([
  'usr_eleanor',
  'usr_marcus',
  'usr_sophia',
  'usr_alexander',
  'usr_isabella',
  'usr_lucas',
  'usr_clara',
  'usr_tariq',
  'usr_elena',
  'usr_william',
  'usr_amara',
  'usr_julian',
]);

export function isNonExistentAccount(user: { id?: string; email?: string; firstName?: string; lastName?: string; role?: string }): boolean {
  if (!user) return true;
  if (user.id && FAKE_ACCOUNT_IDS.has(user.id)) return true;
  if (user.id === 'usr_admin' || user.role === 'super_admin') return true;
  if (user.email) {
    const em = user.email.toLowerCase().trim();
    if (
      em.endsWith('@vanceholdings.com') ||
      em.endsWith('@sterlingtech.io') ||
      em.endsWith('@falconcap.ae') ||
      em.endsWith('@apexventures.sg') ||
      em.endsWith('@milanolux.it') ||
      em.endsWith('@vanderbiltmaritime.nl') ||
      em.endsWith('@oswaldresearch.org') ||
      em.endsWith('@gulfenergyholdings.com') ||
      em.endsWith('@auroraglobal.ch') ||
      em.endsWith('@thornepartners.co.uk') ||
      em.endsWith('@lagosfin.ng') ||
      em.endsWith('@delacroixequity.fr') ||
      em.endsWith('@monvera.internal')
    ) {
      return true;
    }
  }
  if (user.firstName === 'Monvera' && user.lastName === 'Client') return true;
  return false;
}

const inFlightReversals = new Set<string>();
const inFlightTransfers = new Set<string>();

/**
 * Mirrors server-side attachment URL validation for direct Firestore fallback writes.
 * Permits only valid HTTPS URLs or allowlisted non-SVG base64 data URIs.
 */
export function isSafeClientAttachmentUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
  if (/^data:image\/svg/i.test(trimmed)) return false;
  return /^data:(image\/(?:png|jpeg|jpg|webp|gif|bmp|avif|tiff|heic|heif)|application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.[a-zA-Z0-9.+-]+|text\/plain)(?:;[a-zA-Z0-9.=+-]+)*;base64,/i.test(
    trimmed
  );
}

export const firestoreSync = {
  /**
   * Save or update Customer Profile in Firestore under users/{uid}
   */
  async saveUserProfile(
    uid: string,
    profileData: Partial<UserProfile> & Record<string, any>
  ): Promise<{ success: boolean; error?: string }> {
    if (!db) {
      const msg = 'Firestore database instance is not available or initialized.';
      console.error(`[Firestore] ${msg}`);
      return { success: false, error: msg };
    }
    if (!uid) {
      const msg = 'Missing authenticated user UID for Firestore profile creation.';
      console.error(`[Firestore] ${msg}`);
      return { success: false, error: msg };
    }

    const path = `users/${uid}`;
    try {
      const userRef = doc(db, 'users', uid);
      
      const rawUsername = profileData.username || (profileData.email ? profileData.email.split('@')[0] : `user_${uid.slice(0, 6)}`);
      const cleanUsername = rawUsername.replace(/^@/, '').trim();
      const rawAcc = profileData.permanentAccountNumber || profileData.accountNumber || '';
      const cleanAcc = rawAcc.replace(/[-\s]/g, '');

      // Clean payload: ensure no undefined fields exist (which cause Firestore setDoc to fail)
      const payload: Record<string, any> = {
        uid: uid,
        id: uid,
        updatedAt: new Date().toISOString(),
      };

      if (profileData.fullName) {
        payload.fullName = profileData.fullName;
      } else if (profileData.firstName || profileData.lastName) {
        payload.fullName = `${profileData.firstName || ''} ${profileData.lastName || ''}`.trim();
      }
      if (profileData.firstName !== undefined) payload.firstName = profileData.firstName;
      if (profileData.lastName !== undefined) payload.lastName = profileData.lastName;
      if (profileData.email !== undefined) payload.email = (profileData.email || '').toLowerCase().trim();
      if (profileData.phone !== undefined) payload.phone = profileData.phone;
      if (profileData.phoneNumber !== undefined) payload.phone = profileData.phoneNumber;
      if (profileData.country !== undefined) payload.country = profileData.country;
      if (profileData.dateOfBirth !== undefined) payload.dateOfBirth = profileData.dateOfBirth;
      if (profileData.age !== undefined) payload.age = profileData.age;
      if (profileData.maritalStatus !== undefined) payload.maritalStatus = profileData.maritalStatus;
      if (profileData.address !== undefined) payload.address = profileData.address;
      if (cleanAcc) {
        payload.permanentAccountNumber = cleanAcc;
        payload.accountNumber = cleanAcc;
      }
      if (cleanUsername) {
        payload.username = cleanUsername;
        payload.usernameLower = cleanUsername.toLowerCase();
      }
      if (profileData.role !== undefined) payload.role = profileData.role;
      if (profileData.status !== undefined) payload.status = profileData.status;
      if (profileData.membershipTier !== undefined) payload.membershipTier = profileData.membershipTier;
      if (profileData.twoFactorEnabled !== undefined) payload.twoFactorEnabled = profileData.twoFactorEnabled;
      if (profileData.emailVerified !== undefined) payload.emailVerified = profileData.emailVerified;
      if (profileData.dailyTransactionLimit !== undefined) payload.dailyTransactionLimit = profileData.dailyTransactionLimit;
      if (profileData.createdAt !== undefined) payload.createdAt = profileData.createdAt;
      if (profileData.businessName !== undefined) payload.businessName = profileData.businessName;
      if (profileData.taxId !== undefined) payload.taxId = profileData.taxId;
      if (profileData.avatarUrl !== undefined) payload.avatarUrl = profileData.avatarUrl;

      // KYC SPECIFIC FIELDS: Strictly preserve existing KYC documents & status.
      // Only write to Firestore when explicitly provided in profileData.
      if (profileData.kycStatus !== undefined) payload.kycStatus = profileData.kycStatus;
      if (profileData.kycFullName !== undefined) payload.kycFullName = profileData.kycFullName;
      if (profileData.kycFirstName !== undefined) payload.kycFirstName = profileData.kycFirstName;
      if (profileData.kycLastName !== undefined) payload.kycLastName = profileData.kycLastName;
      if (profileData.kycCountry !== undefined) payload.kycCountry = profileData.kycCountry;
      if (profileData.kycPhone !== undefined) payload.kycPhone = profileData.kycPhone;
      if (profileData.kycEmail !== undefined) payload.kycEmail = profileData.kycEmail;
      if (profileData.kycDateOfBirth !== undefined) payload.kycDateOfBirth = profileData.kycDateOfBirth;
      if (profileData.kycDocumentType !== undefined) payload.kycDocumentType = profileData.kycDocumentType;
      if (profileData.kycDocumentNumber !== undefined) payload.kycDocumentNumber = profileData.kycDocumentNumber;
      if (profileData.kycDocumentImage !== undefined) payload.kycDocumentImage = profileData.kycDocumentImage;
      if (profileData.kycDocumentBackImage !== undefined) payload.kycDocumentBackImage = profileData.kycDocumentBackImage;
      if (profileData.kycLiveSelfieImage !== undefined) payload.kycLiveSelfieImage = profileData.kycLiveSelfieImage;
      if (profileData.kycStreetAddress !== undefined) payload.kycStreetAddress = profileData.kycStreetAddress;
      if (profileData.kycProofOfAddressType !== undefined) payload.kycProofOfAddressType = profileData.kycProofOfAddressType;
      if (profileData.kycProofOfAddressImage !== undefined) payload.kycProofOfAddressImage = profileData.kycProofOfAddressImage;
      if (profileData.kycSsn !== undefined) payload.kycSsn = profileData.kycSsn;
      if (profileData.kycSsnImage !== undefined) payload.kycSsnImage = profileData.kycSsnImage;
      if (profileData.kycItemReviews !== undefined) payload.kycItemReviews = profileData.kycItemReviews;
      if (profileData.kycRejectionReason !== undefined) payload.kycRejectionReason = profileData.kycRejectionReason;
      if (profileData.kycSubmittedAt !== undefined) payload.kycSubmittedAt = profileData.kycSubmittedAt;
      if (profileData.kycVerifiedAt !== undefined) payload.kycVerifiedAt = profileData.kycVerifiedAt;
      if (profileData.kycReviewDurationMinutes !== undefined) payload.kycReviewDurationMinutes = profileData.kycReviewDurationMinutes;

      // Strip out any remaining keys that have undefined values
      Object.keys(payload).forEach((k) => {
        if (payload[k] === undefined) {
          delete payload[k];
        }
      });

      await setDoc(userRef, payload, { merge: true });
      return { success: true };
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, path);
      const code = err?.code || 'unknown';
      const message = err?.message || String(err);
      return {
        success: false,
        error: `Firestore error (${code}): ${message}`,
      };
    }
  },

  /**
   * Fetch Customer Profile from Firestore under users/{uid}
   */
  async getUserProfile(uid: string): Promise<UserProfile | null> {
    if (!db) return null;
    const path = `users/${uid}`;
    try {
      const userRef = doc(db, 'users', uid);
      const snapshot = await getDoc(userRef);
      if (snapshot.exists()) {
        const data = snapshot.data();
        return {
          id: uid,
          username: data.username || data.email?.split('@')[0] || 'customer',
          firstName: data.firstName || '',
          lastName: data.lastName || '',
          email: data.email || '',
          phone: data.phone || '',
          permanentAccountNumber: data.permanentAccountNumber || '1000000000',
          dateOfBirth: data.dateOfBirth,
          country: data.country || 'United States',
          avatarUrl: data.avatarUrl || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
          status: data.status || 'active',
          role: data.role || 'customer',
          membershipTier: data.membershipTier || 'Standard',
          twoFactorEnabled: data.twoFactorEnabled ?? false,
          createdAt: data.createdAt || new Date().toISOString(),
          businessName: data.businessName,
          maritalStatus: data.maritalStatus,
          taxId: data.taxId,
          kycStatus: data.kycStatus || 'unverified',
          kycFullName: data.kycFullName || data.fullName,
          kycFirstName: data.kycFirstName || data.firstName,
          kycLastName: data.kycLastName || data.lastName,
          kycCountry: data.kycCountry || data.country,
          kycPhone: data.kycPhone || data.phone,
          kycEmail: data.kycEmail || data.email,
          kycDateOfBirth: data.kycDateOfBirth || data.dateOfBirth,
          kycDocumentType: data.kycDocumentType,
          kycDocumentNumber: data.kycDocumentNumber,
          kycDocumentImage: data.kycDocumentImage,
          kycDocumentBackImage: data.kycDocumentBackImage,
          kycLiveSelfieImage: data.kycLiveSelfieImage,
          kycStreetAddress: data.kycStreetAddress,
          kycProofOfAddressType: data.kycProofOfAddressType,
          kycProofOfAddressImage: data.kycProofOfAddressImage,
          kycSsn: data.kycSsn,
          kycSsnImage: data.kycSsnImage,
          kycItemReviews: data.kycItemReviews || null,
          kycRejectionReason: data.kycRejectionReason,
          kycSubmittedAt: data.kycSubmittedAt,
          kycVerifiedAt: data.kycVerifiedAt,
          kycReviewDurationMinutes: data.kycReviewDurationMinutes,
          emailVerified: data.emailVerified ?? false,
          dailyTransactionLimit: data.dailyTransactionLimit || 1000000,
        };
      }
      return null;
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
      return null;
    }
  },

  /**
   * Backward-compatible alias for saving user
   */
  async saveUser(user: UserProfile): Promise<boolean> {
    const res = await this.saveUserProfile(user.id, user);
    return res.success;
  },

  /**
   * Backward-compatible alias for getting user
   */
  async getUser(userId: string): Promise<UserProfile | null> {
    return this.getUserProfile(userId);
  },

  /**
   * Save Transaction into Firestore ledger with fallback local backup
   */
  async saveTransaction(tx: Transaction): Promise<boolean> {
    // 1. Always backup locally to guarantee immediate visibility
    try {
      const existingStr = localStorage.getItem('monvera_permanent_transactions');
      const existingTxs: Transaction[] = existingStr ? JSON.parse(existingStr) : [];
      const updated = [tx, ...existingTxs.filter((t) => t.id !== tx.id)];
      localStorage.setItem('monvera_permanent_transactions', JSON.stringify(updated.slice(0, 100)));
    } catch {
      // LocalStorage notice
    }

    if (!db) return true;
    const path = `transactions/${tx.id}`;
    try {
      const txRef = doc(db, 'transactions', tx.id);
      await setDoc(
        txRef,
        {
          ...tx,
          syncedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return true;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return false;
    }
  },

  /**
   * Save Investment into Firestore
   */
  async saveInvestment(inv: InvestmentPlan): Promise<boolean> {
    if (!db) return false;
    const path = `investments/${inv.id}`;
    try {
      const invRef = doc(db, 'investments', inv.id);
      await setDoc(invRef, {
        ...inv,
        syncedAt: new Date().toISOString(),
      }, { merge: true });
      return true;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return false;
    }
  },

  /**
   * Save Card into Firestore and local cache
   */
  async saveCard(card: CardItem): Promise<{ success: boolean; error?: string }> {
    if (!card || !card.id || !card.userId) return { success: false, error: 'Invalid card payload' };
    try {
      const raw = localStorage.getItem(`monvera_cards_${card.userId}`);
      const list: CardItem[] = raw ? JSON.parse(raw) : [];
      const updated = [card, ...list.filter((c) => c.id !== card.id)];
      localStorage.setItem(`monvera_cards_${card.userId}`, JSON.stringify(updated));
    } catch {}

    if (!db) return { success: true };
    const path = `cards/${card.id}`;
    try {
      const cardRef = doc(db, 'cards', card.id);
      await setDoc(cardRef, {
        ...card,
        syncedAt: new Date().toISOString(),
      }, { merge: true });
      return { success: true };
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return { success: false, error: err?.message || 'Failed to save card' };
    }
  },

  /**
   * Save Notification into Firestore and Local Cache
   */
  async saveNotification(notif: NotificationItem): Promise<boolean> {
    if (!notif || !notif.id) return false;

    // 1. Immediately persist to local storage cache so notification is never lost
    try {
      if (notif.userId && typeof window !== 'undefined') {
        const localKey = `monvera_notifications_${notif.userId}`;
        const raw = localStorage.getItem(localKey);
        const list: NotificationItem[] = raw ? JSON.parse(raw) : [];
        const updated = [notif, ...list.filter((n) => n.id !== notif.id)];
        localStorage.setItem(localKey, JSON.stringify(updated.slice(0, 200)));
      }
    } catch {}

    // 2. Dispatch real-time events to update the notification bell immediately
    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(
          new CustomEvent('monvera_notification_created', {
            detail: { notification: notif, userId: notif.userId },
          })
        );
        const syncChannel = new BroadcastChannel('monvera_sync_channel');
        syncChannel.postMessage({ notification: notif, userId: notif.userId });
      } catch {}
    }

    // 3. Persist to Firestore in non-blocking manner
    if (!db) return true;
    const path = `notifications/${notif.id}`;
    try {
      const notifRef = doc(db, 'notifications', notif.id);
      await setDoc(
        notifRef,
        {
          ...notif,
          syncedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return true;
    } catch (err) {
      console.warn('[Firestore] Non-blocking notification save note:', err);
      return true;
    }
  },

  /**
   * Build authenticated headers for backend sync calls without creating circular imports with api.ts
   */
  async _getSyncHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    try {
      if (auth?.currentUser) {
        const token = await auth.currentUser.getIdToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
      }
    } catch {}
    try {
      if (typeof window !== 'undefined') {
        const adminTok = sessionStorage.getItem('monvera_admin_session_token');
        if (adminTok) headers['X-Admin-Session'] = adminTok;
      }
    } catch {}
    return headers;
  },

  async _resolveApiEndpoint(endpoint: string): Promise<string> {
    try {
      const { getApiEndpoint } = await import('./api');
      return getApiEndpoint(endpoint);
    } catch {
      return endpoint;
    }
  },

  /**
   * Fetch all notifications for a specific user from Firestore and Local Cache
   */
  async getNotificationsForUser(userId: string, userAccountNumber?: string, userEmail?: string): Promise<NotificationItem[]> {
    if (!userId) return [];
    const notifMap = new Map<string, NotificationItem>();

    // 1. Load immediately from local storage cache for zero-latency retrieval
    try {
      if (typeof window !== 'undefined') {
        const localKey = `monvera_notifications_${userId}`;
        const raw = localStorage.getItem(localKey);
        if (raw) {
          const parsed: NotificationItem[] = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            parsed.forEach((n) => {
              if (n && n.id && (!n.userId || n.userId === userId)) {
                notifMap.set(n.id, n);
              }
            });
          }
        }
      }
    } catch {}

    if (!db) {
      return Array.from(notifMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }

    try {
      const notifCol = collection(db, 'notifications');
      const qUser = query(notifCol, where('userId', '==', userId));
      const snap = await getDocs(qUser);

      snap.forEach((d) => {
        const item = d.data() as NotificationItem;
        const id = d.id || item.id;
        if (id && item?.userId === userId) {
          const existing = notifMap.get(id);
          notifMap.set(id, {
            ...item,
            id,
            read: Boolean(item.read || existing?.read),
          });
        }
      });

      const sorted = Array.from(notifMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
      try {
        if (typeof window !== 'undefined') {
          localStorage.setItem(`monvera_notifications_${userId}`, JSON.stringify(sorted.slice(0, 200)));
        }
      } catch {}
      return sorted;
    } catch (err) {
      console.warn('[Firestore] Error fetching user notifications:', err);
      return Array.from(notifMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }
  },

  /**
   * Direct Firestore fallback to mark a single notification read
   */
  async markNotificationReadDirect(notificationId: string, userId?: string): Promise<void> {
    if (!notificationId) return;
    if (userId && typeof window !== 'undefined') {
      try {
        const localKey = `monvera_notifications_${userId}`;
        const raw = localStorage.getItem(localKey);
        if (raw) {
          const list: NotificationItem[] = JSON.parse(raw);
          const updated = list.map((n) => (n.id === notificationId ? { ...n, read: true } : n));
          localStorage.setItem(localKey, JSON.stringify(updated));
        }
      } catch {}
    }
    if (!db) return;
    try {
      await setDoc(doc(db, 'notifications', notificationId), { read: true, readAt: new Date().toISOString() }, { merge: true });
    } catch {}
  },

  /**
   * Direct Firestore fallback to mark all notifications for a user read
   */
  async markAllNotificationsReadDirect(userId: string): Promise<void> {
    if (!userId) return;
    if (typeof window !== 'undefined') {
      try {
        const localKey = `monvera_notifications_${userId}`;
        const raw = localStorage.getItem(localKey);
        if (raw) {
          const list: NotificationItem[] = JSON.parse(raw);
          const updated = list.map((n) => ({ ...n, read: true }));
          localStorage.setItem(localKey, JSON.stringify(updated));
        }
      } catch {}
    }
    if (!db) return;
    try {
      const notifCol = collection(db, 'notifications');
      const qNotifs = query(notifCol, where('userId', '==', userId), where('read', '==', false));
      const snap = await getDocs(qNotifs);
      const readAt = new Date().toISOString();
      snap.forEach((d) => {
        setDoc(d.ref, { read: true, readAt }, { merge: true }).catch(() => {});
      });
    } catch {}
  },

  /**
   * Real-time subscription to notifications for a user
   */
  subscribeToNotifications(
    userId: string,
    onUpdate: (notifs: NotificationItem[]) => void,
    userAccountNumber?: string,
    userEmail?: string,
    onError?: (err: any) => void,
    onConnected?: () => void
  ): () => void {
    if (!userId) return () => {};

    // Emit local cache immediately (0 Firestore reads) while onSnapshot connects
    try {
      if (typeof window !== 'undefined') {
        const localKey = `monvera_notifications_${userId}`;
        const raw = localStorage.getItem(localKey);
        if (raw) {
          const cached: NotificationItem[] = JSON.parse(raw);
          if (Array.isArray(cached) && cached.length > 0) {
            const owned = cached
              .filter((n) => n && n.id && (!n.userId || n.userId === userId))
              .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            if (owned.length > 0) onUpdate(owned);
          }
        }
      }
    } catch {}

    let fsUnsubscribe = () => {};
    if (db) {
      try {
        const notifCol = collection(db, 'notifications');
        const qNotifs = query(notifCol, where('userId', '==', userId));
        fsUnsubscribe = onSnapshot(
          qNotifs,
          (snap) => {
            onConnected?.();
            const list: NotificationItem[] = [];
            snap.forEach((d) => {
              const data = d.data() as any;
              if (data?.userId === userId) {
                list.push({ ...data, id: d.id });
              }
            });
            list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            try {
              if (typeof window !== 'undefined') {
                localStorage.setItem(`monvera_notifications_${userId}`, JSON.stringify(list.slice(0, 200)));
              }
            } catch {}
            onUpdate(list);
          },
          (err) => {
            console.warn('[Firestore] notifications subscription note:', err);
            onError?.(err);
            this.getNotificationsForUser(userId, userAccountNumber, userEmail).then(onUpdate).catch(() => {});
          }
        );
      } catch (err) {
        console.warn('[Firestore] subscribeToNotifications setup note:', err);
        onError?.(err);
        this.getNotificationsForUser(userId, userAccountNumber, userEmail).then(onUpdate).catch(() => {});
      }
    } else {
      onError?.(new Error('Firestore client unavailable'));
      this.getNotificationsForUser(userId, userAccountNumber, userEmail).then(onUpdate).catch(() => {});
    }

    return () => {
      fsUnsubscribe();
    };
  },

  /**
   * Default notification preferences for new users
   */
  getDefaultNotificationPreferences(userId: string): NotificationPreferences {
    return {
      userId,
      pushEnabled: true,
      smsEnabled: true,
      emailEnabled: true,
      transactionAlerts: true,
      securityAlerts: true,
      updatedAt: new Date().toISOString(),
    };
  },

  /**
   * Fetch notification preferences for user
   */
  async getNotificationPreferences(userId: string): Promise<NotificationPreferences> {
    if (!userId) return this.getDefaultNotificationPreferences('');
    try {
      const cached = localStorage.getItem(`monvera_notif_prefs_${userId}`);
      if (cached) {
        return JSON.parse(cached);
      }
    } catch {}

    if (!db) return this.getDefaultNotificationPreferences(userId);

    try {
      // Check users/{userId}/notificationPreferences/settings
      const prefRef = doc(db, 'users', userId, 'notificationPreferences', 'settings');
      const snap = await getDoc(prefRef);
      if (snap.exists()) {
        const data = snap.data() as NotificationPreferences;
        try {
          localStorage.setItem(`monvera_notif_prefs_${userId}`, JSON.stringify(data));
        } catch {}
        return data;
      }

      // Check root fallback notification_preferences/{userId}
      const rootRef = doc(db, 'notification_preferences', userId);
      const rootSnap = await getDoc(rootRef);
      if (rootSnap.exists()) {
        const data = rootSnap.data() as NotificationPreferences;
        try {
          localStorage.setItem(`monvera_notif_prefs_${userId}`, JSON.stringify(data));
        } catch {}
        return data;
      }
    } catch (err) {
      console.warn('[Firestore] Error fetching notification preferences:', err);
    }

    return this.getDefaultNotificationPreferences(userId);
  },

  /**
   * Save notification preferences for user
   */
  async saveNotificationPreferences(userId: string, prefs: Partial<NotificationPreferences>): Promise<boolean> {
    if (!userId) return false;
    const current = await this.getNotificationPreferences(userId);
    const updated: NotificationPreferences = {
      ...current,
      ...prefs,
      userId,
      securityAlerts: true, // Security alerts are mandatory and cannot be disabled
      updatedAt: new Date().toISOString(),
    };

    try {
      localStorage.setItem(`monvera_notif_prefs_${userId}`, JSON.stringify(updated));
    } catch {}

    if (!db) return true;

    try {
      const prefRef = doc(db, 'users', userId, 'notificationPreferences', 'settings');
      await setDoc(prefRef, updated, { merge: true });

      const rootRef = doc(db, 'notification_preferences', userId);
      await setDoc(rootRef, updated, { merge: true });

      return true;
    } catch (err) {
      console.warn('[Firestore] Error saving notification preferences:', err);
      return false;
    }
  },

  /**
   * Real-time subscription to user's notification preferences
   */
  subscribeToNotificationPreferences(userId: string, callback: (prefs: NotificationPreferences) => void): () => void {
    if (!userId || !db) {
      callback(this.getDefaultNotificationPreferences(userId || ''));
      return () => {};
    }

    try {
      const prefRef = doc(db, 'users', userId, 'notificationPreferences', 'settings');
      const unsubscribe = onSnapshot(prefRef, (snap) => {
        if (snap.exists()) {
          const data = snap.data() as NotificationPreferences;
          try {
            localStorage.setItem(`monvera_notif_prefs_${userId}`, JSON.stringify(data));
          } catch {}
          callback(data);
        } else {
          callback(this.getDefaultNotificationPreferences(userId));
        }
      }, (err) => {
        console.warn('[Firestore] Preferences subscription note:', err);
      });

      return unsubscribe;
    } catch (err) {
      console.warn('[Firestore] Preferences listener setup note:', err);
      callback(this.getDefaultNotificationPreferences(userId));
      return () => {};
    }
  },

  /**
   * Save and update permanent user account balances in Firestore under accounts/{userId}
   */
  async saveAccountBalances(userId: string, balances: BalanceMetrics): Promise<boolean> {
    if (!userId) return false;
    // Local backup
    try {
      localStorage.setItem(`monvera_balances_${userId}`, JSON.stringify(balances));
    } catch {}

    if (!db) return true;
    const path = `accounts/${userId}`;
    try {
      const accRef = doc(db, 'accounts', userId);
      await setDoc(
        accRef,
        {
          userId,
          ...balances,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );
      return true;
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return false;
    }
  },

  /**
   * Compute verified ledger balances directly from immutable Firestore transactions
   */
  computeBalancesFromTransactions(
    userId: string,
    txs: Transaction[],
    baseAccounts: any[] = [],
    userAccountNumber?: string
  ): BalanceMetrics {
    let checking = 0;
    let savings = 0;
    let invested = 0;
    let accruedEarnings = 0;

    const userAccClean = (userAccountNumber || '').replace(/[-\s]/g, '');

    for (const tx of txs) {
      // Completed transactions are included.
      // For withdrawals, PENDING withdrawals also hold/debit the balance from checking or savings!
      // REVERSED, FAILED, and CANCELLED withdrawals release the hold.
      const isPendingWithdrawal = tx.type === 'WITHDRAWAL' && tx.status === 'PENDING';
      if (tx.status !== 'COMPLETED' && !isPendingWithdrawal) continue;
      const amount = Number(tx.amount) || 0;

      const txRecipientAccClean = (tx.recipientAccountNumber || '').replace(/[-\s]/g, '');
      const txSenderAccClean = (tx.senderAccountNumber || '').replace(/[-\s]/g, '');

      const isSender =
        (tx.senderUserId === userId && tx.recipientUserId !== userId) ||
        (userAccClean && txSenderAccClean && txSenderAccClean === userAccClean && txRecipientAccClean !== userAccClean);

      const isRecipient =
        tx.recipientUserId === userId ||
        (!tx.recipientUserId && tx.userId === userId) ||
        (userAccClean && txRecipientAccClean && txRecipientAccClean === userAccClean);

      const isAdminTransferToUser =
        (tx.metadata?.disbursementType === 'ADMINISTRATIVE_TRANSFER' ||
         tx.senderAccountNumber === '1000000001' ||
         tx.senderName?.includes('Bennett Johnson')) &&
        (isRecipient || tx.userId === userId || tx.recipientUserId === userId);

      if (tx.type === 'DEPOSIT' || tx.type === 'ADMIN_DEVELOPMENT_FUNDING') {
        if (isRecipient || isSender) {
          if (tx.metadata?.destinationAccountType === 'SAVINGS') {
            savings += amount;
          } else {
            checking += amount;
          }
        }
      } else if (tx.type === 'TRANSFER') {
        if (isAdminTransferToUser) {
          // Direct credit from administrator / bank reserve (Bennett Johnson)
          checking += amount;
        } else if (isSender && isRecipient) {
          // Internal account movement or loan disbursement
          const metaSource = String(tx.metadata?.sourceAccountType || '').toUpperCase();
          const metaDest = String(tx.metadata?.destinationAccountType || '').toUpperCase();
          const desc = (tx.description || '').toLowerCase();
          if (
            (tx.metadata?.isInternalTransfer && metaSource === 'CHECKING' && metaDest === 'SAVINGS') ||
            desc.includes('checking to savings') ||
            desc.includes('from checking to savings') ||
            desc.includes('chk to sav')
          ) {
            checking = Math.max(0, checking - amount);
            savings += amount;
          } else if (
            (tx.metadata?.isInternalTransfer && metaSource === 'SAVINGS' && metaDest === 'CHECKING') ||
            desc.includes('savings to checking') ||
            desc.includes('from savings to checking') ||
            desc.includes('sav to chk')
          ) {
            savings = Math.max(0, savings - amount);
            checking += amount;
          } else if (desc.includes('loan') || desc.includes('disburs') || desc.includes('credit')) {
            checking += amount;
          }
        } else if (isRecipient) {
          // Inbound transfer from admin (Bennett Johnson) or another customer
          checking += amount;
        } else if (isSender) {
          // Outbound transfer sent to someone else
          checking = Math.max(0, checking - amount);
        }
      } else if (tx.type === 'WITHDRAWAL') {
        if (isSender || isRecipient) {
          if (tx.metadata?.sourceAccountType === 'SAVINGS') {
            savings = Math.max(0, savings - amount);
          } else {
            checking = Math.max(0, checking - amount);
          }
        }
      } else if (tx.type === 'FEE' || tx.type === 'CARD_PURCHASE') {
        if (isSender || isRecipient) {
          checking = Math.max(0, checking - amount);
        }
      } else if (tx.type === 'INVESTMENT') {
        const desc = (tx.description || '').toLowerCase();
        if (desc.includes('maturity') || desc.includes('payout') || desc.includes('profit')) {
          checking += amount;
          const principal = Number(tx.metadata?.principal || 0);
          if (principal > 0) {
            invested = Math.max(0, invested - principal);
          }
        } else if (isSender || isRecipient) {
          checking = Math.max(0, checking - amount);
          invested += amount;
        }
      } else if (tx.type === 'INVESTMENT_MATURITY') {
        checking += amount;
        const principal = Number(tx.metadata?.principal || 0);
        if (principal > 0) {
          invested = Math.max(0, invested - principal);
        }
      }
    }

    const total = checking + savings + invested + accruedEarnings;
    const available = checking;

    const accounts =
      baseAccounts.length > 0
        ? baseAccounts.map((a) => {
            if (a.type === 'CHECKING') {
              return { ...a, balance: checking, availableBalance: checking };
            }
            if (a.type === 'SAVINGS') {
              return { ...a, balance: savings, availableBalance: savings };
            }
            if (a.type === 'INVESTMENT') {
              return { ...a, balance: invested, investedBalance: invested };
            }
            return a;
          })
        : [
            {
              id: `acc_chk_${userId}`,
              userId,
              type: 'CHECKING',
              accountNumber: userAccountNumber || '1000000000',
              routingNumber: '021000021',
              currency: 'USD',
              balance: checking,
              availableBalance: checking,
              investedBalance: 0,
              pendingBalance: 0,
              interestRateAPY: 1.25,
              status: 'ACTIVE',
              nickname: 'Monvera Premier Checking',
            },
            {
              id: `acc_sav_${userId}`,
              userId,
              type: 'SAVINGS',
              accountNumber: userAccountNumber ? `10${userAccountNumber.slice(2, -3)}991` : '1000000991',
              routingNumber: '021000021',
              currency: 'USD',
              balance: savings,
              availableBalance: savings,
              investedBalance: 0,
              pendingBalance: 0,
              interestRateAPY: 4.85,
              status: 'ACTIVE',
              nickname: 'Monvera High-Yield Treasury',
            },
          ];

    return {
      checkingBalance: checking,
      savingsBalance: savings,
      investedBalance: invested,
      accruedEarnings,
      totalBalance: total,
      availableBalance: available,
      pendingBalance: 0,
      accounts,
    };
  },

  /**
   * Fetch permanent user account balances from Firestore: accounts/{userId}
   * with verified fallback to legacy accounts/{userAccountNumber} when primary UID ledger is missing or zero.
   * When accounts/{userId} is zero/missing and reading accounts/{userAccountNumber} is blocked by security rules
   * (permission-denied) or fails transiently, returns null so callers consult authenticated /api/accounts/balance.
   */
  async getAccountBalances(
    userId: string,
    userAccountNumber?: string,
    userEmail?: string,
    deps?: {
      readAccountDoc?: (docId: string) => Promise<{ exists: boolean; data: Record<string, any> | null }>;
      allowLegacyDirectRead?: boolean;
    }
  ): Promise<BalanceMetrics | null> {
    if (!userId) return null;
    if (!db && !deps?.readAccountDoc) return null;
    const path = `accounts/${userId}`;
    const readAccountDoc =
      deps?.readAccountDoc ||
      (async (docId: string) => {
        const snap = await getDoc(doc(db, 'accounts', docId));
        return {
          exists: snap.exists(),
          data: snap.exists() ? snap.data() : null,
        };
      });

    try {
      return await resolveClientAccountBalanceRead({
        userId,
        userAccountNumber,
        userEmail,
        skipLegacyDirectRead: deps?.allowLegacyDirectRead ? false : !deps?.readAccountDoc,
        readAccountDoc,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, path);
      return null;
    }
  },

  /**
   * Fetch user's permanent transactions from Firestore (both sent and received)
   */
  async getTransactionsForUser(userId: string, userAccountNumber?: string): Promise<Transaction[]> {
    if (!userId) return [];
    const txMap = new Map<string, Transaction>();

    // 1. Check local permanent cache
    try {
      const localStr = localStorage.getItem('monvera_permanent_transactions');
      if (localStr) {
        const localTxs: Transaction[] = JSON.parse(localStr);
        const cleanAcc = (userAccountNumber || '').replace(/[-\s]/g, '');
        localTxs.forEach((t) => {
          const tRecipClean = (t.recipientAccountNumber || '').replace(/[-\s]/g, '');
          const tSenderClean = (t.senderAccountNumber || '').replace(/[-\s]/g, '');
          if (
            t.senderUserId === userId ||
            t.recipientUserId === userId ||
            t.userId === userId ||
            (cleanAcc && (tRecipClean === cleanAcc || tSenderClean === cleanAcc))
          ) {
            txMap.set(t.id, t);
          }
        });
      }
    } catch {}

    if (!db) {
      return Array.from(txMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }

    const path = 'transactions';
    try {
      const txCol = collection(db, 'transactions');
      const qSender = query(txCol, where('senderUserId', '==', userId));
      const qRecipient = query(txCol, where('recipientUserId', '==', userId));
      const qOwner = query(txCol, where('userId', '==', userId));

      const promises: Promise<any>[] = [
        getDocs(qSender).catch(() => ({ forEach: () => {} } as any)),
        getDocs(qRecipient).catch(() => ({ forEach: () => {} } as any)),
        getDocs(qOwner).catch(() => ({ forEach: () => {} } as any)),
      ];

      const cleanAcc = (userAccountNumber || '').replace(/[-\s]/g, '');
      if (cleanAcc) {
        promises.push(
          getDocs(query(txCol, where('recipientAccountNumber', '==', cleanAcc))).catch(
            () => ({ forEach: () => {} } as any)
          )
        );
        promises.push(
          getDocs(query(txCol, where('senderAccountNumber', '==', cleanAcc))).catch(
            () => ({ forEach: () => {} } as any)
          )
        );
      }

      const snapshots = await Promise.all(promises);

      snapshots.forEach((snap) => {
        if (snap && typeof snap.forEach === 'function') {
          snap.forEach((d: any) => {
            const data = d.data() as Transaction;
            const tRecipClean = (data.recipientAccountNumber || '').replace(/[-\s]/g, '');
            const tSenderClean = (data.senderAccountNumber || '').replace(/[-\s]/g, '');
            if (
              data.senderUserId === userId ||
              data.recipientUserId === userId ||
              data.userId === userId ||
              (cleanAcc && (tRecipClean === cleanAcc || tSenderClean === cleanAcc))
            ) {
              txMap.set(data.id || d.id, data);
            }
          });
        }
      });

      return Array.from(txMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, path);
      return Array.from(txMap.values()).sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    }
  },

  /**
   * Search for any Monvera recipient across all fields (username, account number, email, user ID)
   */
  async findRecipient(identifier: string): Promise<UserProfile | null> {
    if (!identifier) return null;
    const raw = identifier.trim();
    const cleanNoAt = raw.replace(/^@/, '').trim();
    const cleanDigits = cleanNoAt.replace(/[-\s]/g, '');
    const cleanLower = cleanNoAt.toLowerCase();

    if (!db) return null;
    const usersCol = collection(db, 'users');

    // 1. Direct document ID lookup in users (canonical Firebase Auth UID)
    if (raw.length >= 20) {
      try {
        const directDoc = await getDoc(doc(db, 'users', raw));
        if (directDoc.exists()) {
          const docData = directDoc.data() as UserProfile;
          return { ...docData, id: directDoc.id };
        }
      } catch {}
    }

    // 2. Direct indexed queries for rapid matching with isolated error handling and ambiguity detection
    const queryQueries = [
      ...(cleanDigits ? [
        query(usersCol, where('permanentAccountNumber', '==', cleanDigits)),
        query(usersCol, where('accountNumber', '==', cleanDigits)),
      ] : []),
      ...(cleanLower ? [
        query(usersCol, where('usernameLower', '==', cleanLower)),
        query(usersCol, where('username', '==', cleanNoAt)),
        query(usersCol, where('username', '==', cleanLower)),
        query(usersCol, where('email', '==', cleanLower)),
      ] : []),
    ];

    for (const q of queryQueries) {
      try {
        const snap = await getDocs(q);
        if (snap.docs.length > 1) {
          console.warn('[Firestore] Ambiguous recipient search query: multiple matches found for', raw);
          return null; // Ambiguous: require exact unique identifier
        }
        if (!snap.empty) {
          const docData = snap.docs[0].data() as UserProfile;
          const canonicalId = snap.docs[0].id || docData.id;
          return {
            ...docData,
            id: canonicalId,
          };
        }
      } catch {}
    }

    // 3. Fallback direct document ID lookup
    if (raw.length >= 6) {
      try {
        const directDoc = await getDoc(doc(db, 'users', raw));
        if (directDoc.exists()) {
          const docData = directDoc.data() as UserProfile;
          return { ...docData, id: directDoc.id };
        }
      } catch {}
    }

    // 4. Direct document ID lookup in accounts if cleanDigits matches account document key
    if (cleanDigits && cleanDigits.length >= 6) {
      try {
        const directAcc = await getDoc(doc(db, 'accounts', cleanDigits));
        if (directAcc.exists()) {
          const accData = directAcc.data();
          const targetUid = accData?.userId || cleanDigits;
          const uProfile = await this.getUserProfile(targetUid);
          if (uProfile) return uProfile;
        }
      } catch {}
    }

    // No fallback scan of entire collections. Return null cleanly if recipient is not found.
    return null;
  },

  /**
   * Fetch ALL real registered users from Firestore users collection
   */
  async getAllUsers(): Promise<UserProfile[]> {
    if (!db) return [];
    try {
      const usersCol = collection(db, 'users');
      const snap = await getDocs(usersCol);
      const userList: UserProfile[] = [];

      snap.forEach((d) => {
        const data = d.data() as any;
        const uid = d.id || data.id || data.uid;
        const rawUsername = data.username || (data.email ? data.email.split('@')[0] : `user_${uid.slice(0, 6)}`);
        const cleanUsername = rawUsername.replace(/^@/, '').trim();
        const rawAcc = data.permanentAccountNumber || data.accountNumber || '';
        const cleanAcc = rawAcc.replace(/[-\s]/g, '');

        userList.push({
          id: uid,
          username: cleanUsername,
          firstName: data.firstName || '',
          lastName: data.lastName || '',
          email: data.email || '',
          phone: data.phone || data.phoneNumber || '',
          permanentAccountNumber: cleanAcc || '1000000000',
          dateOfBirth: data.dateOfBirth,
          country: data.country || 'United States',
          avatarUrl: data.avatarUrl || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
          status: data.status || 'active',
          role: data.role || 'customer',
          membershipTier: data.membershipTier || 'Premier',
          twoFactorEnabled: data.twoFactorEnabled ?? false,
          createdAt: data.createdAt || new Date().toISOString(),
          businessName: data.businessName,
          maritalStatus: data.maritalStatus,
          taxId: data.taxId,
          kycStatus: data.kycStatus || 'unverified',
          kycFullName: data.kycFullName || data.fullName,
          kycFirstName: data.kycFirstName || data.firstName,
          kycLastName: data.kycLastName || data.lastName,
          kycCountry: data.kycCountry || data.country,
          kycPhone: data.kycPhone || data.phone,
          kycEmail: data.kycEmail || data.email,
          kycDateOfBirth: data.kycDateOfBirth || data.dateOfBirth,
          kycDocumentType: data.kycDocumentType,
          kycDocumentNumber: data.kycDocumentNumber,
          kycDocumentImage: data.kycDocumentImage,
          kycDocumentBackImage: data.kycDocumentBackImage,
          kycLiveSelfieImage: data.kycLiveSelfieImage,
          kycStreetAddress: data.kycStreetAddress || data.streetAddress || data.address || '',
          streetAddress: data.streetAddress || data.kycStreetAddress || data.address || '',
          address: data.streetAddress || data.kycStreetAddress || data.address || '',
          kycProofOfAddressType: data.kycProofOfAddressType,
          kycProofOfAddressImage: data.kycProofOfAddressImage,
          kycSsn: data.kycSsn,
          kycSsnImage: data.kycSsnImage,
          kycItemReviews: data.kycItemReviews || null,
          kycRejectionReason: data.kycRejectionReason,
          kycSubmittedAt: data.kycSubmittedAt,
          kycVerifiedAt: data.kycVerifiedAt,
          kycReviewDurationMinutes: data.kycReviewDurationMinutes,
          emailVerified: data.emailVerified ?? false,
          dailyTransactionLimit: data.dailyTransactionLimit || 1000000,
        });
      });

      // Filter only real registered users from Firestore (excluding admin and non-existent accounts)
      const realUsers = userList.filter((u) => !isNonExistentAccount(u));

      // Synchronize with local storage safely without injecting any non-existent accounts
      if (typeof window !== 'undefined') {
        try {
          // Check local directory cache and sanitize it
          const localRaw = localStorage.getItem('monvera_accounts_directory');
          if (localRaw) {
            const localList: UserProfile[] = JSON.parse(localRaw);
            for (const lu of localList) {
              if (!lu || !lu.id || isNonExistentAccount(lu)) continue;
              const existingIdx = realUsers.findIndex(
                (u) =>
                  u.id === lu.id ||
                  (u.permanentAccountNumber && lu.permanentAccountNumber && u.permanentAccountNumber === lu.permanentAccountNumber)
              );
              if (existingIdx >= 0) {
                // Authoritative merge: Firestore fields take precedence over stale localStorage
                const fsUser = realUsers[existingIdx];
                const resolvedKyc = (fsUser.kycStatus === 'verified' || lu.kycStatus === 'verified')
                  ? 'verified'
                  : (fsUser.kycStatus || lu.kycStatus || 'unverified');
                realUsers[existingIdx] = {
                  ...lu,
                  ...fsUser,
                  kycStatus: resolvedKyc,
                  dailyTransactionLimit: resolvedKyc === 'verified'
                    ? 1000000
                    : (fsUser.dailyTransactionLimit || lu.dailyTransactionLimit || 1000000),
                  kycVerifiedAt: resolvedKyc === 'verified'
                    ? (fsUser.kycVerifiedAt || lu.kycVerifiedAt)
                    : fsUser.kycVerifiedAt,
                };
              } else {
                realUsers.push(lu);
              }
            }
          }

          // Check if current user is logged in and not yet recorded
          const curUserRaw = localStorage.getItem('monvera_current_user');
          if (curUserRaw) {
            const cu = JSON.parse(curUserRaw);
            if (cu && cu.id && !isNonExistentAccount(cu)) {
              const existingIdx = realUsers.findIndex(
                (u) =>
                  u.id === cu.id ||
                  (u.permanentAccountNumber && cu.permanentAccountNumber && u.permanentAccountNumber === cu.permanentAccountNumber)
              );
              if (existingIdx >= 0) {
                const fsUser = realUsers[existingIdx];
                const resolvedKyc = (fsUser.kycStatus === 'verified' || cu.kycStatus === 'verified')
                  ? 'verified'
                  : (fsUser.kycStatus || cu.kycStatus || 'unverified');
                realUsers[existingIdx] = {
                  ...cu,
                  ...fsUser,
                  kycStatus: resolvedKyc,
                  dailyTransactionLimit: resolvedKyc === 'verified'
                    ? 1000000
                    : (fsUser.dailyTransactionLimit || cu.dailyTransactionLimit || 1000000),
                  kycVerifiedAt: resolvedKyc === 'verified'
                    ? (fsUser.kycVerifiedAt || cu.kycVerifiedAt)
                    : fsUser.kycVerifiedAt,
                };
              } else {
                realUsers.push(cu);
              }
            }
          }

          // Persist the clean list of real accounts
          localStorage.setItem('monvera_accounts_directory', JSON.stringify(realUsers));
        } catch {}
      }

      return realUsers;
    } catch (err) {
      console.warn('[Firestore] Error fetching all users:', err);
      // Fallback to sanitized local accounts directory if Firestore network fails
      try {
        const localRaw = typeof window !== 'undefined' ? localStorage.getItem('monvera_accounts_directory') : null;
        if (localRaw) {
          const parsed: UserProfile[] = JSON.parse(localRaw);
          return parsed.filter((u) => !isNonExistentAccount(u));
        }
      } catch {}
      return [];
    }
  },

  /**
   * Targeted subscription for registered users list.
   * Avoids continuous collection-wide snapshots.
   */
  subscribeToUsers(onUpdate: (users: UserProfile[]) => void): () => void {
    let currentUsersMap = new Map<string, UserProfile>();

    // Initial on-demand load
    this.getAllUsers().then((list) => {
      list.forEach((u) => currentUsersMap.set(u.id, u));
      onUpdate(Array.from(currentUsersMap.values()));
    }).catch(() => {});

    const handleUserUpdate = (e: any) => {
      const detail = e.detail;
      if (!detail?.userId) return;
      const existing = currentUsersMap.get(detail.userId);
      if (existing) {
        if (detail.status) existing.status = detail.status;
        if (detail.kycStatus) existing.kycStatus = detail.kycStatus;
        currentUsersMap.set(detail.userId, { ...existing });
        onUpdate(Array.from(currentUsersMap.values()));
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_user_status_changed', handleUserUpdate);
      window.addEventListener('monvera_kyc_status_updated', handleUserUpdate);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('monvera_user_status_changed', handleUserUpdate);
        window.removeEventListener('monvera_kyc_status_updated', handleUserUpdate);
      }
    };
  },

  /**
   * Fetch all real registered users paired with their actual Firestore account balances
   */
  async getAllUsersWithBalances(): Promise<(UserProfile & { balanceMetrics?: BalanceMetrics })[]> {
    const users = await this.getAllUsers();
    const results: (UserProfile & { balanceMetrics?: BalanceMetrics })[] = [];

    for (const user of users) {
      let balances = await this.getAccountBalances(user.id, user.permanentAccountNumber);
      if (balances === null) {
        // Hydrate from local storage cache only if Firestore document has not yet been initialized
        if (typeof window !== 'undefined') {
          try {
            const raw =
              localStorage.getItem(`monvera_balances_${user.id}`) ||
              (user.permanentAccountNumber ? localStorage.getItem(`monvera_balances_${user.permanentAccountNumber}`) : null);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && (Number(parsed.totalBalance || 0) > 0 || Number(parsed.checkingBalance || 0) > 0)) {
                balances = parsed;
              }
            }
          } catch {}
        }
      }

      const metrics: BalanceMetrics = balances || {
        checkingBalance: 0,
        savingsBalance: 0,
        investedBalance: 0,
        accruedEarnings: 0,
        totalBalance: 0,
        availableBalance: 0,
        pendingBalance: 0,
        accounts: [],
      };
      results.push({
        ...user,
        balanceMetrics: metrics,
      });
    }

    return results;
  },

  /**
   * Targeted subscription for admin customer updates and balance changes.
   * Avoids continuous collection-wide snapshots and eliminates repetitive balance reading loops.
   */
  subscribeToUsersWithBalances(
    onUpdate: (users: (UserProfile & { balanceMetrics?: BalanceMetrics })[]) => void,
    options?: { skipInitialFetch?: boolean }
  ): () => void {
    let currentUsersMap = new Map<string, UserProfile & { balanceMetrics?: BalanceMetrics }>();

    // 1. Initial on-demand load (skipped when caller already hydrates from authoritative server endpoint)
    if (!options?.skipInitialFetch) {
      this.getAllUsersWithBalances().then((list) => {
        list.forEach((u) => currentUsersMap.set(u.id, u));
        onUpdate(Array.from(currentUsersMap.values()));
      }).catch(() => {});
    }

    // 2. Targeted event-driven balance & status updates
    const handleBalanceUpdate = (e: any) => {
      const detail = e.detail;
      if (!detail?.userId) return;
      const existing = currentUsersMap.get(detail.userId);
      if (existing) {
        if (detail.balanceMetrics) {
          existing.balanceMetrics = detail.balanceMetrics;
        }
        currentUsersMap.set(detail.userId, { ...existing });
        onUpdate(Array.from(currentUsersMap.values()));
      }
    };

    const handleStatusUpdate = (e: any) => {
      const detail = e.detail;
      if (!detail?.userId) return;
      const existing = currentUsersMap.get(detail.userId);
      if (existing) {
        if (detail.status) existing.status = detail.status;
        currentUsersMap.set(detail.userId, { ...existing });
        onUpdate(Array.from(currentUsersMap.values()));
      }
    };

    const handleKycUpdate = (e: any) => {
      const detail = e.detail;
      if (!detail?.userId) return;
      const existing = currentUsersMap.get(detail.userId);
      if (existing) {
        if (detail.kycStatus) existing.kycStatus = detail.kycStatus;
        currentUsersMap.set(detail.userId, { ...existing });
        onUpdate(Array.from(currentUsersMap.values()));
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_balance_updated', handleBalanceUpdate);
      window.addEventListener('monvera_user_status_changed', handleStatusUpdate);
      window.addEventListener('monvera_kyc_status_updated', handleKycUpdate);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('monvera_balance_updated', handleBalanceUpdate);
        window.removeEventListener('monvera_user_status_changed', handleStatusUpdate);
        window.removeEventListener('monvera_kyc_status_updated', handleKycUpdate);
      }
    };
  },

  /**
   * Real-time listener for a user's account balances under accounts/{userId}
   * and (if applicable) legacy accounts/{userAccountNumber}.
   * Uses the same authoritative selection rule as getAccountBalances so an empty or zero-valued
   * accounts/{userId} document never overwrites a valid owned legacy balance or emits $0 on permission-denied.
   */
  subscribeToAccountBalances(
    userId: string,
    userAccountNumber: string | undefined,
    onUpdate: (metrics: BalanceMetrics) => void,
    onError?: (error: unknown) => void,
    userEmail?: string,
    onBackendFallback?: () => void
  ): () => void {
    if (!userId || !db) return () => {};
    try {
      const cleanAcc = sanitizeAccountNumber(userAccountNumber);
      // Customer Firestore rules only permit reading accounts/{uid} directly (never accounts/{permanentAccountNumber}).
      // Skip attaching guaranteed-to-fail permission-denied legacy listeners and delegate zero/missing UID checks
      // to authenticated /api/accounts/balance via onNeedsBackendVerification.
      const coordinator = createAccountSnapshotCoordinator({
        uid: userId,
        legacyAccNumber: cleanAcc || undefined,
        userEmail,
        skipLegacyListener: true,
        onUpdate,
        onError,
        onLegacyPermissionDenied: onBackendFallback,
        onNeedsBackendVerification: onBackendFallback,
      });

      const accRef = doc(db, 'accounts', userId);
      const unsubUid = onSnapshot(
        accRef,
        (snap) => {
          coordinator.onUidSnapshot(snap.exists(), snap.exists() ? snap.data() : null);
        },
        (err) => {
          console.warn('[Firestore] Error in account balances realtime listener:', err);
          coordinator.onUidError(err);
        }
      );

      return () => {
        try {
          unsubUid();
        } catch {}
      };
    } catch (err) {
      console.warn('[Firestore] Error subscribing to account balances:', err);
      onError?.(err);
      return () => {};
    }
  },

  /**
   * Real-time listener for a user's profile under users/{userId}
   */
  subscribeToUserProfile(
    userId: string,
    onUpdate: (profile: UserProfile | null) => void
  ): () => void {
    if (!userId || !db) return () => {};
    try {
      const userRef = doc(db, 'users', userId);
      const unsubscribe = onSnapshot(
        userRef,
        (snap) => {
          if (snap.exists()) {
            const data = snap.data();
            const profile: UserProfile = {
              id: userId,
              username: data.username || data.email?.split('@')[0] || 'customer',
              firstName: data.firstName || '',
              lastName: data.lastName || '',
              email: data.email || '',
              phone: data.phone || '',
              permanentAccountNumber: data.permanentAccountNumber || '1000000000',
              dateOfBirth: data.dateOfBirth,
              country: data.country || 'United States',
              avatarUrl: data.avatarUrl || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
              status: data.status || 'active',
              role: data.role || 'customer',
              membershipTier: data.membershipTier || 'Standard',
              twoFactorEnabled: data.twoFactorEnabled ?? false,
              createdAt: data.createdAt || new Date().toISOString(),
              businessName: data.businessName,
              maritalStatus: data.maritalStatus,
              taxId: data.taxId,
              kycStatus: data.kycStatus || 'unverified',
              kycFullName: data.kycFullName || data.fullName,
              kycFirstName: data.kycFirstName || data.firstName,
              kycLastName: data.kycLastName || data.lastName,
              kycCountry: data.kycCountry || data.country,
              kycPhone: data.kycPhone || data.phone,
              kycEmail: data.kycEmail || data.email,
              kycDateOfBirth: data.kycDateOfBirth || data.dateOfBirth,
              kycDocumentType: data.kycDocumentType,
              kycDocumentNumber: data.kycDocumentNumber,
              kycDocumentImage: data.kycDocumentImage,
              kycDocumentBackImage: data.kycDocumentBackImage,
              kycLiveSelfieImage: data.kycLiveSelfieImage,
              kycStreetAddress: data.kycStreetAddress || data.streetAddress || data.address || '',
              streetAddress: data.streetAddress || data.kycStreetAddress || data.address || '',
              address: data.streetAddress || data.kycStreetAddress || data.address || '',
              kycProofOfAddressType: data.kycProofOfAddressType,
              kycProofOfAddressImage: data.kycProofOfAddressImage,
              kycSsn: data.kycSsn,
              kycSsnImage: data.kycSsnImage,
              kycItemReviews: data.kycItemReviews || null,
              kycRejectionReason: data.kycRejectionReason,
              kycSubmittedAt: data.kycSubmittedAt,
              kycVerifiedAt: data.kycVerifiedAt,
              kycReviewDurationMinutes: data.kycReviewDurationMinutes,
              emailVerified: data.emailVerified ?? false,
              dailyTransactionLimit: data.dailyTransactionLimit || 1000000,
            };
            onUpdate(profile);
          } else {
            onUpdate(null);
          }
        },
        (err) => {
          console.warn('[Firestore] Error in user profile realtime listener:', err);
        }
      );
      return unsubscribe;
    } catch (err) {
      console.warn('[Firestore] Error subscribing to user profile:', err);
      return () => {};
    }
  },

  /**
   * Fetch all real transactions in Firestore
   */
  async getAllTransactions(): Promise<Transaction[]> {
    if (!db) return [];
    try {
      const txCol = collection(db, 'transactions');
      const snap = await getDocs(txCol);
      const list: Transaction[] = [];
      snap.forEach((d) => {
        list.push(d.data() as Transaction);
      });
      return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    } catch (err) {
      console.warn('[Firestore] Error fetching all transactions:', err);
      return [];
    }
  },

  /**
   * Subscribe to transactions for administrative views using event-driven updates.
   * Avoids continuous collection-wide snapshot listeners.
   */
  subscribeToAllTransactions(onUpdate: (txs: Transaction[]) => void): () => void {
    // Initial on-demand load
    this.getAllTransactions().then(onUpdate).catch(() => {});

    const handleTxUpdate = () => {
      this.getAllTransactions().then(onUpdate).catch(() => {});
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_transaction_created', handleTxUpdate);
      window.addEventListener('monvera_balance_updated', handleTxUpdate);
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('monvera_transaction_created', handleTxUpdate);
        window.removeEventListener('monvera_balance_updated', handleTxUpdate);
      }
    };
  },

  /**
   * Fetch all Support Tickets from Firestore strictly scoped by type === 'SUPPORT'
   */
  async getAllSupportTickets(): Promise<NotificationItem[]> {
    if (!db) return [];
    try {
      const notifCol = collection(db, 'notifications');
      const qSupport = query(notifCol, where('type', '==', 'SUPPORT'));
      const snap = await getDocs(qSupport);
      const tickets: NotificationItem[] = [];
      snap.forEach((d) => {
        const item = d.data() as NotificationItem;
        if (item.type === 'SUPPORT' || item.supportTicketId || item.replies?.length) {
          tickets.push(item);
        }
      });
      return tickets.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    } catch (err) {
      console.warn('[Firestore] Error fetching support tickets:', err);
      return [];
    }
  },

  /**
   * Subscribe in real time to all Support Tickets strictly scoped to type === 'SUPPORT'
   */
  subscribeToSupportTickets(onUpdate: (tickets: NotificationItem[]) => void): () => void {
    if (!db) return () => {};
    try {
      const notifCol = collection(db, 'notifications');
      const qSupport = query(notifCol, where('type', '==', 'SUPPORT'));
      const unsubscribe = onSnapshot(
        qSupport,
        (snap) => {
          const tickets: NotificationItem[] = [];
          snap.forEach((d) => {
            const item = d.data() as NotificationItem;
            if (item.type === 'SUPPORT' || item.supportTicketId || item.replies?.length) {
              tickets.push(item);
            }
          });
          tickets.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          onUpdate(tickets);
        },
        (error) => {
          console.warn('[Firestore support tickets subscription note]:', error);
        }
      );
      return unsubscribe;
    } catch (err) {
      console.warn('[Firestore] Error subscribing to support tickets:', err);
      return () => {};
    }
  },

  /**
   * Send a real-time support message reply to a ticket in Firestore
   */
  async sendSupportReply(
    ticketId: string,
    reply: {
      senderId: string;
      senderName: string;
      senderRole: 'CUSTOMER' | 'ADMIN' | 'SUPPORT_REP' | 'COMPLIANCE';
      senderAvatar?: string;
      message: string;
    },
    updatedStatus?: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED'
  ): Promise<{ success: boolean; error?: string }> {
    if (!db || !ticketId) return { success: false, error: 'Invalid ticket ID' };
    const path = `notifications/${ticketId}`;
    try {
      const docRef = doc(db, 'notifications', ticketId);
      const snap = await getDoc(docRef);
      if (!snap.exists()) {
        return { success: false, error: 'Support ticket not found in Firestore' };
      }

      const existingData = snap.data() as NotificationItem;
      const currentReplies = existingData.replies || [];
      const nowIso = new Date().toISOString();
      const newReply = {
        id: `reply_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        senderId: reply.senderId,
        senderName: reply.senderName,
        senderRole: reply.senderRole,
        senderAvatar: reply.senderAvatar,
        message: reply.message.trim(),
        createdAt: nowIso,
        timestamp: nowIso,
      };

      const updatedReplies = [...currentReplies, newReply];
      const newStatus = updatedStatus || (reply.senderRole === 'CUSTOMER' ? 'OPEN' : 'IN_PROGRESS');

      await setDoc(
        docRef,
        {
          ...existingData,
          replies: updatedReplies,
          supportStatus: newStatus,
          read: ['ADMIN', 'SUPPORT_REP', 'COMPLIANCE'].includes(reply.senderRole) ? false : existingData.read, // Set unread for customer if support/admin replied
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

      return { success: true };
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return { success: false, error: err?.message || 'Failed to send support reply' };
    }
  },

  /**
   * Create a new formal support ticket or notice in Firestore
   */
  async createSupportTicket(params: {
    userId: string;
    title: string;
    message: string;
    severity?: 'info' | 'success' | 'warning' | 'error';
    adminAuthorId?: string;
    adminAuthorName?: string;
    adminAuthorRole?: string;
    initialStatus?: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  }): Promise<{ success: boolean; ticketId?: string; error?: string }> {
    if (!db || !params.userId) return { success: false, error: 'User ID is required' };
    const ticketId = `notif_sup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const path = `notifications/${ticketId}`;
    try {
      const docRef = doc(db, 'notifications', ticketId);
      const newTicket: NotificationItem = {
        id: ticketId,
        userId: params.userId,
        title: params.title.trim(),
        message: params.message.trim(),
        type: 'SUPPORT',
        severity: params.severity || 'info',
        read: false,
        createdAt: new Date().toISOString(),
        supportTicketId: ticketId,
        supportStatus: params.initialStatus || 'OPEN',
        supportRepName: params.adminAuthorName || 'Monvera Client Support',
        supportRepRole: params.adminAuthorRole || 'Compliance & Concierge Officer',
        supportRepAvatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150&auto=format&fit=crop&q=80',
        replies: [
          {
            id: `reply_${Date.now()}`,
            sender: params.adminAuthorName ? 'support' : 'user',
            senderId: params.adminAuthorName ? (params.adminAuthorId || 'monvera_support') : params.userId,
            senderName: params.adminAuthorName || 'Monvera Official Operations',
            senderRole: params.adminAuthorName ? 'ADMIN' : 'CUSTOMER',
            message: params.message.trim(),
            timestamp: new Date().toISOString(),
            createdAt: new Date().toISOString(),
          },
        ],
      };

      await setDoc(docRef, newTicket);
      return { success: true, ticketId };
    } catch (err: any) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return { success: false, error: err?.message || 'Failed to create support ticket' };
    }
  },

  /**
   * Save a WhatsApp Live Chat Message to Firestore, backend API, and local backup
   */
  async saveChatMessage(msg: ChatMessage): Promise<boolean> {
    if (!msg || !msg.userId) return false;
    // 1. Local backup for specific user
    try {
      const localKey = `monvera_chat_${msg.userId}`;
      const existingStr = localStorage.getItem(localKey);
      const list: ChatMessage[] = existingStr ? JSON.parse(existingStr) : [];
      const updated = [...list.filter((m) => m.id !== msg.id), msg];
      localStorage.setItem(localKey, JSON.stringify(updated.slice(-300)));

      // Also append to global admin live messages cache
      const globalKey = 'monvera_all_chat_messages';
      const gRaw = localStorage.getItem(globalKey);
      const gList: ChatMessage[] = gRaw ? JSON.parse(gRaw) : [];
      const gUpdated = [...gList.filter((m) => m.id !== msg.id), msg];
      localStorage.setItem(globalKey, JSON.stringify(gUpdated.slice(-1000)));

      // Instant 0ms cross-tab and cross-component broadcast
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('monvera_chat_update', { detail: msg }));
      }
    } catch {}

    // 2. Server API persistence with auth headers & configured endpoint
    let apiPersisted = false;
    let apiFirestorePersisted = false;
    let apiSavedStatus: string | undefined;
    try {
      if (typeof window !== 'undefined' && typeof fetch !== 'undefined') {
        const headers = await this._getSyncHeaders();
        const targetUrl = await this._resolveApiEndpoint('/api/support/messages');
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(msg),
        });
        if (res.ok) {
          apiPersisted = true;
          const apiData = await res.json().catch(() => null);
          if (apiData?.firestorePersisted === true) {
            apiFirestorePersisted = true;
          }
          if (typeof apiData?.message?.status === 'string') {
            apiSavedStatus = apiData.message.status;
          }
        } else {
          const errData = await res.json().catch(() => ({}));
          console.warn('[FirestoreSync.saveChatMessage] API delivery failed:', res.status, errData?.error || '');
        }
      }
    } catch (apiErr: any) {
      console.warn('[FirestoreSync.saveChatMessage] API request error:', apiErr?.message || apiErr);
    }

    // 3. Firestore Cloud Persistence (skip redundant client write when server already persisted to Firestore)
    let firestorePersisted = apiFirestorePersisted;
    if (db && !apiFirestorePersisted) {
      const path = `support_messages/${msg.id}`;
      try {
        const docRef = doc(db, 'support_messages', msg.id);
        const nowIso = new Date().toISOString();
        if (msg.sender === 'user') {
          // Strict allowlist for direct customer Firestore writes (omit untrusted senderName, senderAvatar, readAt)
          const cleanDirectPayload: Record<string, any> = {
            id: msg.id,
            userId: msg.userId,
            sender: 'user',
            message: msg.message,
            timestamp: msg.timestamp,
            syncedAt: nowIso,
          };
          if (msg.senderRole) cleanDirectPayload.senderRole = msg.senderRole;
          if (typeof msg.userEmail === 'string' && msg.userEmail.trim()) {
            cleanDirectPayload.userEmail = msg.userEmail.trim();
          }
          if (typeof msg.userAccountNumber === 'string' && msg.userAccountNumber.trim()) {
            cleanDirectPayload.userAccountNumber = msg.userAccountNumber.trim();
          }
          if (apiSavedStatus !== 'read' && apiSavedStatus !== 'delivered' && msg.status !== 'read' && msg.status !== 'delivered') {
            cleanDirectPayload.status = 'sent';
          }
          if (isSafeClientAttachmentUrl(msg.attachmentUrl)) {
            cleanDirectPayload.attachmentUrl = msg.attachmentUrl.trim();
            if (msg.attachmentType === 'image' || msg.attachmentType === 'document') {
              cleanDirectPayload.attachmentType = msg.attachmentType;
            }
            if (typeof msg.attachmentName === 'string' && msg.attachmentName.trim()) {
              cleanDirectPayload.attachmentName = msg.attachmentName.trim();
            }
            if (typeof msg.attachmentSize === 'number' && Number.isFinite(msg.attachmentSize) && msg.attachmentSize >= 0) {
              cleanDirectPayload.attachmentSize = msg.attachmentSize;
            }
          }
          await setDoc(docRef, cleanDirectPayload, { merge: true });
        } else {
          await setDoc(docRef, {
            ...msg,
            syncedAt: nowIso,
          }, { merge: true });
        }
        firestorePersisted = true;
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, path);
      }
    }

    return apiPersisted || firestorePersisted;
  },

  /**
   * Permanently update a user's account status (active vs frozen) across Firestore & localStorage
   */
  async updateUserStatus(userId: string, status: 'active' | 'frozen'): Promise<boolean> {
    if (!userId) return false;
    try {
      // 1. Update localStorage accounts directory
      if (typeof window !== 'undefined') {
        const localDirRaw = localStorage.getItem('monvera_accounts_directory');
        if (localDirRaw) {
          const list: UserProfile[] = JSON.parse(localDirRaw);
          const updated = list.map((u) => (u.id === userId || u.email === userId ? { ...u, status } : u));
          localStorage.setItem('monvera_accounts_directory', JSON.stringify(updated));
        }

        // 2. Update persistent frozen accounts registry
        const frozenRaw = localStorage.getItem('monvera_frozen_accounts');
        const frozenSet = new Set<string>(frozenRaw ? JSON.parse(frozenRaw) : []);
        if (status === 'frozen') {
          frozenSet.add(userId);
        } else {
          frozenSet.delete(userId);
        }
        localStorage.setItem('monvera_frozen_accounts', JSON.stringify(Array.from(frozenSet)));

        // 3. Update current user in session if matches
        const currRaw = localStorage.getItem('monvera_current_user');
        if (currRaw) {
          const curr = JSON.parse(currRaw);
          if (curr.id === userId || curr.email === userId) {
            localStorage.setItem('monvera_current_user', JSON.stringify({ ...curr, status }));
          }
        }

        // 4. Notify all components immediately
        window.dispatchEvent(new CustomEvent('monvera_user_status_changed', { detail: { userId, status } }));
      }

      // 5. Update Firestore
      if (db) {
        const userRef = doc(db, 'users', userId);
        await setDoc(userRef, { status, statusUpdatedAt: new Date().toISOString() }, { merge: true });
      }
      return true;
    } catch (err) {
      console.error('[FirestoreSync] Failed to update user status:', err);
      return false;
    }
  },

  /**
   * Fetch all WhatsApp Live Chat messages for a user with 3-tier persistence (LocalStorage + Server API + Firestore)
   */
  async getChatMessagesForUser(userId: string): Promise<ChatMessage[]> {
    if (!userId) return [];
    const map = new Map<string, ChatMessage>();

    const mergeMsg = (incoming: ChatMessage) => {
      if (!incoming || !incoming.id || incoming.userId !== userId) return;
      const existing = map.get(incoming.id);
      if (!existing) {
        map.set(incoming.id, incoming);
      } else {
        map.set(incoming.id, reconcileClientChatMessage(existing, incoming));
      }
    };

    // 1. Read from localStorage first (strictly owned by userId)
    try {
      const localStr = localStorage.getItem(`monvera_chat_${userId}`);
      if (localStr) {
        const localList: ChatMessage[] = JSON.parse(localStr);
        if (Array.isArray(localList)) {
          localList.forEach(mergeMsg);
        }
      }
    } catch {}

    // 2. Fetch from backend API with auth headers & configured endpoint
    try {
      if (typeof window !== 'undefined' && typeof fetch !== 'undefined') {
        const headers = await this._getSyncHeaders();
        delete headers['Content-Type'];
        const targetUrl = await this._resolveApiEndpoint(`/api/support/messages?userId=${encodeURIComponent(userId)}`);
        const res = await fetch(targetUrl, { headers });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.messages)) {
            data.messages.forEach(mergeMsg);
          }
        } else {
          console.warn('[FirestoreSync.getChatMessagesForUser] API fetch status:', res.status);
        }
      }
    } catch (err: any) {
      console.warn('[FirestoreSync.getChatMessagesForUser] API fetch error:', err?.message || err);
    }

    // 3. Fetch from Firestore if available (strictly owned by userId)
    if (db) {
      try {
        const msgCol = collection(db, 'support_messages');
        const q = query(msgCol, where('userId', '==', userId));
        const snap = await getDocs(q);
        snap.forEach((d) => {
          const item = d.data() as ChatMessage;
          if (item && (item.id || d.id)) {
            mergeMsg({ ...item, id: item.id || d.id });
          }
        });
      } catch (err) {
        console.warn('[Firestore] Error loading chat messages:', err);
      }
    }

    const merged = Array.from(map.values()).sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
    );

    // Save back to local cache
    try {
      localStorage.setItem(`monvera_chat_${userId}`, JSON.stringify(merged));
    } catch {}

    return merged;
  },

  /**
   * Clear support chat localStorage caches on logout or user switch without touching unrelated app preferences
   */
  clearSupportChatCache(options?: { userId?: string; keepUserId?: string }): void {
    clearSupportChatLocalCache(options);
  },

  /**
   * Subscribe to real-time WhatsApp Live Chat updates for a user
   */
  subscribeToChatMessages(userId: string, onUpdate: (messages: ChatMessage[]) => void): () => void {
    if (!userId) return () => {};

    const readCachedMessages = (): ChatMessage[] => {
      try {
        const localStr = localStorage.getItem(`monvera_chat_${userId}`);
        if (localStr) {
          const cached: ChatMessage[] = JSON.parse(localStr);
          const owned = Array.isArray(cached) ? cached.filter((m) => m && m.userId === userId) : [];
          return owned.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
        }
      } catch {}
      return [];
    };

    // 1. Synchronous 0ms immediate emission from local cache so the user sees past chats instantly
    const initialCached = readCachedMessages();
    if (initialCached.length > 0) {
      onUpdate(initialCached);
    }

    const handleLocalBroadcast = (e?: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (detail?.userId && detail.userId !== userId) return;
      if (db) {
        const cached = readCachedMessages();
        if (cached.length > 0) onUpdate(cached);
      } else {
        this.getChatMessagesForUser(userId).then(onUpdate).catch(() => {});
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_chat_update', handleLocalBroadcast);
      window.addEventListener('storage', handleLocalBroadcast);
    }

    let fallbackInterval: number | undefined;
    const startFallbackPolling = () => {
      if (fallbackInterval !== undefined || typeof window === 'undefined') return;
      this.getChatMessagesForUser(userId).then((list) => {
        if (list && list.length > 0) onUpdate(list);
      }).catch(() => {});
      fallbackInterval = window.setInterval(() => {
        this.getChatMessagesForUser(userId).then(onUpdate).catch(() => {});
      }, 15000);
    };

    if (!db) {
      startFallbackPolling();
      return () => {
        if (fallbackInterval !== undefined) window.clearInterval(fallbackInterval);
        if (typeof window !== 'undefined') {
          window.removeEventListener('monvera_chat_update', handleLocalBroadcast);
          window.removeEventListener('storage', handleLocalBroadcast);
        }
      };
    }

    try {
      const msgCol = collection(db, 'support_messages');
      const q = query(msgCol, where('userId', '==', userId));
      const unsubscribe = onSnapshot(
        q,
        (snap) => {
          const map = new Map<string, ChatMessage>();
          // Preserve all known local messages belonging strictly to userId
          try {
            const raw = localStorage.getItem(`monvera_chat_${userId}`);
            if (raw) {
              const localList: ChatMessage[] = JSON.parse(raw);
              if (Array.isArray(localList)) {
                localList.forEach((m) => {
                  if (m && m.id && m.userId === userId) map.set(m.id, m);
                });
              }
            }
          } catch {}

          // Merge live snapshot messages belonging strictly to userId
          snap.forEach((d) => {
            const item = d.data() as ChatMessage;
            const id = item?.id || d.id;
            if (id && item?.userId === userId) {
              const existing = map.get(id);
              const normalizedIncoming = { ...item, id };
              map.set(id, existing ? reconcileClientChatMessage(existing, normalizedIncoming) : normalizedIncoming);
            }
          });

          const list = Array.from(map.values()).sort(
            (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
          );

          try {
            localStorage.setItem(`monvera_chat_${userId}`, JSON.stringify(list));
          } catch {}

          onUpdate(list);
        },
        (error) => {
          console.warn('[Firestore live chat subscription notice]:', error);
          startFallbackPolling();
        }
      );
      return () => {
        if (fallbackInterval !== undefined) window.clearInterval(fallbackInterval);
        if (typeof window !== 'undefined') {
          window.removeEventListener('monvera_chat_update', handleLocalBroadcast);
          window.removeEventListener('storage', handleLocalBroadcast);
        }
        if (typeof unsubscribe === 'function') unsubscribe();
      };
    } catch (err) {
      console.warn('[Firestore] Error subscribing to live chat:', err);
      startFallbackPolling();
      return () => {
        if (fallbackInterval !== undefined) window.clearInterval(fallbackInterval);
        if (typeof window !== 'undefined') {
          window.removeEventListener('monvera_chat_update', handleLocalBroadcast);
          window.removeEventListener('storage', handleLocalBroadcast);
        }
      };
    }
  },

  /**
   * Subscribe to ALL WhatsApp Live Chat messages across all customers (For Admin Dashboard)
   * Uses the real-time Firestore listener without background polling when healthy,
   * falling back to visibility-aware server polling only when Firestore is unavailable or errors.
   */
  subscribeToAllChatMessages(
    onUpdate: (messages: ChatMessage[]) => void,
    onError?: (errorMessage: string) => void,
    options?: {
      firestoreDb?: any;
      onSnapshotFn?: (
        ref: any,
        onNext: (snap: any) => void,
        onError: (error: any) => void
      ) => () => void;
      fetchBackendMessagesFn?: () => Promise<ChatMessage[] | null>;
    }
  ): () => void {
    let isDisposed = false;
    let pollInterval: number | undefined;
    let isFallbackPollingActive = false;
    let isPollingInFlight = false;
    let waitingForVisible = false;
    const apiMsgMap = new Map<string, ChatMessage>();
    const firestoreMsgMap = new Map<string, ChatMessage>();

    const mergeAndEmit = () => {
      if (isDisposed) return;
      const merged = new Map<string, ChatMessage>();
      const applyMessage = (incoming: ChatMessage) => {
        if (!incoming || !incoming.id || !incoming.userId) return;
        const existing = merged.get(incoming.id);
        if (!existing) {
          merged.set(incoming.id, incoming);
        } else {
          const resolvedStatus =
            existing.status === 'read' || incoming.status === 'read'
              ? ('read' as const)
              : incoming.status || existing.status;
          merged.set(incoming.id, { ...existing, ...incoming, status: resolvedStatus });
        }
      };

      // Authoritative sources only: never merge arbitrary stale localStorage keys into the admin support stream
      apiMsgMap.forEach(applyMessage);
      firestoreMsgMap.forEach(applyMessage);

      const sorted = Array.from(merged.values()).sort(
        (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
      );
      onUpdate(sorted);
    };

    const fetchFromBackendApi = async () => {
      if (isDisposed || isPollingInFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        waitingForVisible = true;
        return;
      }
      if (!options?.fetchBackendMessagesFn && (typeof window === 'undefined' || typeof fetch === 'undefined')) {
        return;
      }

      isPollingInFlight = true;
      waitingForVisible = false;
      try {
        if (options?.fetchBackendMessagesFn) {
          const customMsgs = await options.fetchBackendMessagesFn();
          if (Array.isArray(customMsgs) && !isDisposed) {
            apiMsgMap.clear();
            customMsgs.forEach((m: ChatMessage) => {
              if (m && m.id) apiMsgMap.set(m.id, m);
            });
            mergeAndEmit();
          }
          return;
        }

        const headers = await this._getSyncHeaders();
        delete headers['Content-Type'];
        const targetUrl = await this._resolveApiEndpoint('/api/support/messages');
        const res = await fetch(targetUrl, { headers });
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          const msg = errBody?.error || `HTTP ${res.status}`;
          console.warn('[FirestoreSync.subscribeToAllChatMessages] Backend API retrieval warning:', msg);
          if (firestoreMsgMap.size === 0) {
            onError?.(`Unable to sync support messages from server (${msg}).`);
          }
          return;
        }
        const data = await res.json();
        if (Array.isArray(data.messages) && !isDisposed) {
          apiMsgMap.clear();
          data.messages.forEach((m: ChatMessage) => {
            if (m && m.id) apiMsgMap.set(m.id, m);
          });
          mergeAndEmit();
        }
      } catch (err: any) {
        console.warn('[FirestoreSync.subscribeToAllChatMessages] Backend polling error:', err?.message || err);
        if (firestoreMsgMap.size === 0) {
          onError?.('Network issue syncing customer support messages.');
        }
      } finally {
        isPollingInFlight = false;
      }
    };

    const stopFallbackPolling = () => {
      isFallbackPollingActive = false;
      waitingForVisible = false;
      if (pollInterval !== undefined) {
        const clearFn = typeof window !== 'undefined' ? window.clearInterval.bind(window) : clearInterval;
        clearFn(pollInterval);
        pollInterval = undefined;
      }
    };

    const startFallbackPolling = () => {
      if (isDisposed || isFallbackPollingActive || pollInterval !== undefined) return;
      isFallbackPollingActive = true;
      void fetchFromBackendApi();
      const setIntervalFn =
        typeof window !== 'undefined' && typeof window.setInterval === 'function'
          ? window.setInterval.bind(window)
          : setInterval;
      pollInterval = setIntervalFn(() => {
        if (isDisposed || !isFallbackPollingActive) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          waitingForVisible = true;
          return;
        }
        void fetchFromBackendApi();
      }, 12000) as unknown as number;
    };

    const handleVisibilityChange = () => {
      if (isDisposed || !isFallbackPollingActive) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && waitingForVisible) {
        waitingForVisible = false;
        void fetchFromBackendApi();
      }
    };

    const handleLocalBroadcast = () => {
      mergeAndEmit();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_chat_update', handleLocalBroadcast);
      window.addEventListener('storage', handleLocalBroadcast);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    // Initial emission from authoritative in-memory API/Firestore maps only (no stale localStorage merging)
    mergeAndEmit();

    let unsubscribeFirestore: (() => void) | undefined;
    const targetDb = options && 'firestoreDb' in options ? options.firestoreDb : db;
    const subscribeFn = options?.onSnapshotFn || onSnapshot;

    if (!targetDb) {
      startFallbackPolling();
    } else {
      try {
        const msgCol =
          typeof targetDb.collection === 'function'
            ? targetDb.collection('support_messages')
            : collection(targetDb, 'support_messages');
        unsubscribeFirestore = subscribeFn(
          msgCol,
          (snap: any) => {
            if (isDisposed) return;
            stopFallbackPolling();
            firestoreMsgMap.clear();
            snap.forEach((d: any) => {
              const m = d.data() as ChatMessage;
              const id = m?.id || d.id;
              if (id && m) {
                firestoreMsgMap.set(id, { ...m, id });
              }
            });
            mergeAndEmit();
          },
          (error: any) => {
            if (isDisposed) return;
            console.warn('[Firestore all chat messages subscription note]:', error);
            onError?.('Real-time chat listener paused; using server polling fallback.');
            startFallbackPolling();
          }
        );
      } catch (err) {
        console.warn('[Firestore] Error subscribing to all chat messages:', err);
        onError?.('Real-time chat listener unavailable; using server polling fallback.');
        startFallbackPolling();
      }
    }

    return () => {
      isDisposed = true;
      stopFallbackPolling();
      if (typeof window !== 'undefined') {
        window.removeEventListener('monvera_chat_update', handleLocalBroadcast);
        window.removeEventListener('storage', handleLocalBroadcast);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      if (typeof unsubscribeFirestore === 'function') unsubscribeFirestore();
    };
  },

  /**
   * Update real-time typing status in Firestore & Local storage
   */
  async setTypingStatus(userId: string, isTyping: boolean, role: 'user' | 'admin'): Promise<void> {
    if (!userId) return;
    const nowIso = new Date().toISOString();
    try {
      const localKey = `monvera_typing_${userId}`;
      const existing = localStorage.getItem(localKey);
      const parsed = existing ? JSON.parse(existing) : {};
      if (role === 'admin') {
        parsed.adminTyping = isTyping;
        parsed.lastAdminTyping = nowIso;
      } else {
        parsed.userTyping = isTyping;
        parsed.lastUserTyping = nowIso;
      }
      localStorage.setItem(localKey, JSON.stringify(parsed));
    } catch {}

    if (!db) return;
    try {
      const typeRef = doc(db, 'support_typing', userId);
      const payload: Record<string, any> = role === 'admin'
        ? { adminTyping: isTyping, lastAdminTyping: nowIso }
        : { userTyping: isTyping, lastUserTyping: nowIso };
      await setDoc(typeRef, payload, { merge: true });
    } catch (err) {
      // Non-blocking typing update
    }
  },

  /**
   * Subscribe to typing indicators for a specific conversation
   */
  subscribeToTypingStatus(
    userId: string,
    onUpdate: (status: { adminTyping: boolean; userTyping: boolean }) => void
  ): () => void {
    if (!userId) return () => {};

    const checkLocal = () => {
      try {
        const raw = localStorage.getItem(`monvera_typing_${userId}`);
        if (raw) {
          const parsed = JSON.parse(raw);
          const now = Date.now();
          const lastA = parsed.lastAdminTyping ? new Date(parsed.lastAdminTyping).getTime() : 0;
          const lastU = parsed.lastUserTyping ? new Date(parsed.lastUserTyping).getTime() : 0;
          return {
            adminTyping: Boolean(parsed.adminTyping && now - lastA < 7000),
            userTyping: Boolean(parsed.userTyping && now - lastU < 7000),
          };
        }
      } catch {}
      return { adminTyping: false, userTyping: false };
    };

    if (!db) {
      onUpdate(checkLocal());
      const interval = setInterval(() => onUpdate(checkLocal()), 1500);
      return () => clearInterval(interval);
    }

    try {
      const typeRef = doc(db, 'support_typing', userId);
      const unsubscribe = onSnapshot(
        typeRef,
        (snap) => {
          if (snap.exists()) {
            const data = snap.data();
            const now = Date.now();
            const lastA = data.lastAdminTyping ? new Date(data.lastAdminTyping).getTime() : 0;
            const lastU = data.lastUserTyping ? new Date(data.lastUserTyping).getTime() : 0;
            onUpdate({
              adminTyping: Boolean(data.adminTyping && now - lastA < 7000),
              userTyping: Boolean(data.userTyping && now - lastU < 7000),
            });
          } else {
            onUpdate(checkLocal());
          }
        },
        () => {
          onUpdate(checkLocal());
        }
      );
      return unsubscribe;
    } catch (err) {
      return () => {};
    }
  },

  /**
   * Mark messages as read for a customer conversation
   */
  async markChatMessagesAsRead(userId: string, reader: 'admin' | 'user'): Promise<void> {
    if (!userId) return;
    const readAt = new Date().toISOString();
    try {
      const localKey = `monvera_chat_${userId}`;
      const raw = localStorage.getItem(localKey);
      if (raw) {
        const list: ChatMessage[] = JSON.parse(raw);
        const updated = list.map((m) => {
          if (reader === 'admin' && m.sender === 'user') return { ...m, status: 'read' as const };
          if (reader === 'user' && m.sender === 'support') return { ...m, status: 'read' as const };
          return m;
        });
        localStorage.setItem(localKey, JSON.stringify(updated));
      }

      const globalKey = 'monvera_all_chat_messages';
      const gRaw = localStorage.getItem(globalKey);
      if (gRaw) {
        const gList: ChatMessage[] = JSON.parse(gRaw);
        const gUpdated = gList.map((m) => {
          if (m.userId !== userId) return m;
          if (reader === 'admin' && m.sender === 'user') return { ...m, status: 'read' as const };
          if (reader === 'user' && m.sender === 'support') return { ...m, status: 'read' as const };
          return m;
        });
        localStorage.setItem(globalKey, JSON.stringify(gUpdated));
      }
    } catch {}

    // Persist read state via backend API (server handles Admin SDK batch update & in-memory db)
    try {
      if (typeof window !== 'undefined' && typeof fetch !== 'undefined') {
        const headers = await this._getSyncHeaders();
        const targetUrl = await this._resolveApiEndpoint('/api/support/messages/read');
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ userId, role: reader }),
        });
        if (!res.ok) {
          console.warn('[FirestoreSync.markChatMessagesAsRead] API status:', res.status);
        }
      }
    } catch (err: any) {
      console.warn('[FirestoreSync.markChatMessagesAsRead] API error:', err?.message || err);
    }

    if (!db) return;
    try {
      const msgCol = collection(db, 'support_messages');
      const targetSender = reader === 'admin' ? 'user' : 'support';
      const q = query(msgCol, where('userId', '==', userId), where('sender', '==', targetSender));
      const snap = await getDocs(q);
      snap.forEach((d) => {
        const data = d.data() as ChatMessage;
        if (data.status !== 'read') {
          setDoc(d.ref, { status: 'read', readAt }, { merge: true }).catch(() => {});
        }
      });
    } catch {}
  },

  /**
   * --- PERMANENT LOAN PERSISTENCE & SYNC ---
   */
  async saveLoanApplication(loan: LoanApplication): Promise<{ success: boolean; error?: string }> {
    if (!loan || !loan.id) return { success: false, error: 'Invalid loan payload' };

    if (!db) return { success: true };

    const path = `loans/${loan.id}`;
    try {
      const loanRef = doc(db, 'loans', loan.id);
      const cleanData: Record<string, any> = {
        id: loan.id,
        userId: loan.userId,
        applicantName: loan.applicantName,
        applicantEmail: loan.applicantEmail,
        applicantPhone: loan.applicantPhone || '',
        permanentAccountNumber: loan.permanentAccountNumber,
        amount: Number(loan.amount),
        termMonths: Number(loan.termMonths),
        monthlyPayment: Number(loan.monthlyPayment),
        interestRateAPR: Number(loan.interestRateAPR),
        purpose: loan.purpose || '',
        employmentOrBusinessDetails: loan.employmentOrBusinessDetails || '',
        annualIncomeOrRevenue: loan.annualIncomeOrRevenue ? Number(loan.annualIncomeOrRevenue) : 0,
        collateralDescription: loan.collateralDescription || '',
        status: loan.status,
        userTransactionVolume: Number(loan.userTransactionVolume || 0),
        eligibilityTier: loan.eligibilityTier || 'Starter Credit Tier',
        rejectionReason: loan.rejectionReason || '',
        approvedAt: loan.approvedAt || '',
        approvedBy: loan.approvedBy || '',
        rejectedAt: loan.rejectedAt || '',
        rejectedBy: loan.rejectedBy || '',
        disbursedAt: loan.disbursedAt || '',
        disbursedAmount: loan.disbursedAmount ? Number(loan.disbursedAmount) : 0,
        totalRepaid: loan.totalRepaid ? Number(loan.totalRepaid) : 0,
        remainingBalance: loan.remainingBalance !== undefined ? Number(loan.remainingBalance) : Number(loan.amount),
        createdAt: loan.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await setDoc(loanRef, cleanData, { merge: true });
      return { success: true };
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
      return { success: false, error: 'Firestore loan save failed.' };
    }
  },

  async getLoansForUser(
    userId: string,
    _userAccountNumber?: string,
    _userEmail?: string
  ): Promise<LoanApplication[]> {
    if (!userId || !userId.trim()) return [];
    if (!db) return [];

    const path = 'loans';
    try {
      const colRef = collection(db, 'loans');
      const q = query(colRef, where('userId', '==', userId.trim()));
      const snap = await getDocs(q);
      const list: LoanApplication[] = [];
      snap.forEach((d) => {
        const item = d.data() as LoanApplication;
        if (item && item.id && item.userId === userId.trim()) {
          list.push(item);
        }
      });
      return list.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, path);
      return [];
    }
  },

  async getAllLoans(): Promise<LoanApplication[]> {
    if (!db) return [];

    const path = 'loans';
    try {
      const colRef = collection(db, 'loans');
      const snap = await getDocs(colRef);
      const list: LoanApplication[] = [];
      snap.forEach((d) => {
        const item = d.data() as LoanApplication;
        if (item && item.id) {
          list.push(item);
        }
      });
      return list.sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, path);
      return [];
    }
  },

  subscribeToLoans(onUpdate: (loans: LoanApplication[]) => void, userId?: string): () => void {
    if (!db) {
      return () => {};
    }
    try {
      const colRef = collection(db, 'loans');

      // 1. Scoped customer subscription: query strictly by authenticated Firebase UID
      if (userId && userId.trim()) {
        const qLoans = query(colRef, where('userId', '==', userId.trim()));
        const unsubscribe = onSnapshot(
          qLoans,
          (snap) => {
            const list: LoanApplication[] = [];
            snap.forEach((d) => {
              const item = d.data() as LoanApplication;
              if (item && item.userId === userId.trim()) {
                list.push(item);
              }
            });
            list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            onUpdate(list);
          },
          (error) => {
            console.warn('[Firestore loans subscription notice]:', error);
          }
        );
        return unsubscribe;
      }

      // 2. Administrative view: event-driven + real-time collection snapshot
      const handleLoanEvent = () => {
        this.getAllLoans().then((all) => {
          if (all && all.length > 0) onUpdate(all);
        }).catch(() => {});
      };

      if (typeof window !== 'undefined') {
        window.addEventListener('monvera_loan_updated', handleLoanEvent);
      }

      let unsubSnapshot = () => {};
      try {
        unsubSnapshot = onSnapshot(
          colRef,
          (snap) => {
            const list: LoanApplication[] = [];
            snap.forEach((d) => list.push(d.data() as LoanApplication));
            list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            onUpdate(list);
          },
          (error) => {
            console.warn('[Firestore loans subscription notice]:', error);
          }
        );
      } catch (err) {
        console.warn('[Firestore] Error attaching loans listener:', err);
      }

      return () => {
        unsubSnapshot();
        if (typeof window !== 'undefined') {
          window.removeEventListener('monvera_loan_updated', handleLoanEvent);
        }
      };
    } catch (err) {
      console.warn('[Firestore] Error subscribing to loans:', err);
      return () => {};
    }
  },

  /**
   * Fetch authenticated user's investments strictly isolated by userId
   */
  async getUserInvestments(userId: string): Promise<InvestmentPlan[]> {
    if (!userId) return [];
    let localList: InvestmentPlan[] = [];
    try {
      const localStr = localStorage.getItem(`monvera_investments_${userId}`);
      if (localStr) localList = JSON.parse(localStr);
    } catch {}

    if (!db) return localList;

    const path = 'investments';
    try {
      const colRef = collection(db, 'investments');
      const q = query(colRef, where('userId', '==', userId));
      const snap = await getDocs(q);
      const list: InvestmentPlan[] = [];
      snap.forEach((d) => {
        const item = d.data() as InvestmentPlan;
        list.push({ ...item, id: item.id || d.id });
      });

      list.sort((a, b) => new Date(b.createdAt || b.startDate).getTime() - new Date(a.createdAt || a.startDate).getTime());
      try {
        localStorage.setItem(`monvera_investments_${userId}`, JSON.stringify(list));
      } catch {}
      return list;
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, path);
      return localList;
    }
  },

  /**
   * Real-time subscription to user's investments
   */
  subscribeToUserInvestments(userId: string, callback: (investments: InvestmentPlan[]) => void): () => void {
    if (!userId || !db) {
      this.getUserInvestments(userId).then(callback);
      return () => {};
    }

    try {
      const colRef = collection(db, 'investments');
      const q = query(colRef, where('userId', '==', userId));
      const unsubscribe = onSnapshot(
        q,
        (snap) => {
          const list: InvestmentPlan[] = [];
          snap.forEach((d) => {
            const item = d.data() as InvestmentPlan;
            list.push({ ...item, id: item.id || d.id });
          });
          list.sort((a, b) => new Date(b.createdAt || b.startDate).getTime() - new Date(a.createdAt || a.startDate).getTime());
          try {
            localStorage.setItem(`monvera_investments_${userId}`, JSON.stringify(list));
          } catch {}
          callback(list);
        },
        (err) => {
          console.warn('[Firestore] Investment subscription note:', err);
        }
      );
      return unsubscribe;
    } catch (err) {
      console.warn('[Firestore] Investment listener setup error:', err);
      this.getUserInvestments(userId).then(callback);
      return () => {};
    }
  },

  /**
   * Atomic Firestore Term Investment Creation Engine
   * Atomically reads balance, verifies sufficient funds, deducts checking, creates investment & ledger records
   */
  async createTermInvestmentDirect(params: {
    userId: string;
    termDays: InvestmentTermDays;
    amount: number;
    clientRequestId?: string;
    userAccountNumber?: string;
    fallbackBalances?: BalanceMetrics;
    fallbackUser?: any;
  }): Promise<{
    success: boolean;
    investment?: InvestmentPlan;
    balanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    const { userId, termDays, amount, clientRequestId, fallbackBalances } = params;

    // 1. Validate inputs
    if (!userId) {
      return { success: false, error: 'Customer ID is required.' };
    }

    const validTerms: InvestmentTermDays[] = [60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360];
    if (!validTerms.includes(Number(termDays) as InvestmentTermDays)) {
      return {
        success: false,
        error: `Invalid investment term. Supported Monvera terms are 60 to 360 days (${validTerms.join(', ')} days).`,
      };
    }

    const principal = Number(amount);
    if (isNaN(principal) || principal < 100) {
      return { success: false, error: 'Minimum term investment amount is $100.00.' };
    }

    // 2. Authentication check: if Firebase Auth user is present, ensure identity matches
    if (auth?.currentUser && auth.currentUser.uid !== userId) {
      return { success: false, error: 'Unauthorized: User identity does not match authenticated credentials.' };
    }

    // 3. Idempotency / Double-investment prevention (INVESTMENT FIX #4)
    const idempotencyKey = clientRequestId || `inv_req_${userId}_${termDays}_${principal}_${Math.floor(Date.now() / 15000)}`;
    if (inFlightInvestmentLocks.has(idempotencyKey)) {
      return { success: false, error: 'An investment request is already processing. Please wait.' };
    }
    inFlightInvestmentLocks.add(idempotencyKey);

    try {
      if (!db) {
        throw new Error('Firestore database instance is not available.');
      }

      const accRef = doc(db, 'accounts', userId);
      const invId = `inv_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
      const invRef = doc(db, 'investments', invId);

      const txId = `tx_inv_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
      const txRef = doc(db, 'transactions', txId);

      const notifId = `notif_inv_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
      const notifRef = doc(db, 'notifications', notifId);

      // Financial calculations (Fixed 4.50% interest every 24 hours across 60-360 days)
      const fixedDailyRate = 4.5;
      const expectedYield = Number((principal * (fixedDailyRate / 100) * termDays).toFixed(2));
      const expectedMaturityValue = Number((principal + expectedYield).toFixed(2));
      const nowIso = new Date().toISOString();
      const maturityIso = new Date(Date.now() + termDays * 24 * 60 * 60 * 1000).toISOString();

      const newPlan: InvestmentPlan = {
        id: invId,
        userId,
        planName: `Monvera ${termDays}-Day Term Investment`,
        termDays: Number(termDays) as InvestmentTermDays,
        amount: principal,
        apy: 4.5,
        dailyRate: fixedDailyRate,
        expectedYield,
        expectedMaturityValue,
        totalAccruedEarnings: 0,
        startDate: nowIso,
        maturityDate: maturityIso,
        status: 'ACTIVE',
        createdAt: nowIso,
      };

      const newTx: Transaction = {
        id: txId,
        referenceNumber: `MV-INV-${Math.floor(100000000 + Math.random() * 900000000)}`,
        type: 'INVESTMENT',
        amount: principal,
        currency: 'USD',
        status: 'COMPLETED',
        userId,
        senderUserId: userId,
        recipientUserId: userId,
        fee: 0.0,
        description: `Funded ${termDays}-Day Term Investment (4.50% interest / 24h)`,
        category: 'Investments',
        createdAt: nowIso,
        metadata: {
          investmentId: invId,
          termDays,
          dailyRate: fixedDailyRate,
          expectedYield,
          expectedMaturityValue,
        },
      };

      const newNotif: NotificationItem = {
        id: notifId,
        userId,
        title: 'Term Investment Activated',
        message: `Your $${principal.toLocaleString('en-US', {
          minimumFractionDigits: 2,
        })} ${termDays}-Day term investment is now active and earning 4.50% interest every 24 hours.`,
        type: 'TRANSACTION',
        severity: 'success',
        read: false,
        createdAt: nowIso,
        referenceId: newTx.referenceNumber,
      };

      let updatedMetrics: BalanceMetrics | null = null;

      // ATOMIC TRANSACTION: Read authoritative balance, deduct, write investment & transaction
      await runTransaction(db, async (transaction) => {
        const accSnap = await transaction.get(accRef);
        let currentChecking = 0;
        let currentSavings = 0;
        let currentInvested = 0;
        let currentAccrued = 0;
        let existingAccountsList: any[] = [];

        if (accSnap.exists()) {
          const accData = accSnap.data();
          currentChecking = Number(accData.checkingBalance ?? accData.availableBalance ?? 0);
          currentSavings = Number(accData.savingsBalance ?? accData.savings ?? 0);
          currentInvested = Number(accData.investedBalance ?? accData.investmentBalance ?? 0);
          currentAccrued = Number(accData.accruedEarnings ?? 0);
          if (Array.isArray(accData.accounts)) {
            existingAccountsList = accData.accounts;
          }
        } else {
          throw new Error('Authoritative account balance could not be found. Please ensure your account is initialized with valid funds.');
        }

        // Validate sufficient checking balance
        if (currentChecking < principal) {
          throw new Error(
            `Insufficient available checking balance ($${currentChecking.toLocaleString('en-US', {
              minimumFractionDigits: 2,
            })}). Please deposit or transfer funds to checking first.`
          );
        }

        const newChecking = Number((currentChecking - principal).toFixed(2));
        const newInvested = Number((currentInvested + principal).toFixed(2));
        const newTotal = Number((newChecking + currentSavings + newInvested + currentAccrued).toFixed(2));

        const updatedAccounts =
          existingAccountsList.length > 0
            ? existingAccountsList.map((a) => {
                if (a.type === 'CHECKING') {
                  return { ...a, balance: newChecking, availableBalance: newChecking };
                }
                if (a.type === 'INVESTMENT') {
                  return { ...a, balance: newInvested, investedBalance: newInvested };
                }
                return a;
              })
            : [
                {
                  id: `acc_chk_${userId}`,
                  userId,
                  type: 'CHECKING',
                  accountNumber: '1000000000',
                  routingNumber: '021000021',
                  currency: 'USD',
                  balance: newChecking,
                  availableBalance: newChecking,
                  investedBalance: 0,
                  pendingBalance: 0,
                  interestRateAPY: 1.25,
                  status: 'ACTIVE',
                  nickname: 'Monvera Premier Checking',
                },
                {
                  id: `acc_sav_${userId}`,
                  userId,
                  type: 'SAVINGS',
                  accountNumber: '1000000991',
                  routingNumber: '021000021',
                  currency: 'USD',
                  balance: currentSavings,
                  availableBalance: currentSavings,
                  investedBalance: 0,
                  pendingBalance: 0,
                  interestRateAPY: 4.85,
                  status: 'ACTIVE',
                  nickname: 'Monvera High-Yield Treasury',
                },
              ];

        updatedMetrics = {
          checkingBalance: newChecking,
          savingsBalance: currentSavings,
          investedBalance: newInvested,
          accruedEarnings: currentAccrued,
          totalBalance: newTotal,
          availableBalance: newChecking,
          pendingBalance: 0,
          accounts: updatedAccounts,
        };

        // Writes inside transaction
        transaction.set(
          accRef,
          {
            userId,
            ...updatedMetrics,
            updatedAt: nowIso,
          },
          { merge: true }
        );

        transaction.set(invRef, newPlan);
        transaction.set(txRef, newTx);
        transaction.set(notifRef, newNotif);
      });

      // Update local storage caches for fast UI response
      if (updatedMetrics) {
        try {
          localStorage.setItem(`monvera_balances_${userId}`, JSON.stringify(updatedMetrics));
          const currentInvs = await this.getUserInvestments(userId);
          const updatedInvs = [newPlan, ...currentInvs.filter((i) => i.id !== invId)];
          localStorage.setItem(`monvera_investments_${userId}`, JSON.stringify(updatedInvs));
        } catch {}
      }

      return {
        success: true,
        investment: newPlan,
        balanceMetrics: updatedMetrics || undefined,
      };
    } catch (err: any) {
      console.error('[Firestore] Investment creation error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to create term investment.',
      };
    } finally {
      // Clear in-flight lock after a short delay
      setTimeout(() => inFlightInvestmentLocks.delete(idempotencyKey), 4000);
    }
  },

  /**
   * Atomic Firestore Term Investment Maturity Engine
   * Verifies status, calculates total maturity payout (principal + expectedYield), credits checking, marks matured
   */
  async matureInvestmentDirect(
    investmentId: string,
    userId: string
  ): Promise<{
    success: boolean;
    investment?: InvestmentPlan;
    payoutAmount?: number;
    balanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    if (!investmentId || !userId) {
      return { success: false, error: 'Investment ID and User ID are required.' };
    }

    if (!db) {
      return { success: false, error: 'Firestore database instance is not available.' };
    }

    const invRef = doc(db, 'investments', investmentId);
    const accRef = doc(db, 'accounts', userId);

    const txId = `tx_mat_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
    const txRef = doc(db, 'transactions', txId);

    const notifId = `notif_mat_${Date.now().toString(36)}_${Math.random().toString(36).substring(2, 7)}`;
    const notifRef = doc(db, 'notifications', notifId);

    let updatedInv: InvestmentPlan | null = null;
    let payoutTotal = 0;
    let updatedMetrics: BalanceMetrics | null = null;
    const nowIso = new Date().toISOString();

    try {
      await runTransaction(db, async (transaction) => {
        const invSnap = await transaction.get(invRef);
        if (!invSnap.exists()) {
          throw new Error('Investment record not found.');
        }

        const inv = invSnap.data() as InvestmentPlan;
        if (inv.userId !== userId) {
          throw new Error('Unauthorized: Investment does not belong to this account.');
        }
        if (inv.status === 'MATURED') {
          throw new Error('Investment is already matured and settled.');
        }

        const nowMs = Date.now();
        const maturityMs = new Date(inv.maturityDate).getTime();
        if (nowMs < maturityMs) {
          throw new Error(
            `EARLY_MATURITY_REJECTED: Investment has not reached maturity date (${inv.maturityDate}). Current time is before maturity. Early settlement is strictly prohibited.`
          );
        }

        payoutTotal = inv.expectedMaturityValue || Number((inv.amount + (inv.expectedYield || 0)).toFixed(2));

        const accSnap = await transaction.get(accRef);
        let currentChecking = 0;
        let currentSavings = 0;
        let currentInvested = 0;
        let currentAccrued = 0;
        let existingAccountsList: any[] = [];

        if (accSnap.exists()) {
          const accData = accSnap.data();
          currentChecking = Number(accData.checkingBalance ?? accData.availableBalance ?? 0);
          currentSavings = Number(accData.savingsBalance ?? accData.savings ?? 0);
          currentInvested = Number(accData.investedBalance ?? accData.investmentBalance ?? 0);
          currentAccrued = Number(accData.accruedEarnings ?? 0);
          if (Array.isArray(accData.accounts)) {
            existingAccountsList = accData.accounts;
          }
        }

        const newChecking = Number((currentChecking + payoutTotal).toFixed(2));
        const newInvested = Number(Math.max(0, currentInvested - inv.amount).toFixed(2));
        const newTotal = Number((newChecking + currentSavings + newInvested + currentAccrued).toFixed(2));

        updatedMetrics = {
          checkingBalance: newChecking,
          savingsBalance: currentSavings,
          investedBalance: newInvested,
          accruedEarnings: currentAccrued,
          totalBalance: newTotal,
          availableBalance: newChecking,
          pendingBalance: 0,
          accounts: existingAccountsList.map((a) => {
            if (a.type === 'CHECKING') return { ...a, balance: newChecking, availableBalance: newChecking };
            if (a.type === 'INVESTMENT') return { ...a, balance: newInvested, investedBalance: newInvested };
            return a;
          }),
        };

        updatedInv = {
          ...inv,
          status: 'MATURED',
          totalAccruedEarnings: inv.expectedYield,
        };

        const maturityTx: Transaction = {
          id: txId,
          referenceNumber: `MV-MAT-${Math.floor(100000000 + Math.random() * 900000000)}`,
          type: 'INVESTMENT',
          amount: payoutTotal,
          currency: 'USD',
          status: 'COMPLETED',
          userId,
          senderUserId: userId,
          recipientUserId: userId,
          fee: 0.0,
          description: `Maturity Settlement: ${inv.planName} (Principal $${inv.amount.toFixed(2)} + Yield $${inv.expectedYield.toFixed(2)})`,
          category: 'Investments',
          createdAt: nowIso,
          metadata: {
            investmentId: inv.id,
            principal: inv.amount,
            yield: inv.expectedYield,
            payoutAmount: payoutTotal,
          },
        };

        const maturityNotif: NotificationItem = {
          id: notifId,
          userId,
          title: 'Investment Matured & Settled',
          message: `Your ${inv.termDays}-Day term investment matured! $${payoutTotal.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} has been credited to your Checking account.`,
          type: 'TRANSACTION',
          severity: 'success',
          read: false,
          createdAt: nowIso,
          referenceId: maturityTx.referenceNumber,
        };

        transaction.set(accRef, { userId, ...updatedMetrics, updatedAt: nowIso }, { merge: true });
        transaction.set(invRef, updatedInv, { merge: true });
        transaction.set(txRef, maturityTx);
        transaction.set(notifRef, maturityNotif);
      });

      if (updatedMetrics) {
        try {
          localStorage.setItem(`monvera_balances_${userId}`, JSON.stringify(updatedMetrics));
        } catch {}
      }

      return {
        success: true,
        investment: updatedInv || undefined,
        payoutAmount: payoutTotal,
        balanceMetrics: updatedMetrics || undefined,
      };
    } catch (err: any) {
      console.error('[Firestore] Investment maturity error:', err);
      return {
        success: false,
        error: err?.message || 'Failed to settle matured investment.',
      };
    }
  },

  /**
   * --- CARD PERSISTENCE & ATOMIC ISSUANCE ENGINE ---
   */
  async getUserCards(userId: string): Promise<CardItem[]> {
    if (!userId) return [];
    let localCards: CardItem[] = [];
    try {
      const raw = localStorage.getItem(`monvera_cards_${userId}`);
      if (raw) localCards = JSON.parse(raw);
    } catch {}

    if (!db) return localCards;

    try {
      const cardCol = collection(db, 'cards');
      const q = query(cardCol, where('userId', '==', userId));
      const snap = await getDocs(q);
      const fsCards: CardItem[] = [];
      snap.forEach((d) => {
        fsCards.push(d.data() as CardItem);
      });

      const map = new Map<string, CardItem>();
      localCards.forEach((c) => {
        if (c && c.id) map.set(c.id, c);
      });
      fsCards.forEach((c) => {
        if (c && c.id) map.set(c.id, c);
      });
      const merged = Array.from(map.values());
      try {
        localStorage.setItem(`monvera_cards_${userId}`, JSON.stringify(merged));
      } catch {}
      return merged;
    } catch (err) {
      console.warn('[Firestore] Error fetching user cards:', err);
      return localCards;
    }
  },

  async toggleCardFreezeDirect(cardId: string, userId?: string): Promise<{ success: boolean; card?: CardItem; error?: string }> {
    let targetCard: CardItem | null = null;
    if (userId) {
      const userCards = await this.getUserCards(userId);
      targetCard = userCards.find((c) => c.id === cardId) || null;
    }

    if (!targetCard && db) {
      try {
        const snap = await getDoc(doc(db, 'cards', cardId));
        if (snap.exists()) targetCard = snap.data() as CardItem;
      } catch {}
    }

    if (!targetCard) return { success: false, error: 'Card not found.' };

    const newStatus: 'ACTIVE' | 'FROZEN' = targetCard.status === 'ACTIVE' ? 'FROZEN' : 'ACTIVE';
    const updatedCard: CardItem = { ...targetCard, status: newStatus };

    await this.saveCard(updatedCard);

    const notif: NotificationItem = {
      id: `notif_card_toggle_${Date.now()}`,
      userId: targetCard.userId,
      title: `Card ${newStatus === 'FROZEN' ? 'Frozen' : 'Reactivated'}`,
      message: `Your ${targetCard.cardTier} (•••• ${targetCard.maskedNumber.slice(-4)}) has been ${
        newStatus === 'FROZEN' ? 'locked' : 'unlocked'
      }.`,
      type: 'SECURITY',
      severity: newStatus === 'FROZEN' ? 'warning' : 'success',
      read: false,
      createdAt: new Date().toISOString(),
    };
    this.saveNotification(notif).catch(() => {});

    return { success: true, card: updatedCard };
  },

  async updateCardLimitsDirect(
    cardId: string,
    updates: {
      dailyLimit?: number;
      monthlyLimit?: number;
      international?: boolean;
      online?: boolean;
      atm?: boolean;
    },
    userId?: string
  ): Promise<{ success: boolean; card?: CardItem; error?: string }> {
    let targetCard: CardItem | null = null;
    if (userId) {
      const userCards = await this.getUserCards(userId);
      targetCard = userCards.find((c) => c.id === cardId) || null;
    }

    if (!targetCard && db) {
      try {
        const snap = await getDoc(doc(db, 'cards', cardId));
        if (snap.exists()) targetCard = snap.data() as CardItem;
      } catch {}
    }

    if (!targetCard) return { success: false, error: 'Card not found.' };

    const updatedCard: CardItem = {
      ...targetCard,
      spendingLimitDaily: updates.dailyLimit !== undefined ? updates.dailyLimit : targetCard.spendingLimitDaily,
      spendingLimitMonthly: updates.monthlyLimit !== undefined ? updates.monthlyLimit : targetCard.spendingLimitMonthly,
      internationalEnabled: updates.international !== undefined ? updates.international : targetCard.internationalEnabled,
      onlineEnabled: updates.online !== undefined ? updates.online : targetCard.onlineEnabled,
      atmEnabled: updates.atm !== undefined ? updates.atm : targetCard.atmEnabled,
    };

    await this.saveCard(updatedCard);
    return { success: true, card: updatedCard };
  },

  async createCardDirect(params: {
    userId: string;
    cardHolderName?: string;
    phone?: string;
    cardType?: 'PHYSICAL' | 'VIRTUAL';
    cardTier?: string;
    brand?: 'VISA' | 'MASTERCARD';
    spendingLimitMonthly?: number;
    spendingLimitDaily?: number;
    colorScheme?: string;
    userAccountNumber?: string;
    fallbackBalances?: BalanceMetrics;
    fallbackUser?: any;
  }): Promise<{
    success: boolean;
    card?: CardItem;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    const { userId } = params;
    if (!userId) return { success: false, error: 'User ID is required.' };

    const issuanceFee = 2.0; // $2.00 card fee

    // 1. Read authoritative Firestore account balance first
    const authoritativeBalances = await this.getAccountBalances(userId, params.userAccountNumber);
    const currentMetrics = authoritativeBalances || params.fallbackBalances;

    // 2. Determine actual checking balance from authoritative state (no localStorage financial fallback)
    const currentChecking = currentMetrics ? Number(currentMetrics.checkingBalance) || 0 : 0;
    const currentSavings = currentMetrics ? Number(currentMetrics.savingsBalance) || 0 : 0;
    const currentInvested = currentMetrics ? Number(currentMetrics.investedBalance) || 0 : 0;
    const currentAccrued = currentMetrics ? Number(currentMetrics.accruedEarnings) || 0 : 0;
    const currentTotal = currentMetrics ? Number(currentMetrics.totalBalance) || (currentChecking + currentSavings) : 0;
    const accountsList: any[] = (currentMetrics && Array.isArray(currentMetrics.accounts)) ? currentMetrics.accounts : [];

    // 3. Require checkingBalance >= issuanceFee: reject immediately if insufficient
    if (currentChecking < issuanceFee) {
      return {
        success: false,
        error: `Insufficient checking balance ($${currentChecking.toFixed(2)}). Card issuance requires a $${issuanceFee.toFixed(2)} account setup fee.`,
      };
    }

    // 4. If sufficient: deduct exactly the issuance fee
    const newChecking = Number((currentChecking - issuanceFee).toFixed(2));
    const newTotal = Number((currentTotal - issuanceFee).toFixed(2));

    // Generate valid 16-digit card number
    const brand = params.brand || (params.cardTier?.toLowerCase().includes('mastercard') ? 'MASTERCARD' : 'VISA');
    const prefix = brand === 'MASTERCARD' ? '5' : '4';
    const part1 = prefix + Math.floor(100 + Math.random() * 900);
    const part2 = Math.floor(1000 + Math.random() * 9000).toString();
    const part3 = Math.floor(1000 + Math.random() * 9000).toString();
    const part4 = Math.floor(1000 + Math.random() * 9000).toString();
    const completeNumber = `${part1} ${part2} ${part3} ${part4}`;
    const maskedNumber = `•••• •••• •••• ${part4}`;

    const now = new Date();
    const expMonth = String(now.getMonth() + 1).padStart(2, '0');
    const expYear = String((now.getFullYear() + 5) % 100).padStart(2, '0');
    const expiryDate = `${expMonth}/${expYear}`;
    const cvv = String(Math.floor(100 + Math.random() * 900));

    const cardId = `crd_${userId}_${Date.now()}`;
    const holderName = (params.cardHolderName || 'VALUED CUSTOMER').toUpperCase().trim();
    const dailyLimit = params.spendingLimitDaily || 20000;
    const monthlyLimit = params.spendingLimitMonthly || 20000;
    const brandName = brand === 'MASTERCARD' ? 'Mastercard' : 'Visa';
    const defaultTier = params.cardTier || `Monvera ${brandName} Elite`;

    const newCard: CardItem = {
      id: cardId,
      userId,
      cardHolderName: holderName,
      cardNumber: completeNumber,
      maskedNumber,
      fullNumberMasked: completeNumber,
      expiryDate,
      cvvMasked: cvv,
      cardType: params.cardType || 'PHYSICAL',
      cardTier: defaultTier,
      brand,
      status: 'ACTIVE',
      spendingLimitDaily: dailyLimit,
      spendingLimitMonthly: monthlyLimit,
      currentDailySpend: 0,
      internationalEnabled: true,
      onlineEnabled: true,
      atmEnabled: true,
      contactlessEnabled: true,
      colorScheme: (params.colorScheme as any) || 'obsidian',
    };

    const nowIso = new Date().toISOString();
    const txId = `tx_card_fee_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const cardFeeTx: Transaction = {
      id: txId,
      referenceNumber: `MV-CRD-${Math.floor(100000000 + Math.random() * 900000000)}`,
      type: 'FEE',
      amount: issuanceFee,
      currency: 'USD',
      status: 'COMPLETED',
      userId,
      senderUserId: userId,
      fee: 0,
      description: `Monvera ${brandName} Card Issuance Fee ($2.00)`,
      category: 'Transfers',
      createdAt: nowIso,
      metadata: { cardId, brand, cardTier: defaultTier },
    };

    const cardNotif: NotificationItem = {
      id: `notif_${Date.now()}_card_created`,
      userId,
      title: `${brandName} Card Issued & Activated`,
      message: `Your new ${newCard.cardTier} (${brandName} • ${completeNumber}) has been successfully created and linked with a $${dailyLimit.toLocaleString()} daily transaction limit. $2.00 card creation fee deducted.`,
      type: 'TRANSACTION',
      severity: 'success',
      read: false,
      createdAt: nowIso,
      referenceId: cardFeeTx.referenceNumber,
    };

    const updatedAccounts = accountsList.map((a: any) => {
      if (a.type === 'CHECKING') {
        return {
          ...a,
          balance: newChecking,
          availableBalance: newChecking,
        };
      }
      return a;
    });

    const updatedMetrics: BalanceMetrics = {
      checkingBalance: newChecking,
      savingsBalance: currentSavings,
      investedBalance: currentInvested,
      accruedEarnings: currentAccrued,
      totalBalance: newTotal,
      availableBalance: newChecking,
      pendingBalance: 0,
      accounts: updatedAccounts,
    };

    // Immediately persist to local storage cache so balance deduction is instant
    if (typeof window !== 'undefined') {
      try {
        localStorage.setItem(`monvera_balances_${userId}`, JSON.stringify(updatedMetrics));
        localStorage.setItem('monvera_account_balances', JSON.stringify(updatedMetrics));

        const rawCards = localStorage.getItem(`monvera_cards_${userId}`);
        const cList: CardItem[] = rawCards ? JSON.parse(rawCards) : [];
        localStorage.setItem(
          `monvera_cards_${userId}`,
          JSON.stringify([newCard, ...cList.filter((c) => c.id !== newCard.id)])
        );

        const rawTx = localStorage.getItem(`monvera_transactions_${userId}`);
        const tList: Transaction[] = rawTx ? JSON.parse(rawTx) : [];
        localStorage.setItem(
          `monvera_transactions_${userId}`,
          JSON.stringify([cardFeeTx, ...tList.filter((t) => t.id !== cardFeeTx.id)])
        );
      } catch {}

      // Broadcast real-time balance and notification events across the window and all tabs
      window.dispatchEvent(
        new CustomEvent('monvera_balance_updated', {
          detail: { balanceMetrics: updatedMetrics, userId },
        })
      );
      window.dispatchEvent(
        new CustomEvent('monvera_card_created', {
          detail: { card: newCard, userId },
        })
      );
      try {
        const syncChannel = new BroadcastChannel('monvera_sync_channel');
        syncChannel.postMessage({
          balanceMetrics: updatedMetrics,
          notification: cardNotif,
          card: newCard,
          userId,
        });
      } catch {}
    }

    // Save notification so notification bell receives info immediately
    await this.saveNotification(cardNotif);

    // Save card into Firestore & cache in non-blocking manner
    this.saveCard(newCard).catch(() => {});

    // Sync debited balance and transaction records to Firestore non-blockingly without throwing permission errors
    if (db) {
      try {
        const accRef = doc(db, 'accounts', userId);
        const cardRef = doc(db, 'cards', cardId);
        const txRef = doc(db, 'transactions', txId);
        const notifRef = doc(db, 'notifications', cardNotif.id);

        setDoc(accRef, { userId, ...updatedMetrics, updatedAt: nowIso }, { merge: true }).catch(() => {});
        setDoc(cardRef, newCard, { merge: true }).catch(() => {});
        setDoc(txRef, cardFeeTx, { merge: true }).catch(() => {});
        setDoc(notifRef, cardNotif, { merge: true }).catch(() => {});
      } catch (err) {
        console.warn('[Firestore] Non-blocking permission note on card creation sync:', err);
      }
    }

    return {
      success: true,
      card: newCard,
      transaction: cardFeeTx,
      balanceMetrics: updatedMetrics,
    };
  },

  /**
   * Permanently reverses an expired or cancelled pending withdrawal in Firestore & local state,
   * restoring the exact debited funds back to the user's dashboard balance immediately.
   */
  /**
   * Permanently reverses an expired or cancelled pending withdrawal in Firestore & local state,
   * restoring the exact debited funds back to the user's dashboard balance atomically inside ONE transaction.
   */
  async reversePendingWithdrawal(txIdOrRef: string, userId: string): Promise<boolean> {
    if (!txIdOrRef || !userId) return false;
    if (inFlightReversals.has(txIdOrRef)) return false;
    inFlightReversals.add(txIdOrRef);

    try {
      if (!db) {
        console.warn('[firestoreSync] Database unavailable for withdrawal reversal.');
        return false;
      }

      // Resolve transaction document ID if a referenceNumber was supplied
      let txDocId = txIdOrRef;
      const directRef = doc(db, 'transactions', txIdOrRef);
      const directSnap = await getDoc(directRef);
      if (directSnap.exists()) {
        txDocId = directSnap.id;
      } else {
        const q = query(collection(db, 'transactions'), where('referenceNumber', '==', txIdOrRef));
        const qSnap = await getDocs(q);
        if (!qSnap.empty) {
          txDocId = qSnap.docs[0].id;
        } else {
          const userTxs = await this.getTransactionsForUser(userId);
          const found = userTxs.find((t) => t.id === txIdOrRef || t.referenceNumber === txIdOrRef);
          if (found) {
            txDocId = found.id;
          } else {
            return false;
          }
        }
      }

      if (inFlightReversals.has(txDocId) && txDocId !== txIdOrRef) {
        return false;
      }
      inFlightReversals.add(txDocId);

      const txRef = doc(db, 'transactions', txDocId);
      const accRef = doc(db, 'accounts', userId);
      const nowIso = new Date().toISOString();

      let restoredBalances: BalanceMetrics | null = null;
      let finalReversedTx: Transaction | null = null;
      let txAmount = 0;

      await runTransaction(db, async (tx) => {
        // 1. Read transaction document
        const txSnap = await tx.get(txRef);

        // 2. Verify transaction exists
        if (!txSnap.exists()) {
          throw new Error('TX_NOT_FOUND');
        }

        const txData = txSnap.data() as Transaction;

        // 3. Verify status == 'PENDING'
        if (txData.status !== 'PENDING') {
          throw new Error('TX_NOT_PENDING');
        }

        // 4. Verify isReversed != true
        if (txData.metadata?.isReversed === true) {
          throw new Error('TX_ALREADY_REVERSED');
        }

        // 5. Verify transaction type == 'WITHDRAWAL'
        if (txData.type !== 'WITHDRAWAL') {
          throw new Error('TX_NOT_WITHDRAWAL');
        }

        // 6. Read account document: accounts/{userId}
        const accSnap = await tx.get(accRef);

        // 7. Verify account exists
        if (!accSnap.exists()) {
          throw new Error('ACCOUNT_NOT_FOUND');
        }

        const accData = accSnap.data();
        txAmount = Number(txData.amount || 0);
        if (txAmount <= 0) {
          throw new Error('INVALID_TX_AMOUNT');
        }

        // 8. Calculate restored balance
        const isChecking = txData.metadata?.sourceAccountType !== 'SAVINGS';
        const currentChecking = Number(accData.checkingBalance ?? accData.availableBalance ?? 0);
        const currentSavings = Number(accData.savingsBalance ?? accData.savings ?? 0);
        const currentInvested = Number(accData.investedBalance ?? accData.investmentBalance ?? 0);
        const currentAccrued = Number(accData.accruedEarnings ?? 0);

        const restoredChecking = isChecking
          ? Number((currentChecking + txAmount).toFixed(2))
          : currentChecking;
        const restoredSavings = !isChecking
          ? Number((currentSavings + txAmount).toFixed(2))
          : currentSavings;

        const newTotal = Number((restoredChecking + restoredSavings + currentInvested + currentAccrued).toFixed(2));
        const newAvailable = restoredChecking;

        let accountsList = Array.isArray(accData.accounts) && accData.accounts.length > 0 ? [...accData.accounts] : [];
        const updatedAccounts = accountsList.length > 0
          ? accountsList.map((a: any) => {
              if (a.type === (isChecking ? 'CHECKING' : 'SAVINGS')) {
                const bal = isChecking ? restoredChecking : restoredSavings;
                const avail = isChecking ? restoredChecking : Number(a.availableBalance ?? bal);
                return { ...a, balance: bal, availableBalance: avail };
              }
              return a;
            })
          : [
              {
                id: `acc_chk_${userId}`,
                userId,
                type: 'CHECKING',
                accountNumber: '1000000000',
                routingNumber: '021000021',
                currency: 'USD',
                balance: restoredChecking,
                availableBalance: restoredChecking,
                investedBalance: 0,
                pendingBalance: 0,
                interestRateAPY: 1.25,
                status: 'ACTIVE',
                nickname: 'Monvera Premier Checking',
              },
              {
                id: `acc_sav_${userId}`,
                userId,
                type: 'SAVINGS',
                accountNumber: '1000000991',
                routingNumber: '021000021',
                currency: 'USD',
                balance: restoredSavings,
                availableBalance: restoredSavings,
                investedBalance: 0,
                pendingBalance: 0,
                interestRateAPY: 4.85,
                status: 'ACTIVE',
                nickname: 'Monvera High-Yield Treasury',
              },
            ];

        restoredBalances = {
          checkingBalance: restoredChecking,
          savingsBalance: restoredSavings,
          investedBalance: currentInvested,
          accruedEarnings: currentAccrued,
          totalBalance: newTotal,
          availableBalance: newAvailable,
          pendingBalance: Number(accData.pendingBalance ?? 0),
          loanBalance: Number(accData.loanBalance ?? 0),
          accounts: updatedAccounts,
        };

        // 9. Atomically mark transaction as REVERSED (with metadata)
        const updatedMetadata = {
          ...(txData.metadata || {}),
          isReversed: true,
          reversedAt: nowIso,
          reversalReason: 'Automatic 12-hour settlement timeout. Transaction was reversed and balance credited back.',
        };

        finalReversedTx = {
          ...txData,
          status: 'REVERSED',
          metadata: updatedMetadata,
        };

        tx.update(txRef, {
          status: 'REVERSED',
          metadata: updatedMetadata,
          updatedAt: nowIso,
        });

        // 10. Atomically update account balance
        tx.update(accRef, {
          checkingBalance: restoredChecking,
          savingsBalance: restoredSavings,
          totalBalance: newTotal,
          availableBalance: newAvailable,
          ...(updatedAccounts.length > 0 ? { accounts: updatedAccounts } : {}),
          updatedAt: nowIso,
        });
      });

      // Post-transaction notifications and client synchronization
      if (finalReversedTx && restoredBalances) {
        const reversalNotif: NotificationItem = {
          id: `notif_${Date.now()}_rev`,
          userId,
          title: 'Transaction Was Reversed - Balance Credited',
          message: `Transaction was reversed. Your withdrawal of $${txAmount.toLocaleString('en-US', {
            minimumFractionDigits: 2,
          })} has been re-credited to your Monvera Checking Account.`,
          type: 'TRANSACTION',
          severity: 'info',
          read: false,
          createdAt: nowIso,
          referenceId: (finalReversedTx as Transaction).referenceNumber,
        };
        this.saveNotification(reversalNotif).catch(() => {});

        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem(`monvera_balances_${userId}`, JSON.stringify(restoredBalances));
            localStorage.setItem('monvera_account_balances', JSON.stringify(restoredBalances));
            window.dispatchEvent(
              new CustomEvent('monvera_balance_updated', {
                detail: { userId, balanceMetrics: restoredBalances },
              })
            );
            window.dispatchEvent(
              new CustomEvent('monvera_notification_created', {
                detail: { userId, notification: reversalNotif },
              })
            );
          } catch {}
        }
      }

      return true;
    } catch (err) {
      console.warn('[firestoreSync] reversePendingWithdrawal aborted:', err);
      return false;
    } finally {
      inFlightReversals.delete(txIdOrRef);
    }
  },

  /**
   * @deprecated Stage 4A: Financial writes must occur exclusively on the backend via /api/transfers/monvera.
   * Direct client-side transfers are prohibited to protect multi-user balance integrity and enforce Firestore rules.
   */
  async executeTransferAtomic(params: {
    senderUserId: string;
    recipientUserId: string;
    amount: number;
    transaction: Transaction;
    senderNotification?: NotificationItem;
    recipientNotification?: NotificationItem;
  }): Promise<{
    success: boolean;
    transaction?: Transaction;
    senderBalanceMetrics?: BalanceMetrics;
    recipientBalanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    return {
      success: false,
      error: 'Client-side financial writes are deprecated. Transfers must be processed through the authoritative backend.',
    };
  },

  /**
   * Scans for pending withdrawals older than 30 minutes and triggers automatic reversal.
   */
  /**
   * @deprecated Stage 4A: Financial writes must occur exclusively on the backend via /api/withdrawals/create.
   * Direct client-side withdrawals are prohibited to protect account balance integrity and enforce Firestore rules.
   */
  async executeWithdrawalAtomic(params: {
    userId: string;
    amount: number;
    sourceAccountType?: 'CHECKING' | 'SAVINGS';
    transaction: Transaction;
    notification?: NotificationItem;
  }): Promise<{
    success: boolean;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    return {
      success: false,
      error: 'Client-side financial writes are deprecated. Withdrawals must be processed through the authoritative backend.',
    };
  },

  async checkAndExecutePendingWithdrawalReversals(userId?: string, nowMs?: number): Promise<number> {
    if (!userId) return 0;
    try {
      const txs = await this.getTransactionsForUser(userId);
      const now = typeof nowMs === 'number' ? nowMs : Date.now();
      const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
      let count = 0;

      for (const tx of txs) {
        if (tx.type === 'WITHDRAWAL' && tx.status === 'PENDING' && !tx.metadata?.isReversed) {
          const isAuto = tx.metadata?.autoReverse !== false;
          if (!isAuto) continue;

          const rawCreatedAt = tx.createdAt as unknown;
          const createdAt =
            typeof rawCreatedAt === 'string' && rawCreatedAt.trim() !== ''
              ? new Date(rawCreatedAt).getTime()
              : typeof rawCreatedAt === 'number'
              ? rawCreatedAt
              : NaN;

          if (!Number.isFinite(createdAt) || createdAt <= 0) {
            console.warn(
              `[firestoreSync] Skipping auto-reversal for withdrawal ${tx.id || tx.referenceNumber}: missing or invalid createdAt timestamp.`
            );
            continue;
          }

          const parsedScheduled = tx.metadata?.reversalScheduledAt
            ? new Date(tx.metadata.reversalScheduledAt).getTime()
            : NaN;
          const validScheduled =
            Number.isFinite(parsedScheduled) && parsedScheduled > 0 ? parsedScheduled : 0;
          const effectiveEligibleTime = Math.max(createdAt + TWELVE_HOURS_MS, validScheduled);

          if (now >= effectiveEligibleTime) {
            console.log(`[firestoreSync] Auto-reversing expired 12-hour withdrawal: ${tx.referenceNumber}`);
            await this.reversePendingWithdrawal(tx.id, tx.senderUserId || userId);
            count++;
          }
        }
      }
      return count;
    } catch {
      return 0;
    }
  },
};
