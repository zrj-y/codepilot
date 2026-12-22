export const DEFAULT_FREE_SHIPPING_THRESHOLD_CENTS = 5000;
export const DEFAULT_BASE_SHIPPING_CENTS = 799;

export function calculateShippingCents(
  eligibleSubtotalCents: number,
  thresholdCents = DEFAULT_FREE_SHIPPING_THRESHOLD_CENTS,
  baseShippingCents = DEFAULT_BASE_SHIPPING_CENTS
): number {
  if (eligibleSubtotalCents <= 0) return 0;
  return eligibleSubtotalCents >= thresholdCents ? 0 : baseShippingCents;
}
