import type { DiscountedLine } from '../discounts/bulk-discount.js';

export function computeSubtotalCents(lines: DiscountedLine[]): number {
  return lines.reduce((sum, l) => sum + l.grossCents, 0);
}

export function computeBulkDiscountTotalCents(lines: DiscountedLine[]): number {
  return lines.reduce((sum, l) => sum + l.bulkDiscountCents, 0);
}
