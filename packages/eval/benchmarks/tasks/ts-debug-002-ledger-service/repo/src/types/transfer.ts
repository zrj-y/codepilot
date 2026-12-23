import type { CurrencyCode } from './money.js';

export interface TransferRequest {
  idempotencyKey?: string;
  fromAccountId: string;
  toAccountId: string;
  amountCents: number;
  currency: CurrencyCode;
  feeRateBps?: number;
  description?: string;
  nowMs?: number;
}

export interface TransferRecord {
  id: string;
  journalEntryId: string;
  fromAccountId: string;
  toAccountId: string;
  feeAccountId?: string;
  amountCents: number;
  feeCents: number;
  currency: CurrencyCode;
  reversed: boolean;
  reversalId?: string;
  createdAtMs: number;
}

