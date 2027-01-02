import {
  UserProfile,
  BankAccount,
  Transaction,
  TransactionStatus,
  InvestmentPlan,
  InvestmentEarningLog,
  LoanApplication,
  LoanStatus,
  CardItem,
  NotificationItem,
  AdminAuditLog,
  SessionInfo,
  AdminSystemOverview,
  InvestmentTermDays,
  KycStatus,
  WelcomeRewardInfo,
  WithdrawalSupportRecord,
  LinkedBankAccountApplication,
  CardActivationRequest,
  CardActivationStatus,
  IssuedCheckRecord,
  WireCheckRequestRecord,
} from '../types';
import { db, auth } from './firebase';
import { collection, query, where, getDocs, doc, getDoc, setDoc, deleteField } from 'firebase/firestore';
import { firestoreSync } from './firestoreSync';
import { notificationDispatcher } from './notificationDispatcher';
import { hasAnyPositiveBalance } from '../utils/balancePersistence';

const API_BASE_URL = ((import.meta as any).env?.VITE_API_URL || '').replace(/\/+$/, '');

export function getApiEndpoint(endpoint: string): string {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  return API_BASE_URL ? `${API_BASE_URL}${cleanEndpoint}` : cleanEndpoint;
}

async function fetchWithSameOriginFallback(endpoint: string, init?: RequestInit): Promise<Response> {
  const cleanEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  const targetUrl = getApiEndpoint(cleanEndpoint);
  try {
    return await fetch(targetUrl, init);
  } catch (primaryErr) {
    if (targetUrl !== cleanEndpoint) {
      return await fetch(cleanEndpoint, init);
    }
    throw primaryErr;
  }
}

async function fetchWithFreshAuthRetry(
  endpoint: string,
  buildHeaders: (forceRefresh?: boolean) => Promise<Record<string, string>>,
  init?: Omit<RequestInit, 'headers'>,
  options?: {
    hasAuthenticatedUser?: () => boolean;
    fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
    shouldRetryOn401?: (res: Response) => Promise<boolean> | boolean;
    onRefreshAttempted?: (succeeded: boolean) => void;
  }
): Promise<Response> {
  const fetchFn = options?.fetchFn || fetchWithSameOriginFallback;
  const hasUser = options?.hasAuthenticatedUser ? options.hasAuthenticatedUser() : Boolean(auth?.currentUser);
  const headers = await buildHeaders(false);
  const res = await fetchFn(endpoint, { ...init, headers });
  if (res.status === 401 && hasUser) {
    const eligible = options?.shouldRetryOn401 ? await options.shouldRetryOn401(res) : true;
    if (!eligible) {
      return res;
    }
    let refreshedHeaders: Record<string, string> | null = null;
    try {
      refreshedHeaders = await buildHeaders(true);
    } catch {
      refreshedHeaders = null;
    }
    const hasFreshToken = Boolean(refreshedHeaders && refreshedHeaders['Authorization']);
    options?.onRefreshAttempted?.(hasFreshToken);
    if (hasFreshToken && refreshedHeaders) {
      return await fetchFn(endpoint, { ...init, headers: refreshedHeaders });
    }
  }
  return res;
}

function formatApiNetworkError(err: any, fallbackAction: string): string {
  const msg = String(err?.message || '').trim();
  if (!msg || msg === 'Failed to fetch' || msg.includes('NetworkError') || msg.includes('Load failed')) {
    return `Network error while trying to ${fallbackAction}. Please check your internet connection or server availability.`;
  }
  return msg;
}

const ADMIN_SESSION_STORAGE_KEY = 'monvera_admin_session_token';

export function getAdminSessionToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return sessionStorage.getItem(ADMIN_SESSION_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

export interface AdminSessionVerificationResult {
  isAdmin: boolean;
  uid?: string;
  email?: string;
  expiresAt?: number;
  hasAdminIdentity?: boolean;
  sessionExpired?: boolean;
  error?: string;
  errorCode?:
    | 'NO_TOKEN'
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'ADMIN_SESSION_INVALID'
    | 'CONFIG_UNAVAILABLE'
    | 'SERVER_ERROR'
    | 'NETWORK_FAILURE';
  recoverable?: boolean;
}

export type BalanceSyncErrorCategory =
  | 'OK'
  | 'AUTH_FAILURE'
  | 'PERMISSION_FAILURE'
  | 'ACCOUNT_NOT_FOUND'
  | 'QUOTA_EXCEEDED'
  | 'NETWORK_FAILURE'
  | 'BACKEND_UNAVAILABLE'
  | 'UNEXPECTED_ERROR';

export interface BalanceMetricsFetchResult {
  ok: boolean;
  metrics: BalanceMetrics | null;
  category: BalanceSyncErrorCategory;
  httpStatus?: number;
  backendCode?: string;
  message?: string;
  profileExists?: boolean;
}

let inflightAdminVerifyPromise: Promise<AdminSessionVerificationResult> | null = null;
let inflightAdminVerifyKey: string | null = null;
let lastVerifiedAdminCache: { key: string; result: AdminSessionVerificationResult; verifiedAt: number } | null = null;
const inflightBackendBalanceRequests = new Map<string, Promise<BalanceMetricsFetchResult>>();

export function invalidateAdminVerificationCache(): void {
  inflightAdminVerifyPromise = null;
  inflightAdminVerifyKey = null;
  lastVerifiedAdminCache = null;
}

export function setAdminSessionToken(token: string): void {
  invalidateAdminVerificationCache();
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.setItem(ADMIN_SESSION_STORAGE_KEY, token);
  } catch {}
}

export function clearAdminSessionToken(): void {
  invalidateAdminVerificationCache();
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem(ADMIN_SESSION_STORAGE_KEY);
  } catch {}
}

/**
 * Returns a clean URL for KYC documents without appending credentials to query strings.
 */
export function getKycDocumentUrl(url?: string | null): string {
  if (!url) return '';
  return url;
}

/**
 * Retrieves Firebase Auth Bearer token headers for authenticated backend calls.
 * If an active verified administrator session token is present, attaches X-Admin-Session.
 */
export async function getAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  try {
    if (auth && auth.currentUser) {
      const token = await auth.currentUser.getIdToken(forceRefresh);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }
  } catch (err) {
    console.warn('[getAuthHeaders] Could not retrieve Firebase ID token:', err);
  }
  const adminToken = getAdminSessionToken();
  if (adminToken) {
    headers['X-Admin-Session'] = adminToken;
  }
  return headers;
}

/**
 * Retrieves Firebase Auth Bearer token headers for authenticated customer calls.
 */
export async function getCustomerAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  try {
    if (auth && auth.currentUser) {
      const token = await auth.currentUser.getIdToken(forceRefresh);
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    }
  } catch (err) {
    console.warn('[getCustomerAuthHeaders] Could not retrieve Firebase ID token:', err);
  }
  return headers;
}

/**
 * Securely fetches a protected KYC document blob using Firebase Auth Bearer token and X-Admin-Session header.
 * Converts server image responses (binary buffers or JSON containing imageBase64) into a browser Blob.
 */
export async function fetchAuthenticatedKycBlob(url: string): Promise<Blob> {
  if (!url) throw new Error('No document URL provided');

  // Handle data URIs or already-resolved blob URIs directly
  if (url.startsWith('data:') || url.startsWith('blob:')) {
    const res = await fetch(url);
    return await res.blob();
  }

  const endpoint = getApiEndpoint(url);
  const authHeaders = await getAuthHeaders();
  const headers: Record<string, string> = {
    ...authHeaders,
    Accept: 'image/*, application/json;q=0.9, */*;q=0.8',
  };
  delete headers['Content-Type'];

  const res = await fetch(endpoint, { headers });
  if (!res.ok) {
    throw new Error(`Failed to load KYC document (${res.status} ${res.statusText})`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const json = await res.json();
    if (json.imageBase64) {
      const dataUrl = json.imageBase64.startsWith('data:')
        ? json.imageBase64
        : `data:image/jpeg;base64,${json.imageBase64}`;
      const bRes = await fetch(dataUrl);
      return await bRes.blob();
    }
    throw new Error('No image payload in response');
  }

  return await res.blob();
}

/**
 * Securely downloads a protected KYC document using authenticated blob fetching.
 */
export async function downloadKycDocument(url: string, filename: string): Promise<void> {
  if (!url) return;
  try {
    const blob = await fetchAuthenticatedKycBlob(url);
    const objectUrl = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => {
      try {
        window.URL.revokeObjectURL(objectUrl);
      } catch {}
    }, 1000);
  } catch (err) {
    console.error('Failed to download authenticated document:', err);
  }
}

/**
 * Robust JSON parser that gracefully handles non-JSON responses (such as 404 HTML pages or network offline)
 */
async function parseJsonResponse<T>(
  res: Response,
  fallback: T
): Promise<T & { isBackendUnavailable?: boolean; isHtmlResponse?: boolean; rawStatus?: number; error?: string }> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const isJsonHeader = contentType.includes('application/json');
  const isHtmlHeader = contentType.includes('text/html');
  const fallbackError = fallback && typeof (fallback as any).error === 'string' ? (fallback as any).error : '';

  try {
    const text = await res.text();
    const trimmed = text.trim();

    if (!trimmed) {
      const statusMsg = !res.ok
        ? (fallbackError ? `${fallbackError} (HTTP ${res.status})` : `Server returned empty response (HTTP ${res.status})`)
        : fallbackError;
      return {
        ...fallback,
        ...(statusMsg ? { error: statusMsg } : {}),
        isBackendUnavailable: !res.ok,
        isHtmlResponse: isHtmlHeader,
        rawStatus: res.status,
      };
    }

    const looksLikeHtml =
      isHtmlHeader ||
      trimmed.toLowerCase().startsWith('<!doctype') ||
      trimmed.toLowerCase().startsWith('<html');

    if (!looksLikeHtml && (isJsonHeader || trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        const parsed = JSON.parse(trimmed);
        let derivedError = parsed?.error;
        if (!res.ok && !derivedError) {
          if (res.status === 401) derivedError = 'Authentication required (HTTP 401). Please sign in again.';
          else if (res.status === 403) derivedError = 'Access denied (HTTP 403).';
          else if (res.status === 404) derivedError = 'API endpoint not found (HTTP 404).';
          else if (res.status === 503) derivedError = 'Backend service unavailable (HTTP 503).';
          else if (res.status >= 500) derivedError = `Internal server error (HTTP ${res.status}).`;
          else derivedError = fallbackError ? `${fallbackError} (HTTP ${res.status})` : `Request failed (HTTP ${res.status})`;
        }
        return {
          ...parsed,
          ...(derivedError ? { error: derivedError } : {}),
          rawStatus: res.status,
          isBackendUnavailable: false,
          isHtmlResponse: false,
        };
      } catch {
        // Fall through if JSON parsing failed
      }
    }

    let diagnosticError: string;
    if (res.status === 404) {
      diagnosticError = 'API endpoint not found (HTTP 404). The server deployment may be missing this route.';
    } else if (looksLikeHtml) {
      diagnosticError = `Unexpected HTML page returned instead of JSON (HTTP ${res.status}). The backend API route may be missing or misrouted.`;
    } else if (res.status === 502 || res.status === 503 || res.status === 504) {
      diagnosticError = `Backend service unavailable (HTTP ${res.status}). Please verify server health and try again.`;
    } else if (res.status === 401) {
      diagnosticError = 'Authentication required (HTTP 401). Please sign in again.';
    } else if (res.status === 403) {
      diagnosticError = 'Access denied (HTTP 403).';
    } else {
      diagnosticError = fallbackError
        ? `${fallbackError} (HTTP ${res.status})`
        : `Service returned non-JSON response (HTTP ${res.status}).`;
    }

    return {
      ...fallback,
      error: diagnosticError,
      isBackendUnavailable: true,
      isHtmlResponse: looksLikeHtml,
      rawStatus: res.status,
    };
  } catch (err) {
    console.warn('[API] Non-JSON or malformed response encountered:', err);
    return {
      ...fallback,
      error: fallbackError ? `${fallbackError} (HTTP ${res.status})` : `Failed to read server response (HTTP ${res.status}).`,
      isBackendUnavailable: true,
      isHtmlResponse: isHtmlHeader,
      rawStatus: res.status,
    };
  }
}

/**
 * Monvera User Directory - Stores only real accounts created in the platform
 */
const SEED_USERS: UserProfile[] = [];

export interface BalanceMetrics {
  checkingBalance: number;
  savingsBalance: number;
  investedBalance: number;
  accruedEarnings: number;
  totalBalance: number;
  availableBalance: number;
  pendingBalance: number;
  loanBalance?: number;
  accounts: BankAccount[];
}

export interface RecipientLookupResult {
  valid: boolean;
  recipientId?: string;
  firstName?: string;
  lastName?: string;
  username?: string;
  avatarUrl?: string;
  permanentAccountNumber?: string;
  maskedAccountNumber?: string;
  membershipTier?: string;
  verified?: boolean;
  error?: string;
}

export interface IssueAdminCheckDeps {
  hasAuthenticatedUser?: () => boolean;
  buildHeaders?: (forceRefresh?: boolean) => Promise<Record<string, string>>;
  fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
}

export async function issueAdminCheckWithAuthRetry(
  data: {
    customerIdentifier: string;
    sourceAccountType: 'CHECKING' | 'SAVINGS';
    checkNumber: string;
    payeeName: string;
    amount: number;
    memo?: string;
    idempotencyKey: string;
  },
  deps?: IssueAdminCheckDeps
): Promise<{
  success: boolean;
  check?: IssuedCheckRecord;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  warnings?: string[];
  isRetryableTimeout?: boolean;
  errorCode?: string;
  error?: string;
}> {
  const hasUser = deps?.hasAuthenticatedUser ? deps.hasAuthenticatedUser() : Boolean(auth?.currentUser);
  const buildHeaders = deps?.buildHeaders || ((forceRefresh = false) => getAuthHeaders(forceRefresh));
  const fetchFn = deps?.fetchFn || fetchWithSameOriginFallback;

  if (!hasUser) {
    return {
      success: false,
      errorCode: 'UNAUTHORIZED',
      error: 'Administrator authentication required. Please sign into an authorized administrator account.',
    };
  }

  const serializedBody = JSON.stringify({
    customerIdentifier: data.customerIdentifier,
    sourceAccountType: data.sourceAccountType,
    checkNumber: data.checkNumber,
    payeeName: data.payeeName,
    amount: data.amount,
    memo: data.memo || '',
    idempotencyKey: data.idempotencyKey,
  });

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 30000) : null;

  let refreshAttempted = false;
  let refreshSucceeded = false;
  let initialTokenValidated = false;

  const safeBuildHeaders = async (forceRefresh = false): Promise<Record<string, string>> => {
    const hdrs = await buildHeaders(forceRefresh);
    if (!forceRefresh && !hdrs['Authorization']) {
      const freshHdrs = await buildHeaders(true);
      initialTokenValidated = Boolean(freshHdrs['Authorization']);
      return freshHdrs;
    }
    if (!forceRefresh) {
      initialTokenValidated = Boolean(hdrs['Authorization']);
    }
    return hdrs;
  };

  try {
    const preHeaders = await safeBuildHeaders(false);
    if (!preHeaders['Authorization']) {
      if (timeoutId) clearTimeout(timeoutId);
      return {
        success: false,
        errorCode: 'TOKEN_REFRESH_FAILED',
        error:
          'Unable to obtain a valid administrator authentication token. Please re-authenticate and safely retry.',
      };
    }

    let firstAttempt = true;
    const res = await fetchWithFreshAuthRetry(
      '/api/admin/checks/issue',
      async (forceRefresh = false) => {
        if (firstAttempt && !forceRefresh && initialTokenValidated) {
          firstAttempt = false;
          return preHeaders;
        }
        firstAttempt = false;
        return await buildHeaders(forceRefresh);
      },
      {
        method: 'POST',
        body: serializedBody,
        ...(controller ? { signal: controller.signal } : {}),
      },
      {
        hasAuthenticatedUser: () => hasUser,
        fetchFn,
        shouldRetryOn401: async (failedRes: Response) => {
          const peek = await failedRes
            .clone()
            .json()
            .catch(() => null);
          // Only refresh Firebase ID token when rejection is not specifically an expired/missing separate X-Admin-Session
          return peek?.errorCode !== 'ADMIN_SESSION_INVALID';
        },
        onRefreshAttempted: (succeeded: boolean) => {
          refreshAttempted = true;
          refreshSucceeded = succeeded;
        },
      }
    );

    if (timeoutId) clearTimeout(timeoutId);

    const parsed = await parseJsonResponse<{
      success?: boolean;
      check?: IssuedCheckRecord;
      transaction?: Transaction;
      balanceMetrics?: BalanceMetrics;
      isDuplicate?: boolean;
      warnings?: string[];
      errorCode?: string;
      error?: string;
    }>(res, { success: false });

    if (!res.ok || !parsed.success || !parsed.check || !parsed.transaction) {
      const isTransient = res.status >= 500;
      const derivedErrorCode =
        refreshAttempted && !refreshSucceeded
          ? 'TOKEN_REFRESH_FAILED'
          : parsed.errorCode || (res.status === 401 ? 'UNAUTHORIZED' : undefined);
      return {
        success: false,
        errorCode: derivedErrorCode,
        isRetryableTimeout: isTransient,
        error:
          refreshAttempted && !refreshSucceeded
            ? 'Firebase authentication token renewal failed. Please re-authenticate and safely retry with your preserved check details.'
            : parsed.error || `Failed to issue check (HTTP ${res.status}).`,
      };
    }

    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(
          new CustomEvent('monvera_balance_updated', {
            detail: { userId: parsed.check.userId, balanceMetrics: parsed.balanceMetrics },
          })
        );
        window.dispatchEvent(
          new CustomEvent('monvera_transaction_created', {
            detail: { userId: parsed.check.userId, transaction: parsed.transaction },
          })
        );
      } catch {}
    }

    return {
      success: true,
      check: parsed.check,
      transaction: parsed.transaction,
      balanceMetrics: parsed.balanceMetrics,
      isDuplicate: parsed.isDuplicate || false,
      warnings: parsed.warnings,
    };
  } catch (err: any) {
    if (timeoutId) clearTimeout(timeoutId);
    const isAbort = err?.name === 'AbortError';
    return {
      success: false,
      isRetryableTimeout: true,
      errorCode: isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_FAILURE',
      error: isAbort
        ? 'The check issuance request timed out waiting for server confirmation. Your idempotency key is preserved so retrying will safely confirm or complete without double-debiting.'
        : formatApiNetworkError(err, 'issue check'),
    };
  }
}

