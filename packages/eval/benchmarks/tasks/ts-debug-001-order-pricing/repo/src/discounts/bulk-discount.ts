import type { LineItem } from '../types.js';
import { roundCents } from '../utils/money.js';

export interface DiscountedLine {
  item: LineItem;
  grossCents: number;
  bulkDiscountCents: number;
  afterBulkCents: number;
}

/**
 * Applies a 10% bulk discount on individual line items with quantity >= 10.
 */
export function applyBulkDiscounts(items: LineItem[]): DiscountedLine[] {
  return items.map((item) => {
    const grossCents = item.unitPriceCents * item.quantity;
    const bulkDiscountCents = item.quantity >= 10 ? roundCents(grossCents * 0.1) : 0;
    return {
      item,
      grossCents,
      bulkDiscountCents,
      afterBulkCents: grossCents - bulkDiscountCents,
    };
  });
}
