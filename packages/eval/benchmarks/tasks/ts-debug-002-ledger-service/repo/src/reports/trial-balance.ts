import type { JournalStore } from '../stores/journal-store.js';
import type { CurrencyCode } from '../types/money.js';
import type { TrialBalanceReport } from '../types/report.js';

export function computeTrialBalance(
  journals: JournalStore,
  currency: CurrencyCode
): TrialBalanceReport {
  let totalDebitsCents = 0;
  let totalCreditsCents = 0;

  for (const entry of journals.listAll()) {
    for (const p of entry.postings) {
      if (p.currency !== currency) continue;
      if (p.direction === 'debit') totalDebitsCents += p.amountCents;
      else totalCreditsCents += p.amountCents;
    }
  }

  return {
    currency,
    totalDebitsCents,
    totalCreditsCents,
    balanced: totalDebitsCents === totalCreditsCents,
  };
}

