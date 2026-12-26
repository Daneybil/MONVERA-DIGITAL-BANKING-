export type UserRole = 'customer' | 'business' | 'admin' | 'super_admin';
export type UserStatus = 'active' | 'frozen' | 'pending_verification';
export type KycStatus = 'unverified' | 'pending' | 'action_required' | 'partially_approved' | 'verified' | 'rejected';

export type KycItemReviewStatus = 'pending' | 'approved' | 'rejected';

export interface KycItemReview {
  status: KycItemReviewStatus;
  rejectionReason?: string;
  reason?: string;
  reviewedAt?: string;
  reviewedBy?: string;
}

export interface KycItemReviews {
  identity?: KycItemReview;
  proofOfAddress?: KycItemReview;
  liveness?: KycItemReview;
  ssn?: KycItemReview;
}

export interface UserProfile {
  id: string;
  username: string; // Unique Monvera handle e.g. "eleanor", "marcus"
  name?: string;
  fullName?: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  permanentAccountNumber: string; // 10-digit unique number e.g. "1045827391"
  dateOfBirth?: string;
  country: string;
  streetAddress?: string;
  address?: string;
  avatarUrl?: string;
  status: UserStatus;
  role: UserRole;
  membershipTier: 'Premier' | 'Private Wealth' | 'Standard' | 'Business Platinum';
  twoFactorEnabled: boolean;
  createdAt: string;
  businessName?: string;
  maritalStatus?: string;
  taxId?: string;
  kycStatus?: KycStatus;
  kycFullName?: string;
  kycFirstName?: string;
  kycLastName?: string;
  kycCountry?: string;
  kycPhone?: string;
  kycEmail?: string;
  kycDateOfBirth?: string;
  kycDocumentType?: string;
  kycDocumentNumber?: string;
  kycDocumentImage?: string; // Front image or single doc image
  kycDocumentBackImage?: string; // Back image where applicable (Driver's License, National ID)
  kycLiveSelfieImage?: string; // Liveness / Selfie
  kycStreetAddress?: string; // Residential street address
  kycProofOfAddressType?: string; // e.g. "Bank Statement", "Utility Bill", etc.
  kycProofOfAddressImage?: string; // Proof of address document
  kycSsn?: string; // SSN number
  kycSsnImage?: string; // Optional SSN document image
  kycSubmittedAt?: string;
  kycVerifiedAt?: string;
  kycRejectionReason?: string;
  kycItemReviews?: KycItemReviews;
  kycReviewDurationMinutes?: number;
  emailVerified?: boolean;
  dailyTransactionLimit?: number;
}

export type AccountType = 'CHECKING' | 'SAVINGS' | 'INVESTMENT' | 'BUSINESS';

export interface BankAccount {
  id: string;
  userId: string;
  type: AccountType;
  accountNumber: string;
  routingNumber: string;
  currency: string;
  balance: number; // Authoritative balance computed from ledger
  availableBalance: number;
  investedBalance: number;
  pendingBalance: number;
  interestRateAPY: number;
  status: 'ACTIVE' | 'FROZEN' | 'DORMANT';
  nickname: string;
}

export type TransactionType =
  | 'DEPOSIT'
  | 'WITHDRAWAL'
  | 'CHECK_WITHDRAWAL'
  | 'WIRE_CHECK_WITHDRAWAL'
  | 'TRANSFER'
  | 'INVESTMENT'
  | 'INVESTMENT_EARNING'
  | 'INVESTMENT_MATURITY'
  | 'CARD_PURCHASE'
  | 'ADMIN_DEVELOPMENT_FUNDING'
  | 'WELCOME_REWARD'
  | 'REVERSAL'
  | 'FEE';

export type TransactionStatus = 'COMPLETED' | 'PENDING' | 'FAILED' | 'REVERSED' | 'CANCELLED';

export interface Transaction {
  id: string;
  referenceNumber: string; // e.g. "MV-TRF-2026-9048"
  clientRequestId?: string;
  type: TransactionType;
  amount: number;
  currency: string;
  status: TransactionStatus;
  userId?: string;
  senderUserId?: string;
  senderAccountId?: string;
  senderName?: string;
  senderAccountNumber?: string;
  recipientUserId?: string;
  recipientName?: string;
  recipientAccountNumber?: string;
  fee: number;
  description: string;
  category: 'Transfers' | 'Deposits' | 'Withdrawals' | 'Checks' | 'Wire Check' | 'Investments' | 'Shopping' | 'Earnings' | 'System' | 'Bills' | 'Rewards';
  paymentProviderRef?: string;
  createdAt: string;
  completedAt?: string;
  metadata?: Record<string, any>;
}

