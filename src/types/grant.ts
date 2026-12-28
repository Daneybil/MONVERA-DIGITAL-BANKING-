export type GrantApplicationStatus =
  | 'PENDING_REVIEW'
  | 'UNDER_REVIEW'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAYMENT_PROCESSING'
  | 'PAID';

export type GrantPaymentStatus =
  | 'NOT_INITIATED'
  | 'AWAITING_FUNDING'
  | 'PAYMENT_PROCESSING'
  | 'PAID'
  | 'FAILED';

export type GrantDebitCardNetwork =
  | 'VISA'
  | 'MASTERCARD'
  | 'AMEX'
  | 'DISCOVER'
  | 'UNIONPAY'
  | 'OTHER_SUPPORTED';

export interface GrantAuditEntry {
  action:
    | 'APPLICATION_SUBMITTED'
    | 'APPLICATION_UNDER_REVIEW'
    | 'APPLICATION_APPROVED'
    | 'GRANT_AMOUNT_APPROVED'
    | 'APPLICATION_REJECTED'
    | 'DISBURSEMENT_HELD_UNFUNDED'
    | 'PAYMENT_PROCESSING_STARTED'
    | 'GRANT_CREDITED'
    | 'PAYMENT_STATUS_UPDATED';
  actorUid: string;
  actorRole: 'customer' | 'admin' | 'system';
  actorEmail?: string;
  timestamp: string;
  details?: string;
}

export interface GrantProgrammeConfig {
  programmeId: string;
  programmeName: string;
  proposedFundingPartner: string;
  fundingPartnerQualification: string;
  minAmountUsd: number;
  maxAmountUsd: number;
  applicationFeeUsd: number;
  expectedReviewWindowHours: number;
}

export const MONVERA_GRANT_PROGRAMME_CONFIG: GrantProgrammeConfig = {
  programmeId: 'monvera-christmas-new-year-grant-2026',
  programmeName: 'Monvera Christmas & New Year Grant Programme',
  proposedFundingPartner: 'World Bank',
  fundingPartnerQualification: 'Funding partnership subject to formal confirmation.',
  minAmountUsd: 1000,
  maxAmountUsd: 100000,
  applicationFeeUsd: 0,
  expectedReviewWindowHours: 24,
};

export interface GrantApplicationCustomerView {
  id: string;
  referenceNumber: string;
  programmeId: string;
  userId: string;
  permanentAccountNumber: string;
  fullLegalName: string;
  country: string;
  countryCode: string;
  email: string;
  phone: string;
  residentialAddress: string;
  requestedAmount: number;
  approvedAmount: number | null;
  currency: 'USD';
  purpose: string;
  explanation: string;
  hasSupportedDebitCard: boolean;
  debitCardNetwork: GrantDebitCardNetwork;
  declarationsAccepted: boolean;
  consentAccepted: boolean;
  internationalComplianceAcknowledged: boolean;
  status: GrantApplicationStatus;
  paymentStatus: GrantPaymentStatus;
  paymentReference: string | null;
  credited: boolean;
  creditedAmount: number | null;
  creditedTransactionId: string | null;
  paidAt: string | null;
  rejectionReason: string | null;
  reviewNotesCustomerVisible: string | null;
  creditHoldNotice: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  updatedAt: string;
}

export interface GrantApplicationAdminView extends GrantApplicationCustomerView {
  applicantUsername?: string | null;
  reviewNotes: string | null;
  reviewedByUid: string | null;
  reviewedByEmail: string | null;
  creditHoldReason: string | null;
  fundingReserveId: string | null;
  auditTrail: GrantAuditEntry[];
}

export type GrantReserveLedgerAction =
  | 'RESERVE_DEPOSIT'
  | 'RESERVE_AUTHORIZED'
  | 'RESERVE_REVOKED'
  | 'RESERVE_DISBURSEMENT';

export interface GrantReserveLedgerEntry {
  id: string;
  reserveId: string;
  action: GrantReserveLedgerAction;
  amount: number;
  balanceAfter: number;
  currency: 'USD';
  fundingSource: string | null;
  fundingReference: string | null;
  fundingAuthorized: boolean;
  actorUid: string;
  actorEmail: string | null;
  notes: string | null;
  timestamp: string;
}

export interface GrantFundingReserveSummary {
  reserveId: string;
  fundingAuthorized: boolean;
  verifiedFundingSource: string | null;
  availableBalance: number;
  currency: 'USD';
  updatedAt: string | null;
  latestFundingReference?: string | null;
  authorizedByUid?: string | null;
  authorizedByEmail?: string | null;
  authorizedAt?: string | null;
  revokedByUid?: string | null;
  revokedByEmail?: string | null;
  revokedAt?: string | null;
  totalDeposited?: number;
  totalDisbursed?: number;
}

export interface AdminGrantReserveProvisionPayload {
  mode: 'DEPOSIT' | 'AUTHORIZE' | 'REVOKE';
  amount?: number;
  verifiedFundingSource?: string;
  fundingReference?: string;
  authorizeUsage?: boolean;
  confirmExplicitAuthorization?: boolean;
  notes?: string;
}

export interface GrantAdminSummaryCounts {
  total: number;
  pendingReview: number;
  underReview: number;
  approved: number;
  rejected: number;
  paymentProcessing: number;
  paid: number;
}

export type GrantAdminSummaryScope = 'COMPLETE' | 'PAGE_ONLY';

/**
 * Conservatively normalizes summaryScope from API responses.
 * Never treats missing, null, or unrecognized values as COMPLETE.
 */
export function normalizeGrantAdminSummaryScope(raw: unknown): GrantAdminSummaryScope {
  return raw === 'COMPLETE' ? 'COMPLETE' : 'PAGE_ONLY';
}

export interface CreateGrantApplicationPayload {
  fullLegalName: string;
  country: string;
  email: string;
  phone: string;
  residentialAddress: string;
  requestedAmount: number;
  purpose: string;
  explanation: string;
  hasSupportedDebitCard: boolean;
  debitCardNetwork: GrantDebitCardNetwork;
  declarationsAccepted: boolean;
  consentAccepted: boolean;
  internationalComplianceAcknowledged: boolean;
}

export interface AdminGrantReviewPayload {
  decision: 'UNDER_REVIEW' | 'APPROVE' | 'REJECT';
  approvedAmount?: number;
  rejectionReason?: string;
  reviewNotes?: string;
}

export interface AdminGrantPaymentStatusPayload {
  paymentStatus: 'PAYMENT_PROCESSING' | 'PAID';
  reviewNotes?: string;
}

export type GrantEligibilityReasonCode =
  | 'ELIGIBLE'
  | 'ELIGIBLE_AFTER_REJECTION'
  | 'ACTIVE_APPLICATION'
  | 'ALREADY_APPROVED'
  | 'ALREADY_PAID';

export interface GrantEligibilityStatus {
  canApply: boolean;
  reasonCode: GrantEligibilityReasonCode;
  permanentlyIneligible: boolean;
  message: string | null;
  blockingApplicationId: string | null;
  blockingReferenceNumber: string | null;
  rejectedCount: number;
  unclassifiedRecordIds: string[];
}
