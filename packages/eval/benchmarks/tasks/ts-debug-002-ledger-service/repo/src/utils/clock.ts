export class LedgerClock {
  private currentMs: number;

  constructor(initialMs = 1_700_000_000_000) {
    this.currentMs = initialMs;
  }

  public now(): number {
    return this.currentMs;
  }

  public advance(deltaMs: number): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  public set(timestampMs: number): void {
    this.currentMs = timestampMs;
  }
}

