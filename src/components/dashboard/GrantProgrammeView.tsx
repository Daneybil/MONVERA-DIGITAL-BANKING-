import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Award,
  ArrowLeft,
  CheckCircle2,
  Clock,
  CreditCard,
  FileCheck2,
  Globe,
  Info,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
  AlertCircle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { CountrySelector } from '../common/CountrySelector';
import { grantApi } from '../../services/grantApi';
import {
  applyFormattedAmountChange,
  formatAmountWithCommas,
  parseFormattedAmount,
  resolveCommaNavigationDeletion,
} from '../../utils/amountFormatting';
import {
  MONVERA_GRANT_PROGRAMME_CONFIG,
  type GrantApplicationCustomerView,
  type GrantApplicationStatus,
  type GrantDebitCardNetwork,
  type GrantEligibilityStatus,
  type GrantPaymentStatus,
} from '../../types/grant';

const GRANT_STATUS_STYLE: Record<
  GrantApplicationStatus,
  { label: string; badgeClass: string; borderClass: string }
> = {
  PENDING_REVIEW: {
    label: 'Pending Review',
    badgeClass: 'bg-amber-100 text-amber-900 border-amber-300',
    borderClass: 'border-amber-300',
  },
  UNDER_REVIEW: {
    label: 'Under Review',
    badgeClass: 'bg-sky-100 text-sky-900 border-sky-300',
    borderClass: 'border-sky-300',
  },
  APPROVED: {
    label: 'Approved',
    badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
    borderClass: 'border-emerald-300',
  },
  REJECTED: {
    label: 'Rejected',
    badgeClass: 'bg-rose-100 text-rose-900 border-rose-300',
    borderClass: 'border-rose-300',
  },
  PAYMENT_PROCESSING: {
    label: 'Payment Processing',
    badgeClass: 'bg-cyan-100 text-cyan-900 border-cyan-300',
    borderClass: 'border-cyan-300',
  },
  PAID: {
    label: 'Paid',
    badgeClass: 'bg-emerald-600 text-white border-emerald-700',
    borderClass: 'border-emerald-500',
  },
};

const PAYMENT_STATUS_LABELS: Record<GrantPaymentStatus, string> = {
  NOT_INITIATED: 'Not Initiated',
  AWAITING_FUNDING: 'Approved — Awaiting Authorized Funding',
  PAYMENT_PROCESSING: 'Payment Processing',
  PAID: 'Paid & Credited to Monvera Account',
  FAILED: 'Disbursement Failed',
};

const PURPOSE_SUGGESTIONS = [
  'Household & Seasonal Stability Support',
  'Small Business Inventory & Operations',
  'Education & Professional Training',
  'Medical or Family Care Expenses',
  'Housing, Utilities & Essential Living Support',
];

const CARD_NETWORK_OPTIONS: Array<{
  value: GrantDebitCardNetwork;
  label: string;
  logo: React.ReactNode;
}> = [
  {
    value: 'VISA',
    label: 'Visa',
    logo: (
      <svg viewBox="0 0 64 24" className="h-5 w-auto" role="img" aria-label="Visa">
        <rect width="64" height="24" rx="4" fill="#FFFFFF" />
        <text
          x="32"
          y="17.5"
          textAnchor="middle"
          fill="#1A1F71"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="900"
          fontStyle="italic"
          fontSize="16"
          letterSpacing="0.5"
        >
          VISA
        </text>
      </svg>
    ),
  },
  {
    value: 'MASTERCARD',
    label: 'Mastercard',
    logo: (
      <svg viewBox="0 0 48 28" className="h-6 w-auto" role="img" aria-label="Mastercard">
        <circle cx="18" cy="14" r="10.5" fill="#EB001B" />
        <circle cx="30" cy="14" r="10.5" fill="#F79E1B" />
        <path
          d="M24 5.46a10.48 10.48 0 0 1 0 17.08 10.48 10.48 0 0 1 0-17.08z"
          fill="#FF5F00"
        />
      </svg>
    ),
  },
  {
    value: 'AMEX',
    label: 'American Express',
    logo: (
      <svg viewBox="0 0 44 28" className="h-6 w-auto" role="img" aria-label="American Express">
        <rect width="44" height="28" rx="4" fill="#006FCF" />
        <text
          x="22"
          y="18"
          textAnchor="middle"
          fill="#FFFFFF"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="900"
          fontSize="11.5"
          letterSpacing="0.4"
        >
          AMEX
        </text>
      </svg>
    ),
  },
  {
    value: 'DISCOVER',
    label: 'Discover',
    logo: (
      <svg viewBox="0 0 76 24" className="h-5 w-auto" role="img" aria-label="Discover">
        <rect width="76" height="24" rx="4" fill="#FFFFFF" />
        <text
          x="4"
          y="16.5"
          fill="#111827"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="800"
          fontSize="11"
          letterSpacing="0.3"
        >
          DISC
        </text>
        <circle cx="39.5" cy="12.5" r="5" fill="#FF6000" />
        <text
          x="46"
          y="16.5"
          fill="#111827"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="800"
          fontSize="11"
          letterSpacing="0.3"
        >
          VER
        </text>
      </svg>
    ),
  },
  {
    value: 'UNIONPAY',
    label: 'UnionPay',
    logo: (
      <svg viewBox="0 0 54 28" className="h-6 w-auto" role="img" aria-label="UnionPay">
        <path d="M8 2h16l-5 24H3z" fill="#E21836" />
        <path d="M22 2h16l-5 24H17z" fill="#00447C" />
        <path d="M36 2h15l-5 24H31z" fill="#007B84" />
        <text
          x="27"
          y="17"
          textAnchor="middle"
          fill="#FFFFFF"
          fontFamily="Arial, Helvetica, sans-serif"
          fontWeight="800"
          fontStyle="italic"
          fontSize="8.5"
          letterSpacing="0.2"
        >
          UnionPay
        </text>
      </svg>
    ),
  },
  {
    value: 'OTHER_SUPPORTED',
    label: 'Other Supported Network',
    logo: (
      <span className="inline-flex h-6 w-9 items-center justify-center rounded bg-slate-100 text-slate-700 border border-slate-200">
        <CreditCard className="w-4 h-4" aria-hidden="true" />
      </span>
    ),
  },
];

