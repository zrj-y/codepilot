import type { AccountStore } from '../stores/account-store.js';
import type { HoldStore } from '../stores/hold-store.js';
import type { JournalStore } from '../stores/journal-store.js';
import type { AccountBalanceSummary } from '../types/report.js';
import type { LedgerClock } from '../utils/clock.js';

export class BalanceService {
  constructor(
    private readonly accounts: AccountStore,
    private readonly journals: JournalStore,
    private readonly holds: HoldStore,
    private readonly clock: LedgerClock
  ) {}

  public getPostedBalanceCents(accountId: string): number {
    let balance = 0;
    for (const entry of this.journals.listByAccount(accountId)) {
      for (const posting of entry.postings) {
        if (posting.accountId !== accountId) continue;
        balance += posting.direction === 'credit' ? posting.amountCents : -posting.amountCents;
      }
    }
    return balance;
  }

  public getActiveHoldCents(accountId: string, _nowMs?: number): number {
    let held = 0;
    for (const hold of this.holds.listByAccount(accountId)) {
      held += hold.amountCents;
    }
    return held;
  }

  public getAvailableBalanceCents(accountId: string, nowMs = this.clock.now()): number {
    return this.getPostedBalanceCents(accountId) - this.getActiveHoldCents(accountId, nowMs);
  }

  public getSummary(accountId: string, nowMs = this.clock.now()): AccountBalanceSummary {
    const account = this.accounts.get(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);
    const postedBalanceCents = this.getPostedBalanceCents(accountId);
    const activeHoldCents = this.getActiveHoldCents(accountId, nowMs);
    return {
      accountId,
      currency: account.currency,
      postedBalanceCents,
      activeHoldCents,
      availableBalanceCents: postedBalanceCents - activeHoldCents,
    };
  }
}

