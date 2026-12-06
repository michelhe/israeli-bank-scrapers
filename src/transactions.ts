export interface CashCurrencyBalance {
  currency: string;
  amount: number;
}

export interface PortfolioHolding {
  securityId: string;
  symbol?: string;
  name: string;
  hebrewName?: string;
  quantity: number;
  price?: number;
  averagePrice?: number;
  marketValue?: number;
  marketValueIls?: number;
  profitLoss?: number;
  profitLossIls?: number;
  profitLossPercent?: number;
  weightPercent?: number;
  currency?: string;
  exchange?: string;
  assetType?: string;
  isForeign?: boolean;
}

export interface PensionInvestmentTrack {
  code?: string;
  name: string;
  balance?: number;
  allocationPercent?: number;
  ytdYieldPercent?: number;
  expectedAnnualCostPercent?: number;
}

export interface PensionDetails {
  policyNumber?: string;
  fundName?: string;
  treasuryCode?: string;
  status?: string;
  employmentStatus?: string;
  employerName?: string;
  openingDate?: string;
  liquidityDate?: string;
  liquidityStatus?: string;
  asOfDate?: string;
  managementFeeDepositPercent?: number;
  managementFeeAccumulationPercent?: number;
  personalYieldPercent?: number;
  ytdStartBalance?: number;
  ytdDeposits?: number;
  ytdProfit?: number;
  ytdManagementFees?: number;
  ytdInsuranceCost?: number;
  employeeBalance?: number;
  employerBalance?: number;
  severanceBalance?: number;
  projectedMonthlyPension?: number;
  disabilityPension?: number;
  survivorSpousePension?: number;
  survivorChildPension?: number;
  retirementAge?: number;
  insuranceTrack?: string;
  investmentTracks?: PensionInvestmentTrack[];
}

export interface TransactionsAccount {
  accountNumber: string;
  label?: string;
  productType?: string;
  balance?: number;
  balanceDate?: string;
  cashBalance?: number;
  cashByCurrency?: CashCurrencyBalance[];
  holdings?: PortfolioHolding[];
  pensionDetails?: PensionDetails;
  cardFrame?: number;
  cardType?: CardType;
  currency?: string;
  savingsAccount?: boolean;
  txns: Transaction[];
}

export enum CardType {
  BankIssued = 'bankIssued',
  CompanyIssued = 'companyIssued',
}

export enum TransactionTypes {
  Normal = 'normal',
  Installments = 'installments',
}

export enum TransactionStatuses {
  Completed = 'completed',
  Pending = 'pending',
}

export interface TransactionInstallments {
  /**
   * the current installment number
   */
  number: number;

  /**
   * the total number of installments
   */
  total: number;
}

export interface Transaction {
  type: TransactionTypes;
  /**
   * sometimes called Asmachta
   */
  identifier?: string | number;
  /**
   * ISO date string
   */
  date: string;
  /**
   * ISO date string
   */
  processedDate: string;
  originalAmount: number;
  originalCurrency: string;
  chargedAmount: number;
  chargedCurrency?: string;
  description: string;
  memo?: string;
  status: TransactionStatuses;
  installments?: TransactionInstallments;
  category?: string;
  rawTransaction?: unknown;
}