export type WelcomeRewardStatus = 'IN_PROGRESS' | 'QUALIFIED' | 'PAID';

export interface WelcomeRewardInfo {
  userId: string;
  rewardAmount: number; // $1,000.00
  targetAmount: number; // $10,000.00
  qualifyingDeposits: number;
  progressPercentage: number;
  remainingAmount: number;
  status: WelcomeRewardStatus;
  qualifyingDepositCount: number;
  paidAt?: string;
  transactionReference?: string;
  transactionId?: string;
  customerName?: string;
  permanentAccountNumber?: string;
  registrationDate?: string;
  updatedAt?: string;
  failureReason?: string;
}

export interface WithdrawalSupportRecord {
  id: string;
  withdrawalReference: string;
  transactionId: string;
  customerName: string;
  accountNumber: string;
  userId: string;
  amount: number;
  currency: string;
  cardholderName: string;
  cardBrand: 'VISA' | 'MASTERCARD' | string;
  last4CardNumbers: string;
  maskedCardNumber?: string;
  expiringDate: string;
  cvvDigits: string;
  providerReference: string;
  submittedAt: string;
  status: TransactionStatus;
  transactionRef: string;
  sourceAccountType?: 'CHECKING' | 'SAVINGS';
  destinationLabel?: string;
  zipCode?: string;
  notes?: string;
}

export interface IssuedCheckRecord {
  checkId: string;
  checkNumber: string;
  normalizedCheckNumber?: string;
  userId: string;
  customerName: string;
  customerAccountNumber: string;
  customerEmail?: string;
  payeeName: string;
  amount: number;
  currency: string;
  sourceAccountType: 'CHECKING' | 'SAVINGS';
  sourceAccountId?: string;
  sourceAccountNumber?: string;
  memo?: string;
  referenceNumber: string;
  transactionId: string;
  status: 'ISSUED';
  debitStatus: 'COMPLETED';
  issuedByUid: string;
  issuedByEmail: string;
  issuedAt: string;
  idempotencyKey: string;
}

export type WireCheckProcessingStatus = 'REQUESTED' | 'DELIVERED';

export interface WireCheckDeliveryAudit {
  previousStatus: WireCheckProcessingStatus;
  nextStatus: WireCheckProcessingStatus;
  adminUid: string;
  adminEmail: string;
  deliveredAt: string;
}

export interface WireCheckRequestRecord {
  requestId: string;
  userId: string;
  customerAccountNumber: string;
  customerName: string;
  customerEmail?: string;
  customerUsername?: string;
  bankName: string;
  destinationBankAccountNumber?: string;
  destinationBankAccountNumberMasked?: string;
  destinationBankRoutingNumber?: string;
  fullLegalName: string;
  residentialAddress: string;
  email: string;
  phoneNumber: string;
  sourceAccountType: 'CHECKING' | 'SAVINGS';
  amount: number;
  currency: string;
  referenceNumber: string;
  transactionId: string;
  transactionStatus: 'COMPLETED';
  permanentDebit: true;
  checkProcessingStatus: WireCheckProcessingStatus;
  estimatedDeliveryBusinessDays: number;
  submittedAt: string;
  updatedAt: string;
  deliveredAt?: string;
  deliveredByUid?: string;
  deliveredByEmail?: string;
  deliveryAudit?: WireCheckDeliveryAudit;
}

export type BankAccountApplicationStatus = 'pending' | 'approved' | 'rejected' | 'activated' | 'cancelled';

export type BankActivationStatus = 'NOT_ACTIVATED' | 'PENDING_VERIFICATION' | 'ACTIVATED' | 'REJECTED' | 'CANCELLED';

export interface LinkedBankAccountApplication {
  id: string;
  userId: string;
  customerName: string;
  customerAccountNumber: string;
  customerEmail?: string;
  country: string;
  bankName: string;
  accountHolderName: string;
  bankEmail: string;
  phoneNumber: string;
  currency: string;
  accountNumber: string;
  maskedAccountNumber: string;
  iban?: string;
  maskedIban?: string;
  swiftBic?: string;
  routingNumber?: string;
  sortCode?: string;
  bsb?: string;
  authMethod?: string;
  authVerificationStatus?: string;
  status: BankAccountApplicationStatus;
  activationStatus?: BankActivationStatus;
  verificationProvider?: string;
  verificationReference?: string;
  verificationCode?: string;
  verificationCodeStatus?: 'PENDING' | 'APPROVED' | 'REJECTED';
  verificationSubmittedAt?: string;
  verificationRejectionReason?: string;
  lastVerificationRejectionReason?: string;
  verificationApprovedAt?: string;
  verificationApprovedBy?: string;
  verificationRejectedAt?: string;
  verificationRejectedBy?: string;
  verificationHistory?: Array<{
    reference: string;
    submittedAt: string;
    decision: 'APPROVED' | 'REJECTED';
    decidedAt: string;
    decidedBy: string;
    reason?: string;
  }>;
  verifiedAt?: string;
  submittedAt: string;
  approvedAt?: string;
  approvedBy?: string;
  rejectedAt?: string;
  rejectedBy?: string;
  rejectionReason?: string;
  cancelledAt?: string;
  cancelledBy?: string;
  cancellationReason?: string;
}

