import { describe, expect, it } from 'vitest';
import { SlidingWindowRateLimiter } from '../src/rate-limiter.js';

describe('SlidingWindowRateLimiter (hidden)', () => {
  it('allows a request arriving at exact boundary t0 + windowMs', () => {
    const limiter = new SlidingWindowRateLimiter(1, 1000);
    expect(limiter.check('k', 500)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    expect(limiter.check('k', 1499)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 1 });
    expect(limiter.check('k', 1500)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it('does not record rejected requests into the sliding window', () => {
    const limiter = new SlidingWindowRateLimiter(2, 1000);
    expect(limiter.check('k', 0).allowed).toBe(true);
    expect(limiter.check('k', 100).allowed).toBe(true);

    // Hammer with rejected requests near end of window
    expect(limiter.check('k', 900)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 100 });
    expect(limiter.check('k', 950)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 50 });

    // Once t=0 expires at t=1000, capacity must immediately reopen
    expect(limiter.check('k', 1000)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
    // Once t=100 expires at t=1100, second slot must reopen
    expect(limiter.check('k', 1100)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });

  it('isolates rate limits across distinct keys', () => {
    const limiter = new SlidingWindowRateLimiter(1, 500);
    expect(limiter.check('a', 100).allowed).toBe(true);
    expect(limiter.check('b', 100).allowed).toBe(true);
    expect(limiter.check('a', 200)).toEqual({ allowed: false, remaining: 0, retryAfterMs: 400 });
    expect(limiter.check('b', 600)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
  });
});
