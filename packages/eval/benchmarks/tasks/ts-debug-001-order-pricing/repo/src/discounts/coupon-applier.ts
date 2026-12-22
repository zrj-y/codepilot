import type { Coupon } from '../types.js';
import { allocateProportional, roundCents } from '../utils/money.js';
import type { DiscountedLine } from './bulk-discount.js';

export interface CouponApplication {
  totalDiscountCents: number;
  perLineDiscountCents: number[];
}

export function applyCouponDiscount(
  lines: DiscountedLine[],
  coupon: Coupon
): CouponApplication {
  const totalAfterBulk = lines.reduce((sum, l) => sum + l.afterBulkCents, 0);
  if (totalAfterBulk <= 0) {
    return { totalDiscountCents: 0, perLineDiscountCents: lines.map(() => 0) };
  }

  let discount =
    coupon.type === 'percent'
      ? roundCents((totalAfterBulk * coupon.value) / 100)
      : Math.min(coupon.value, totalAfterBulk);

  discount = Math.max(0, Math.min(discount, totalAfterBulk));
  const perLineDiscountCents = allocateProportional(
    discount,
    lines.map((l) => l.afterBulkCents)
  );

  return { totalDiscountCents: discount, perLineDiscountCents };
}
