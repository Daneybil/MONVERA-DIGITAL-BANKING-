import React, { useState } from 'react';
import { UserProfile } from '../../types';
import {
  Search,
  Filter,
  User,
  ShieldCheck,
  ShieldAlert,
  Lock,
  Unlock,
  MoreVertical,
  ChevronRight,
  Download,
  CheckCircle2,
  AlertCircle,
  Clock,
  Coins,
} from 'lucide-react';
import { AdminConfirmationModal } from './AdminConfirmationModal';

interface AdminCustomersViewProps {
  customers: (UserProfile & { balanceMetrics?: any })[];
  orphanedProfiles?: (UserProfile & { balanceMetrics?: any; accountClassification?: string; registrationTimestampMs?: number })[];
  authCrossCheckAvailable?: boolean;
  authCrossCheckWarning?: string | null;
  onSelectCustomer: (customer: UserProfile & { balanceMetrics?: any }) => void;
  onToggleStatus: (userId: string, reason: string) => Promise<void>;
  onRefreshData?: () => Promise<void>;
}

type AdminCustomerRecord = UserProfile & {
  balanceMetrics?: any;
  registrationTimestampMs?: number;
  authCreatedAt?: string | null;
  accountClassification?: string;
};

function getSafeInitials(firstName?: string | null, lastName?: string | null, email?: string | null): string {
  const first = typeof firstName === 'string' ? firstName.trim() : '';
  const last = typeof lastName === 'string' ? lastName.trim() : '';
  const initials = `${first ? first[0] : ''}${last ? last[0] : ''}`.toUpperCase();
  if (initials) return initials;
  const mail = typeof email === 'string' ? email.trim() : '';
  if (mail) return mail[0].toUpperCase();
  return '?';
}

function getRegistrationTimestampMs(cust: AdminCustomerRecord): number {
  if (typeof cust.authCreatedAt === 'string' && cust.authCreatedAt.trim()) {
    const parsedAuth = Date.parse(cust.authCreatedAt.trim());
    if (Number.isFinite(parsedAuth) && parsedAuth > 0) return parsedAuth;
  }
  const numeric = Number(cust.registrationTimestampMs);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  if (typeof cust.createdAt === 'string' && cust.createdAt.trim()) {
    const parsedCreated = Date.parse(cust.createdAt.trim());
    if (Number.isFinite(parsedCreated) && parsedCreated > 0) return parsedCreated;
  }
  return 0;
}