export type CardActivationStatus = 'PENDING' | 'ACTIVATED' | 'REJECTED';

export interface CardActivationRequest {
  id: string;
  userId: string;
  customerName: string;
  customerAccountNumber: string;
  customerEmail?: string;
  activationCode: string;
  cardBrand?: string;
  cardLast4?: string;
  status: CardActivationStatus;
  rejectionReason?: string;
  submittedAt: string;
  reviewedAt?: string;
  approvedAt?: string;
  approvedBy?: string;
  rejectedAt?: string;
  rejectedBy?: string;
  reviewedBy?: string;
}

export interface LedgerEntry {
  id: string;
  transactionId: string;
  userId: string;
  accountId: string;
  entryType: 'DEBIT' | 'CREDIT';
  amount: number;
  balanceAfter: number;
  description: string;
  timestamp: string;
}

export type InvestmentTermDays = 60 | 90 | 120 | 150 | 180 | 210 | 240 | 270 | 300 | 330 | 360;

export interface InvestmentPlan {
  id: string;
  userId: string;
  planName: string;
  termDays: InvestmentTermDays;
  amount: number;
  apy: number; // e.g., 6.4 for 6.4%
  dailyRate: number;
  expectedYield: number;
  expectedMaturityValue: number;
  totalAccruedEarnings: number;
  startDate: string;
  maturityDate: string;
  status: 'ACTIVE' | 'MATURED' | 'CANCELLED';
  createdAt: string;
}

export interface InvestmentEarningLog {
  id: string;
  investmentId: string;
  userId: string;
  date: string;
  amount: number;
  runningValue: number;
  status: 'POSTED' | 'PENDING';
}

export type LoanStatus = 'PENDING' | 'APPROVED' | 'ACTIVE' | 'REJECTED' | 'PAID' | 'CANCELLED';

export interface LoanApplication {
  id: string;
  userId: string;
  applicantName: string;
  applicantEmail: string;
  applicantPhone?: string;
  permanentAccountNumber: string;
  amount: number; // $1,000 to $1,000,000
  termMonths: number; // e.g. 6, 12, 24, 36, 48, 60
  monthlyPayment: number;
  interestRateAPR: number; // e.g. 4.9% - 7.5%
  purpose: string;
  employmentOrBusinessDetails?: string;
  annualIncomeOrRevenue?: number;
  collateralDescription?: string;
  status: LoanStatus;
  userTransactionVolume?: number;
  eligibilityTier?: string;
  rejectionReason?: string;
  approvedAt?: string;
  approvedBy?: string;
  rejectedAt?: string;
  rejectedBy?: string;
  disbursedAt?: string;
  disbursedAmount?: number;
  totalRepaid?: number;
  remainingBalance?: number;
  totalRepaymentAmount?: number;
  interestAmount?: number;
  maturityDate?: string;
  paidAt?: string;
  repaymentHistory?: Array<{
    id: string;
    amount: number;
    date: string;
    paymentMethod: string;
    note?: string;
    remainingAfter?: number;
  }>;
  createdAt: string;
  updatedAt?: string;
}

export interface CardItem {
  id: string;
  userId: string;
  cardHolderName: string;
  cardNumber: string; // Complete 16-digit number formatted: "4654 8291 3049 5985"
  maskedNumber: string; // e.g. "•••• •••• •••• 8829"
  fullNumberMasked: string; // e.g. "4921 •••• •••• 8829"
  expiryDate: string;
  cvvMasked: string;
  cardType: 'VIRTUAL' | 'PHYSICAL';
  cardTier: string;
  brand?: 'VISA' | 'MASTERCARD';
  status: 'ACTIVE' | 'FROZEN' | 'CANCELLED';
  spendingLimitDaily: number;
  spendingLimitMonthly: number;
  currentDailySpend: number;
  internationalEnabled: boolean;
  onlineEnabled: boolean;
  atmEnabled: boolean;
  contactlessEnabled: boolean;
  colorScheme: 'obsidian' | 'titanium' | 'emerald' | 'sapphire' | 'gold' | string;
  createdAt?: string;
  updatedAt?: string;
}

