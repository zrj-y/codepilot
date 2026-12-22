import { calculateShippingCents } from '../catalog/shipping.js';
import { applyBulkDiscounts } from '../discounts/bulk-discount.js';
import { applyCouponDiscount } from '../discounts/coupon-applier.js';
import { isCouponApplicable } from '../discounts/coupon-validator.js';
import type { Invoice, OrderInput } from '../types.js';
import { computeBulkDiscountTotalCents, computeSubtotalCents } from './subtotal.js';
import { computeTax } from './tax.js';

export function buildInvoice(order: OrderInput): Invoice {
  const lines = applyBulkDiscounts(order.items);
  const subtotalCents = computeSubtotalCents(lines);
  const bulkDiscountCents = computeBulkDiscountTotalCents(lines);
  const afterBulkSubtotal = subtotalCents - bulkDiscountCents;

  const couponApp = isCouponApplicable(order.coupon, afterBulkSubtotal, order.nowIso)
    ? applyCouponDiscount(lines, order.coupon)
    : { totalDiscountCents: 0, perLineDiscountCents: lines.map(() => 0) };

  const couponDiscountCents = couponApp.totalDiscountCents;
  const { taxableSubtotalCents, taxCents } = computeTax(
    lines,
    couponApp.perLineDiscountCents,
    order.region
  );

  const shippingCents = calculateShippingCents(
    subtotalCents,
    order.freeShippingThresholdCents,
    order.baseShippingCents
  );

  const postDiscountSubtotal = Math.max(0, afterBulkSubtotal - couponDiscountCents);
  const totalCents = postDiscountSubtotal + taxCents + shippingCents;

  return {
    subtotalCents,
    bulkDiscountCents,
    couponDiscountCents,
    taxableSubtotalCents,
    taxCents,
    shippingCents,
    totalCents,
  };
}
