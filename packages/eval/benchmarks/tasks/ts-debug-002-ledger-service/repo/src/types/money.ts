export type CurrencyCode = 'USD' | 'EUR' | 'GBP';

export interface Money {
  amountCents: number;
  currency: CurrencyCode;
}

