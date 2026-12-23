import type { JournalStore } from '../stores/journal-store.js';

export interface StatementLine {
  journalEntryId: string;
  referenceId: string;
  deltaCents: number;
  runningBalanceCents: number;
  createdAtMs: number;
}

export class StatementService {
  constructor(private readonly journals: JournalStore) {}

  public buildStatement(accountId: string): StatementLine[] {
    let running = 0;
    const lines: StatementLine[] = [];
    for (const entry of this.journals.listByAccount(accountId)) {
      let delta = 0;
      for (const p of entry.postings) {
        if (p.accountId !== accountId) continue;
        delta += p.direction === 'credit' ? p.amountCents : -p.amountCents;
      }
      running += delta;
      lines.push({
        journalEntryId: entry.id,
        referenceId: entry.referenceId,
        deltaCents: delta,
        runningBalanceCents: running,
        createdAtMs: entry.createdAtMs,
      });
    }
    return lines;
  }
}

