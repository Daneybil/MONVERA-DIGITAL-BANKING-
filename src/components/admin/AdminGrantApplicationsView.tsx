import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  CheckCircle2,
  Clock,
  Eye,
  Filter,
  Globe,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
  XCircle,
  AlertCircle,
  Banknote,
  CreditCard,
  History,
  MessageSquare,
  Plus,
  ShieldOff,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { grantApi } from '../../services/grantApi';
import { useAuth } from '../../context/AuthContext';
import {
  MONVERA_GRANT_PROGRAMME_CONFIG,
  normalizeGrantAdminSummaryScope,
  type AdminGrantReserveProvisionPayload,
  type GrantAdminSummaryCounts,
  type GrantAdminSummaryScope,
  type GrantApplicationAdminView,
  type GrantApplicationStatus,
  type GrantFundingReserveSummary,
  type GrantReserveLedgerEntry,
} from '../../types/grant';

export interface GrantApplicantSupportTarget {
  userId: string;
  referenceNumber: string;
  fullLegalName: string;
  username?: string | null;
}

interface AdminGrantApplicationsViewProps {
  onRefreshData?: () => void;
  onMessageApplicant?: (applicant: GrantApplicantSupportTarget) => void;
}

const STATUS_BADGE: Record<
  GrantApplicationStatus,
  { label: string; className: string }
> = {
  PENDING_REVIEW: {
    label: 'Pending Review',
    className: 'bg-amber-100 text-amber-900 border-amber-300',
  },
  UNDER_REVIEW: {
    label: 'Under Review',
    className: 'bg-sky-100 text-sky-900 border-sky-300',
  },
  APPROVED: {
    label: 'Approved',
    className: 'bg-emerald-100 text-emerald-900 border-emerald-300',
  },
  REJECTED: {
    label: 'Rejected',
    className: 'bg-rose-100 text-rose-900 border-rose-300',
  },
  PAYMENT_PROCESSING: {
    label: 'Payment Processing',
    className: 'bg-cyan-100 text-cyan-900 border-cyan-300',
  },
  PAID: {
    label: 'Paid',
    className: 'bg-emerald-600 text-white border-emerald-700',
  },
};

