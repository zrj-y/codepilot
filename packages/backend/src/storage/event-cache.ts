import type { RedisConnection, RedisSubscriberClientLike } from './redis.js';
import type { SseEventEnvelope, SseEventType } from './types.js';

export const DEFAULT_EVENT_WINDOW_SIZE = 500;
export const DEFAULT_KEY_TTL_SECONDS = 24 * 60 * 60;

export type SessionEventListener = (event: SseEventEnvelope) => void | Promise<void>;

export interface EventCacheOptions {
  windowSize?: number;
  keyTtlSeconds?: number;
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
 * - Stores a 500-event sliding window per session via Redis Streams (`XADD MAXLEN ~ 500`) for `Last-Event-ID` replay.
 * - Broadcasts live events on exact per-session channels (`SUBSCRIBE` / `UNSUBSCRIBE` reference-counted locally).
 */
export class EventCacheStore {
  private readonly windowSize: number;
  private readonly keyTtlSeconds: number;

  private readonly channelListeners = new Map<string, Set<SessionEventListener>>();
  private readonly subscribingChannels = new Map<string, Promise<void>>();
  private boundSubClient: RedisSubscriberClientLike | null = null;
  private messageHandler: ((channel: string, message: string) => void) | null = null;

  constructor(
    private readonly redis: RedisConnection,
    options: EventCacheOptions = {}
  ) {
    this.windowSize = options.windowSize ?? DEFAULT_EVENT_WINDOW_SIZE;
    this.keyTtlSeconds = options.keyTtlSeconds ?? DEFAULT_KEY_TTL_SECONDS;
    this.redis.onClose(() => {
      this.detachSubscriberHandler();
      this.channelListeners.clear();
      this.subscribingChannels.clear();
    });
  }

  private seqKey(sessionId: string): string {
    return `${this.redis.prefix}:session:${sessionId}:seq`;
  }

  private streamKey(sessionId: string): string {
    return `${this.redis.prefix}:session:${sessionId}:stream`;
  }

  private liveChannel(sessionId: string): string {
    return `${this.redis.prefix}:live:${sessionId}`;
  }

  public getSubscribedChannelCount(): number {
    return this.channelListeners.size;
  }

  private ensureSubscriberBound(): RedisSubscriberClientLike {
    const sub = this.redis.sub;
    if (this.boundSubClient !== sub) {
      this.detachSubscriberHandler();
      this.messageHandler = (channel: string, message: string) => {
        this.handlePubSubMessage(channel, message);
      };
      sub.on('message', this.messageHandler);
      this.boundSubClient = sub;
    }
    return sub;
  }

  private detachSubscriberHandler(): void {
    if (this.boundSubClient && this.messageHandler && this.boundSubClient.off) {
      this.boundSubClient.off('message', this.messageHandler);
    }
    this.boundSubClient = null;
    this.messageHandler = null;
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
          this.redis.alert(`[ALERT][Redis] SSE listener error on ${channel}`, err);
        });
      } catch (err) {
        this.redis.alert(`[ALERT][Redis] SSE listener sync error on ${channel}`, err);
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
    const client = this.redis.cmd;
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
    const client = this.redis.cmd;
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
    const sub = this.ensureSubscriberBound();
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
        if (this.redis.hasSubscriber) {
          await this.redis.sub.unsubscribe(channel);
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

  public async clearSession(sessionId: string): Promise<void> {
    await this.redis.cmd.del(this.seqKey(sessionId), this.streamKey(sessionId));
  }
}
