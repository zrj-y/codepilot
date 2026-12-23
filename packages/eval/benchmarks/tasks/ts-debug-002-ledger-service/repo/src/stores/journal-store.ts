import type { JournalEntry } from '../types/journal.js';

export class JournalStore {
  private readonly entries: JournalEntry[] = [];

  public append(entry: JournalEntry): void {
    this.entries.push({
      ...entry,
      postings: entry.postings.map((p) => ({ ...p })),
    });
  }

  public listAll(): JournalEntry[] {
    return this.entries.map((e) => ({
      ...e,
      postings: e.postings.map((p) => ({ ...p })),
    }));
  }

  public listByAccount(accountId: string): JournalEntry[] {
    return this.entries
      .filter((e) => e.postings.some((p) => p.accountId === accountId))
      .map((e) => ({ ...e, postings: e.postings.map((p) => ({ ...p })) }));
  }
}

