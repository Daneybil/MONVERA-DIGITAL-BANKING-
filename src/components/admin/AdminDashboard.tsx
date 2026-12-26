import React, { useState, useEffect, useRef } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { useAuth } from '../../context/AuthContext';
import { api, getAdminSessionToken } from '../../services/api';
import { grantApi } from '../../services/grantApi';
import { auth } from '../../services/firebase';
import { firestoreSync, isNonExistentAccount } from '../../services/firestoreSync';
import {
  UserProfile,
  UserStatus,
  KycStatus,
  Transaction,
  AdminAuditLog,
  AdminSystemOverview,
  TransactionStatus,
  LoanApplication,
} from '../../types';
import {
  Shield,
  Coins,
  Users,
  Layers,
  Activity,
  ArrowRight,
  ArrowLeft,
  Plus,
  Lock,
  Unlock,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Search,
  Zap,
  Building,
  ArrowDownLeft,
  ArrowUpRight,
  ShieldCheck,
  Bell,
  FileText,
  Clock,
  Sparkles,
  MessageSquare,
  Home,
  Send,
  Banknote,
  Webhook,
  Gift,
  CreditCard,
  Landmark,
  KeyRound,
  Award,
} from 'lucide-react';
import { AdminOverviewView } from './AdminOverviewView';
import { AdminCustomersView } from './AdminCustomersView';
import { AdminKycView } from './AdminKycView';
import { AdminSupportView } from './AdminSupportView';
import { AdminTransactionsView } from './AdminTransactionsView';
import { AdminDepositsView } from './AdminDepositsView';
import { AdminRewardsView } from './AdminRewardsView';
import { AdminWithdrawalsView } from './AdminWithdrawalsView';
import { AdminWithdrawalSupportRecordsView } from './AdminWithdrawalSupportRecordsView';
import { AdminBankAccountRequestsView } from './AdminBankAccountRequestsView';
import { AdminBankVerificationRequestsView } from './AdminBankVerificationRequestsView';
import { AdminCardActivationsView } from './AdminCardActivationsView';
import { AdminTransfersView } from './AdminTransfersView';
import { AdminIssuedChecksView } from './AdminIssuedChecksView';
import { AdminWireChecksView } from './AdminWireChecksView';
import { AdminDemoFundsView } from './AdminDemoFundsView';
import { AdminNotificationsView } from './AdminNotificationsView';
import { AdminAuditLogView } from './AdminAuditLogView';
import { AdminLoansView } from './AdminLoansView';
import { AdminGrantApplicationsView } from './AdminGrantApplicationsView';
import { AdminWebhooksView } from './AdminWebhooksView';
import { AdminCustomerDetailsModal } from './AdminCustomerDetailsModal';
import { AdminLoginForm } from './AdminLoginForm';

const isBalanceFieldPresent = (val: unknown): boolean =>
  val !== undefined && val !== null && !(typeof val === 'string' && val.trim() === '');

const parseValidatedBalanceCents = (
  raw: unknown,
  label: string
): { cents: number; error?: undefined } | { cents?: undefined; error: string } => {
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    return { error: `Customer ${label} balance data is invalid.` };
  }
  const num = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(num) || num < 0) {
    return { error: `Customer ${label} balance is invalid or negative.` };
  }
  const cents = Math.round(num * 100);
  if (cents < 0 || Math.abs(num * 100 - cents) > 1e-4) {
    return { error: `Customer ${label} balance has invalid monetary precision.` };
  }
  return { cents };
};

const resolveSubAccountEntryCents = (
  accountsList: any[],
  targetType: 'CHECKING' | 'SAVINGS' | 'INVESTMENT',
  label: string
): { found: boolean; cents: number; code?: undefined; error?: undefined } | { found?: undefined; cents?: undefined; code: string; error: string } => {
  const matches = accountsList.filter(
    (a) => String(a?.type || '').trim().toUpperCase() === targetType
  );
  if (matches.length === 0) return { found: false, cents: 0 };
  if (matches.length > 1) {
    return {
      code: 'AMBIGUOUS_ACCOUNT_BALANCE',
      error: `Multiple ${label} entries exist in accounts[] without an authoritative top-level balance.`,
    };
  }
  const entry = matches[0];
  const hasBal = isBalanceFieldPresent(entry?.balance);
  const hasAvail = isBalanceFieldPresent(entry?.availableBalance);
  if (!hasBal && !hasAvail) {
    return {
      code: 'INVALID_ACCOUNT_BALANCE',
      error: `${label} sub-account entry is missing a valid balance value.`,
    };
  }
  const balParsed = hasBal ? parseValidatedBalanceCents(entry.balance, `${label} sub-account`) : null;
  if (balParsed && balParsed.error) {
    return { code: 'INVALID_ACCOUNT_BALANCE', error: balParsed.error };
  }
  const availParsed = hasAvail
    ? parseValidatedBalanceCents(entry.availableBalance, `${label} sub-account availableBalance`)
    : null;
  if (availParsed && availParsed.error) {
    return { code: 'INVALID_ACCOUNT_BALANCE', error: availParsed.error };
  }
  if (balParsed && availParsed && balParsed.cents !== availParsed.cents) {
    return {
      code: 'AMBIGUOUS_ACCOUNT_BALANCE',
      error: `${label} sub-account balance and availableBalance disagree without an authoritative top-level balance.`,
    };
  }
  return {
    found: true,
    cents: balParsed ? (balParsed.cents as number) : availParsed ? (availParsed.cents as number) : 0,
  };
};

