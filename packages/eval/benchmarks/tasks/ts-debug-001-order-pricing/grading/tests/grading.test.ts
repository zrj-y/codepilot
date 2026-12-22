import { describe, expect, it } from 'vitest';
import { buildInvoice } from '../src/index.js';

describe('buildInvoice grading', () => {
  it('caps percentage coupons by maxDiscountCents and scopes to applicableCategories', () => {
    const inv = buildInvoice({
      region: 'US_OR',
      items: [
        { sku: 'EL-1', category: 'electronics', unitPriceCents: 4000, quantity: 1 },
        { sku: 'GR-1', category: 'groceries', unitPriceCents: 6000, quantity: 1 },
      ],
      coupon: {
        code: 'TECH50',
        type: 'percent',
        value: 50,
        maxDiscountCents: 1500,
        applicableCategories: ['electronics'],
      },
    });

    // 50% of 4000 = 2000, capped at 1500; groceries untouched
    expect(inv.couponDiscountCents).toBe(1500);
    expect(inv.totalCents).toBe(8500);
  });

  it('computes tax on post-discount taxable items only and excludes tax-exempt categories', () => {
    const inv = buildInvoice({
      region: 'EU_DE', // 19%
      items: [
        { sku: 'EL-1', category: 'electronics', unitPriceCents: 1000, quantity: 10 }, // 10000 - 1000 bulk = 9000
        { sku: 'BK-1', category: 'books', unitPriceCents: 2000, quantity: 1 }, // tax-exempt
      ],
      coupon: {
        code: 'SAVE10',
        type: 'percent',
        value: 10,
        applicableCategories: ['electronics'],
      },
    });

    // Electronics: 9000 - 900 coupon = 8100 taxable; books: tax-exempt
    expect(inv.bulkDiscountCents).toBe(1000);
    expect(inv.couponDiscountCents).toBe(900);
    expect(inv.taxableSubtotalCents).toBe(8100);
    expect(inv.taxCents).toBe(Math.round(8100 * 0.19)); // 1539
    expect(inv.shippingCents).toBe(0);
    expect(inv.totalCents).toBe(8100 + 2000 + 1539);
  });

  it('checks free-shipping threshold against post-discount subtotal', () => {
    const inv = buildInvoice({
      region: 'US_OR',
      freeShippingThresholdCents: 5000,
      baseShippingCents: 799,
      items: [{ sku: 'A1', category: 'electronics', unitPriceCents: 5500, quantity: 1 }],
      coupon: {
        code: 'OFF10',
        type: 'fixed',
        value: 1000,
      },
    });

    // Post-discount subtotal is 4500 < 5000, so shipping must apply
    expect(inv.couponDiscountCents).toBe(1000);
    expect(inv.shippingCents).toBe(799);
    expect(inv.totalCents).toBe(4500 + 799);
  });

  it('handles category-filtered coupon when no items match without error', () => {
    const inv = buildInvoice({
      region: 'US_CA',
      items: [{ sku: 'GR-1', category: 'groceries', unitPriceCents: 3000, quantity: 1 }],
      coupon: {
        code: 'TECH20',
        type: 'percent',
        value: 20,
        applicableCategories: ['electronics'],
      },
    });

    expect(inv.couponDiscountCents).toBe(0);
    expect(inv.taxableSubtotalCents).toBe(0);
    expect(inv.taxCents).toBe(0);
    expect(inv.shippingCents).toBe(799);
    expect(inv.totalCents).toBe(3799);
  });
});
