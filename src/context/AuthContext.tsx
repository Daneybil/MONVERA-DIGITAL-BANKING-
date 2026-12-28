import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signInWithCustomToken,
  signOut,
  sendEmailVerification,
  sendPasswordResetEmail,
  onAuthStateChanged,
  User as FirebaseUser,
  multiFactor,
  TotpMultiFactorGenerator,
  TotpSecret,
  getMultiFactorResolver,
  EmailAuthProvider,
  reauthenticateWithCredential,
  MultiFactorResolver,
  MultiFactorInfo,
} from 'firebase/auth';
import { doc, setDoc, getDoc, collection, query, where, getDocs } from 'firebase/firestore';
import { auth, db } from '../services/firebase';
import { firestoreSync } from '../services/firestoreSync';
import { pushNotificationService } from '../services/pushNotificationService';
import {
  type NormalizedPushNotification,
  type NotificationNavTarget,
  parseNotificationDeepLinkFromUrl,
  savePendingNotificationNavTarget,
  readPendingNotificationNavTarget,
  clearPendingNotificationNavTarget,
  sanitizePushActionView,
  sanitizePushActionModal,
  sanitizePushActionSection,
} from '../utils/pushNotificationPayload';
import { UserProfile, NotificationItem } from '../types';
import {
  api,
  BalanceMetrics,
  type BalanceSyncErrorCategory,
  clearAdminSessionToken,
  getAdminSessionToken,
} from '../services/api';
import {
  getReconnectBackoffDelayMs,
  hasAnyPositiveBalance,
  readCachedUserBalances,
  writeCachedUserBalances,
} from '../utils/balancePersistence';

export function resolveForegroundPushRefreshPlan(params: {
  userId?: string | null;
  hasActiveNotificationsListener: boolean;
  isBalanceCached: boolean;
  hasBalanceMetrics: boolean;
  balanceOwnerUid?: string | null;
}): { shouldRefreshNotifications: boolean; shouldRefreshBalance: boolean } {
  const uid = params.userId || null;
  if (!uid) {
    return { shouldRefreshNotifications: false, shouldRefreshBalance: false };
  }
  const hasLiveBalanceForUser =
    !params.isBalanceCached &&
    params.hasBalanceMetrics &&
    params.balanceOwnerUid === uid;

  return {
    shouldRefreshNotifications: !params.hasActiveNotificationsListener,
    shouldRefreshBalance: !hasLiveBalanceForUser,
  };
}

export const MAX_ACCOUNT_NOT_FOUND_RETRIES = 3;

export function getBalanceReconnectPolicy(params: {
  uid?: string | null;
  isBalanceCached: boolean;
  hasBalanceMetrics: boolean;
  balanceSyncError: string | null;
  errorCategory: BalanceSyncErrorCategory;
  attemptIndex: number;
}): { shouldSchedule: boolean; delayMs: number | null; isExhaustedAccountNotFound: boolean } {
  if (!params.uid) {
    return { shouldSchedule: false, delayMs: null, isExhaustedAccountNotFound: false };
  }
  const needsReconnect =
    params.isBalanceCached || (!params.hasBalanceMetrics && params.balanceSyncError !== null);
  if (!needsReconnect) {
    return { shouldSchedule: false, delayMs: null, isExhaustedAccountNotFound: false };
  }
  if (params.errorCategory === 'AUTH_FAILURE' || params.errorCategory === 'PERMISSION_FAILURE') {
    return { shouldSchedule: false, delayMs: null, isExhaustedAccountNotFound: false };
  }
  if (params.errorCategory === 'ACCOUNT_NOT_FOUND' && params.attemptIndex >= MAX_ACCOUNT_NOT_FOUND_RETRIES) {
    return { shouldSchedule: false, delayMs: null, isExhaustedAccountNotFound: true };
  }
  return {
    shouldSchedule: true,
    delayMs: getReconnectBackoffDelayMs(params.attemptIndex),
    isExhaustedAccountNotFound: false,
  };
}

export const MAX_PROVISIONING_RECOVERY_ATTEMPTS = 2;
export const PROVISIONING_RECOVERY_COOLDOWN_MS = 10_000;

export interface ProvisioningRecoveryTracker {
  attemptsByUid: Map<string, number>;
  lastAttemptAtByUid: Map<string, number>;
  inflightByUid: Map<string, Promise<AccountProvisioningRecoveryOutcome>>;
}

export function createProvisioningRecoveryTracker(): ProvisioningRecoveryTracker {
  return {
    attemptsByUid: new Map(),
    lastAttemptAtByUid: new Map(),
    inflightByUid: new Map(),
  };
}

const INTENDED_VIEW_STORAGE_KEY = 'monvera_intended_view';

export function setIntendedGrantView(): void {
  try {
    sessionStorage.setItem(INTENDED_VIEW_STORAGE_KEY, 'grants');
  } catch {}
}

export function peekIntendedGrantView(): boolean {
  try {
    return sessionStorage.getItem(INTENDED_VIEW_STORAGE_KEY) === 'grants';
  } catch {
    return false;
  }
}