function formatUsd(val?: number | null): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDate(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const AdminGrantApplicationsView: React.FC<AdminGrantApplicationsViewProps> = ({
  onRefreshData,
  onMessageApplicant,
}) => {
  const { refreshBalance } = useAuth();

  const [applications, setApplications] = useState<GrantApplicationAdminView[]>([]);
  const [summary, setSummary] = useState<GrantAdminSummaryCounts>({
    total: 0,
    pendingReview: 0,
    underReview: 0,
    approved: 0,
    rejected: 0,
    paymentProcessing: 0,
    paid: 0,
  });
  const [summaryScope, setSummaryScope] = useState<GrantAdminSummaryScope>('COMPLETE');
  const [fundingReserve, setFundingReserve] = useState<GrantFundingReserveSummary | null>(null);
  const [reserveHistory, setReserveHistory] = useState<GrantReserveLedgerEntry[]>([]);
  const [showReserveControls, setShowReserveControls] = useState<boolean>(false);
  const [reserveModalMode, setReserveModalMode] = useState<'DEPOSIT' | 'AUTHORIZE' | 'REVOKE' | null>(null);
  const [reserveAmountInput, setReserveAmountInput] = useState<string>('');
  const [reserveSourceInput, setReserveSourceInput] = useState<string>('');
  const [reserveRefInput, setReserveRefInput] = useState<string>('');
  const [reserveNotesInput, setReserveNotesInput] = useState<string>('');
  const [reserveAuthorizeOnDeposit, setReserveAuthorizeOnDeposit] = useState<boolean>(false);
  const [reserveConfirmAuth, setReserveConfirmAuth] = useState<boolean>(false);
  const [isReserveSubmitting, setIsReserveSubmitting] = useState<boolean>(false);
  const [reserveFeedback, setReserveFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | GrantApplicationStatus>('ALL');

  const GRANT_PAGE_SIZE = 50;

  const mergeApplicationsDeduped = (
    existing: GrantApplicationAdminView[],
    incoming: GrantApplicationAdminView[]
  ): GrantApplicationAdminView[] => {
    const byId = new Map<string, GrantApplicationAdminView>();
    for (const app of existing) byId.set(app.id, app);
    for (const app of incoming) byId.set(app.id, app);
    return Array.from(byId.values()).sort(
      (a, b) => new Date(b.submittedAt).getTime() - new Date(a.submittedAt).getTime()
    );
  };

  const computeSummaryFromApplications = (
    list: GrantApplicationAdminView[]
  ): GrantAdminSummaryCounts => ({
    total: list.length,
    pendingReview: list.filter((a) => a.status === 'PENDING_REVIEW').length,
    underReview: list.filter((a) => a.status === 'UNDER_REVIEW').length,
    approved: list.filter((a) => a.status === 'APPROVED').length,
    rejected: list.filter((a) => a.status === 'REJECTED').length,
    paymentProcessing: list.filter((a) => a.status === 'PAYMENT_PROCESSING').length,
    paid: list.filter((a) => a.status === 'PAID').length,
  });

  const [inspectApp, setInspectApp] = useState<GrantApplicationAdminView | null>(null);
  const [actionModal, setActionModal] = useState<{
    type: 'UNDER_REVIEW' | 'APPROVE' | 'REJECT' | 'PAYMENT_PROCESSING' | 'PAID';
    app: GrantApplicationAdminView;
  } | null>(null);
  const [approvedAmountInput, setApprovedAmountInput] = useState<string>('');
  const [rejectionReasonInput, setRejectionReasonInput] = useState<string>('');
  const [reviewNotesInput, setReviewNotesInput] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  const loadGrantQueue = async (filterOverride?: 'ALL' | GrantApplicationStatus) => {
    setIsLoading(true);
    setLoadError(null);
    setLoadMoreError(null);
    const activeFilter = filterOverride ?? statusFilter;
    try {
      const res = await grantApi.getAdminGrantApplications({
        limit: GRANT_PAGE_SIZE,
        ...(activeFilter !== 'ALL' ? { status: activeFilter } : {}),
      });
      const pageApps = mergeApplicationsDeduped([], res.applications || []);
      const resolvedScope = res.summary ? normalizeGrantAdminSummaryScope(res.summaryScope) : 'PAGE_ONLY';
      setApplications(pageApps);
      setSummary(res.summary || computeSummaryFromApplications(pageApps));
      setSummaryScope(resolvedScope);
      setFundingReserve(res.fundingReserve || null);
      setReserveHistory(res.reserveHistory || []);
      setHasMore(Boolean(res.pagination?.hasMore && res.pagination?.nextCursor));
      setNextCursor(res.pagination?.nextCursor || null);
    } catch (err: any) {
      setLoadError(err?.message || 'Unable to retrieve grant applications from server.');
      setHasMore(false);
      setNextCursor(null);
    } finally {
      setIsLoading(false);
    }
  };

  const handleLoadMoreGrants = async () => {
    if (isLoadingMore || isLoading || !hasMore || !nextCursor) return;
    setIsLoadingMore(true);
    setLoadMoreError(null);
    try {
      const res = await grantApi.getAdminGrantApplications({
        limit: GRANT_PAGE_SIZE,
        cursor: nextCursor,
        ...(statusFilter !== 'ALL' ? { status: statusFilter } : {}),
      });
      const incoming = res.applications || [];
      const mergedSnapshot = mergeApplicationsDeduped(applications, incoming);
      setApplications(mergedSnapshot);
      const incomingScope = res.summary ? normalizeGrantAdminSummaryScope(res.summaryScope) : 'PAGE_ONLY';
      if (incomingScope === 'COMPLETE' && res.summary) {
        setSummary(res.summary);
        setSummaryScope('COMPLETE');
      } else {
        setSummary(computeSummaryFromApplications(mergedSnapshot));
        setSummaryScope('PAGE_ONLY');
      }
      if (res.fundingReserve) setFundingReserve(res.fundingReserve);
      if (res.reserveHistory) setReserveHistory(res.reserveHistory);

      const newCursor = res.pagination?.nextCursor || null;
      const moreAvailable = Boolean(
        res.pagination?.hasMore && newCursor && newCursor !== nextCursor && incoming.length > 0
      );
      setHasMore(moreAvailable);
      setNextCursor(moreAvailable ? newCursor : null);
    } catch (err: any) {
      setLoadMoreError(err?.message || 'Unable to load additional grant applications.');
    } finally {
      setIsLoadingMore(false);
    }
  };

  useEffect(() => {
    loadGrantQueue(statusFilter);
  }, [statusFilter]);

  const openReserveModal = (mode: 'DEPOSIT' | 'AUTHORIZE' | 'REVOKE') => {
    setReserveFeedback(null);
    setReserveAmountInput('');
    setReserveSourceInput(fundingReserve?.verifiedFundingSource || '');
    setReserveRefInput('');
    setReserveNotesInput('');
    setReserveAuthorizeOnDeposit(false);
    setReserveConfirmAuth(false);
    setReserveModalMode(mode);
  };

  const handleReserveSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reserveModalMode || isReserveSubmitting) return;
    setReserveFeedback(null);

    const payload: AdminGrantReserveProvisionPayload = {
      mode: reserveModalMode,
      notes: reserveNotesInput.trim() || undefined,
    };

    if (reserveModalMode === 'DEPOSIT') {
      const parsedAmount = Number(reserveAmountInput);
      if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100_000_000) {
        setReserveFeedback({
          type: 'error',
          message: 'Enter a valid deposit amount between $0.01 and $100,000,000.00 USD.',
        });
        return;
      }
      if (reserveSourceInput.trim().length < 3) {
        setReserveFeedback({
          type: 'error',
          message: 'Verified funding source name is required (at least 3 characters).',
        });
        return;
      }
      if (reserveRefInput.trim().length < 3) {
        setReserveFeedback({
          type: 'error',
          message: 'A unique funding reference code is required (at least 3 characters).',
        });
        return;
      }
      if (reserveAuthorizeOnDeposit && !reserveConfirmAuth) {
        setReserveFeedback({
          type: 'error',
          message: 'Please confirm explicit authorization checkbox to activate reserve disbursement.',
        });
        return;
      }
      payload.amount = Number(parsedAmount.toFixed(2));
      payload.verifiedFundingSource = reserveSourceInput.trim();
      payload.fundingReference = reserveRefInput.trim();
      payload.authorizeUsage = reserveAuthorizeOnDeposit;
      payload.confirmExplicitAuthorization = reserveAuthorizeOnDeposit ? reserveConfirmAuth : false;
    } else if (reserveModalMode === 'AUTHORIZE') {
      if (!reserveConfirmAuth) {
        setReserveFeedback({
          type: 'error',
          message: 'Please confirm explicit authorization before enabling grant disbursements.',
        });
        return;
      }
      if (reserveSourceInput.trim().length >= 3) {
        payload.verifiedFundingSource = reserveSourceInput.trim();
      }
      if (reserveRefInput.trim().length >= 3) {
        payload.fundingReference = reserveRefInput.trim();
      }
      payload.confirmExplicitAuthorization = true;
    }

    setIsReserveSubmitting(true);
    try {
      const res = await grantApi.provisionGrantFundingReserve(payload);
      setActionFeedback({ type: 'success', message: res.message });
      setReserveModalMode(null);
      await loadGrantQueue();
      onRefreshData?.();
    } catch (err: any) {
      setReserveFeedback({
        type: 'error',
        message: err?.message || 'Unable to update grant funding reserve.',
      });
    } finally {
      setIsReserveSubmitting(false);
    }
  };

  const handleMessageApplicant = (app: GrantApplicationAdminView) => {
    if (!onMessageApplicant) return;
    onMessageApplicant({
      userId: app.userId,
      referenceNumber: app.referenceNumber,
      fullLegalName: app.fullLegalName,
      username: app.applicantUsername ?? null,
    });
  };

  const filteredApplications = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return applications.filter((app) => {
      if (statusFilter !== 'ALL' && app.status !== statusFilter) return false;
      if (!q) return true;
      return (
        app.referenceNumber.toLowerCase().includes(q) ||
        app.fullLegalName.toLowerCase().includes(q) ||
        (app.applicantUsername || '').toLowerCase().includes(q) ||
        app.userId.toLowerCase().includes(q) ||
        app.email.toLowerCase().includes(q) ||
        app.phone.toLowerCase().includes(q) ||
        app.country.toLowerCase().includes(q) ||
        app.purpose.toLowerCase().includes(q) ||
        app.permanentAccountNumber.toLowerCase().includes(q)
      );
    });
  }, [applications, searchQuery, statusFilter]);

  const openActionModal = (
    type: 'UNDER_REVIEW' | 'APPROVE' | 'REJECT' | 'PAYMENT_PROCESSING' | 'PAID',
    app: GrantApplicationAdminView
  ) => {
    setModalError(null);
    setActionFeedback(null);
    setApprovedAmountInput(String(app.approvedAmount ?? app.requestedAmount));
    setRejectionReasonInput('');
    setReviewNotesInput(app.reviewNotes || '');
    setActionModal({ type, app });
  };

  const closeActionModal = () => {
    if (submittingRef.current || isSubmitting) return;
    setModalError(null);
    setActionModal(null);
  };

  const handleConfirmAction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actionModal || submittingRef.current || isSubmitting) return;

    const { type, app } = actionModal;
    if (type === 'PAID' && (app.status === 'PAID' || app.credited)) {
      setModalError('This grant application has already been disbursed and marked Paid.');
      return;
    }

    submittingRef.current = true;
    setIsSubmitting(true);
    setModalError(null);
    setActionFeedback(null);

    try {
      if (type === 'UNDER_REVIEW' || type === 'APPROVE' || type === 'REJECT') {
        let approvedAmount: number | undefined;
        if (type === 'APPROVE') {
          const parsed = Number(approvedAmountInput);
          if (
            !Number.isFinite(parsed) ||
            parsed < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
            parsed > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd
          ) {
            setModalError(
              `Final approved amount must be between $${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')} and $${MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD.`
            );
            return;
          }
          if (parsed > app.requestedAmount) {
            setModalError(
              `Final approved amount cannot exceed the applicant's requested amount (${formatUsd(app.requestedAmount)}).`
            );
            return;
          }
          approvedAmount = Number(parsed.toFixed(2));
        }

        if (type === 'REJECT' && rejectionReasonInput.trim().length < 5) {
          setModalError('A clear, non-empty rejection reason (at least 5 characters) is required.');
          return;
        }

        const res = await grantApi.reviewGrantApplicationAdmin(app.id, {
          decision: type,
          approvedAmount,
          rejectionReason: type === 'REJECT' ? rejectionReasonInput.trim() : undefined,
          reviewNotes: reviewNotesInput.trim() || undefined,
        });

        setActionFeedback({ type: 'success', message: res.message });
        if (inspectApp?.id === app.id) {
          setInspectApp(res.application);
        }
        setModalError(null);
        setActionModal(null);
        await loadGrantQueue();
        if (res.creditedNow) {
          refreshBalance().catch(() => {});
        }
        onRefreshData?.();
      } else {
        const res = await grantApi.updateGrantPaymentStatusAdmin(app.id, {
          paymentStatus: type,
          reviewNotes: reviewNotesInput.trim() || undefined,
        });
        setActionFeedback({
          type: 'success',
          message: res.message,
        });
        if (inspectApp?.id === app.id) {
          setInspectApp(res.application);
        }
        setModalError(null);
        setActionModal(null);
        await loadGrantQueue();
        if (res.creditedNow) {
          refreshBalance().catch(() => {});
        }
        onRefreshData?.();
      }
    } catch (err: any) {
      setModalError(err?.message || 'Unable to complete action.');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div id="admin-grant-applications-view" className="space-y-6 animate-in fade-in duration-150">
      {/* Header & Refresh */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="w-10 h-10 rounded-xl bg-slate-900 text-amber-400 flex items-center justify-center shadow-sm">
              <Award className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-xl sm:text-2xl font-black text-slate-950">Grant Applications</h2>
              <p className="text-xs sm:text-sm text-slate-600 font-medium">
                {MONVERA_GRANT_PROGRAMME_CONFIG.programmeName} — Review Queue &amp; Authorized Disbursement Control
              </p>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => loadGrantQueue()}
          disabled={isLoading}
          className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60 self-start sm:self-auto"
        >
          <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Refresh Queue</span>
        </button>
      </div>

      {/* Funding Reserve Safety Banner & Controls */}
      <div
        className={`rounded-2xl border-2 text-xs overflow-hidden ${
          fundingReserve?.fundingAuthorized
            ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
            : 'bg-amber-50 border-amber-300 text-amber-950'
        }`}
      >
        <div className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start sm:items-center gap-2.5">
            {fundingReserve?.fundingAuthorized ? (
              <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0" />
            ) : (
              <ShieldAlert className="w-5 h-5 text-amber-700 shrink-0" />
            )}
            <div>
              <div className="font-black">
                {fundingReserve?.fundingAuthorized
                  ? `Verified Grant Reserve Active (${fundingReserve.verifiedFundingSource})`
                  : 'Grant Funding Reserve Pending Formal Verification ($0.00 Authorized)'}
              </div>
              <p className="font-medium mt-0.5">
                {fundingReserve?.fundingAuthorized
                  ? `Available authorized grant reserve: ${formatUsd(fundingReserve.availableBalance)} USD. Approved disbursements credit customer accounts atomically with idempotency protection.`
                  : 'Funding protection is active: approving an application records the approved amount and status safely, while balance crediting and Paid status remain locked until verified funding is provisioned.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <div className="font-mono font-black text-sm">
              Reserve: {formatUsd(fundingReserve?.availableBalance ?? 0)}
            </div>
            <button
              type="button"
              onClick={() => setShowReserveControls((prev) => !prev)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold transition-colors cursor-pointer"
            >
              <span>Funding Reserve Controls</span>
              {showReserveControls ? (
                <ChevronUp className="w-3.5 h-3.5" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {showReserveControls && (
          <div className="border-t border-slate-200/80 bg-white p-4 space-y-4 text-slate-900">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase text-slate-500">Available Balance</div>
                <div className="font-mono font-black text-base text-slate-950 mt-0.5">
                  {formatUsd(fundingReserve?.availableBalance ?? 0)}
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5">
                  Status:{' '}
                  <strong className={fundingReserve?.fundingAuthorized ? 'text-emerald-700' : 'text-amber-700'}>
                    {fundingReserve?.fundingAuthorized ? 'AUTHORIZED' : 'NOT AUTHORIZED'}
                  </strong>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase text-slate-500">Verified Source</div>
                <div className="font-bold text-slate-900 mt-0.5 truncate" title={fundingReserve?.verifiedFundingSource || ''}>
                  {fundingReserve?.verifiedFundingSource || 'Not provisioned'}
                </div>
                <div className="text-[10px] font-mono text-slate-500 mt-0.5 truncate">
                  Ref: {fundingReserve?.latestFundingReference || '—'}
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase text-slate-500">Cumulative Totals</div>
                <div className="font-mono font-bold text-emerald-700 mt-0.5">
                  In: {formatUsd(fundingReserve?.totalDeposited ?? 0)}
                </div>
                <div className="font-mono font-bold text-slate-700 mt-0.5">
                  Out: {formatUsd(fundingReserve?.totalDisbursed ?? 0)}
                </div>
              </div>

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div className="text-[10px] font-bold uppercase text-slate-500">Authorization Audit</div>
                {fundingReserve?.fundingAuthorized ? (
                  <>
                    <div className="text-[11px] font-bold text-emerald-800 mt-0.5 truncate">
                      {fundingReserve.authorizedByEmail || fundingReserve.authorizedByUid || 'Authorized Admin'}
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                      {formatDate(fundingReserve.authorizedAt)}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="text-[11px] font-bold text-amber-800 mt-0.5 truncate">
                      {fundingReserve?.revokedAt
                        ? `Revoked by ${fundingReserve.revokedByEmail || fundingReserve.revokedByUid || 'Admin'}`
                        : 'Pending explicit authorization'}
                    </div>
                    <div className="text-[10px] font-mono text-slate-500 mt-0.5">
                      {formatDate(fundingReserve?.revokedAt || fundingReserve?.updatedAt)}
                    </div>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => openReserveModal('DEPOSIT')}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Record Funding Deposit</span>
              </button>

              {!fundingReserve?.fundingAuthorized && (
                <button
                  type="button"
                  disabled={!fundingReserve || (fundingReserve.availableBalance ?? 0) <= 0}
                  onClick={() => openReserveModal('AUTHORIZE')}
                  title={
                    !fundingReserve || (fundingReserve.availableBalance ?? 0) <= 0
                      ? 'Record a verified funding deposit before authorizing disbursements.'
                      : 'Authorize verified reserve for approved grant disbursements.'
                  }
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-200 disabled:text-slate-500 disabled:cursor-not-allowed text-white text-xs font-bold cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Authorize Reserve</span>
                </button>
              )}

              {fundingReserve?.fundingAuthorized && (
                <button
                  type="button"
                  onClick={() => openReserveModal('REVOKE')}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
                >
                  <ShieldOff className="w-3.5 h-3.5" />
                  <span>Revoke Authorization</span>
                </button>
              )}
            </div>

            {/* Append-Only Reserve Ledger History */}
            <div className="space-y-2 pt-2 border-t border-slate-100">
              <div className="flex items-center gap-1.5 text-[11px] font-black uppercase text-slate-700">
                <History className="w-3.5 h-3.5 text-slate-500" />
                <span>Reserve Ledger &amp; Authorization History</span>
              </div>
              {reserveHistory.length === 0 ? (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-[11px] text-slate-500 font-medium">
                  No reserve ledger entries have been recorded yet.
                </div>
              ) : (
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 font-mono uppercase text-[10px] text-slate-600">
                        <th className="py-2 px-3">Action</th>
                        <th className="py-2 px-3">Amount</th>
                        <th className="py-2 px-3">Balance After</th>
                        <th className="py-2 px-3">Source / Ref</th>
                        <th className="py-2 px-3">Actor</th>
                        <th className="py-2 px-3">Timestamp</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {reserveHistory.map((entry) => (
                        <tr key={entry.id} className="hover:bg-slate-50/70">
                          <td className="py-2 px-3 font-mono font-bold text-slate-900">{entry.action}</td>
                          <td
                            className={`py-2 px-3 font-mono font-bold ${
                              entry.amount > 0
                                ? 'text-emerald-700'
                                : entry.amount < 0
                                ? 'text-rose-700'
                                : 'text-slate-600'
                            }`}
                          >
                            {entry.amount > 0 ? `+${formatUsd(entry.amount)}` : entry.amount < 0 ? `-${formatUsd(Math.abs(entry.amount))}` : '—'}
                          </td>
                          <td className="py-2 px-3 font-mono text-slate-800">{formatUsd(entry.balanceAfter)}</td>
                          <td className="py-2 px-3 text-slate-700">
                            <div>{entry.fundingSource || '—'}</div>
                            {entry.fundingReference && (
                              <div className="font-mono text-[10px] text-slate-500">{entry.fundingReference}</div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-slate-600">{entry.actorEmail || entry.actorUid}</td>
                          <td className="py-2 px-3 font-mono text-slate-500 whitespace-nowrap">
                            {formatDate(entry.timestamp)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Summary Counters */}
      {(() => {
        const isPageOnlySummary = summaryScope !== 'COMPLETE';
        const scopeLabelSuffix = isPageOnlySummary ? ' (Current Page)' : '';
        return (
          <div className="space-y-2">
            {isPageOnlySummary && (
              <div
                role="status"
                className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs font-medium flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <span>
                  <strong className="font-bold">Current-page counts only:</strong> Complete filtered totals are temporarily unavailable. Figures below reflect only the loaded application page(s), not all matching grant records.
                </span>
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-slate-500">
                  {isPageOnlySummary ? 'Applications Shown' : 'Total Applications'}
                </div>
                <div className="text-2xl font-black font-mono text-slate-950 mt-1">{summary.total}</div>
              </div>
              <div className="p-4 rounded-2xl bg-amber-50/70 border border-amber-200 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-amber-800">
                  {`Pending Review${scopeLabelSuffix}`}
                </div>
                <div className="text-2xl font-black font-mono text-amber-950 mt-1">{summary.pendingReview}</div>
              </div>
              <div className="p-4 rounded-2xl bg-sky-50/70 border border-sky-200 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-sky-800">
                  {`Under Review${scopeLabelSuffix}`}
                </div>
                <div className="text-2xl font-black font-mono text-sky-950 mt-1">{summary.underReview}</div>
              </div>
              <div className="p-4 rounded-2xl bg-emerald-50/70 border border-emerald-200 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-emerald-800">
                  {`Approved${scopeLabelSuffix}`}
                </div>
                <div className="text-2xl font-black font-mono text-emerald-950 mt-1">{summary.approved}</div>
              </div>
              <div className="p-4 rounded-2xl bg-rose-50/70 border border-rose-200 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-rose-800">
                  {`Rejected${scopeLabelSuffix}`}
                </div>
                <div className="text-2xl font-black font-mono text-rose-950 mt-1">{summary.rejected}</div>
              </div>
              <div className="p-4 rounded-2xl bg-emerald-900 text-white border border-emerald-800 shadow-xs">
                <div className="text-[11px] font-bold uppercase text-emerald-200">
                  {isPageOnlySummary ? 'Paid (Current Page)' : 'Paid Applications'}
                </div>
                <div className="text-2xl font-black font-mono text-white mt-1">{summary.paid}</div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Feedback & Errors */}
      {loadError && (
        <div className="p-4 rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{loadError}</span>
        </div>
      )}

      {actionFeedback && (
        <div
          className={`p-4 rounded-2xl border text-xs font-bold flex items-center justify-between gap-3 ${
            actionFeedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : 'bg-rose-50 border-rose-300 text-rose-950'
          }`}
        >
          <span>{actionFeedback.message}</span>
          <button
            type="button"
            onClick={() => setActionFeedback(null)}
            className="text-slate-600 hover:text-slate-900 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Search & Status Filters */}
      <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-xs">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            id="admin-grants-search"
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search reference, applicant, email, country, purpose..."
            className="w-full pl-10 pr-4 py-2 rounded-xl border border-slate-300 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Filter className="w-3.5 h-3.5 text-slate-500 mr-1" />
          {(
            [
              { id: 'ALL', label: 'All' },
              { id: 'PENDING_REVIEW', label: 'Pending' },
              { id: 'UNDER_REVIEW', label: 'Under Review' },
              { id: 'APPROVED', label: 'Approved' },
              { id: 'REJECTED', label: 'Rejected' },
              { id: 'PAYMENT_PROCESSING', label: 'Processing' },
              { id: 'PAID', label: 'Paid' },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setStatusFilter(f.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                statusFilter === f.id
                  ? 'bg-slate-900 text-white'
                  : 'bg-slate-100 hover:bg-slate-200 text-slate-700'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {/* Applications Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
        {isLoading ? (
          <div className="p-10 text-center text-xs font-bold text-slate-500">
            Loading grant applications...
          </div>
        ) : filteredApplications.length === 0 ? (
          <div className="p-10 text-center text-xs font-bold text-slate-500">
            No grant applications match your current filter.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-mono uppercase tracking-wider text-slate-600">
                  <th className="py-3.5 px-4 font-bold">Reference</th>
                  <th className="py-3.5 px-4 font-bold">Applicant</th>
                  <th className="py-3.5 px-4 font-bold">Country</th>
                  <th className="py-3.5 px-4 font-bold">Requested / Approved</th>
                  <th className="py-3.5 px-4 font-bold">Purpose &amp; Eligibility</th>
                  <th className="py-3.5 px-4 font-bold">Status</th>
                  <th className="py-3.5 px-4 font-bold">Submitted</th>
                  <th className="py-3.5 px-4 font-bold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredApplications.map((app) => {
                  const badge = STATUS_BADGE[app.status];
                  const canReview = app.status === 'PENDING_REVIEW' || app.status === 'UNDER_REVIEW';
                  return (
                    <tr key={app.id} className="hover:bg-slate-50/70 transition-colors">
                      <td className="py-4 px-4 align-top">
                        <div className="font-mono font-black text-slate-950">{app.referenceNumber}</div>
                        <div className="text-[11px] text-slate-500 font-mono">
                          MVB •••• {app.permanentAccountNumber.slice(-4)}
                        </div>
                      </td>

                      <td className="py-4 px-4 align-top">
                        <div className="font-bold text-slate-950">{app.fullLegalName}</div>
                        <div className="text-[11px] font-mono text-slate-600">
                          {app.applicantUsername ? `@${app.applicantUsername}` : 'Username unavailable'}
                        </div>
                        <div className="text-[11px] text-slate-600">{app.email}</div>
                        <div className="text-[11px] text-slate-500">{app.phone}</div>
                        <div className="text-[10px] font-mono text-slate-400 mt-0.5">UID: {app.userId}</div>
                      </td>

                      <td className="py-4 px-4 align-top">
                        <span className="inline-flex items-center gap-1 font-semibold text-slate-800">
                          <Globe className="w-3.5 h-3.5 text-slate-500" />
                          <span>{app.country}</span>
                        </span>
                      </td>

                      <td className="py-4 px-4 align-top font-mono">
                        <div className="font-black text-slate-950">{formatUsd(app.requestedAmount)}</div>
                        {app.approvedAmount !== null && (
                          <div className="text-[11px] font-bold text-emerald-700 mt-0.5">
                            Approved: {formatUsd(app.approvedAmount)}
                          </div>
                        )}
                      </td>

                      <td className="py-4 px-4 align-top max-w-xs">
                        <div className="font-semibold text-slate-900 truncate" title={app.purpose}>
                          {app.purpose}
                        </div>
                        <div className="text-[11px] text-slate-600 mt-0.5 flex items-center gap-1">
                          <CreditCard className="w-3 h-3 text-slate-400" />
                          <span>Card: {app.debitCardNetwork}</span>
                        </div>
                        {app.reviewNotes && (
                          <div className="text-[11px] text-slate-500 truncate mt-0.5" title={app.reviewNotes}>
                            Note: {app.reviewNotes}
                          </div>
                        )}
                      </td>

                      <td className="py-4 px-4 align-top">
                        <span className={`inline-flex px-2.5 py-1 rounded-full text-[11px] font-bold border ${badge.className}`}>
                          {badge.label}
                        </span>
                      </td>

                      <td className="py-4 px-4 align-top text-slate-600 whitespace-nowrap">
                        {formatDate(app.submittedAt)}
                      </td>

                      <td className="py-4 px-4 align-top text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setInspectApp(app)}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" />
                            <span>Inspect</span>
                          </button>

                          {onMessageApplicant && (
                            <button
                              type="button"
                              onClick={() => handleMessageApplicant(app)}
                              className="px-2.5 py-1.5 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-900 border border-indigo-200 font-bold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                              <span>Message Applicant</span>
                            </button>
                          )}

                          {app.status === 'PENDING_REVIEW' && (
                            <button
                              type="button"
                              onClick={() => openActionModal('UNDER_REVIEW', app)}
                              className="px-2.5 py-1.5 rounded-lg bg-sky-100 hover:bg-sky-200 text-sky-900 font-bold cursor-pointer"
                            >
                              Under Review
                            </button>
                          )}

                          {canReview && (
                            <>
                              <button
                                type="button"
                                onClick={() => openActionModal('APPROVE', app)}
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold cursor-pointer"
                              >
                                Approve
                              </button>
                              <button
                                type="button"
                                onClick={() => openActionModal('REJECT', app)}
                                className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-bold cursor-pointer"
                              >
                                Reject
                              </button>
                            </>
                          )}

                          {app.status === 'APPROVED' && (
                            <button
                              type="button"
                              onClick={() => openActionModal('PAYMENT_PROCESSING', app)}
                              className="px-2.5 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-700 text-white font-bold cursor-pointer"
                            >
                              Process Payment
                            </button>
                          )}

                          {(app.status === 'APPROVED' || app.status === 'PAYMENT_PROCESSING') && !app.credited && (
                            <button
                              type="button"
                              disabled={isSubmitting}
                              onClick={() => openActionModal('PAID', app)}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-60 disabled:cursor-not-allowed text-amber-300 font-bold cursor-pointer"
                            >
                              Disburse &amp; Mark Paid
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="px-4 py-3 border-t border-slate-200 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="text-xs font-semibold text-slate-600">
                Showing {filteredApplications.length} of {applications.length} loaded application{applications.length === 1 ? '' : 's'}
                {!hasMore && applications.length > 0 ? ' • End of records' : ''}
              </div>
              <div className="flex flex-col sm:items-end gap-1.5">
                {loadMoreError && (
                  <div className="text-xs font-semibold text-rose-700" role="alert">
                    {loadMoreError}
                  </div>
                )}
                {hasMore && (
                  <button
                    type="button"
                    disabled={isLoadingMore}
                    onClick={handleLoadMoreGrants}
                    className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    {isLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                    {isLoadingMore ? 'Loading More...' : 'Load More Applications'}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Application Detail Modal */}
      {inspectApp && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs">
          <div className="bg-white rounded-3xl border border-slate-300 shadow-2xl max-w-3xl w-full max-h-[88vh] overflow-y-auto p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <div className="text-[11px] font-mono font-bold uppercase text-slate-500">
                  Grant Application Dossier
                </div>
                <h3 className="text-xl font-black text-slate-950">{inspectApp.referenceNumber}</h3>
                <div className="text-xs text-slate-600 font-medium mt-0.5">
                  {inspectApp.fullLegalName} •{' '}
                  <span className="font-mono">
                    {inspectApp.applicantUsername ? `@${inspectApp.applicantUsername}` : 'Username unavailable'}
                  </span>{' '}
                  • {inspectApp.country}
                </div>
                <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                  Firebase UID: {inspectApp.userId}
                </div>
              </div>
              <div className="flex items-center gap-2">
                {onMessageApplicant && (
                  <button
                    type="button"
                    onClick={() => {
                      handleMessageApplicant(inspectApp);
                      setInspectApp(null);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold cursor-pointer"
                  >
                    <MessageSquare className="w-3.5 h-3.5" />
                    <span>Message Applicant</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInspectApp(null)}
                  className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
                <div className="font-bold text-slate-500 uppercase text-[10px]">Contact &amp; Account</div>
                <div className="font-bold text-slate-900">{inspectApp.email}</div>
                <div className="text-slate-700">{inspectApp.phone}</div>
                <div className="text-slate-700">{inspectApp.residentialAddress}</div>
                <div className="font-mono text-slate-600">
                  Account Ref: {inspectApp.permanentAccountNumber}
                </div>
                <div className="font-mono text-slate-600">
                  Username: {inspectApp.applicantUsername ? `@${inspectApp.applicantUsername}` : 'Username unavailable'}
                </div>
              </div>

              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200 space-y-1">
                <div className="font-bold text-slate-500 uppercase text-[10px]">Financial &amp; Eligibility</div>
                <div className="font-mono font-black text-slate-950">
                  Requested: {formatUsd(inspectApp.requestedAmount)}
                </div>
                <div className="font-mono font-bold text-emerald-700">
                  Approved: {formatUsd(inspectApp.approvedAmount)}
                </div>
                <div className="text-slate-700">
                  Supported Card Confirmed: {inspectApp.hasSupportedDebitCard ? 'Yes' : 'No'} ({inspectApp.debitCardNetwork})
                </div>
                <div className="text-slate-700">
                  Payment Status: {inspectApp.paymentStatus}
                  {inspectApp.paymentReference ? ` (${inspectApp.paymentReference})` : ''}
                </div>
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 space-y-2 text-xs">
              <div className="font-black text-slate-900">Purpose: {inspectApp.purpose}</div>
              <p className="text-slate-700 whitespace-pre-wrap leading-relaxed">{inspectApp.explanation}</p>
            </div>

            {inspectApp.rejectionReason && (
              <div className="p-4 rounded-2xl bg-rose-50 border border-rose-300 text-xs text-rose-950 space-y-1">
                <div className="font-black uppercase text-rose-800">Rejection Explanation Sent to Customer</div>
                <p className="font-semibold">{inspectApp.rejectionReason}</p>
              </div>
            )}

            {inspectApp.creditHoldReason && (
              <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 text-xs text-amber-950 space-y-1">
                <div className="font-black uppercase text-amber-800">Disbursement Hold Notice</div>
                <p className="font-semibold">{inspectApp.creditHoldReason}</p>
              </div>
            )}

            {(inspectApp.reviewedByEmail || inspectApp.reviewNotes) && (
              <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 text-xs space-y-1">
                <div className="font-black text-slate-800">Reviewer Metadata &amp; Notes</div>
                {inspectApp.reviewedByEmail && (
                  <div className="text-slate-600">
                    Reviewer: {inspectApp.reviewedByEmail} ({formatDate(inspectApp.reviewedAt)})
                  </div>
                )}
                {inspectApp.reviewNotes && <div className="text-slate-800">{inspectApp.reviewNotes}</div>}
              </div>
            )}

            {/* Audit Trail */}
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-black text-slate-900 uppercase">
                <History className="w-4 h-4 text-slate-600" />
                <span>Audit Trail</span>
              </div>
              <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                {(inspectApp.auditTrail || []).map((entry, idx) => (
                  <div
                    key={`${entry.timestamp}-${idx}`}
                    className="p-2.5 rounded-xl bg-slate-50 border border-slate-200 text-[11px] flex flex-col sm:flex-row sm:items-center justify-between gap-1"
                  >
                    <div>
                      <span className="font-mono font-black text-slate-900">{entry.action}</span>
                      {entry.details && <span className="text-slate-700 ml-2">{entry.details}</span>}
                    </div>
                    <span className="font-mono text-slate-500 shrink-0">
                      {formatDate(entry.timestamp)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Review / Payment Action Modal */}
      {actionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs">
          <form
            onSubmit={handleConfirmAction}
            className="bg-white rounded-3xl border border-slate-300 shadow-2xl max-w-lg w-full p-6 space-y-5"
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-lg font-black text-slate-950">
                  {actionModal.type === 'UNDER_REVIEW' && 'Mark Application Under Review'}
                  {actionModal.type === 'APPROVE' && 'Approve Grant Application'}
                  {actionModal.type === 'REJECT' && 'Reject Grant Application'}
                  {actionModal.type === 'PAYMENT_PROCESSING' && 'Start Grant Payment Processing'}
                  {actionModal.type === 'PAID' && 'Execute Grant Credit & Mark Paid'}
                </h3>
                <p className="text-xs text-slate-600 font-medium">
                  {actionModal.app.referenceNumber} • {actionModal.app.fullLegalName} (Requested:{' '}
                  {formatUsd(actionModal.app.requestedAmount)})
                </p>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={closeActionModal}
                className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {actionModal.type === 'APPROVE' && (
              <div className="space-y-3">
                <div className="space-y-1">
                  <label htmlFor="admin-grant-approved-amount" className="block text-xs font-bold text-slate-800">
                    Final Approved Grant Amount (USD) <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="admin-grant-approved-amount"
                    type="number"
                    min={MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd}
                    max={Math.min(MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd, actionModal.app.requestedAmount)}
                    step="0.01"
                    required
                    value={approvedAmountInput}
                    onChange={(e) => setApprovedAmountInput(e.target.value)}
                    className="w-full px-4 py-2.5 rounded-xl border border-slate-300 font-mono font-bold text-sm text-slate-950"
                  />
                  <p className="text-[11px] text-slate-500">
                    Must be between $1,000.00 and {formatUsd(actionModal.app.requestedAmount)} (applicant&apos;s requested cap).
                  </p>
                </div>

                <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950 font-semibold flex items-start gap-2">
                  <Banknote className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    Two-Stage Control: Approving records the approved amount and sets the status to{' '}
                    <strong>Approved</strong> without crediting the customer balance yet. Funds are only credited when you execute{' '}
                    <strong>Disburse &amp; Mark Paid</strong>.
                  </span>
                </div>
              </div>
            )}

            {actionModal.type === 'PAID' && (() => {
              const targetAmt = Number(actionModal.app.approvedAmount ?? 0);
              const hasValidAmt = Number.isFinite(targetAmt) && targetAmt >= MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd;
              const reserveAuthorized = fundingReserve?.fundingAuthorized === true;
              const reserveBal = Number(fundingReserve?.availableBalance ?? 0);
              const reserveSufficient = reserveAuthorized && hasValidAmt && reserveBal >= targetAmt;
              return (
                <div className="space-y-3 text-xs">
                  <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-600">Approved Amount to Credit:</span>
                      <span className="font-mono font-black text-emerald-700">
                        {formatUsd(actionModal.app.approvedAmount)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-600">Destination Account:</span>
                      <span className="font-mono font-bold text-slate-900">
                        MVB •••• {actionModal.app.permanentAccountNumber.slice(-4)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-600">Funding Reserve:</span>
                      <span className={`font-mono font-bold ${reserveSufficient ? 'text-emerald-700' : 'text-rose-700'}`}>
                        {formatUsd(reserveBal)} ({reserveAuthorized ? 'AUTHORIZED' : 'NOT AUTHORIZED'})
                      </span>
                    </div>
                  </div>
                  {!hasValidAmt ? (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 font-semibold">
                      This application does not have a valid approved amount to disburse.
                    </div>
                  ) : !reserveAuthorized ? (
                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 font-semibold">
                      Disbursement blocked: the grant funding reserve is not currently authorized. Provision and authorize the reserve before disbursing.
                    </div>
                  ) : !reserveSufficient ? (
                    <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 font-semibold">
                      Disbursement blocked: reserve balance ({formatUsd(reserveBal)}) is lower than the approved amount ({formatUsd(targetAmt)}).
                    </div>
                  ) : (
                    <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-300 text-emerald-950 font-semibold">
                      This will atomically debit {formatUsd(targetAmt)} from the authorized reserve, credit the customer&apos;s MONVERA checking account, persist the ledger entry, and notify the customer.
                    </div>
                  )}
                </div>
              );
            })()}

            {actionModal.type === 'REJECT' && (
              <div className="space-y-1.5">
                <label htmlFor="admin-grant-rejection-reason" className="block text-xs font-bold text-slate-800">
                  Rejection Reason (Visible to Customer) <span className="text-rose-600">*</span>
                </label>
                <textarea
                  id="admin-grant-rejection-reason"
                  rows={4}
                  required
                  minLength={5}
                  value={rejectionReasonInput}
                  onChange={(e) => setRejectionReasonInput(e.target.value)}
                  placeholder="Provide a clear explanation that the customer will see on their dashboard..."
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-xs font-medium text-slate-950"
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="admin-grant-review-notes" className="block text-xs font-bold text-slate-800">
                Internal Review Notes (Admin Only, Optional)
              </label>
              <textarea
                id="admin-grant-review-notes"
                rows={2}
                value={reviewNotesInput}
                onChange={(e) => setReviewNotesInput(e.target.value)}
                placeholder="Optional compliance or review notes..."
                className="w-full px-4 py-2 rounded-xl border border-slate-300 text-xs text-slate-900"
              />
            </div>

            {modalError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold">
                {modalError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={closeActionModal}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className={`px-5 py-2.5 rounded-xl text-xs font-black text-white cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                  actionModal.type === 'REJECT'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : actionModal.type === 'APPROVE' || actionModal.type === 'PAID'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-slate-900 hover:bg-slate-800'
                }`}
              >
                {isSubmitting
                  ? actionModal.type === 'PAID'
                    ? 'Disbursing...'
                    : 'Processing...'
                  : actionModal.type === 'PAID'
                  ? 'Confirm Disbursement'
                  : 'Confirm Decision'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Funding Reserve Provision / Authorization / Revocation Modal */}
      {reserveModalMode && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/75 backdrop-blur-xs">
          <form
            onSubmit={handleReserveSubmit}
            className="bg-white rounded-3xl border border-slate-300 shadow-2xl max-w-lg w-full p-6 space-y-4"
          >
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 pb-3">
              <div>
                <h3 className="text-lg font-black text-slate-950">
                  {reserveModalMode === 'DEPOSIT' && 'Record Verified Funding Deposit'}
                  {reserveModalMode === 'AUTHORIZE' && 'Authorize Grant Funding Reserve'}
                  {reserveModalMode === 'REVOKE' && 'Revoke Grant Reserve Authorization'}
                </h3>
                <p className="text-xs text-slate-600 font-medium">
                  Current Reserve Balance: {formatUsd(fundingReserve?.availableBalance ?? 0)} USD • Status:{' '}
                  {fundingReserve?.fundingAuthorized ? 'AUTHORIZED' : 'NOT AUTHORIZED'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReserveModalMode(null)}
                className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {reserveModalMode === 'DEPOSIT' && (
              <>
                <div className="space-y-1">
                  <label htmlFor="reserve-deposit-amount" className="block text-xs font-bold text-slate-800">
                    Verified Deposit Amount (USD) <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="reserve-deposit-amount"
                    type="number"
                    min="0.01"
                    max="100000000"
                    step="0.01"
                    required
                    value={reserveAmountInput}
                    onChange={(e) => setReserveAmountInput(e.target.value)}
                    placeholder="e.g. 25000.00"
                    className="w-full px-4 py-2 rounded-xl border border-slate-300 font-mono font-bold text-sm text-slate-950"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="reserve-source-name" className="block text-xs font-bold text-slate-800">
                    Verified Funding Source <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="reserve-source-name"
                    type="text"
                    required
                    minLength={3}
                    maxLength={160}
                    value={reserveSourceInput}
                    onChange={(e) => setReserveSourceInput(e.target.value)}
                    placeholder="e.g. Monvera Treasury Reserve Account"
                    className="w-full px-4 py-2 rounded-xl border border-slate-300 text-xs font-medium text-slate-950"
                  />
                </div>

                <div className="space-y-1">
                  <label htmlFor="reserve-funding-ref" className="block text-xs font-bold text-slate-800">
                    Unique Funding Reference <span className="text-rose-600">*</span>
                  </label>
                  <input
                    id="reserve-funding-ref"
                    type="text"
                    required
                    minLength={3}
                    maxLength={100}
                    value={reserveRefInput}
                    onChange={(e) => setReserveRefInput(e.target.value)}
                    placeholder="e.g. TR-GRANT-2026-0001"
                    className="w-full px-4 py-2 rounded-xl border border-slate-300 font-mono text-xs text-slate-950"
                  />
                </div>

                <label className="flex items-start gap-2 text-xs text-slate-700 font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reserveAuthorizeOnDeposit}
                    onChange={(e) => {
                      setReserveAuthorizeOnDeposit(e.target.checked);
                      if (!e.target.checked) setReserveConfirmAuth(false);
                    }}
                    className="mt-0.5"
                  />
                  <span>Also authorize this reserve for approved grant disbursements immediately</span>
                </label>

                {reserveAuthorizeOnDeposit && (
                  <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950 font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={reserveConfirmAuth}
                      onChange={(e) => setReserveConfirmAuth(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      I confirm these funds are verified and explicitly authorize atomic disbursements for approved grant applications up to the available reserve balance.
                    </span>
                  </label>
                )}
              </>
            )}

            {reserveModalMode === 'AUTHORIZE' && (
              <>
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-950">
                  Authorizing activates automatic atomic disbursement for approved grant applications using the existing balance of{' '}
                  <strong>{formatUsd(fundingReserve?.availableBalance ?? 0)} USD</strong>.
                </div>
                <div className="space-y-1">
                  <label htmlFor="reserve-auth-source" className="block text-xs font-bold text-slate-800">
                    Verified Funding Source (optional update)
                  </label>
                  <input
                    id="reserve-auth-source"
                    type="text"
                    value={reserveSourceInput}
                    onChange={(e) => setReserveSourceInput(e.target.value)}
                    className="w-full px-4 py-2 rounded-xl border border-slate-300 text-xs text-slate-950"
                  />
                </div>
                <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-950 font-semibold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={reserveConfirmAuth}
                    onChange={(e) => setReserveConfirmAuth(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    I explicitly authorize the Monvera Grant Funding Reserve for verified customer grant disbursements.
                  </span>
                </label>
              </>
            )}

            {reserveModalMode === 'REVOKE' && (
              <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-950 font-medium">
                Revoking authorization immediately halts new grant balance disbursements while preserving the recorded reserve balance of{' '}
                <strong>{formatUsd(fundingReserve?.availableBalance ?? 0)} USD</strong> and all audit history.
              </div>
            )}

            <div className="space-y-1">
              <label htmlFor="reserve-notes" className="block text-xs font-bold text-slate-800">
                Audit Notes (Optional)
              </label>
              <textarea
                id="reserve-notes"
                rows={2}
                value={reserveNotesInput}
                onChange={(e) => setReserveNotesInput(e.target.value)}
                placeholder="Treasury memo or settlement verification details..."
                className="w-full px-4 py-2 rounded-xl border border-slate-300 text-xs text-slate-900"
              />
            </div>

            {reserveFeedback?.type === 'error' && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold">
                {reserveFeedback.message}
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setReserveModalMode(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isReserveSubmitting}
                className={`px-5 py-2.5 rounded-xl text-xs font-black text-white cursor-pointer disabled:opacity-60 ${
                  reserveModalMode === 'REVOKE'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : reserveModalMode === 'AUTHORIZE'
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-slate-900 hover:bg-slate-800'
                }`}
              >
                {isReserveSubmitting
                  ? 'Saving...'
                  : reserveModalMode === 'DEPOSIT'
                  ? 'Record Deposit'
                  : reserveModalMode === 'AUTHORIZE'
                  ? 'Confirm Authorization'
                  : 'Confirm Revocation'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