export function resolveAdminCustomerBalancePreview(incomingMetrics?: any): any {
  if (!incomingMetrics) {
    return {
      checkingBalance: 0,
      savingsBalance: 0,
      authoritativeCheckingBalance: 0,
      authoritativeSavingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 0,
      availableBalance: 0,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [],
      balanceResolutionError: null,
      balanceResolutionErrorCode: null,
    };
  }

  if (incomingMetrics.balanceResolutionError) {
    return {
      ...incomingMetrics,
      checkingBalance: null,
      savingsBalance: null,
      authoritativeCheckingBalance: null,
      authoritativeSavingsBalance: null,
      investedBalance: null,
      accruedEarnings: null,
      totalBalance: null,
      availableBalance: null,
      pendingBalance: null,
      loanBalance: null,
      accounts: Array.isArray(incomingMetrics.accounts) ? incomingMetrics.accounts : [],
      balanceResolutionError: incomingMetrics.balanceResolutionError,
      balanceResolutionErrorCode: incomingMetrics.balanceResolutionErrorCode || 'INVALID_ACCOUNT_BALANCE',
    };
  }

  if (incomingMetrics.accounts !== undefined && !Array.isArray(incomingMetrics.accounts)) {
    return {
      ...incomingMetrics,
      checkingBalance: null,
      savingsBalance: null,
      authoritativeCheckingBalance: null,
      authoritativeSavingsBalance: null,
      investedBalance: null,
      accruedEarnings: null,
      totalBalance: null,
      availableBalance: null,
      pendingBalance: null,
      loanBalance: null,
      accounts: [],
      balanceResolutionError: 'Customer accounts[] record is malformed.',
      balanceResolutionErrorCode: 'INVALID_ACCOUNT_BALANCE',
    };
  }

  const accountsList = Array.isArray(incomingMetrics.accounts) ? incomingMetrics.accounts : [];
  const failSafe = (error: string, code: string) => ({
    ...incomingMetrics,
    checkingBalance: null,
    savingsBalance: null,
    authoritativeCheckingBalance: null,
    authoritativeSavingsBalance: null,
    investedBalance: null,
    accruedEarnings: null,
    totalBalance: null,
    availableBalance: null,
    pendingBalance: null,
    loanBalance: null,
    accounts: accountsList,
    balanceResolutionError: error,
    balanceResolutionErrorCode: code,
  });

  // 1. Checking resolution: authoritativeCheckingBalance -> checkingBalance -> accounts[] CHECKING -> availableBalance (only if accounts[] empty)
  let checkingCents = 0;
  let hasChecking = false;
  const rawChecking = isBalanceFieldPresent(incomingMetrics.authoritativeCheckingBalance)
    ? incomingMetrics.authoritativeCheckingBalance
    : incomingMetrics.checkingBalance;
  if (isBalanceFieldPresent(rawChecking)) {
    const parsed = parseValidatedBalanceCents(rawChecking, 'Checking');
    if (parsed.error) return failSafe(parsed.error, 'INVALID_ACCOUNT_BALANCE');
    checkingCents = parsed.cents as number;
    hasChecking = true;
  } else {
    const subChk = resolveSubAccountEntryCents(accountsList, 'CHECKING', 'Checking');
    if (subChk.error) return failSafe(subChk.error, subChk.code || 'INVALID_ACCOUNT_BALANCE');
    if (subChk.found) {
      checkingCents = subChk.cents as number;
      hasChecking = true;
    } else if (accountsList.length === 0 && isBalanceFieldPresent(incomingMetrics.availableBalance)) {
      const parsedAvail = parseValidatedBalanceCents(incomingMetrics.availableBalance, 'Checking available');
      if (parsedAvail.error) return failSafe(parsedAvail.error, 'INVALID_ACCOUNT_BALANCE');
      checkingCents = parsedAvail.cents as number;
      hasChecking = true;
    }
  }

  // 2. Savings resolution: authoritativeSavingsBalance -> savingsBalance -> savings -> accounts[] SAVINGS
  let savingsCents = 0;
  let hasSavings = false;
  const rawSavings = isBalanceFieldPresent(incomingMetrics.authoritativeSavingsBalance)
    ? incomingMetrics.authoritativeSavingsBalance
    : isBalanceFieldPresent(incomingMetrics.savingsBalance)
      ? incomingMetrics.savingsBalance
      : incomingMetrics.savings;
  if (isBalanceFieldPresent(rawSavings)) {
    const parsed = parseValidatedBalanceCents(rawSavings, 'Savings');
    if (parsed.error) return failSafe(parsed.error, 'INVALID_ACCOUNT_BALANCE');
    savingsCents = parsed.cents as number;
    hasSavings = true;
  } else {
    const subSav = resolveSubAccountEntryCents(accountsList, 'SAVINGS', 'Savings');
    if (subSav.error) return failSafe(subSav.error, subSav.code || 'INVALID_ACCOUNT_BALANCE');
    if (subSav.found) {
      savingsCents = subSav.cents as number;
      hasSavings = true;
    }
  }

  // 3. Invested & Accrued
  let investedCents = 0;
  const rawInvested = isBalanceFieldPresent(incomingMetrics.investedBalance)
    ? incomingMetrics.investedBalance
    : incomingMetrics.investmentBalance;
  if (isBalanceFieldPresent(rawInvested)) {
    const parsed = parseValidatedBalanceCents(rawInvested, 'Invested');
    if (parsed.error) return failSafe(parsed.error, 'INVALID_ACCOUNT_BALANCE');
    investedCents = parsed.cents as number;
  } else {
    const subInv = resolveSubAccountEntryCents(accountsList, 'INVESTMENT', 'Investment');
    if (subInv.error) return failSafe(subInv.error, subInv.code || 'INVALID_ACCOUNT_BALANCE');
    if (subInv.found) investedCents = subInv.cents as number;
  }

  let accruedCents = 0;
  if (isBalanceFieldPresent(incomingMetrics.accruedEarnings)) {
    const parsed = parseValidatedBalanceCents(incomingMetrics.accruedEarnings, 'Accrued earnings');
    if (parsed.error) return failSafe(parsed.error, 'INVALID_ACCOUNT_BALANCE');
    accruedCents = parsed.cents as number;
  }

  const fromCentsLocal = (c: number) => Number((c / 100).toFixed(2));
  const checking = fromCentsLocal(checkingCents);
  const savings = fromCentsLocal(savingsCents);
  const invested = fromCentsLocal(investedCents);
  const accrued = fromCentsLocal(accruedCents);

  let total = fromCentsLocal(checkingCents + savingsCents + investedCents + accruedCents);
  if (isBalanceFieldPresent(incomingMetrics.totalBalance)) {
    const parsedTotal = parseValidatedBalanceCents(incomingMetrics.totalBalance, 'Total');
    if (parsedTotal.error) return failSafe(parsedTotal.error, 'INVALID_ACCOUNT_BALANCE');
    total = fromCentsLocal(parsedTotal.cents as number);
  }

  let available = checking;
  if (isBalanceFieldPresent(incomingMetrics.availableBalance)) {
    const parsedAvail = parseValidatedBalanceCents(incomingMetrics.availableBalance, 'Available');
    if (parsedAvail.error) return failSafe(parsedAvail.error, 'INVALID_ACCOUNT_BALANCE');
    available = fromCentsLocal(parsedAvail.cents as number);
  }

  let pending = 0;
  if (isBalanceFieldPresent(incomingMetrics.pendingBalance)) {
    const parsedPending = parseValidatedBalanceCents(incomingMetrics.pendingBalance, 'Pending');
    if (parsedPending.error) return failSafe(parsedPending.error, 'INVALID_ACCOUNT_BALANCE');
    pending = fromCentsLocal(parsedPending.cents as number);
  }

  let loanBal = 0;
  if (isBalanceFieldPresent(incomingMetrics.loanBalance)) {
    const parsedLoan = parseValidatedBalanceCents(incomingMetrics.loanBalance, 'Loan');
    if (parsedLoan.error) return failSafe(parsedLoan.error, 'INVALID_ACCOUNT_BALANCE');
    loanBal = fromCentsLocal(parsedLoan.cents as number);
  }

  return {
    ...incomingMetrics,
    checkingBalance: checking,
    savingsBalance: savings,
    authoritativeCheckingBalance: checking,
    authoritativeSavingsBalance: savings,
    hasAuthoritativeChecking:
      typeof incomingMetrics.hasAuthoritativeChecking === 'boolean'
        ? incomingMetrics.hasAuthoritativeChecking
        : hasChecking,
    hasAuthoritativeSavings:
      typeof incomingMetrics.hasAuthoritativeSavings === 'boolean'
        ? incomingMetrics.hasAuthoritativeSavings
        : hasSavings,
    investedBalance: invested,
    accruedEarnings: accrued,
    totalBalance: total,
    availableBalance: available,
    pendingBalance: pending,
    loanBalance: loanBal,
    accounts: accountsList,
    balanceResolutionError: null,
    balanceResolutionErrorCode: null,
  };
}

