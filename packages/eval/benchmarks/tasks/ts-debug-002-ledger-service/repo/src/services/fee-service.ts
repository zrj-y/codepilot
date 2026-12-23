import type { AccountStore } from '../stores/account-store.js';
import type { CurrencyCode } from '../types/money.js';
import { computeBps } from '../utils/rounding.js';

export class FeeService {
  constructor(private readonly accounts: AccountStore) {}

  public calculateFeeCents(amountCents: number, feeRateBps = 0): number {
    return computeBps(amountCents, feeRateBps);
  }

  public resolveFeeAccountId(currency: CurrencyCode): string | undefined {
    return this.accounts.findByKind('fee', currency)?.id;
  }
}