export function consumeIntendedGrantView(): boolean {
  try {
    if (sessionStorage.getItem(INTENDED_VIEW_STORAGE_KEY) === 'grants') {
      sessionStorage.removeItem(INTENDED_VIEW_STORAGE_KEY);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function clearIntendedGrantView(): void {
  try {
    sessionStorage.removeItem(INTENDED_VIEW_STORAGE_KEY);
  } catch {}
}

export interface AccountProvisioningRecoveryOutcome {
  attempted: boolean;
  recovered: boolean;
  skippedReason?:
    | 'unauthenticated'
    | 'admin_excluded'
    | 'missing_identity'
    | 'retry_limit_reached'
    | 'cooldown_active'
    | 'unmounted';
  metrics?: BalanceMetrics;
  user?: UserProfile;
  error?: string;
  errorCategory?: BalanceSyncErrorCategory;
}

export async function recoverMissingAccountProvisioning(params: {
  uid: string;
  hasAuthenticatedUser: boolean;
  isAdminContext?: boolean;
  profile?: Partial<UserProfile> | null;
  fallbackEmail?: string | null;
  fallbackDisplayName?: string | null;
  fallbackAccountNumber?: string | null;
  tracker: ProvisioningRecoveryTracker;
  manualRetry?: boolean;
  nowMs?: number;
  checkMounted?: () => boolean;
  loadProfileFn?: (uid: string) => Promise<UserProfile | null>;
  registerFn: (payload: {
    id?: string;
    uid?: string;
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    dateOfBirth?: string;
    country?: string;
    maritalStatus?: string;
    address?: string;
    taxId?: string;
    isBusiness?: boolean;
    businessName?: string;
    permanentAccountNumber?: string;
    recovery?: boolean;
  }) => Promise<{
    success: boolean;
    user?: UserProfile;
    balanceMetrics?: BalanceMetrics;
    error?: string;
    code?: string;
    isBackendUnavailable?: boolean;
    isHtmlResponse?: boolean;
    rawStatus?: number;
  }>;
}): Promise<AccountProvisioningRecoveryOutcome> {
  const {
    uid,
    hasAuthenticatedUser,
    isAdminContext,
    profile,
    fallbackEmail,
    fallbackDisplayName,
    fallbackAccountNumber,
    tracker,
    manualRetry = false,
    nowMs,
    checkMounted,
    loadProfileFn,
    registerFn,
  } = params;

  if (!uid || !hasAuthenticatedUser) {
    return { attempted: false, recovered: false, skippedReason: 'unauthenticated' };
  }

  const cleanInitialAcc = String(profile?.permanentAccountNumber || fallbackAccountNumber || '').replace(/[-\s]/g, '');
  if (
    isAdminContext ||
    profile?.role === 'admin' ||
    profile?.role === 'super_admin' ||
    cleanInitialAcc === '0000000000'
  ) {
    return { attempted: false, recovered: false, skippedReason: 'admin_excluded' };
  }

  const existingInflight = tracker.inflightByUid.get(uid);
  if (existingInflight) {
    return existingInflight;
  }

  const priorAttempts = tracker.attemptsByUid.get(uid) || 0;
  if (!manualRetry && priorAttempts >= MAX_PROVISIONING_RECOVERY_ATTEMPTS) {
    return {
      attempted: false,
      recovered: false,
      skippedReason: 'retry_limit_reached',
      errorCategory: 'ACCOUNT_NOT_FOUND',
      error: 'We could not finish setting up your banking ledger automatically. Please select Retry Sync to try again.',
    };
  }

  const now = nowMs ?? Date.now();
  const lastAttemptAt = tracker.lastAttemptAtByUid.get(uid) || 0;
  if (!manualRetry && lastAttemptAt > 0 && now - lastAttemptAt < PROVISIONING_RECOVERY_COOLDOWN_MS) {
    return {
      attempted: false,
      recovered: false,
      skippedReason: 'cooldown_active',
      errorCategory: 'BACKEND_UNAVAILABLE',
      error: 'Account provisioning retry is cooling down — please wait a moment or select Retry Sync.',
    };
  }

  const runRecovery = (async (): Promise<AccountProvisioningRecoveryOutcome> => {
    if (!manualRetry) {
      tracker.attemptsByUid.set(uid, priorAttempts + 1);
    }
    tracker.lastAttemptAtByUid.set(uid, now);

    let resolvedProfile: Partial<UserProfile> | null = profile ? { ...profile } : null;
    if ((!resolvedProfile || !resolvedProfile.firstName || !resolvedProfile.lastName || !resolvedProfile.email) && loadProfileFn) {
      const loaded = await loadProfileFn(uid).catch(() => null);
      if (loaded) {
        resolvedProfile = { ...loaded, ...(resolvedProfile || {}) };
      }
    }

    if (checkMounted && !checkMounted()) {
      return { attempted: false, recovered: false, skippedReason: 'unmounted' };
    }

    const resolvedAcc = String(resolvedProfile?.permanentAccountNumber || fallbackAccountNumber || '').replace(/[-\s]/g, '');
    if (
      resolvedProfile?.role === 'admin' ||
      resolvedProfile?.role === 'super_admin' ||
      resolvedAcc === '0000000000'
    ) {
      return { attempted: false, recovered: false, skippedReason: 'admin_excluded' };
    }

    const cleanEmail = String(resolvedProfile?.email || fallbackEmail || '').trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return {
        attempted: false,
        recovered: false,
        skippedReason: 'missing_identity',
        errorCategory: 'ACCOUNT_NOT_FOUND',
        error: 'Unable to verify your email address for account setup. Please sign in again.',
      };
    }

    const displayParts = String(fallbackDisplayName || '').trim().split(/\s+/).filter(Boolean);
    const emailPrefix = cleanEmail.split('@')[0] || 'Valued';
    const firstName =
      (typeof resolvedProfile?.firstName === 'string' && resolvedProfile.firstName.trim()) ||
      displayParts[0] ||
      emailPrefix;
    const lastName =
      (typeof resolvedProfile?.lastName === 'string' && resolvedProfile.lastName.trim()) ||
      (displayParts.length > 1 ? displayParts.slice(1).join(' ') : '') ||
      'Customer';

    try {
      const regRes = await registerFn({
        id: uid,
        uid,
        firstName,
        lastName,
        email: cleanEmail,
        phone: resolvedProfile?.phone,
        country: resolvedProfile?.country,
        dateOfBirth: resolvedProfile?.dateOfBirth,
        maritalStatus: resolvedProfile?.maritalStatus,
        address: resolvedProfile?.address,
        taxId: resolvedProfile?.taxId,
        permanentAccountNumber: resolvedProfile?.permanentAccountNumber || fallbackAccountNumber || undefined,
        isBusiness: resolvedProfile?.role === 'business',
        businessName: resolvedProfile?.businessName,
        recovery: true,
      });

      if (regRes.success && regRes.balanceMetrics) {
        tracker.attemptsByUid.delete(uid);
        tracker.lastAttemptAtByUid.delete(uid);
        return {
          attempted: true,
          recovered: true,
          metrics: regRes.balanceMetrics,
          user: regRes.user,
        };
      }

      let errorCategory: BalanceSyncErrorCategory = 'BACKEND_UNAVAILABLE';
      if (regRes.rawStatus === 401 || regRes.code === 'UNAUTHORIZED') {
        errorCategory = 'AUTH_FAILURE';
      } else if (
        regRes.rawStatus === 403 ||
        regRes.code === 'FORBIDDEN' ||
        regRes.code === 'ADMIN_ACCOUNT_NO_LEDGER'
      ) {
        errorCategory = 'PERMISSION_FAILURE';
      } else if (regRes.rawStatus === 429 || regRes.code === 'RESOURCE_EXHAUSTED') {
        errorCategory = 'QUOTA_EXCEEDED';
      } else if (
        regRes.isBackendUnavailable ||
        regRes.isHtmlResponse ||
        (typeof regRes.rawStatus === 'number' && regRes.rawStatus >= 500)
      ) {
        errorCategory = 'BACKEND_UNAVAILABLE';
      }

      return {
        attempted: true,
        recovered: false,
        errorCategory,
        error:
          regRes.error ||
          'We could not finish setting up your banking ledger right now. Please select Retry Sync to try again.',
      };
    } catch {
      return {
        attempted: true,
        recovered: false,
        errorCategory: 'NETWORK_FAILURE',
        error:
          'Network connection interrupted while finishing your banking ledger setup. Please select Retry Sync to try again.',
      };
    }
  })();

  tracker.inflightByUid.set(uid, runRecovery);
  try {
    return await runRecovery;
  } finally {
    if (tracker.inflightByUid.get(uid) === runRecovery) {
      tracker.inflightByUid.delete(uid);
    }
  }
}

export async function fetchAdminUsersIfAuthorized(deps: {
  hasAuthUser: boolean;
  hasAdminSessionToken: boolean;
  verifyAdminSession: () => Promise<{ isAdmin: boolean }>;
  getUsersApi: () => Promise<{ users?: UserProfile[] }>;
  getAllUsersFirestore: () => Promise<UserProfile[]>;
}): Promise<UserProfile[] | null> {
  if (!deps.hasAuthUser || !deps.hasAdminSessionToken) {
    return null;
  }
  const adminCheck = await deps.verifyAdminSession();
  if (!adminCheck?.isAdmin) {
    return null;
  }
  try {
    const res = await deps.getUsersApi();
    if (res?.users && res.users.length > 0) {
      return res.users;
    }
  } catch {}
  const fsUsers = await deps.getAllUsersFirestore();
  return fsUsers && fsUsers.length > 0 ? fsUsers : null;
}

export type { MultiFactorResolver, MultiFactorInfo, TotpSecret };

export type AppView =
  | 'home'
  | 'login'
  | 'signup'
  | 'offers'
  | 'how-it-works'
  | 'privacy'
  | 'terms'
  | 'security-protocol'
  | 'dashboard'
  | 'accounts'
  | 'transactions'
  | 'send'
  | 'receive'
  | 'deposit'
  | 'withdraw'
  | 'investments'
  | 'cards'
  | 'loans'
  | 'grants'
  | 'security'
  | 'profile'
  | 'business'
  | 'admin';

interface AuthContextType {
  currentUser: UserProfile | null;
  balanceMetrics: BalanceMetrics | null;
  isBalanceCached: boolean;
  balanceSyncError: string | null;
  balanceLastSyncedAt: string | null;
  isLoading: boolean;
  availableUsers: UserProfile[];
  currentView: AppView;
  setCurrentView: (view: AppView) => void;
  notifications: NotificationItem[];
  unreadNotifsCount: number;
  login: (identifier: string, password?: string) => Promise<{
    success: boolean;
    error?: string;
    errorCode?: string;
    mfaRequired?: boolean;
    resolver?: MultiFactorResolver;
    hint?: MultiFactorInfo;
  }>;
  adminLogin: (email: string, password: string) => Promise<{
    success: boolean;
    errorCode?: string;
    error?: string;
  }>;
  resolveTotpLogin: (
    resolver: MultiFactorResolver,
    code: string,
    hintUid: string,
    cleanPassword?: string
  ) => Promise<{ success: boolean; error?: string }>;
  reauthenticateUser: (password: string) => Promise<{ success: boolean; error?: string }>;
  getEnrolledTotpFactor: () => MultiFactorInfo | null;
  startTotpEnrollment: () => Promise<{
    success: boolean;
    totpSecret?: TotpSecret;
    qrCodeUrl?: string;
    secretKey?: string;
    error?: string;
    requiresReauth?: boolean;
  }>;
  finishTotpEnrollment: (
    totpSecret: TotpSecret,
    verificationCode: string,
    displayName?: string
  ) => Promise<{ success: boolean; error?: string }>;
  unenrollTotpMfa: () => Promise<{
    success: boolean;
    error?: string;
    requiresReauth?: boolean;
  }>;
  logout: () => void;
  switchUser: (userId: string) => Promise<void>;
  registerUser: (data: {
    fullName?: string;
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    dateOfBirth?: string;
    age?: string;
    country?: string;
    maritalStatus?: string;
    address?: string;
    taxId?: string;
    password?: string;
    isBusiness?: boolean;
    businessName?: string;
    username?: string;
  }) => Promise<{ success: boolean; error?: string }>;
  refreshProfile: () => Promise<void>;
  refreshBalance: (options?: { userInitiated?: boolean }) => Promise<void>;
  refreshNotifications: () => Promise<void>;
  markAllNotificationsAsRead: () => Promise<void>;
  markNotificationAsRead: (notificationId: string) => Promise<void>;
  replyToSupport: (notificationId: string, message: string) => Promise<{ success: boolean; error?: string }>;
  updateUser: (user: UserProfile, options?: { skipFirestoreSync?: boolean }) => void;
  resendVerificationEmail: () => Promise<{ success: boolean; message?: string; error?: string }>;
  checkEmailVerification: () => Promise<boolean>;
  sendPasswordReset: (emailOrIdentifier: string) => Promise<{ success: boolean; message?: string; error?: string }>;
  lastUpdateTimestamp: number;
  // Quick Action Modal Triggers
  activeModal: 'deposit' | 'send' | 'receive' | 'withdraw' | 'invest' | 'auth_prompt' | 'auth_login' | 'auth_register' | null;
  openModal: (modal: 'deposit' | 'send' | 'receive' | 'withdraw' | 'invest' | 'auth_prompt' | 'auth_login' | 'auth_register' | null) => void;
  closeModal: () => void;
  // Foreground Push Alerts & Deep-Link Navigation
  foregroundPushNotifications: NormalizedPushNotification[];
  dismissForegroundPushNotification: (id: string) => void;
  navigateToNotificationTarget: (target: Partial<NotificationNavTarget>) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

/**
 * Synchronize the browser's FCM token for an authenticated customer session.
 * Marks syncedPushUidRef ONLY after syncFn confirms backend /api/push/register success,
 * deduplicates concurrent calls, and permits safe retries on transient failures.
 */
export async function synchronizeSessionPushToken(params: {
  targetUid: string;
  syncedPushUidRef: { current: string | null };
  inFlightSyncUidRef: { current: string | null };
  syncFn: (uid: string) => Promise<string | null>;
  isStillActive?: () => boolean;
  forceRecheck?: boolean;
}): Promise<boolean> {
  const { targetUid, syncedPushUidRef, inFlightSyncUidRef, syncFn, isStillActive, forceRecheck } = params;
  if (!targetUid) return false;
  if (!forceRecheck && syncedPushUidRef.current === targetUid) return true;
  if (inFlightSyncUidRef.current === targetUid) return false;

  inFlightSyncUidRef.current = targetUid;
  try {
    const registeredToken = await syncFn(targetUid);
    if (registeredToken && (!isStillActive || isStillActive())) {
      syncedPushUidRef.current = targetUid;
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (inFlightSyncUidRef.current === targetUid) {
      inFlightSyncUidRef.current = null;
    }
  }
}

function getFirebaseErrorMessage(err: any): string {
  const code = err?.code || '';
  const message = err?.message || '';

  if (code === 'auth/email-already-in-use') {
    return 'This email is already registered. Please log in.';
  }
  if (code === 'auth/invalid-email') {
    return 'Please enter a valid email address.';
  }
  if (code === 'auth/weak-password') {
    return 'Password is too weak. Please use at least 6 characters.';
  }
  if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') {
    return 'Invalid credentials. Please verify your email and password.';
  }
  if (code === 'auth/user-disabled') {
    return 'This Monvera account has been disabled. Please contact customer support.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many failed attempts. Access is temporarily locked. Please try again in a few minutes.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Email/Password authentication is not enabled in Firebase. Please enable it in Firebase Console under Authentication → Sign-in method → Email/Password.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network connection failed. Please check your internet connection and try again.';
  }
  if (code === 'permission-denied' || message.includes('Missing or insufficient permissions')) {
    return 'Database permission error. Please verify your Firestore security rules for this account.';
  }
  if (message) {
    return message.replace(/^Firebase:\s*/, '');
  }
  return 'An unexpected authentication error occurred. Please try again.';
}

// Check if the current URL path or hash matches private admin access
const checkIsAdminPath = (): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    const rawPath = window.location.pathname.toLowerCase().replace(/\/+$/, '').trim();
    const hash = window.location.hash.toLowerCase().replace(/^#\/?/, '').trim();
    const search = window.location.search.toLowerCase();

    return (
      rawPath === '/monveramv' ||
      rawPath === '/monvera-mv' ||
      rawPath === '/monvera_mv' ||
      rawPath === '/monvera/mv' ||
      hash === 'monveramv' ||
      hash === 'monvera-mv' ||
      hash === 'monvera_mv' ||
      hash === '/monveramv' ||
      search.includes('admin=monveramv') ||
      search.includes('monveramv')
    );
  } catch {
    return false;
  }
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [balanceMetrics, setBalanceMetrics] = useState<BalanceMetrics | null>(null);
  const [isBalanceCached, setIsBalanceCached] = useState<boolean>(false);
  const [balanceSyncError, setBalanceSyncError] = useState<string | null>(null);
  const [balanceSyncErrorCategory, setBalanceSyncErrorCategory] = useState<BalanceSyncErrorCategory>('OK');
  const [balanceLastSyncedAt, setBalanceLastSyncedAt] = useState<string | null>(null);
  const [availableUsers, setAvailableUsers] = useState<UserProfile[]>([]);
  const [currentView, setCurrentViewState] = useState<AppView>(() => {
    return checkIsAdminPath() ? 'admin' : 'home';
  });
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [lastUpdateTimestamp, setLastUpdateTimestamp] = useState<number>(Date.now());
  const [activeModal, setActiveModal] = useState<'deposit' | 'send' | 'receive' | 'withdraw' | 'invest' | 'auth_prompt' | 'auth_login' | 'auth_register' | null>(null);
  const [foregroundPushNotifications, setForegroundPushNotifications] = useState<NormalizedPushNotification[]>([]);

  const balanceMetricsRef = React.useRef<BalanceMetrics | null>(balanceMetrics);
  balanceMetricsRef.current = balanceMetrics;
  const balanceOwnerUidRef = React.useRef<string | null>(null);
  const isBalanceCachedRef = React.useRef<boolean>(isBalanceCached);
  isBalanceCachedRef.current = isBalanceCached;
  const balanceSyncErrorRef = React.useRef<string | null>(balanceSyncError);
  balanceSyncErrorRef.current = balanceSyncError;
  const balanceVerifiedLiveRef = React.useRef<boolean>(false);
  const lastLiveBalanceConfirmedRef = React.useRef<{ uid: string; at: number } | null>(null);
  const lastBalanceErrorCategoryRef = React.useRef<BalanceSyncErrorCategory>('OK');
  const hasActiveNotifsListenerRef = React.useRef<string | null>(null);
  const provisioningRecoveryTrackerRef = React.useRef<ProvisioningRecoveryTracker>(
    createProvisioningRecoveryTracker()
  );

  const applyLiveBalanceMetrics = useCallback((uid: string, metrics: BalanceMetrics) => {
    balanceOwnerUidRef.current = uid;
    balanceMetricsRef.current = metrics;
    isBalanceCachedRef.current = false;
    balanceSyncErrorRef.current = null;
    balanceVerifiedLiveRef.current = true;
    lastLiveBalanceConfirmedRef.current = { uid, at: Date.now() };
    lastBalanceErrorCategoryRef.current = 'OK';
    const syncedAt = new Date().toISOString();
    setBalanceMetrics(metrics);
    setIsBalanceCached(false);
    setBalanceSyncError(null);
    setBalanceSyncErrorCategory('OK');
    setBalanceLastSyncedAt(syncedAt);
    writeCachedUserBalances(uid, metrics, undefined, syncedAt);
  }, []);

  const hydrateCachedBalanceIfNeeded = useCallback(
    (uid: string, errorMessage?: string | null, category?: BalanceSyncErrorCategory) => {
      if (!uid) return;
      if (category) {
        lastBalanceErrorCategoryRef.current = category;
        setBalanceSyncErrorCategory(category);
      }

      // Preserve an already-verified live balance in the active session against transient errors;
      // never flip a verified live balance into "Cached — reconnecting" on transient listener/poll hiccups.
      if (
        balanceOwnerUidRef.current === uid &&
        balanceMetricsRef.current !== null &&
        !isBalanceCachedRef.current &&
        balanceVerifiedLiveRef.current
      ) {
        return;
      }

      const cachedEntry = readCachedUserBalances(uid);
      if (!balanceMetricsRef.current || balanceOwnerUidRef.current !== uid) {
        if (cachedEntry) {
          balanceOwnerUidRef.current = uid;
          balanceMetricsRef.current = cachedEntry.metrics;
          isBalanceCachedRef.current = true;
          balanceVerifiedLiveRef.current = false;
          setBalanceMetrics(cachedEntry.metrics);
          setIsBalanceCached(true);
          if (cachedEntry.cachedAt) {
            setBalanceLastSyncedAt(cachedEntry.cachedAt);
          }
        } else if (balanceOwnerUidRef.current !== uid) {
          balanceOwnerUidRef.current = null;
          balanceMetricsRef.current = null;
          isBalanceCachedRef.current = false;
          balanceVerifiedLiveRef.current = false;
          setBalanceMetrics(null);
          setIsBalanceCached(false);
        }
      } else if (errorMessage && !balanceVerifiedLiveRef.current) {
        isBalanceCachedRef.current = true;
        setIsBalanceCached(true);
      }

      if (errorMessage !== undefined) {
        balanceSyncErrorRef.current = errorMessage;
        setBalanceSyncError(errorMessage);
      }
    },
    []
  );

  const resolveLiveOrCachedBalance = useCallback(
    async (
      uid: string,
      accountNumber?: string,
      email?: string,
      preFetchedFsMetrics?: BalanceMetrics | null,
      options?: {
        checkMounted?: () => boolean;
        errorMessage?: string;
        profileHint?: Partial<UserProfile> | null;
        isAdminContext?: boolean;
        manualRetry?: boolean;
        onUserProvisioned?: (user: UserProfile) => void;
      }
    ) => {
      const isStillMounted = () => (options?.checkMounted ? options.checkMounted() : true);
      if (!uid || !isStillMounted()) return;

      const fsMetrics =
        preFetchedFsMetrics !== undefined
          ? preFetchedFsMetrics
          : await firestoreSync.getAccountBalances(uid, accountNumber, email).catch(() => null);

      if (!isStillMounted()) return;

      if (fsMetrics && hasAnyPositiveBalance(fsMetrics)) {
        applyLiveBalanceMetrics(uid, fsMetrics);
        return;
      }

      // Consult authenticated backend to distinguish genuine $0 balances, owned legacy balances,
      // missing ledger documents (404 ACCOUNT_NOT_FOUND), and temporary outages cleanly.
      const backendResult = await api.getBalanceMetricsDetailed(uid, accountNumber, {
        skipFirestore: true,
      });

      if (!isStillMounted()) return;

      if (backendResult.ok && backendResult.metrics) {
        applyLiveBalanceMetrics(uid, backendResult.metrics);
        return;
      }

      const activeProfile =
        options?.profileHint || (currentUserRef.current?.id === uid ? currentUserRef.current : null);
      const cleanAcc = String(activeProfile?.permanentAccountNumber || accountNumber || '').replace(/[-\s]/g, '');
      const isAdminSession =
        Boolean(options?.isAdminContext) ||
        checkIsAdminPath() ||
        activeProfile?.role === 'admin' ||
        activeProfile?.role === 'super_admin' ||
        cleanAcc === '0000000000';

      if (
        backendResult.category === 'ACCOUNT_NOT_FOUND' &&
        !isAdminSession &&
        auth?.currentUser?.uid === uid
      ) {
        const recoveryOutcome = await recoverMissingAccountProvisioning({
          uid,
          hasAuthenticatedUser: Boolean(auth?.currentUser && auth.currentUser.uid === uid),
          isAdminContext: isAdminSession,
          profile: activeProfile,
          fallbackEmail: email || auth?.currentUser?.email || null,
          fallbackDisplayName: auth?.currentUser?.displayName || null,
          fallbackAccountNumber: accountNumber || null,
          tracker: provisioningRecoveryTrackerRef.current,
          manualRetry: Boolean(options?.manualRetry),
          checkMounted: options?.checkMounted,
          loadProfileFn: (targetUid) => firestoreSync.getUserProfile(targetUid),
          registerFn: (payload) => api.register(payload),
        });

        if (!isStillMounted()) return;

        if (recoveryOutcome.recovered && recoveryOutcome.metrics) {
          applyLiveBalanceMetrics(uid, recoveryOutcome.metrics);
          if (recoveryOutcome.user) {
            if (options?.onUserProvisioned) {
              options.onUserProvisioned(recoveryOutcome.user);
            } else {
              setCurrentUser((prev) => {
                if (!prev || prev.id !== uid) return prev;
                const merged = { ...prev, ...recoveryOutcome.user, id: uid };
                return merged;
              });
            }
          }
          return;
        }

        if (recoveryOutcome.skippedReason === 'cooldown_active' && balanceSyncErrorRef.current) {
          hydrateCachedBalanceIfNeeded(
            uid,
            balanceSyncErrorRef.current,
            recoveryOutcome.errorCategory || lastBalanceErrorCategoryRef.current
          );
          return;
        }

        if (recoveryOutcome.error) {
          hydrateCachedBalanceIfNeeded(
            uid,
            recoveryOutcome.error,
            recoveryOutcome.errorCategory || 'BACKEND_UNAVAILABLE'
          );
          return;
        }
      }

      hydrateCachedBalanceIfNeeded(
        uid,
        backendResult.message ||
          options?.errorMessage ||
          'Temporarily unable to verify live ledger balance — displaying cached balance while reconnecting.',
        backendResult.category
      );
    },
    [applyLiveBalanceMetrics, hydrateCachedBalanceIfNeeded]
  );

  const setCurrentView = useCallback((view: AppView) => {
    const targetView = (view === 'security' as any) ? 'profile' : view;
    setCurrentViewState(targetView);
    try {
      if (typeof window !== 'undefined') {
        if (targetView === 'admin') {
          if (window.location.pathname.toLowerCase() !== '/monveramv') {
            window.history.pushState(null, '', '/MonveraMV');
          }
        } else if (checkIsAdminPath()) {
          window.history.pushState(null, '', '/');
        }
      }
    } catch {
      // Safe fallback for restricted iframe contexts
    }
  }, []);

  const dismissForegroundPushNotification = useCallback((id: string) => {
    setForegroundPushNotifications((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const cleanDeepLinkQueryParams = useCallback(() => {
    try {
      if (typeof window === 'undefined') return;
      const params = new URLSearchParams(window.location.search);
      if (!params.has('view') && !params.has('transactionId') && !params.has('referenceId')) {
        return;
      }
      params.delete('view');
      params.delete('transactionId');
      params.delete('referenceId');
      const nextSearch = params.toString();
      const nextPath = window.location.pathname.toLowerCase() === '/dashboard' ? '/' : window.location.pathname;
      window.history.replaceState({}, '', nextPath + (nextSearch ? `?${nextSearch}` : '') + window.location.hash);
    } catch {
      // Safe fallback for restricted browser contexts
    }
  }, []);

  const fetchUsers = useCallback(async () => {
    try {
      const authorizedUsers = await fetchAdminUsersIfAuthorized({
        hasAuthUser: Boolean(auth?.currentUser),
        hasAdminSessionToken: Boolean(getAdminSessionToken()),
        verifyAdminSession: () => api.verifyAdminSession(),
        getUsersApi: () => api.getUsers(),
        getAllUsersFirestore: () => firestoreSync.getAllUsers(),
      });
      if (authorizedUsers && authorizedUsers.length > 0) {
        setAvailableUsers(authorizedUsers);
      }
    } catch (err) {
      console.error('Error fetching users:', err);
    }
  }, []);

  // Listen to browser URL changes (e.g. user manually typing /MonveraMV or pressing back/forward)
  useEffect(() => {
    const handleUrlChange = () => {
      if (checkIsAdminPath()) {
        setCurrentViewState('admin');
      }
    };

    window.addEventListener('popstate', handleUrlChange);
    window.addEventListener('hashchange', handleUrlChange);

    if (checkIsAdminPath()) {
      setCurrentViewState('admin');
    }

    fetchUsers();

    return () => {
      window.removeEventListener('popstate', handleUrlChange);
      window.removeEventListener('hashchange', handleUrlChange);
    };
  }, [fetchUsers]);

  const inflightBalancePromiseRef = React.useRef<Promise<void> | null>(null);
  const inflightNotifsPromiseRef = React.useRef<Promise<void> | null>(null);
  const isHydratingSessionRef = React.useRef<string | null>(null);
  const checkedReversalsUidRef = React.useRef<string | null>(null);
  const syncedPushUidRef = React.useRef<string | null>(null);
  const inFlightPushSyncUidRef = React.useRef<string | null>(null);
  const currentUserRef = React.useRef<UserProfile | null>(currentUser);
  currentUserRef.current = currentUser;
  const pendingUrlDeepLinkRef = React.useRef<NotificationNavTarget | null>(null);

  // Capture cold-start deep-link URL (/dashboard?view=transactions&transactionId=...&referenceId=...) before auth resolves
  useEffect(() => {
    if (typeof window === 'undefined' || checkIsAdminPath()) return;
    const parsedFromUrl = parseNotificationDeepLinkFromUrl(window.location.pathname, window.location.search);
    if (parsedFromUrl) {
      pendingUrlDeepLinkRef.current = parsedFromUrl;
      savePendingNotificationNavTarget(parsedFromUrl);
    }
  }, []);

  const navigateToNotificationTarget = useCallback(
    (rawTarget: Partial<NotificationNavTarget>) => {
      const targetView = sanitizePushActionView(rawTarget?.actionView, 'transactions');
      const targetModal = sanitizePushActionModal(rawTarget?.actionModal);
      const targetSection = sanitizePushActionSection(rawTarget?.actionSection);
      const normalizedTarget: NotificationNavTarget = {
        notificationId: rawTarget?.notificationId,
        actionView: targetView,
        ...(targetModal ? { actionModal: targetModal } : {}),
        ...(targetSection ? { actionSection: targetSection } : {}),
        actionRecordId: rawTarget?.actionRecordId || rawTarget?.referenceNumber,
        referenceNumber: rawTarget?.referenceNumber || rawTarget?.actionRecordId,
        url: rawTarget?.url,
        timestamp: Date.now(),
      };

      savePendingNotificationNavTarget(normalizedTarget);

      if (!currentUserRef.current) {
        pendingUrlDeepLinkRef.current = normalizedTarget;
        setCurrentView('login');
        return;
      }

      setActiveModal(targetModal ?? null);
      setCurrentView(targetView);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('monvera_notification_navigate', { detail: normalizedTarget }));
      }
    },
    [setCurrentView]
  );

  const refreshBalance = useCallback(async (options?: { userInitiated?: boolean }) => {
    const activeUser = currentUserRef.current;
    const effectiveUid = auth.currentUser?.uid || activeUser?.id;
    if (!effectiveUid) return;

    if (inflightBalancePromiseRef.current && !options?.userInitiated) {
      return inflightBalancePromiseRef.current;
    }

    const promise = (async () => {
      try {
        await resolveLiveOrCachedBalance(
          effectiveUid,
          activeUser?.permanentAccountNumber,
          activeUser?.email,
          undefined,
          {
            manualRetry: Boolean(options?.userInitiated),
            errorMessage: 'Temporarily unable to refresh live balance — displaying cached balance while reconnecting.',
          }
        );
      } catch (err) {
        console.error('Failed to refresh balance:', err);
        // On error or RESOURCE_EXHAUSTED: NEVER zero out balance! Preserve existing/cached balanceMetrics.
        hydrateCachedBalanceIfNeeded(
          effectiveUid,
          'Temporarily unable to refresh live balance — displaying cached balance while reconnecting.'
        );
      } finally {
        setTimeout(() => {
          inflightBalancePromiseRef.current = null;
        }, 300);
      }
    })();

    inflightBalancePromiseRef.current = promise;
    return promise;
  }, [currentUser?.id, currentUser?.permanentAccountNumber, currentUser?.email, resolveLiveOrCachedBalance, hydrateCachedBalanceIfNeeded]);

  const refreshNotifications = useCallback(async () => {
    const activeUser = currentUserRef.current;
    if (!activeUser?.id) return;

    if (inflightNotifsPromiseRef.current) {
      return inflightNotifsPromiseRef.current;
    }

    const promise = (async () => {
      try {
        const res = await api.getNotifications(
          activeUser.id,
          activeUser.permanentAccountNumber,
          activeUser.email
        );
        if (res.notifications) {
          setNotifications(res.notifications);
          setLastUpdateTimestamp(Date.now());
        }
      } catch (err) {
        console.error('Failed to fetch notifications:', err);
      } finally {
        setTimeout(() => {
          inflightNotifsPromiseRef.current = null;
        }, 300);
      }
    })();

    inflightNotifsPromiseRef.current = promise;
    return promise;
  }, [currentUser?.id, currentUser?.permanentAccountNumber, currentUser?.email]);

  const refreshProfile = useCallback(async () => {
    const activeUser = currentUserRef.current;
    if (!activeUser?.id) return;
    try {
      // 1. Authoritative Firestore document read (Firestore is the single source of truth)
      const fsProfile = await firestoreSync.getUserProfile(activeUser.id);
      if (fsProfile) {
        // Strict protection: verified status can NEVER be downgraded to pending or unverified
        const effectiveKycStatus = (activeUser.kycStatus === 'verified' && fsProfile.kycStatus !== 'verified')
          ? 'verified'
          : (fsProfile.kycStatus || activeUser.kycStatus);

        const hasChanges =
          effectiveKycStatus !== activeUser.kycStatus ||
          (effectiveKycStatus === 'verified' && activeUser.dailyTransactionLimit !== 1000000) ||
          (fsProfile.status && fsProfile.status !== activeUser.status);

        if (hasChanges) {
          setCurrentUser((prev) => {
            if (!prev) return fsProfile;
            return {
              ...prev,
              ...fsProfile,
              kycStatus: effectiveKycStatus,
              dailyTransactionLimit: effectiveKycStatus === 'verified' ? 1000000 : (fsProfile.dailyTransactionLimit || prev.dailyTransactionLimit),
              avatarUrl: getPersistedAvatar(fsProfile.id, fsProfile.avatarUrl || prev.avatarUrl),
            };
          });
        }
        // Authoritative return: when Firestore document exists, NEVER query backend server which may have stale in-memory state!
        return;
      }

      // 2. Only check backend server state if Firestore profile is not found
      const backendRes = await api.getCurrentUser(activeUser.id);
      if (backendRes?.user) {
        const backendKyc = (activeUser.kycStatus === 'verified' && backendRes.user.kycStatus !== 'verified')
          ? 'verified'
          : (backendRes.user.kycStatus || activeUser.kycStatus);

        if (backendKyc !== activeUser.kycStatus || backendRes.user.dailyTransactionLimit !== activeUser.dailyTransactionLimit) {
          setCurrentUser((prev) => {
            if (!prev) return backendRes.user;
            return {
              ...prev,
              ...backendRes.user,
              kycStatus: backendKyc,
              dailyTransactionLimit: backendKyc === 'verified' ? 1000000 : (backendRes.user.dailyTransactionLimit || prev.dailyTransactionLimit),
              avatarUrl: getPersistedAvatar(backendRes.user.id, backendRes.user.avatarUrl || prev.avatarUrl),
            };
          });
        }
      }
    } catch {}
  }, [currentUser?.id]);

  const refreshBalanceRef = React.useRef(refreshBalance);
  refreshBalanceRef.current = refreshBalance;
  const refreshNotificationsRef = React.useRef(refreshNotifications);
  refreshNotificationsRef.current = refreshNotifications;
  const refreshProfileRef = React.useRef(refreshProfile);
  refreshProfileRef.current = refreshProfile;

  // Real-time synchronization interval & Firestore onSnapshot listeners
  useEffect(() => {
    const effectiveUid = auth.currentUser?.uid || currentUser?.id;
    if (!effectiveUid) return;

    const isTargetUser = (target: any): boolean => {
      const activeUser = currentUserRef.current;
      if (!target) return false;
      if (!target.userId && !target.accountNumber && !target.email && !target.fallbackUserId) return true;
      if (target.userId === effectiveUid || target.fallbackUserId === effectiveUid || (activeUser && target.userId === activeUser.id)) return true;
      const cleanTargetAcc = (target.accountNumber || '').replace(/[-\s]/g, '');
      const cleanUserAcc = (activeUser?.permanentAccountNumber || '').replace(/[-\s]/g, '');
      if (cleanTargetAcc && cleanUserAcc && cleanTargetAcc === cleanUserAcc) return true;
      if (target.email && activeUser?.email && target.email.toLowerCase().trim() === activeUser.email.toLowerCase().trim()) return true;
      return false;
    };

    // 1. Real-time Firestore account balance listener under accounts/{effectiveUid} (+ verified legacy fallback)
    const unsubBalance = firestoreSync.subscribeToAccountBalances(
      effectiveUid,
      currentUserRef.current?.permanentAccountNumber,
      (newMetrics) => {
        applyLiveBalanceMetrics(effectiveUid, newMetrics);
        setLastUpdateTimestamp(Date.now());
      },
      () => {
        hydrateCachedBalanceIfNeeded(
          effectiveUid,
          'Live balance stream interrupted — showing cached balance while reconnecting.'
        );
      },
      currentUserRef.current?.email,
      () => {
        // When legacy path returns permission-denied and accounts/{uid} is zero/missing:
        // avoid duplicate requests if startup auth hydration just verified live balance or refresh is in-flight.
        const recentConfirm = lastLiveBalanceConfirmedRef.current;
        if (
          !isBalanceCachedRef.current &&
          balanceMetricsRef.current &&
          balanceOwnerUidRef.current === effectiveUid &&
          recentConfirm &&
          recentConfirm.uid === effectiveUid &&
          Date.now() - recentConfirm.at < 3000
        ) {
          return;
        }
        if (inflightBalancePromiseRef.current || provisioningRecoveryTrackerRef.current.inflightByUid.has(effectiveUid)) {
          return;
        }
        api
          .getBalanceMetricsDetailed(
            effectiveUid,
            currentUserRef.current?.permanentAccountNumber,
            { skipFirestore: true }
          )
          .then((backendResult) => {
            if (backendResult.ok && backendResult.metrics) {
              applyLiveBalanceMetrics(effectiveUid, backendResult.metrics);
              setLastUpdateTimestamp(Date.now());
            } else {
              const lastRecoveryAt = provisioningRecoveryTrackerRef.current.lastAttemptAtByUid.get(effectiveUid) || 0;
              if (
                backendResult.category === 'ACCOUNT_NOT_FOUND' &&
                lastRecoveryAt > 0 &&
                Date.now() - lastRecoveryAt < PROVISIONING_RECOVERY_COOLDOWN_MS &&
                balanceSyncErrorRef.current
              ) {
                return;
              }
              hydrateCachedBalanceIfNeeded(
                effectiveUid,
                backendResult.message ||
                  'Temporarily unable to verify live ledger balance — displaying cached balance while reconnecting.',
                backendResult.category
              );
            }
          })
          .catch(() => {
            hydrateCachedBalanceIfNeeded(
              effectiveUid,
              'Temporarily unable to verify live ledger balance — displaying cached balance while reconnecting.',
              'NETWORK_FAILURE'
            );
          });
      }
    );

    // 2. Real-time Firestore profile listener under users/{effectiveUid} for instant KYC status reflection & frozen enforcement
    const unsubProfile = firestoreSync.subscribeToUserProfile(
      effectiveUid,
      (updatedProfile) => {
        if (updatedProfile) {
          setCurrentUser((prev) => {
            if (!prev) return updatedProfile;
            const effectiveKyc = (prev.kycStatus === 'verified' && updatedProfile.kycStatus !== 'verified')
              ? 'verified'
              : (updatedProfile.kycStatus || prev.kycStatus);
            // Invariant: authoritatively accept the Firestore status (whether frozen or active)
            const effectiveStatus = updatedProfile.status || prev.status || 'active';
            const nextLimit = effectiveKyc === 'verified' ? 1000000 : (updatedProfile.dailyTransactionLimit || prev.dailyTransactionLimit);
            const nextAvatar = getPersistedAvatar(updatedProfile.id, updatedProfile.avatarUrl || prev.avatarUrl);

            const isUnchanged =
              prev.status === effectiveStatus &&
              prev.kycStatus === effectiveKyc &&
              prev.dailyTransactionLimit === nextLimit &&
              prev.avatarUrl === nextAvatar &&
              prev.kycRejectionReason === updatedProfile.kycRejectionReason &&
              prev.kycVerifiedAt === updatedProfile.kycVerifiedAt &&
              prev.kycSubmittedAt === updatedProfile.kycSubmittedAt &&
              prev.firstName === (updatedProfile.firstName ?? prev.firstName) &&
              prev.lastName === (updatedProfile.lastName ?? prev.lastName) &&
              prev.fullName === (updatedProfile.fullName ?? prev.fullName) &&
              prev.emailVerified === (updatedProfile.emailVerified ?? prev.emailVerified) &&
              prev.twoFactorEnabled === (updatedProfile.twoFactorEnabled ?? prev.twoFactorEnabled) &&
              prev.role === (updatedProfile.role ?? prev.role) &&
              JSON.stringify(prev.kycItemReviews || null) === JSON.stringify(updatedProfile.kycItemReviews || null);

            if (isUnchanged) return prev;

            return {
              ...prev,
              ...updatedProfile,
              status: effectiveStatus,
              kycStatus: effectiveKyc,
              dailyTransactionLimit: nextLimit,
              avatarUrl: nextAvatar,
            };
          });
        }
      }
    );

    // 3. Real-time Firestore loan listener: reconcile newly activated/approved loans into Checking Account balance & notification bell
    const targetLoanUid = currentUser?.id || effectiveUid;
    const seenLoanStatuses = new Map<string, string>();
    let hasInitialLoanSnapshot = false;
    const unsubLoans = firestoreSync.subscribeToLoans((allLoans) => {
      const activeUser = currentUserRef.current;
      if (!activeUser) return;
      const userCleanAcc = (activeUser.permanentAccountNumber || '').replace(/[-\s]/g, '');
      const userEmail = (activeUser.email || '').toLowerCase().trim();

      let newlyActivatedOrApproved = false;
      allLoans.forEach((l) => {
        const lCleanAcc = (l.permanentAccountNumber || '').replace(/[-\s]/g, '');
        const lEmail = (l.applicantEmail || '').toLowerCase().trim();
        const matches = l.userId === activeUser.id ||
          (userCleanAcc && lCleanAcc === userCleanAcc) ||
          (userEmail && lEmail === userEmail);
        if (!matches) return;

        const prevStatus = seenLoanStatuses.get(l.id);
        seenLoanStatuses.set(l.id, l.status);
        if (
          hasInitialLoanSnapshot &&
          prevStatus !== l.status &&
          (l.status === 'ACTIVE' || l.status === 'APPROVED')
        ) {
          newlyActivatedOrApproved = true;
        }
      });
      hasInitialLoanSnapshot = true;

      if (newlyActivatedOrApproved) {
        refreshBalanceRef.current();
        refreshNotificationsRef.current();
      }
    }, targetLoanUid);

    // 4. Real-time Firestore notification listener: keeps the User Dashboard notification bell updated immediately
    const targetNotifUid = currentUser?.id || effectiveUid;
    hasActiveNotifsListenerRef.current = targetNotifUid;
    const unsubNotifications = firestoreSync.subscribeToNotifications(
      targetNotifUid,
      (newNotifs) => {
        const owned = (newNotifs || []).filter((n) => !n.userId || n.userId === targetNotifUid);
        setNotifications((prev) => {
          const merged = new Map<string, NotificationItem>();
          prev.forEach((n) => {
            if (!n.userId || n.userId === targetNotifUid) merged.set(n.id, n);
          });
          owned.forEach((n) => {
            const existing = merged.get(n.id);
            merged.set(n.id, {
              ...n,
              read: Boolean(n.read || existing?.read),
            });
          });
          return Array.from(merged.values()).sort(
            (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
        });
        setLastUpdateTimestamp(Date.now());
      },
      currentUserRef.current?.permanentAccountNumber,
      currentUserRef.current?.email,
      () => {
        if (hasActiveNotifsListenerRef.current === targetNotifUid) {
          hasActiveNotifsListenerRef.current = null;
        }
      },
      () => {
        hasActiveNotifsListenerRef.current = targetNotifUid;
      }
    );

    // 5. Perform initial once-per-session check for pending withdrawal reversals (preserves reversal processing without re-running on profile updates)
    if (targetNotifUid && checkedReversalsUidRef.current !== targetNotifUid) {
      checkedReversalsUidRef.current = targetNotifUid;
      api.checkAndExecutePendingWithdrawalReversals(targetNotifUid).catch(() => {});
    }

    // 6. Silently sync FCM registration token for the session ONLY if browser permission is already granted;
    // mark syncedPushUidRef exclusively after /api/push/register succeeds so transient failures can retry safely,
    // and re-verify periodically on visibility/online recovery in case the browser rotated the FCM token.
    let isSessionPushActive = true;
    let lastPushSyncCheckMs = 0;
    const PUSH_TOKEN_RECHECK_INTERVAL_MS = 15 * 60 * 1000;
    const triggerSessionPushSync = (forceRecheck: boolean = false) => {
      if (!isSessionPushActive || !targetNotifUid) return;
      if (!forceRecheck && syncedPushUidRef.current === targetNotifUid) return;
      if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') return;

      lastPushSyncCheckMs = Date.now();
      synchronizeSessionPushToken({
        targetUid: targetNotifUid,
        syncedPushUidRef,
        inFlightSyncUidRef: inFlightPushSyncUidRef,
        syncFn: (uid) => pushNotificationService.syncTokenForUser(uid),
        isStillActive: () =>
          isSessionPushActive &&
          (currentUserRef.current?.id === targetNotifUid || auth.currentUser?.uid === targetNotifUid),
        forceRecheck,
      }).catch(() => {});
    };

    triggerSessionPushSync(false);

    const handlePushRetryTrigger = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const shouldRecheckRotatedToken =
        syncedPushUidRef.current === targetNotifUid &&
        Date.now() - lastPushSyncCheckMs >= PUSH_TOKEN_RECHECK_INTERVAL_MS;
      triggerSessionPushSync(shouldRecheckRotatedToken);
    };

    // 7. Listen to foreground push notifications while tab is open & display visible banner/toast.
    // Avoid redundant notification/balance refreshes when live Firestore onSnapshot listeners are active.
    const unsubPush = pushNotificationService.listenToForegroundMessages((_rawPayload, normalizedPush) => {
      const plan = resolveForegroundPushRefreshPlan({
        userId: targetNotifUid,
        hasActiveNotificationsListener: hasActiveNotifsListenerRef.current === targetNotifUid,
        isBalanceCached: isBalanceCachedRef.current,
        hasBalanceMetrics: balanceMetricsRef.current !== null,
        balanceOwnerUid: balanceOwnerUidRef.current,
      });
      if (plan.shouldRefreshNotifications) {
        refreshNotificationsRef.current();
      }
      if (plan.shouldRefreshBalance) {
        refreshBalanceRef.current();
      }
      if (normalizedPush) {
        setForegroundPushNotifications((prev) => {
          if (prev.some((item) => item.dedupeKey === normalizedPush.dedupeKey)) {
            return prev;
          }
          return [normalizedPush, ...prev].slice(0, 3);
        });
      }
    });

    const unsubSwNav = pushNotificationService.listenToServiceWorkerNavigationMessages((navTarget) => {
      navigateToNotificationTarget(navTarget);
    });

    // 8. Instant multi-tab / same-window event listener for immediate zero-latency KYC reflection
    const handleKycStatusUpdated = (e: any) => {
      const detail = e.detail;
      const activeUser = currentUserRef.current;
      if (!detail) return;
      if (activeUser?.id && detail.userId === activeUser.id) {
        if (detail.user) {
          setCurrentUser((prev) => {
            if (!prev) return detail.user;
            // Invariant: Once kycStatus === 'verified', customer-side state sync events cannot downgrade it
            const targetKyc = detail.user.kycStatus;
            const effectiveKyc = (prev.kycStatus === 'verified' && targetKyc !== 'verified')
              ? 'verified'
              : (targetKyc || prev.kycStatus);
            // Invariant: If account is frozen, a KYC event must NEVER unfreeze it
            const effectiveStatus = prev.status === 'frozen' ? 'frozen' : (detail.user.status || prev.status || 'active');
            return {
              ...prev,
              ...detail.user,
              status: effectiveStatus,
              kycStatus: effectiveKyc,
              dailyTransactionLimit: effectiveKyc === 'verified' ? 1000000 : (detail.user.dailyTransactionLimit || prev.dailyTransactionLimit),
              avatarUrl: getPersistedAvatar(detail.userId, detail.user.avatarUrl || prev?.avatarUrl),
            };
          });
        } else if (detail.kycStatus) {
          setCurrentUser((prev) => {
            if (!prev) return prev;
            // Invariant: If previous status is verified, ignore any downgrade from local events
            if (prev.kycStatus === 'verified' && detail.kycStatus !== 'verified') {
              return prev;
            }
            // Invariant: Preserve frozen status
            const effectiveStatus = prev.status === 'frozen' ? 'frozen' : (prev.status || 'active');
            return {
              ...(prev as any),
              kycStatus: detail.kycStatus,
              dailyTransactionLimit: detail.kycStatus === 'verified' ? 1000000 : (prev?.dailyTransactionLimit || 25000),
              status: effectiveStatus,
            };
          });
        }
      }
    };

    const handleStorageEvent = (e: StorageEvent) => {
      if (e.key === 'monvera_kyc_sync_event' && e.newValue) {
        try {
          const data = JSON.parse(e.newValue);
          const activeUser = currentUserRef.current;
          if (activeUser?.id && data.userId === activeUser.id) {
            refreshProfileRef.current();
          }
        } catch {}
      }
    };

    // Note: With active Firestore onSnapshot listeners for accounts/{uid}, users/{uid},
    // loans, and notifications, repetitive document polling on window focus/visibilitychange
    // is redundant and rapidly exhausts Firestore free quotas. Reversals are checked upon initial mount.

    const handleBalanceUpdated = (e: any) => {
      const detail = e.detail;
      const activeUser = currentUserRef.current;
      if (!detail || !activeUser?.id) return;
      if (isTargetUser(detail)) {
        if (detail.balanceMetrics) {
          applyLiveBalanceMetrics(activeUser.id, detail.balanceMetrics);
          setLastUpdateTimestamp(Date.now());
        } else {
          refreshBalanceRef.current();
        }
      }
    };

    const upsertIncomingNotification = (incoming: NotificationItem) => {
      setNotifications((prev) => {
        const merged = new Map<string, NotificationItem>();
        prev.forEach((n) => merged.set(n.id, n));
        const existing = merged.get(incoming.id);
        merged.set(incoming.id, {
          ...incoming,
          read: Boolean(incoming.read || existing?.read),
          createdAt: existing?.createdAt || incoming.createdAt,
        });
        return Array.from(merged.values()).sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      });
      setLastUpdateTimestamp(Date.now());
    };

    const handleNotificationCreated = (e: any) => {
      const detail = e.detail;
      if (!detail) return;
      if (isTargetUser(detail)) {
        if (detail.notification) {
          upsertIncomingNotification(detail.notification);
        } else {
          refreshNotificationsRef.current();
        }
      }
    };

    let syncChannel: BroadcastChannel | null = null;
    try {
      syncChannel = new BroadcastChannel('monvera_sync_channel');
      syncChannel.onmessage = (event) => {
        const data = event.data;
        const activeUser = currentUserRef.current;
        if (!data || !activeUser?.id) return;
        if (isTargetUser(data)) {
          if (data.balanceMetrics) {
            applyLiveBalanceMetrics(activeUser.id, data.balanceMetrics);
            setLastUpdateTimestamp(Date.now());
          } else {
            refreshBalanceRef.current();
          }
          if (data.notification) {
            upsertIncomingNotification(data.notification);
          } else {
            refreshNotificationsRef.current();
          }
        }
      };
    } catch {}

    const handlePushStatusUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (
        detail?.userId === targetNotifUid &&
        detail?.status === 'granted' &&
        detail?.token
      ) {
        syncedPushUidRef.current = targetNotifUid;
      }
    };

    const handleOnlineRecovery = () => {
      handlePushRetryTrigger();
      if (
        lastBalanceErrorCategoryRef.current === 'AUTH_FAILURE' ||
        lastBalanceErrorCategoryRef.current === 'PERMISSION_FAILURE'
      ) {
        return;
      }
      if (isBalanceCachedRef.current || !balanceMetricsRef.current) {
        refreshBalanceRef.current();
      }
    };

    window.addEventListener('monvera_kyc_status_updated', handleKycStatusUpdated);
    window.addEventListener('monvera_balance_updated', handleBalanceUpdated);
    window.addEventListener('monvera_notification_created', handleNotificationCreated);
    window.addEventListener('monvera_push_status_updated', handlePushStatusUpdated);
    window.addEventListener('storage', handleStorageEvent);
    window.addEventListener('online', handleOnlineRecovery);
    document.addEventListener('visibilitychange', handlePushRetryTrigger);

    return () => {
      isSessionPushActive = false;
      if (hasActiveNotifsListenerRef.current === targetNotifUid) {
        hasActiveNotifsListenerRef.current = null;
      }
      unsubBalance();
      unsubProfile();
      unsubLoans();
      unsubNotifications();
      unsubPush();
      unsubSwNav();
      if (syncChannel) {
        try {
          syncChannel.close();
        } catch {}
      }
      window.removeEventListener('monvera_kyc_status_updated', handleKycStatusUpdated);
      window.removeEventListener('monvera_balance_updated', handleBalanceUpdated);
      window.removeEventListener('monvera_notification_created', handleNotificationCreated);
      window.removeEventListener('monvera_push_status_updated', handlePushStatusUpdated);
      window.removeEventListener('storage', handleStorageEvent);
      window.removeEventListener('online', handleOnlineRecovery);
      document.removeEventListener('visibilitychange', handlePushRetryTrigger);
    };
  }, [currentUser?.id, applyLiveBalanceMetrics, hydrateCachedBalanceIfNeeded]);

  // Bounded exponential backoff reconnect (15s -> 30s -> 60s -> 120s max) for cached balances and cache-less sync failures
  const hasCachelessSyncFailure = balanceMetrics === null && balanceSyncError !== null;
  const isTerminalSyncCategory =
    balanceSyncErrorCategory === 'AUTH_FAILURE' || balanceSyncErrorCategory === 'PERMISSION_FAILURE';

  useEffect(() => {
    const activeUid = currentUser?.id;
    const initialPolicy = getBalanceReconnectPolicy({
      uid: activeUid,
      isBalanceCached,
      hasBalanceMetrics: balanceMetrics !== null,
      balanceSyncError,
      errorCategory: lastBalanceErrorCategoryRef.current,
      attemptIndex: 0,
    });
    if (!activeUid || !initialPolicy.shouldSchedule) return;

    let cancelled = false;
    let attemptIndex = 0;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let waitingForVisible = false;

    const clearPendingTimer = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };

    const scheduleNextRetry = () => {
      if (cancelled) return;
      if (
        lastBalanceErrorCategoryRef.current === 'AUTH_FAILURE' ||
        lastBalanceErrorCategoryRef.current === 'PERMISSION_FAILURE'
      ) {
        return;
      }
      const policy = getBalanceReconnectPolicy({
        uid: activeUid,
        isBalanceCached: isBalanceCachedRef.current,
        hasBalanceMetrics: balanceMetricsRef.current !== null,
        balanceSyncError: balanceSyncErrorRef.current,
        errorCategory: lastBalanceErrorCategoryRef.current,
        attemptIndex,
      });
      if (!policy.shouldSchedule || policy.delayMs === null) {
        if (policy.isExhaustedAccountNotFound) {
          const exhaustedMsg =
            'Your account ledger could not be located yet. Please select Retry Sync or contact Monvera Support.';
          balanceSyncErrorRef.current = exhaustedMsg;
          setBalanceSyncError(exhaustedMsg);
        }
        return;
      }
      clearPendingTimer();
      const delayMs = getReconnectBackoffDelayMs(attemptIndex);
      timeoutHandle = setTimeout(async () => {
        if (cancelled) return;
        const preRunPolicy = getBalanceReconnectPolicy({
          uid: activeUid,
          isBalanceCached: isBalanceCachedRef.current,
          hasBalanceMetrics: balanceMetricsRef.current !== null,
          balanceSyncError: balanceSyncErrorRef.current,
          errorCategory: lastBalanceErrorCategoryRef.current,
          attemptIndex,
        });
        if (!preRunPolicy.shouldSchedule) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          waitingForVisible = true;
          return;
        }
        waitingForVisible = false;
        if (!inflightBalancePromiseRef.current) {
          try {
            await refreshBalanceRef.current();
          } catch {}
        }
        if (cancelled) return;
        attemptIndex += 1;
        scheduleNextRetry();
      }, delayMs);
    };

    const handleVisibilityResume = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'visible' && waitingForVisible) {
        waitingForVisible = false;
        scheduleNextRetry();
      }
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityResume);
    }

    scheduleNextRetry();

    return () => {
      cancelled = true;
      clearPendingTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityResume);
      }
    };
  }, [currentUser?.id, isBalanceCached, hasCachelessSyncFailure, isTerminalSyncCategory]);

  const getPersistedAvatar = (userId: string, defaultAvatar?: string) => {
    try {
      const stored = localStorage.getItem(`monvera_user_avatar_${userId}`);
      if (stored) return stored;
    } catch {
      // localStorage fallback
    }
    return defaultAvatar;
  };

  const cacheUserBalances = (userId: string, metrics: BalanceMetrics) => {
    writeCachedUserBalances(userId, metrics);
  };

  const getCachedUserBalances = (userId: string): BalanceMetrics | null => {
    return readCachedUserBalances(userId)?.metrics || null;
  };

  const cacheUserInDirectory = (user: UserProfile) => {
    try {
      if (typeof window === 'undefined' || !window.localStorage || !user) return;
      const existingRaw = localStorage.getItem('monvera_accounts_directory');
      let dir: UserProfile[] = existingRaw ? JSON.parse(existingRaw) : [];
      if (!Array.isArray(dir)) dir = [];
      const idx = dir.findIndex(
        (u) =>
          (u.id && u.id === user.id) ||
          (u.permanentAccountNumber && u.permanentAccountNumber === user.permanentAccountNumber)
      );
      if (idx >= 0) {
        dir[idx] = { ...dir[idx], ...user };
      } else {
        dir.push(user);
      }
      localStorage.setItem('monvera_accounts_directory', JSON.stringify(dir));
    } catch {}
  };

  const switchUser = useCallback(async (userId: string) => {
    setIsLoading(true);
    try {
      // 1. Immediately hydrate cached balances with explicit cached flag while live read runs
      hydrateCachedBalanceIfNeeded(userId);

      // Check if user exists in Firestore
      let userProfile = await firestoreSync.getUserProfile(userId);
      if (!userProfile) {
        const res = await api.getCurrentUser(userId);
        if (res.user) {
          userProfile = res.user;
        }
      }

      if (userProfile) {
        const persistedAvatar = getPersistedAvatar(userProfile.id, userProfile.avatarUrl);
        const resolvedUser = { ...userProfile, avatarUrl: persistedAvatar };
        setCurrentUser(resolvedUser);
        cacheUserInDirectory(resolvedUser);

        // Fetch verified positive Firestore ledger first, or fall back to authenticated REST balance endpoint
        await resolveLiveOrCachedBalance(
          resolvedUser.id,
          resolvedUser.permanentAccountNumber,
          resolvedUser.email,
          undefined,
          {
            errorMessage: 'Temporarily unable to verify live ledger — showing cached balance if available.',
          }
        );
        const notifRes = await api.getNotifications(resolvedUser.id);
        if (notifRes.notifications) setNotifications(notifRes.notifications);
      }
    } catch (err) {
      console.error('Error switching user:', err);
      hydrateCachedBalanceIfNeeded(
        userId,
        'Temporarily unable to verify live ledger — showing cached balance if available.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [resolveLiveOrCachedBalance, hydrateCachedBalanceIfNeeded]);

  // Firebase Auth State Listener & Initial Setup
  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);

    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser: FirebaseUser | null) => {
      if (!isMounted) return;

      if (firebaseUser) {
        if (
          isHydratingSessionRef.current === '__pending_login__' ||
          isHydratingSessionRef.current === firebaseUser.uid
        ) {
          console.log('[Auth] Active session hydration already in progress for UID:', firebaseUser.uid, '- skipping redundant onAuthStateChanged queries.');
          return;
        }

        try {
          console.log('[Auth] Authenticated Firebase user detected:', firebaseUser.uid);

          // Immediately hydrate any cached balance labeled as Cached — reconnecting before async network reads settle
          if (isMounted) {
            hydrateCachedBalanceIfNeeded(firebaseUser.uid);
          }

          // Fetch authoritative Firestore user profile and account balances concurrently
          const [fsUserProfile, initialFsMetrics] = await Promise.all([
            firestoreSync.getUserProfile(firebaseUser.uid),
            firestoreSync.getAccountBalances(firebaseUser.uid).catch(() => null),
          ]);
          let userProfile = fsUserProfile;

          if (!userProfile) {
            // If user signed in but doc not yet synced, try api or fallback
            const res = await api.getCurrentUser(firebaseUser.uid);
            if (res.user) userProfile = res.user;
          }

          let hasAdminClaim = false;
          try {
            const tokenResult = await firebaseUser.getIdTokenResult();
            hasAdminClaim =
              tokenResult?.claims?.admin === true ||
              tokenResult?.claims?.role === 'admin' ||
              tokenResult?.claims?.role === 'super_admin';
          } catch {}

          const isAdminContext =
            checkIsAdminPath() ||
            hasAdminClaim ||
            userProfile?.role === 'admin' ||
            userProfile?.role === 'super_admin';

          // Reconstruct transient in-memory profile for authenticated admins whose Firebase account has no users/{uid} doc yet
          if (!userProfile && (checkIsAdminPath() || hasAdminClaim)) {
            const emailStr = (firebaseUser.email || '').toLowerCase();
            userProfile = {
              id: firebaseUser.uid,
              username: emailStr.split('@')[0] || `admin_${firebaseUser.uid.slice(0, 5)}`,
              firstName: firebaseUser.displayName?.split(' ')[0] || 'Monvera',
              lastName: firebaseUser.displayName?.split(' ').slice(1).join(' ') || 'Administrator',
              fullName: firebaseUser.displayName || 'Monvera Administrator',
              email: emailStr,
              phone: '+1 (555) 000-0000',
              permanentAccountNumber: '0000000000',
              country: 'United States',
              status: 'active',
              role: 'customer',
              membershipTier: 'Private Wealth',
              twoFactorEnabled: false,
              createdAt: new Date().toISOString(),
              kycStatus: 'verified',
              dailyTransactionLimit: 1000000,
            };
          }

          if (userProfile && isMounted) {
            const persistedAvatar = getPersistedAvatar(userProfile.id, userProfile.avatarUrl);
            const isEmailVerified = !!firebaseUser.emailVerified;
            let isMfaEnrolled = false;
            try {
              const enrolledFactors = multiFactor(firebaseUser).enrolledFactors;
              isMfaEnrolled = enrolledFactors.some((f) => f.factorId === TotpMultiFactorGenerator.FACTOR_ID);
            } catch {}

            let resolvedRole = userProfile.role || 'customer';
            if (isAdminContext) {
              const adminCheck = await api.verifyAdminSession();
              if (adminCheck.isAdmin) {
                resolvedRole = 'admin';
              } else if (!adminCheck.recoverable) {
                // Explicit non-admin rejection: never trust client-side/Firebase claims alone as admin authorization
                resolvedRole = resolvedRole === 'admin' || resolvedRole === 'super_admin' ? 'customer' : resolvedRole;
              }
            }

            let resolvedUser: UserProfile = {
              ...userProfile,
              id: firebaseUser.uid,
              role: resolvedRole,
              emailVerified: isEmailVerified,
              avatarUrl: persistedAvatar,
              twoFactorEnabled: isMfaEnrolled || userProfile.twoFactorEnabled,
            };

            if (isMounted) {
              await resolveLiveOrCachedBalance(
                resolvedUser.id,
                resolvedUser.permanentAccountNumber,
                resolvedUser.email,
                initialFsMetrics,
                {
                  checkMounted: () => isMounted,
                  profileHint: resolvedUser,
                  isAdminContext:
                    isAdminContext || resolvedRole === 'admin' || resolvedRole === 'super_admin',
                  onUserProvisioned: (provisionedUser) => {
                    resolvedUser = {
                      ...resolvedUser,
                      ...provisionedUser,
                      id: firebaseUser.uid,
                    };
                  },
                  errorMessage: 'Temporarily unable to retrieve live ledger balance — displaying cached balance if available.',
                }
              );
            }

            if (isMounted) {
              firestoreSync.clearSupportChatCache({ keepUserId: firebaseUser.uid });
              setCurrentUser(resolvedUser);
              cacheUserInDirectory(resolvedUser);

              const pendingNav =
                pendingUrlDeepLinkRef.current ||
                (typeof window !== 'undefined' && !checkIsAdminPath()
                  ? parseNotificationDeepLinkFromUrl(window.location.pathname, window.location.search) ||
                    readPendingNotificationNavTarget()
                  : null);

              if (pendingNav && resolvedRole !== 'admin' && resolvedRole !== 'super_admin') {
                clearIntendedGrantView();
                savePendingNotificationNavTarget(pendingNav);
                pendingUrlDeepLinkRef.current = null;
                setActiveModal(null);
                setCurrentView(pendingNav.actionView);
                cleanDeepLinkQueryParams();
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('monvera_notification_navigate', { detail: pendingNav }));
                }
              } else if (resolvedRole !== 'admin' && resolvedRole !== 'super_admin' && consumeIntendedGrantView()) {
                setActiveModal(null);
                setCurrentView('grants');
              }
            }

            // Load nonessential notifications in background so slow HTTP requests never block session hydration
            api.getNotifications(resolvedUser.id, resolvedUser.permanentAccountNumber, resolvedUser.email)
              .then((notifRes) => {
                if (notifRes?.notifications && isMounted) setNotifications(notifRes.notifications);
              })
              .catch(() => {});

            // If email verification status changed in Firebase Auth, sync to Firestore
            if (userProfile.permanentAccountNumber !== '0000000000' && userProfile.emailVerified !== isEmailVerified) {
              firestoreSync.saveUserProfile(userProfile.id, { emailVerified: isEmailVerified }).catch(console.error);
            }
          }
        } catch (err) {
          console.error('[Auth] Error fetching user profile on auth change:', err);
          if (isMounted && firebaseUser?.uid) {
            hydrateCachedBalanceIfNeeded(
              firebaseUser.uid,
              'Temporarily unable to retrieve live ledger balance — displaying cached balance if available.'
            );
          }
        }
      } else {
        // No authenticated session
        checkedReversalsUidRef.current = null;
        syncedPushUidRef.current = null;
        inFlightPushSyncUidRef.current = null;
        hasActiveNotifsListenerRef.current = null;
        provisioningRecoveryTrackerRef.current.attemptsByUid.clear();
        provisioningRecoveryTrackerRef.current.lastAttemptAtByUid.clear();
        provisioningRecoveryTrackerRef.current.inflightByUid.clear();
        balanceOwnerUidRef.current = null;
        balanceMetricsRef.current = null;
        isBalanceCachedRef.current = false;
        balanceSyncErrorRef.current = null;
        balanceVerifiedLiveRef.current = false;
        lastLiveBalanceConfirmedRef.current = null;
        lastBalanceErrorCategoryRef.current = 'OK';
        if (isMounted) {
          firestoreSync.clearSupportChatCache();
          setCurrentUser(null);
          setBalanceMetrics(null);
          setIsBalanceCached(false);
          setBalanceSyncError(null);
          setBalanceSyncErrorCategory('OK');
          setBalanceLastSyncedAt(null);
          setNotifications([]);
          setForegroundPushNotifications([]);

          const pendingNav =
            pendingUrlDeepLinkRef.current ||
            (typeof window !== 'undefined' && !checkIsAdminPath()
              ? parseNotificationDeepLinkFromUrl(window.location.pathname, window.location.search)
              : null);
          if (pendingNav) {
            pendingUrlDeepLinkRef.current = pendingNav;
            savePendingNotificationNavTarget(pendingNav);
            setCurrentView('login');
          }
        }
      }

      if (isMounted) setIsLoading(false);
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [fetchUsers, applyLiveBalanceMetrics, resolveLiveOrCachedBalance, hydrateCachedBalanceIfNeeded]);

  /**
   * Internal session hydrator that completes profile synchronization,
   * ledger verification, and navigation state setup.
   */
  const hydrateUserSession = async (
    firebaseUser: FirebaseUser,
    cleanPassword?: string,
    emailFallback?: string,
    options?: { isAdminLoginFlow?: boolean }
  ): Promise<UserProfile & { _adminVerification?: { isAdmin: boolean; recoverable?: boolean; errorCode?: string; error?: string } }> => {
    const uid = firebaseUser.uid;
    const emailToAuth = firebaseUser.email || emailFallback || '';
    console.log(`[Auth] Hydrating session for Firebase User UID: ${uid}`);

    // Mark UID as actively hydrating to prevent duplicate queries from onAuthStateChanged
    isHydratingSessionRef.current = uid;
    // Immediately hydrate any cached balance (clearly marked cached until live balance resolves)
    hydrateCachedBalanceIfNeeded(uid);

    try {
      // 1. Fetch User Profile (users/{uid}) and Account Balances (accounts/{uid}) concurrently in a single RTT
      const [fsProfile, initialFsMetrics] = await Promise.all([
        firestoreSync.getUserProfile(uid),
        firestoreSync.getAccountBalances(uid).catch(() => null),
      ]);
      let userProfile = fsProfile;

      // If not yet in Firestore, check directory cache or server before creating baseline
      if (!userProfile) {
        console.log(`[Auth] Profile not found in direct Firestore lookup for ${uid}. Searching cache...`);
        let cachedExisting: UserProfile | null = null;
        if (typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem('monvera_accounts_directory');
            const directory: any[] = raw ? JSON.parse(raw) : [];
            cachedExisting = directory.find((u: any) => u.id === uid || u.email?.toLowerCase() === emailToAuth.toLowerCase()) || null;
          } catch {}
        }

        if (!cachedExisting) {
          try {
            const res = await api.getCurrentUser(uid);
            if (res?.user) cachedExisting = res.user;
          } catch {}
        }

        if (cachedExisting) {
          userProfile = cachedExisting;
        } else {
          const fallbackProfile: UserProfile = {
            id: uid,
            username: emailToAuth.split('@')[0] || `user_${uid.slice(0, 5)}`,
            firstName: options?.isAdminLoginFlow ? 'Monvera' : (emailToAuth.split('@')[0] || 'Valued'),
            lastName: options?.isAdminLoginFlow ? 'Administrator' : 'Customer',
            email: emailToAuth.toLowerCase(),
            phone: '+1 (555) 000-0000',
            permanentAccountNumber: options?.isAdminLoginFlow ? '0000000000' : `10${Math.floor(10000000 + Math.random() * 90000000)}`,
            country: 'United States',
            status: 'active',
            role: 'customer',
            membershipTier: options?.isAdminLoginFlow ? 'Private Wealth' : 'Standard',
            twoFactorEnabled: false,
            createdAt: new Date().toISOString(),
            kycStatus: options?.isAdminLoginFlow ? 'verified' : 'unverified',
            dailyTransactionLimit: 1000000,
          };
          // Frontend-only fallback: NEVER persist fallbackProfile with unverified status to Firestore
          userProfile = fallbackProfile;
        }
      }

      // Check authoritative enrolled MFA factors in Firebase Auth
      let isMfaEnrolled = false;
      try {
        const enrolled = multiFactor(firebaseUser).enrolledFactors;
        isMfaEnrolled = enrolled.some((f) => f.factorId === TotpMultiFactorGenerator.FACTOR_ID);
      } catch {}

      const persistedAvatar = getPersistedAvatar(userProfile.id, userProfile.avatarUrl);
      let resolvedRole = userProfile.role || 'customer';
      let isUserAdmin = false;
      let adminVerification: { isAdmin: boolean; recoverable?: boolean; errorCode?: string; error?: string } | undefined;

      // Verify administrator authorization with backend ONLY when on admin flow/path or profile already carries admin role
      const shouldVerifyAdmin =
        Boolean(options?.isAdminLoginFlow) ||
        checkIsAdminPath() ||
        resolvedRole === 'super_admin' ||
        resolvedRole === 'admin';

      if (shouldVerifyAdmin && firebaseUser) {
        const adminCheck = await api.verifyAdminSession({ forceRefresh: Boolean(options?.isAdminLoginFlow) });
        adminVerification = adminCheck;
        if (adminCheck.isAdmin) {
          isUserAdmin = true;
          resolvedRole = 'admin';
        } else if (!adminCheck.recoverable) {
          // Explicit rejection from server: do NOT treat Firebase login or client role as admin authorization
          isUserAdmin = false;
          if (resolvedRole === 'admin' || resolvedRole === 'super_admin') {
            resolvedRole = 'customer';
          }
        }
      }

      let finalUser: UserProfile = {
        ...userProfile,
        id: uid,
        role: resolvedRole,
        avatarUrl: persistedAvatar,
        twoFactorEnabled: isMfaEnrolled || userProfile.twoFactorEnabled,
      };

      // 2. Resolve authoritative account balances: never accept zero-valued client UID record as authoritative
      // without verifying legacy/backend via /api/accounts/balance
      await resolveLiveOrCachedBalance(
        uid,
        finalUser.permanentAccountNumber,
        finalUser.email,
        initialFsMetrics,
        {
          profileHint: finalUser,
          isAdminContext:
            isUserAdmin ||
            Boolean(options?.isAdminLoginFlow) ||
            checkIsAdminPath() ||
            resolvedRole === 'admin' ||
            resolvedRole === 'super_admin',
          onUserProvisioned: (provisionedUser) => {
            finalUser = {
              ...finalUser,
              ...provisionedUser,
              id: uid,
            };
          },
          errorMessage: 'Temporarily unable to retrieve live ledger balance — displaying cached balance if available.',
        }
      );

      // Commit resolved user & navigation view cleanly once balances are ready
      setCurrentUser(finalUser);
      cacheUserInDirectory(finalUser);

      // 3. Asynchronously fetch notifications in background without blocking login navigation
      api.getNotifications(uid, finalUser.permanentAccountNumber, finalUser.email)
        .then((notifRes) => {
          if (notifRes?.notifications) {
            setNotifications(notifRes.notifications);
          }
        })
        .catch(() => {});

      if (isUserAdmin || checkIsAdminPath() || options?.isAdminLoginFlow) {
        setCurrentView('admin');
        setActiveModal(null);
      } else {
        const pendingNav = pendingUrlDeepLinkRef.current || readPendingNotificationNavTarget();
        if (pendingNav) {
          clearIntendedGrantView();
          savePendingNotificationNavTarget(pendingNav);
          pendingUrlDeepLinkRef.current = null;
          setCurrentView(pendingNav.actionView);
          setActiveModal(sanitizePushActionModal(pendingNav.actionModal) ?? null);
          cleanDeepLinkQueryParams();
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('monvera_notification_navigate', { detail: pendingNav }));
          }
        } else {
          const targetView: AppView = consumeIntendedGrantView() ? 'grants' : 'dashboard';
          setCurrentView(targetView);
          setActiveModal(null);
        }
      }
      return { ...finalUser, _adminVerification: adminVerification };
    } finally {
      setTimeout(() => {
        if (isHydratingSessionRef.current === uid) {
          isHydratingSessionRef.current = null;
        }
      }, 400);
    }
  };

  /**
   * Real Monvera User Login via Firebase Authentication & Firestore
   */
  const login = async (
    identifier: string,
    password?: string
  ): Promise<{
    success: boolean;
    error?: string;
    errorCode?: string;
    mfaRequired?: boolean;
    resolver?: MultiFactorResolver;
    hint?: MultiFactorInfo;
  }> => {
    setIsLoading(true);
    try {
      const cleanIdentifier = identifier.trim();
      const cleanPassword = password || '';

      if (!cleanIdentifier) {
        return { success: false, error: 'Please enter your email or Monvera Account Number.' };
      }
      if (!cleanPassword) {
        return { success: false, error: 'Please enter your account password.' };
      }

      let emailToAuth = cleanIdentifier;

      // If user entered Account Number or Username instead of Email
      if (!cleanIdentifier.includes('@')) {
        let matchedEmail: string | null = null;
        const cleanAcc = cleanIdentifier.replace(/[-\s]/g, '');
        const cleanUser = cleanIdentifier.toLowerCase().replace(/^@/, '');

        // 1. Instant local directory cache lookup (0ms)
        if (typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem('monvera_accounts_directory');
            if (raw) {
              const directory: any[] = JSON.parse(raw);
              const found = directory.find((u: any) => {
                const uAcc = (u.permanentAccountNumber || u.accountNumber || '').replace(/[-\s]/g, '');
                const uUser = (u.username || '').toLowerCase().replace(/^@/, '');
                return (cleanAcc && uAcc === cleanAcc) || (cleanUser && uUser === cleanUser);
              });
              if (found?.email) {
                matchedEmail = found.email;
              }
            }
          } catch {}
        }

        // 2. Query Firestore concurrently in parallel across identifier fields if not found in local cache
        if (!matchedEmail) {
          try {
            const usersCol = collection(db, 'users');
            const [snapAcc, snapLegacyAcc, snapUser, snapUserLower, snapUserFolded] = await Promise.all([
              cleanAcc ? getDocs(query(usersCol, where('permanentAccountNumber', '==', cleanAcc))) : Promise.resolve(null),
              cleanAcc ? getDocs(query(usersCol, where('accountNumber', '==', cleanAcc))) : Promise.resolve(null),
              getDocs(query(usersCol, where('username', '==', cleanIdentifier.replace(/^@/, '')))),
              getDocs(query(usersCol, where('usernameLower', '==', cleanUser))),
              getDocs(query(usersCol, where('username', '==', cleanUser)))
            ]);

            const docSnap = (snapAcc && !snapAcc.empty && snapAcc.docs[0]) ||
                            (snapLegacyAcc && !snapLegacyAcc.empty && snapLegacyAcc.docs[0]) ||
                            (snapUser && !snapUser.empty && snapUser.docs[0]) ||
                            (snapUserLower && !snapUserLower.empty && snapUserLower.docs[0]) ||
                            (snapUserFolded && !snapUserFolded.empty && snapUserFolded.docs[0]);

            if (docSnap) {
              const userData = docSnap.data();
              matchedEmail = userData.email || null;
            }
          } catch (lookupErr) {
            console.warn('[Auth] Firestore account lookup error:', lookupErr);
          }
        }

        // Secondary fallback to firestoreSync directory lookup if needed
        if (!matchedEmail) {
          try {
            const fsUser = await firestoreSync.findRecipient(cleanIdentifier);
            if (fsUser && fsUser.email) {
              matchedEmail = fsUser.email;
            }
          } catch {}
        }

        if (matchedEmail) {
          emailToAuth = matchedEmail;
        } else {
          return {
            success: false,
            error: 'No Monvera account found with that Account Number or Username.',
          };
        }
      }

      // 0. Only invoke administrator authentication endpoint when signing in through the private admin portal path
      if (checkIsAdminPath()) {
        let adminAuthAttempted = false;
        try {
          const adminAuthRes = await api.adminLogin(emailToAuth, cleanPassword);
          if (adminAuthRes.isAdminAttempt) {
            adminAuthAttempted = true;
            if (!adminAuthRes.success || !adminAuthRes.customToken) {
              return {
                success: false,
                errorCode: adminAuthRes.errorCode || 'INVALID_CREDENTIALS',
                error: adminAuthRes.error || 'Invalid administrator email or password. Access denied.',
              };
            }

            // Sign in using the cryptographically minted Firebase Custom Token
            console.log(`[Auth] Authenticating administrator ${emailToAuth} via verified backend session...`);
            isHydratingSessionRef.current = '__pending_login__';
            let userCredential;
            try {
              userCredential = await signInWithCustomToken(auth, adminAuthRes.customToken);
            } catch (fbSignErr) {
              if (isHydratingSessionRef.current === '__pending_login__') {
                isHydratingSessionRef.current = null;
              }
              throw fbSignErr;
            }
            const hydrated = await hydrateUserSession(userCredential.user, cleanPassword, emailToAuth, {
              isAdminLoginFlow: true,
            });
            if (!hydrated._adminVerification?.isAdmin) {
              if (!hydrated._adminVerification?.recoverable) {
                await signOut(auth).catch(() => {});
                clearAdminSessionToken();
              }
              return {
                success: false,
                errorCode: hydrated._adminVerification?.errorCode || 'ADMIN_SESSION_UNVERIFIED',
                error:
                  hydrated._adminVerification?.error ||
                  'Administrator session could not be verified by the server.',
              };
            }
            setCurrentViewState('admin');
            return { success: true };
          } else {
            return {
              success: false,
              errorCode: adminAuthRes.errorCode || 'INVALID_CREDENTIALS',
              error: adminAuthRes.error || 'Invalid administrator email or password.',
            };
          }
        } catch (adminErr: any) {
          console.warn('[Auth] Administrator authentication check notice:', adminErr);
          return {
            success: false,
            errorCode: 'AUTH_FAILED',
            error: adminErr?.message || 'Administrator authentication failed. Access denied.',
          };
        }

        if (adminAuthAttempted) {
          return {
            success: false,
            errorCode: 'ADMIN_AUTH_FAILED',
            error: 'Administrator authentication failed. Access denied.',
          };
        }
      }

      // 1. Authenticate customer directly with Firebase Authentication (lock hydration before Firebase emits onAuthStateChanged)
      console.log(`[Auth] Authenticating ${emailToAuth} with Firebase Auth...`);
      isHydratingSessionRef.current = '__pending_login__';
      let userCredential;
      try {
        userCredential = await signInWithEmailAndPassword(auth, emailToAuth, cleanPassword);
      } catch (fbLoginErr) {
        if (isHydratingSessionRef.current === '__pending_login__') {
          isHydratingSessionRef.current = null;
        }
        throw fbLoginErr;
      }
      await hydrateUserSession(userCredential.user, cleanPassword, emailToAuth);
      return { success: true };
    } catch (err: any) {
      console.error('[Firebase Auth Login Error]', err);
      if (err?.code === 'auth/multi-factor-auth-required') {
        const resolver = getMultiFactorResolver(auth, err);
        const totpHint = resolver.hints.find((h) => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
        return {
          success: false,
          mfaRequired: true,
          resolver,
          hint: totpHint || (resolver.hints[0] as MultiFactorInfo),
        };
      }
      const friendlyMsg = getFirebaseErrorMessage(err);
      return { success: false, error: friendlyMsg };
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Dedicated Administrator Login via Railway Backend and Firebase Custom Token exchange
   */
  const adminLogin = async (
    email: string,
    password: string
  ): Promise<{ success: boolean; errorCode?: string; error?: string }> => {
    setIsLoading(true);
    try {
      const cleanEmail = email.trim().toLowerCase();
      const cleanPassword = password || '';

      if (!cleanEmail) {
        return {
          success: false,
          errorCode: 'INVALID_INPUT',
          error: 'Please enter your administrator email address.',
        };
      }
      if (!cleanEmail.includes('@')) {
        return {
          success: false,
          errorCode: 'INVALID_INPUT',
          error: 'Please enter a valid administrator email address.',
        };
      }
      if (!cleanPassword) {
        return {
          success: false,
          errorCode: 'INVALID_INPUT',
          error: 'Please enter your administrator password.',
        };
      }

      // 1. Verify credentials against Railway environment variables on Node.js backend
      console.log(`[Auth] Verifying administrator credentials for ${cleanEmail} with backend...`);
      const res = await api.adminLogin(cleanEmail, cleanPassword);

      if (!res.success || !res.customToken) {
        return {
          success: false,
          errorCode: res.errorCode || 'INVALID_CREDENTIALS',
          error: res.error || 'Invalid administrator email or password.',
        };
      }

      // 2. Exchange cryptographically minted Firebase Custom Token (lock hydration before Firebase emits onAuthStateChanged)
      console.log(`[Auth] Exchanging Firebase Custom Token for administrator session...`);
      isHydratingSessionRef.current = '__pending_login__';
      let userCredential;
      try {
        userCredential = await signInWithCustomToken(auth, res.customToken);
      } catch (fbErr: any) {
        if (isHydratingSessionRef.current === '__pending_login__') {
          isHydratingSessionRef.current = null;
        }
        const fbCode = typeof fbErr?.code === 'string' ? fbErr.code : '';
        console.error('[Admin Auth] Firebase Custom Token exchange error:', fbCode || fbErr?.message || 'unknown-error');

        let diagnosticMsg = `Cryptographic session exchange failed${fbCode ? ` (${fbCode})` : ''}: Firebase was unable to accept the administrator session token.`;
        if (fbCode === 'auth/custom-token-mismatch') {
          diagnosticMsg =
            'Firebase rejected the administrator custom token (auth/custom-token-mismatch): the backend Firebase Admin service account project does not match frontend project "monvera-digital-banking".';
        } else if (fbCode === 'auth/invalid-custom-token') {
          diagnosticMsg =
            'Firebase rejected the administrator custom token (auth/invalid-custom-token): verify the backend Firebase Admin service account credentials and project configuration.';
        } else if (fbCode === 'auth/user-disabled') {
          diagnosticMsg =
            'Firebase rejected the administrator session (auth/user-disabled): this administrator account is disabled in Firebase Authentication.';
        } else if (fbCode === 'auth/network-request-failed') {
          diagnosticMsg =
            'Network failure contacting Firebase Authentication (auth/network-request-failed). Please check connectivity and try again.';
        }

        return {
          success: false,
          errorCode: 'TOKEN_AUTH_FAILED',
          error: diagnosticMsg,
        };
      }

      // 3. Hydrate administrator session and confirm server verification before reporting login success
      const hydrated = await hydrateUserSession(userCredential.user, cleanPassword, cleanEmail, {
        isAdminLoginFlow: true,
      });

      if (!hydrated._adminVerification?.isAdmin) {
        if (!hydrated._adminVerification?.recoverable) {
          await signOut(auth).catch(() => {});
          clearAdminSessionToken();
          setCurrentUser(null);
        }
        return {
          success: false,
          errorCode: hydrated._adminVerification?.errorCode || 'ADMIN_SESSION_UNVERIFIED',
          error:
            hydrated._adminVerification?.error ||
            'Server could not confirm administrator authorization for this session.',
        };
      }

      setCurrentViewState('admin');
      setActiveModal(null);
      return { success: true };
    } catch (err: any) {
      if (isHydratingSessionRef.current === '__pending_login__') {
        isHydratingSessionRef.current = null;
      }
      console.error('[Admin Auth] Unexpected administrator login error:', err);
      return {
        success: false,
        errorCode: 'UNEXPECTED',
        error: err?.message || 'An unexpected error occurred during administrator authentication.',
      };
    } finally {
      setIsLoading(false);
    }
  };

/**
 * Resolve TOTP MFA Challenge during Sign-In
 */
const resolveTotpLogin = async (
  resolver: MultiFactorResolver,
  code: string,
  hintUid: string,
  cleanPassword?: string
): Promise<{ success: boolean; error?: string }> => {
  setIsLoading(true);
  try {
    const cleanCode = code.trim().replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      return { success: false, error: 'Please enter the 6-digit code from your authenticator app.' };
    }
    const assertion = TotpMultiFactorGenerator.assertionForSignIn(hintUid, cleanCode);
    isHydratingSessionRef.current = '__pending_login__';
    let userCredential;
    try {
      userCredential = await resolver.resolveSignIn(assertion);
    } catch (mfaSignErr) {
      if (isHydratingSessionRef.current === '__pending_login__') {
        isHydratingSessionRef.current = null;
      }
      throw mfaSignErr;
    }
    await hydrateUserSession(userCredential.user, cleanPassword);
    return { success: true };
  } catch (err: any) {
    if (isHydratingSessionRef.current === '__pending_login__') {
      isHydratingSessionRef.current = null;
    }
    console.error('[MFA Resolve Error]', err);
    if (err?.code === 'auth/invalid-verification-code' || err?.code === 'auth/invalid-mfa-code') {
      return { success: false, error: 'Invalid authenticator code. Please check your authenticator app and try again.' };
    }
    if (err?.code === 'auth/code-expired') {
      return { success: false, error: 'The verification code has expired. Please enter the current rolling code.' };
    }
    return { success: false, error: err?.message || 'Failed to verify authenticator code.' };
  } finally {
    setIsLoading(false);
  }
};

/**
 * Re-authenticate current user with password for sensitive operations (MFA enrollment/unenrollment)
 */
const reauthenticateUser = async (password: string): Promise<{ success: boolean; error?: string }> => {
  try {
    if (!auth.currentUser || !auth.currentUser.email) {
      return { success: false, error: 'No active authenticated session.' };
    }
    const cred = EmailAuthProvider.credential(auth.currentUser.email, password);
    await reauthenticateWithCredential(auth.currentUser, cred);
    return { success: true };
  } catch (err: any) {
    console.error('[Reauth Error]', err);
    if (err?.code === 'auth/wrong-password' || err?.code === 'auth/invalid-credential') {
      return { success: false, error: 'Incorrect account password.' };
    }
    return { success: false, error: err?.message || 'Re-authentication failed. Please check your password.' };
  }
};

/**
 * Check if the active Firebase User has an enrolled TOTP factor
 */
const getEnrolledTotpFactor = (): MultiFactorInfo | null => {
  if (!auth.currentUser) return null;
  try {
    const enrolled = multiFactor(auth.currentUser).enrolledFactors;
    return enrolled.find((f) => f.factorId === TotpMultiFactorGenerator.FACTOR_ID) || null;
  } catch {
    return null;
  }
};

/**
 * Begin Real Firebase TOTP Multi-Factor Enrollment
 */
const startTotpEnrollment = async (): Promise<{
  success: boolean;
  totpSecret?: TotpSecret;
  qrCodeUrl?: string;
  secretKey?: string;
  error?: string;
  requiresReauth?: boolean;
}> => {
  if (!auth.currentUser) {
    return { success: false, error: 'You must be signed in to configure 2-Factor Authentication.' };
  }
  try {
    const multiFactorSession = await multiFactor(auth.currentUser).getSession();
    const totpSecret = await TotpMultiFactorGenerator.generateSecret(multiFactorSession);
    const email = auth.currentUser.email || currentUser?.email || 'customer@monvera.com';
    const qrCodeUrl = totpSecret.generateQrCodeUrl(email, 'Monvera Bank');
    return {
      success: true,
      totpSecret,
      qrCodeUrl,
      secretKey: totpSecret.secretKey,
    };
  } catch (err: any) {
    console.warn('[Firebase TOTP Setup Note]', err);
    if (err?.code === 'auth/requires-recent-login') {
      return {
        success: false,
        error: 'Recent authentication is required. Please re-enter your password to proceed.',
        requiresReauth: true,
      };
    }
    return {
      success: false,
      error: err?.message || 'Failed to initialize TOTP enrollment with Firebase.',
    };
  }
};

/**
 * Finalize Real Firebase TOTP Enrollment with verified 6-digit code
 */
const finishTotpEnrollment = async (
  totpSecret: TotpSecret,
  verificationCode: string,
  displayName: string = 'Google Authenticator'
): Promise<{ success: boolean; error?: string }> => {
  if (!auth.currentUser) {
    return { success: false, error: 'User is not logged in.' };
  }
  try {
    const cleanCode = verificationCode.replace(/\s+/g, '').trim();
    if (!cleanCode || cleanCode.length !== 6 || !/^\d{6}$/.test(cleanCode)) {
      return { success: false, error: 'Please enter a valid 6-digit numeric verification code.' };
    }

    const assertion = TotpMultiFactorGenerator.assertionForEnrollment(totpSecret, cleanCode);
    await multiFactor(auth.currentUser).enroll(assertion, displayName);

    if (currentUser) {
      const updatedUser: UserProfile = {
        ...currentUser,
        twoFactorEnabled: true,
      };
      setCurrentUser(updatedUser);
      cacheUserInDirectory(updatedUser);
      await firestoreSync.saveUserProfile(currentUser.id, { twoFactorEnabled: true }).catch(() => {});
    }

    return { success: true };
  } catch (err: any) {
    console.error('[Firebase TOTP Enrollment Error]', err);
    if (err?.code === 'auth/invalid-verification-code') {
      return {
        success: false,
        error: 'Invalid 6-digit authentication code. Please check Google Authenticator and try again.',
      };
    }
    if (err?.code === 'auth/requires-recent-login') {
      return {
        success: false,
        error: 'Your session has expired. Please re-enter your password and try again.',
      };
    }
    return {
      success: false,
      error: err?.message || 'Failed to complete TOTP enrollment.',
    };
  }
};

/**
 * Unenroll Real Firebase TOTP Multi-Factor Authentication
 */
const unenrollTotpMfa = async (): Promise<{
  success: boolean;
  error?: string;
  requiresReauth?: boolean;
}> => {
  if (!auth.currentUser) {
    return { success: false, error: 'User is not logged in.' };
  }
  try {
    const enrolled = multiFactor(auth.currentUser).enrolledFactors;
    const totpFactor = enrolled.find((f) => f.factorId === TotpMultiFactorGenerator.FACTOR_ID);

    if (totpFactor) {
      await multiFactor(auth.currentUser).unenroll(totpFactor);
    }

    if (currentUser) {
      const updatedUser: UserProfile = {
        ...currentUser,
        twoFactorEnabled: false,
      };
      setCurrentUser(updatedUser);
      cacheUserInDirectory(updatedUser);
      await firestoreSync.saveUserProfile(currentUser.id, { twoFactorEnabled: false }).catch(() => {});
    }

    return { success: true };
  } catch (err: any) {
    console.error('[Firebase TOTP Unenroll Error]', err);
    if (err?.code === 'auth/requires-recent-login') {
      return {
        success: false,
        error: 'Recent authentication is required. Please re-enter your password to disable 2FA.',
        requiresReauth: true,
      };
    }
    return {
      success: false,
      error: err?.message || 'Failed to unenroll Two-Factor Authentication.',
    };
  }
};

  /**
   * Monvera Sign-Out
   */
  const logout = async () => {
    isHydratingSessionRef.current = null;
    syncedPushUidRef.current = null;
    inFlightPushSyncUidRef.current = null;
    provisioningRecoveryTrackerRef.current.attemptsByUid.clear();
    provisioningRecoveryTrackerRef.current.lastAttemptAtByUid.clear();
    provisioningRecoveryTrackerRef.current.inflightByUid.clear();
    try {
      await pushNotificationService.unregisterCurrentDeviceToken();
    } catch {
      // Non-blocking best-effort device token unlink
    }
    try {
      await signOut(auth);
    } catch (err) {
      console.error('[Auth SignOut Error]', err);
    }
    const signingOutUid = currentUser?.id;
    firestoreSync.clearSupportChatCache(signingOutUid ? { userId: signingOutUid } : undefined);
    clearAdminSessionToken();
    clearPendingNotificationNavTarget();
    clearIntendedGrantView();
    pendingUrlDeepLinkRef.current = null;
    balanceOwnerUidRef.current = null;
    setForegroundPushNotifications([]);
    setNotifications([]);
    setCurrentUser(null);
    setBalanceMetrics(null);
    setIsBalanceCached(false);
    setBalanceSyncError(null);
    setBalanceLastSyncedAt(null);
    setCurrentView('home');
  };

  /**
   * Real Monvera User Registration via Firebase Authentication & Firestore
   */
  const registerUser = async (data: {
    fullName?: string;
    firstName: string;
    lastName: string;
    email: string;
    phone?: string;
    dateOfBirth?: string;
    age?: string;
    country?: string;
    maritalStatus?: string;
    address?: string;
    taxId?: string;
    password?: string;
    isBusiness?: boolean;
    businessName?: string;
    username?: string;
  }): Promise<{ success: boolean; error?: string }> => {
    setIsLoading(true);
    let activeHydrationGuard: string | null = null;
    try {
      const cleanEmail = data.email.trim().toLowerCase();
      const cleanPassword = data.password || '';

      if (!cleanEmail || !cleanEmail.includes('@')) {
        return { success: false, error: 'Please enter a valid email address.' };
      }
      if (!cleanPassword || cleanPassword.length < 6) {
        return { success: false, error: 'Password must be at least 6 characters long.' };
      }
      if (!data.firstName.trim() || !data.lastName.trim()) {
        return { success: false, error: 'First name and last name are required.' };
      }

      // Guard before createUserWithEmailAndPassword so onAuthStateChanged does not race ahead prematurely
      activeHydrationGuard = '__pending_login__';
      isHydratingSessionRef.current = activeHydrationGuard;

      // Resume safely if the same Firebase Auth user is already signed in from an interrupted registration
      const reusableSignedInUser =
        !currentUser &&
        auth?.currentUser &&
        auth.currentUser.email?.toLowerCase().trim() === cleanEmail
          ? auth.currentUser
          : null;

      let firebaseUser: FirebaseUser;
      let uid: string;
      let existingProfile: UserProfile | null = null;

      if (reusableSignedInUser) {
        firebaseUser = reusableSignedInUser;
        uid = firebaseUser.uid;
        activeHydrationGuard = uid;
        isHydratingSessionRef.current = activeHydrationGuard;
        console.log(`[Firebase Auth] Resuming interrupted registration provisioning for signed-in UID: ${uid}`);
        existingProfile = await firestoreSync.getUserProfile(uid).catch(() => null);
      } else {
        // Step 1: Create Account in Firebase Authentication using Email/Password
        console.log(`[Firebase Auth] Creating user account for ${cleanEmail}...`);
        const userCredential = await createUserWithEmailAndPassword(auth, cleanEmail, cleanPassword);
        firebaseUser = userCredential.user;
        uid = firebaseUser.uid;
        activeHydrationGuard = uid;
        isHydratingSessionRef.current = activeHydrationGuard;
        console.log(`[Firebase Auth] Successfully created Firebase Auth user. UID: ${uid}`);

        // Dispatch Firebase email verification link to customer
        try {
          await sendEmailVerification(firebaseUser);
          console.log(`[Firebase Auth] Email verification sent to: ${cleanEmail}`);
        } catch (emailErr) {
          console.warn('[Firebase Auth] sendEmailVerification note:', emailErr);
        }
      }

      // Step 2: Preserve existing permanentAccountNumber if already stored, or generate Unique 10-digit one
      const permanentAccountNumber =
        existingProfile?.permanentAccountNumber || `10${Math.floor(10000000 + Math.random() * 90000000)}`;

      // Step 3: Prepare complete Customer Profile for Firestore
      const userDocData: UserProfile & Record<string, any> = existingProfile
        ? {
            ...existingProfile,
            uid,
            id: uid,
            email: existingProfile.email || cleanEmail,
            permanentAccountNumber,
            updatedAt: new Date().toISOString(),
          }
        : {
            uid: uid,
            id: uid,
            fullName: data.fullName || `${data.firstName.trim()} ${data.lastName.trim()}`,
            firstName: data.firstName.trim(),
            lastName: data.lastName.trim(),
            email: cleanEmail,
            phone: data.phone?.trim() || '+1 (555) 000-0000',
            country: data.country || 'United States',
            dateOfBirth: data.dateOfBirth || '1995-01-01',
            age: data.age || '',
            maritalStatus: data.maritalStatus || 'Single',
            address: data.address?.trim() || '',
            permanentAccountNumber,
            username:
              (data.username || `${data.firstName.toLowerCase()}${data.lastName.toLowerCase().charAt(0)}`).replace(
                /[^a-z0-9_]/g,
                ''
              ) || `user_${uid.slice(0, 6)}`,
            role: data.isBusiness ? 'business' : 'customer',
            status: 'active',
            kycStatus: 'unverified',
            emailVerified: false,
            membershipTier: data.isBusiness ? 'Business Platinum' : 'Premier',
            twoFactorEnabled: false,
            businessName: data.isBusiness ? data.businessName || `${data.firstName}'s Enterprise` : '',
            taxId: data.taxId || '',
            avatarUrl: `https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80`,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            dailyTransactionLimit: 1000000,
          };

      // Step 4: Save Customer Profile Document to Firestore under users/{uid} (if not already present)
      if (!existingProfile) {
        console.log(`[Firestore] Saving customer profile to users/${uid}...`);
        const saveResult = await firestoreSync.saveUserProfile(uid, userDocData);

        if (!saveResult.success) {
          console.error(`[Firestore] Failed to write profile document for UID: ${uid}:`, saveResult.error);
          return {
            success: false,
            error: saveResult.error || 'Failed to record customer profile in Firestore database. Please try again.',
          };
        }

        console.log(`[Firestore] Document users/${uid} created successfully in Firestore.`);
      }

      // Step 5: Initialize authoritative banking ledger and server state for this customer
      const serverRes = await api.register({
        uid,
        id: uid,
        firstName: userDocData.firstName,
        lastName: userDocData.lastName,
        email: userDocData.email,
        phone: userDocData.phone,
        country: userDocData.country,
        dateOfBirth: userDocData.dateOfBirth,
        maritalStatus: userDocData.maritalStatus,
        address: userDocData.address,
        taxId: userDocData.taxId,
        permanentAccountNumber,
        isBusiness: data.isBusiness,
        businessName: userDocData.businessName,
        ...(reusableSignedInUser ? { recovery: true } : {}),
      });

      if (!serverRes.success) {
        console.error(`[Auth] Authoritative account provisioning failed for UID ${uid}:`, serverRes.error);
        return {
          success: false,
          error:
            serverRes.error ||
            'Your profile was created, but your banking ledger could not be provisioned right now. Please try again.',
        };
      }

      const finalUser: UserProfile = {
        ...(serverRes.user || userDocData),
        id: uid,
        emailVerified: Boolean(firebaseUser.emailVerified || serverRes.user?.emailVerified),
      };

      if (
        serverRes.balanceMetrics &&
        Array.isArray(serverRes.balanceMetrics.accounts) &&
        serverRes.balanceMetrics.accounts.length > 0
      ) {
        applyLiveBalanceMetrics(uid, serverRes.balanceMetrics);
      } else {
        await resolveLiveOrCachedBalance(uid, finalUser.permanentAccountNumber, finalUser.email, null, {
          errorMessage: 'Temporarily unable to verify live ledger balance — please retry sync.',
        });
      }

      setCurrentUser(finalUser);
      cacheUserInDirectory(finalUser);

      api
        .getNotifications(uid, finalUser.permanentAccountNumber, finalUser.email)
        .then((notifRes) => {
          if (notifRes?.notifications) {
            setNotifications(notifRes.notifications);
          }
        })
        .catch(() => {});

      const targetView: AppView = consumeIntendedGrantView() ? 'grants' : 'dashboard';
      setCurrentView(targetView);
      setActiveModal(null);
      return { success: true };
    } catch (err: any) {
      console.error('[Firebase Auth Sign-Up Error]', err);
      const friendlyMsg = getFirebaseErrorMessage(err);
      return { success: false, error: friendlyMsg };
    } finally {
      if (activeHydrationGuard && isHydratingSessionRef.current === activeHydrationGuard) {
        isHydratingSessionRef.current = null;
      }
      setIsLoading(false);
    }
  };

  const markAllNotificationsAsRead = async () => {
    if (!currentUser) return;
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    try {
      await api.markNotificationsRead(currentUser.id);
    } catch (err) {
      console.error('Error marking notifications:', err);
    }
  };

  const markNotificationAsRead = async (notificationId: string) => {
    if (!currentUser) return;
    setNotifications((prev) =>
      prev.map((n) => (n.id === notificationId ? { ...n, read: true } : n))
    );
    try {
      await api.markSingleNotificationRead(notificationId, currentUser.id);
    } catch (err) {
      console.error('Error marking notification:', err);
    }
  };

  const replyToSupport = async (notificationId: string, message: string) => {
    if (!currentUser) return { success: false, error: 'User not authenticated' };
    try {
      const res = await api.replyToSupportMessage({
        notificationId,
        userId: currentUser.id,
        message,
      });
      if (res.success && res.notification) {
        setNotifications((prev) =>
          prev.map((n) => (n.id === notificationId ? res.notification! : n))
        );
        return { success: true };
      }
      return { success: false, error: res.error || 'Failed to send reply' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error' };
    }
  };

  // Email verification helper without intrusive window focus listener

  /**
   * Resend Firebase Authentication Verification Email to Current Customer
   */
  const resendVerificationEmail = async (): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      if (!auth.currentUser) {
        return { success: false, error: 'No active authentication session found. Please sign in.' };
      }
      await auth.currentUser.reload();
      if (auth.currentUser.emailVerified) {
        if (currentUser && !currentUser.emailVerified) {
          const updated = { ...currentUser, emailVerified: true };
          setCurrentUser(updated);
          await firestoreSync.saveUserProfile(currentUser.id, { emailVerified: true });
        }
        return { success: false, error: 'Your email address is already verified.' };
      }

      await sendEmailVerification(auth.currentUser);
      return {
        success: true,
        message: 'Verification email sent. Please check your email and click the verification link.',
      };
    } catch (err: any) {
      console.error('[Firebase Auth Resend Email Error]', err);
      if (err?.code === 'auth/too-many-requests') {
        return {
          success: false,
          error: 'Too many verification email requests. Please wait a few moments before trying again.',
        };
      }
      return {
        success: false,
        error: err?.message || 'Failed to send verification email. Please try again later.',
      };
    }
  };

  /**
   * Check / Reload Real Firebase Email Verification Status
   */
  const checkEmailVerification = async (): Promise<boolean> => {
    try {
      if (!auth.currentUser) return currentUser?.emailVerified ?? false;
      await auth.currentUser.reload();
      const isVerified = !!auth.currentUser.emailVerified;
      if (currentUser && currentUser.emailVerified !== isVerified) {
        const updated = { ...currentUser, emailVerified: isVerified };
        setCurrentUser(updated);
        await firestoreSync.saveUserProfile(currentUser.id, { emailVerified: isVerified });
      }
      return isVerified;
    } catch (err) {
      console.warn('[Firebase Auth Check Email Status Error]', err);
      return currentUser?.emailVerified ?? false;
    }
  };

  /**
   * Send Real Firebase Authentication Password Reset Email
   */
  const sendPasswordReset = async (
    emailOrIdentifier: string
  ): Promise<{ success: boolean; message?: string; error?: string }> => {
    try {
      let targetEmail = emailOrIdentifier.trim();
      if (!targetEmail) {
        return { success: false, error: 'Please provide your registered email or account number.' };
      }

      // If user provided username or account number, resolve to email
      if (!targetEmail.includes('@')) {
        const matched = availableUsers.find(
          (u) =>
            u.permanentAccountNumber === targetEmail.replace(/[-\s]/g, '') ||
            u.username?.toLowerCase() === targetEmail.toLowerCase()
        );
        if (matched && matched.email) {
          targetEmail = matched.email;
        } else if (currentUser && currentUser.email) {
          targetEmail = currentUser.email;
        }
      }

      if (!targetEmail.includes('@')) {
        return { success: false, error: 'Please enter a valid registered email address.' };
      }

      // 1. Send real Firebase password reset email
      await sendPasswordResetEmail(auth, targetEmail);
      console.log(`[Firebase Auth] Password reset email dispatched to ${targetEmail}`);

      // 2. Also register with server notification ledger when signed in
      if (auth?.currentUser) {
        try {
          await api.resetPassword({ emailOrAccount: targetEmail });
        } catch (backendErr) {
          console.warn('[Backend reset log note]:', backendErr);
        }
      }

      return {
        success: true,
        message: `Password reset instructions sent to ${targetEmail}. Please check your inbox or spam folder.`,
      };
    } catch (err: any) {
      console.error('[Firebase Auth Password Reset Error]', err);
      const code = err?.code;
      if (code === 'auth/user-not-found') {
        return { success: false, error: 'No Monvera account found with this email address.' };
      }
      if (code === 'auth/invalid-email') {
        return { success: false, error: 'Please enter a valid email address.' };
      }
      if (code === 'auth/too-many-requests') {
        return { success: false, error: 'Too many requests. Please wait a few moments before trying again.' };
      }
      return { success: false, error: err?.message || 'Failed to dispatch password reset email. Please try again.' };
    }
  };

  const unreadNotifsCount = notifications.filter((n) => !n.read).length;

  const updateUser = (user: UserProfile, options?: { skipFirestoreSync?: boolean }) => {
    if (user.avatarUrl) {
      try {
        localStorage.setItem(`monvera_user_avatar_${user.id}`, user.avatarUrl);
      } catch {
        // storage fallback
      }
    }
    // Invariant: Do not silently overwrite frozen status with active during ordinary profile/avatar updates
    const effectiveStatus = currentUser?.status === 'frozen' && user.status === 'active' ? 'frozen' : (user.status || currentUser?.status || 'active');

    // Legal Name Synchronization: respect intentional KYC legal name corrections over stale registration names
    const effectiveKycFull = user.kycFullName?.trim() || currentUser?.kycFullName?.trim() || undefined;
    const effectiveKycFirst = user.kycFirstName?.trim() || currentUser?.kycFirstName?.trim() || undefined;
    const effectiveKycLast = user.kycLastName?.trim() || currentUser?.kycLastName?.trim() || undefined;
    const effectiveStreet = user.kycStreetAddress?.trim() || user.streetAddress?.trim() || (user as any)?.address?.trim() || currentUser?.kycStreetAddress?.trim() || currentUser?.streetAddress?.trim();

    const cleanFirst = user.firstName?.trim() || effectiveKycFirst || currentUser?.firstName || '';
    const cleanLast = user.lastName?.trim() || effectiveKycLast || currentUser?.lastName || '';
    const cleanFull = effectiveKycFull || (cleanFirst && cleanLast ? `${cleanFirst} ${cleanLast}`.trim() : (user.fullName || currentUser?.fullName || ''));

    const safeUser: UserProfile = {
      ...(currentUser || {}),
      ...user,
      status: effectiveStatus,
      ...(effectiveKycFull ? { kycFullName: effectiveKycFull } : {}),
      ...(effectiveKycFirst ? { kycFirstName: effectiveKycFirst } : {}),
      ...(effectiveKycLast ? { kycLastName: effectiveKycLast } : {}),
      ...(cleanFull ? { fullName: cleanFull } : {}),
      ...(effectiveStreet ? { streetAddress: effectiveStreet, address: effectiveStreet, kycStreetAddress: effectiveStreet } : {}),
    };
    setCurrentUser(safeUser);
    cacheUserInDirectory(safeUser);
    setAvailableUsers((prev) => prev.map((u) => (u.id === user.id ? safeUser : u)));

    // Safely sync non-sensitive fields to Firestore for normal profile edits (e.g. from ProfileView)
    // When skipFirestoreSync is true (such as after authoritative /api/kyc/submit), do not execute a secondary write
    if (user.id && !options?.skipFirestoreSync) {
      const fsPayload: Record<string, any> = {
        firstName: safeUser.firstName,
        lastName: safeUser.lastName,
        fullName: safeUser.fullName,
        phone: safeUser.phone,
        dateOfBirth: safeUser.dateOfBirth,
        country: safeUser.country,
        address: safeUser.streetAddress || (safeUser as any).address,
        streetAddress: safeUser.streetAddress || (safeUser as any).address,
        maritalStatus: safeUser.maritalStatus,
        businessName: safeUser.businessName,
      };
      if (safeUser.kycFullName) {
        fsPayload.kycFullName = safeUser.kycFullName;
        fsPayload.kycFirstName = safeUser.kycFirstName;
        fsPayload.kycLastName = safeUser.kycLastName;
      }
      if (safeUser.streetAddress) {
        fsPayload.kycStreetAddress = safeUser.streetAddress;
      }
      if (safeUser.country) {
        fsPayload.kycCountry = safeUser.country;
      }
      if (safeUser.phone) {
        fsPayload.kycPhone = safeUser.phone;
      }
      if (safeUser.dateOfBirth) {
        fsPayload.kycDateOfBirth = safeUser.dateOfBirth;
      }
      firestoreSync.saveUserProfile(user.id, fsPayload).catch((err) => {
        console.warn('[Firestore] Background update notice:', err);
      });
    }
  };


  const openModal = (
    modal: 'deposit' | 'send' | 'receive' | 'withdraw' | 'invest' | 'auth_prompt' | 'auth_login' | 'auth_register' | null
  ) => {
    setActiveModal(modal);
  };

  const closeModal = () => {
    setActiveModal(null);
  };

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        balanceMetrics,
        isBalanceCached,
        balanceSyncError,
        balanceLastSyncedAt,
        isLoading,
        availableUsers,
        currentView,
        setCurrentView,
        notifications,
        unreadNotifsCount,
        login,
        adminLogin,
        resolveTotpLogin,
        reauthenticateUser,
        getEnrolledTotpFactor,
        startTotpEnrollment,
        finishTotpEnrollment,
        unenrollTotpMfa,
        logout,
        switchUser,
        registerUser,
        refreshProfile,
        refreshBalance,
        refreshNotifications,
        markAllNotificationsAsRead,
        markNotificationAsRead,
        replyToSupport,
        updateUser,
        resendVerificationEmail,
        checkEmailVerification,
        sendPasswordReset,
        lastUpdateTimestamp,
        activeModal,
        openModal,
        closeModal,
        foregroundPushNotifications,
        dismissForegroundPushNotification,
        navigateToNotificationTarget,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