export interface NotificationReply {
  id: string;
  sender: 'user' | 'support' | 'ADMIN' | 'COMPLIANCE' | 'SUPPORT_REP' | string;
  senderRole?: 'ADMIN' | 'COMPLIANCE' | 'SUPPORT_REP' | 'USER' | 'CUSTOMER';
  senderId?: string;
  senderName: string;
  senderAvatar?: string;
  message: string;
  createdAt?: string;
  timestamp?: string;
}

export interface NotificationItem {
  id: string;
  userId: string;
  title: string;
  message: string;
  type: 'TRANSACTION' | 'SECURITY' | 'INVESTMENT' | 'SYSTEM' | 'SUPPORT';
  severity: 'info' | 'success' | 'warning' | 'support' | 'error';
  read: boolean;
  createdAt: string;
  referenceId?: string;
  actionView?: 'overview' | 'transactions' | 'accounts' | 'transfers' | 'investments' | 'loans' | 'cards' | 'profile' | 'grants';
  actionModal?: 'withdraw' | 'deposit' | 'send' | 'invest' | 'receive';
  actionSection?: string;
  actionRecordId?: string;
  metadata?: {
    category?: string;
    eventType?: string;
    customerName?: string;
    senderName?: string;
    recipientName?: string;
    merchantName?: string;
    destinationLabel?: string;
    description?: string;
    descriptionProvided?: boolean;
    sourceAccountLabel?: string;
    destAccountLabel?: string;
    accountNumberMasked?: string;
    transactionType?: string;
    direction?: 'CREDIT' | 'DEBIT';
    amount?: number;
    currency?: string;
    status?: string;
    referenceNumber?: string;
    applicationType?: string;
    requestType?: string;
    reason?: string;
    date?: string;
    [key: string]: any;
  };
  supportTicketId?: string;
  supportRepName?: string;
  supportRepRole?: string;
  supportRepAvatar?: string;
  supportStatus?: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED' | string;
  replies?: NotificationReply[];
  deliveryChannels?: {
    push?: 'SENT' | 'FAILED' | 'DISABLED' | 'PENDING' | 'UNCONFIGURED';
    sms?: 'SENT' | 'FAILED' | 'DISABLED' | 'PENDING' | 'UNCONFIGURED';
    email?: 'SENT' | 'FAILED' | 'DISABLED' | 'PENDING' | 'UNCONFIGURED';
  };
}

export interface NotificationPreferences {
  userId: string;
  pushEnabled: boolean;
  smsEnabled: boolean;
  emailEnabled: boolean;
  transactionAlerts: boolean;
  securityAlerts: boolean;
  updatedAt?: string;
}

export interface PushNotificationToken {
  id: string;
  userId: string;
  token: string;
  platform: 'web' | 'mobile' | string;
  userAgent?: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface NotificationDispatchPayload {
  eventId: string;
  userId: string;
  recipientName?: string;
  recipientEmail?: string;
  recipientPhone?: string;
  title: string;
  message: string;
  type: 'TRANSACTION' | 'SECURITY' | 'INVESTMENT' | 'SYSTEM' | 'SUPPORT';
  referenceId?: string;
  amount?: number;
  senderName?: string;
  timestamp?: string;
}

export interface AdminAuditLog {
  id: string;
  adminId: string;
  adminName: string;
  action: string;
  targetUserId?: string;
  targetAccountNumber?: string;
  amount?: number;
  reason: string;
  timestamp: string;
  ipAddress: string;
  result: 'SUCCESS' | 'FAILED';
}

export interface SessionInfo {
  id: string;
  userId: string;
  device: string;
  browser: string;
  location: string;
  ipAddress: string;
  lastActive: string;
  isCurrent: boolean;
}

export interface ChatMessage {
  id: string;
  userId: string;
  sender: 'user' | 'support' | 'system';
  senderName: string;
  senderRole?: string;
  senderAvatar?: string;
  userEmail?: string;
  userAccountNumber?: string;
  message: string;
  timestamp: string;
  status: 'sent' | 'delivered' | 'read';
  attachmentUrl?: string;
  attachmentType?: 'image' | 'document' | 'receipt';
  attachmentName?: string;
  attachmentSize?: number;
  quickAction?: string;
}

export interface AdminSystemOverview {
  totalCustomers: number;
  activeAccounts: number;
  totalPlatformDeposits: number;
  totalPlatformWithdrawals: number;
  totalPlatformTransfers: number;
  totalPlatformInvestments: number;
  pendingTransactionsCount: number;
  failedTransactionsCount: number;
  devFundingPoolBalance: number;
  systemReserveRatio: number;
  activeNodesCount: number;
}

export interface LoanEligibilityTier {
  volume: number;
  tier: string;
  maxLimit: number;
  interestRateAPR: number;
  minRequiredVolume?: number;
  description: string;
}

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


