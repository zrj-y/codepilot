import { describe, expect, it } from 'vitest';
import { buildInvoice } from '../src/index.js';

describe('buildInvoice smoke', () => {
  it('calculates a basic taxable order without discounts', () => {
    const inv = buildInvoice({
      region: 'US_OR',
      items: [{ sku: 'A1', category: 'electronics', unitPriceCents: 2000, quantity: 3 }],
    });
    expect(inv).toEqual({
      subtotalCents: 6000,
      bulkDiscountCents: 0,
      couponDiscountCents: 0,
      taxableSubtotalCents: 6000,
      taxCents: 0,
      shippingCents: 0,
      totalCents: 6000,
    });
  });
});
