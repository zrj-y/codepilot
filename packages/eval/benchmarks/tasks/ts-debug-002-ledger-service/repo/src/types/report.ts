import type { CurrencyCode } from './money.js';

export interface AccountBalanceSummary {
  accountId: string;
  currency: CurrencyCode;
  postedBalanceCents: number;
  activeHoldCents: number;
  availableBalanceCents: number;
}

export interface TrialBalanceReport {
  currency: CurrencyCode;
  totalDebitsCents: number;
  totalCreditsCents: number;
  balanced: boolean;
}

