import { describe, expect, it } from 'vitest';
import { SlidingWindowRateLimiter } from '../src/rate-limiter.js';

describe('SlidingWindowRateLimiter (public)', () => {
  it('enforces maxRequests within the active window', () => {
    const limiter = new SlidingWindowRateLimiter(2, 1000);
    expect(limiter.check('user-1', 100)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(limiter.check('user-1', 200)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });

    const denied = limiter.check('user-1', 300);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    expect(denied.retryAfterMs).toBe(800);
  });
});
