import type { CurrencyCode } from '../types/money.js';

export class FxStore {
  private readonly rates = new Map<string, number>([
    ['USD:USD', 1],
    ['EUR:EUR', 1],
    ['GBP:GBP', 1],
    ['EUR:USD', 1.1],
    ['USD:EUR', 0.91],
    ['GBP:USD', 1.25],
    ['USD:GBP', 0.8],
    ['GBP:EUR', 1.14],
    ['EUR:GBP', 0.88],
  ]);

  public setRate(from: CurrencyCode, to: CurrencyCode, rate: number): void {
    this.rates.set(`${from}:${to}`, rate);
  }

  public getRate(from: CurrencyCode, to: CurrencyCode): number | undefined {
    return this.rates.get(`${from}:${to}`);
  }
}

