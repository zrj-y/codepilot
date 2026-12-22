const REGION_TAX_RATES: Record<string, number> = {
  US_CA: 0.0825,
  US_NY: 0.08875,
  US_OR: 0,
  EU_DE: 0.19,
};

const TAX_EXEMPT_CATEGORIES = new Set(['groceries', 'medicine', 'books']);

export function getTaxRate(region: string): number {
  return REGION_TAX_RATES[region] ?? 0.1;
}

export function isTaxExempt(category: string): boolean {
  return TAX_EXEMPT_CATEGORIES.has(category.toLowerCase());
}
