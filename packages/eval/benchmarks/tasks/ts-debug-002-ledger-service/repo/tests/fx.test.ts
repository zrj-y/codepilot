import { describe, expect, it } from 'vitest';
import { LedgerSystem } from '../src/index.js';

describe('fx conversion', () => {
  it('converts EUR to USD cents', () => {
    const ledger = new LedgerSystem(['USD', 'EUR']);
    expect(ledger.fx.convert(1000, 'EUR', 'USD')).toBe(1100);
  });
});

