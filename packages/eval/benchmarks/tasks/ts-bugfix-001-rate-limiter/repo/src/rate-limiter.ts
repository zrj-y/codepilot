export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  public check(key: string, now: number): RateLimitResult {
    const windowStart = now - this.windowMs;
    const timestamps = (this.buckets.get(key) ?? []).filter((ts) => ts >= windowStart);

    timestamps.push(now);
    this.buckets.set(key, timestamps);

    if (timestamps.length > this.maxRequests) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: this.windowMs,
      };
    }

    return {
      allowed: true,
      remaining: this.maxRequests - timestamps.length,
      retryAfterMs: 0,
    };
  }
}
