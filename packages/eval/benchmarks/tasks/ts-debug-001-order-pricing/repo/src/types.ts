export interface LineItem {
  sku: string;
  category: string;
  unitPriceCents: number;
  quantity: number;
}

export interface Coupon {
  code: string;
  type: 'percent' | 'fixed';
  value: number;
  minSubtotalCents?: number;
  maxDiscountCents?: number;
  applicableCategories?: string[];
  expiresAt?: string;
}

export interface OrderInput {
  items: LineItem[];
  region: string;
  coupon?: Coupon;
  nowIso?: string;
  freeShippingThresholdCents?: number;
  baseShippingCents?: number;
}

export interface Invoice {
  subtotalCents: number;
  bulkDiscountCents: number;
  couponDiscountCents: number;
  taxableSubtotalCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
}