function formatSafeRegistrationDate(cust: AdminCustomerRecord): string {
  const ms = getRegistrationTimestampMs(cust);
  if (ms <= 0) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const AdminCustomersView: React.FC<AdminCustomersViewProps> = ({
  customers,
  orphanedProfiles = [],
  authCrossCheckAvailable,
  authCrossCheckWarning,
  onSelectCustomer,
  onToggleStatus,
  onRefreshData,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [showOrphaned, setShowOrphaned] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'frozen'>('all');
  const [kycFilter, setKycFilter] = useState<'all' | 'verified' | 'pending' | 'unverified'>('all');

  // Confirmation modal state
  const [confirmConfig, setConfirmConfig] = useState<{
    isOpen: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    variant: 'danger' | 'warning' | 'primary';
    targetName: string;
    action: (reason: string) => Promise<void>;
  }>({
    isOpen: false,
    title: '',
    description: '',
    confirmLabel: '',
    variant: 'primary',
    targetName: '',
    action: async () => {},
  });

  const dedupedByUid = Array.from(
    (customers as AdminCustomerRecord[]).reduce((map, cust) => {
      if (!cust?.id) return map;
      if (!map.has(cust.id)) {
        map.set(cust.id, cust);
      }
      return map;
    }, new Map<string, AdminCustomerRecord>()).values()
  );

  const filteredCustomers = dedupedByUid
    .filter((cust) => {
      const term = searchTerm.toLowerCase();
      const matchesSearch =
        (cust.firstName || '').toLowerCase().includes(term) ||
        (cust.lastName || '').toLowerCase().includes(term) ||
        (cust.email || '').toLowerCase().includes(term) ||
        (cust.username || '').toLowerCase().includes(term) ||
        (cust.permanentAccountNumber || '').includes(term);

      const matchesStatus =
        statusFilter === 'all' ? true : cust.status === statusFilter;

      const matchesKyc =
        kycFilter === 'all'
          ? true
          : kycFilter === 'verified'
          ? cust.kycStatus === 'verified'
          : kycFilter === 'pending'
          ? cust.kycStatus === 'pending'
          : cust.kycStatus === 'unverified' || !cust.kycStatus;

      return matchesSearch && matchesStatus && matchesKyc;
    })
    .sort(
      (a, b) =>
        getRegistrationTimestampMs(b) - getRegistrationTimestampMs(a) ||
        String(a.id || '').localeCompare(String(b.id || ''))
    );

  return (
    <div className="space-y-6">
      {/* Header & Stats Bar */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-black text-slate-900 tracking-tight">Customer Account Management</h2>
          <p className="text-sm font-semibold text-slate-500 mt-0.5">
            Search, inspect dossiers, and manage restrictions across {dedupedByUid.length} registered banking clients
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="px-4 py-2.5 rounded-xl bg-slate-100 border border-slate-200 text-sm font-bold text-slate-700 shadow-xs">
            Total Available Liquidity: <strong className="text-slate-950 font-black font-mono ml-1">
              ${dedupedByUid
                .reduce((acc, c) => acc + (c.balanceMetrics?.checkingBalance || 0), 0)
                .toLocaleString('en-US', { minimumFractionDigits: 2 })}
            </strong>
          </div>
        </div>
      </div>

      {/* Firebase Auth Cross-Check Warning Banner */}
      {authCrossCheckAvailable === false && (
        <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 flex items-start gap-3 text-xs sm:text-sm font-semibold shadow-xs">
          <AlertCircle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <div className="font-black text-amber-950">Firebase Authentication Cross-Check Incomplete</div>
            <div className="text-amber-900 mt-0.5">
              {authCrossCheckWarning || 'The customer directory could not be fully verified against Firebase Authentication. Existing records are preserved below for review.'}
            </div>
          </div>
        </div>
      )}

      {/* Filter and Search Toolbar */}
      <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200 shadow-xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4">
        {/* Search Input */}
        <div className="relative flex-1">
          <Search className="w-5 h-5 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Search by legal name, @handle, account number, or email..."
            className="w-full pl-11 pr-4 py-2.5 text-sm font-semibold rounded-xl border border-slate-200 focus:outline-hidden focus:ring-2 focus:ring-slate-900/15 focus:border-slate-800 text-slate-900 placeholder:text-slate-400 placeholder:font-normal shadow-xs"
          />
        </div>

        {/* Filter Pills */}
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-1.5 bg-slate-100 p-1.5 rounded-xl border border-slate-200 text-xs">
            <span className="text-slate-500 px-2 font-bold uppercase tracking-wider text-[11px]">Status:</span>
            {(['all', 'active', 'frozen'] as const).map((st) => (
              <button
                key={st}
                onClick={() => setStatusFilter(st)}
                className={`px-3 py-1.5 rounded-lg font-extrabold capitalize transition-all ${
                  statusFilter === st
                    ? 'bg-white text-slate-950 shadow-sm'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {st}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5 bg-slate-100 p-1.5 rounded-xl border border-slate-200 text-xs">
            <span className="text-slate-500 px-2 font-bold uppercase tracking-wider text-[11px]">KYC:</span>
            {(['all', 'verified', 'pending', 'unverified'] as const).map((k) => (
              <button
                key={k}
                onClick={() => setKycFilter(k)}
                className={`px-3 py-1.5 rounded-lg font-extrabold capitalize transition-all ${
                  kycFilter === k
                    ? 'bg-white text-slate-950 shadow-sm'
                    : 'text-slate-600 hover:text-slate-950'
                }`}
              >
                {k}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Customer Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left">
            <thead className="bg-slate-100/80 text-slate-800 border-b border-slate-200">
              <tr>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider">Client Legal Profile</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider">Account Number</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider">KYC Verification</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider">Account Status</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider text-right">Available Checking</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider text-right">Total Net Worth</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider">Registration Date</th>
                <th className="p-4 sm:p-5 text-xs font-black uppercase tracking-wider text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredCustomers.length === 0 ? (
                <tr>
                  <td colSpan={8} className="p-12 text-center text-slate-500 font-bold text-sm">
                    No customers found matching the search and filter criteria.
                  </td>
                </tr>
              ) : (
                filteredCustomers.map((cust) => {
                  const isFrozen = cust.status === 'frozen';
                  const isKycVerified = cust.kycStatus === 'verified';
                  const isKycPending = cust.kycStatus === 'pending';

                  return (
                    <tr
                      key={cust.id}
                      className="hover:bg-slate-50/90 transition-colors group cursor-pointer"
                      onClick={() => onSelectCustomer(cust)}
                    >
                      {/* Legal Profile */}
                      <td className="p-4 sm:p-5">
                        <div className="flex items-center gap-3.5">
                          <div className="relative">
                            {cust.avatarUrl ? (
                              <img
                                src={cust.avatarUrl}
                                alt={cust.firstName}
                                className="w-12 h-12 rounded-2xl object-cover shadow-xs"
                              />
                            ) : (
                              <div className="w-12 h-12 rounded-2xl bg-slate-900 text-amber-400 font-black flex items-center justify-center text-base shadow-xs">
                                {getSafeInitials(cust.firstName, cust.lastName, cust.email)}
                              </div>
                            )}
                            <span
                              className={`absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border-2 border-white ${
                                isFrozen ? 'bg-rose-500' : 'bg-emerald-500'
                              }`}
                            />
                          </div>

                          <div>
                            <div className="font-extrabold text-slate-950 text-base flex items-center gap-2">
                              <span>{cust.firstName} {cust.lastName}</span>
                              <span className="text-xs font-bold text-slate-400">@{cust.username}</span>
                            </div>
                            <div className="text-slate-500 font-semibold text-xs mt-1">
                              Acc: {cust.permanentAccountNumber} • {cust.membershipTier || 'Premier'}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* Account Number */}
                      <td className="p-4 sm:p-5 font-mono font-black text-sm text-slate-950">
                        {cust.permanentAccountNumber}
                      </td>

                      {/* KYC Verification */}
                      <td className="p-4 sm:p-5">
                        <span
                          className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold border ${
                            isKycVerified
                              ? 'bg-blue-50 text-blue-800 border-blue-200'
                              : isKycPending
                              ? 'bg-amber-50 text-amber-900 border-amber-300'
                              : 'bg-slate-100 text-slate-700 border-slate-200'
                          }`}
                        >
                          {isKycVerified ? (
                            <>
                              <ShieldCheck className="w-4 h-4 text-blue-600 stroke-[2.5]" />
                              Tier 3 Verified
                            </>
                          ) : isKycPending ? (
                            <>
                              <Clock className="w-4 h-4 text-amber-600 stroke-[2.5]" />
                              Review Pending
                            </>
                          ) : (
                            <>
                              <AlertCircle className="w-4 h-4 text-slate-500 stroke-[2.5]" />
                              Unverified
                            </>
                          )}
                        </span>
                      </td>

                      {/* Account Status */}
                      <td className="p-4 sm:p-5">
                        <div className="flex flex-col items-start gap-1">
                          <span
                            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-extrabold border ${
                              isFrozen
                                ? 'bg-rose-50 text-rose-800 border-rose-200'
                                : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            }`}
                          >
                            {isFrozen ? (
                              <>
                                <Lock className="w-3.5 h-3.5 text-rose-600 stroke-[2.5]" /> Frozen / Restricted
                              </>
                            ) : (
                              <>
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 stroke-[2.5]" /> Active & Unrestricted
                              </>
                            )}
                          </span>
                          {cust.accountClassification === 'PENDING_PROVISIONING' && (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-900 border border-amber-300">
                              <Clock className="w-3 h-3 text-amber-700" />
                              Pending Provisioning
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Available Checking */}
                      <td className="p-4 sm:p-5 text-right font-mono font-black text-sm sm:text-base text-slate-950">
                        ${(cust.balanceMetrics?.checkingBalance || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                      </td>

                      {/* Total Balance */}
                      <td className="p-4 sm:p-5 text-right font-mono font-black text-sm sm:text-base text-amber-700">
                        ${(cust.balanceMetrics?.totalBalance || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}
                      </td>

                      {/* Reg Date */}
                      <td className="p-4 sm:p-5 text-slate-700 font-bold text-xs sm:text-sm whitespace-nowrap">
                        {formatSafeRegistrationDate(cust)}
                      </td>

                      {/* Actions */}
                      <td className="p-4 sm:p-5 text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-2.5">
                          <button
                            onClick={() => onSelectCustomer(cust)}
                            className="px-3.5 py-2 rounded-xl bg-slate-900 text-white font-bold text-xs sm:text-sm hover:bg-slate-800 transition-colors flex items-center gap-1 shadow-xs"
                          >
                            Dossier <ChevronRight className="w-4 h-4" />
                          </button>

                          <button
                            onClick={() => {
                              setConfirmConfig({
                                isOpen: true,
                                title: isFrozen ? 'Unfreeze Customer Account' : 'Freeze Customer Account',
                                description: isFrozen
                                  ? `You are restoring transactional privileges to ${cust.firstName} ${cust.lastName}.`
                                  : `You are freezing ${cust.firstName} ${cust.lastName}'s account. All withdrawals and outbound transfers will be blocked.`,
                                confirmLabel: isFrozen ? 'Unfreeze Account' : 'Freeze Account',
                                variant: isFrozen ? 'primary' : 'danger',
                                targetName: `${cust.firstName} ${cust.lastName} (${cust.permanentAccountNumber})`,
                                action: async (reason) => {
                                  await onToggleStatus(cust.id, reason);
                                  if (onRefreshData) await onRefreshData();
                                },
                              });
                            }}
                            title={isFrozen ? 'Unfreeze account' : 'Freeze account'}
                            className={`p-2.5 rounded-xl border transition-colors ${
                              isFrozen
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                                : 'bg-rose-50 border-rose-200 text-rose-800 hover:bg-rose-100'
                            }`}
                          >
                            {isFrozen ? <Unlock className="w-4.5 h-4.5 stroke-[2.5]" /> : <Lock className="w-4.5 h-4.5 stroke-[2.5]" />}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Read-Only Unverified / Orphaned Profiles Section */}
      {orphanedProfiles.length > 0 && (
        <div className="bg-amber-50/70 rounded-2xl border border-amber-200 shadow-xs overflow-hidden">
          <button
            type="button"
            onClick={() => setShowOrphaned((prev) => !prev)}
            className="w-full px-5 py-3.5 flex items-center justify-between text-left hover:bg-amber-50 transition-colors cursor-pointer"
          >
            <div className="flex items-center gap-2.5 text-xs sm:text-sm font-extrabold text-amber-950">
              <AlertCircle className="w-4 h-4 text-amber-700 shrink-0" />
              <span>Unverified / Orphaned Firestore Profiles ({orphanedProfiles.length})</span>
              <span className="px-2 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                Read-Only • Not Auth-Verified
              </span>
            </div>
            <ChevronRight
              className={`w-4 h-4 text-amber-800 transition-transform ${showOrphaned ? 'rotate-90' : ''}`}
            />
          </button>
          {showOrphaned && (
            <div className="px-5 pb-4 border-t border-amber-200/80 divide-y divide-amber-200/60">
              <p className="py-2.5 text-xs font-medium text-amber-900">
                These Firestore profile records have no matching Firebase Authentication account. They are preserved for review and are not listed as verified customers.
              </p>
              {orphanedProfiles.map((op) => (
                <div key={op.id} className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-bold text-slate-900">
                      {`${op.firstName || ''} ${op.lastName || ''}`.trim() || op.email || op.id}
                    </div>
                    <div className="text-slate-600 font-mono text-[11px]">
                      UID: {op.id} {op.email ? `• ${op.email}` : ''}
                    </div>
                  </div>
                  <div className="text-slate-700 font-semibold">
                    {formatSafeRegistrationDate(op)}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Confirmation Modal */}
      <AdminConfirmationModal
        isOpen={confirmConfig.isOpen}
        onClose={() => setConfirmConfig((prev) => ({ ...prev, isOpen: false }))}
        onConfirm={confirmConfig.action}
        title={confirmConfig.title}
        description={confirmConfig.description}
        confirmLabel={confirmConfig.confirmLabel}
        confirmVariant={confirmConfig.variant}
        targetEntityName={confirmConfig.targetName}
      />
    </div>
  );
};
