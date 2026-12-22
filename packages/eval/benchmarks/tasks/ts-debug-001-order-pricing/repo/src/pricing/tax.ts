import { getTaxRate, isTaxExempt } from '../catalog/tax-rates.js';
import type { DiscountedLine } from '../discounts/bulk-discount.js';
import { roundCents } from '../utils/money.js';

export interface TaxSummary {
  taxableSubtotalCents: number;
  taxCents: number;
}

export function computeTax(
  lines: DiscountedLine[],
  perLineCouponDiscounts: number[],
  region: string
): TaxSummary {
  const hasCoupon = perLineCouponDiscounts.some((d) => d > 0);
  let taxableSubtotalCents = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!hasCoupon && isTaxExempt(line.item.category)) {
      continue;
    }
    taxableSubtotalCents += Math.max(0, line.afterBulkCents);
  }

  const taxCents = roundCents(taxableSubtotalCents * getTaxRate(region));
  return { taxableSubtotalCents, taxCents };
}
