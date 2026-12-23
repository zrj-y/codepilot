import type { CurrencyCode } from '../types/money.js';

const SUPPORTED = new Set<CurrencyCode>(['USD', 'EUR', 'GBP']);

export function isSupportedCurrency(value: string): value is CurrencyCode {
  return SUPPORTED.has(value as CurrencyCode);
}

