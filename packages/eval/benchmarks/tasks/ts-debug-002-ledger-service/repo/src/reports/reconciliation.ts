import type { BalanceService } from '../services/balance-service.js';
import type { TransferService } from '../services/transfer-service.js';
import type { AccountStore } from '../stores/account-store.js';
import type { CurrencyCode } from '../types/money.js';
import { computeEarnedFeesCents } from './fee-report.js';

export function verifyFeeAccountMatchesEarnedFees(
  accounts: AccountStore,
  balances: BalanceService,
  transfers: TransferService,
  currency: CurrencyCode
): boolean {
  const feeAcc = accounts.findByKind('fee', currency);
  if (!feeAcc) return computeEarnedFeesCents(transfers, currency) === 0;
  return balances.getPostedBalanceCents(feeAcc.id) === computeEarnedFeesCents(transfers, currency);
}