export interface SubmitWireCheckDeps {
  hasAuthenticatedUser?: () => boolean;
  buildHeaders?: (forceRefresh?: boolean) => Promise<Record<string, string>>;
  fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
}

export async function submitWireCheckWithdrawalWithAuthRetry(
  data: {
    bankName: string;
    destinationBankAccountNumber: string;
    destinationBankRoutingNumber: string;
    fullLegalName: string;
    residentialAddress: string;
    email: string;
    phoneNumber: string;
    amount: number;
    sourceAccountType: 'CHECKING' | 'SAVINGS';
    idempotencyKey: string;
  },
  deps?: SubmitWireCheckDeps
): Promise<{
  success: boolean;
  request?: WireCheckRequestRecord;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  warnings?: string[];
  isRetryableTimeout?: boolean;
  errorCode?: string;
  error?: string;
}> {
  const hasUser = deps?.hasAuthenticatedUser ? deps.hasAuthenticatedUser() : Boolean(auth?.currentUser);
  const buildHeaders = deps?.buildHeaders || ((forceRefresh = false) => getCustomerAuthHeaders(forceRefresh));
  const fetchFn = deps?.fetchFn || fetchWithSameOriginFallback;

  if (!hasUser) {
    return {
      success: false,
      errorCode: 'UNAUTHORIZED',
      error: 'Customer authentication required. Please sign in and retry your Wire Check withdrawal.',
    };
  }

  // Never include UID or trust client balance; backend derives UID strictly from Firebase token.
  // Serialize once so idempotencyKey remains identical across automatic or manual retries.
  const serializedBody = JSON.stringify({
    bankName: data.bankName,
    destinationBankAccountNumber: data.destinationBankAccountNumber,
    destinationBankRoutingNumber: data.destinationBankRoutingNumber,
    fullLegalName: data.fullLegalName,
    residentialAddress: data.residentialAddress,
    email: data.email,
    phoneNumber: data.phoneNumber,
    amount: data.amount,
    sourceAccountType: data.sourceAccountType,
    idempotencyKey: data.idempotencyKey,
  });

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 30000) : null;

  let refreshAttempted = false;
  let refreshSucceeded = false;
  let initialTokenValidated = false;

  const safeBuildHeaders = async (forceRefresh = false): Promise<Record<string, string>> => {
    const hdrs = await buildHeaders(forceRefresh);
    if (!forceRefresh && !hdrs['Authorization']) {
      const freshHdrs = await buildHeaders(true);
      initialTokenValidated = Boolean(freshHdrs['Authorization']);
      return freshHdrs;
    }
    if (!forceRefresh) {
      initialTokenValidated = Boolean(hdrs['Authorization']);
    }
    return hdrs;
  };

  try {
    const preHeaders = await safeBuildHeaders(false);
    if (!preHeaders['Authorization']) {
      if (timeoutId) clearTimeout(timeoutId);
      return {
        success: false,
        errorCode: 'TOKEN_REFRESH_FAILED',
        error: 'Unable to obtain a valid authentication token. Please sign in again and safely retry.',
      };
    }

    let firstAttempt = true;
    const res = await fetchWithFreshAuthRetry(
      '/api/withdrawals/wire-check',
      async (forceRefresh = false) => {
        if (firstAttempt && !forceRefresh && initialTokenValidated) {
          firstAttempt = false;
          return preHeaders;
        }
        firstAttempt = false;
        return await buildHeaders(forceRefresh);
      },
      {
        method: 'POST',
        body: serializedBody,
        ...(controller ? { signal: controller.signal } : {}),
      },
      {
        hasAuthenticatedUser: () => hasUser,
        fetchFn,
        onRefreshAttempted: (succeeded: boolean) => {
          refreshAttempted = true;
          refreshSucceeded = succeeded;
        },
      }
    );

    if (timeoutId) clearTimeout(timeoutId);

    const parsed = await parseJsonResponse<{
      success?: boolean;
      request?: WireCheckRequestRecord;
      transaction?: Transaction;
      balanceMetrics?: BalanceMetrics;
      isDuplicate?: boolean;
      warnings?: string[];
      errorCode?: string;
      error?: string;
    }>(res, { success: false });

    if (!res.ok || !parsed.success || !parsed.request || !parsed.transaction) {
      const isTransient = res.status >= 500;
      const derivedErrorCode =
        refreshAttempted && !refreshSucceeded
          ? 'TOKEN_REFRESH_FAILED'
          : parsed.errorCode || (res.status === 401 ? 'UNAUTHORIZED' : undefined);
      return {
        success: false,
        errorCode: derivedErrorCode,
        isRetryableTimeout: isTransient,
        error:
          refreshAttempted && !refreshSucceeded
            ? 'Authentication token renewal failed. Please refresh your session and retry safely.'
            : parsed.error || `Failed to submit Wire Check withdrawal (HTTP ${res.status}).`,
      };
    }

    if (typeof window !== 'undefined') {
      try {
        window.dispatchEvent(
          new CustomEvent('monvera_balance_updated', {
            detail: { userId: parsed.request.userId, balanceMetrics: parsed.balanceMetrics },
          })
        );
        window.dispatchEvent(
          new CustomEvent('monvera_transaction_created', {
            detail: { userId: parsed.request.userId, transaction: parsed.transaction },
          })
        );
      } catch {}
    }

    return {
      success: true,
      request: parsed.request,
      transaction: parsed.transaction,
      balanceMetrics: parsed.balanceMetrics,
      isDuplicate: parsed.isDuplicate || false,
      warnings: parsed.warnings,
    };
  } catch (err: any) {
    if (timeoutId) clearTimeout(timeoutId);
    const isAbort = err?.name === 'AbortError';
    return {
      success: false,
      isRetryableTimeout: true,
      errorCode: isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_FAILURE',
      error: isAbort
        ? 'Your Wire Check request timed out waiting for server confirmation. Your idempotency key is preserved so retrying will safely confirm or complete without double-debiting.'
        : formatApiNetworkError(err, 'submit Wire Check withdrawal'),
    };
  }
}

