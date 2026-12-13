import { Redis } from 'ioredis';

export const DEFAULT_REDIS_URL = 'redis://localhost:6379';

export interface RedisCommandClientLike {
  status?: string;
  connect?: () => Promise<void>;
  ping(): Promise<string>;
  incr(key: string): Promise<number>;
  xadd(key: string, ...args: string[]): Promise<string | null>;
  xrange(key: string, start: string, end: string): Promise<[string, string[]][]>;
  publish(channel: string, message: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    pxMode: 'PX',
    ttlMs: number,
    nxMode: 'NX'
  ): Promise<'OK' | null>;
  call(command: string, ...args: unknown[]): Promise<unknown>;
  evalsha(sha: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  quit(): Promise<unknown>;
  disconnect?: () => void;
}

export interface RedisSubscriberClientLike {
  connect?: () => Promise<void>;
  ping(): Promise<string>;
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: 'message', listener: (channel: string, message: string) => void): unknown;
  off?(event: 'message', listener: (channel: string, message: string) => void): unknown;
  quit(): Promise<unknown>;
  disconnect?: () => void;
}

export interface RedisConnectionOptions {
  redisUrl?: string;
  redisClient?: RedisCommandClientLike;
  subscriberClient?: RedisSubscriberClientLike;
  keyPrefix?: string;
  connectTimeoutMs?: number;
  onAlert?: (message: string, error?: unknown) => void;
}

/**
 * Manages the dual Redis connections (command client + dedicated Pub/Sub subscriber client),
 * Fail-Fast startup verification, idempotent initialization, and graceful teardown.
 */
export class RedisConnection {
  public readonly prefix: string;

  private readonly redisUrl: string;
  private readonly injectedCmdClient?: RedisCommandClientLike;
  private readonly injectedSubClient?: RedisSubscriberClientLike;
  private readonly connectTimeoutMs: number;
  private readonly onAlert: (message: string, error?: unknown) => void;

  private cmdClient: RedisCommandClientLike | null = null;
  private subClient: RedisSubscriberClientLike | null = null;
  private ownsCmdClient = false;
  private ownsSubClient = false;
  private initPromise: Promise<void> | null = null;
  private closedGeneration = 0;
  private readonly closeHooks = new Set<() => void>();

  constructor(options: RedisConnectionOptions = {}) {
    this.redisUrl =
      options.redisUrl !== undefined
        ? options.redisUrl.trim()
        : (process.env.REDIS_URL ?? DEFAULT_REDIS_URL).trim();
    this.injectedCmdClient = options.redisClient;
    this.injectedSubClient = options.subscriberClient;
    this.prefix = options.keyPrefix ?? 'codepilot';
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2000;
    this.onAlert =
      options.onAlert ??
      ((message, error) => {
        console.error(message, error ?? '');
      });
  }

  public get isInitialized(): boolean {
    return this.cmdClient !== null;
  }

  public get cmd(): RedisCommandClientLike {
    if (!this.cmdClient) {
      throw new Error('RedisConnection has not been initialized. Call init() first.');
    }
    return this.cmdClient;
  }

  public get sub(): RedisSubscriberClientLike {
    if (!this.subClient) {
      throw new Error('RedisConnection subscriber client is not initialized.');
    }
    return this.subClient;
  }

  public get hasSubscriber(): boolean {
    return this.subClient !== null;
  }

  public alert(message: string, error?: unknown): void {
    this.onAlert(message, error);
  }

  public onClose(hook: () => void): () => void {
    this.closeHooks.add(hook);
    return () => {
      this.closeHooks.delete(hook);
    };
  }

  private createOwnedRedis(label: string, isInitialized: () => boolean): Redis {
    const client = new Redis(this.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 3,
      connectTimeout: this.connectTimeoutMs,
      retryStrategy: (times) => (isInitialized() ? Math.min(times * 200, 2000) : null),
    });
    client.on('error', (err) => {
      this.onAlert(`[ALERT][Redis][${label}] connection error`, err);
    });
    return client;
  }

  /**
   * Initializes and verifies command and subscriber Redis connections.
   * Coalesces concurrent calls; closes cleanly if close() runs while probing.
   */
  public async init(): Promise<void> {
    if (this.cmdClient) {
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this.doInit().finally(() => {
        this.initPromise = null;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const generationAtStart = this.closedGeneration;

    if (!this.injectedCmdClient && !this.redisUrl) {
      const msg = '[ALERT][Redis] REDIS_URL is required and cannot be empty.';
      this.onAlert(msg);
      throw new Error('FATAL: REDIS_URL is required and cannot be empty.');
    }

    let initialized = false;
    let candidateCmd: RedisCommandClientLike;
    let candidateSub: RedisSubscriberClientLike | null = null;
    let ownsCmd = false;
    let ownsSub = false;

    if (this.injectedCmdClient) {
      candidateCmd = this.injectedCmdClient;
    } else {
      candidateCmd = this.createOwnedRedis(
        'cmd',
        () => initialized
      ) as unknown as RedisCommandClientLike;
      ownsCmd = true;
    }

    if (this.injectedSubClient) {
      candidateSub = this.injectedSubClient;
    } else if (!this.injectedCmdClient) {
      candidateSub = this.createOwnedRedis(
        'sub',
        () => initialized
      ) as unknown as RedisSubscriberClientLike;
      ownsSub = true;
    }

    const disconnectOwned = () => {
      if (ownsCmd) {
        try {
          candidateCmd.disconnect?.();
        } catch {
          // Best-effort cleanup
        }
      }
      if (ownsSub && candidateSub) {
        try {
          candidateSub.disconnect?.();
        } catch {
          // Best-effort cleanup
        }
      }
    };

    try {
      if (ownsCmd && candidateCmd.connect) {
        await candidateCmd.connect();
      }
      await candidateCmd.ping();

      if (candidateSub) {
        if (ownsSub && candidateSub.connect) {
          await candidateSub.connect();
        }
        await candidateSub.ping();
      }

      if (generationAtStart !== this.closedGeneration) {
        disconnectOwned();
        throw new Error('RedisConnection closed during initialization.');
      }

      initialized = true;
      this.cmdClient = candidateCmd;
      this.subClient = candidateSub;
      this.ownsCmdClient = ownsCmd;
      this.ownsSubClient = ownsSub;
    } catch (err) {
      disconnectOwned();
      if (generationAtStart !== this.closedGeneration) {
        throw err instanceof Error ? err : new Error(String(err), { cause: err });
      }
      const msg = '[ALERT][Redis] Failed to connect to Redis during startup.';
      this.onAlert(msg, err);
      throw new Error(`FATAL: Failed to connect to Redis: ${String(err)}`, { cause: err });
    }
  }

  public async close(): Promise<void> {
    this.closedGeneration += 1;

    for (const hook of [...this.closeHooks]) {
      try {
        hook();
      } catch {
        // Best-effort cleanup hook
      }
    }

    const cmd = this.cmdClient;
    const sub = this.subClient;
    const ownsCmd = this.ownsCmdClient;
    const ownsSub = this.ownsSubClient;

    this.cmdClient = null;
    this.subClient = null;
    this.ownsCmdClient = false;
    this.ownsSubClient = false;

    const closeOne = async (
      c: { quit(): Promise<unknown>; disconnect?: () => void } | null,
      owns: boolean
    ) => {
      if (!c || !owns) return;
      try {
        await c.quit();
      } catch {
        c.disconnect?.();
      }
    };

    await Promise.all([closeOne(cmd, ownsCmd), closeOne(sub, ownsSub)]);
  }
}