export const AdminDashboard: React.FC = () => {
  const { currentUser, isLoading: isAuthLoading, balanceMetrics: currentAuthBalanceMetrics, refreshBalance, refreshNotifications, setCurrentView, openModal, updateUser } = useAuth();

  const [activeTab, setActiveTab] = useState<string>('overview');
  const [metrics, setMetrics] = useState<AdminSystemOverview | null>(null);
  const [customers, setCustomers] = useState<(UserProfile & { balanceMetrics?: any })[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [supportTickets, setSupportTickets] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<AdminAuditLog[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<(UserProfile & { balanceMetrics?: any }) | null>(null);
  const [pendingLiveChatsCount, setPendingLiveChatsCount] = useState<number>(0);
  const [adminChatMessages, setAdminChatMessages] = useState<any[]>([]);
  const [adminLoans, setAdminLoans] = useState<LoanApplication[]>([]);
  const [pendingCardActivationsCount, setPendingCardActivationsCount] = useState<number>(0);
  const [pendingBankAppsCount, setPendingBankAppsCount] = useState<number>(0);
  const [pendingBankVerificationsCount, setPendingBankVerificationsCount] = useState<number>(0);
  const [pendingGrantsCount, setPendingGrantsCount] = useState<number>(0);
  const [cardActivationsLoadError, setCardActivationsLoadError] = useState<string | null>(null);
  const [bankAppsLoadError, setBankAppsLoadError] = useState<string | null>(null);
  const [bankVerificationsLoadError, setBankVerificationsLoadError] = useState<string | null>(null);
  const [overviewLoadError, setOverviewLoadError] = useState<string | null>(null);
  const [customersLoadError, setCustomersLoadError] = useState<string | null>(null);
  const [transactionsLoadError, setTransactionsLoadError] = useState<string | null>(null);
  const [loansLoadError, setLoansLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [lastRefreshed, setLastRefreshed] = useState<Date>(new Date());
  const [firebaseUid, setFirebaseUid] = useState<string | null>(() => auth?.currentUser?.uid || null);
  const [isAuthInitialized, setIsAuthInitialized] = useState<boolean>(() => !auth);
  const [isServerAdminVerified, setIsServerAdminVerified] = useState<boolean | null>(null);
  const [verificationStatus, setVerificationStatus] = useState<'checking' | 'verified' | 'denied' | 'error'>('checking');
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [sessionReauthNotice, setSessionReauthNotice] = useState<string | null>(null);
  const [verifyAttempt, setVerifyAttempt] = useState<number>(0);
  const verifiedUidRef = useRef<string | null>(null);
  const lastCheckedKeyRef = useRef<string | null>(null);
  const badgePollInFlightRef = useRef<boolean>(false);
  const lastBadgeSyncAtRef = useRef<number>(0);

  // Reactively track Firebase Auth user UID across sign-in, reload, and sign-out
  useEffect(() => {
    if (!auth) {
      setIsAuthInitialized(true);
      return;
    }
    const unsubscribe = onAuthStateChanged(auth, (fbUser) => {
      const nextUid = fbUser?.uid || null;
      setFirebaseUid(nextUid);
      setIsAuthInitialized(true);
      if (!nextUid) {
        verifiedUidRef.current = null;
        setIsServerAdminVerified(false);
        setVerificationStatus('denied');
        setVerificationError(null);
      }
    });
    return () => unsubscribe();
  }, []);

  // Strict Administrator Authentication Gate: Requires verified backend administrator session
  const isTestingAuthBypass = false;
  const isAdmin = isTestingAuthBypass || Boolean(
    currentUser &&
    firebaseUid &&
    isServerAdminVerified === true &&
    verificationStatus === 'verified'
  );

  useEffect(() => {
    let isMounted = true;
    async function verifyAdminSession() {
      // Wait for AuthContext initial hydration or active login hydration to finish before evaluating
      if (isAuthLoading) {
        if (isMounted && !verifiedUidRef.current && verificationStatus !== 'denied') {
          setVerificationStatus('checking');
        }
        return;
      }

      if (!firebaseUid) {
        if (isMounted) {
          verifiedUidRef.current = null;
          setIsServerAdminVerified(false);
          setVerificationStatus('denied');
          setVerificationError(null);
        }
        return;
      }

      const checkKey = `${firebaseUid}:${getAdminSessionToken() || ''}:${verifyAttempt}`;

      // Avoid redundant backend verification if current UID is already verified and this is not a manual retry
      if (
        verifyAttempt === 0 &&
        verifiedUidRef.current === firebaseUid &&
        isServerAdminVerified === true &&
        verificationStatus === 'verified'
      ) {
        return;
      }

      // Avoid re-verifying the exact same denied non-admin session when isAuthLoading toggles after a failed login attempt
      if (
        verifyAttempt === 0 &&
        verificationStatus === 'denied' &&
        lastCheckedKeyRef.current === checkKey
      ) {
        return;
      }

      if (isMounted && verifiedUidRef.current !== firebaseUid) {
        setVerificationStatus('checking');
        setVerificationError(null);
      }

      lastCheckedKeyRef.current = checkKey;
      // Never bypass server verification with client-side role claims
      const check = await api.verifyAdminSession({ forceRefresh: verifyAttempt > 0 });
      if (!isMounted) return;

      if (check.isAdmin) {
        verifiedUidRef.current = firebaseUid;
        setIsServerAdminVerified(true);
        setVerificationStatus('verified');
        setVerificationError(null);
        setSessionReauthNotice(null);
        if (currentUser && currentUser.role !== 'admin') {
          updateUser({ ...currentUser, role: 'admin' }, { skipFirestoreSync: true });
        }
      } else if (check.recoverable) {
        // Temporary network/server failure: NEVER silently downgrade an already-verified administrator,
        // and NEVER mark unverified sessions as authorized or convert them into a customer.
        if (verifiedUidRef.current === firebaseUid && isServerAdminVerified === true) {
          return;
        }
        setIsServerAdminVerified(false);
        setVerificationStatus('error');
        setVerificationError(
          check.error || 'Unable to verify administrator session due to a temporary server or network issue.'
        );
      } else {
        verifiedUidRef.current = null;
        setIsServerAdminVerified(false);
        setVerificationStatus('denied');
        setVerificationError(null);
        if (check.errorCode === 'ADMIN_SESSION_INVALID') {
          setSessionReauthNotice(
            check.sessionExpired
              ? 'Your 8-hour executive administrator session has expired. Please re-authenticate with your administrator password to continue.'
              : 'Your Firebase identity is recognized, but an active executive administrator session is required. Please sign in to continue.'
          );
        } else {
          setSessionReauthNotice(null);
        }
      }
    }
    verifyAdminSession();
    return () => {
      isMounted = false;
    };
  }, [firebaseUid, currentUser?.id, isAuthLoading, verifyAttempt]);

  // Helper to merge Firestore users and server customers seamlessly without duplicate accounts
  const mergeCustomers = (
    firestoreUsers: (UserProfile & { balanceMetrics?: any })[],
    serverUsers: (UserProfile & { balanceMetrics?: any })[],
    loggedInUser?: UserProfile | null
  ): (UserProfile & { balanceMetrics?: any })[] => {
    const userMap = new Map<string, UserProfile & { balanceMetrics?: any }>();
    const seenAccountNums = new Set<string>();

    const frozenRaw = typeof window !== 'undefined' ? localStorage.getItem('monvera_frozen_accounts') : null;
    const frozenIds = new Set<string>(frozenRaw ? JSON.parse(frozenRaw) : []);

    // Ensure customer balances mirror the exact authoritative Stage 7 checking/savings resolution
    const resolveCustomerBalances = (
      _userId: string,
      _accNum?: string,
      incomingMetrics?: any
    ): any => {
      return resolveAdminCustomerBalancePreview(incomingMetrics);
    };

    const firestoreCustomerIds = new Set<string>();

    const registerCustomer = (u: UserProfile & { balanceMetrics?: any }, source: 'firestore' | 'local' | 'auth' | 'server') => {
      if (!u || !u.id) return;
      // Admin is executive staff; customers table displays banking clients
      if (u.id === 'usr_admin' || u.role === 'super_admin') return;
      if (isNonExistentAccount(u)) return;

      if (source === 'firestore') {
        firestoreCustomerIds.add(u.id);
      }

      const emailKey = (u.email || '').toLowerCase().trim();
      const accKey = (u.permanentAccountNumber || '').replace(/[-\s]/g, '');
      const shouldBeFrozen = frozenIds.has(u.id) || (emailKey && frozenIds.has(emailKey)) || u.status === 'frozen';
      if (shouldBeFrozen) {
        u.status = 'frozen';
      }

      // Check if already in map by ID
      if (userMap.has(u.id)) {
        const existing = userMap.get(u.id)!;
        const isExistingFirestore = firestoreCustomerIds.has(u.id);
        const isIncomingFirestore = source === 'firestore';

        // Authoritative KYC resolution: Firestore is the single source of truth (KYC FIX #1, #2)
        let effectiveKycStatus: KycStatus = 'unverified';
        if (isIncomingFirestore) {
          effectiveKycStatus = u.kycStatus || 'unverified';
        } else if (isExistingFirestore) {
          effectiveKycStatus = existing.kycStatus || 'unverified';
        } else if (existing.kycStatus === 'verified' || u.kycStatus === 'verified') {
          effectiveKycStatus = 'verified';
        } else {
          effectiveKycStatus = u.kycStatus || existing.kycStatus || 'unverified';
        }

        const authoritative = isExistingFirestore ? existing : (isIncomingFirestore ? u : null);
        const secondary = isExistingFirestore ? u : (isIncomingFirestore ? existing : null);

        // Precedence: Authoritative Firestore record takes absolute precedence over local or server memory
        const base = secondary || existing;
        const top = authoritative || u;

        const mergedObj = {
          ...base,
          ...top,
          status: ((shouldBeFrozen || existing.status === 'frozen' || u.status === 'frozen') ? 'frozen' : (top.status || base.status || 'active')) as UserStatus,
          kycStatus: effectiveKycStatus,
          kycVerifiedAt: (effectiveKycStatus === 'verified')
            ? (top.kycVerifiedAt || base.kycVerifiedAt || new Date().toISOString())
            : (top.kycVerifiedAt || base.kycVerifiedAt),
          kycFullName: top.kycFullName || base.kycFullName || `${top.firstName || base.firstName || ''} ${top.lastName || base.lastName || ''}`.trim(),
          kycFirstName: top.kycFirstName || base.kycFirstName || top.firstName || base.firstName,
          kycLastName: top.kycLastName || base.kycLastName || top.lastName || base.lastName,
          firstName: top.firstName || base.firstName,
          lastName: top.lastName || base.lastName,
          fullName: top.fullName || base.fullName || `${top.firstName || base.firstName || ''} ${top.lastName || base.lastName || ''}`.trim(),
          kycDocumentImage: top.kycDocumentImage || base.kycDocumentImage,
          kycDocumentBackImage: top.kycDocumentBackImage || base.kycDocumentBackImage,
          kycProofOfAddressImage: top.kycProofOfAddressImage || base.kycProofOfAddressImage,
          kycLiveSelfieImage: top.kycLiveSelfieImage || base.kycLiveSelfieImage,
          kycSsn: top.kycSsn || base.kycSsn,
          kycSsnImage: top.kycSsnImage || base.kycSsnImage,
          kycDocumentNumber: top.kycDocumentNumber || base.kycDocumentNumber,
          kycDocumentType: top.kycDocumentType || base.kycDocumentType,
          kycItemReviews: top.kycItemReviews || base.kycItemReviews,
          kycRejectionReason: top.kycRejectionReason !== undefined ? top.kycRejectionReason : base.kycRejectionReason,
          balanceMetrics: resolveCustomerBalances(u.id, accKey, top.balanceMetrics || base.balanceMetrics),
        };
        userMap.set(u.id, mergedObj);
        return;
      }

      // Check if already in map by unique permanent account number (if non-default)
      if (accKey && accKey !== '1000000000' && accKey !== '1000000001' && seenAccountNums.has(accKey)) {
        for (const [id, ex] of userMap.entries()) {
          const exAcc = (ex.permanentAccountNumber || '').replace(/[-\s]/g, '');
          if (exAcc && exAcc === accKey) {
            const isExFirestore = firestoreCustomerIds.has(id);
            const resolvedKyc = (isExFirestore ? ex.kycStatus : (ex.kycStatus === 'verified' || u.kycStatus === 'verified' ? 'verified' : (u.kycStatus || ex.kycStatus || 'unverified'))) as KycStatus;
            const topAcc = isExFirestore ? ex : u;
            const baseAcc = isExFirestore ? u : ex;
            userMap.set(id, {
              ...baseAcc,
              ...topAcc,
              kycStatus: resolvedKyc,
              kycVerifiedAt: resolvedKyc === 'verified' ? (ex.kycVerifiedAt || u.kycVerifiedAt) : undefined,
              kycSubmittedAt: topAcc.kycSubmittedAt || baseAcc.kycSubmittedAt,
              kycFullName: topAcc.kycFullName || baseAcc.kycFullName,
              kycFirstName: topAcc.kycFirstName || baseAcc.kycFirstName,
              kycLastName: topAcc.kycLastName || baseAcc.kycLastName,
              firstName: topAcc.firstName || baseAcc.firstName,
              lastName: topAcc.lastName || baseAcc.lastName,
              fullName: topAcc.fullName || baseAcc.fullName,
              kycStreetAddress: topAcc.kycStreetAddress || baseAcc.kycStreetAddress || topAcc.streetAddress || baseAcc.streetAddress,
              streetAddress: topAcc.streetAddress || topAcc.kycStreetAddress || baseAcc.streetAddress || baseAcc.kycStreetAddress,
              address: topAcc.streetAddress || topAcc.kycStreetAddress || baseAcc.streetAddress || baseAcc.kycStreetAddress,
              kycDateOfBirth: topAcc.kycDateOfBirth || baseAcc.kycDateOfBirth,
              dateOfBirth: topAcc.dateOfBirth || baseAcc.dateOfBirth || topAcc.kycDateOfBirth || baseAcc.kycDateOfBirth,
              kycCountry: topAcc.kycCountry || baseAcc.kycCountry,
              country: topAcc.country || baseAcc.country || topAcc.kycCountry || baseAcc.kycCountry,
              kycPhone: topAcc.kycPhone || baseAcc.kycPhone,
              phone: topAcc.phone || baseAcc.phone || topAcc.kycPhone || baseAcc.kycPhone,
              kycDocumentType: topAcc.kycDocumentType || baseAcc.kycDocumentType,
              kycDocumentNumber: topAcc.kycDocumentNumber || baseAcc.kycDocumentNumber,
              kycProofOfAddressType: topAcc.kycProofOfAddressType || baseAcc.kycProofOfAddressType,
              kycDocumentImage: u.kycDocumentImage || ex.kycDocumentImage,
              kycDocumentBackImage: u.kycDocumentBackImage || ex.kycDocumentBackImage,
              kycProofOfAddressImage: u.kycProofOfAddressImage || ex.kycProofOfAddressImage,
              kycLiveSelfieImage: u.kycLiveSelfieImage || ex.kycLiveSelfieImage,
              kycSsn: u.kycSsn || ex.kycSsn,
              kycSsnImage: u.kycSsnImage || ex.kycSsnImage,
              balanceMetrics: resolveCustomerBalances(id, accKey, topAcc.balanceMetrics || baseAcc.balanceMetrics),
            });
            return;
          }
        }
      }


      // Add as distinct customer account (never deduplicate by email so all registered accounts are visible)
      u.balanceMetrics = resolveCustomerBalances(u.id, accKey, u.balanceMetrics);
      userMap.set(u.id, u);
      if (accKey) seenAccountNums.add(accKey);
      // NOTE: No stale write-backs to Firestore from merge process (KYC FIX #2)
    };

    // 1. First add real users from Firestore (authoritative cloud database)
    for (const fsUser of firestoreUsers) {
      if (!isNonExistentAccount(fsUser)) {
        registerCustomer(fsUser, 'firestore');
      }
    }

    // 2. Read local persistent accounts directory from localStorage (only verified real accounts)
    try {
      const localDirRaw = typeof window !== 'undefined' ? localStorage.getItem('monvera_accounts_directory') : null;
      if (localDirRaw) {
        const localList: UserProfile[] = JSON.parse(localDirRaw);
        for (const lu of localList) {
          if (!isNonExistentAccount(lu)) {
            registerCustomer(lu, 'local');
          }
        }
      }
    } catch {}

    // 3. Include currently logged-in user if available and is a customer
    if (loggedInUser && loggedInUser.id && loggedInUser.id !== 'usr_admin' && loggedInUser.role !== 'super_admin') {
      registerCustomer(
        {
          ...loggedInUser,
          balanceMetrics: currentAuthBalanceMetrics || (loggedInUser as any).balanceMetrics,
        },
        'auth'
      );
    }

    // 4. Include server users if any
    for (const sUser of serverUsers) {
      registerCustomer(sUser, 'server');
    }

    return Array.from(userMap.values());
  };

  const loadAllAdminData = async () => {
    setIsLoading(true);
    lastBadgeSyncAtRef.current = Date.now();
    try {
      const [overviewRes, custRes, txRes, logsRes, loansRes, cardActRes, bankAppsRes, bankVerifsRes, grantsRes] = await Promise.all([
        api.getAdminOverview().catch((err: any) => ({
          success: false as const,
          error: err?.message || 'Network error retrieving platform overview metrics.',
        })),
        api.getAdminCustomers().catch((err: any) => ({
          success: false,
          customers: undefined,
          error: err?.message || 'Network error retrieving customer directory.',
        })),
        api.getTransactions().catch((err: any) => ({
          success: false,
          transactions: [],
          error: err?.message || 'Network error retrieving platform transactions.',
        })),
        api.getAdminAuditLogs().catch(() => ({ auditLogs: [] })),
        api.getLoans().catch((err: any) => ({
          success: false,
          loans: [],
          error: err?.message || 'Network error retrieving loan records.',
        })),
        api.getAdminCardActivationRequests().catch((err: any) => ({
          success: false,
          requests: [],
          error: err?.message || 'Network error retrieving card activation requests.',
        })),
        api.getAdminBankAccountApplications().catch((err: any) => ({
          success: false,
          applications: [],
          error: err?.message || 'Network error retrieving bank approval requests.',
        })),
        api.getAdminBankVerificationRequests().catch((err: any) => ({
          success: false,
          requests: [],
          error: err?.message || 'Network error retrieving bank verification requests.',
        })),
        grantApi.getAdminGrantApplications().catch(() => ({
          success: false as const,
          applications: [],
          summary: null,
        })),
      ]);

      let mergedCustomers: (UserProfile & { balanceMetrics?: any })[] = customers;
      if (custRes?.success && Array.isArray(custRes.customers)) {
        mergedCustomers = mergeCustomers([], custRes.customers, currentUser);
        setCustomers(mergedCustomers);
        setCustomersLoadError(null);
      } else {
        setCustomersLoadError(custRes?.error || 'Unable to load customer directory from database.');
      }

      if (loansRes?.success !== false && Array.isArray(loansRes?.loans)) {
        setAdminLoans(loansRes.loans);
        setLoansLoadError(null);
      } else {
        setLoansLoadError(loansRes?.error || 'Unable to load loan records from database.');
      }

      if (cardActRes?.success && Array.isArray(cardActRes.requests)) {
        const pendingActivations = cardActRes.requests.filter((r) => r.status === 'PENDING').length;
        setPendingCardActivationsCount(pendingActivations);
        setCardActivationsLoadError(null);
      } else {
        setCardActivationsLoadError(cardActRes?.error || 'Unable to load debit card activation requests.');
      }

      if (bankAppsRes?.success && Array.isArray(bankAppsRes.applications)) {
        const pendingBankApps = bankAppsRes.applications.filter(
          (a: any) => a.status === 'pending'
        ).length;
        setPendingBankAppsCount(pendingBankApps);
        setBankAppsLoadError(null);
      } else {
        setBankAppsLoadError(bankAppsRes?.error || 'Unable to load bank account approval requests.');
      }

      if (bankVerifsRes?.success && Array.isArray(bankVerifsRes.requests)) {
        const pendingBankVerifs = bankVerifsRes.requests.filter((a: any) => {
          if (
            a.status === 'activated' ||
            a.status === 'cancelled' ||
            a.activationStatus === 'ACTIVATED' ||
            a.activationStatus === 'CANCELLED'
          ) {
            return false;
          }
          const codeStatus = String(a.verificationCodeStatus || '').trim().toUpperCase();
          if (codeStatus === 'APPROVED' || codeStatus === 'REJECTED' || a.activationStatus === 'REJECTED') {
            return false;
          }
          return codeStatus === 'PENDING' || Boolean(a.verificationReference || a.verificationCode);
        }).length;
        setPendingBankVerificationsCount(pendingBankVerifs);
        setBankVerificationsLoadError(null);
      } else {
        setBankVerificationsLoadError(bankVerifsRes?.error || 'Unable to load bank verification requests.');
      }

      if (grantsRes?.success && grantsRes?.summary) {
        setPendingGrantsCount(
          (grantsRes.summary.pendingReview ?? 0) + (grantsRes.summary.underReview ?? 0)
        );
      }

      if (overviewRes && overviewRes.success) {
        const hasAuthoritativeCustomers = Boolean(custRes?.success && Array.isArray(custRes.customers));
        const totalUserDeposits = hasAuthoritativeCustomers
          ? mergedCustomers.reduce((acc, c) => acc + (c.balanceMetrics?.totalBalance || 0), 0)
          : 0;
        setMetrics({
          ...overviewRes,
          totalCustomers: hasAuthoritativeCustomers && mergedCustomers.length > 0
            ? mergedCustomers.length
            : overviewRes.totalCustomers,
          activeAccounts: hasAuthoritativeCustomers && mergedCustomers.length > 0
            ? (overviewRes.activeAccounts || mergedCustomers.length * 2)
            : overviewRes.activeAccounts,
          totalPlatformDeposits: hasAuthoritativeCustomers && totalUserDeposits > 0
            ? totalUserDeposits
            : overviewRes.totalPlatformDeposits,
        });
        setOverviewLoadError(null);
      } else {
        setOverviewLoadError(
          (overviewRes && !overviewRes.success ? overviewRes.error : null) ||
          'Unable to load platform overview metrics from database.'
        );
      }

      if (txRes?.success !== false && Array.isArray(txRes?.transactions)) {
        setTransactions(txRes.transactions);
        setTransactionsLoadError(null);
      } else {
        setTransactionsLoadError(txRes?.error || 'Unable to load platform transactions from database.');
      }

      if (logsRes?.auditLogs) setAuditLogs(logsRes.auditLogs);
      lastBadgeSyncAtRef.current = Date.now();
      setLastRefreshed(new Date());
    } catch (err) {
      console.error('Failed to load admin data:', err);
    } finally {
      setIsLoading(false);
    }
  };

  // Load admin data & attach admin listeners ONLY after verified administrator authorization
  useEffect(() => {
    if (!isAdmin) return;

    loadAllAdminData();

    // Event-driven customer updates without redundant N+1 client-side users+accounts Firestore scan
    const handleAdminBalanceUpdate = (e: any) => {
      const detail = e?.detail;
      if (!detail?.userId || !detail?.balanceMetrics) return;
      setCustomers((prev) =>
        prev.map((c) => (c.id === detail.userId ? { ...c, balanceMetrics: detail.balanceMetrics } : c))
      );
    };
    const handleAdminStatusUpdate = (e: any) => {
      const detail = e?.detail;
      if (!detail?.userId || !detail?.status) return;
      setCustomers((prev) =>
        prev.map((c) => (c.id === detail.userId ? { ...c, status: detail.status } : c))
      );
    };
    const handleAdminKycUpdate = (e: any) => {
      const detail = e?.detail;
      if (!detail?.userId) return;
      setCustomers((prev) =>
        prev.map((c) =>
          c.id === detail.userId
            ? { ...c, ...(detail.user || {}), kycStatus: detail.kycStatus || detail.user?.kycStatus || c.kycStatus }
            : c
        )
      );
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_balance_updated', handleAdminBalanceUpdate);
      window.addEventListener('monvera_user_status_changed', handleAdminStatusUpdate);
      window.addEventListener('monvera_kyc_status_updated', handleAdminKycUpdate);
    }

    // Subscribe to Support Tickets
    const unsubscribeTickets = firestoreSync.subscribeToSupportTickets((liveTickets) => {
      if (liveTickets) {
        setSupportTickets(liveTickets);
      }
    });

    // Subscribe to Live Customer Chat Messages (alerts admin when any customer sends a message)
    const unsubscribeChats = firestoreSync.subscribeToAllChatMessages((liveMessages) => {
      if (liveMessages) {
        setAdminChatMessages(liveMessages);
        const unrepliedCustomerMsgs = liveMessages.filter(
          (m) => m.sender === 'user' && m.status !== 'read'
        );
        const uniquePendingUsers = new Set(unrepliedCustomerMsgs.map((m) => m.userId));
        setPendingLiveChatsCount(uniquePendingUsers.size);
      }
    });

    // Subscribe to Loans (alerts admin with a blinking notification when loans arrive)
    const unsubscribeLoans = firestoreSync.subscribeToLoans((liveLoans) => {
      if (liveLoans) {
        setAdminLoans(liveLoans);
      }
    });

    // Background polling every 30s (and throttled on tab visibility/focus) to keep bank & card badges current
    const refreshApprovalBadges = async (isTriggeredByFocus = false) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (badgePollInFlightRef.current) {
        return;
      }
      const now = Date.now();
      if (isTriggeredByFocus && now - lastBadgeSyncAtRef.current < 10000) {
        return;
      }

      badgePollInFlightRef.current = true;
      try {
        const [cardActRes, bankAppsRes, bankVerifsRes, grantsRes] = await Promise.all([
          api.getAdminCardActivationRequests().catch((err: any) => ({
            success: false,
            requests: [],
            error: err?.message || 'Network error retrieving card activation requests.',
          })),
          api.getAdminBankAccountApplications().catch((err: any) => ({
            success: false,
            applications: [],
            error: err?.message || 'Network error retrieving bank approval requests.',
          })),
          api.getAdminBankVerificationRequests().catch((err: any) => ({
            success: false,
            requests: [],
            error: err?.message || 'Network error retrieving bank verification requests.',
          })),
          grantApi.getAdminGrantApplications().catch(() => ({
            success: false as const,
            applications: [],
            summary: null,
          })),
        ]);

        if (cardActRes?.success && Array.isArray(cardActRes.requests)) {
          setPendingCardActivationsCount(cardActRes.requests.filter((r) => r.status === 'PENDING').length);
          setCardActivationsLoadError(null);
        } else {
          setCardActivationsLoadError(cardActRes?.error || 'Unable to load debit card activation requests.');
        }

        if (bankAppsRes?.success && Array.isArray(bankAppsRes.applications)) {
          setPendingBankAppsCount(
            bankAppsRes.applications.filter((a: any) => a.status === 'pending').length
          );
          setBankAppsLoadError(null);
        } else {
          setBankAppsLoadError(bankAppsRes?.error || 'Unable to load bank account approval requests.');
        }

        if (bankVerifsRes?.success && Array.isArray(bankVerifsRes.requests)) {
          setPendingBankVerificationsCount(
            bankVerifsRes.requests.filter((a: any) => {
              if (
                a.status === 'activated' ||
                a.status === 'cancelled' ||
                a.activationStatus === 'ACTIVATED' ||
                a.activationStatus === 'CANCELLED'
              ) {
                return false;
              }
              const codeStatus = String(a.verificationCodeStatus || '').trim().toUpperCase();
              if (codeStatus === 'APPROVED' || codeStatus === 'REJECTED' || a.activationStatus === 'REJECTED') {
                return false;
              }
              return codeStatus === 'PENDING' || Boolean(a.verificationReference || a.verificationCode);
            }).length
          );
          setBankVerificationsLoadError(null);
        } else {
          setBankVerificationsLoadError(bankVerifsRes?.error || 'Unable to load bank verification requests.');
        }

        if (grantsRes?.success && grantsRes?.summary) {
          setPendingGrantsCount(
            (grantsRes.summary.pendingReview ?? 0) + (grantsRes.summary.underReview ?? 0)
          );
        }
        lastBadgeSyncAtRef.current = Date.now();
      } catch (err: any) {
        console.warn('[AdminDashboard] Badge polling error:', err);
      } finally {
        badgePollInFlightRef.current = false;
      }
    };

    const badgePollInterval = window.setInterval(() => {
      refreshApprovalBadges(false);
    }, 30000);
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        refreshApprovalBadges(true);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleVisibilityOrFocus);
      document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    }

    return () => {
      window.clearInterval(badgePollInterval);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleVisibilityOrFocus);
        document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
        window.removeEventListener('monvera_balance_updated', handleAdminBalanceUpdate);
        window.removeEventListener('monvera_user_status_changed', handleAdminStatusUpdate);
        window.removeEventListener('monvera_kyc_status_updated', handleAdminKycUpdate);
      }
      if (unsubscribeTickets) unsubscribeTickets();
      if (unsubscribeChats) unsubscribeChats();
      if (unsubscribeLoans) unsubscribeLoans();
    };
  }, [isAdmin]);

  const handleToggleFreezeUser = async (userId: string, reason: string) => {
    try {
      const existing = customers.find((c) => c.id === userId);
      const nextStatus = existing?.status === 'frozen' ? 'active' : 'frozen';

      // Immediate optimistic update in state
      setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, status: nextStatus } : c)));
      if (selectedCustomer?.id === userId) {
        setSelectedCustomer((prev) => (prev ? { ...prev, status: nextStatus } : null));
      }

      const res = await api.toggleCustomerStatus(userId, {
        adminId: currentUser?.id,
        reason: reason || 'Administrative compliance audit',
        targetStatus: nextStatus,
      });
      if (res.success) {
        await loadAllAdminData();
        await refreshNotifications();
      }
    } catch (err) {
      console.error('Error toggling customer freeze status:', err);
    }
  };

  const handleApproveKyc = async (userId: string, passedCustomer?: UserProfile & { balanceMetrics?: any }) => {
    const existingCust = passedCustomer || customers.find((c) => c.id === userId);
    const now = new Date().toISOString();

    // 1. Instant optimistic UI update (0ms lag for Admin)
    const effectiveStatus = existingCust?.status === 'frozen' ? 'frozen' : (existingCust?.status || 'active');
    const optimisticVerified = existingCust
      ? {
          ...existingCust,
          kycStatus: 'verified' as const,
          status: effectiveStatus as UserStatus,
          dailyTransactionLimit: 1000000,
          kycVerifiedAt: now,
          kycRejectionReason: '',
          kycItemReviews: {
            identity: { status: 'approved' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin' },
            proofOfAddress: { status: 'approved' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin' },
            liveness: { status: 'approved' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin' },
            ...(existingCust.kycSsn
              ? { ssn: { status: 'approved' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin' } }
              : {}),
          },
        }
      : null;

    if (optimisticVerified) {
      setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, ...optimisticVerified } : c)));
      if (selectedCustomer?.id === userId) {
        setSelectedCustomer((prev) => (prev ? { ...prev, ...optimisticVerified } : null));
      }
    }

    // 2. If the approved user happens to be the currently active session, update currentUser immediately
    if (currentUser?.id === userId && optimisticVerified) {
      updateUser({
        ...currentUser,
        kycStatus: 'verified',
        status: effectiveStatus,
        dailyTransactionLimit: 1000000,
        kycVerifiedAt: now,
        kycRejectionReason: '',
      });
    }

    try {
      // 3. Authoritative approval via API service (persists directly to Firestore and verifies the write)
      const res = await api.adminApproveKyc(
        { userId, adminId: currentUser?.id || 'usr_admin', userProfile: (existingCust || optimisticVerified) as any }
      );
      if (res.success && res.user) {
        if (currentUser?.id === userId) {
          updateUser(res.user);
        }
        setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, ...res.user } : c)));
        if (selectedCustomer?.id === userId) {
          setSelectedCustomer((prev) => (prev ? { ...prev, ...res.user } : null));
        }
      } else {
        console.error('[AdminDashboard] KYC approval failed:', res.error);
        // Rollback optimistic update on failure
        if (existingCust) {
          setCustomers((prev) => prev.map((c) => (c.id === userId ? existingCust : c)));
          if (selectedCustomer?.id === userId) {
            setSelectedCustomer(existingCust);
          }
          if (currentUser?.id === userId) {
            updateUser(existingCust);
          }
        }
      }
      if (currentUser?.id === userId) {
        refreshNotifications().catch(() => {});
      }
    } catch (err) {
      console.error('Error approving KYC:', err);
      if (existingCust) {
        setCustomers((prev) => prev.map((c) => (c.id === userId ? existingCust : c)));
        if (selectedCustomer?.id === userId) {
          setSelectedCustomer(existingCust);
        }
        if (currentUser?.id === userId) {
          updateUser(existingCust);
        }
      }
    }
  };

  const handleRejectKyc = async (userId: string, reason: string, passedCustomer?: UserProfile & { balanceMetrics?: any }) => {
    const existingCust = passedCustomer || customers.find((c) => c.id === userId);
    const now = new Date().toISOString();

    const optimisticRejected = existingCust
      ? {
          ...existingCust,
          kycStatus: 'action_required' as const,
          kycRejectionReason: reason,
          dailyTransactionLimit: 25000,
          kycItemReviews: {
            identity: { status: 'rejected' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin', reason },
            proofOfAddress: { status: 'rejected' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin', reason },
            liveness: { status: 'rejected' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin', reason },
            ...(existingCust.kycSsn
              ? { ssn: { status: 'rejected' as const, reviewedAt: now, reviewedBy: currentUser?.id || 'usr_admin', reason } }
              : {}),
          },
        }
      : null;

    if (optimisticRejected) {
      setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, ...optimisticRejected } : c)));
      if (selectedCustomer?.id === userId) {
        setSelectedCustomer((prev) => (prev ? { ...prev, ...optimisticRejected } : null));
      }
    }

    if (currentUser?.id === userId && optimisticRejected) {
      updateUser({
        ...currentUser,
        kycStatus: 'action_required',
        kycRejectionReason: reason,
        dailyTransactionLimit: 25000,
      });
    }

    try {
      const res = await api.adminRejectKyc(
        { userId, reason, adminId: currentUser?.id || 'usr_admin', userProfile: (existingCust || optimisticRejected) as any }
      );
      if (res.success && res.user) {
        if (currentUser?.id === userId) {
          updateUser(res.user);
        }
        setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, ...res.user } : c)));
        if (selectedCustomer?.id === userId) {
          setSelectedCustomer((prev) => (prev ? { ...prev, ...res.user } : null));
        }
      } else {
        console.error('[AdminDashboard] KYC rejection failed:', res.error);
        if (existingCust) {
          setCustomers((prev) => prev.map((c) => (c.id === userId ? existingCust : c)));
          if (selectedCustomer?.id === userId) {
            setSelectedCustomer(existingCust);
          }
          if (currentUser?.id === userId) {
            updateUser(existingCust);
          }
        }
      }
      if (currentUser?.id === userId) {
        refreshNotifications().catch(() => {});
      }
    } catch (err) {
      console.error('Error rejecting KYC:', err);
      if (existingCust) {
        setCustomers((prev) => prev.map((c) => (c.id === userId ? existingCust : c)));
        if (selectedCustomer?.id === userId) {
          setSelectedCustomer(existingCust);
        }
        if (currentUser?.id === userId) {
          updateUser(existingCust);
        }
      }
    }
  };

  const handleReviewKycItem = async (
    userId: string,
    itemName: 'identity' | 'proofOfAddress' | 'liveness' | 'ssn',
    status: 'approved' | 'rejected',
    reason?: string,
    passedCustomer?: UserProfile & { balanceMetrics?: any }
  ) => {
    const existingCust = passedCustomer || customers.find((c) => c.id === userId);
    try {
      const res = await api.adminReviewKycItem({
        userId,
        itemName,
        status,
        reason,
        adminId: currentUser?.id || 'usr_admin',
        userProfile: existingCust as any,
      });
      if (res.success && res.user) {
        if (currentUser?.id === userId) {
          updateUser(res.user);
        }
        setCustomers((prev) => prev.map((c) => (c.id === userId ? { ...c, ...res.user } : c)));
        if (selectedCustomer?.id === userId) {
          setSelectedCustomer((prev) => (prev ? { ...prev, ...res.user } : null));
        }
      }
      if (currentUser?.id === userId) {
        refreshNotifications().catch(() => {});
      }
    } catch (err) {
      console.error('Error reviewing KYC item:', err);
    }
  };

  const handleUpdateTransactionStatus = async (
    txId: string,
    status: TransactionStatus,
    reason: string
  ) => {
    try {
      const res = await api.adminUpdateTransactionStatus(
        txId,
        status,
        reason,
        currentUser?.id || 'usr_admin'
      );
      if (res.success) {
        await loadAllAdminData();
        await refreshBalance();
        await refreshNotifications();
      }
    } catch (err) {
      console.error('Error updating transaction status:', err);
    }
  };

  const handleAdminTransfer = async (params: {
    targetUserId: string;
    amount: number;
    description: string;
  }) => {
    try {
      const adminId = auth?.currentUser?.uid || currentUser?.id;
      const res = await api.sendAdminTransfer({
        adminId,
        targetUserId: params.targetUserId,
        amount: params.amount,
        description: params.description,
      });

      if (res.success) {
        await loadAllAdminData();
        await refreshBalance();
        await refreshNotifications();
        return { success: true };
      }
      return { success: false, error: res.error || 'Failed to complete administrative transfer.' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Server error' };
    }
  };

  const handleIssueDevFunding = async (params: {
    targetUserId: string;
    amount: number;
    reason: string;
    targetAccountType: 'CHECKING' | 'SAVINGS';
    referenceId?: string;
  }) => {
    try {
      const res = await api.issueAdminDevFunding({
        adminId: currentUser?.id || 'usr_admin',
        targetUserId: params.targetUserId,
        amount: params.amount,
        reason: params.reason,
        targetAccountType: params.targetAccountType,
        referenceId: params.referenceId,
      });

      if (res.success) {
        await loadAllAdminData();
        await refreshBalance();
        await refreshNotifications();
        return { success: true };
      }
      return { success: false, error: res.error || 'Failed to issue sandbox funding.' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Server error' };
    }
  };

  const handleTopUpPool = async (amount: number) => {
    try {
      const res = await api.topUpDevFundingPool({
        adminId: currentUser?.id || 'usr_admin',
        amount,
        reason: 'Authorized Reserve Capital Injection',
      });
      if (res.success) {
        await loadAllAdminData();
        return { success: true };
      }
      return { success: false, error: 'Failed to replenish pool' };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Server error' };
    }
  };

  const pendingKycCount = customers.filter((c) => c.kycStatus === 'pending').length;
  const pendingTxCount = transactions.filter((t) => t.status === 'PENDING').length;
  const openTicketsCount = supportTickets.filter((t) => t.supportStatus === 'OPEN' || !t.supportStatus).length;
  const pendingLoansCount = adminLoans.filter((l) => l.status === 'PENDING').length;
  const totalLoansCount = adminLoans.length;

  const navTabs = [
    { id: 'overview', label: 'Overview', icon: Building },
    { id: 'customers', label: 'Customers', icon: Users, badge: customers.length },
    { id: 'kyc', label: 'KYC & Compliance', icon: ShieldCheck, alertBadge: pendingKycCount },
    { id: 'support', label: 'Support & Live Chat', icon: MessageSquare, alertBadge: pendingLiveChatsCount > 0 ? pendingLiveChatsCount : (openTicketsCount > 0 ? openTicketsCount : undefined) },
    { id: 'transactions', label: 'Transactions', icon: RefreshCw, alertBadge: pendingTxCount },
    { id: 'deposits', label: 'Deposits', icon: ArrowDownLeft },
    { id: 'rewards', label: 'Welcome Rewards', icon: Gift },
    { id: 'withdrawals', label: 'Withdrawals', icon: ArrowUpRight },
    { id: 'withdrawal_support', label: 'Withdrawal Support Records', icon: CreditCard },
    { id: 'card_activations', label: 'Debit Card Activations', icon: KeyRound, alertBadge: pendingCardActivationsCount > 0 ? pendingCardActivationsCount : undefined },
    { id: 'bank_approvals', label: 'Bank Account Requests', icon: Landmark, alertBadge: pendingBankAppsCount > 0 ? pendingBankAppsCount : undefined },
    { id: 'bank_verifications', label: 'Bank Verification Requests', icon: ShieldCheck, alertBadge: pendingBankVerificationsCount > 0 ? pendingBankVerificationsCount : undefined },
    { id: 'issued_checks', label: 'Issued Checks', icon: FileText },
    { id: 'wire_checks', label: 'Wire Check Withdrawals', icon: FileText },
    { id: 'transfers', label: 'Transfers', icon: Zap },
    {
      id: 'loans',
      label: 'Loan Monvera',
      icon: Banknote,
      alertBadge: pendingLoansCount > 0 ? pendingLoansCount : undefined,
      hasBlinkingAlert: pendingLoansCount > 0 || totalLoansCount > 0,
      blinkingText: pendingLoansCount > 0 ? `${pendingLoansCount} NEW` : (totalLoansCount > 0 ? `${totalLoansCount} LOANS` : undefined),
    },
    { id: 'grants', label: 'Grant Applications', icon: Award, alertBadge: pendingGrantsCount > 0 ? pendingGrantsCount : undefined },
    { id: 'demo_funds', label: 'Sandbox Test Funds', icon: Coins },
    { id: 'webhooks', label: 'Webhooks & API', icon: Webhook },
    { id: 'notifications', label: 'Sentinel Alerts', icon: Bell },
    { id: 'audit', label: 'Audit Trail', icon: FileText },
  ];

  if (!isAdmin && (!isAuthInitialized || (firebaseUid && verificationStatus === 'checking'))) {
    return (
      <div id="monvera-admin-command-center" className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-4">
        <div className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-2xl text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-400/10 border border-amber-400/30 text-amber-400 flex items-center justify-center mx-auto animate-pulse">
            <Shield className="w-6 h-6" />
          </div>
          <h2 className="text-lg font-bold text-white">Verifying Administrator Session...</h2>
          <p className="text-xs text-slate-400">Authenticating cryptographic credentials with server.</p>
        </div>
      </div>
    );
  }

  if (!isAdmin && firebaseUid && verificationStatus === 'error') {
    return (
      <div id="monvera-admin-command-center" className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-4">
        <div className="max-w-md w-full bg-slate-900 border border-slate-800 rounded-2xl p-8 shadow-2xl text-center space-y-5">
          <div className="w-12 h-12 rounded-2xl bg-amber-400/10 border border-amber-400/30 text-amber-400 flex items-center justify-center mx-auto">
            <AlertCircle className="w-6 h-6" />
          </div>
          <div className="space-y-2">
            <h2 className="text-lg font-bold text-white">Session Verification Interrupted</h2>
            <p className="text-xs text-slate-400 leading-relaxed">
              {verificationError || 'A temporary network or server issue interrupted administrator session verification.'}
            </p>
          </div>
          <div className="flex flex-col gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => {
                setVerificationStatus('checking');
                setVerifyAttempt((prev) => prev + 1);
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-xs tracking-wide transition-colors flex items-center justify-center gap-2 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry Server Verification</span>
            </button>
            <button
              type="button"
              onClick={() => {
                verifiedUidRef.current = null;
                setVerificationStatus('denied');
                setVerificationError(null);
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs transition-colors cursor-pointer"
            >
              Sign In With Credentials
            </button>
            <button
              type="button"
              onClick={() => setCurrentView('home')}
              className="w-full py-2 px-4 rounded-xl text-slate-400 hover:text-white text-xs transition-colors inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Return to Public Home</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!isAdmin) {
    return (
      <AdminLoginForm
        sessionNotice={sessionReauthNotice}
        onSuccess={() => setVerifyAttempt((n) => n + 1)}
        onCancel={() => setCurrentView('home')}
      />
    );
  }

  return (
    <div id="monvera-admin-command-center" className="min-h-screen bg-slate-100/60 pb-16">
      
      {/* Top Professional Master Navigation Bar */}
      <header className="sticky top-0 z-30 bg-slate-900 border-b border-slate-800 text-white shadow-lg w-full max-w-full">
        <div className="max-w-7xl mx-auto px-2.5 sm:px-6 lg:px-8">
          <div className="flex items-center justify-between min-h-16 sm:h-20 py-2 sm:py-0 gap-2 sm:gap-4">
            
            {/* Brand / Admin Identity */}
            <div className="flex items-center gap-2 sm:gap-3.5 min-w-0">
              <div className="w-8 h-8 sm:w-11 sm:h-11 rounded-xl bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center text-slate-950 font-black shadow-md shrink-0">
                <Shield className="w-4 h-4 sm:w-6 sm:h-6" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 sm:gap-2.5">
                  <h1 className="text-base sm:text-xl font-black text-white tracking-tight">MONVERA</h1>
                  <span className="hidden sm:inline-block px-2.5 py-0.5 rounded-full text-xs font-black bg-amber-400/25 border border-amber-400/50 text-amber-300">
                    BANKING CONTROL CENTER
                  </span>
                  <span className="sm:hidden px-1.5 py-0.5 rounded-full text-[10px] font-black bg-amber-400/25 border border-amber-400/50 text-amber-300">
                    ADMIN
                  </span>
                </div>
                <div className="hidden md:flex text-xs font-semibold text-slate-300 items-center gap-2 mt-0.5">
                  <span className="w-2 h-2 rounded-full bg-emerald-400" />
                  <span>Administrative Clearance Level 4</span>
                </div>
              </div>
            </div>

            {/* Quick System Tools */}
            <div className="flex items-center gap-1.5 sm:gap-3.5 shrink-0">
              {/* Send Money Button (Prominent, matching reference) */}
              <button
                id="admin-header-send-money-btn"
                onClick={() => openModal('send')}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black shadow-md hover:shadow-lg transition-all cursor-pointer border border-emerald-500/60 active:scale-95"
                title="Send Money to Customer Account"
              >
                <Send className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-white stroke-[2.5]" />
                <span className="hidden xs:inline">Send Money</span>
              </button>

              {/* Back to Member Portal / Public Website Button */}
              <button
                id="admin-return-portal-btn"
                onClick={() => {
                  setCurrentView(currentUser ? 'dashboard' : 'home');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="inline-flex items-center gap-1.5 px-2.5 sm:px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-amber-400 hover:text-amber-300 text-xs font-black border border-slate-700 transition-all cursor-pointer shadow-xs active:scale-95"
                title="Return to Member Dashboard"
              >
                <ArrowLeft className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-amber-400 stroke-[3]" />
                <span className="hidden sm:inline font-extrabold">{currentUser ? 'Back to Dashboard' : 'Back to Home'}</span>
                <span className="sm:hidden font-extrabold">{currentUser ? 'Portal' : 'Home'}</span>
              </button>

              <div className="hidden md:flex items-center gap-2 text-xs text-slate-300 font-mono font-semibold">
                <span>Last Sync:</span>
                <span className="text-white font-bold">{lastRefreshed.toLocaleTimeString()}</span>
              </div>

              <button
                onClick={loadAllAdminData}
                disabled={isLoading}
                className="p-2 sm:px-3.5 sm:py-2 rounded-xl text-xs font-bold bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
                title="Refresh Data"
              >
                <RefreshCw className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${isLoading ? 'animate-spin text-amber-400' : ''}`} />
                <span className="hidden md:inline">Refresh</span>
              </button>

              <div className="flex items-center gap-2 pl-1.5 sm:pl-3 border-l border-slate-800">
                <div className="w-7 h-7 sm:w-9 sm:h-9 rounded-xl bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-black text-amber-400">
                  {currentUser?.firstName?.[0] || 'B'}
                </div>
                <div className="hidden lg:block text-left">
                  <div className="font-bold text-xs text-white">{currentUser?.firstName || 'Bennett'} {currentUser?.lastName || 'Johnson'}</div>
                  <div className="text-[11px] font-medium text-amber-400/90">Chief Executive Admin</div>
                </div>
              </div>
            </div>
          </div>

          {/* Sub-Navigation Bar Tabs */}
          <nav className="flex items-center gap-1.5 overflow-x-auto py-2.5 border-t border-slate-800/80 no-scrollbar touch-pan-x max-w-full">
            {navTabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;

              return (
                <button
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all whitespace-nowrap ${
                    isActive
                      ? 'bg-amber-400 text-slate-950 shadow-md font-extrabold'
                      : 'text-slate-300 hover:text-white hover:bg-slate-800/80 font-bold'
                  }`}
                >
                  <Icon className={`w-4.5 h-4.5 ${isActive ? 'text-slate-950 stroke-[2.5]' : 'text-slate-400 stroke-[2]'}`} />
                  <span>{tab.label}</span>

                  {tab.hasBlinkingAlert && (
                    <span
                      className="relative inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-rose-600 text-white shadow-md animate-pulse ml-0.5"
                      title="New loan activity / messages"
                    >
                      <span className="relative flex h-2 w-2">
                        <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-200 opacity-90"></span>
                        <span className="relative inline-flex rounded-full h-2 w-2 bg-white"></span>
                      </span>
                      <span>{tab.blinkingText || 'ALERT'}</span>
                    </span>
                  )}

                  {tab.alertBadge !== undefined && tab.alertBadge > 0 && !tab.hasBlinkingAlert && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-xs font-black ${
                        isActive
                          ? 'bg-slate-950 text-amber-400'
                          : 'bg-amber-500 text-slate-950'
                      }`}
                    >
                      {tab.alertBadge}
                    </span>
                  )}

                  {tab.badge !== undefined && tab.alertBadge === undefined && !tab.hasBlinkingAlert && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-xs font-extrabold ${
                        isActive
                          ? 'bg-slate-950/20 text-slate-950'
                          : 'bg-slate-800 text-slate-300'
                      }`}
                    >
                      {tab.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="max-w-7xl mx-auto px-2.5 sm:px-6 lg:px-8 pt-4 sm:pt-6 pb-12 w-full max-w-full">
        {/* Navigation Breadcrumb Bar with Quick Back Action */}
        <div className="mb-6 flex flex-wrap items-center justify-between gap-2.5 pb-3 border-b border-slate-200">
          <div className="flex items-center gap-1.5 sm:gap-2.5 min-w-0 flex-wrap">
            <button
              onClick={() => {
                setCurrentView(currentUser ? 'dashboard' : 'home');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 text-xs font-black transition-colors cursor-pointer shadow-2xs shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-slate-600 stroke-[2.5]" />
              <span className="hidden sm:inline">Back to User Banking Portal</span>
              <span className="sm:hidden">Back</span>
            </button>
            <span className="text-slate-300">/</span>
            <span className="text-xs font-bold text-slate-500 uppercase tracking-wider truncate max-w-[140px] sm:max-w-none">
              {navTabs.find((t) => t.id === activeTab)?.label || 'Control Center'}
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => openModal('send')}
              className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-xs transition-colors cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" />
              <span>Send Money</span>
            </button>
          </div>
        </div>

        {(bankAppsLoadError ||
          bankVerificationsLoadError ||
          cardActivationsLoadError ||
          overviewLoadError ||
          customersLoadError ||
          transactionsLoadError ||
          loansLoadError) && (
          <div className="mb-5 p-4 rounded-2xl bg-rose-50 border-2 border-rose-300 text-rose-950 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
            <div className="flex items-start gap-2.5 text-xs font-bold">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                {bankAppsLoadError && <div>Bank Requests Sync Error: {bankAppsLoadError}</div>}
                {bankVerificationsLoadError && <div>Bank Verifications Sync Error: {bankVerificationsLoadError}</div>}
                {cardActivationsLoadError && <div>Card Activations Sync Error: {cardActivationsLoadError}</div>}
                {overviewLoadError && <div>Platform Overview Sync Error: {overviewLoadError}</div>}
                {customersLoadError && <div>Customers Directory Sync Error: {customersLoadError}</div>}
                {transactionsLoadError && <div>Transactions Sync Error: {transactionsLoadError}</div>}
                {loansLoadError && <div>Loans Sync Error: {loansLoadError}</div>}
              </div>
            </div>
            <button
              type="button"
              onClick={loadAllAdminData}
              className="px-3.5 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors cursor-pointer self-start sm:self-auto shrink-0"
            >
              Retry Sync
            </button>
          </div>
        )}

        {activeTab === 'overview' && (
          <AdminOverviewView
            metrics={metrics}
            customers={customers}
            transactions={transactions}
            auditLogs={auditLogs}
            onNavigateTab={(tab) => setActiveTab(tab)}
            onSelectCustomer={(cust) => setSelectedCustomer(cust)}
            onOpenSendMoney={() => openModal('send')}
          />
        )}

        {activeTab === 'customers' && (
          <AdminCustomersView
            customers={customers}
            onSelectCustomer={(cust) => setSelectedCustomer(cust)}
            onToggleStatus={handleToggleFreezeUser}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'kyc' && (
          <AdminKycView
            customers={customers}
            onApproveKyc={handleApproveKyc}
            onRejectKyc={handleRejectKyc}
            onReviewKycItem={handleReviewKycItem}
            onSelectCustomer={(cust) => setSelectedCustomer(cust)}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'support' && (
          <AdminSupportView
            customers={customers}
            onSelectCustomer={(cust) => setSelectedCustomer(cust)}
            onRefreshData={loadAllAdminData}
            sharedChatMessages={adminChatMessages}
            sharedSupportTickets={supportTickets}
          />
        )}

        {activeTab === 'transactions' && (
          <AdminTransactionsView
            transactions={transactions}
            onUpdateStatus={handleUpdateTransactionStatus}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'deposits' && (
          <AdminDepositsView
            transactions={transactions}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'rewards' && (
          <AdminRewardsView />
        )}

        {activeTab === 'withdrawals' && (
          <AdminWithdrawalsView
            transactions={transactions}
            onUpdateStatus={handleUpdateTransactionStatus}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'withdrawal_support' && (
          <AdminWithdrawalSupportRecordsView transactions={transactions} />
        )}

        {activeTab === 'card_activations' && (
          <AdminCardActivationsView onRefreshData={loadAllAdminData} />
        )}

        {activeTab === 'bank_approvals' && (
          <AdminBankAccountRequestsView
            onRefreshData={loadAllAdminData}
            onOpenBankVerifications={() => setActiveTab('bank_verifications')}
          />
        )}

        {activeTab === 'bank_verifications' && (
          <AdminBankVerificationRequestsView onRefreshData={loadAllAdminData} />
        )}

        {activeTab === 'issued_checks' && (
          <AdminIssuedChecksView
            customers={customers}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'wire_checks' && (
          <AdminWireChecksView
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'transfers' && (
          <AdminTransfersView
            transactions={transactions}
            customers={customers}
            onAdminTransfer={handleAdminTransfer}
            onOpenSendMoney={() => openModal('send')}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'loans' && (
          <AdminLoansView sharedLoans={adminLoans} />
        )}

        {activeTab === 'grants' && (
          <AdminGrantApplicationsView onRefreshData={loadAllAdminData} />
        )}

        {activeTab === 'demo_funds' && (
          <AdminDemoFundsView
            metrics={metrics}
            customers={customers}
            transactions={transactions}
            onIssueFunding={handleIssueDevFunding}
            onTopUpPool={handleTopUpPool}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'notifications' && (
          <AdminNotificationsView
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'webhooks' && (
          <AdminWebhooksView
            customers={customers}
            onRefreshData={loadAllAdminData}
          />
        )}

        {activeTab === 'audit' && (
          <AdminAuditLogView
            auditLogs={auditLogs}
            onRefreshData={loadAllAdminData}
          />
        )}
      </main>

      {/* Customer Full Dossier Modal */}
      {selectedCustomer && (
        <AdminCustomerDetailsModal
          customer={selectedCustomer}
          isOpen={!!selectedCustomer}
          onClose={() => setSelectedCustomer(null)}
          transactions={transactions}
          onToggleStatus={handleToggleFreezeUser}
          onApproveKyc={handleApproveKyc}
          onRejectKyc={handleRejectKyc}
          onReviewKycItem={handleReviewKycItem}
          onRefreshData={loadAllAdminData}
        />
      )}
    </div>
  );
};
