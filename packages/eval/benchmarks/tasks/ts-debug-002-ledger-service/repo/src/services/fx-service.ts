import { ValidationError } from '../errors/validation-error.js';
import type { FxStore } from '../stores/fx-store.js';
import type { CurrencyCode } from '../types/money.js';
import { roundHalfUp } from '../utils/rounding.js';

export class FxService {
  constructor(private readonly fxStore: FxStore) {}

  public convert(amountCents: number, from: CurrencyCode, to: CurrencyCode): number {
    if (from === to) return amountCents;
    const rate = this.fxStore.getRate(from, to);
    if (rate === undefined) {
      throw new ValidationError(`No FX rate from ${from} to ${to}`);
    }
    return roundHalfUp(amountCents * rate);
  }
}

