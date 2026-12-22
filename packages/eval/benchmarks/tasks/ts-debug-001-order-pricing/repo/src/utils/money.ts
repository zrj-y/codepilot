export function roundCents(value: number): number {
  return Math.round(value);
}

/**
 * Allocates `totalCents` proportionally across `weights`, distributing rounding
 * remainders deterministically from the first non-zero bucket.
 */
export function allocateProportional(totalCents: number, weights: number[]): number[] {
  const sum = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  if (totalCents <= 0 || sum <= 0) {
    return weights.map(() => 0);
  }
  const floors = weights.map((w) => Math.floor((totalCents * Math.max(0, w)) / sum));
  let remainder = totalCents - floors.reduce((acc, v) => acc + v, 0);
  for (let i = 0; i < floors.length && remainder > 0; i += 1) {
    if (weights[i] > 0) {
      floors[i] += 1;
      remainder -= 1;
    }
  }
  return floors;
}
