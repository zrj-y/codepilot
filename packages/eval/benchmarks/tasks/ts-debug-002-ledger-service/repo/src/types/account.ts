import type { CurrencyCode } from './money.js';

export type AccountKind = 'customer' | 'merchant' | 'fee' | 'settlement';

export interface Account {
  id: string;
  ownerName: string;
  kind: AccountKind;
  currency: CurrencyCode;
  allowOverdraft: boolean;
  frozen: boolean;
  createdAtMs: number;
}

