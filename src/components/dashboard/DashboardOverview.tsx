import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../../context/AuthContext';
import { api } from '../../services/api';
import { auth } from '../../services/firebase';
import { Transaction, BalanceMetrics } from '../../types';
import {
  Wallet,
  TrendingUp,
  Plus,
  Send,
  QrCode,
  Landmark,
  CreditCard,
  ArrowRight,
  ShieldCheck,
  Zap,
  ArrowUpRight,
  ArrowDownLeft,
  ArrowRightLeft,
  Clock,
  CheckCircle2,
  Copy,
  Check,
  Eye,
  EyeOff,
  Building2,
  Lock,
  Sparkles,
  FileText,
  Banknote,
  ShieldAlert,
  Gift,
  Percent,
  RefreshCw,
} from 'lucide-react';
import { TransactionReceiptModal, formatCustomerTransactionDescription } from './TransactionReceiptModal';
import { KycBanner } from '../kyc/KycBanner';
import { KycVerificationModal } from '../kyc/KycVerificationModal';
import { firestoreSync } from '../../services/firestoreSync';
import { WelcomeRewardCard } from './WelcomeRewardCard';
import { GrantProgrammeBanner } from './GrantProgrammeBanner';
import { readCachedUserBalances } from '../../utils/balancePersistence';

export interface OverviewTransactionClassification {
  isInternalTransfer: boolean;
  isCredit: boolean;
  flowKind: 'INTERNAL' | 'CREDIT' | 'DEBIT';
  sourceAccountLabel: string;
  destAccountLabel: string;
}

export function classifyOverviewTransaction(
  tx: Transaction,
  userId?: string | null,
  effectiveUid?: string | null,
  userPermanentAccountNumber?: string | null
): OverviewTransactionClassification {
  const userAccClean = (userPermanentAccountNumber || '').replace(/[-\s]/g, '');
  const txRecipAccClean = (tx.recipientAccountNumber || '').replace(/[-\s]/g, '');
  const txSenderAccClean = (tx.senderAccountNumber || '').replace(/[-\s]/g, '');

  const isRecipient = Boolean(
    (effectiveUid && tx.recipientUserId === effectiveUid) ||
      (!tx.recipientUserId && effectiveUid && tx.userId === effectiveUid) ||
      (userId && tx.recipientUserId === userId) ||
      (!tx.recipientUserId && userId && tx.userId === userId) ||
      (userAccClean && txRecipAccClean && txRecipAccClean === userAccClean)
  );

  const isSender = Boolean(
    (effectiveUid && tx.senderUserId === effectiveUid && tx.recipientUserId !== effectiveUid) ||
      (userId && tx.senderUserId === userId && tx.recipientUserId !== userId) ||
      (userAccClean && txSenderAccClean && txSenderAccClean === userAccClean && txRecipAccClean !== userAccClean)
  );

  const isAdminTransferCredit = Boolean(
    (tx.metadata?.disbursementType === 'ADMINISTRATIVE_TRANSFER' ||
      tx.senderAccountNumber === '1000000001' ||
      tx.senderName?.includes('Bennett Johnson')) &&
      (isRecipient ||
        (effectiveUid && (tx.userId === effectiveUid || tx.recipientUserId === effectiveUid)) ||
        (userId && (tx.userId === userId || tx.recipientUserId === userId)))
  );

  const meta = tx.metadata && typeof tx.metadata === 'object' ? tx.metadata : undefined;
  const metaSource = String(meta?.sourceAccountType || '').toUpperCase();
  const metaDest = String(meta?.destinationAccountType || '').toUpperCase();
  const desc = (tx.description || '').toLowerCase();

  const isSameUserTransfer = Boolean(
    tx.senderUserId && tx.recipientUserId && tx.senderUserId === tx.recipientUserId
  );
  const isLoanOrDisbursement =
    meta?.isLoanDisbursement === true ||
    meta?.disbursementType === 'LOAN_DISBURSEMENT' ||
    Boolean(meta?.loanId) ||
    desc.includes('loan') ||
    desc.includes('disburs');
  const hasInternalAccountPair =
    (metaSource === 'CHECKING' && metaDest === 'SAVINGS') ||
    (metaSource === 'SAVINGS' && metaDest === 'CHECKING');

  const isExplicitInternal =
    meta?.isInternalTransfer !== false &&
    (meta?.isInternalTransfer === true || meta?.transferScope === 'INTERNAL_ACCOUNT_TRANSFER') &&
    (!tx.senderUserId || !tx.recipientUserId || isSameUserTransfer) &&
    (tx.type === 'TRANSFER' || !tx.type);

  const isPairVerifiedInternal =
    meta?.isInternalTransfer !== false &&
    tx.type === 'TRANSFER' &&
    isSameUserTransfer &&
    hasInternalAccountPair &&
    !isAdminTransferCredit &&
    !isLoanOrDisbursement;

  const isInternalTransfer = isExplicitInternal || isPairVerifiedInternal;

  const inferredSavingsToChecking =
    metaSource === 'SAVINGS' ||
    (!metaSource && (desc.includes('savings to checking') || desc.includes('sav to chk')));
  const sourceAccountLabel = inferredSavingsToChecking ? 'High-Yield Savings' : 'Checking';
  const destAccountLabel =
    metaDest === 'CHECKING' || (!metaDest && inferredSavingsToChecking)
      ? 'Checking'
      : 'High-Yield Savings';

  if (isInternalTransfer) {
    return {
      isInternalTransfer: true,
      isCredit: false,
      flowKind: 'INTERNAL',
      sourceAccountLabel,
      destAccountLabel,
    };
  }

  const isCheckWithdrawalDebit =
    tx.type === 'CHECK_WITHDRAWAL' || tx.type === 'WIRE_CHECK_WITHDRAWAL';
  const isIncoming = !isCheckWithdrawalDebit && ((isRecipient && !isSender) || isAdminTransferCredit);
  const isDeposit =
    !isCheckWithdrawalDebit &&
    (tx.type === 'DEPOSIT' ||
      tx.type === 'ADMIN_DEVELOPMENT_FUNDING' ||
      tx.type === 'INVESTMENT_EARNING' ||
      tx.type === 'INVESTMENT_MATURITY' ||
      isAdminTransferCredit);
  const isCredit = isCheckWithdrawalDebit ? false : isIncoming || isDeposit;

  return {
    isInternalTransfer: false,
    isCredit,
    flowKind: isCredit ? 'CREDIT' : 'DEBIT',
    sourceAccountLabel,
    destAccountLabel,
  };
}

