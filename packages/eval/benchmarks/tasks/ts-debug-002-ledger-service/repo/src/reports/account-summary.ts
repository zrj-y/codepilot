import type { BalanceService } from '../services/balance-service.js';
import type { AccountStore } from '../stores/account-store.js';
import type { AccountBalanceSummary } from '../types/report.js';

export function listAccountSummaries(
  accounts: AccountStore,
  balances: BalanceService,
  nowMs?: number
): AccountBalanceSummary[] {
  return accounts.list().map((a) => balances.getSummary(a.id, nowMs));
}

