import type { CurrencyCode } from './money.js';

export type PostingDirection = 'debit' | 'credit';

export interface Posting {
  accountId: string;
  direction: PostingDirection;
  amountCents: number;
  currency: CurrencyCode;
}

export interface JournalEntry {
  id: string;
  referenceId: string;
  kind: 'deposit' | 'transfer' | 'reversal' | 'hold_capture';
  description: string;
  postings: Posting[];
  createdAtMs: number;
}