export function formatSafeBalanceSyncBannerMessage(params: {
  hasDisplayableBalance: boolean;
  isShowingCached: boolean;
  balanceSyncError?: string | null;
}): string {
  if (params.isShowingCached && params.hasDisplayableBalance) {
    return 'Cached — reconnecting: Displaying your last saved balance while reconnecting to the live Monvera ledger.';
  }
  const raw = typeof params.balanceSyncError === 'string' ? params.balanceSyncError.trim() : '';
  if (raw) {
    const looksInternal =
      /\bat\s+\S+:\d+/i.test(raw) ||
      /https?:\/\//i.test(raw) ||
      /\/(?:app|src|server|node_modules)\//i.test(raw) ||
      /stack|firebase_private_key|service_account|bearer\s+[a-z0-9._-]+/i.test(raw);
    if (!looksInternal && raw.length <= 220) {
      return raw;
    }
    return 'Unable to verify your live ledger balance right now. Please select Retry Sync to try again.';
  }
  return 'Retrieving authoritative ledger balances from Monvera Banking Core...';
}

export const DashboardOverview: React.FC = () => {
  const {
    currentUser,
    balanceMetrics: contextBalanceMetrics,
    isBalanceCached,
    balanceSyncError,
    openModal,
    setCurrentView,
    refreshBalance,
  } = useAuth();
  const [recentTransactions, setRecentTransactions] = useState<Transaction[]>([]);
  const [selectedTx, setSelectedTx] = useState<Transaction | null>(null);
  const [hideBalances, setHideBalances] = useState<boolean>(false);
  const [copiedAcc, setCopiedAcc] = useState<boolean>(false);
  const [isKycModalOpen, setIsKycModalOpen] = useState<boolean>(false);
  const [isRewardModalOpen, setIsRewardModalOpen] = useState<boolean>(false);

  const effectiveUid = auth.currentUser?.uid || currentUser?.id;
  const refreshBalanceRef = React.useRef(refreshBalance);
  refreshBalanceRef.current = refreshBalance;
  const hasLiveBalanceRef = React.useRef(Boolean(contextBalanceMetrics && !isBalanceCached));
  hasLiveBalanceRef.current = Boolean(contextBalanceMetrics && !isBalanceCached);
  const prevBalanceSignatureRef = React.useRef<string | null>(null);

  // Authoritative balance metrics from Firestore, falling back cleanly to last known cached balance during reconnection.
  const { balanceMetrics, hasDisplayableBalance, isShowingCached } = useMemo(() => {
    if (contextBalanceMetrics) {
      return {
        balanceMetrics: contextBalanceMetrics,
        hasDisplayableBalance: true,
        isShowingCached: Boolean(isBalanceCached),
      };
    }
    const cachedEntry = effectiveUid ? readCachedUserBalances(effectiveUid) : null;
    if (cachedEntry) {
      return {
        balanceMetrics: cachedEntry.metrics,
        hasDisplayableBalance: true,
        isShowingCached: true,
      };
    }
    const emptyShell: BalanceMetrics = {
      checkingBalance: 0,
      savingsBalance: 0,
      investedBalance: 0,
      accruedEarnings: 0,
      totalBalance: 0,
      availableBalance: 0,
      pendingBalance: 0,
      loanBalance: 0,
      accounts: [
        {
          id: `acc_chk_${effectiveUid || 'default'}`,
          userId: effectiveUid || '',
          type: 'CHECKING',
          accountNumber: currentUser?.permanentAccountNumber || '1000000000',
          routingNumber: '021000021',
          currency: 'USD',
          balance: 0,
          availableBalance: 0,
          investedBalance: 0,
          pendingBalance: 0,
          interestRateAPY: 1.25,
          status: 'ACTIVE',
          nickname: 'Monvera Premier Checking',
        },
        {
          id: `acc_sav_${effectiveUid || 'default'}`,
          userId: effectiveUid || '',
          type: 'SAVINGS',
          accountNumber: (currentUser?.permanentAccountNumber && currentUser.permanentAccountNumber.length >= 7)
            ? `10${currentUser.permanentAccountNumber.slice(2, -3)}991`
            : '1000000991',
          routingNumber: '021000021',
          currency: 'USD',
          balance: 0,
          availableBalance: 0,
          investedBalance: 0,
          pendingBalance: 0,
          interestRateAPY: 4.85,
          status: 'ACTIVE',
          nickname: 'Monvera High-Yield Treasury',
        },
      ],
    };
    return {
      balanceMetrics: emptyShell,
      hasDisplayableBalance: false,
      isShowingCached: false,
    };
  }, [contextBalanceMetrics, isBalanceCached, effectiveUid, currentUser]);

  useEffect(() => {
    const currentEffectiveUid = auth.currentUser?.uid || currentUser?.id;
    prevBalanceSignatureRef.current = null;

    async function loadTx() {
      if (currentEffectiveUid) {
        try {
          const res = await api.getTransactions({ userId: currentEffectiveUid });
          if (res?.transactions) {
            setRecentTransactions(res.transactions.slice(0, 8));
          }
        } catch {
          try {
            const fsTxs = await firestoreSync.getTransactionsForUser(currentEffectiveUid, currentUser?.permanentAccountNumber);
            setRecentTransactions((fsTxs || []).slice(0, 8));
          } catch {}
        }
      }
    }

    if (!hasLiveBalanceRef.current) {
      refreshBalanceRef.current();
    }
    loadTx();

    const handleTxCreated = (e: any) => {
      const detail = e?.detail;
      if (!detail || !currentEffectiveUid || !detail.userId || detail.userId === currentEffectiveUid) {
        loadTx();
        refreshBalanceRef.current();
      }
    };

    const handleBalanceUpdated = (e: any) => {
      const detail = e?.detail;
      if (!detail || !currentEffectiveUid || !detail.userId || detail.userId === currentEffectiveUid) {
        if (!detail?.balanceMetrics) {
          refreshBalanceRef.current();
        }
        loadTx();
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('monvera_transaction_created', handleTxCreated);
      window.addEventListener('monvera_balance_updated', handleBalanceUpdated);
    }
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('monvera_transaction_created', handleTxCreated);
        window.removeEventListener('monvera_balance_updated', handleBalanceUpdated);
      }
    };
  }, [currentUser?.id]);

  // Refresh recent transactions only when authoritative balances actually change (never on ordinary notifications)
  useEffect(() => {
    const currentEffectiveUid = auth.currentUser?.uid || currentUser?.id;
    if (!currentEffectiveUid || !contextBalanceMetrics || isBalanceCached) return;
    const signature = `${contextBalanceMetrics.checkingBalance}|${contextBalanceMetrics.savingsBalance}|${contextBalanceMetrics.investedBalance}|${contextBalanceMetrics.totalBalance}`;
    if (prevBalanceSignatureRef.current === null) {
      prevBalanceSignatureRef.current = signature;
      return;
    }
    if (prevBalanceSignatureRef.current === signature) return;
    prevBalanceSignatureRef.current = signature;

    api.getTransactions({ userId: currentEffectiveUid })
      .then((res) => {
        if (res?.transactions) {
          setRecentTransactions(res.transactions.slice(0, 8));
        }
      })
      .catch(() => {});
  }, [
    currentUser?.id,
    isBalanceCached,
    contextBalanceMetrics?.checkingBalance,
    contextBalanceMetrics?.savingsBalance,
    contextBalanceMetrics?.investedBalance,
    contextBalanceMetrics?.totalBalance,
  ]);

  if (!currentUser) {
    return (
      <div className="p-12 text-center">
        <div className="w-10 h-10 border-4 border-emerald-600 border-t-transparent animate-spin rounded-full mx-auto" />
      </div>
    );
  }

  const handleCopyAccount = () => {
    navigator.clipboard.writeText(currentUser.permanentAccountNumber);
    setCopiedAcc(true);
    setTimeout(() => setCopiedAcc(false), 2000);
  };

  const isVerified = currentUser?.kycStatus === 'verified';

  const handleProtectedAction = (action: () => void) => {
    if (!isVerified) {
      setIsKycModalOpen(true);
    } else {
      action();
    }
  };

  const checkingAcc = balanceMetrics.accounts?.find((a) => a.type === 'CHECKING');
  const savingsAcc = balanceMetrics.accounts?.find((a) => a.type === 'SAVINGS');
  const investmentAcc = balanceMetrics.accounts?.find((a) => a.type === 'INVESTMENT');

  return (
    <div id="dashboard-overview-view" className="space-y-9 animate-in fade-in duration-150">
      
      {/* Top Welcome Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl sm:text-4xl font-black text-slate-950 tracking-tight">
            Welcome back, {currentUser.firstName}
          </h2>
          <p className="text-sm sm:text-base text-slate-800 font-bold mt-1">
            Your financial accounts, deposits, and investment holdings are active and fully secured.
          </p>
        </div>

        {/* Permanent Account Pill */}
        <div className="flex items-center gap-3 bg-white px-5 py-3 rounded-2xl border-2 border-slate-300 shadow-md">
          <div className="text-left">
            <span className="text-xs text-slate-900 font-mono block uppercase font-black tracking-wider">Permanent Account</span>
            <span className="text-base font-mono font-black text-slate-950 notranslate" translate="no">{currentUser.permanentAccountNumber}</span>
          </div>
          <button
            onClick={handleCopyAccount}
            className="p-2 hover:bg-slate-100 rounded-xl text-slate-800 hover:text-slate-950 transition-colors cursor-pointer border border-slate-200"
            title="Copy Account Number"
          >
            {copiedAcc ? <Check className="w-5 h-5 text-emerald-600 font-black" /> : <Copy className="w-5 h-5" />}
          </button>
        </div>
      </div>

      {/* KYC Verification Callout Banner (Appears automatically for unverified/pending accounts) */}
      <KycBanner />

      {/* Account Restricted / Frozen Alert Banner */}
      {currentUser.status === 'frozen' && (
        <div className="p-5 sm:p-6 rounded-3xl bg-rose-50 border-2 border-rose-300 shadow-md flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 animate-in fade-in">
          <div className="flex items-start sm:items-center gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-sm">
              <ShieldAlert className="w-6 h-6 stroke-[2.5]" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-base sm:text-lg font-black text-rose-950">
                  Account Restricted / Frozen
                </h3>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-mono font-black uppercase tracking-wider bg-rose-200 text-rose-900 border border-rose-300">
                  Compliance Action
                </span>
              </div>
              <p className="text-xs sm:text-sm text-rose-800 font-semibold mt-0.5 leading-relaxed">
                Your account is currently subject to a temporary compliance restriction. Outbound wire transfers and withdrawals are locked. Please reach out to Monvera Support for resolution.
              </p>
            </div>
          </div>
          <button
            onClick={() => setCurrentView('profile')}
            className="px-5 py-2.5 rounded-xl bg-rose-900 hover:bg-rose-800 text-white font-black text-xs transition-colors shrink-0 cursor-pointer shadow-xs"
          >
            Compliance Status
          </button>
        </div>
      )}

      {/* --- TOTAL NET WORTH / BALANCE (SOFT ICE-BLUE & PEARL INSTITUTIONAL BANKING SECTION) --- */}
      <section
        id="monvera-net-worth-section"
        aria-label="Total Net Worth and Balance"
        className="rounded-xl bg-gradient-to-br from-[#EAF2FA] via-[#F2F6FC] to-[#E5EFF9] border border-[#C8D9EC] border-t-[4px] border-t-[#072146] p-5 sm:p-7 lg:p-9 shadow-[0_10px_30px_-12px_rgba(7,33,70,0.16),0_2px_8px_rgba(7,33,70,0.06)]"
      >
        <div className="space-y-6">
          {/* Header Row: Section Title, Visibility Toggle & Currency Indicator */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2 className="text-[13px] sm:text-sm font-extrabold text-[#072146] uppercase tracking-[0.09em]">
                Total Net Worth / Balance
              </h2>
              <span className="hidden sm:block w-px h-4 bg-[#C4A25A]/75" aria-hidden="true" />
              <button
                type="button"
                onClick={() => setHideBalances(!hideBalances)}
                className="inline-flex items-center justify-center p-1.5 rounded-lg bg-white/90 hover:bg-white text-[#072146] border border-[#BFD3E8] shadow-[0_1px_2px_rgba(7,33,70,0.06)] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0B57A4] focus-visible:ring-offset-1"
                title={hideBalances ? 'Show Balances' : 'Hide Balances'}
                aria-label={hideBalances ? 'Show Balances' : 'Hide Balances'}
              >
                {hideBalances ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isShowingCached && hasDisplayableBalance && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-bold px-3 py-1.5 rounded-lg bg-[#FCF5E5] text-[#6B4E16] border border-[#DCC48C] shadow-2xs">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#B38732]" aria-hidden="true" />
                  <span>Cached — reconnecting</span>
                </span>
              )}
              <span className="inline-flex items-center gap-1.5 text-xs font-bold px-3.5 py-1.5 rounded-lg bg-gradient-to-b from-white to-[#EDF3FA] text-[#072146] border border-[#BBD0E6] shadow-[0_1px_3px_rgba(7,33,70,0.08)]">
                <Landmark className="w-3.5 h-3.5 text-[#0B57A4]" aria-hidden="true" />
                <span>USD Currency</span>
              </span>
            </div>
          </div>

          {/* Primary Total Balance Value / Sync State */}
          <div
            className="text-4xl sm:text-5xl lg:text-[60px] font-extrabold tracking-[-0.025em] text-[#072146] leading-tight tabular-nums select-none notranslate"
            translate="no"
          >
            {hideBalances ? (
              <span className="tracking-[0.24em] text-[#072146] text-2xl sm:text-4xl lg:text-[44px]">
                ••••••••••••
              </span>
            ) : hasDisplayableBalance ? (
              `$${balanceMetrics.totalBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
            ) : balanceSyncError ? (
              <div className="flex items-center gap-3.5 py-1">
                <span className="inline-flex items-center justify-center w-11 h-11 rounded-lg bg-[#072146] border border-[#C8A455]/75 text-[#ECCE7D] shadow-xs shrink-0">
                  <ShieldAlert className="w-5 h-5" />
                </span>
                <span className="text-xl sm:text-2xl lg:text-[28px] font-extrabold tracking-tight text-[#072146]">
                  Ledger sync attention needed
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-3 py-1">
                <div className="w-7 h-7 sm:w-8 sm:h-8 border-[3px] border-[#0B57A4] border-t-transparent animate-spin rounded-full shrink-0" />
                <span className="text-lg sm:text-2xl font-bold tracking-tight text-[#0D3568]">
                  Synchronizing ledger...
                </span>
              </div>
            )}
          </div>

          {/* Ledger Sync Attention Banner & Retry Sync Control */}
          {(!hasDisplayableBalance || isShowingCached) && (
            <div className="rounded-xl bg-gradient-to-r from-[#FDF6E7] via-[#FAF0DA] to-[#F7E8C9] border border-[#DFC58C] border-l-[4px] border-l-[#B38732] px-4 py-3.5 sm:px-5 sm:py-4 shadow-[0_2px_8px_rgba(117,84,22,0.09)] flex flex-col sm:flex-row sm:items-center justify-between gap-3.5">
              <div className="flex items-start sm:items-center gap-3.5 min-w-0">
                <span className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-[#072146] border border-[#C8A455]/80 text-[#ECCE7D] shadow-xs shrink-0 mt-0.5 sm:mt-0">
                  <ShieldAlert className="w-5 h-5" />
                </span>
                <div className="min-w-0">
                  <span className="block text-xs sm:text-[13px] font-extrabold text-[#072146] tracking-tight">
                    Ledger sync attention needed
                  </span>
                  <span className="block text-xs sm:text-[13px] font-semibold text-[#1E3552] leading-relaxed mt-0.5">
                    {formatSafeBalanceSyncBannerMessage({
                      hasDisplayableBalance,
                      isShowingCached,
                      balanceSyncError,
                    })}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => refreshBalance({ userInitiated: true })}
                className="inline-flex items-center justify-center gap-2 px-4 sm:px-5 py-2.5 rounded-lg bg-gradient-to-b from-[#0D3568] to-[#072146] hover:from-[#124585] hover:to-[#0B2D5B] active:bg-[#061A36] text-white text-xs sm:text-[13px] font-bold border border-[#072146] shadow-[0_2px_6px_rgba(7,33,70,0.22)] transition-colors cursor-pointer shrink-0 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0B57A4] focus-visible:ring-offset-1"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Retry Sync</span>
              </button>
            </div>
          )}

          {/* Balance Breakdown Grid (3 Coordinated Premium Tinted Cards) */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 sm:gap-5 pt-6 border-t border-[#C4D6E9]">
            {/* Card 1: Liquid Operating Balance */}
            <div className="flex flex-col justify-between gap-4 rounded-xl bg-gradient-to-b from-[#F4F8FD] to-[#E4EEF9] border border-[#BFD3E8] border-t-[3px] border-t-[#072146] p-5 shadow-[0_4px_14px_rgba(7,33,70,0.08)] hover:border-[#9EBAD8] transition-colors">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-gradient-to-b from-[#0D3568] to-[#072146] border border-[#C8A455]/60 text-white shadow-xs shrink-0">
                  <Wallet className="w-[19px] h-[19px]" strokeWidth={1.9} />
                </span>
                <span className="text-xs font-extrabold uppercase tracking-[0.06em] text-[#072146] leading-snug">
                  Liquid Operating Balance
                </span>
              </div>
              <span
                className="text-3xl sm:text-[32px] font-extrabold text-[#072146] tabular-nums tracking-[-0.02em] leading-tight block notranslate"
                translate="no"
              >
                {hideBalances ? (
                  <span className="tracking-[0.18em]">••••••</span>
                ) : !hasDisplayableBalance ? (
                  <span className="tracking-[0.18em]">••••</span>
                ) : (
                  `$${balanceMetrics.availableBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                )}
              </span>
              <div className="inline-flex items-center gap-2 rounded-md bg-[#DCE8F5]/80 border border-[#C5D8EC] px-2.5 py-1.5 text-xs font-semibold text-[#16365C]">
                <Landmark className="w-3.5 h-3.5 text-[#072146] shrink-0" aria-hidden="true" />
                <span>Checking + Savings Accounts</span>
              </div>
            </div>

            {/* Card 2: Invested Capital (Locked) */}
            <div className="flex flex-col justify-between gap-4 rounded-xl bg-gradient-to-b from-[#F2F6FC] to-[#DFE9F6] border border-[#B6CCE6] border-t-[3px] border-t-[#0B57A4] p-5 shadow-[0_4px_14px_rgba(7,33,70,0.08)] hover:border-[#93B3DA] transition-colors">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-gradient-to-b from-[#1366BC] to-[#0A478A] border border-[#C8A455]/50 text-white shadow-xs shrink-0">
                  <TrendingUp className="w-[19px] h-[19px]" strokeWidth={1.9} />
                </span>
                <span className="text-xs font-extrabold uppercase tracking-[0.06em] text-[#072146] leading-snug">
                  Invested Capital (Locked)
                </span>
              </div>
              <span
                className="text-3xl sm:text-[32px] font-extrabold text-[#072146] tabular-nums tracking-[-0.02em] leading-tight block notranslate"
                translate="no"
              >
                {hideBalances ? (
                  <span className="tracking-[0.18em]">••••••</span>
                ) : !hasDisplayableBalance ? (
                  <span className="tracking-[0.18em]">••••</span>
                ) : (
                  `$${balanceMetrics.investedBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                )}
              </span>
              <div className="inline-flex items-center gap-2 rounded-md bg-[#D7E4F3]/85 border border-[#BFD2E8] px-2.5 py-1.5 text-xs font-semibold text-[#133863]">
                <Lock className="w-3.5 h-3.5 text-[#0B57A4] shrink-0" aria-hidden="true" />
                <span>60-360D Term Sovereign Plans</span>
              </div>
            </div>

            {/* Card 3: Total Accrued Interest & Profits */}
            <div className="flex flex-col justify-between gap-4 rounded-xl bg-gradient-to-b from-[#FDFBF5] to-[#F3EBD8] border border-[#DFCFA8] border-t-[3px] border-t-[#B38732] p-5 shadow-[0_4px_14px_rgba(117,84,22,0.08)] hover:border-[#CDB682] transition-colors">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center justify-center w-10 h-10 rounded-lg bg-gradient-to-b from-[#0D3568] to-[#072146] border border-[#C8A455]/80 text-[#F1D58A] shadow-xs shrink-0">
                  <Percent className="w-[19px] h-[19px]" strokeWidth={2.1} />
                </span>
                <span className="text-xs font-extrabold uppercase tracking-[0.06em] text-[#072146] leading-snug">
                  Total Accrued Interest & Profits
                </span>
              </div>
              <span
                className="text-3xl sm:text-[32px] font-extrabold text-[#072146] tabular-nums tracking-[-0.02em] leading-tight block notranslate"
                translate="no"
              >
                {hideBalances ? (
                  <span className="tracking-[0.18em]">••••••</span>
                ) : !hasDisplayableBalance ? (
                  <span className="tracking-[0.18em]">••••</span>
                ) : (
                  `+$${balanceMetrics.accruedEarnings.toLocaleString('en-US', { minimumFractionDigits: 2 })}`
                )}
              </span>
              <div className="inline-flex items-center gap-2 rounded-md bg-[#EDE2C8]/80 border border-[#DAC69B] px-2.5 py-1.5 text-xs font-semibold text-[#3A2F18]">
                <Banknote className="w-3.5 h-3.5 text-[#8C6820] shrink-0" aria-hidden="true" />
                <span>Earned from 4.50% Daily Yield & Savings</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* --- MAIN DASHBOARD ACTIONS (LARGE, SMART & PROFESSIONAL BUTTONS) --- */}
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <div className="text-base font-black uppercase tracking-wider text-slate-950">Quick Banking Actions</div>
          {!isVerified && (
            <button
              onClick={() => setIsKycModalOpen(true)}
              className="inline-flex items-center gap-1.5 text-xs font-black text-amber-800 bg-amber-100 hover:bg-amber-200 border border-amber-300 px-3 py-1 rounded-full cursor-pointer transition-colors"
            >
              <Lock className="w-3.5 h-3.5" />
              <span>Actions Locked — Click to Verify</span>
            </button>
          )}
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-4 xl:grid-cols-8 gap-3 sm:gap-4">
          
          <button
            id="action-btn-deposit"
            onClick={() => handleProtectedAction(() => openModal('deposit'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-emerald-50/90 border-slate-300 hover:border-emerald-600'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-800 flex items-center justify-center group-hover:scale-110 group-hover:bg-emerald-600 group-hover:text-white transition-all shadow-sm">
              <Plus className="w-7 h-7 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Deposit</span>
              <span className="text-xs text-slate-700 font-bold block">{!isVerified ? 'Locked (Verify)' : 'Add Funds'}</span>
            </div>
          </button>

          <button
            id="action-btn-send"
            onClick={() => handleProtectedAction(() => openModal('send'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-emerald-50/90 border-slate-300 hover:border-emerald-600'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-slate-950 text-emerald-400 flex items-center justify-center group-hover:scale-110 group-hover:bg-emerald-600 group-hover:text-white transition-all shadow-sm">
              <Send className="w-6 h-6 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Send Money</span>
              <span className="text-xs text-slate-700 font-bold block">{!isVerified ? 'Locked (Verify)' : 'Transfer Funds'}</span>
            </div>
          </button>

          <button
            id="action-btn-receive"
            onClick={() => handleProtectedAction(() => openModal('receive'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-slate-50 border-slate-300 hover:border-slate-500'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-slate-100 text-slate-900 flex items-center justify-center group-hover:scale-110 group-hover:bg-slate-950 group-hover:text-white transition-all shadow-sm">
              <QrCode className="w-6 h-6 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Receive</span>
              <span className="text-xs text-slate-700 font-bold block">{!isVerified ? 'Locked (Verify)' : 'QR / Details'}</span>
            </div>
          </button>

          <button
            id="action-btn-withdraw"
            onClick={() => handleProtectedAction(() => openModal('withdraw'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-slate-50 border-slate-300 hover:border-slate-500'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-slate-100 text-slate-900 flex items-center justify-center group-hover:scale-110 group-hover:bg-slate-950 group-hover:text-white transition-all shadow-sm">
              <Landmark className="w-6 h-6 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Withdraw</span>
              <span className="text-xs text-slate-700 font-bold block">{!isVerified ? 'Locked (Verify)' : 'ACH / Wire / Card'}</span>
            </div>
          </button>

          <button
            id="action-btn-invest"
            onClick={() => handleProtectedAction(() => setCurrentView('investments'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-emerald-50/90 border-slate-300 hover:border-emerald-600'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-emerald-950 text-emerald-400 flex items-center justify-center group-hover:scale-110 group-hover:bg-emerald-600 group-hover:text-white transition-all shadow-sm">
              <TrendingUp className="w-6 h-6 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Invest (4.50%)</span>
              <span className="text-xs text-emerald-800 font-black block">{!isVerified ? 'Locked (Verify)' : '60-360D Term'}</span>
            </div>
          </button>

          <button
            id="action-btn-cards"
            onClick={() => handleProtectedAction(() => setCurrentView('cards'))}
            className={`p-5 sm:p-6 rounded-3xl bg-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-slate-50 border-slate-300 hover:border-slate-500'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-slate-950 text-white flex items-center justify-center group-hover:scale-110 group-hover:bg-slate-800 transition-all shadow-sm">
              <CreditCard className="w-6 h-6 stroke-[3]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Cards</span>
              <span className="text-xs text-slate-700 font-bold block">{!isVerified ? 'Locked (Verify)' : 'Manage Debit'}</span>
            </div>
          </button>

          <button
            id="action-btn-loans"
            onClick={() => handleProtectedAction(() => setCurrentView('loans'))}
            className={`p-5 sm:p-6 rounded-3xl bg-gradient-to-b from-amber-50/60 to-white border-2 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative ${
              !isVerified
                ? 'border-amber-300 hover:border-amber-500 bg-amber-50/20'
                : 'hover:bg-amber-50/90 border-amber-400 hover:border-amber-600'
            }`}
          >
            {!isVerified && (
              <span className="absolute top-2.5 right-2.5 p-1 rounded-full bg-amber-100 text-amber-800 border border-amber-300" title="Locked - KYC Required">
                <Lock className="w-3.5 h-3.5" />
              </span>
            )}
            <div className="w-14 h-14 rounded-2xl bg-amber-500 text-slate-950 flex items-center justify-center group-hover:scale-110 group-hover:bg-amber-600 group-hover:text-white transition-all shadow-sm">
              <Banknote className="w-7 h-7 stroke-[2.5]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Loans</span>
              <span className="text-xs text-amber-900 font-black block">{!isVerified ? 'Locked (Verify)' : '$1k – $1M USD'}</span>
            </div>
          </button>

          {/* Action Button 8: $1,000 Welcome Reward Button */}
          <button
            id="action-btn-welcome-reward"
            onClick={() => setIsRewardModalOpen(true)}
            className="p-5 sm:p-6 rounded-3xl bg-white border-2 border-amber-300 hover:border-amber-500 hover:bg-amber-50/40 shadow-md hover:shadow-xl active:translate-y-1 transition-all text-center flex flex-col items-center justify-center gap-3 group cursor-pointer relative"
          >
            <div className="w-14 h-14 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center group-hover:scale-110 group-hover:bg-amber-400 group-hover:text-slate-950 transition-all shadow-sm">
              <Gift className="w-7 h-7 stroke-[2.5]" />
            </div>
            <div>
              <span className="text-base font-black text-slate-950 block">Welcome Reward</span>
              <span className="text-xs text-amber-700 font-bold block">$1,000 Bonus</span>
            </div>
          </button>

        </div>
      </div>

      {/* --- $1,000 NEW USER WELCOME REWARD MODAL (OPENS ON BUTTON CLICK) --- */}
      <WelcomeRewardCard
        isOpen={isRewardModalOpen}
        onClose={() => setIsRewardModalOpen(false)}
        onOpenDeposit={() => handleProtectedAction(() => openModal('deposit'))}
      />

      {/* Monvera Christmas & New Year Grant Programme Banner */}
      <GrantProgrammeBanner onOpenGrants={() => setCurrentView('grants')} />

      {/* --- ACCOUNT SUMMARY (ACCOUNTS & BALANCES SECTION) --- */}
      <div className="space-y-5">
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-xl sm:text-2xl font-black text-slate-950">Account Summary & Balances</h3>
            <p className="text-xs sm:text-sm text-slate-800 font-bold">
              Institutional segregation across Checking, High-Yield Savings, Term Investment, and Liquidity Credit portfolios.
            </p>
          </div>
          <button
            onClick={() => setCurrentView('accounts')}
            className="text-xs sm:text-sm font-black text-emerald-800 hover:text-emerald-950 hover:underline flex items-center gap-1.5 bg-emerald-50 px-3.5 py-2 rounded-xl border border-emerald-300"
          >
            <span>Manage All Accounts</span>
            <ArrowRight className="w-4 h-4 font-black" />
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          
          {/* Card 1: Premier Checking Account */}
          <div className="p-6 sm:p-7 rounded-3xl bg-white border-2 border-slate-300 shadow-md space-y-5 flex flex-col justify-between hover:border-slate-400 transition-all">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-12 h-12 rounded-2xl bg-slate-950 text-white flex items-center justify-center shadow-sm">
                  <Wallet className="w-6 h-6" />
                </div>
                <span className="text-xs uppercase font-black text-emerald-900 bg-emerald-100 px-3 py-1 rounded-full border border-emerald-300">
                  CHECKING ACCOUNT
                </span>
              </div>
              <div>
                <h4 className="font-black text-slate-950 text-lg">Premier Checking Account</h4>
                <div className="text-xs font-mono font-bold text-slate-700 mt-0.5 notranslate" translate="no">
                  MVB •••• {currentUser.permanentAccountNumber.slice(-4)}
                </div>
                <p className="text-xs text-slate-800 font-medium mt-1">
                  Primary liquid operating account for day-to-day spending, card transactions, wires, and peer payments.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t-2 border-slate-200 space-y-1">
              <div className="text-xs text-slate-700 font-black uppercase tracking-wider font-mono">Available Checking Balance</div>
              <div className="text-2xl sm:text-3xl font-black font-mono text-slate-950 notranslate" translate="no">
                {hideBalances ? '••••••' : `$${balanceMetrics.checkingBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`}
              </div>
            </div>
          </div>

          {/* Card 2: High-Yield Treasury Savings Account (Clearly positioned as Savings Account) */}
          <div className="p-6 sm:p-7 rounded-3xl bg-gradient-to-b from-emerald-50/90 to-white border-2 border-emerald-500 shadow-md space-y-5 flex flex-col justify-between ring-2 ring-emerald-500/20">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-12 h-12 rounded-2xl bg-emerald-600 text-white flex items-center justify-center shadow-sm">
                  <Landmark className="w-6 h-6" />
                </div>
                <span className="text-xs uppercase font-black text-emerald-950 bg-emerald-200 px-3 py-1 rounded-full border border-emerald-400 shadow-xs">
                  SAVINGS • 4.85% APY
                </span>
              </div>
              <div>
                <h4 className="font-black text-slate-950 text-lg">High-Yield Treasury Savings</h4>
                <div className="text-xs font-mono font-bold text-emerald-900 mt-0.5">
                  MVB •••• {savingsAcc?.accountNumber.slice(-4) || '9991'}
                </div>
                <p className="text-xs text-slate-800 font-medium mt-1">
                  High-yield savings account earning 4.85% APY compound interest daily with full instant liquidity.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t-2 border-emerald-200 space-y-1">
              <div className="text-xs text-emerald-900 font-black uppercase tracking-wider font-mono">Current Savings Balance</div>
              <div className="text-2xl sm:text-3xl font-black font-mono text-emerald-950">
                {hideBalances ? '••••••' : `$${balanceMetrics.savingsBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`}
              </div>
            </div>
          </div>

          {/* Card 3: Capital Term Investments */}
          <div className="p-6 sm:p-7 rounded-3xl bg-white border-2 border-slate-300 shadow-md space-y-5 flex flex-col justify-between hover:border-slate-400 transition-all">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-12 h-12 rounded-2xl bg-slate-950 text-emerald-400 flex items-center justify-center shadow-sm">
                  <TrendingUp className="w-6 h-6" />
                </div>
                <span className="text-xs uppercase font-black text-slate-900 bg-slate-200 px-3 py-1 rounded-full border border-slate-300">
                  INVESTMENTS
                </span>
              </div>
              <div>
                <h4 className="font-black text-slate-950 text-lg">Capital Term Investments</h4>
                <div className="text-xs font-mono font-bold text-slate-700 mt-0.5">
                  Active Sovereign Terms (60-360D)
                </div>
                <p className="text-xs text-slate-800 font-medium mt-1">
                  Fixed sovereign term contracts generating guaranteed 4.50% daily interest until maturity.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t-2 border-slate-200 space-y-1">
              <div className="text-xs text-slate-700 font-black uppercase tracking-wider font-mono">Total Invested Principal</div>
              <div className="text-2xl sm:text-3xl font-black font-mono text-emerald-700">
                {hideBalances ? '••••••' : `$${balanceMetrics.investedBalance.toLocaleString('en-US', { minimumFractionDigits: 2 })}`}
              </div>
            </div>
          </div>

          {/* Card 4: Monvera Credit & Loans Facility */}
          <div className="p-6 sm:p-7 rounded-3xl bg-gradient-to-b from-amber-50/60 to-white border-2 border-amber-400 shadow-md space-y-5 flex flex-col justify-between hover:border-amber-500 transition-all">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <div className="w-12 h-12 rounded-2xl bg-amber-500 text-slate-950 flex items-center justify-center shadow-sm">
                  <Banknote className="w-6 h-6" />
                </div>
                <span className="text-xs uppercase font-black text-amber-950 bg-amber-200 px-3 py-1 rounded-full border border-amber-400">
                  CREDIT & LOANS
                </span>
              </div>
              <div>
                <h4 className="font-black text-slate-950 text-lg">Institutional Credit Line</h4>
                <div className="text-xs font-mono font-bold text-amber-900 mt-0.5">
                  $1,000 to $1,000,000 Facility
                </div>
                <p className="text-xs text-slate-800 font-medium mt-1">
                  Transaction-based loan eligibility. Disbursed directly into your checking account upon Monvera approval.
                </p>
              </div>
            </div>

            <div className="pt-3 border-t-2 border-amber-200 space-y-2">
              <div className="flex justify-between items-center">
                <div className="text-xs text-slate-700 font-black uppercase tracking-wider font-mono">Credit Status</div>
                <span className="text-xs font-black text-emerald-800 font-mono">Instant Apply</span>
              </div>
              <button
                onClick={() => setCurrentView('loans')}
                className="w-full py-2.5 rounded-xl bg-slate-950 hover:bg-slate-850 text-white text-xs font-black flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-sm"
              >
                <span>Apply / Manage Loans</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

        </div>
      </div>

      {/* --- RECENT TRANSACTIONS LEDGER FEED --- */}
      <div className="space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center space-x-2">
              <h3 className="text-xl sm:text-2xl font-black text-slate-950">Recent Transaction History</h3>
              <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900 border border-emerald-300">
                Live Feed
              </span>
            </div>
            <p className="text-xs sm:text-sm text-slate-800 font-bold mt-0.5">
              Verified records of incoming credits, debits, peer transfers, and deposits with immutable reference hashes.
            </p>
          </div>
          <button
            onClick={() => setCurrentView('transactions')}
            className="text-xs sm:text-sm font-black text-sky-800 hover:text-sky-950 hover:underline flex items-center gap-1.5 bg-sky-50 hover:bg-sky-100 px-4 py-2 rounded-xl border border-sky-300 transition-colors shrink-0"
          >
            <span>View All & Filter</span>
            <ArrowRight className="w-4 h-4 font-black" />
          </button>
        </div>

        <div className="bg-white rounded-3xl border-2 border-slate-300 shadow-md overflow-hidden">
          {recentTransactions.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-600 font-bold">
              Your transaction history will appear here as soon as transactions occur.
            </div>
          ) : (
            <div className="divide-y-2 divide-slate-100">
              {recentTransactions.map((tx) => {
                const {
                  isInternalTransfer,
                  isCredit,
                  sourceAccountLabel,
                  destAccountLabel,
                } = classifyOverviewTransaction(
                  tx,
                  currentUser?.id,
                  effectiveUid,
                  currentUser?.permanentAccountNumber
                );

                const dateObj = new Date(tx.createdAt);
                const formattedDate = dateObj.toLocaleDateString('en-US', {
                  month: 'short',
                  day: 'numeric',
                  year: 'numeric',
                });
                const formattedTime = dateObj.toLocaleTimeString('en-US', {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                  hour12: true,
                });

                const cleanSenderName = (tx.senderName || '').replace(/\s*\(Admin\)/i, '').trim();
                const cleanRecipName = (tx.recipientName || '').replace(/\s*\(Admin\)/i, '').trim();
                const partyName = isCredit
                  ? cleanSenderName || (tx.type === 'DEPOSIT' ? 'Direct ACH Infusion' : 'Bennett Johnson')
                  : cleanRecipName || (tx.type === 'WITHDRAWAL' ? 'External Institution' : 'Commercial Merchant');

                const displayDescription = formatCustomerTransactionDescription(tx, cleanSenderName);

                return (
                  <div
                    key={tx.id}
                    onClick={() => setSelectedTx(tx)}
                    className="p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-slate-50 transition-colors cursor-pointer group"
                  >
                    {/* Left Details */}
                    <div className="flex items-start sm:items-center gap-4 min-w-0">
                      <div
                        className={`w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 shadow-sm transition-transform group-hover:scale-105 ${
                          isInternalTransfer
                            ? 'bg-sky-50 text-sky-700 border-2 border-sky-200'
                            : isCredit
                            ? 'bg-emerald-100 text-emerald-800 border-2 border-emerald-300'
                            : 'bg-slate-100 text-slate-900 border-2 border-slate-200'
                        }`}
                      >
                        {isInternalTransfer ? (
                          <ArrowRightLeft className="w-6 h-6 stroke-[2.5]" />
                        ) : isCredit ? (
                          <ArrowDownLeft className="w-6 h-6 stroke-[2.5]" />
                        ) : (
                          <ArrowUpRight className="w-6 h-6 stroke-[2.5]" />
                        )}
                      </div>

                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-base font-black text-slate-950 group-hover:text-sky-700 transition-colors truncate">
                            {displayDescription}
                          </span>
                          <span
                            className={`text-[11px] font-black px-2.5 py-0.5 rounded-full uppercase tracking-wider ${
                              isInternalTransfer
                                ? 'bg-sky-100 text-sky-900 border border-sky-300'
                                : isCredit
                                ? 'bg-emerald-100 text-emerald-900 border border-emerald-300'
                                : 'bg-slate-200 text-slate-900'
                            }`}
                          >
                            {isInternalTransfer ? 'Internal' : isCredit ? 'Credit' : 'Debit'}
                          </span>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-700 font-bold">
                          <span className="text-slate-900">
                            {isInternalTransfer
                              ? `${sourceAccountLabel} → ${destAccountLabel}`
                              : tx.type === 'WIRE_CHECK_WITHDRAWAL'
                              ? `Wire Check Withdrawal • ${tx.metadata?.bankName || cleanRecipName || 'Destination Bank'}${tx.metadata?.destinationBankAccountNumberMasked ? ` (${tx.metadata.destinationBankAccountNumberMasked})` : ''}`
                              : tx.type === 'CHECK_WITHDRAWAL'
                              ? `Payee: ${partyName}`
                              : isCredit
                              ? `From: ${partyName}`
                              : `To: ${partyName}`}
                          </span>
                          {tx.type === 'CHECK_WITHDRAWAL' && tx.metadata?.checkNumber && (
                            <>
                              <span>•</span>
                              <span className="text-slate-700 font-mono">
                                Check Withdrawal (#{tx.metadata.checkNumber})
                              </span>
                            </>
                          )}
                          {tx.type === 'WIRE_CHECK_WITHDRAWAL' && (
                            <>
                              {tx.metadata?.sourceAccountType && (
                                <>
                                  <span>•</span>
                                  <span className="text-slate-700 font-mono">
                                    {tx.metadata.sourceAccountType}
                                  </span>
                                </>
                              )}
                              <span>•</span>
                              <span
                                className={`px-2 py-0.5 rounded-md font-mono text-[10px] uppercase ${
                                  tx.metadata?.checkProcessingStatus === 'DELIVERED'
                                    ? 'bg-emerald-100 text-emerald-900'
                                    : 'bg-amber-100 text-amber-900'
                                }`}
                              >
                                {tx.metadata?.checkProcessingStatus === 'DELIVERED'
                                  ? 'DELIVERED'
                                  : 'REQUESTED (5 business days)'}
                              </span>
                            </>
                          )}
                          <span>•</span>
                          <span className="text-slate-600 font-mono">{tx.referenceNumber}</span>
                        </div>

                        <div className="flex items-center space-x-1 text-xs text-slate-600 font-bold">
                          <Clock className="w-3.5 h-3.5 text-sky-700" />
                          <span>{formattedDate} at {formattedTime}</span>
                        </div>
                      </div>
                    </div>

                    {/* Right Amount & Receipt Button */}
                    <div className="flex items-center justify-between sm:justify-end sm:space-x-4 pl-16 sm:pl-0">
                      <div className="text-left sm:text-right space-y-0.5">
                        <div
                          className={`text-lg sm:text-xl font-black font-mono tracking-tight ${
                            isInternalTransfer ? 'text-slate-950' : isCredit ? 'text-emerald-700' : 'text-slate-950'
                          }`}
                        >
                          {isInternalTransfer ? '' : isCredit ? '+' : '-'}$
                          {tx.amount.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                          <span className="text-xs text-slate-700 font-sans ml-1">USD</span>
                        </div>
                        <span
                          className={`inline-block text-[10px] font-black px-2 py-0.5 rounded-full border font-mono ${
                            tx.status === 'REVERSED'
                              ? 'text-sky-900 bg-sky-100 border-sky-300'
                              : 'uppercase text-emerald-950 bg-emerald-100 border-emerald-300'
                          }`}
                        >
                          {tx.status === 'REVERSED'
                            ? 'Transaction was reversed.'
                            : tx.type === 'WITHDRAWAL' && tx.status === 'PENDING'
                            ? 'Successful'
                            : tx.status}
                        </span>
                      </div>

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedTx(tx);
                        }}
                        className="px-3.5 py-2 rounded-xl text-xs font-black text-sky-800 bg-sky-50 hover:bg-sky-100 border border-sky-300 flex items-center space-x-1.5 shadow-2xs transition-colors shrink-0 cursor-pointer"
                      >
                        <FileText className="w-4 h-4" />
                        <span>Receipt</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Official Transaction Receipt Modal */}
      {selectedTx && (
        <TransactionReceiptModal
          transaction={selectedTx}
          currentUser={currentUser}
          onClose={() => setSelectedTx(null)}
        />
      )}

      {/* KYC Verification Modal */}
      <KycVerificationModal
        isOpen={isKycModalOpen}
        onClose={() => setIsKycModalOpen(false)}
      />

    </div>
  );
};

