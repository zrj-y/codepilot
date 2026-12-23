import type { CurrencyCode } from './money.js';

export type HoldStatus = 'active' | 'captured' | 'released';

export interface AuthorizationHold {
  id: string;
  accountId: string;
  amountCents: number;
  currency: CurrencyCode;
  status: HoldStatus;
  createdAtMs: number;
  expiresAtMs: number;
  capturedTransferId?: string;
}

