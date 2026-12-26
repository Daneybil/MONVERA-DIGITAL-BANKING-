import React, { useEffect, useState } from 'react';
import { Award, ArrowRight, CheckCircle2, Clock, ShieldCheck, XCircle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { grantApi } from '../../services/grantApi';
import {
  MONVERA_GRANT_PROGRAMME_CONFIG,
  type GrantApplicationCustomerView,
  type GrantApplicationStatus,
} from '../../types/grant';

interface GrantProgrammeBannerProps {
  onOpenGrants: () => void;
}

const STATUS_BADGE_MAP: Record<
  GrantApplicationStatus,
  { label: string; badgeClass: string; Icon: React.ElementType }
> = {
  PENDING_REVIEW: {
    label: 'Pending Review',
    badgeClass: 'bg-amber-50 text-amber-900 border-amber-200',
    Icon: Clock,
  },
  UNDER_REVIEW: {
    label: 'Under Review',
    badgeClass: 'bg-sky-50 text-sky-900 border-sky-200',
    Icon: Clock,
  },
  APPROVED: {
    label: 'Approved',
    badgeClass: 'bg-emerald-50 text-emerald-900 border-emerald-200',
    Icon: CheckCircle2,
  },
  REJECTED: {
    label: 'Rejected',
    badgeClass: 'bg-rose-50 text-rose-900 border-rose-200',
    Icon: XCircle,
  },
  PAYMENT_PROCESSING: {
    label: 'Payment Processing',
    badgeClass: 'bg-cyan-50 text-cyan-900 border-cyan-200',
    Icon: Clock,
  },
  PAID: {
    label: 'Paid',
    badgeClass: 'bg-emerald-50 text-emerald-900 border-emerald-300',
    Icon: CheckCircle2,
  },
};

export const GrantProgrammeBanner: React.FC<GrantProgrammeBannerProps> = ({ onOpenGrants }) => {
  const { currentUser } = useAuth();
  const [latestApp, setLatestApp] = useState<GrantApplicationCustomerView | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    async function loadSummary() {
      if (!currentUser?.id) return;
      try {
        const res = await grantApi.getMyGrantApplications();
        if (active && Array.isArray(res.applications) && res.applications.length > 0) {
          setLatestApp(res.applications[0]);
        }
      } catch {
        // Silently defer to full Grant Programme view if offline/reconnecting
      } finally {
        if (active) setLoaded(true);
      }
    }
    loadSummary();

    const onUpdated = () => loadSummary();
    window.addEventListener('monvera_grant_updated', onUpdated);
    return () => {
      active = false;
      window.removeEventListener('monvera_grant_updated', onUpdated);
    };
  }, [currentUser?.id]);

  const statusMeta = latestApp ? STATUS_BADGE_MAP[latestApp.status] : null;
  const StatusIcon = statusMeta?.Icon;

  return (
    <section
      id="grant-programme-dashboard-banner"
      aria-label={MONVERA_GRANT_PROGRAMME_CONFIG.programmeName}
      className="rounded-2xl bg-white border border-slate-200 shadow-xs px-5 py-4 sm:px-6 sm:py-5"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 lg:gap-6">
        <div className="flex items-start gap-3.5 min-w-0 flex-1">
          <div className="w-10 h-10 rounded-xl bg-slate-900 text-amber-300 flex items-center justify-center shrink-0 mt-0.5">
            <Award className="w-5 h-5" strokeWidth={2} />
          </div>

          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <span className="inline-flex items-center px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-widest bg-slate-100 text-slate-900 border border-slate-200">
                MONVERA GRANT
              </span>
              <span className="text-slate-300 text-xs select-none" aria-hidden="true">
                ·
              </span>
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-800">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                <span>Free to Apply · $0 Application Fee</span>
              </span>
              {loaded && latestApp && statusMeta && StatusIcon && (
                <>
                  <span className="text-slate-300 text-xs select-none" aria-hidden="true">
                    ·
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold border ${statusMeta.badgeClass}`}
                  >
                    <StatusIcon className="w-3 h-3 shrink-0" />
                    <span>Status: {statusMeta.label}</span>
                  </span>
                </>
              )}
            </div>

            <h3 className="text-base sm:text-lg font-bold tracking-tight text-slate-950 leading-snug">
              {MONVERA_GRANT_PROGRAMME_CONFIG.programmeName}
            </h3>

            <p className="text-xs sm:text-[13px] text-slate-600 leading-relaxed max-w-3xl">
              Eligible Monvera customers worldwide may apply for seasonal financial support ranging from{' '}
              <span className="font-semibold text-slate-950 tabular-nums">
                ${MONVERA_GRANT_PROGRAMME_CONFIG.minAmountUsd.toLocaleString('en-US')}–$
                {MONVERA_GRANT_PROGRAMME_CONFIG.maxAmountUsd.toLocaleString('en-US')} USD
              </span>
              . Applications are reviewed by the Monvera Grant Review Team at no application cost.
            </p>

            <p className="text-[11px] text-slate-500 leading-normal">
              Proposed Funding Partner:{' '}
              <span className="font-semibold text-slate-700">
                {MONVERA_GRANT_PROGRAMME_CONFIG.proposedFundingPartner}
              </span>{' '}
              — {MONVERA_GRANT_PROGRAMME_CONFIG.fundingPartnerQualification}
            </p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row lg:flex-col items-stretch sm:items-center lg:items-end gap-1.5 shrink-0 pl-0 lg:pl-4 pt-3 lg:pt-0 border-t lg:border-t-0 lg:border-l border-slate-100">
          {latestApp ? (
            <>
              <button
                id="grant-banner-status-btn"
                type="button"
                onClick={onOpenGrants}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] lg:min-h-[40px] rounded-lg bg-slate-950 hover:bg-slate-800 text-white font-semibold text-xs sm:text-[13px] transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
              >
                <span>View Application Status</span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </button>
              <span className="text-[11px] font-mono tabular-nums text-slate-500 text-center lg:text-right">
                Ref: {latestApp.referenceNumber}
              </span>
            </>
          ) : (
            <button
              id="grant-banner-apply-btn"
              type="button"
              onClick={onOpenGrants}
              className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] lg:min-h-[40px] rounded-lg bg-slate-950 hover:bg-slate-800 text-white font-semibold text-xs sm:text-[13px] transition-colors whitespace-nowrap shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 focus-visible:ring-offset-2"
            >
              <span>Apply Now</span>
              <ArrowRight className="w-4 h-4 shrink-0" />
            </button>
          )}
        </div>
      </div>
    </section>
  );
};

