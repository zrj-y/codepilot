import type { Coupon } from '../types.js';
import { isExpired } from '../utils/dates.js';

export function isCouponApplicable(
  coupon: Coupon | undefined,
  subtotalAfterBulkCents: number,
  nowIso?: string
): coupon is Coupon {
  if (!coupon) return false;
  if (isExpired(coupon.expiresAt, nowIso)) return false;
  if (coupon.minSubtotalCents !== undefined && subtotalAfterBulkCents < coupon.minSubtotalCents) {
    return false;
  }
  return coupon.value > 0;
}