function getCardNetworkLabel(network: GrantDebitCardNetwork): string {
  return CARD_NETWORK_OPTIONS.find((opt) => opt.value === network)?.label || network;
}

function formatUsd(amount?: number | null): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—';
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD`;
}

function formatDateTime(iso?: string | null): string {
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

export const GrantProgrammeView: React.FC = () => {
  const { currentUser, setCurrentView, refreshBalance } = useAuth();

  const [applications, setApplications] = useState<GrantApplicationCustomerView[]>([]);
  const [eligibility, setEligibility] = useState<GrantEligibilityStatus | null>(null);
  const [isLoadingApps, setIsLoadingApps] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Form state prefilled cleanly from authenticated Monvera profile
  const initialName = useMemo(() => {
    if (!currentUser) return '';
    return (
      currentUser.kycFullName ||
      currentUser.fullName ||
      `${currentUser.firstName || ''} ${currentUser.lastName || ''}`.trim()
    );
  }, [currentUser]);

  const initialAddress = useMemo(() => {
    if (!currentUser) return '';
    return currentUser.kycStreetAddress || currentUser.streetAddress || currentUser.address || '';
  }, [currentUser]);

  const [fullLegalName, setFullLegalName] = useState<string>(initialName);
  const [country, setCountry] = useState<string>(currentUser?.country || currentUser?.kycCountry || '');
  const [email, setEmail] = useState<string>(currentUser?.email || '');
  const [phone, setPhone] = useState<string>(currentUser?.phone || '');
  const [residentialAddress, setResidentialAddress] = useState<string>(initialAddress);
  const [requestedAmount, setRequestedAmount] = useState<string>('5000');
  const grantAmountInputRef = useRef<HTMLInputElement | null>(null);
  const pendingGrantCaretRef = useRef<number | null>(null);
  const [purpose, setPurpose] = useState<string>('');
  const [explanation, setExplanation] = useState<string>('');
  const [hasSupportedDebitCard, setHasSupportedDebitCard] = useState<boolean>(false);
  const [debitCardNetwork, setDebitCardNetwork] = useState<GrantDebitCardNetwork>('VISA');
  const [declarationsAccepted, setDeclarationsAccepted] = useState<boolean>(false);
  const [consentAccepted, setConsentAccepted] = useState<boolean>(false);
  const [internationalComplianceAcknowledged, setInternationalComplianceAcknowledged] = useState<boolean>(false);

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<GrantApplicationCustomerView | null>(null);

  useEffect(() => {
    if (!fullLegalName && initialName) setFullLegalName(initialName);
    if (!country && (currentUser?.country || currentUser?.kycCountry)) {
      setCountry(currentUser.country || currentUser.kycCountry || '');
    }
    if (!email && currentUser?.email) setEmail(currentUser.email);
    if (!phone && currentUser?.phone) setPhone(currentUser.phone);
    if (!residentialAddress && initialAddress) setResidentialAddress(initialAddress);
  }, [initialName, initialAddress, currentUser]);

  const formattedRequestedAmount = useMemo(
    () => formatAmountWithCommas(requestedAmount),
    [requestedAmount]
  );

  useLayoutEffect(() => {
    if (pendingGrantCaretRef.current !== null && grantAmountInputRef.current) {
      const nextCaret = pendingGrantCaretRef.current;
      pendingGrantCaretRef.current = null;
      grantAmountInputRef.current.setSelectionRange(nextCaret, nextCaret);
    }
  });

  const fetchMyApplications = async () => {
    setIsLoadingApps(true);
    setLoadError(null);
    try {
      const res = await grantApi.getMyGrantApplications();
      const apps = res.applications || [];
      setApplications(apps);
      setEligibility(res.eligibility ?? null);
      if (apps.some((a) => a.credited)) {
        refreshBalance().catch(() => {});
      }
    } catch (err: any) {
      setLoadError(err?.message || 'Unable to load your grant application status right now.');
    } finally {
      setIsLoadingApps(false);
    }
  };

  useEffect(() => {
    if (currentUser?.id) {
      fetchMyApplications();
    }
  }, [currentUser?.id]);

  const activeOrPaidApplication = useMemo(() => {
    return applications.find((a) =>
      ['PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED', 'PAYMENT_PROCESSING', 'PAID'].includes(a.status)
    );
  }, [applications]);

  const approvedOrPaidApplication = useMemo(() => {
    return applications.find((a) => ['APPROVED', 'PAYMENT_PROCESSING', 'PAID'].includes(a.status));
  }, [applications]);

  const isPermanentlyIneligible = Boolean(
    eligibility ? eligibility.permanentlyIneligible : approvedOrPaidApplication
  );
  const hasVerifiedEligibility = eligibility !== null || (!isLoadingApps && !loadError);
  const canSubmitNewApplication =
    hasVerifiedEligibility && (eligibility ? eligibility.canApply : !activeOrPaidApplication);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitError(null);
    setSubmitSuccess(null);

    const trimmedName = fullLegalName.trim();
    if (trimmedName.length < 2 || trimmedName.length > 120) {
      setSubmitError('Please provide your full legal name (2 to 120 characters).');
      return;
    }

    const trimmedCountry = country.trim();
    if (!trimmedCountry) {
      setSubmitError('Please select your country of residence.');
      return;
    }

    const trimmedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail) || trimmedEmail.length > 160) {
      setSubmitError('Please provide a valid email address.');
      return;
    }

    const trimmedPhone = phone.trim();
    const phoneDigits = trimmedPhone.replace(/[^0-9]/g, '');
    if (trimmedPhone.length < 7 || trimmedPhone.length > 32 || phoneDigits.length < 7) {
      setSubmitError('Please provide a valid contact phone number.');
      return;
    }

    const trimmedAddress = residentialAddress.trim();
    if (trimmedAddress.length < 5 || trimmedAddress.length > 240) {
      setSubmitError('Please provide your residential address (5 to 240 characters).');
      return;
    }

    const parsedAmount = parseFormattedAmount(requestedAmount);
    if (
      !Number.isFinite(parsedAmount) ||
      parsedAmount < MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd ||
      parsedAmount > MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd
    ) {
      setSubmitError(
        `Requested grant amount must be between $${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')} and $${MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD.`
      );
      return;
    }

    const trimmedPurpose = purpose.trim();
    if (trimmedPurpose.length < 3 || trimmedPurpose.length > 140) {
      setSubmitError('Please specify the purpose of your grant request (3 to 140 characters).');
      return;
    }

    const trimmedExplanation = explanation.trim();
    if (trimmedExplanation.length < 20 || trimmedExplanation.length > 2500) {
      setSubmitError('Please provide a clear explanation of at least 20 characters describing why you are applying.');
      return;
    }

    if (!hasSupportedDebitCard) {
      setSubmitError(
        'Please confirm that you hold or have access to an active supported debit card for programme eligibility.'
      );
      return;
    }

    if (!declarationsAccepted || !consentAccepted || !internationalComplianceAcknowledged) {
      setSubmitError('Please review and accept all required declarations and programme disclosures.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await grantApi.submitGrantApplication({
        fullLegalName: trimmedName,
        country: trimmedCountry,
        email: trimmedEmail,
        phone: trimmedPhone,
        residentialAddress: trimmedAddress,
        requestedAmount: Number(parsedAmount.toFixed(2)),
        purpose: trimmedPurpose,
        explanation: trimmedExplanation,
        hasSupportedDebitCard,
        debitCardNetwork,
        declarationsAccepted,
        consentAccepted,
        internationalComplianceAcknowledged,
      });

      setSubmitSuccess(res.application);
      setPurpose('');
      setExplanation('');
      await fetchMyApplications();
      window.dispatchEvent(new CustomEvent('monvera_grant_updated'));
    } catch (err: any) {
      setSubmitError(err?.message || 'Unable to submit your grant application. Please review your details and retry.');
      fetchMyApplications().catch(() => {});
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!currentUser) return null;

  return (
    <div id="monvera-grant-programme-view" className="space-y-8 animate-in fade-in duration-150">
      {/* Top Breadcrumb & Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => setCurrentView('dashboard')}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-300 text-slate-800 text-xs font-black transition-colors cursor-pointer shadow-2xs"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Dashboard Overview</span>
        </button>

        <button
          type="button"
          onClick={fetchMyApplications}
          disabled={isLoadingApps}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition-colors cursor-pointer disabled:opacity-60"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoadingApps ? 'animate-spin' : ''}`} />
          <span>Refresh Status</span>
        </button>
      </div>

      {/* Institutional Programme Hero Header */}
      <section className="rounded-3xl bg-gradient-to-br from-slate-950 via-slate-900 to-emerald-950 border-2 border-amber-400/35 p-6 sm:p-8 text-white shadow-xl space-y-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-black uppercase tracking-wider bg-amber-400/15 text-amber-300 border border-amber-400/35">
            <Sparkles className="w-3.5 h-3.5" />
            <span>Authenticated Member Portal</span>
          </span>
          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-mono font-bold bg-emerald-500/20 text-emerald-200 border border-emerald-400/30">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Free Application — $0 Fee</span>
          </span>
        </div>

        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2 max-w-3xl">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-400/15 border border-amber-300/40 text-amber-300 flex items-center justify-center shrink-0">
                <Award className="w-6 h-6" />
              </div>
              <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-white">
                {MONVERA_GRANT_PROGRAMME_CONFIG.programmeName}
              </h1>
            </div>
            <p className="text-sm text-slate-200 leading-relaxed">
              Designed for verified Monvera account holders worldwide seeking seasonal household, educational, or small-enterprise stability funding between{' '}
              <span className="font-bold text-amber-300">
                ${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')} and $
                {MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD
              </span>
              .
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3 shrink-0">
            <div className="rounded-2xl bg-slate-900/90 border border-slate-700 px-4 py-3">
              <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-bold">
                Grant Range
              </div>
              <div className="text-base sm:text-lg font-black font-mono text-amber-300 mt-0.5 tabular-nums">
                ${Math.round(MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd / 1000)}k – $
                {Math.round(MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd / 1000)}k
              </div>
            </div>
            <div className="rounded-2xl bg-slate-900/90 border border-slate-700 px-4 py-3">
              <div className="text-[10px] font-mono uppercase tracking-wider text-slate-400 font-bold">
                Application Fee
              </div>
              <div className="text-base sm:text-lg font-black font-mono text-emerald-400 mt-0.5">
                $0.00 Free
              </div>
            </div>
          </div>
        </div>

        <div className="rounded-2xl bg-slate-900/80 border border-slate-700/80 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div>
            <span className="font-bold text-slate-300">Proposed Funding Partner: </span>
            <span className="font-black text-white">
              {MONVERA_GRANT_PROGRAMME_CONFIG.proposedFundingPartner}
            </span>
          </div>
          <span className="text-amber-200 font-semibold">
            {MONVERA_GRANT_PROGRAMME_CONFIG.fundingPartnerQualification}
          </span>
        </div>
      </section>

      {/* Persisted Customer Application Tracker */}
      <section className="space-y-4">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-xl font-black text-slate-950">Your Grant Application Tracker</h2>
            <p className="text-xs sm:text-sm text-slate-600 font-medium">
              Live persisted status, official decision details, and payment tracking for your Monvera account.
            </p>
          </div>
        </div>

        {loadError && (
          <div className="p-4 rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold flex items-center gap-2.5">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}

        {submitSuccess && (
          <div className="p-5 rounded-2xl bg-emerald-50 border-2 border-emerald-400 text-emerald-950 flex items-start gap-3 shadow-sm">
            <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
            <div className="space-y-1 text-xs sm:text-sm">
              <div className="font-black">
                Application Submitted — Reference {submitSuccess.referenceNumber}
              </div>
              <p className="font-medium text-emerald-900">
                Your application is now in <span className="font-bold">Pending Review</span>. Customers normally receive an update within{' '}
                {MONVERA_GRANT_PROGRAMME_CONFIG.expectedReviewWindowHours} hours, subject to operational capacity.
              </p>
            </div>
          </div>
        )}

        {isLoadingApps ? (
          <div className="p-8 rounded-3xl bg-white border border-slate-200 shadow-sm text-center text-xs font-bold text-slate-600">
            Loading persisted grant records...
          </div>
        ) : applications.length === 0 ? (
          <div className="p-6 rounded-3xl bg-white border border-slate-200 shadow-sm text-xs sm:text-sm text-slate-600 font-medium flex items-center gap-3">
            <Info className="w-5 h-5 text-slate-500 shrink-0" />
            <span>You have not submitted a Monvera Christmas &amp; New Year Grant application yet. Complete the form below to apply.</span>
          </div>
        ) : (
          <div className="space-y-4">
            {applications.map((app) => {
              const style = GRANT_STATUS_STYLE[app.status];
              return (
                <div
                  key={app.id}
                  className={`rounded-3xl bg-white border-2 ${style.borderClass} shadow-md p-6 space-y-5`}
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
                    <div className="space-y-1">
                      <div className="text-[11px] font-mono font-bold uppercase tracking-wider text-slate-500">
                        Application Reference
                      </div>
                      <div className="text-lg font-black font-mono text-slate-950">
                        {app.referenceNumber}
                      </div>
                      <div className="text-xs text-slate-600 font-medium">
                        Submitted {formatDateTime(app.submittedAt)} • {app.country}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`px-3.5 py-1.5 rounded-full text-xs font-black border ${style.badgeClass}`}>
                        Application Status: {style.label}
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
                      <div className="text-[10px] font-mono uppercase font-bold text-slate-500">
                        Requested Amount
                      </div>
                      <div className="text-sm font-black font-mono text-slate-950 mt-1">
                        {formatUsd(app.requestedAmount)}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
                      <div className="text-[10px] font-mono uppercase font-bold text-slate-500">
                        Final Approved Amount
                      </div>
                      <div className="text-sm font-black font-mono text-emerald-800 mt-1">
                        {app.approvedAmount !== null ? formatUsd(app.approvedAmount) : 'Pending Decision'}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
                      <div className="text-[10px] font-mono uppercase font-bold text-slate-500">
                        Decision Date
                      </div>
                      <div className="text-sm font-bold text-slate-900 mt-1">
                        {formatDateTime(app.approvedAt || app.rejectedAt || app.reviewedAt)}
                      </div>
                    </div>

                    <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
                      <div className="text-[10px] font-mono uppercase font-bold text-slate-500">
                        Payment Status
                      </div>
                      <div className="text-xs font-black text-slate-900 mt-1">
                        {PAYMENT_STATUS_LABELS[app.paymentStatus]}
                      </div>
                    </div>
                  </div>

                  {/* Rejection Explanation Box */}
                  {app.status === 'REJECTED' && (
                    <div
                      id={`grant-rejection-explanation-${app.id}`}
                      className="p-5 rounded-2xl bg-rose-50 border-2 border-rose-300 space-y-2"
                    >
                      <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-rose-900">
                        <XCircle className="w-4 h-4 text-rose-600" />
                        <span>Grant Review Team&apos;s Explanation</span>
                      </div>
                      <p className="text-sm font-semibold text-rose-950 leading-relaxed">
                        {app.rejectionReason ||
                          'After carefully reviewing your application, we are unable to approve it at this time.'}
                      </p>
                    </div>
                  )}

                  {/* Approved awaiting funding authorization notice */}
                  {app.status === 'APPROVED' && app.creditHoldNotice && (
                    <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 text-xs sm:text-sm font-semibold flex items-start gap-2.5">
                      <Clock className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                      <span>{app.creditHoldNotice}</span>
                    </div>
                  )}

                  {/* Confirmed Credit & Ledger Receipt Banner */}
                  {app.status === 'PAID' && app.credited && (
                    <div className="p-5 rounded-2xl bg-emerald-50 border-2 border-emerald-300 space-y-2">
                      <div className="flex items-center gap-2 text-xs font-black uppercase tracking-wider text-emerald-900">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                        <span>Grant Credit Confirmed on Your Monvera Account</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs text-emerald-950 font-semibold">
                        <div>
                          <span className="text-emerald-700 block">Amount Credited</span>
                          <span className="font-mono font-black">{formatUsd(app.creditedAmount)}</span>
                        </div>
                        <div>
                          <span className="text-emerald-700 block">Payment Reference</span>
                          <span className="font-mono font-black">{app.paymentReference || '—'}</span>
                        </div>
                        <div>
                          <span className="text-emerald-700 block">Credited Date</span>
                          <span className="font-bold">{formatDateTime(app.paidAt)}</span>
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="text-xs text-slate-600 bg-slate-50 rounded-2xl p-4 border border-slate-200 space-y-1">
                    <div>
                      <span className="font-bold text-slate-800">Purpose: </span>
                      <span>{app.purpose}</span>
                    </div>
                    <div>
                      <span className="font-bold text-slate-800">Debit Card Eligibility Confirmed: </span>
                      <span>{getCardNetworkLabel(app.debitCardNetwork)} (No sensitive card details collected)</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Transparent Customer-Facing Programme Disclosures */}
      <section className="rounded-3xl bg-white border border-slate-300 shadow-sm p-6 sm:p-7 space-y-4">
        <div className="flex items-center gap-2.5">
          <FileCheck2 className="w-5 h-5 text-slate-900" />
          <h2 className="text-lg font-black text-slate-950">Programme Terms &amp; Important Disclosures</h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs sm:text-sm text-slate-700">
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
            <strong className="text-slate-950 block mb-0.5">1. Free Application — Zero Fees</strong>
            Applying is 100% free. Monvera never charges an application fee, processing fee, or release fee.
          </div>
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
            <strong className="text-slate-950 block mb-0.5">2. Independent Assessment &amp; Final Amount</strong>
            Submission does not guarantee approval. The Monvera Grant Review Team decides eligibility and final approved amounts ($
            {MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')}–$
            {MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD).
          </div>
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
            <strong className="text-slate-950 block mb-0.5">3. Review Timeline &amp; Verification</strong>
            Applicants normally receive an update within 24 hours, subject to operational capacity. Additional KYC or identity verification may be required.
          </div>
          <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200">
            <strong className="text-slate-950 block mb-0.5">4. Worldwide Participation &amp; Payouts</strong>
            International applications are subject to applicable laws, sanctions screening, verification, funding availability, and supported payment arrangements. Approved grants are credited only after authorized funding and payment processing.
          </div>
        </div>
      </section>

      {/* Application Form */}
      {isLoadingApps && !eligibility ? (
        <section
          id="grant-eligibility-loading"
          className="p-6 rounded-3xl bg-slate-50 border border-slate-300 text-xs sm:text-sm text-slate-700 font-semibold flex items-center gap-3"
        >
          <Clock className="w-5 h-5 text-slate-600 shrink-0" />
          <span>Verifying your grant application eligibility...</span>
        </section>
      ) : !hasVerifiedEligibility ? (
        <section
          id="grant-eligibility-unavailable"
          className="p-6 rounded-3xl bg-amber-50 border border-amber-300 text-xs sm:text-sm text-amber-950 font-semibold flex items-center gap-3"
        >
          <AlertCircle className="w-5 h-5 text-amber-700 shrink-0" />
          <span>Unable to verify your grant eligibility right now. Please refresh status before submitting an application.</span>
        </section>
      ) : canSubmitNewApplication ? (
        <section className="rounded-3xl bg-white border-2 border-slate-300 shadow-md p-6 sm:p-8 space-y-6">
          <div className="border-b border-slate-200 pb-4 space-y-1">
            <h2 className="text-xl sm:text-2xl font-black text-slate-950">
              Submit Grant Application
            </h2>
            <p className="text-xs sm:text-sm text-slate-600 font-medium">
              Your verified Monvera profile details are prefilled below. Review and complete the remaining fields carefully.
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Existing Account Summary Pill */}
            <div className="p-4 rounded-2xl bg-slate-50 border border-slate-200 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div>
                <span className="font-bold text-slate-500 uppercase tracking-wider block">Linked Monvera Account</span>
                <span className="font-mono font-black text-slate-950">
                  MVB •••• {currentUser.permanentAccountNumber.slice(-4)} ({currentUser.email})
                </span>
              </div>
              <span className="px-3 py-1 rounded-full bg-emerald-100 text-emerald-900 font-bold border border-emerald-300">
                Authenticated Member
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-1.5">
                <label htmlFor="grant-full-name" className="block text-xs font-bold text-slate-800">
                  Full Legal Name <span className="text-rose-600">*</span>
                </label>
                <input
                  id="grant-full-name"
                  type="text"
                  required
                  value={fullLegalName}
                  onChange={(e) => setFullLegalName(e.target.value)}
                  placeholder="Enter your full legal name"
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>

              <div>
                <CountrySelector
                  id="grant-country-selector"
                  label="Country / Territory of Residence"
                  value={country}
                  onChange={(selected) => setCountry(selected.name)}
                  required
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="grant-email" className="block text-xs font-bold text-slate-800">
                  Email Address <span className="text-rose-600">*</span>
                </label>
                <input
                  id="grant-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="grant-phone" className="block text-xs font-bold text-slate-800">
                  Phone Number <span className="text-rose-600">*</span>
                </label>
                <input
                  id="grant-phone"
                  type="tel"
                  required
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+1 555 000 0000"
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="grant-address" className="block text-xs font-bold text-slate-800">
                Residential Address <span className="text-rose-600">*</span>
              </label>
              <input
                id="grant-address"
                type="text"
                required
                value={residentialAddress}
                onChange={(e) => setResidentialAddress(e.target.value)}
                placeholder="Street address, city, postal code"
                className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div className="space-y-1.5">
                <label htmlFor="grant-amount" className="block text-xs font-bold text-slate-800">
                  Requested Grant Amount (USD) <span className="text-rose-600">*</span>
                </label>
                <input
                  ref={grantAmountInputRef}
                  id="grant-amount"
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  min={MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd}
                  max={MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd}
                  required
                  placeholder="5,000"
                  value={formattedRequestedAmount}
                  onKeyDown={(e) => {
                    const inputEl = e.currentTarget;
                    const res = resolveCommaNavigationDeletion(
                      formattedRequestedAmount,
                      inputEl.selectionStart ?? formattedRequestedAmount.length,
                      inputEl.selectionEnd ?? formattedRequestedAmount.length,
                      e.key
                    );
                    if (res) {
                      e.preventDefault();
                      pendingGrantCaretRef.current = res.caretPosition;
                      setRequestedAmount(res.rawValue);
                    }
                  }}
                  onChange={(e) => {
                    const res = applyFormattedAmountChange(
                      e.target.value,
                      e.target.selectionStart
                    );
                    pendingGrantCaretRef.current = res.caretPosition;
                    setRequestedAmount(res.rawValue);
                  }}
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-mono font-bold text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
                <p className="text-[11px] text-slate-500 font-medium tabular-nums">
                  Minimum ${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD — Maximum $
                  {MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US', { minimumFractionDigits: 2 })} USD. Final approved amount is determined by the Monvera Grant Review Team.
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="grant-purpose" className="block text-xs font-bold text-slate-800">
                  Purpose of Grant <span className="text-rose-600">*</span>
                </label>
                <input
                  id="grant-purpose"
                  type="text"
                  required
                  list="grant-purpose-suggestions"
                  value={purpose}
                  onChange={(e) => setPurpose(e.target.value)}
                  placeholder="Select or summarize the primary purpose"
                  className="w-full px-4 py-2.5 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
                />
                <datalist id="grant-purpose-suggestions">
                  {PURPOSE_SUGGESTIONS.map((item) => (
                    <option key={item} value={item} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="grant-explanation" className="block text-xs font-bold text-slate-800">
                Application Statement &amp; Why You Are Applying <span className="text-rose-600">*</span>
              </label>
              <textarea
                id="grant-explanation"
                rows={4}
                required
                minLength={20}
                maxLength={2500}
                value={explanation}
                onChange={(e) => setExplanation(e.target.value)}
                placeholder="Explain your situation, intended use of the grant funds, and how this support will assist you (minimum 20 characters)."
                className="w-full px-4 py-3 rounded-xl border border-slate-300 text-sm font-medium text-slate-950 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            {/* Non-Sensitive Debit Card Eligibility Assessment */}
            <div className="p-5 rounded-2xl bg-slate-50 border border-slate-300 space-y-4">
              <div className="flex items-start gap-3">
                <CreditCard className="w-5 h-5 text-slate-800 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <h3 className="text-sm font-black text-slate-950">
                    Supported Debit Card Eligibility Confirmation
                  </h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Participation requires access to an active supported debit card for the intended withdrawal arrangement.
                  </p>
                </div>
              </div>

              <label className="flex items-start gap-2.5 text-xs font-bold text-slate-900 cursor-pointer">
                <input
                  id="grant-debit-confirm"
                  type="checkbox"
                  checked={hasSupportedDebitCard}
                  onChange={(e) => setHasSupportedDebitCard(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-400 text-emerald-600 focus:ring-emerald-600"
                />
                <span>I confirm that I have an active supported debit card for programme withdrawal eligibility.</span>
              </label>

              <fieldset className="space-y-2.5">
                <legend className="block text-xs font-bold text-slate-700">
                  Supported Card Network <span className="text-rose-600">*</span>
                </legend>
                <div
                  id="grant-card-network"
                  role="radiogroup"
                  aria-label="Supported Card Network"
                  className="grid grid-cols-2 sm:grid-cols-3 gap-2.5"
                >
                  {CARD_NETWORK_OPTIONS.map((option) => {
                    const isSelected = debitCardNetwork === option.value;
                    return (
                      <label
                        key={option.value}
                        htmlFor={`grant-card-network-${option.value.toLowerCase()}`}
                        className={`relative flex flex-col items-center justify-center gap-2 rounded-xl border px-3 py-3 text-center transition-all cursor-pointer select-none min-h-[76px] focus-within:ring-2 focus-within:ring-emerald-600 focus-within:ring-offset-1 ${
                          isSelected
                            ? 'bg-emerald-50/70 border-emerald-600 text-slate-950 shadow-xs ring-1 ring-emerald-600'
                            : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50/60 text-slate-800'
                        }`}
                      >
                        <input
                          id={`grant-card-network-${option.value.toLowerCase()}`}
                          type="radio"
                          name="grant-debit-card-network"
                          value={option.value}
                          checked={isSelected}
                          onChange={() => setDebitCardNetwork(option.value)}
                          className="sr-only"
                        />
                        <span className="flex items-center justify-center h-7">{option.logo}</span>
                        <span className="text-[11px] sm:text-xs font-semibold leading-tight">
                          {option.label}
                        </span>
                        {isSelected && (
                          <CheckCircle2
                            className="w-3.5 h-3.5 text-emerald-700 absolute top-2 right-2"
                            aria-hidden="true"
                          />
                        )}
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            </div>

            {/* Required Declarations & Consents */}
            <div className="space-y-3 p-5 rounded-2xl bg-amber-50/70 border border-amber-300 text-xs text-slate-800">
              <label className="flex items-start gap-2.5 cursor-pointer font-semibold">
                <input
                  id="grant-decl-checkbox"
                  type="checkbox"
                  checked={declarationsAccepted}
                  onChange={(e) => setDeclarationsAccepted(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-400 text-emerald-600"
                />
                <span>
                  I declare that all information provided is truthful and accurate, and I understand applying is free with no guarantee of approval.
                </span>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer font-semibold">
                <input
                  id="grant-consent-checkbox"
                  type="checkbox"
                  checked={consentAccepted}
                  onChange={(e) => setConsentAccepted(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-400 text-emerald-600"
                />
                <span>
                  I consent to Monvera Grant Review Team evaluating my application, requesting additional verification if needed, and setting a final approved amount that may differ from my requested amount.
                </span>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer font-semibold">
                <input
                  id="grant-intl-checkbox"
                  type="checkbox"
                  checked={internationalComplianceAcknowledged}
                  onChange={(e) => setInternationalComplianceAcknowledged(e.target.checked)}
                  className="mt-0.5 w-4 h-4 rounded border-slate-400 text-emerald-600"
                />
                <span className="inline-flex items-start gap-1">
                  <Globe className="w-3.5 h-3.5 text-slate-700 shrink-0 mt-0.5" />
                  <span>
                    I acknowledge that worldwide participation is subject to applicable laws, sanctions compliance, verification, funding availability, and supported payment arrangements, and that approved grants are credited only after authorized funding and payment processing.
                  </span>
                </span>
              </label>
            </div>

            {submitError && (
              <div className="p-4 rounded-2xl bg-rose-50 border border-rose-300 text-rose-900 text-xs font-bold flex items-center gap-2">
                <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0" />
                <span>{submitError}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
              <p className="text-[11px] text-slate-500 font-medium">
                Normally reviewed within 24 hours, subject to operational capacity.
              </p>
              <button
                id="grant-submit-btn"
                type="submit"
                disabled={isSubmitting}
                className="px-7 py-3.5 rounded-xl bg-slate-950 hover:bg-slate-800 text-white font-black text-xs sm:text-sm transition-all shadow-md cursor-pointer disabled:opacity-60"
              >
                {isSubmitting ? 'Submitting Application...' : 'Submit Grant Application'}
              </button>
            </div>
          </form>
        </section>
      ) : isPermanentlyIneligible ? (
        <section
          id="grant-permanent-ineligibility-notice"
          className="p-6 rounded-3xl bg-slate-50 border border-slate-300 text-xs sm:text-sm text-slate-800 font-semibold flex items-start gap-3"
        >
          <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-black text-slate-950">Grant Eligibility Complete</div>
            <p className="font-medium text-slate-700 leading-relaxed">
              {eligibility?.message ||
                `You have already received grant approval${
                  approvedOrPaidApplication?.referenceNumber
                    ? ` (${approvedOrPaidApplication.referenceNumber})`
                    : ''
                } under this programme and are not eligible to submit another grant application.`}
            </p>
          </div>
        </section>
      ) : (
        <section
          id="grant-active-application-notice"
          className="p-6 rounded-3xl bg-slate-50 border border-slate-300 text-xs sm:text-sm text-slate-700 font-semibold flex items-center gap-3"
        >
          <ShieldCheck className="w-5 h-5 text-emerald-700 shrink-0" />
          <span>
            {eligibility?.message ||
              `You currently have an application on file (${activeOrPaidApplication?.referenceNumber}). Multiple simultaneous active applications are not permitted.`}
          </span>
        </section>
      )}
    </div>
  );
};
