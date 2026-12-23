export function roundHalfUp(value: number): number {
  return Math.floor(value + 0.5);
}

export function computeBps(amountCents: number, bps: number): number {
  if (amountCents <= 0 || bps <= 0) return 0;
  return roundHalfUp((amountCents * bps) / 10_000);
}

