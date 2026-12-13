import type { Redis } from 'ioredis';
import {
  IoredisAdapter,
  LockAcquisitionError,
  createLock,
  executeWithSingleLockExtension,
  type ExtendedAbortSignal,
  type Lock,
  type LockHandle,
  type RedisAdapter,
} from 'redlock-universal';
import type { RedisCommandClientLike, RedisConnection } from './redis.js';

export const DEFAULT_LOCK_TTL_MS = 30_000;

export interface SessionLockOptions {
  ttlMs?: number;
  retryAttempts?: number;
  retryDelayMs?: number;
}

export type SessionLockRunResult<T> = { acquired: true; value: T } | { acquired: false };

export interface SessionLockManagerOptions {
  defaultTtlMs?: number;
  createAdapter?: (client: RedisCommandClientLike) => RedisAdapter;
}

function isLockContentionError(err: unknown): boolean {
  if (!(err instanceof LockAcquisitionError)) {
    return false;
  }
  const causeMsg = err.cause?.message ?? '';
  return (
    causeMsg.endsWith('is already held') ||
    causeMsg === 'Lock already held'
  );
}

/**
 * Distributed per-session exclusive lock built on `redlock-universal`:
 * Provides automatic TTL renewal (`atomicExtend`) and exposes an `AbortSignal`
 * when ownership cannot be extended.
 */
export class SessionLockManager {
  private readonly defaultTtlMs: number;
  private readonly createAdapter: (client: RedisCommandClientLike) => RedisAdapter;

  constructor(
    private readonly redis: RedisConnection,
    options: SessionLockManagerOptions = {}
  ) {
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_LOCK_TTL_MS;
    this.createAdapter =
      options.createAdapter ?? ((client) => new IoredisAdapter(client as unknown as Redis));
  }

  public lockKey(sessionId: string): string {
    return `${this.redis.prefix}:session:${sessionId}:lock`;
  }

  private buildLock(
    sessionId: string,
    options: SessionLockOptions = {}
  ): { lock: Lock; ttlMs: number } {
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    if (!Number.isInteger(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`Session lock ttlMs must be a positive integer, got ${ttlMs}`);
    }

    const adapter = this.createAdapter(this.redis.cmd);
    const lock = createLock({
      adapter,
      key: this.lockKey(sessionId),
      ttl: ttlMs,
      retryAttempts: options.retryAttempts ?? 0,
      retryDelay: options.retryDelayMs ?? 100,
      circuitBreaker: false,
    });

    return { lock, ttlMs };
  }

  /**
   * Acquires the per-session lock (fail-fast by default), runs `fn(signal)` with
   * automatic TTL renewal, and always releases the lock on completion.
   * Returns `{ acquired: false }` strictly when another holder owns the lock.
   */
  public async withSessionLock<T>(
    sessionId: string,
    fn: (signal: ExtendedAbortSignal) => Promise<T>,
    options: SessionLockOptions = {}
  ): Promise<SessionLockRunResult<T>> {
    const { lock, ttlMs } = this.buildLock(sessionId, options);

    let handle: LockHandle;
    try {
      handle = await lock.acquire();
    } catch (err) {
      if (isLockContentionError(err)) {
        return { acquired: false };
      }
      throw err;
    }

    const value = await executeWithSingleLockExtension(lock, handle, ttlMs, fn);
    return { acquired: true, value };
  }

  public async acquire(
    sessionId: string,
    options: SessionLockOptions = {}
  ): Promise<LockHandle | null> {
    const { lock } = this.buildLock(sessionId, options);
    try {
      return await lock.acquire();
    } catch (err) {
      if (isLockContentionError(err)) {
        return null;
      }
      throw err;
    }
  }

  public async extend(
    sessionId: string,
    handle: LockHandle,
    ttlMs = this.defaultTtlMs
  ): Promise<boolean> {
    const { lock } = this.buildLock(sessionId, { ttlMs });
    return lock.extend(handle, ttlMs);
  }

  public async release(sessionId: string, handle: LockHandle): Promise<boolean> {
    const { lock } = this.buildLock(sessionId, { ttlMs: handle.ttl });
    return lock.release(handle);
  }
}
