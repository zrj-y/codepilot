import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { SseEventEnvelope, SseEventType } from './types.js';

export const DEFAULT_REDIS_URL = 'redis://localhost:6379';
export const DEFAULT_EVENT_WINDOW_SIZE = 500;
export const DEFAULT_LOCK_TTL_MS = 60_000;
export const DEFAULT_KEY_TTL_SECONDS = 24 * 60 * 60;

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface RedisCommandClientLike {
  connect?: () => Promise<void>;
  ping(): Promise<string>;
  incr(key: string): Promise<number>;
  xadd(key: string, ...args: string[]): Promise<string | null>;
  xrange(key: string, start: string, end: string): Promise<[string, string[]][]>;
  publish(channel: string, message: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  set(
    key: string,
    value: string,
    pxMode: 'PX',
    ttlMs: number,
    nxMode: 'NX'
  ): Promise<'OK' | null>;
  eval(script: string, numkeys: number, ...args: string[]): Promise<unknown>;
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

export type SessionEventListener = (event: SseEventEnvelope) => void | Promise<void>;

export interface EventCacheOptions {
  redisUrl?: string;
  redisClient?: RedisCommandClientLike;
  subscriberClient?: RedisSubscriberClientLike;
  windowSize?: number;
  keyPrefix?: string;
  keyTtlSeconds?: number;
  connectTimeoutMs?: number;
  onAlert?: (message: string, error?: unknown) => void;
}

function parseStreamEntry(fields: string[]): SseEventEnvelope | null {
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] === 'data') {
      try {
        const parsed = JSON.parse(fields[i + 1]) as SseEventEnvelope;
        if (parsed && typeof parsed.eventId === 'number') {
          return parsed;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Multi-instance Redis event cache & real-time SSE coordinator:
 * - Uses 2 dedicated Redis connections per backend instance (1 non-blocking command connection + 1 shared exact Pub/Sub subscriber).
 * - Stores a 500-event sliding window per session via Redis Streams (`XADD MAXLEN ~ 500`) for Last-Event-ID replay.
 * - Broadcasts live events on exact per-session channels (`SUBSCRIBE` / `UNSUBSCRIBE` reference-counted locally) so other replicas receive 0 noise.
 * - Fail-Fast on startup: alerts and throws fatally if Redis is unconfigured or unreachable.
 */
export class EventCacheStore {
  private readonly redisUrl: string;
  private readonly injectedCmdClient?: RedisCommandClientLike;
  private readonly injectedSubClient?: RedisSubscriberClientLike;
  private readonly windowSize: number;
  private readonly keyPrefix: string;
  private readonly keyTtlSeconds: number;
  private readonly connectTimeoutMs: number;
  private readonly onAlert: (message: string, error?: unknown) => void;

  private cmdClient: RedisCommandClientLike | null = null;
  private subClient: RedisSubscriberClientLike | null = null;
  private ownsCmdClient = false;
  private ownsSubClient = false;

  private readonly channelListeners = new Map<string, Set<SessionEventListener>>();
  private readonly subscribingChannels = new Map<string, Promise<void>>();
  private messageHandler: ((channel: string, message: string) => void) | null = null;

  constructor(options: EventCacheOptions = {}) {
    this.redisUrl =
      options.redisUrl !== undefined
        ? options.redisUrl.trim()
        : (process.env.REDIS_URL ?? DEFAULT_REDIS_URL).trim();
    this.injectedCmdClient = options.redisClient;
    this.injectedSubClient = options.subscriberClient;
    this.windowSize = options.windowSize ?? DEFAULT_EVENT_WINDOW_SIZE;
    this.keyPrefix = options.keyPrefix ?? 'codepilot';
    this.keyTtlSeconds = options.keyTtlSeconds ?? DEFAULT_KEY_TTL_SECONDS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2000;
    this.onAlert =
      options.onAlert ??
      ((message, error) => {
        console.error(message, error ?? '');
      });
  }

  private seqKey(sessionId: string): string {
    return `${this.keyPrefix}:session:${sessionId}:seq`;
  }

  private streamKey(sessionId: string): string {
    return `${this.keyPrefix}:session:${sessionId}:stream`;
  }

  private liveChannel(sessionId: string): string {
    return `${this.keyPrefix}:live:${sessionId}`;
  }

  private lockKey(sessionId: string): string {
    return `${this.keyPrefix}:session:${sessionId}:lock`;
  }

  public getSubscribedChannelCount(): number {
    return this.channelListeners.size;
  }

  private ensureCmdClient(): RedisCommandClientLike {
    if (!this.cmdClient) {
      throw new Error('EventCacheStore has not been initialized. Call init() first.');
    }
    return this.cmdClient;
  }

  private ensureSubClient(): RedisSubscriberClientLike {
    if (!this.subClient) {
      throw new Error('EventCacheStore subscriber client is not initialized. Call init() first.');
    }
    return this.subClient;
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
   * Initializes and verifies both command and subscriber Redis connections.
   * Alerts and throws fatally if Redis is unconfigured or unreachable.
   */
  public async init(): Promise<void> {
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
      candidateCmd = this.createOwnedRedis('cmd', () => initialized) as unknown as RedisCommandClientLike;
      ownsCmd = true;
    }

    if (this.injectedSubClient) {
      candidateSub = this.injectedSubClient;
    } else if (!this.injectedCmdClient) {
      candidateSub = this.createOwnedRedis('sub', () => initialized) as unknown as RedisSubscriberClientLike;
      ownsSub = true;
    } else if (this.redisUrl) {
      // Allows tests that only inject cmdClient without exercising pub/sub unless needed,
      // or uses injected subscriberClient when provided.
      candidateSub = null;
    }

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

      initialized = true;
      this.cmdClient = candidateCmd;
      this.subClient = candidateSub;
      this.ownsCmdClient = ownsCmd;
      this.ownsSubClient = ownsSub;

      if (this.subClient) {
        this.messageHandler = (channel: string, message: string) => {
          this.handlePubSubMessage(channel, message);
        };
        this.subClient.on('message', this.messageHandler);
      }
    } catch (err) {
      if (ownsCmd) {
        try {
          candidateCmd.disconnect?.();
        } catch {
          // Best-effort cleanup after failed startup probe
        }
      }
      if (ownsSub && candidateSub) {
        try {
          candidateSub.disconnect?.();
        } catch {
          // Best-effort cleanup after failed startup probe
        }
      }
      const msg = `[ALERT][Redis] Failed to connect to Redis during startup.`;
      this.onAlert(msg, err);
      throw new Error(`FATAL: Failed to connect to Redis: ${String(err)}`, { cause: err });
    }
  }

  private handlePubSubMessage(channel: string, rawMessage: string): void {
    const listeners = this.channelListeners.get(channel);
    if (!listeners || listeners.size === 0) {
      return;
    }

    let parsed: SseEventEnvelope;
    try {
      parsed = JSON.parse(rawMessage) as SseEventEnvelope;
    } catch {
      return;
    }
    if (!parsed || typeof parsed.eventId !== 'number') {
      return;
    }

    for (const listener of [...listeners]) {
      try {
        void Promise.resolve(listener(parsed)).catch((err) => {
          this.onAlert(`[ALERT][Redis] SSE listener error on ${channel}`, err);
        });
      } catch (err) {
        this.onAlert(`[ALERT][Redis] SSE listener sync error on ${channel}`, err);
      }
    }
  }

  /**
   * Appends an event to the per-session Redis Stream (`XADD MAXLEN ~ windowSize`)
   * and publishes the full envelope to the exact per-session live Pub/Sub channel.
   */
  public async appendEvent<TPayload = Record<string, unknown>>(
    sessionId: string,
    type: SseEventType,
    payload: TPayload,
    timestamp = Date.now()
  ): Promise<SseEventEnvelope<TPayload>> {
    const client = this.ensureCmdClient();
    const seqKey = this.seqKey(sessionId);
    const streamKey = this.streamKey(sessionId);
    const liveChannel = this.liveChannel(sessionId);

    const eventId = await client.incr(seqKey);
    const envelope: SseEventEnvelope<TPayload> = {
      eventId,
      sessionId,
      timestamp,
      type,
      payload,
    };
    const serialized = JSON.stringify(envelope);

    await client.xadd(
      streamKey,
      'MAXLEN',
      '~',
      String(this.windowSize),
      '*',
      'eventId',
      String(eventId),
      'data',
      serialized
    );
    await client.expire(seqKey, this.keyTtlSeconds);
    await client.expire(streamKey, this.keyTtlSeconds);
    await client.publish(liveChannel, serialized);

    return envelope;
  }

  /**
   * Non-blocking Stream catch-up query (`XRANGE key - +`) returning events with eventId > lastEventId.
   */
  public async getEventsSince(sessionId: string, lastEventId: number): Promise<SseEventEnvelope[]> {
    const client = this.ensureCmdClient();
    const entries = await client.xrange(this.streamKey(sessionId), '-', '+');
    const parsed: SseEventEnvelope[] = [];

    for (const [, fields] of entries) {
      const ev = parseStreamEntry(fields);
      if (ev && ev.eventId > lastEventId) {
        parsed.push(ev);
      }
    }

    parsed.sort((a, b) => a.eventId - b.eventId);
    return parsed;
  }

  /**
   * Reference-counted exact channel subscription.
   * Executes `SUBSCRIBE` only when the first local listener attaches (0 -> 1),
   * and `UNSUBSCRIBE` immediately when the last local listener detaches (1 -> 0).
   */
  public async subscribeSession(
    sessionId: string,
    listener: SessionEventListener
  ): Promise<() => Promise<void>> {
    const sub = this.ensureSubClient();
    const channel = this.liveChannel(sessionId);
    let set = this.channelListeners.get(channel);
    const isFirstLocalListener = !set || set.size === 0;

    if (!set) {
      set = new Set();
      this.channelListeners.set(channel, set);
    }
    set.add(listener);

    if (isFirstLocalListener) {
      const subPromise = Promise.resolve(sub.subscribe(channel)).then(() => undefined);
      this.subscribingChannels.set(channel, subPromise);
      try {
        await subPromise;
      } catch (err) {
        set.delete(listener);
        if (set.size === 0) {
          this.channelListeners.delete(channel);
        }
        throw err;
      } finally {
        if (this.subscribingChannels.get(channel) === subPromise) {
          this.subscribingChannels.delete(channel);
        }
      }
    } else {
      const inFlight = this.subscribingChannels.get(channel);
      if (inFlight) {
        try {
          await inFlight;
        } catch (err) {
          set.delete(listener);
          if (set.size === 0) {
            this.channelListeners.delete(channel);
          }
          throw err;
        }
      }
    }

    let unsubscribed = false;
    return async () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;

      const currentSet = this.channelListeners.get(channel);
      if (!currentSet) {
        return;
      }
      currentSet.delete(listener);
      if (currentSet.size === 0) {
        this.channelListeners.delete(channel);
        if (this.subClient) {
          await this.subClient.unsubscribe(channel);
        }
      }
    };
  }

  /**
   * Subscribes to live Pub/Sub events for `sessionId` and catches up any missed events
   * since `lastEventId` from the Redis Stream without gaps or duplicates.
   * On normal sequential delivery (eventId === cursor + 1), performs 0 Stream lookups.
   */
  public async subscribeSessionWithCatchUp(
    sessionId: string,
    lastEventId: number,
    onEvent: SessionEventListener
  ): Promise<() => Promise<void>> {
    let catchingUp = true;
    let cursor = lastEventId;
    const buffered: SseEventEnvelope[] = [];
    let queue: Promise<void> = Promise.resolve();

    const deliver = async (ev: SseEventEnvelope): Promise<void> => {
      if (ev.eventId <= cursor) {
        return;
      }
      if (ev.eventId > cursor + 1) {
        const missing = await this.getEventsSince(sessionId, cursor);
        for (const item of missing) {
          if (item.eventId > cursor) {
            cursor = item.eventId;
            await onEvent(item);
          }
        }
      }
      if (ev.eventId > cursor) {
        cursor = ev.eventId;
        await onEvent(ev);
      }
    };

    const unsubscribe = await this.subscribeSession(sessionId, (ev) => {
      if (catchingUp) {
        buffered.push(ev);
        return;
      }
      const run = queue.then(() => deliver(ev));
      queue = run.catch(() => {});
      return run;
    });

    try {
      const history = await this.getEventsSince(sessionId, cursor);
      for (const item of history) {
        if (item.eventId > cursor) {
          cursor = item.eventId;
          await onEvent(item);
        }
      }

      while (buffered.length > 0) {
        const batch = buffered.splice(0, buffered.length).sort((a, b) => a.eventId - b.eventId);
        for (const item of batch) {
          await deliver(item);
        }
      }
      catchingUp = false;
    } catch (err) {
      await unsubscribe();
      throw err;
    }

    return unsubscribe;
  }

  public async acquireSessionLock(
    sessionId: string,
    ttlMs = DEFAULT_LOCK_TTL_MS
  ): Promise<string | null> {
    const client = this.ensureCmdClient();
    const token = randomUUID();
    const res = await client.set(this.lockKey(sessionId), token, 'PX', ttlMs, 'NX');
    return res === 'OK' ? token : null;
  }

  public async releaseSessionLock(sessionId: string, lockToken: string): Promise<boolean> {
    const client = this.ensureCmdClient();
    const res = await client.eval(RELEASE_LOCK_LUA, 1, this.lockKey(sessionId), lockToken);
    return Number(res) === 1;
  }

  public async clearSession(sessionId: string): Promise<void> {
    const client = this.ensureCmdClient();
    await client.del(this.seqKey(sessionId), this.streamKey(sessionId), this.lockKey(sessionId));
  }

  public async close(): Promise<void> {
    this.channelListeners.clear();
    this.subscribingChannels.clear();

    const cmd = this.cmdClient;
    const sub = this.subClient;
    const ownsCmd = this.ownsCmdClient;
    const ownsSub = this.ownsSubClient;

    if (sub && this.messageHandler && sub.off) {
      sub.off('message', this.messageHandler);
    }
    this.messageHandler = null;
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
        try {
          c.disconnect?.();
        } catch {
          // Best-effort cleanup on shutdown
        }
      }
    };

    await Promise.all([closeOne(cmd, ownsCmd), closeOne(sub, ownsSub)]);
  }
}