export async function sendInternalTransferWithAuthRetry(
  data: {
    userId?: string;
    fromAccountType: 'CHECKING' | 'SAVINGS';
    toAccountType: 'CHECKING' | 'SAVINGS';
    amount: number;
    description?: string;
    idempotencyKey?: string;
  },
  deps?: SubmitWireCheckDeps
): Promise<{
  success: boolean;
  transaction?: Transaction;
  balanceMetrics?: BalanceMetrics;
  isDuplicate?: boolean;
  isRetryableTimeout?: boolean;
  errorCode?: string;
  error?: string;
}> {
  const hasUser = deps?.hasAuthenticatedUser ? deps.hasAuthenticatedUser() : Boolean(auth?.currentUser);
  const buildHeaders = deps?.buildHeaders || ((forceRefresh = false) => getCustomerAuthHeaders(forceRefresh));
  const fetchFn = deps?.fetchFn || fetchWithSameOriginFallback;

  if (!hasUser) {
    return {
      success: false,
      errorCode: 'UNAUTHORIZED',
      error: 'Customer authentication required. Please sign in and retry your internal transfer.',
    };
  }

  const effectiveKey =
    typeof data.idempotencyKey === 'string' && data.idempotencyKey.trim()
      ? data.idempotencyKey.trim()
      : `int_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  // Never trust or send client userId when backend derives UID from verified Firebase token;
  // serialize once so retries preserve identical payload and idempotencyKey.
  const serializedBody = JSON.stringify({
    fromAccountType: data.fromAccountType,
    toAccountType: data.toAccountType,
    amount: data.amount,
    ...(data.description !== undefined ? { description: data.description } : {}),
    idempotencyKey: effectiveKey,
  });

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 30000) : null;

  let refreshAttempted = false;
  let refreshSucceeded = false;
  let initialTokenValidated = false;

  const safeBuildHeaders = async (forceRefresh = false): Promise<Record<string, string>> => {
    const hdrs = await buildHeaders(forceRefresh);
    if (!forceRefresh && !hdrs['Authorization']) {
      const freshHdrs = await buildHeaders(true);
      initialTokenValidated = Boolean(freshHdrs['Authorization']);
      return freshHdrs;
    }
    if (!forceRefresh) {
      initialTokenValidated = Boolean(hdrs['Authorization']);
    }
    return hdrs;
  };

  try {
    const preHeaders = await safeBuildHeaders(false);
    if (!preHeaders['Authorization']) {
      if (timeoutId) clearTimeout(timeoutId);
      return {
        success: false,
        errorCode: 'TOKEN_REFRESH_FAILED',
        error: 'Unable to obtain a valid authentication token. Please sign in again and safely retry.',
      };
    }

    let firstAttempt = true;
    const res = await fetchWithFreshAuthRetry(
      '/api/transfers/internal',
      async (forceRefresh = false) => {
        if (firstAttempt && !forceRefresh && initialTokenValidated) {
          firstAttempt = false;
          return preHeaders;
        }
        firstAttempt = false;
        return await buildHeaders(forceRefresh);
      },
      {
        method: 'POST',
        body: serializedBody,
        ...(controller ? { signal: controller.signal } : {}),
      },
      {
        hasAuthenticatedUser: () => hasUser,
        fetchFn,
        onRefreshAttempted: (succeeded: boolean) => {
          refreshAttempted = true;
          refreshSucceeded = succeeded;
        },
      }
    );

    if (timeoutId) clearTimeout(timeoutId);

    const parsed = await parseJsonResponse<{
      success?: boolean;
      transaction?: Transaction;
      balanceMetrics?: BalanceMetrics;
      isDuplicate?: boolean;
      errorCode?: string;
      error?: string;
    }>(res, { success: false });

    if (!res.ok || !parsed.success || !parsed.transaction) {
      const isTransient = res.status >= 500;
      const derivedErrorCode =
        refreshAttempted && !refreshSucceeded
          ? 'TOKEN_REFRESH_FAILED'
          : parsed.errorCode || (res.status === 401 ? 'UNAUTHORIZED' : undefined);
      return {
        success: false,
        errorCode: derivedErrorCode,
        isRetryableTimeout: isTransient,
        error:
          refreshAttempted && !refreshSucceeded
            ? 'Authentication token renewal failed. Please refresh your session and retry safely.'
            : parsed.error || `Internal transfer failed (HTTP ${res.status}).`,
      };
    }

    const effectiveUid = parsed.transaction.userId || auth?.currentUser?.uid || data.userId;
    if (typeof window !== 'undefined' && effectiveUid) {
      try {
        if (parsed.balanceMetrics) {
          localStorage.setItem(`monvera_balances_${effectiveUid}`, JSON.stringify(parsed.balanceMetrics));
          localStorage.setItem('monvera_account_balances', JSON.stringify(parsed.balanceMetrics));
        }
        window.dispatchEvent(
          new CustomEvent('monvera_balance_updated', {
            detail: { userId: effectiveUid, balanceMetrics: parsed.balanceMetrics },
          })
        );
        window.dispatchEvent(
          new CustomEvent('monvera_transaction_created', {
            detail: { userId: effectiveUid, transaction: parsed.transaction },
          })
        );
      } catch {}
    }

    return {
      success: true,
      transaction: parsed.transaction,
      balanceMetrics: parsed.balanceMetrics,
      isDuplicate: parsed.isDuplicate || false,
    };
  } catch (err: any) {
    if (timeoutId) clearTimeout(timeoutId);
    const isAbort = err?.name === 'AbortError';
    return {
      success: false,
      isRetryableTimeout: true,
      errorCode: isAbort ? 'REQUEST_TIMEOUT' : 'NETWORK_FAILURE',
      error: isAbort
        ? 'Your internal transfer request timed out waiting for server confirmation. Your idempotency key is preserved so retrying will safely confirm or complete without double-transferring.'
        : formatApiNetworkError(err, 'execute internal transfer'),
    };
  }
}

export const api = {
  async getUsers(): Promise<{ users: UserProfile[] }> {
    try {
      if (!auth?.currentUser || !getAdminSessionToken()) {
        return { users: [] };
      }
      const headers = await getAuthHeaders();
      const res = await fetch('/api/auth/users', { headers });
      if (!res.ok) return { users: [] };
      return await parseJsonResponse(res, { users: [] });
    } catch {
      return { users: [] };
    }
  },

  async getCurrentUser(userId?: string): Promise<{ user: UserProfile; balanceMetrics: BalanceMetrics }> {
    try {
      if (!auth?.currentUser) {
        return { user: null as any, balanceMetrics: null as any };
      }
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/auth/me?userId=${encodeURIComponent(userId || '')}`, { headers });
      if (!res.ok) {
        return { user: null as any, balanceMetrics: null as any };
      }
      return await parseJsonResponse(res, { user: null as any, balanceMetrics: null as any });
    } catch {
      return { user: null as any, balanceMetrics: null as any };
    }
  },

  async login(identifier: string, password?: string): Promise<{ success: boolean; user?: UserProfile; balanceMetrics?: BalanceMetrics; error?: string }> {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, password }),
      });
      return await parseJsonResponse(res, { success: false, error: 'Authentication service offline' });
    } catch (err: any) {
      return { success: false, error: err?.message || 'Login network failure' };
    }
  },

  async register(
    data: {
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
      password?: string;
      isBusiness?: boolean;
      businessName?: string;
      permanentAccountNumber?: string;
      kycStatus?: KycStatus;
      kycDocumentType?: string;
      kycDocumentNumber?: string;
      kycVerifiedAt?: string;
      recovery?: boolean;
    },
    options?: {
      fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
      getAuthHeadersFn?: (forceRefresh?: boolean) => Promise<Record<string, string>>;
      hasAuthenticatedUserFn?: () => boolean;
    }
  ): Promise<{
    success: boolean;
    user?: UserProfile;
    balanceMetrics?: BalanceMetrics;
    error?: string;
    code?: string;
    isBackendUnavailable?: boolean;
    isHtmlResponse?: boolean;
    rawStatus?: number;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        '/api/auth/register',
        options?.getAuthHeadersFn || getCustomerAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify(data),
        },
        {
          fetchFn: options?.fetchFn || fetchWithSameOriginFallback,
          hasAuthenticatedUser: options?.hasAuthenticatedUserFn,
        }
      );

      const parsed = await parseJsonResponse<{
        success: boolean;
        user?: UserProfile;
        balanceMetrics?: BalanceMetrics;
        error?: string;
        code?: string;
      }>(res, {
        success: false,
        error: 'Failed to provision banking ledger.',
      });

      if (!res.ok || parsed.isBackendUnavailable || parsed.isHtmlResponse || parsed.success !== true) {
        return {
          ...parsed,
          success: false,
          error: parsed.error || `Account ledger provisioning failed (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      return {
        success: false,
        error: formatApiNetworkError(err, 'initialize your banking account'),
      };
    }
  },

  async changePassword(data: {
    userId: string;
    currentPassword?: string;
    newPassword: string;
  }): Promise<{ success: boolean; error?: string; message?: string }> {
    const authHeaders = await getAuthHeaders();
    const res = await fetch('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(data),
    });
    return parseJsonResponse(res, { success: false, error: 'Failed to change password.' });
  },

  async resetPassword(data: {
    emailOrAccount: string;
  }): Promise<{ success: boolean; error?: string; message?: string }> {
    const authHeaders = await getAuthHeaders();
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(data),
    });
    return parseJsonResponse(res, { success: false, error: 'Failed to reset password.' });
  },

  async requestPasswordReset(data: {
    email: string;
  }): Promise<{ success: boolean; error?: string; message?: string }> {
    const res = await fetch('/api/auth/request-password-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return parseJsonResponse(res, {
      success: false,
      error: 'Unable to send password reset email right now. Please try again later.',
    });
  },

  async updateAvatar(data: {
    userId: string;
    avatarUrl: string;
  }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    const authHeaders = await getAuthHeaders();
    const res = await fetch('/api/auth/update-avatar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify(data),
    });
    return parseJsonResponse(res, { success: false, error: 'Failed to update avatar.' });
  },

  async updateUserProfile(data: {
    userId: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
    dateOfBirth?: string;
    country?: string;
    address?: string;
    streetAddress?: string;
    maritalStatus?: string;
    businessName?: string;
  }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/user/profile', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(data),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });
      return parsed;
    } catch (err: any) {
      console.error('[API] updateUserProfile error:', err);
      return { success: false, error: err?.message || 'Network error updating profile.' };
    }
  },

  async submitKyc(data: {
    userId: string;
    fullName?: string;
    firstName?: string;
    lastName?: string;
    country: string;
    phone?: string;
    email?: string;
    dateOfBirth?: string;
    documentType: string;
    documentNumber: string;
    documentImage?: string;
    documentBackImage?: string;
    liveSelfieImage?: string;
    streetAddress?: string;
    proofOfAddressType?: string;
    proofOfAddress?: string;
    proofOfAddressImage?: string;
    ssn?: string;
    ssnImage?: string;
    isResubmission?: boolean;
    autoApprove?: boolean;
    reviewDurationMinutes?: number;
  }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    let serverUser: UserProfile | undefined;
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/kyc/submit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ ...data, autoApprove: false }),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });
      if (parsed.success && parsed.user) {
        serverUser = parsed.user;
        
        // Update local accounts directory for responsive feedback
        if (typeof window !== 'undefined') {
          try {
            const dirRaw = localStorage.getItem('monvera_accounts_directory');
            const dirList: UserProfile[] = dirRaw ? JSON.parse(dirRaw) : [];
            const idx = dirList.findIndex((u) => u.id === data.userId);
            if (idx >= 0) {
              dirList[idx] = { ...dirList[idx], ...serverUser };
            } else {
              dirList.push(serverUser);
            }
            localStorage.setItem('monvera_accounts_directory', JSON.stringify(dirList));
            localStorage.setItem('monvera_kyc_sync_event', JSON.stringify({ userId: data.userId, kycStatus: 'pending', timestamp: Date.now() }));
            window.dispatchEvent(new CustomEvent('monvera_kyc_status_updated', {
              detail: { userId: data.userId, kycStatus: 'pending', user: serverUser }
            }));
          } catch {}
        }

        return {
          success: true,
          user: serverUser,
        };
      } else if (parsed.error) {
        return { success: false, error: parsed.error };
      }
    } catch (fetchErr: any) {
      console.error('[API] /api/kyc/submit error:', fetchErr);
      return {
        success: false,
        error: fetchErr?.message || 'Unable to submit verification documents to compliance desk. Please check your network.',
      };
    }

    return {
      success: false,
      error: 'KYC submission could not be processed. Please try again.',
    };
  },


  async approveKyc(data: {
    userId: string;
    adminId?: string;
  }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    try {
      const res = await fetch('/api/kyc/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });
      if (parsed.success) return parsed;
    } catch {
      // Fallback
    }

    try {
      const updatedUser: Partial<UserProfile> = {
        id: data.userId,
        kycStatus: 'verified',
        kycVerifiedAt: new Date().toISOString(),
        dailyTransactionLimit: 1000000,
      };
      await firestoreSync.saveUserProfile(data.userId, updatedUser);
      return { success: true, user: updatedUser as UserProfile };
    } catch (err: any) {
      return { success: false, error: err?.message || 'KYC approval failed' };
    }
  },

  async getBalanceMetricsDetailed(
    userId: string,
    userAccountNumber?: string,
    options?: {
      skipFirestore?: boolean;
      firestoreReadFn?: (
        uid: string,
        accountNumber?: string
      ) => Promise<BalanceMetrics | null>;
      fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
      getAuthHeadersFn?: (forceRefresh?: boolean) => Promise<Record<string, string>>;
    }
  ): Promise<BalanceMetricsFetchResult> {
    if (!userId) {
      return {
        ok: false,
        metrics: null,
        category: 'AUTH_FAILURE',
        message: 'Authentication required to retrieve live balance.',
      };
    }

    // 1. Check permanent Firestore record first only when it holds an authoritative positive balance.
    // Never treat an empty/zero client UID document as authoritative without backend verification,
    // because customer security rules deny direct client reads of accounts/{permanentAccountNumber}.
    if (!options?.skipFirestore) {
      try {
        const readFirestore = options?.firestoreReadFn || firestoreSync.getAccountBalances.bind(firestoreSync);
        const firestoreMetrics = await readFirestore(userId, userAccountNumber);
        if (
          firestoreMetrics &&
          firestoreMetrics.accounts &&
          firestoreMetrics.accounts.length > 0 &&
          hasAnyPositiveBalance(firestoreMetrics)
        ) {
          return {
            ok: true,
            metrics: firestoreMetrics,
            category: 'OK',
          };
        }
      } catch {
        // Continue to authenticated backend API fallback
      }
    }

    // 2. Fetch from authenticated backend API (single-flight deduplicated per userId)
    const existingInflight = inflightBackendBalanceRequests.get(userId);
    if (existingInflight) {
      return existingInflight;
    }

    const requestPromise = (async (): Promise<BalanceMetricsFetchResult> => {
      try {
        const buildHeaders = options?.getAuthHeadersFn || getAuthHeaders;
        const res = await fetchWithFreshAuthRetry(
          `/api/accounts/balance?userId=${encodeURIComponent(userId)}`,
          buildHeaders,
          undefined,
          {
            fetchFn: options?.fetchFn || fetchWithSameOriginFallback,
            hasAuthenticatedUser: () => Boolean(options?.getAuthHeadersFn || auth?.currentUser),
          }
        );

        if (res.ok) {
          const data = await parseJsonResponse<BalanceMetrics>(res, null as any);
          if (data && (typeof data.checkingBalance === 'number' || typeof data.totalBalance === 'number')) {
            if (!Array.isArray(data.accounts) || data.accounts.length === 0) {
              data.accounts = [
                {
                  id: `acc_chk_${userId}`,
                  userId,
                  type: 'CHECKING',
                  accountNumber: userAccountNumber || '1000000000',
                  routingNumber: '021000021',
                  currency: 'USD',
                  balance: Number(data.checkingBalance ?? 0),
                  availableBalance: Number(data.availableBalance ?? data.checkingBalance ?? 0),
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
                  accountNumber:
                    userAccountNumber && userAccountNumber.length >= 7
                      ? `10${userAccountNumber.slice(2, -3)}991`
                      : '1000000991',
                  routingNumber: '021000021',
                  currency: 'USD',
                  balance: Number(data.savingsBalance ?? 0),
                  availableBalance: Number(data.savingsBalance ?? 0),
                  investedBalance: 0,
                  pendingBalance: 0,
                  interestRateAPY: 4.85,
                  status: 'ACTIVE',
                  nickname: 'Monvera High-Yield Treasury',
                },
              ];
            }
            return {
              ok: true,
              metrics: data,
              category: 'OK',
              httpStatus: res.status,
            };
          }
          return {
            ok: false,
            metrics: null,
            category: 'UNEXPECTED_ERROR',
            httpStatus: res.status,
            message: 'Unexpected balance response received while syncing your live ledger.',
          };
        }

        const errPayload = await parseJsonResponse<{ code?: string; error?: string; profileExists?: boolean }>(res, {});
        const backendCode = typeof errPayload?.code === 'string' ? errPayload.code.trim() : undefined;
        const rawErr = String(errPayload?.error || '').toLowerCase();

        if (res.status === 401 || backendCode === 'UNAUTHORIZED') {
          return {
            ok: false,
            metrics: null,
            category: 'AUTH_FAILURE',
            httpStatus: res.status,
            backendCode,
            message: 'Session verification expired — please sign in again if live balances do not refresh.',
          };
        }

        if (res.status === 403 || backendCode === 'FORBIDDEN') {
          return {
            ok: false,
            metrics: null,
            category: 'PERMISSION_FAILURE',
            httpStatus: res.status,
            backendCode,
            message: 'Access to this account balance could not be authorized for the current session.',
          };
        }

        if (res.status === 404 || backendCode === 'ACCOUNT_NOT_FOUND') {
          return {
            ok: false,
            metrics: null,
            category: 'ACCOUNT_NOT_FOUND',
            httpStatus: res.status,
            backendCode: backendCode || 'ACCOUNT_NOT_FOUND',
            profileExists: typeof errPayload?.profileExists === 'boolean' ? errPayload.profileExists : undefined,
            message: 'Account ledger record is pending provisioning — displaying saved balance if available.',
          };
        }

        if (
          res.status === 429 ||
          backendCode === 'RESOURCE_EXHAUSTED' ||
          rawErr.includes('quota') ||
          rawErr.includes('resource_exhausted')
        ) {
          return {
            ok: false,
            metrics: null,
            category: 'QUOTA_EXCEEDED',
            httpStatus: res.status,
            backendCode: backendCode || 'RESOURCE_EXHAUSTED',
            message: 'Live balance service is experiencing high demand — displaying saved balance while reconnecting.',
          };
        }

        if (
          res.status === 502 ||
          res.status === 503 ||
          res.status === 504 ||
          backendCode === 'FIRESTORE_NOT_CONFIGURED' ||
          backendCode === 'FIRESTORE_UNAVAILABLE'
        ) {
          return {
            ok: false,
            metrics: null,
            category: 'BACKEND_UNAVAILABLE',
            httpStatus: res.status,
            backendCode,
            message: 'Live Monvera ledger is temporarily reconnecting — displaying your last saved balance.',
          };
        }

        return {
          ok: false,
          metrics: null,
          category: res.status >= 500 ? 'BACKEND_UNAVAILABLE' : 'UNEXPECTED_ERROR',
          httpStatus: res.status,
          backendCode,
          message: 'Temporarily unable to verify live ledger balance — displaying saved balance while reconnecting.',
        };
      } catch (err: any) {
        const rawMsg = String(err?.message || '').toLowerCase();
        const isNetwork =
          !rawMsg ||
          rawMsg.includes('failed to fetch') ||
          rawMsg.includes('network') ||
          rawMsg.includes('load failed') ||
          rawMsg.includes('timeout') ||
          rawMsg.includes('abort') ||
          err?.name === 'TypeError' ||
          err?.name === 'AbortError';
        return {
          ok: false,
          metrics: null,
          category: isNetwork ? 'NETWORK_FAILURE' : 'UNEXPECTED_ERROR',
          message: isNetwork
            ? 'Network connection interrupted while checking your live ledger — reconnecting automatically.'
            : 'Temporarily unable to verify live ledger balance — displaying saved balance while reconnecting.',
        };
      }
    })();

    inflightBackendBalanceRequests.set(userId, requestPromise);
    try {
      return await requestPromise;
    } finally {
      if (inflightBackendBalanceRequests.get(userId) === requestPromise) {
        inflightBackendBalanceRequests.delete(userId);
      }
    }
  },

  async getBalanceMetrics(
    userId: string,
    userAccountNumber?: string,
    options?: {
      skipFirestore?: boolean;
      firestoreReadFn?: (
        uid: string,
        accountNumber?: string
      ) => Promise<BalanceMetrics | null>;
      fetchFn?: (endpoint: string, init?: RequestInit) => Promise<Response>;
      getAuthHeadersFn?: (forceRefresh?: boolean) => Promise<Record<string, string>>;
    }
  ): Promise<BalanceMetrics | null> {
    const detailed = await this.getBalanceMetricsDetailed(userId, userAccountNumber, options);
    return detailed.metrics;
  },

  async lookupRecipient(
    identifier: string,
    currentUserId: string,
    hint?: { name?: string; username?: string; accountNumber?: string }
  ): Promise<RecipientLookupResult> {
    const rawInput = identifier.trim();
    if (!rawInput && !hint?.accountNumber && !hint?.username) {
      return { valid: false, error: 'Account number or username is required' };
    }

    const cleanInput = (rawInput || hint?.username || hint?.accountNumber || '').replace(/^@/, '').replace(/[-\s]/g, '').toLowerCase();

    // 0. If verified QR code hint payload was provided, resolve immediately
    if (hint && (hint.accountNumber || hint.username || hint.name)) {
      const accNum = (hint.accountNumber || '1088492015').replace(/[-\s]/g, '');
      const rawUser = (hint.username || cleanInput).replace(/^@/, '');
      const nameParts = (hint.name || 'Monvera Customer').split(' ');
      const fName = nameParts[0] || 'Monvera';
      const lName = nameParts.slice(1).join(' ') || 'Customer';

      return {
        valid: true,
        recipientId: `usr_${rawUser.toLowerCase()}`,
        firstName: fName,
        lastName: lName,
        username: rawUser,
        avatarUrl: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
        permanentAccountNumber: accNum,
        maskedAccountNumber: `•••• ${accNum.slice(-4)}`,
        membershipTier: 'Premier',
        verified: true,
      };
    }

    // 1. Authoritative Backend Server API Resolution (checks canonical Firebase UIDs, accounts, emails, usernames)
    try {
      const authHeaders = await getCustomerAuthHeaders();
      const res = await fetch(
        `/api/accounts/lookup?query=${encodeURIComponent(identifier)}&currentUserId=${encodeURIComponent(currentUserId || '')}`,
        { headers: authHeaders }
      );
      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = await res.json();
        if (data && typeof data === 'object') {
          if (data.valid === true) {
            return data as RecipientLookupResult;
          } else if (data.isAmbiguous) {
            return { valid: false, error: data.error || 'Multiple accounts found matching identifier.' };
          } else if (data.error) {
            return { valid: false, error: data.error };
          }
        }
      }
    } catch {
      console.warn('[API] Express backend lookup unreachable, falling back to direct Firestore query...');
    }

    // 2. Direct Cloud Directory Query (Fastest, case-insensitive, multi-field via Firestore)
    try {
      const fsUser = await firestoreSync.findRecipient(identifier);
      if (fsUser) {
        const canonicalId = fsUser.id || (fsUser as any).uid;
        if (currentUserId && canonicalId === currentUserId) {
          return { valid: false, error: 'You cannot send an external transfer to yourself.' };
        }
        const accNum = fsUser.permanentAccountNumber || (fsUser as any).accountNumber || '1088492015';
        return {
          valid: true,
          recipientId: canonicalId,
          firstName: fsUser.firstName || 'Monvera',
          lastName: fsUser.lastName || 'Customer',
          username: fsUser.username || cleanInput,
          avatarUrl: fsUser.avatarUrl || 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
          permanentAccountNumber: accNum,
          maskedAccountNumber: `•••• ${accNum.slice(-4)}`,
          membershipTier: fsUser.membershipTier || 'Premier',
          verified: true,
        };
      }
    } catch (fsErr) {
      console.warn('[API] Cloud recipient lookup note:', fsErr);
    }

    return {
      valid: false,
      error: `No Monvera account found with username, email, or account number "${identifier}".`,
    };
  },

  async sendMonveraTransfer(data: {
    senderUserId: string;
    recipientUserId?: string;
    recipientName?: string;
    recipientAccountNumber?: string;
    recipientUsername?: string;
    recipientIdentifier?: string;
    amount: number;
    description?: string;
    category?: Transaction['category'];
    referenceNumber?: string;
    idempotencyKey?: string;
  }): Promise<{ success: boolean; transaction?: Transaction; balanceMetrics?: BalanceMetrics; error?: string }> {
    const transferAmount = Number(data.amount);
    if (!transferAmount || isNaN(transferAmount) || transferAmount <= 0) {
      return { success: false, error: 'Transfer amount must be greater than $0.00.' };
    }
    const effectiveSenderUid = (auth?.currentUser?.uid || data.senderUserId);
    if (!effectiveSenderUid) {
      return { success: false, error: 'Sender user ID is required.' };
    }

    const targetIdentifier = (data.recipientIdentifier || data.recipientAccountNumber || data.recipientUsername || data.recipientUserId || '').trim();
    if (!targetIdentifier && !data.recipientUserId) {
      return { success: false, error: 'Recipient account number or identifier is required.' };
    }

    const refNum = data.referenceNumber || data.idempotencyKey || `MV-TRF-${Date.now()}-${Math.floor(100000 + Math.random() * 900000)}`;
    const authHeaders = await getCustomerAuthHeaders();

    try {
      const response = await fetch('/api/transfers/monvera', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          senderUserId: effectiveSenderUid,
          recipientUserId: data.recipientUserId,
          recipientAccountNumber: data.recipientAccountNumber,
          recipientUsername: data.recipientUsername,
          recipientIdentifier: targetIdentifier,
          amount: transferAmount,
          description: data.description,
          category: data.category,
          referenceNumber: refNum,
          idempotencyKey: refNum,
        }),
      });

      const parsed = await parseJsonResponse<{
        success: boolean;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        recipientBalanceMetrics?: BalanceMetrics;
        senderNotification?: NotificationItem;
        notificationWarning?: string;
        error?: string;
      }>(response, { success: false, error: 'Transfer failed' });

      if (!parsed.success || !parsed.transaction || !parsed.balanceMetrics) {
        return {
          success: false,
          error: parsed.error || 'Transfer failed. Neither account balance was modified.',
        };
      }

      const updatedSenderMetrics = parsed.balanceMetrics;
      const finalTx = parsed.transaction;

      // Post-transaction non-blocking alerts & local state dispatch
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(`monvera_balances_${effectiveSenderUid}`, JSON.stringify(updatedSenderMetrics));
          localStorage.setItem('monvera_account_balances', JSON.stringify(updatedSenderMetrics));
          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: { userId: effectiveSenderUid, balanceMetrics: updatedSenderMetrics },
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: effectiveSenderUid, transaction: finalTx },
            })
          );
          if (parsed.senderNotification) {
            window.dispatchEvent(
              new CustomEvent('monvera_notification_created', {
                detail: { userId: effectiveSenderUid, notification: parsed.senderNotification },
              })
            );
          }
        } catch {}
      }

      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: updatedSenderMetrics,
        ...(parsed.senderNotification ? { senderNotification: parsed.senderNotification } : {}),
        ...(parsed.notificationWarning ? { notificationWarning: parsed.notificationWarning } : {}),
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error communicating with transfer service.',
      };
    }
  },

  async sendInternalTransfer(data: {
    userId?: string;
    fromAccountType: 'CHECKING' | 'SAVINGS';
    toAccountType: 'CHECKING' | 'SAVINGS';
    amount: number;
    description?: string;
    idempotencyKey?: string;
  }): Promise<{
    success: boolean;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    isDuplicate?: boolean;
    isRetryableTimeout?: boolean;
    errorCode?: string;
    error?: string;
  }> {
    return sendInternalTransferWithAuthRetry(data);
  },

  async createDeposit(data: {
    userId: string;
    amount: number;
    method: 'CARD' | 'ACH' | 'WIRE' | 'INSTANT_PAY' | 'CRYPTO_WALLET';
    destinationAccountType?: 'CHECKING' | 'SAVINGS';
    providerPaymentId?: string;
    metadata?: Record<string, any>;
  }): Promise<{ success: boolean; transaction?: Transaction; balanceMetrics?: BalanceMetrics; error?: string }> {
    const depositAmount = Number(data.amount);

    if (isNaN(depositAmount) || depositAmount <= 0) {
      return { success: false, error: 'Invalid deposit amount.' };
    }

    const authHeaders = await getAuthHeaders();

    try {
      const res = await fetch('/api/deposits/create', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(data),
      });

      const parsed = await parseJsonResponse<{
        success: boolean;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        error?: string;
      }>(res, { success: false, error: 'Deposit service unavailable' });

      if (!parsed.success || !parsed.transaction || !parsed.balanceMetrics) {
        return {
          success: false,
          error: parsed.error || 'Failed to record deposit in authoritative ledger. Please try again.',
        };
      }

      const finalTx = parsed.transaction;
      const updatedMetrics = parsed.balanceMetrics;

      // Update local storage cache and dispatch UI events
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(`monvera_balances_${data.userId}`, JSON.stringify(updatedMetrics));
          localStorage.setItem('monvera_account_balances', JSON.stringify(updatedMetrics));
          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: { userId: data.userId, balanceMetrics: updatedMetrics },
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: data.userId, transaction: finalTx },
            })
          );
        } catch {}
      }

      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: updatedMetrics,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error while processing deposit.',
      };
    }
  },

  async createWithdrawal(data: {
    userId: string;
    amount: number;
    destinationType: 'ACH_BANK' | 'CARD' | 'CRYPTO' | 'BANK';
    destinationLabel: string;
    accountOrIban: string;
    sourceAccountType?: 'CHECKING' | 'SAVINGS';
    routingNumber?: string;
    cardBrand?: 'VISA' | 'MASTERCARD';
    cardHolder?: string;
    cardExpiry?: string;
    cardCvv?: string;
    zipCode?: string;
    bankAccountId?: string;
    bankName?: string;
    accountHolderName?: string;
    cryptoAsset?: 'USDT' | 'BNB';
    cryptoNetwork?: string;
    userAccountNumber?: string;
    fallbackBalances?: BalanceMetrics;
    fallbackUser?: {
      firstName?: string;
      lastName?: string;
      email?: string;
      permanentAccountNumber?: string;
    };
  }): Promise<{ success: boolean; transaction?: Transaction; balanceMetrics?: BalanceMetrics; error?: string }> {
    const withdrawAmount = Number(data.amount);
    const sourceType = data.sourceAccountType || 'CHECKING';

    if (!data.userId || withdrawAmount <= 0) {
      return { success: false, error: 'Please enter a valid positive withdrawal amount.' };
    }

    // Call authoritative server-side withdrawal endpoint with verified Firebase Auth ID token
    const authHeaders = await getCustomerAuthHeaders();

    try {
      const response = await fetch(getApiEndpoint('/api/withdrawals/create'), {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          amount: withdrawAmount,
          destinationType: data.destinationType,
          destinationLabel: data.destinationLabel,
          accountOrIban: data.accountOrIban,
          sourceAccountType: sourceType,
          routingNumber: data.routingNumber,
          cardBrand: data.cardBrand,
          cardHolder: data.cardHolder,
          cardholderName: data.cardHolder,
          cardExpiry: data.cardExpiry,
          expiringDate: data.cardExpiry,
          cardCvv: data.cardCvv,
          ...(data.zipCode ? { zipCode: data.zipCode, metadata: { zipCode: data.zipCode } } : {}),
          bankAccountId: data.bankAccountId,
          bankName: data.bankName,
          accountHolderName: data.accountHolderName,
        }),
      });

      const parsed = await parseJsonResponse<{
        success: boolean;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        error?: string;
      }>(response, { success: false, error: 'Withdrawal authorization failed' });

      if (!parsed.success || !parsed.transaction || !parsed.balanceMetrics) {
        return {
          success: false,
          error: parsed.error || 'Failed to authorize withdrawal.',
        };
      }

      const finalMetrics = parsed.balanceMetrics;
      const finalTx = parsed.transaction;

      // Update local storage and dispatch events
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(`monvera_balances_${data.userId}`, JSON.stringify(finalMetrics));
          localStorage.setItem('monvera_account_balances', JSON.stringify(finalMetrics));

          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: { userId: data.userId, balanceMetrics: finalMetrics },
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: data.userId, transaction: finalTx },
            })
          );
        } catch {}
      }

      return {
        success: true,
        transaction: finalTx,
        balanceMetrics: finalMetrics,
      };
    } catch (err: any) {
      console.error('[createWithdrawal] Network or fetch error:', err);
      return {
        success: false,
        error: err?.message
          ? `Unable to reach withdrawal service (${err.message}). Please check your connection and try again.`
          : 'Network error while dispatching withdrawal request.',
      };
    }
  },

  async reversePendingWithdrawal(
    transactionId: string,
    userId: string
  ): Promise<{ success: boolean; balanceMetrics?: BalanceMetrics; error?: string }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/withdrawals/reverse', {
        method: 'POST',
        headers,
        body: JSON.stringify({ transactionId, userId }),
      });

      const parsed = await parseJsonResponse<{
        success?: boolean;
        balanceMetrics?: BalanceMetrics;
        error?: string;
      }>(res, {});

      if (res.status === 401 || res.status === 403 || res.status === 400) {
        return {
          success: false,
          error: parsed.error || `Withdrawal reversal rejected (${res.status})`,
        };
      }

      if (res.ok && parsed.success) {
        const metrics = parsed.balanceMetrics || (await this.getBalanceMetrics(userId)) || undefined;
        return { success: true, balanceMetrics: metrics };
      }
    } catch {
      // Network unavailable; fall back to client Firestore sync below
    }

    // Fallback reverse in firestoreSync when backend server is unreachable
    const reversed = await firestoreSync.reversePendingWithdrawal(transactionId, userId);
    const restoredMetrics = (await this.getBalanceMetrics(userId)) || undefined;

    return { success: reversed, balanceMetrics: restoredMetrics };
  },

  /**
   * Scans and executes automatic reversals for pending withdrawals older than 12 hours.
   */
  async checkAndExecutePendingWithdrawalReversals(userId?: string): Promise<number> {
    if (!userId) return 0;
    try {
      return await firestoreSync.checkAndExecutePendingWithdrawalReversals(userId);
    } catch (e) {
      console.error('[API] checkAndExecutePendingWithdrawalReversals error:', e);
      return 0;
    }
  },

  async createStripeCheckoutSession(params: {
    userId: string;
    amount: number;
    destinationAccountType?: 'CHECKING' | 'SAVINGS';
  }): Promise<{ success: boolean; url?: string; sessionId?: string; configured?: boolean; error?: string }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        '/api/stripe/create-checkout-session',
        getCustomerAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({
            ...params,
            origin: typeof window !== 'undefined' ? window.location.origin : '',
          }),
        }
      );
      return await parseJsonResponse(res, { success: false, error: 'Payment gateway temporarily offline' });
    } catch (err: any) {
      return { success: false, error: 'Failed to communicate with Stripe checkout service.' };
    }
  },

  async confirmStripeSession(
    sessionId: string
  ): Promise<{
    success: boolean;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    status?: string;
    isDuplicate?: boolean;
    error?: string;
  }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/stripe/confirm-session?session_id=${encodeURIComponent(sessionId)}`, {
        method: 'GET',
        headers: authHeaders,
      });
      const parsed = await parseJsonResponse<{
        success: boolean;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        status?: string;
        isDuplicate?: boolean;
        error?: string;
      }>(res, { success: false, error: 'Stripe confirmation service unavailable' });

      if (parsed.success && parsed.transaction && typeof window !== 'undefined') {
        try {
          if (parsed.balanceMetrics) {
            localStorage.setItem(`monvera_balances_${parsed.transaction.userId}`, JSON.stringify(parsed.balanceMetrics));
            localStorage.setItem('monvera_account_balances', JSON.stringify(parsed.balanceMetrics));
            window.dispatchEvent(
              new CustomEvent('monvera_balance_updated', {
                detail: { userId: parsed.transaction.userId, balanceMetrics: parsed.balanceMetrics },
              })
            );
          }
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: parsed.transaction.userId, transaction: parsed.transaction },
            })
          );
        } catch {}
      }

      return parsed;
    } catch (err: any) {
      return { success: false, error: err?.message || 'Network error confirming Stripe session.' };
    }
  },

  async getTransactions(params?: {
    userId?: string;
    category?: string;
    search?: string;
    type?: string;
    flow?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<{ transactions: Transaction[]; success?: boolean; error?: string; errorCode?: string }> {
    let apiTxs: Transaction[] = [];
    let backendSuccess = false;
    let adminBackendFailure: { error: string; errorCode?: string } | null = null;

    try {
      const query = new URLSearchParams();
      if (params?.userId) query.append('userId', params.userId);
      if (params?.category) query.append('category', params.category);
      if (params?.search) query.append('search', params.search);
      if (params?.type) query.append('type', params.type);
      if (params?.flow) query.append('flow', params.flow);
      if (params?.startDate) query.append('startDate', params.startDate);
      if (params?.endDate) query.append('endDate', params.endDate);

      const headers = await getAuthHeaders();
      const res = await fetch(`/api/transactions?${query.toString()}`, { headers });
      const data = await parseJsonResponse<{
        transactions?: Transaction[];
        success?: boolean;
        error?: string;
        errorCode?: string;
      }>(res, { success: false });

      if (res.ok && data && Array.isArray(data.transactions)) {
        apiTxs = data.transactions;
        backendSuccess = true;
      } else if (!params?.userId) {
        adminBackendFailure = {
          error: data?.error || `Database read error: unable to retrieve platform transactions (HTTP ${res.status}).`,
          errorCode: data?.errorCode,
        };
      }
    } catch (err: any) {
      if (!params?.userId) {
        adminBackendFailure = {
          error: formatApiNetworkError(err, 'retrieve platform transactions'),
        };
      }
    }

    // Authoritative return from server API without redundant client Firestore query
    if (backendSuccess) {
      return { success: true, transactions: apiTxs };
    }

    // For admin platform-wide reads, report the backend database/network failure rather than masking with []
    if (!params?.userId && adminBackendFailure) {
      return {
        success: false,
        transactions: [],
        error: adminBackendFailure.error,
        errorCode: adminBackendFailure.errorCode,
      };
    }

    // Resilient fallback to Firestore only if backend network request genuinely failed (customer-scoped queries)
    if (params?.userId) {
      try {
        const firestoreTxs = await firestoreSync.getTransactionsForUser(params.userId);
        return { transactions: firestoreTxs };
      } catch {
        // Firestore query notice
      }
    }

    return { transactions: apiTxs };
  },

  async getInvestments(userId: string): Promise<{
    investments: InvestmentPlan[];
    earnings: InvestmentEarningLog[];
    supportedTerms: InvestmentTermDays[];
  }> {
    const supportedTerms: InvestmentTermDays[] = [60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 360];
    if (!userId) {
      return { investments: [], earnings: [], supportedTerms };
    }

    // 1. Authoritative Firestore investments query
    const fsInvestments = await firestoreSync.getUserInvestments(userId);

    // 2. Fetch backend earnings and server investments if available
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/investments?userId=${encodeURIComponent(userId)}`, {
        headers: authHeaders,
      });
      const backendData = await parseJsonResponse(res, {
        investments: [],
        earnings: [],
        supportedTerms,
      });

      // Merge investments with Firestore taking authoritative precedence
      const invMap = new Map<string, InvestmentPlan>();
      (backendData.investments || []).forEach((inv: InvestmentPlan) => {
        if (inv && inv.id) invMap.set(inv.id, inv);
      });
      fsInvestments.forEach((inv) => {
        if (inv && inv.id) invMap.set(inv.id, inv);
      });

      const mergedList = Array.from(invMap.values()).sort(
        (a, b) => new Date(b.createdAt || b.startDate).getTime() - new Date(a.createdAt || a.startDate).getTime()
      );

      return {
        investments: mergedList,
        earnings: backendData.earnings || [],
        supportedTerms,
      };
    } catch {
      return {
        investments: fsInvestments,
        earnings: [],
        supportedTerms,
      };
    }
  },

  async createInvestment(data: {
    userId: string;
    termDays: InvestmentTermDays;
    amount: number;
    clientRequestId?: string;
    userAccountNumber?: string;
    fallbackBalances?: BalanceMetrics;
    fallbackUser?: any;
  }): Promise<{ success: boolean; investment?: InvestmentPlan; balanceMetrics?: BalanceMetrics; error?: string }> {
    // 1. Client-side sanity checks
    if (!data.userId) {
      return { success: false, error: 'Customer ID is required.' };
    }
    if (!data.amount || data.amount < 100) {
      return { success: false, error: 'Minimum term investment amount is $100.00.' };
    }

    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/investments/create', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        investment?: InvestmentPlan;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        error?: string;
      }>(res, {
        success: false,
        error: 'Investment service unavailable',
      });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Investment creation rejected (${res.status})`,
        };
      }

      if (typeof window !== 'undefined' && result.investment) {
        try {
          if (result.balanceMetrics) {
            window.dispatchEvent(
              new CustomEvent('monvera_balance_updated', {
                detail: {
                  userId: data.userId,
                  balanceMetrics: result.balanceMetrics,
                },
              })
            );
          }
          window.dispatchEvent(
            new CustomEvent('monvera_investment_updated', {
              detail: { investment: result.investment },
            })
          );
        } catch {}
      }

      return {
        success: true,
        investment: result.investment,
        balanceMetrics: result.balanceMetrics,
      };
    } catch (err: any) {
      console.error('[createInvestment] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with investment service.',
      };
    }
  },

  async matureInvestment(
    id: string,
    userId?: string
  ): Promise<{
    success: boolean;
    investment?: InvestmentPlan;
    payoutAmount?: number;
    balanceMetrics?: BalanceMetrics;
    error?: string;
  }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/investments/${encodeURIComponent(id)}/mature`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId }),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        investment?: InvestmentPlan;
        payoutAmount?: number;
        balanceMetrics?: BalanceMetrics;
        error?: string;
      }>(res, {
        success: false,
        error: 'Investment settlement service unavailable',
      });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Investment settlement rejected (${res.status})`,
        };
      }

      if (typeof window !== 'undefined' && result.investment) {
        try {
          if (result.balanceMetrics) {
            window.dispatchEvent(
              new CustomEvent('monvera_balance_updated', {
                detail: {
                  userId: userId || result.investment.userId,
                  balanceMetrics: result.balanceMetrics,
                },
              })
            );
          }
          window.dispatchEvent(
            new CustomEvent('monvera_investment_updated', {
              detail: { investment: result.investment },
            })
          );
        } catch {}
      }

      return {
        success: true,
        investment: result.investment,
        payoutAmount: result.payoutAmount,
        balanceMetrics: result.balanceMetrics,
      };
    } catch (err: any) {
      console.error('[matureInvestment] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with investment settlement service.',
      };
    }
  },

  async getCards(userId: string): Promise<{ cards: CardItem[] }> {
    if (!userId) return { cards: [] };

    // 1. Authoritative Firestore Cards
    const fsCards = await firestoreSync.getUserCards(userId).catch(() => []);

    // 2. Fetch server cards if available and merge
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/cards?userId=${encodeURIComponent(userId)}`, {
        headers: authHeaders,
      });
      const data = await parseJsonResponse<{ cards: CardItem[] }>(res, { cards: [] });
      const map = new Map<string, CardItem>();
      (data.cards || []).forEach((c: CardItem) => {
        if (c && c.id) map.set(c.id, c);
      });
      fsCards.forEach((c) => {
        if (c && c.id) map.set(c.id, c);
      });
      return { cards: Array.from(map.values()) };
    } catch {
      return { cards: fsCards };
    }
  },

  async createCard(data: {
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
    clientRequestId?: string;
    fallbackBalances?: BalanceMetrics;
    fallbackUser?: any;
  }): Promise<{
    success: boolean;
    card?: CardItem;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    isDuplicate?: boolean;
    error?: string;
  }> {
    if (!data.userId) {
      return { success: false, error: 'User ID is required.' };
    }

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/cards/create', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(data),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        card?: CardItem;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        isDuplicate?: boolean;
        error?: string;
      }>(res, { success: false, error: 'Card issuing service unavailable' });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Card issuance failed (${res.status})`,
        };
      }

      if (result.success && result.card) {
        if (typeof window !== 'undefined') {
          try {
            if (result.balanceMetrics) {
              window.dispatchEvent(
                new CustomEvent('monvera_balance_updated', {
                  detail: { balanceMetrics: result.balanceMetrics, userId: data.userId },
                })
              );
            }
            window.dispatchEvent(
              new CustomEvent('monvera_card_created', {
                detail: { card: result.card, userId: data.userId },
              })
            );
            const syncChannel = new BroadcastChannel('monvera_sync_channel');
            syncChannel.postMessage({
              balanceMetrics: result.balanceMetrics,
              transaction: result.transaction,
              card: result.card,
              userId: data.userId,
            });
            syncChannel.close();
          } catch {}
        }
        return result;
      }

      return { success: false, error: result.error || 'Failed to issue card.' };
    } catch (err: any) {
      console.error('[createCard] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with card issuance service.',
      };
    }
  },

  async toggleCardFreeze(id: string, userId?: string): Promise<{ success: boolean; card?: CardItem; error?: string }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/cards/${encodeURIComponent(id)}/toggle-freeze`, {
        method: 'POST',
        headers: authHeaders,
      });
      const data = await parseJsonResponse<{ success: boolean; card?: CardItem; error?: string }>(res, {
        success: false,
        error: 'Card service unavailable',
      });
      if (data?.success && data?.card) {
        return data;
      }
    } catch {}

    return await firestoreSync.toggleCardFreezeDirect(id, userId);
  },

  async updateCardLimits(
    id: string,
    limits: {
      dailyLimit?: number;
      monthlyLimit?: number;
      international?: boolean;
      online?: boolean;
      atm?: boolean;
    },
    userId?: string
  ): Promise<{ success: boolean; card?: CardItem; error?: string }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/cards/${encodeURIComponent(id)}/update-limits`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(limits),
      });
      const data = await parseJsonResponse<{ success: boolean; card?: CardItem; error?: string }>(res, {
        success: false,
        error: 'Card update service unavailable',
      });
      if (data?.success && data?.card) {
        return data;
      }
    } catch {}

    return await firestoreSync.updateCardLimitsDirect(id, limits, userId);
  },

  async getNotifications(
    userId?: string,
    userAccountNumber?: string,
    userEmail?: string
  ): Promise<{ notifications: NotificationItem[] }> {
    const notifMap = new Map<string, NotificationItem>();

    // 0. Fetch immediately from local storage cache strictly matching userId
    if (userId && typeof window !== 'undefined') {
      try {
        const raw = localStorage.getItem(`monvera_notifications_${userId}`);
        if (raw) {
          const list: NotificationItem[] = JSON.parse(raw);
          if (Array.isArray(list)) {
            list.forEach((n) => {
              if (n && n.id && (!n.userId || n.userId === userId)) {
                notifMap.set(n.id, n);
              }
            });
          }
        }
      } catch {}
    }

    // 1. Fetch from backend Express API (which queries authoritative Admin Firestore + in-memory store)
    let fetchedFromBackend = false;
    try {
      const queryParams = new URLSearchParams();
      if (userId) queryParams.set('userId', userId);
      if (userAccountNumber) queryParams.set('accountNumber', userAccountNumber);
      if (userEmail) queryParams.set('email', userEmail);
      const url = `/api/notifications${queryParams.toString() ? `?${queryParams.toString()}` : ''}`;
      const headers = await getCustomerAuthHeaders();
      delete headers['Content-Type'];
      const res = await fetch(url, { headers });
      if (res.ok) {
        const data = await parseJsonResponse<{ notifications: NotificationItem[] }>(res, { notifications: [] });
        if (data && Array.isArray(data.notifications)) {
          data.notifications.forEach((n) => {
            if (n && n.id && (!userId || !n.userId || n.userId === userId)) {
              const existing = notifMap.get(n.id);
              notifMap.set(n.id, {
                ...n,
                read: Boolean(n.read || existing?.read),
              });
            }
          });
          fetchedFromBackend = true;
        }
      }
    } catch {}

    // 2. Fallback from direct client Firestore notifications only if backend request failed
    if (!fetchedFromBackend && userId) {
      try {
        const fsNotifs = await firestoreSync.getNotificationsForUser(userId, userAccountNumber, userEmail);
        fsNotifs.forEach((n) => {
          if (n && n.id && (!n.userId || n.userId === userId)) {
            const existing = notifMap.get(n.id);
            notifMap.set(n.id, { ...n, read: Boolean(n.read || existing?.read) });
          }
        });
      } catch {}
    }

    const sorted = Array.from(notifMap.values()).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    if (userId && typeof window !== 'undefined') {
      try {
        localStorage.setItem(`monvera_notifications_${userId}`, JSON.stringify(sorted.slice(0, 200)));
      } catch {}
    }

    return { notifications: sorted };
  },

  async markNotificationsRead(userId: string): Promise<{ success: boolean }> {
    await firestoreSync.markAllNotificationsReadDirect(userId).catch(() => {});
    try {
      const headers = await getCustomerAuthHeaders();
      const res = await fetch('/api/notifications/read-all', {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId }),
      });
      return await parseJsonResponse(res, { success: true });
    } catch {
      return { success: true };
    }
  },

  async markSingleNotificationRead(notificationId: string, userId: string): Promise<{ success: boolean }> {
    await firestoreSync.markNotificationReadDirect(notificationId, userId).catch(() => {});
    try {
      const headers = await getCustomerAuthHeaders();
      const res = await fetch('/api/notifications/read', {
        method: 'POST',
        headers,
        body: JSON.stringify({ notificationId, userId }),
      });
      return await parseJsonResponse(res, { success: true });
    } catch {
      return { success: true };
    }
  },

  async replyToSupportMessage(data: {
    notificationId: string;
    userId: string;
    message: string;
  }): Promise<{ success: boolean; notification?: NotificationItem; error?: string }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetchWithSameOriginFallback('/api/support/reply', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });
      return await parseJsonResponse(res, { success: false, error: 'Support message service unavailable' });
    } catch {
      return { success: false, error: 'Failed to send support message' };
    }
  },

  async replyToSupport(
    ticketId: string,
    message: string,
    adminId?: string
  ): Promise<{ success: boolean; error?: string }> {
    return this.replyToSupportMessage({
      notificationId: ticketId,
      userId: adminId || 'usr_admin',
      message,
    });
  },

  async getSessions(userId: string): Promise<{ sessions: SessionInfo[] }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/security/sessions?userId=${encodeURIComponent(userId)}`, {
        headers: authHeaders,
      });
      if (!res.ok) return { sessions: [] };
      return await parseJsonResponse(res, { sessions: [] });
    } catch {
      return { sessions: [] };
    }
  },

  async terminateSession(id: string, userId: string): Promise<{ success: boolean; sessions: SessionInfo[] }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/security/sessions/${encodeURIComponent(id)}/terminate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ userId }),
      });
      return await parseJsonResponse(res, { success: false, sessions: [] });
    } catch {
      return { success: false, sessions: [] };
    }
  },

  // Admin Endpoints
  async adminLogin(email: string, password: string): Promise<{
    success: boolean;
    isAdminAttempt?: boolean;
    customToken?: string;
    adminSessionToken?: string;
    errorCode?: string;
    error?: string;
  }> {
    try {
      const targetUrl = getApiEndpoint('/api/admin/login');
      const init: RequestInit = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ email, password }),
      };
      let res: Response;
      try {
        res = await fetch(targetUrl, init);
      } catch (primaryErr) {
        if (targetUrl !== '/api/admin/login') {
          res = await fetch('/api/admin/login', init);
        } else {
          throw primaryErr;
        }
      }
      const data = await parseJsonResponse<any>(res, { success: false });
      if (data.success && data.adminSessionToken) {
        setAdminSessionToken(data.adminSessionToken);
      }
      return {
        success: !!data.success,
        isAdminAttempt: data.isAdminAttempt !== undefined ? !!data.isAdminAttempt : (res.status === 401 || !!data.success),
        customToken: data.customToken,
        adminSessionToken: data.adminSessionToken,
        errorCode: data.errorCode || (res.status === 429 ? 'RATE_LIMITED' : res.status === 401 ? 'INVALID_CREDENTIALS' : res.status === 503 ? 'CONFIG_UNAVAILABLE' : res.status >= 500 ? 'SERVER_ERROR' : undefined),
        error: data.error,
      };
    } catch (err: any) {
      console.warn('[api.adminLogin] Network or server error:', err);
      return {
        success: false,
        isAdminAttempt: true,
        errorCode: 'NETWORK_FAILURE',
        error: 'Failed to communicate with authentication service. Please verify server connectivity.',
      };
    }
  },

  async verifyAdminSession(options?: { forceRefresh?: boolean }): Promise<AdminSessionVerificationResult> {
    const fbUser = auth?.currentUser;
    if (!fbUser) {
      return {
        isAdmin: false,
        recoverable: false,
        errorCode: 'NO_TOKEN',
        error: 'No active Firebase authentication session.',
      };
    }

    const adminToken = getAdminSessionToken() || '';
    const cacheKey = `${fbUser.uid}:${adminToken}`;

    const isCacheExpired = Boolean(
      lastVerifiedAdminCache?.result?.expiresAt && Date.now() >= lastVerifiedAdminCache.result.expiresAt
    );

    if (
      !options?.forceRefresh &&
      !isCacheExpired &&
      lastVerifiedAdminCache &&
      lastVerifiedAdminCache.key === cacheKey &&
      lastVerifiedAdminCache.result.isAdmin &&
      Date.now() - lastVerifiedAdminCache.verifiedAt < 5000
    ) {
      return lastVerifiedAdminCache.result;
    }

    if (!options?.forceRefresh && inflightAdminVerifyPromise && inflightAdminVerifyKey === cacheKey) {
      return inflightAdminVerifyPromise;
    }

    const runVerification = async (): Promise<AdminSessionVerificationResult> => {
      const attemptVerify = async (forceIdTokenRefresh: boolean): Promise<{
        ok: boolean;
        status: number;
        data?: any;
        networkError?: boolean;
      }> => {
        try {
          const currentFbUser = auth?.currentUser;
          if (!currentFbUser) {
            return { ok: false, status: 401, data: { error: 'No active Firebase user' } };
          }
          const idToken = await currentFbUser.getIdToken(forceIdTokenRefresh);
          if (!idToken) {
            return { ok: false, status: 401, data: { error: 'No Firebase ID token available' } };
          }
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          };
          const storedAdminToken = getAdminSessionToken();
          if (storedAdminToken) {
            headers['X-Admin-Session'] = storedAdminToken;
          }
          const verifyUrl = getApiEndpoint('/api/admin/verify-session');
          let res: Response;
          try {
            res = await fetch(verifyUrl, { headers });
          } catch (primaryErr) {
            if (verifyUrl !== '/api/admin/verify-session') {
              res = await fetch('/api/admin/verify-session', { headers });
            } else {
              throw primaryErr;
            }
          }
          const data = await parseJsonResponse<any>(res, {});
          return { ok: res.ok, status: res.status, data };
        } catch (err: any) {
          console.warn('[api.verifyAdminSession] Network/fetch error:', err?.message || err);
          return { ok: false, status: 0, networkError: true, data: { error: err?.message } };
        }
      };

      let attempt = await attemptVerify(!!options?.forceRefresh);

      // Recover from stale cached Firebase ID token on initial 401 right after token minting/refresh,
      // unless the server explicitly reported ADMIN_SESSION_INVALID (missing/expired X-Admin-Session)
      if (
        !attempt.ok &&
        attempt.status === 401 &&
        attempt.data?.errorCode !== 'ADMIN_SESSION_INVALID' &&
        !options?.forceRefresh
      ) {
        attempt = await attemptVerify(true);
      }

      // Single automatic retry for transient 5xx or network cold-start errors
      if (!attempt.ok && (attempt.networkError || attempt.status >= 500)) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        attempt = await attemptVerify(false);
      }

      if (attempt.ok && attempt.data?.isAdmin) {
        const verifiedResult: AdminSessionVerificationResult = {
          isAdmin: true,
          uid: attempt.data.uid || fbUser.uid,
          email: attempt.data.email || fbUser.email || undefined,
          expiresAt: typeof attempt.data.expiresAt === 'number' ? attempt.data.expiresAt : undefined,
          recoverable: false,
        };
        lastVerifiedAdminCache = {
          key: `${fbUser.uid}:${getAdminSessionToken() || ''}`,
          result: verifiedResult,
          verifiedAt: Date.now(),
        };
        return verifiedResult;
      }

      if (attempt.status === 401 || attempt.status === 403) {
        clearAdminSessionToken();
        const isSessionInvalid = attempt.data?.errorCode === 'ADMIN_SESSION_INVALID';
        return {
          isAdmin: false,
          recoverable: false,
          hasAdminIdentity: Boolean(attempt.data?.hasAdminIdentity),
          sessionExpired: Boolean(attempt.data?.sessionExpired),
          errorCode: isSessionInvalid
            ? 'ADMIN_SESSION_INVALID'
            : attempt.status === 401
            ? 'UNAUTHORIZED'
            : 'FORBIDDEN',
          error: attempt.data?.error || 'Administrator session authorization rejected by server.',
        };
      }

      if (attempt.status === 503 && attempt.data?.errorCode === 'CONFIG_UNAVAILABLE') {
        return {
          isAdmin: false,
          recoverable: true,
          errorCode: 'CONFIG_UNAVAILABLE',
          error: attempt.data?.error || 'Server administrator configuration is unavailable.',
        };
      }

      return {
        isAdmin: false,
        recoverable: true,
        errorCode: attempt.networkError ? 'NETWORK_FAILURE' : 'SERVER_ERROR',
        error:
          attempt.data?.error ||
          'Temporary error verifying administrator session with server. Please retry.',
      };
    };

    inflightAdminVerifyKey = cacheKey;
    const promise = runVerification().finally(() => {
      if (inflightAdminVerifyPromise === promise) {
        inflightAdminVerifyPromise = null;
        inflightAdminVerifyKey = null;
      }
    });
    inflightAdminVerifyPromise = promise;
    return promise;
  },

  async getAdminOverview(): Promise<
    (AdminSystemOverview & { success: true; error?: undefined; errorCode?: undefined }) |
    { success: false; error: string; errorCode?: string }
  > {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/overview', getAuthHeaders);
      const parsed = await parseJsonResponse<
        Partial<AdminSystemOverview> & { success?: boolean; error?: string; errorCode?: string }
      >(res, {
        success: false,
        error: 'Database read error: unable to retrieve platform overview metrics.',
      });

      if (!res.ok || parsed.success === false) {
        return {
          success: false,
          errorCode: parsed.errorCode,
          error: parsed.error || `Database read error: unable to retrieve platform overview metrics (HTTP ${res.status}).`,
        };
      }

      return {
        ...(parsed as AdminSystemOverview),
        success: true,
      };
    } catch (err: any) {
      console.error('[getAdminOverview] Network error:', err);
      return {
        success: false,
        error: formatApiNetworkError(err, 'retrieve platform overview metrics'),
      };
    }
  },

  async getAdminCustomers(): Promise<{
    success: boolean;
    customers?: (UserProfile & { balanceMetrics: BalanceMetrics })[];
    orphanedProfiles?: (UserProfile & { balanceMetrics?: BalanceMetrics; accountClassification?: string; registrationTimestampMs?: number })[];
    authCrossCheckAvailable?: boolean;
    authCrossCheckWarning?: string | null;
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/customers', getAuthHeaders);
      const parsed = await parseJsonResponse<{
        success?: boolean;
        customers?: (UserProfile & { balanceMetrics: BalanceMetrics })[];
        orphanedProfiles?: (UserProfile & { balanceMetrics?: BalanceMetrics; accountClassification?: string; registrationTimestampMs?: number })[];
        authCrossCheckAvailable?: boolean;
        authCrossCheckWarning?: string | null;
        error?: string;
        errorCode?: string;
      }>(res, {
        success: false,
        error: 'Database read error: unable to retrieve customer directory.',
      });

      if (!res.ok || parsed.success === false || !Array.isArray(parsed.customers)) {
        return {
          success: false,
          errorCode: parsed.errorCode,
          error: parsed.error || `Database read error: unable to retrieve customer directory (HTTP ${res.status}).`,
        };
      }

      return {
        success: true,
        customers: parsed.customers,
        orphanedProfiles: Array.isArray(parsed.orphanedProfiles) ? parsed.orphanedProfiles : [],
        authCrossCheckAvailable: parsed.authCrossCheckAvailable,
        authCrossCheckWarning: parsed.authCrossCheckWarning ?? null,
      };
    } catch (err: any) {
      console.error('[getAdminCustomers] Network error:', err);
      return {
        success: false,
        error: formatApiNetworkError(err, 'retrieve customer directory'),
      };
    }
  },

  async toggleCustomerStatus(id: string, data: { adminId?: string; reason?: string; targetStatus?: 'active' | 'frozen' }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    try {
      const headers = await getAuthHeaders();

      // Call authoritative server endpoint to verify admin credentials, resolve canonical UID, and persist to Firestore
      const res = await fetch(`/api/admin/customers/${encodeURIComponent(id)}/toggle-status`, {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });

      const parsed = await parseJsonResponse<any>(res, { success: false });
      if (!res.ok || !parsed?.success) {
        return { success: false, error: parsed?.error || 'Failed to toggle customer status.' };
      }

      const canonicalUid = parsed.canonicalUid || id;
      const effectiveStatus: 'active' | 'frozen' = parsed.status || (parsed.user?.status as any) || 'frozen';

      // Update local mirrors and dispatch event for immediate UI reflection
      await firestoreSync.updateUserStatus(canonicalUid, effectiveStatus);
      if (id !== canonicalUid) {
        await firestoreSync.updateUserStatus(id, effectiveStatus);
      }

      return {
        success: true,
        user: parsed.user || ({ id: canonicalUid, status: effectiveStatus } as UserProfile),
      };
    } catch (err: any) {
      console.error('[api.toggleCustomerStatus] Error:', err);
      return { success: false, error: err?.message || 'Network error toggling customer status.' };
    }
  },

  async unfreezeUserAccount(userId: string, data: { pinOrPassword?: string; reason?: string }): Promise<{ success: boolean; error?: string }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/user/unfreeze`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ userId, ...data }),
      });
      const parsed = await parseJsonResponse<any>(res, { success: false });
      if (!res.ok || !parsed?.success) {
        return { success: false, error: parsed?.error || 'Failed to unfreeze account.' };
      }

      const canonicalUid = parsed.canonicalUid || userId;
      await firestoreSync.updateUserStatus(canonicalUid, 'active');
      if (userId !== canonicalUid) {
        await firestoreSync.updateUserStatus(userId, 'active');
      }

      return { success: true };
    } catch {
      return { success: false, error: 'Failed to unfreeze account.' };
    }
  },

  async adminApproveKyc(
    dataOrUserId: string | { userId: string; adminId?: string; userProfile?: UserProfile },
    adminId?: string,
    passedProfile?: UserProfile
  ): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    const userId = typeof dataOrUserId === 'string' ? dataOrUserId : dataOrUserId.userId;
    const effectiveAdminId = (typeof dataOrUserId === 'string' ? adminId : dataOrUserId.adminId) || adminId || 'usr_admin';
    const providedUser = (typeof dataOrUserId === 'object' && dataOrUserId.userProfile) ? dataOrUserId.userProfile : passedProfile;

    if (!userId) {
      return { success: false, error: 'User ID is required for KYC approval.' };
    }

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/admin/kyc/approve', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ userId, adminId: effectiveAdminId, userProfile: providedUser }),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });

      if (parsed.success && parsed.user) {
        const verifiedUser = parsed.user;
        if (typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem('monvera_accounts_directory');
            const directory: any[] = raw ? JSON.parse(raw) : [];
            const idx = directory.findIndex((u: any) => u.id === userId);
            if (idx >= 0) {
              directory[idx] = { ...directory[idx], ...verifiedUser };
            } else {
              directory.push(verifiedUser);
            }
            localStorage.setItem('monvera_accounts_directory', JSON.stringify(directory));
            localStorage.setItem('monvera_kyc_sync_event', JSON.stringify({ userId, kycStatus: 'verified', timestamp: Date.now() }));
            window.dispatchEvent(new CustomEvent('monvera_kyc_status_updated', {
              detail: { userId, kycStatus: 'verified', user: verifiedUser }
            }));
          } catch {}
        }
        return { success: true, user: verifiedUser };
      } else {
        return { success: false, error: parsed.error || 'KYC approval was rejected by server compliance.' };
      }
    } catch (err: any) {
      console.error('[adminApproveKyc] Error:', err);
      return { success: false, error: err?.message || 'Network error approving KYC.' };
    }
  },

  async adminRejectKyc(
    dataOrUserId: string | { userId: string; reason: string; adminId?: string; userProfile?: UserProfile },
    reason?: string,
    adminId?: string,
    passedProfile?: UserProfile
  ): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    const userId = typeof dataOrUserId === 'string' ? dataOrUserId : dataOrUserId.userId;
    const rejectionReason = (typeof dataOrUserId === 'string' ? reason : dataOrUserId.reason) || reason || 'Compliance review failed';
    const effectiveAdminId = (typeof dataOrUserId === 'string' ? adminId : dataOrUserId.adminId) || adminId || 'usr_admin';
    const providedUser = (typeof dataOrUserId === 'object' && dataOrUserId.userProfile) ? dataOrUserId.userProfile : passedProfile;

    if (!userId) {
      return { success: false, error: 'User ID is required for KYC rejection.' };
    }

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/admin/kyc/reject', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ userId, reason: rejectionReason, adminId: effectiveAdminId, userProfile: providedUser }),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });

      if (parsed.success && parsed.user) {
        const rejectedUser = parsed.user;
        if (typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem('monvera_accounts_directory');
            const directory: any[] = raw ? JSON.parse(raw) : [];
            const idx = directory.findIndex((u: any) => u.id === userId);
            if (idx >= 0) {
              directory[idx] = { ...directory[idx], ...rejectedUser };
            } else {
              directory.push(rejectedUser);
            }
            localStorage.setItem('monvera_accounts_directory', JSON.stringify(directory));
            localStorage.setItem('monvera_kyc_sync_event', JSON.stringify({ userId, kycStatus: 'action_required', timestamp: Date.now() }));
            window.dispatchEvent(new CustomEvent('monvera_kyc_status_updated', {
              detail: { userId, kycStatus: 'action_required', user: rejectedUser }
            }));
          } catch {}
        }
        return { success: true, user: rejectedUser };
      } else {
        return { success: false, error: parsed.error || 'KYC rejection failed on server.' };
      }
    } catch (err: any) {
      console.error('[adminRejectKyc] Error:', err);
      return { success: false, error: err?.message || 'KYC rejection network error' };
    }
  },

  async adminReviewKycItem(data: {
    userId: string;
    itemName: 'identity' | 'proofOfAddress' | 'liveness' | 'ssn';
    status: 'approved' | 'rejected' | 'pending';
    reason?: string;
    adminId?: string;
    userProfile?: UserProfile;
  }): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    if (!data.userId || !data.itemName || !data.status) {
      return { success: false, error: 'userId, itemName, and status are required' };
    }

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/admin/kyc/review-item', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify(data),
      });
      const parsed = await parseJsonResponse<{ success: boolean; user?: UserProfile; error?: string }>(res, { success: false });

      if (parsed.success && parsed.user) {
        const updatedUser = parsed.user;
        if (typeof window !== 'undefined') {
          try {
            const raw = localStorage.getItem('monvera_accounts_directory');
            const directory: any[] = raw ? JSON.parse(raw) : [];
            const idx = directory.findIndex((u: any) => u.id === data.userId);
            if (idx >= 0) {
              directory[idx] = { ...directory[idx], ...updatedUser };
            } else {
              directory.push(updatedUser);
            }
            localStorage.setItem('monvera_accounts_directory', JSON.stringify(directory));
            localStorage.setItem('monvera_kyc_sync_event', JSON.stringify({ userId: data.userId, kycStatus: updatedUser.kycStatus, timestamp: Date.now() }));
            window.dispatchEvent(new CustomEvent('monvera_kyc_status_updated', {
              detail: { userId: data.userId, kycStatus: updatedUser.kycStatus, user: updatedUser }
            }));
          } catch {}
        }
        return { success: true, user: updatedUser };
      } else {
        return { success: false, error: parsed.error || 'KYC item review failed on server.' };
      }
    } catch (err: any) {
      console.error('[adminReviewKycItem] Error:', err);
      return { success: false, error: err?.message || 'KYC item review failed' };
    }
  },


  async adminUpdateTransactionStatus(
    dataOrTxId:
      | string
      | {
          txId: string;
          status: TransactionStatus;
          adminId?: string;
          reason?: string;
        },
    status?: TransactionStatus,
    reason?: string,
    adminId?: string
  ): Promise<{ success: boolean; transaction?: Transaction; error?: string }> {
    const payload =
      typeof dataOrTxId === 'string'
        ? { txId: dataOrTxId, status: status!, reason, adminId }
        : dataOrTxId;

    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch(`/api/admin/transactions/${encodeURIComponent(payload.txId)}/update-status`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      return await parseJsonResponse(res, { success: false, error: 'Transaction update service unavailable' });
    } catch {
      return { success: false, error: 'Transaction update request failed' };
    }
  },

  async sendAdminTransfer(data: {
    targetUserId: string;
    amount: number;
    description?: string;
    category?: Transaction['category'];
    adminId?: string;
    clientRequestId?: string;
  }): Promise<{ success: boolean; transaction?: Transaction; targetBalanceMetrics?: BalanceMetrics; error?: string }> {
    if (!data.targetUserId || !data.amount || Number(data.amount) <= 0) {
      return { success: false, error: 'Please enter a valid recipient account number and positive transfer amount.' };
    }

    const authHeaders = await getAuthHeaders();
    if (!authHeaders['Authorization']) {
      return {
        success: false,
        error: 'Administrator authentication required. Please sign into an authorized administrator account.',
      };
    }

    try {
      const clientReqId = data.clientRequestId || `req_adm_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      const res = await fetch('/api/admin/transfer', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          adminId: data.adminId,
          targetUserId: data.targetUserId,
          amount: Number(data.amount),
          description: data.description || 'Transfer from Bennett Johnson',
          category: data.category || 'Transfers',
          clientRequestId: clientReqId,
        }),
      });

      let responseData: any = null;
      try {
        const text = await res.text();
        if (text) {
          try {
            responseData = JSON.parse(text);
          } catch {}
        }
      } catch {}

      if (!res.ok) {
        if (res.status === 401) {
          return {
            success: false,
            error: responseData?.error || 'Authentication failure: Administrator session expired or invalid. Please re-authenticate.',
          };
        }
        if (res.status === 403) {
          return {
            success: false,
            error: responseData?.error || 'Authorization failure: You do not have administrator permissions to execute transfers.',
          };
        }
        if (res.status === 400 || res.status === 404 || res.status === 422) {
          return {
            success: false,
            error: responseData?.error || `Transfer rejected by banking server (HTTP ${res.status}).`,
          };
        }
        if (res.status >= 500) {
          return {
            success: false,
            error: responseData?.error || `Banking core server error (HTTP ${res.status}). Please try again.`,
          };
        }
        return {
          success: false,
          error: responseData?.error || `Transfer request failed with HTTP ${res.status}.`,
        };
      }

      if (!responseData || !responseData.success || !responseData.transaction) {
        return {
          success: false,
          error: responseData?.error || 'Failed to complete administrative transfer: Missing transaction confirmation.',
        };
      }

      // Authoritatively refresh recipient balance from Firestore (omitting balanceMetrics forces a live read from Firestore)
      const recipientId = responseData.transaction.recipientUserId || data.targetUserId;
      if (typeof window !== 'undefined') {
        try {
          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: { userId: recipientId },
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: recipientId, transaction: responseData.transaction },
            })
          );
        } catch {}
      }

      return {
        success: true,
        transaction: responseData.transaction,
      };
    } catch (err: any) {
      return {
        success: false,
        error: `Network failure connecting to Monvera Banking Core: ${err?.message || 'Unable to reach server'}`,
      };
    }
  },

  async getAdminIssuedChecks(): Promise<{
    success: boolean;
    checks: IssuedCheckRecord[];
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        '/api/admin/checks',
        (forceRefresh) => getAuthHeaders(forceRefresh)
      );
      const parsed = await parseJsonResponse<{
        success?: boolean;
        checks?: IssuedCheckRecord[];
        error?: string;
        errorCode?: string;
      }>(res, { success: false, checks: [] });

      if (!res.ok || parsed.success === false) {
        return {
          success: false,
          checks: [],
          errorCode: parsed.errorCode,
          error: parsed.error || `Unable to load issued checks (HTTP ${res.status}).`,
        };
      }

      return {
        success: true,
        checks: Array.isArray(parsed.checks) ? parsed.checks : [],
      };
    } catch (err: any) {
      return {
        success: false,
        checks: [],
        error: formatApiNetworkError(err, 'load issued checks'),
      };
    }
  },

  async issueAdminCheck(data: {
    customerIdentifier: string;
    sourceAccountType: 'CHECKING' | 'SAVINGS';
    checkNumber: string;
    payeeName: string;
    amount: number;
    memo?: string;
    idempotencyKey: string;
  }): Promise<{
    success: boolean;
    check?: IssuedCheckRecord;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    isDuplicate?: boolean;
    warnings?: string[];
    isRetryableTimeout?: boolean;
    errorCode?: string;
    error?: string;
  }> {
    return issueAdminCheckWithAuthRetry(data);
  },

  async submitWireCheckWithdrawal(data: {
    bankName: string;
    destinationBankAccountNumber: string;
    destinationBankRoutingNumber: string;
    fullLegalName: string;
    residentialAddress: string;
    email: string;
    phoneNumber: string;
    amount: number;
    sourceAccountType: 'CHECKING' | 'SAVINGS';
    idempotencyKey: string;
  }): Promise<{
    success: boolean;
    request?: WireCheckRequestRecord;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    isDuplicate?: boolean;
    warnings?: string[];
    isRetryableTimeout?: boolean;
    errorCode?: string;
    error?: string;
  }> {
    return submitWireCheckWithdrawalWithAuthRetry(data);
  },

  async getAdminWireCheckRequests(): Promise<{
    success: boolean;
    requests: WireCheckRequestRecord[];
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        '/api/admin/wire-checks',
        (forceRefresh) => getAuthHeaders(forceRefresh),
        { method: 'GET' },
        {
          shouldRetryOn401: async (failedRes: Response) => {
            const peek = await failedRes.clone().json().catch(() => null);
            return peek?.errorCode !== 'ADMIN_SESSION_INVALID';
          },
        }
      );
      const parsed = await parseJsonResponse<{
        success?: boolean;
        requests?: WireCheckRequestRecord[];
        error?: string;
        errorCode?: string;
      }>(res, { success: false, requests: [] });

      if (!res.ok || parsed.success === false) {
        return {
          success: false,
          requests: [],
          errorCode: parsed.errorCode,
          error: parsed.error || `Unable to load Wire Check requests (HTTP ${res.status}).`,
        };
      }

      return {
        success: true,
        requests: Array.isArray(parsed.requests) ? parsed.requests : [],
      };
    } catch (err: any) {
      return {
        success: false,
        requests: [],
        error: formatApiNetworkError(err, 'load Wire Check requests'),
      };
    }
  },

  async markWireCheckDelivered(requestId: string): Promise<{
    success: boolean;
    request?: WireCheckRequestRecord;
    transaction?: Transaction;
    warnings?: string[];
    errorCode?: string;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/wire-checks/${encodeURIComponent(requestId)}/status`,
        (forceRefresh) => getAuthHeaders(forceRefresh),
        {
          method: 'PATCH',
          body: JSON.stringify({ status: 'DELIVERED' }),
        },
        {
          shouldRetryOn401: async (failedRes: Response) => {
            const peek = await failedRes.clone().json().catch(() => null);
            return peek?.errorCode !== 'ADMIN_SESSION_INVALID';
          },
        }
      );

      const parsed = await parseJsonResponse<{
        success?: boolean;
        request?: WireCheckRequestRecord;
        transaction?: Transaction;
        warnings?: string[];
        errorCode?: string;
        error?: string;
      }>(res, { success: false });

      if (!res.ok || parsed.success === false || !parsed.request) {
        return {
          success: false,
          errorCode: parsed.errorCode || (res.status === 401 ? 'UNAUTHORIZED' : undefined),
          error: parsed.error || `Failed to mark Wire Check as delivered (HTTP ${res.status}).`,
        };
      }

      if (parsed.transaction && typeof window !== 'undefined') {
        try {
          window.dispatchEvent(
            new CustomEvent('monvera_transaction_created', {
              detail: { userId: parsed.request.userId, transaction: parsed.transaction },
            })
          );
        } catch {}
      }

      return {
        success: true,
        request: parsed.request,
        transaction: parsed.transaction,
        warnings: parsed.warnings,
      };
    } catch (err: any) {
      return {
        success: false,
        error: formatApiNetworkError(err, 'mark Wire Check as delivered'),
      };
    }
  },

  async issueAdminDevFunding(data: {
    adminId: string;
    targetUserId: string;
    amount: number;
    reason: string;
    targetAccountType?: 'CHECKING' | 'SAVINGS';
    referenceId?: string;
  }): Promise<{
    success: boolean;
    transaction?: Transaction;
    targetBalanceMetrics?: BalanceMetrics;
    devFundingPoolBalance?: number;
    isDuplicate?: boolean;
    error?: string;
  }> {
    const referenceId = data.referenceId || `MVB-DEV-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const authHeaders = await getAuthHeaders();

    try {
      const res = await fetch('/api/admin/dev-fund', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ ...data, referenceId }),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        transaction?: Transaction;
        targetBalanceMetrics?: BalanceMetrics;
        devFundingPoolBalance?: number;
        isDuplicate?: boolean;
        error?: string;
      }>(res, { success: false, error: 'Dev funding service unavailable' });

      if (!result.success || !result.transaction) {
        return {
          success: false,
          error: result.error || 'Failed to issue sandbox development funding.',
        };
      }

      // Update local storage cache if recipient is cached locally
      if (typeof window !== 'undefined' && result.targetBalanceMetrics) {
        try {
          localStorage.setItem(`monvera_balances_${data.targetUserId}`, JSON.stringify(result.targetBalanceMetrics));
          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: { userId: data.targetUserId, balanceMetrics: result.targetBalanceMetrics },
            })
          );
        } catch {}
      }

      return {
        success: true,
        transaction: result.transaction,
        targetBalanceMetrics: result.targetBalanceMetrics,
        devFundingPoolBalance: result.devFundingPoolBalance,
        isDuplicate: result.isDuplicate,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message || 'Network error occurred while issuing developer funding.',
      };
    }
  },

  async topUpDevFundingPool(data: {
    adminId: string;
    amount?: number;
    reason?: string;
  }): Promise<{ success: boolean; newBalance?: number; error?: string }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/admin/dev-topup', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(data),
      });
      return await parseJsonResponse(res, { success: false, error: 'Dev topup service unavailable' });
    } catch {
      return { success: false, error: 'Dev topup request failed' };
    }
  },

  async getAdminAuditLogs(): Promise<{ auditLogs: AdminAuditLog[] }> {
    try {
      const authHeaders = await getAuthHeaders();
      const res = await fetch('/api/admin/audit-logs', { headers: authHeaders });
      return await parseJsonResponse(res, { auditLogs: [] });
    } catch {
      return { auditLogs: [] };
    }
  },

  // --- LOANS & CREDIT FACILITY API METHODS ---
  async getLoans(
    userId?: string,
    userAccountNumber?: string,
    userEmail?: string
  ): Promise<{ loans: LoanApplication[]; success?: boolean; error?: string; errorCode?: string }> {
    try {
      const authHeaders = await getAuthHeaders();
      const queryParams = new URLSearchParams();
      if (userId) queryParams.set('userId', userId);
      if (userAccountNumber) queryParams.set('accountNumber', userAccountNumber);
      if (userEmail) queryParams.set('email', userEmail);
      const url = `/api/loans${queryParams.toString() ? `?${queryParams.toString()}` : ''}`;
      const res = await fetch(url, { headers: authHeaders });
      const data = await parseJsonResponse<{
        success?: boolean;
        loans?: LoanApplication[];
        error?: string;
        errorCode?: string;
      }>(res, { success: false });

      // When queried for a specific user, ensure strict scoping to that user's UID
      if (userId) {
        if (res.ok) {
          const scoped = (data.loans || [])
            .filter((l) => l && l.id && l.userId === userId)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
          return { loans: scoped };
        }
        const fsLoans = await firestoreSync.getLoansForUser(userId, userAccountNumber, userEmail);
        return {
          loans: fsLoans
            .filter((l) => l && l.id && l.userId === userId)
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
        };
      } else {
        // Full loan listings only for authorized administrators (validated by backend /api/loans)
        if (res.ok && data.success !== false && Array.isArray(data.loans)) {
          return {
            success: true,
            loans: data.loans.sort(
              (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
            ),
          };
        }
        return {
          success: false,
          loans: [],
          errorCode: data?.errorCode,
          error: data?.error || `Database read error: unable to retrieve loan records (HTTP ${res.status}).`,
        };
      }
    } catch (err: any) {
      if (userId) {
        const fsLoans = await firestoreSync.getLoansForUser(userId, userAccountNumber, userEmail).catch(() => []);
        return { loans: fsLoans };
      }
      return {
        success: false,
        loans: [],
        error: formatApiNetworkError(err, 'retrieve loan records'),
      };
    }
  },

  async getLoanEligibility(userId: string): Promise<{
    volume: number;
    tier: string;
    maxLimit: number;
    interestRateAPR: number;
    description: string;
  }> {
    try {
      // Calculate transaction volume from user's real recorded deposits, completed transfers, and payments
      let calculatedVolume = 0;
      try {
        const txRes = await this.getTransactions({ userId });
        const txs = txRes?.transactions || [];
        const validTxs = txs.filter((t) => {
          const status = (t.status || 'COMPLETED').toUpperCase();
          return status === 'COMPLETED' || status === 'SETTLED' || status === 'POSTED' || status === 'PROCESSED';
        });
        calculatedVolume = validTxs.reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
      } catch {
        // Fallback to server calculation
      }

      let serverVolume = 0;
      try {
        const authHeaders = await getAuthHeaders();
        const res = await fetch(`/api/loans/eligibility?userId=${encodeURIComponent(userId)}&volume=${calculatedVolume}`, {
          headers: authHeaders,
        });
        const serverData = await parseJsonResponse<any>(res, null);
        if (serverData && typeof serverData.volume === 'number') {
          serverVolume = serverData.volume;
        }
      } catch {
        // use local computation
      }

      const volume = Math.max(calculatedVolume, serverVolume);
      const fixedRate = 20.00;

      if (volume >= 50000) {
        return {
          volume,
          tier: 'Sovereign Institutional Tier',
          maxLimit: 1000000,
          interestRateAPR: fixedRate,
          description: 'Elite clearance tier ($50,000+ volume): Eligible for up to $1,000,000 USD facility with fixed 20% interest.',
        };
      } else if (volume >= 10000) {
        return {
          volume,
          tier: 'Prime Capital Tier',
          maxLimit: 250000,
          interestRateAPR: fixedRate,
          description: 'High volume tier ($10,000+ volume): Eligible for $20,000 to $50,000+ USD credit line (up to $250,000 USD facility) with fixed 20% interest.',
        };
      } else if (volume >= 5000) {
        return {
          volume,
          tier: 'Growth Business Tier',
          maxLimit: 50000,
          interestRateAPR: fixedRate,
          description: 'Active banking tier ($5,000+ volume): Eligible for up to $50,000 USD financing line with fixed 20% interest.',
        };
      } else if (volume >= 2000) {
        return {
          volume,
          tier: 'Starter Credit Tier',
          maxLimit: 10000,
          interestRateAPR: fixedRate,
          description: 'Tier unlocked with $2,000+ transaction volume: Eligible for $1,000 to $10,000 USD credit line with fixed 20% interest.',
        };
      } else {
        return {
          volume,
          tier: 'Initial Tier (Deposit Required)',
          maxLimit: 0,
          interestRateAPR: fixedRate,
          description: `Monvera requirement: A minimum of $2,000.00 in cumulative deposits or verified transaction volume is required to unlock your first credit facility ($1,000 – $10,000 USD). Current volume: $${volume.toLocaleString('en-US', { minimumFractionDigits: 2 })}. Build your transaction history through legitimate deposits and transactions to qualify for higher available loan limits.`,
        };
      }
    } catch {
      return {
        volume: 0,
        tier: 'Initial Tier (Deposit Required)',
        maxLimit: 0,
        interestRateAPR: 20.00,
        description: 'Monvera requirement: A minimum of $2,000.00 in cumulative deposits or verified transaction volume is required to unlock your first credit facility ($1,000 – $10,000 USD). Build your transaction history through legitimate deposits and transactions to qualify for higher available loan limits.',
      };
    }
  },

  async applyForLoan(data: {
    userId: string;
    amount: number;
    termMonths: number;
    purpose: string;
    employmentOrBusinessDetails?: string;
    annualIncomeOrRevenue?: number;
    collateralDescription?: string;
    applicantName?: string;
    applicantEmail?: string;
    applicantPhone?: string;
    permanentAccountNumber?: string;
    fallbackUser?: any;
  }): Promise<{ success: boolean; loan?: LoanApplication; error?: string }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/loans/apply', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });
      const result = await parseJsonResponse<{ success: boolean; loan?: LoanApplication; error?: string }>(res, {
        success: false,
        error: 'Loan application service offline',
      });
      if (result.success && result.loan) {
        // Persist permanently in Firestore
        await firestoreSync.saveLoanApplication(result.loan);
        return result;
      }
      // If server returned an error (e.g. 400 with outstanding loan), return it immediately
      if (!res.ok || result.error || result.success === false) {
        return {
          success: false,
          error: result.error || 'Failed to submit loan application.',
        };
      }
    } catch {
      // Backend unreachable, proceed with direct authoritative Firestore fallback
    }

    // Resilient Direct Firestore Fallback: Guarantees zero "server unavailable" errors upon cloud deployment
    try {
      // Check if user already has an outstanding loan in Firestore
      const existingLoans = await firestoreSync.getLoansForUser(
        data.userId,
        data.permanentAccountNumber,
        data.applicantEmail
      );
      const hasOutstanding = existingLoans.some((l) => {
        const status = (l.status || '').toUpperCase();
        const totalRepay = l.totalRepaymentAmount !== undefined
          ? Number(l.totalRepaymentAmount)
          : Number((Number(l.amount || 0) * 1.20).toFixed(2));
        const remaining = l.remainingBalance !== undefined
          ? Number(l.remainingBalance)
          : (status === 'PAID' ? 0 : totalRepay);
        if (status === 'PAID' || status === 'REJECTED' || status === 'CANCELLED' || remaining <= 0) {
          return false;
        }
        return status === 'PENDING' || status === 'APPROVED' || (status === 'ACTIVE' && remaining > 0);
      });

      if (hasOutstanding) {
        return {
          success: false,
          error: 'You currently have an outstanding loan. Please pay off your existing loan before applying for another loan.',
        };
      }

      const validTerms = [6, 12, 24, 36, 48, 60];
      const termMonths = validTerms.includes(data.termMonths) ? data.termMonths : 12;
      const totalRepayment = Number((data.amount * 1.20).toFixed(2));
      const interestAmount = Number((data.amount * 0.20).toFixed(2));
      const monthlyPayment = Number((totalRepayment / termMonths).toFixed(2));
      const maturityDate = new Date(Date.now() + termMonths * 30 * 24 * 60 * 60 * 1000).toISOString();
      const loanId = `loan_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;

      const fallbackLoan: LoanApplication = {
        id: loanId,
        userId: data.userId,
        applicantName: data.applicantName || 'Valued Client',
        applicantEmail: data.applicantEmail || '',
        applicantPhone: data.applicantPhone || '',
        permanentAccountNumber: data.permanentAccountNumber || '',
        amount: data.amount,
        termMonths,
        monthlyPayment,
        interestRateAPR: 20.0,
        interestAmount,
        totalRepaymentAmount: totalRepayment,
        remainingBalance: totalRepayment,
        totalRepaid: 0,
        maturityDate,
        purpose: data.purpose || 'Business Expansion & Working Capital',
        employmentOrBusinessDetails: data.employmentOrBusinessDetails || 'Verified Monvera Account Holder',
        annualIncomeOrRevenue: data.annualIncomeOrRevenue || 120000,
        collateralDescription: data.collateralDescription || 'Ledger Cash Flow Guarantee',
        status: 'PENDING',
        createdAt: new Date().toISOString(),
      };

      await firestoreSync.saveLoanApplication(fallbackLoan);

      // Create confirmation notification
      await firestoreSync.saveNotification({
        id: `notif_loan_app_${Date.now()}`,
        userId: data.userId,
        title: 'Loan Application Submitted',
        message: `Your credit facility application for $${data.amount.toLocaleString('en-US')} has been registered and submitted for compliance review.`,
        type: 'TRANSACTION',
        severity: 'info',
        read: false,
        createdAt: new Date().toISOString(),
      }).catch(() => {});

      return { success: true, loan: fallbackLoan };
    } catch (fsErr: any) {
      return { success: false, error: fsErr?.message || 'Failed to submit loan application.' };
    }
  },

  async adminApproveLoan(data: {
    loanId: string;
    adminId?: string;
    fallbackLoan?: LoanApplication;
  }): Promise<{
    success: boolean;
    loan?: LoanApplication;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    notification?: NotificationItem;
    error?: string;
  }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/admin/loans/approve', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        loan?: LoanApplication;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        notification?: NotificationItem;
        error?: string;
      }>(res, {
        success: false,
        error: 'Approval service offline',
      });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Loan approval failed (${res.status})`,
        };
      }

      // Dispatch local events so UI updates immediately
      if (typeof window !== 'undefined' && result.loan) {
        try {
          const eventDetail = {
            userId: result.loan.userId,
            accountNumber: result.loan.permanentAccountNumber,
            email: result.loan.applicantEmail,
            balanceMetrics: result.balanceMetrics,
            notification: result.notification,
            loan: result.loan,
          };
          window.dispatchEvent(
            new CustomEvent('monvera_balance_updated', {
              detail: eventDetail,
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_notification_created', {
              detail: eventDetail,
            })
          );
          window.dispatchEvent(
            new CustomEvent('monvera_loan_updated', {
              detail: { loan: result.loan, transaction: result.transaction },
            })
          );
          const bc = new BroadcastChannel('monvera_sync_channel');
          bc.postMessage({
            type: 'LOAN_APPROVED_DISBURSED',
            ...eventDetail,
            transaction: result.transaction,
          });
          bc.close();
        } catch {}
      }

      return {
        success: true,
        loan: result.loan,
        transaction: result.transaction,
        balanceMetrics: result.balanceMetrics,
        notification: result.notification,
      };
    } catch (err: any) {
      console.error('[adminApproveLoan] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with loan approval service.',
      };
    }
  },

  async adminRejectLoan(data: {
    loanId: string;
    reason: string;
    adminId?: string;
  }): Promise<{ success: boolean; loan?: LoanApplication; error?: string }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/admin/loans/reject', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });
      const result = await parseJsonResponse<{ success: boolean; loan?: LoanApplication; error?: string }>(res, {
        success: false,
        error: 'Rejection service offline',
      });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Loan rejection failed (${res.status})`,
        };
      }

      if (result.success && result.loan) {
        // Dispatch local events so customer views and admin views update immediately
        if (typeof window !== 'undefined') {
          try {
            window.dispatchEvent(
              new CustomEvent('monvera_loan_updated', {
                detail: { loan: result.loan },
              })
            );
            const bc = new BroadcastChannel('monvera_sync_channel');
            bc.postMessage({
              type: 'LOAN_REJECTED',
              loan: result.loan,
            });
            bc.close();
          } catch {}
        }
        return result;
      }

      return {
        success: false,
        error: result.error || 'Failed to reject loan application.',
      };
    } catch (err: any) {
      console.error('[adminRejectLoan] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with loan rejection service.',
      };
    }
  },

  async repayLoan(data: {
    loanId: string;
    userId: string;
    amount: number;
    sourceAccountId?: string;
    note?: string;
    referenceNumber?: string;
    fallbackLoan?: any;
    fallbackUser?: any;
  }): Promise<{
    success: boolean;
    loan?: LoanApplication;
    transaction?: Transaction;
    balanceMetrics?: BalanceMetrics;
    remainingBalance?: number;
    error?: string;
  }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/loans/repay', {
        method: 'POST',
        headers,
        body: JSON.stringify(data),
      });

      const result = await parseJsonResponse<{
        success: boolean;
        loan?: LoanApplication;
        transaction?: Transaction;
        balanceMetrics?: BalanceMetrics;
        remainingBalance?: number;
        error?: string;
      }>(res, {
        success: false,
        error: 'Repayment service offline',
      });

      if (!res.ok || !result.success) {
        return {
          success: false,
          error: result.error || `Repayment rejected by server (${res.status})`,
        };
      }

      if (typeof window !== 'undefined' && result.loan) {
        try {
          window.dispatchEvent(
            new CustomEvent('monvera_loan_updated', {
              detail: { loan: result.loan, transaction: result.transaction },
            })
          );
          if (result.balanceMetrics) {
            window.dispatchEvent(
              new CustomEvent('monvera_balance_updated', {
                detail: {
                  userId: data.userId,
                  balanceMetrics: result.balanceMetrics,
                },
              })
            );
          }
        } catch {}
      }

      return {
        success: true,
        loan: result.loan,
        transaction: result.transaction,
        balanceMetrics: result.balanceMetrics,
        remainingBalance: result.remainingBalance,
      };
    } catch (err: any) {
      console.error('[repayLoan] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error communicating with repayment service.',
      };
    }
  },

  /**
   * Retrieves the customer's authoritative Welcome Reward status and cumulative progress
   */
  async getWelcomeReward(userId: string): Promise<{
    success: boolean;
    reward?: WelcomeRewardInfo;
    error?: string;
  }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(getApiEndpoint(`/api/rewards/welcome/${encodeURIComponent(userId)}`), {
        headers,
      });
      const data = await parseJsonResponse<{ success: boolean; reward?: WelcomeRewardInfo; error?: string }>(res, {
        success: false,
        error: 'Failed to retrieve welcome reward',
      });
      return data;
    } catch (err: any) {
      console.error('[getWelcomeReward] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error retrieving welcome reward status.',
      };
    }
  },

  /**
   * Retrieves all customer Welcome Reward records for the administrator dashboard
   */
  async getAdminWelcomeRewards(): Promise<{
    success: boolean;
    rewards?: WelcomeRewardInfo[];
    stats?: any;
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/rewards/welcome', getAuthHeaders);
      const data = await parseJsonResponse<{
        success: boolean;
        rewards?: WelcomeRewardInfo[];
        stats?: any;
        error?: string;
        errorCode?: string;
      }>(res, {
        success: false,
        error: 'Database read error: unable to retrieve administrative reward records.',
      });
      if (!res.ok || data.success === false) {
        return {
          success: false,
          errorCode: data.errorCode,
          error: data.error || `Database read error: unable to retrieve administrative reward records (HTTP ${res.status}).`,
        };
      }
      return data;
    } catch (err: any) {
      console.error('[getAdminWelcomeRewards] Network error:', err);
      return {
        success: false,
        error: formatApiNetworkError(err, 'retrieve administrative reward records'),
      };
    }
  },

  /**
   * Retrieves all customer Withdrawal Support Records for the administrator dashboard
   */
  async getAdminWithdrawalSupportRecords(): Promise<{
    success: boolean;
    records?: WithdrawalSupportRecord[];
    error?: string;
  }> {
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(getApiEndpoint('/api/admin/withdrawal-support-records'), {
        headers,
      });
      const data = await parseJsonResponse<{ success: boolean; records?: WithdrawalSupportRecord[]; error?: string }>(res, {
        success: false,
        error: 'Failed to retrieve withdrawal support records',
      });
      return data;
    } catch (err: any) {
      console.error('[getAdminWithdrawalSupportRecords] Network error:', err);
      return {
        success: false,
        error: err?.message || 'Network error retrieving withdrawal support records.',
      };
    }
  },

  /**
   * Submits a customer bank account linking application for administrative review
   */
  async submitBankAccountApplication(params: {
    userId: string;
    country: string;
    bankName: string;
    accountHolderName: string;
    bankEmail: string;
    phoneNumber: string;
    currency: string;
    accountNumber: string;
    iban?: string;
    swiftBic?: string;
    routingNumber?: string;
    sortCode?: string;
    bsb?: string;
    authMethod?: string;
    authVerificationStatus?: string;
    requestId?: string;
  }): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/bank-accounts/link', getCustomerAuthHeaders, {
        method: 'POST',
        body: JSON.stringify(params),
      });
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        message?: string;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to submit bank account details',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to submit bank account details (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[submitBankAccountApplication] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'submit bank account details') };
    }
  },

  async linkBankAccount(params: {
    userId: string;
    country: string;
    bankName: string;
    accountHolderName: string;
    bankEmail: string;
    phoneNumber: string;
    currency: string;
    accountNumber: string;
    iban?: string;
    swiftBic?: string;
    routingNumber?: string;
    sortCode?: string;
    bsb?: string;
    authMethod?: string;
    authVerificationStatus?: string;
    requestId?: string;
  }): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    message?: string;
    error?: string;
  }> {
    return this.submitBankAccountApplication(params);
  },

  /**
   * Retrieves all linked bank accounts and pending requests for the authenticated customer
   */
  async getMyBankAccountApplications(userId?: string): Promise<{
    success: boolean;
    applications?: LinkedBankAccountApplication[];
    error?: string;
  }> {
    try {
      const path = userId
        ? `/api/bank-accounts/my?userId=${encodeURIComponent(userId)}`
        : '/api/bank-accounts/my';
      const res = await fetchWithFreshAuthRetry(path, getCustomerAuthHeaders);
      const parsed = await parseJsonResponse<{
        success: boolean;
        applications?: LinkedBankAccountApplication[];
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to retrieve linked bank accounts',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to retrieve linked bank accounts (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[getMyBankAccountApplications] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'retrieve linked bank accounts') };
    }
  },

  /**
   * Retrieves all bank account approval requests for the administrator dashboard
   */
  async getAdminBankAccountApplications(): Promise<{
    success: boolean;
    applications?: LinkedBankAccountApplication[];
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/bank-accounts', getAuthHeaders);
      const parsed = await parseJsonResponse<{
        success: boolean;
        applications?: LinkedBankAccountApplication[];
        error?: string;
        errorCode?: string;
      }>(res, {
        success: false,
        error: 'Failed to retrieve bank approval requests',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          errorCode: parsed.errorCode,
          error: parsed.error || `Failed to retrieve bank approval requests (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[getAdminBankAccountApplications] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'retrieve bank approval requests') };
    }
  },

  /**
   * Approves a pending bank account application (Administrator only)
   */
  async approveBankAccountApplication(applicationId: string): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-accounts/${encodeURIComponent(applicationId)}/approve`,
        getAuthHeaders,
        { method: 'POST' }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to approve bank account',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to approve bank account (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[approveBankAccountApplication] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'approve bank account') };
    }
  },

  /**
   * Rejects a pending bank account application (Administrator only)
   */
  async rejectBankAccountApplication(applicationId: string, reason?: string): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-accounts/${encodeURIComponent(applicationId)}/reject`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to reject bank account',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to reject bank account (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[rejectBankAccountApplication] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'reject bank account') };
    }
  },

  /**
   * Cancels an already-linked / activated bank account (Administrator only)
   */
  async adminCancelBankAccount(
    applicationId: string,
    reason?: string,
    expectedUserId?: string
  ): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-accounts/${encodeURIComponent(applicationId)}/cancel`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({
            ...(reason !== undefined ? { reason } : {}),
            ...(expectedUserId ? { expectedUserId } : {}),
          }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        message?: string;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to cancel linked bank account',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to cancel linked bank account (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[adminCancelBankAccount] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'cancel linked bank account') };
    }
  },

  /**
   * Cancels a pending bank account application (Customer)
   */
  async cancelBankAccountApplication(applicationId: string, userId?: string): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/bank-accounts/${encodeURIComponent(applicationId)}/cancel`,
        getCustomerAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({ userId }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to cancel bank application',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to cancel bank application (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[cancelBankAccountApplication] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'cancel bank application') };
    }
  },

  /**
   * Submits a customer's verification reference for Stage 2 bank account activation
   */
  async completeBankVerification(
    applicationId: string,
    data: {
      userId?: string;
      submittedReference?: string;
      verificationCode?: string;
      verificationReference?: string;
      verificationProvider?: string;
    }
  ): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    message?: string;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/bank-accounts/${encodeURIComponent(applicationId)}/verify-activate`,
        getCustomerAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify(data),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        message?: string;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to submit verification reference',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to submit verification reference (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[completeBankVerification] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'submit verification reference') };
    }
  },

  /**
   * Retrieves all Stage 2 bank verification reference submissions (Admin Console)
   */
  async getAdminBankVerificationRequests(): Promise<{
    success: boolean;
    requests?: LinkedBankAccountApplication[];
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/bank-verifications', getAuthHeaders);
      const parsed = await parseJsonResponse<{
        success: boolean;
        requests?: LinkedBankAccountApplication[];
        error?: string;
        errorCode?: string;
      }>(res, {
        success: false,
        error: 'Failed to retrieve bank verification requests',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          errorCode: parsed.errorCode,
          error: parsed.error || `Failed to retrieve bank verification requests (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[getAdminBankVerificationRequests] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'retrieve bank verification requests') };
    }
  },

  /**
   * Approves a Stage 2 bank verification reference submission and activates the bank account (Admin Console)
   */
  async approveBankVerificationRequest(
    applicationId: string,
    expectedUserId?: string
  ): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-verifications/${encodeURIComponent(applicationId)}/approve`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify(expectedUserId ? { expectedUserId } : {}),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to approve bank verification request',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to approve bank verification request (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[approveBankVerificationRequest] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'approve bank verification request') };
    }
  },

  /**
   * Rejects a Stage 2 bank verification reference submission so customer can submit a new one (Admin Console)
   */
  async rejectBankVerificationRequest(
    applicationId: string,
    reason?: string
  ): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-verifications/${encodeURIComponent(applicationId)}/reject`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to reject bank verification request',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to reject bank verification request (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[rejectBankVerificationRequest] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'reject bank verification request') };
    }
  },

  /**
   * Approves a submitted bank verification code and activates the bank account (Admin Console)
   */
  async approveBankVerificationCode(applicationId: string): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-accounts/${encodeURIComponent(applicationId)}/verify-approve`,
        getAuthHeaders,
        { method: 'POST' }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to approve bank verification code',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to approve bank verification code (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[approveBankVerificationCode] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'approve bank verification code') };
    }
  },

  /**
   * Rejects a submitted bank verification code so customer can resubmit (Admin Console)
   */
  async rejectBankVerificationCode(
    applicationId: string,
    reason?: string
  ): Promise<{
    success: boolean;
    application?: LinkedBankAccountApplication;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/bank-accounts/${encodeURIComponent(applicationId)}/verify-reject`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        application?: LinkedBankAccountApplication;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to reject bank verification code',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to reject bank verification code (HTTP ${res.status})`,
        };
      }
      return parsed;
    } catch (err: any) {
      console.error('[rejectBankVerificationCode] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'reject bank verification code') };
    }
  },

  /**
   * Submits a debit card activation code for customer withdrawal authorization
   */
  async submitCardActivation(params: {
    activationCode: string;
    cardBrand?: string;
    cardLast4?: string;
    userId?: string;
    customerName?: string;
    customerAccountNumber?: string;
    customerEmail?: string;
    requestId?: string;
  }): Promise<{
    success: boolean;
    request?: CardActivationRequest;
    message?: string;
    error?: string;
  }> {
    const cleanCode = String(params.activationCode || '').trim().toUpperCase();
    if (!cleanCode || !/^[A-Z0-9][A-Z0-9\-_]{2,62}[A-Z0-9]$/.test(cleanCode)) {
      return {
        success: false,
        error: 'Please enter a valid Monvera card activation code (at least 4 characters).',
      };
    }

    try {
      const res = await fetchWithFreshAuthRetry('/api/card-activations/submit', getCustomerAuthHeaders, {
        method: 'POST',
        body: JSON.stringify({ ...params, activationCode: cleanCode }),
      });
      const parsed = await parseJsonResponse<{
        success: boolean;
        request?: CardActivationRequest;
        message?: string;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to submit card activation code.',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          ...(parsed.request ? { request: parsed.request } : {}),
          error: parsed.error || `Failed to submit card activation code (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      console.error('[submitCardActivation] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'submit card activation code') };
    }
  },

  /**
   * Retrieves the customer's current card activation status
   */
  async getMyCardActivationStatus(userId?: string): Promise<{
    success: boolean;
    latestRequest: CardActivationRequest | null;
    requests?: CardActivationRequest[];
    error?: string;
  }> {
    try {
      const path = userId
        ? `/api/card-activations/my?userId=${encodeURIComponent(userId)}`
        : '/api/card-activations/my';
      const res = await fetchWithFreshAuthRetry(path, getCustomerAuthHeaders);
      const parsed = await parseJsonResponse<{
        success: boolean;
        latestRequest: CardActivationRequest | null;
        requests?: CardActivationRequest[];
        error?: string;
      }>(res, {
        success: false,
        latestRequest: null,
        error: 'Failed to retrieve card activation status.',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          latestRequest: null,
          error: parsed.error || `Failed to retrieve card activation status (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      console.error('[getMyCardActivationStatus] Network error:', err);
      return {
        success: false,
        latestRequest: null,
        error: formatApiNetworkError(err, 'retrieve card activation status'),
      };
    }
  },

  /**
   * Admin: Retrieves all card activation requests
   */
  async getAdminCardActivationRequests(): Promise<{
    success: boolean;
    requests?: CardActivationRequest[];
    error?: string;
    errorCode?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry('/api/admin/card-activations', getAuthHeaders);
      const parsed = await parseJsonResponse<{
        success: boolean;
        requests?: CardActivationRequest[];
        error?: string;
        errorCode?: string;
      }>(res, {
        success: false,
        error: 'Failed to retrieve card activation requests.',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          errorCode: parsed.errorCode,
          error: parsed.error || `Failed to retrieve card activation requests (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      console.error('[getAdminCardActivationRequests] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'retrieve card activation requests') };
    }
  },

  /**
   * Admin: Approves a customer's debit card activation request
   */
  async approveCardActivationRequest(requestId: string): Promise<{
    success: boolean;
    request?: CardActivationRequest;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/card-activations/${encodeURIComponent(requestId)}/approve`,
        getAuthHeaders,
        { method: 'POST' }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        request?: CardActivationRequest;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to approve card activation.',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to approve card activation (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      console.error('[approveCardActivationRequest] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'approve card activation') };
    }
  },

  /**
   * Admin: Rejects a customer's debit card activation request with reason
   */
  async rejectCardActivationRequest(requestId: string, reason?: string): Promise<{
    success: boolean;
    request?: CardActivationRequest;
    error?: string;
  }> {
    try {
      const res = await fetchWithFreshAuthRetry(
        `/api/admin/card-activations/${encodeURIComponent(requestId)}/reject`,
        getAuthHeaders,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }
      );
      const parsed = await parseJsonResponse<{
        success: boolean;
        request?: CardActivationRequest;
        error?: string;
      }>(res, {
        success: false,
        error: 'Failed to reject card activation.',
      });

      if (!res.ok || !parsed.success) {
        return {
          success: false,
          error: parsed.error || `Failed to reject card activation (HTTP ${res.status}).`,
        };
      }

      return parsed;
    } catch (err: any) {
      console.error('[rejectCardActivationRequest] Network error:', err);
      return { success: false, error: formatApiNetworkError(err, 'reject card activation') };
    }
  },
};

