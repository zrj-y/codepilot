import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_WORKSPACE_SNAPSHOT_BYTES,
  PostgresSessionStore,
  type PgPoolLike,
  type PgQueryResult,
} from './postgres-store.js';
import {
  EventCacheStore,
  type RedisCommandClientLike,
  type RedisSubscriberClientLike,
} from './event-cache.js';

function createInProcessPgPool(): PgPoolLike {
  const sessions = new Map<string, Record<string, unknown>>();
  const messages = new Map<string, Record<string, unknown>>();
  const approvals = new Map<string, Record<string, unknown>>();
  const snapshots = new Map<string, Record<string, unknown>>();

  return {
    query: vi.fn(async <TRow = Record<string, unknown>>(text: string, values: unknown[] = []) => {
      const sql = text.replace(/\s+/g, ' ').trim();

      if (sql === 'SELECT 1' || sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
        return { rows: [], rowCount: 0 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('INSERT INTO sessions')) {
        const [id, sandboxId, status, repoUrl, createdAt, updatedAt] = values;
        sessions.set(String(id), {
          id,
          sandbox_id: sandboxId,
          status,
          repo_url: repoUrl,
          created_at: String(createdAt),
          updated_at: String(updatedAt),
        });
        return { rows: [], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql === 'SELECT * FROM sessions WHERE id = $1') {
        const row = sessions.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('SELECT * FROM sessions ORDER BY updated_at DESC')) {
        const limit = Number(values[0] ?? 50);
        const rows = Array.from(sessions.values())
          .sort(
            (a, b) =>
              Number(b.updated_at) - Number(a.updated_at) ||
              Number(b.created_at) - Number(a.created_at)
          )
          .slice(0, limit);
        return { rows, rowCount: rows.length } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('UPDATE sessions SET sandbox_id = $1')) {
        const [sandboxId, status, updatedAt, id] = values;
        const existing = sessions.get(String(id));
        if (!existing) return { rows: [], rowCount: 0 } as PgQueryResult<TRow>;
        const next = {
          ...existing,
          sandbox_id: sandboxId,
          status,
          updated_at: String(updatedAt),
        };
        sessions.set(String(id), next);
        return { rows: [next], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('INSERT INTO messages')) {
        const [id, sessionId, parentId, role, content, createdAt] = values;
        messages.set(String(id), {
          id,
          session_id: sessionId,
          parent_id: parentId,
          role,
          content,
          created_at: String(createdAt),
        });
        return { rows: [], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('UPDATE sessions SET updated_at = $1 WHERE id = $2')) {
        const [updatedAt, id] = values;
        const existing = sessions.get(String(id));
        if (existing) {
          existing.updated_at = String(updatedAt);
        }
        return { rows: [], rowCount: existing ? 1 : 0 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('SELECT * FROM messages WHERE session_id = $1')) {
        const sessionId = String(values[0]);
        const rows = Array.from(messages.values())
          .filter((m) => m.session_id === sessionId)
          .sort(
            (a, b) =>
              Number(a.created_at) - Number(b.created_at) || String(a.id).localeCompare(String(b.id))
          );
        return { rows, rowCount: rows.length } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('INSERT INTO approvals')) {
        const [
          approvalId,
          sessionId,
          toolCallId,
          toolName,
          toolArgsJson,
          commandOrArgs,
          riskLevel,
          reason,
          createdAt,
        ] = values;
        approvals.set(String(approvalId), {
          approval_id: approvalId,
          session_id: sessionId,
          tool_call_id: toolCallId,
          tool_name: toolName,
          tool_args: JSON.parse(String(toolArgsJson)),
          command_or_args: commandOrArgs,
          risk_level: riskLevel,
          reason,
          status: 'PENDING',
          decision_reason: null,
          created_at: String(createdAt),
          resolved_at: null,
        });
        return { rows: [], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql === 'SELECT * FROM approvals WHERE approval_id = $1') {
        const row = approvals.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('UPDATE approvals SET status = $1')) {
        const [status, decisionReason, resolvedAt, approvalId] = values;
        const existing = approvals.get(String(approvalId));
        if (!existing || existing.status !== 'PENDING') {
          return { rows: [], rowCount: 0 } as PgQueryResult<TRow>;
        }
        const next = {
          ...existing,
          status,
          decision_reason: decisionReason,
          resolved_at: String(resolvedAt),
        };
        approvals.set(String(approvalId), next);
        return { rows: [next], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('SELECT * FROM approvals WHERE session_id = $1 AND status = \'PENDING\'')) {
        const sessionId = String(values[0]);
        const rows = Array.from(approvals.values()).filter(
          (a) => a.session_id === sessionId && a.status === 'PENDING'
        );
        return { rows, rowCount: rows.length } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('SELECT * FROM approvals WHERE session_id = $1')) {
        const sessionId = String(values[0]);
        const rows = Array.from(approvals.values()).filter((a) => a.session_id === sessionId);
        return { rows, rowCount: rows.length } as PgQueryResult<TRow>;
      }

      if (sql.startsWith('INSERT INTO workspace_snapshots')) {
        const [sessionId, archiveBytes, sizeBytes, createdAt, updatedAt] = values;
        const prev = snapshots.get(String(sessionId));
        const row = {
          session_id: sessionId,
          archive_bytes: archiveBytes,
          size_bytes: sizeBytes,
          created_at: prev ? prev.created_at : String(createdAt),
          updated_at: String(updatedAt),
        };
        snapshots.set(String(sessionId), row);
        return { rows: [row], rowCount: 1 } as PgQueryResult<TRow>;
      }

      if (sql === 'SELECT * FROM workspace_snapshots WHERE session_id = $1') {
        const row = snapshots.get(String(values[0]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 } as PgQueryResult<TRow>;
      }

      if (sql === 'DELETE FROM workspace_snapshots WHERE session_id = $1') {
        const existed = snapshots.delete(String(values[0]));
        return { rows: [], rowCount: existed ? 1 : 0 } as PgQueryResult<TRow>;
      }

      throw new Error(`Unexpected SQL in test mock: ${sql}`);
    }),
    end: vi.fn(async () => {}),
  };
}

interface KvEntry {
  value: string;
  expiresAt: number | null;
}

function createInProcessRedisBus(): {
  cmdClient: RedisCommandClientLike;
  subClient: RedisSubscriberClientLike;
  subscribedChannels: Set<string>;
} {
  const kv = new Map<string, KvEntry>();
  const streams = new Map<string, [string, string[]][]>();
  const subscribedChannels = new Set<string>();
  const messageListeners = new Set<(channel: string, message: string) => void>();
  let streamSeq = 0;

  const getValidKv = (key: string): KvEntry | undefined => {
    const entry = kv.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      kv.delete(key);
      return undefined;
    }
    return entry;
  };

  const cmdClient: RedisCommandClientLike = {
    ping: vi.fn(async () => 'PONG'),
    incr: vi.fn(async (key: string) => {
      const existing = getValidKv(key);
      const next = Number(existing?.value ?? '0') + 1;
      kv.set(key, { value: String(next), expiresAt: existing?.expiresAt ?? null });
      return next;
    }),
    xadd: vi.fn(async (key: string, ...args: string[]) => {
      let maxLen: number | null = null;
      let idx = 0;
      if (args[idx] === 'MAXLEN') {
        idx += 1;
        if (args[idx] === '~' || args[idx] === '=') idx += 1;
        maxLen = Number(args[idx]);
        idx += 1;
      }
      if (args[idx] === '*') idx += 1;
      const fields = args.slice(idx);
      streamSeq += 1;
      const entryId = `${Date.now()}-${streamSeq}`;
      const list = streams.get(key) ?? [];
      list.push([entryId, fields]);
      if (maxLen !== null && list.length > maxLen) {
        list.splice(0, list.length - maxLen);
      }
      streams.set(key, list);
      return entryId;
    }),
    xrange: vi.fn(async (key: string, _start: string, _end: string) => {
      return [...(streams.get(key) ?? [])];
    }),
    publish: vi.fn(async (channel: string, message: string) => {
      if (!subscribedChannels.has(channel)) {
        return 0;
      }
      for (const listener of messageListeners) {
        listener(channel, message);
      }
      return 1;
    }),
    expire: vi.fn(async () => 1),
    set: vi.fn(async (key: string, value: string, _px: 'PX', ttlMs: number, _nx: 'NX') => {
      if (getValidKv(key)) return null;
      kv.set(key, { value, expiresAt: Date.now() + ttlMs });
      return 'OK';
    }),
    eval: vi.fn(async (_script: string, _numkeys: number, ...args: string[]) => {
      const [key, expectedToken] = args;
      const existing = getValidKv(key);
      if (existing && existing.value === expectedToken) {
        kv.delete(key);
        return 1;
      }
      return 0;
    }),
    del: vi.fn(async (...keys: string[]) => {
      let removed = 0;
      for (const k of keys) {
        if (kv.delete(k)) removed += 1;
        if (streams.delete(k)) removed += 1;
      }
      return removed;
    }),
    quit: vi.fn(async () => 'OK'),
  };

  const subClient: RedisSubscriberClientLike = {
    ping: vi.fn(async () => 'PONG'),
    subscribe: vi.fn(async (...channels: string[]) => {
      for (const ch of channels) subscribedChannels.add(ch);
      return subscribedChannels.size;
    }),
    unsubscribe: vi.fn(async (...channels: string[]) => {
      for (const ch of channels) subscribedChannels.delete(ch);
      return subscribedChannels.size;
    }),
    on: vi.fn((_event: 'message', listener: (channel: string, message: string) => void) => {
      messageListeners.add(listener);
    }),
    off: vi.fn((_event: 'message', listener: (channel: string, message: string) => void) => {
      messageListeners.delete(listener);
    }),
    quit: vi.fn(async () => 'OK'),
  };

  return { cmdClient, subClient, subscribedChannels };
}

describe('PostgresSessionStore', () => {
  it('persists sessions, tree messages, atomic durable approvals, and workspace BYTEA snapshots', async () => {
    const pool = createInProcessPgPool();
    const store = new PostgresSessionStore({ pool });
    await store.init();

    const s1 = await store.createSession({
      id: 'sess_1',
      repoUrl: 'https://github.com/acme/demo',
      now: 1000,
    });
    expect(s1.status).toBe('CREATING');

    const updated = await store.updateSession('sess_1', {
      sandboxId: 'ctr_123',
      status: 'READY',
      now: 1500,
    });
    expect(updated?.sandboxId).toBe('ctr_123');
    expect(await store.getSession('missing')).toBeNull();

    await store.createSession({ id: 'sess_2', status: 'RUNNING', now: 2000 });
    expect((await store.listSessions()).map((s) => s.id)).toEqual(['sess_2', 'sess_1']);

    const m1 = await store.appendMessage({
      id: 'msg_1',
      sessionId: 'sess_1',
      role: 'user',
      content: 'Fix pytest',
      now: 2100,
    });
    const m2 = await store.appendMessage({
      id: 'msg_2',
      sessionId: 'sess_1',
      parentId: m1.id,
      role: 'assistant',
      content: 'Fixed bug',
      now: 2200,
    });
    expect(m2.parentId).toBe('msg_1');
    expect((await store.listMessages('sess_1')).map((m) => m.id)).toEqual(['msg_1', 'msg_2']);

    // Durable approval lifecycle & atomic claim
    const req = await store.recordApprovalRequest({
      approvalId: 'appr_1',
      sessionId: 'sess_1',
      toolCallId: 'tc_99',
      toolName: 'mcp__github__create_pull_request',
      toolArgs: { title: 'Fix bug', head: 'fix', base: 'main' },
      commandOrArgs: '{"title":"Fix bug"}',
      riskLevel: 'HIGH',
      reason: 'PR creation requires approval',
      now: 2300,
    });
    expect(req.status).toBe('PENDING');
    expect(await store.listPendingApprovals('sess_1')).toHaveLength(1);

    const claim1 = await store.claimApprovalDecision('appr_1', 'APPROVE', 'LGTM', 2400);
    expect(claim1.claimed).toBe(true);
    if (claim1.claimed) {
      expect(claim1.record.toolCallId).toBe('tc_99');
      expect(claim1.record.toolArgs).toEqual({ title: 'Fix bug', head: 'fix', base: 'main' });
      expect(claim1.record.status).toBe('APPROVE');
    }

    // Second concurrent claim must fail atomically
    const claim2 = await store.claimApprovalDecision('appr_1', 'REJECT', 'Too late', 2500);
    expect(claim2.claimed).toBe(false);
    if (!claim2.claimed) {
      expect(claim2.existing?.status).toBe('APPROVE');
    }
    expect(await store.listPendingApprovals('sess_1')).toHaveLength(0);

    // Workspace BYTEA snapshot upsert & max size guard
    const tarBuf = Buffer.from('mock-tar-archive-bytes');
    const savedSnap = await store.saveWorkspaceSnapshot('sess_1', tarBuf, 2600);
    expect(savedSnap.sizeBytes).toBe(tarBuf.length);
    const loadedSnap = await store.getWorkspaceSnapshot('sess_1');
    expect(loadedSnap?.archiveBytes.equals(tarBuf)).toBe(true);

    const oversized = Buffer.alloc(MAX_WORKSPACE_SNAPSHOT_BYTES + 1);
    await expect(store.saveWorkspaceSnapshot('sess_1', oversized)).rejects.toThrow(/exceeds limit/);

    await store.deleteWorkspaceSnapshot('sess_1');
    expect(await store.getWorkspaceSnapshot('sess_1')).toBeNull();

    await store.close();
  });

  it('alerts and fails fatally on startup when DATABASE_URL is empty or SELECT 1 fails', async () => {
    const emptyAlerts: string[] = [];
    const emptyStore = new PostgresSessionStore({
      databaseUrl: '',
      onAlert: (m) => emptyAlerts.push(m),
    });
    await expect(emptyStore.init()).rejects.toThrow(/FATAL: DATABASE_URL is required/);
    expect(emptyAlerts[0]).toContain('[ALERT][PostgreSQL]');

    const failAlerts: string[] = [];
    const failingPool: PgPoolLike = {
      query: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
      end: vi.fn(async () => {}),
    };
    const failStore = new PostgresSessionStore({
      pool: failingPool,
      onAlert: (m) => failAlerts.push(m),
    });
    await expect(failStore.init()).rejects.toThrow(/FATAL: Failed to initialize PostgreSQL/);
    expect(failAlerts[0]).toContain('[ALERT][PostgreSQL]');
  });
});

describe('EventCacheStore (Redis Streams + Exact Pub/Sub)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains 500-event Redis Stream window via XADD MAXLEN ~ and Last-Event-ID XRANGE replay', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const cache = new EventCacheStore({
      redisClient: cmdClient,
      subscriberClient: subClient,
      keyPrefix: 'testcp',
    });
    await cache.init();

    for (let i = 1; i <= 520; i++) {
      const ev = await cache.appendEvent('s1', 'text_delta', { delta: `c${i}` }, 10_000 + i);
      expect(ev.eventId).toBe(i);
    }

    expect(cmdClient.xadd).toHaveBeenLastCalledWith(
      'testcp:session:s1:stream',
      'MAXLEN',
      '~',
      '500',
      '*',
      'eventId',
      '520',
      'data',
      expect.any(String)
    );

    const retained = await cache.getEventsSince('s1', 0);
    expect(retained).toHaveLength(500);
    expect(retained[0].eventId).toBe(21);
    expect(retained[499].eventId).toBe(520);

    const delta = await cache.getEventsSince('s1', 518);
    expect(delta.map((e) => e.eventId)).toEqual([519, 520]);

    await cache.clearSession('s1');
    expect(await cache.getEventsSince('s1', 0)).toEqual([]);
    await cache.close();
  });

  it('reference-counts exact SUBSCRIBE/UNSUBSCRIBE and tears down channel when user moves to another replica', async () => {
    const { cmdClient, subClient, subscribedChannels } = createInProcessRedisBus();
    const cache = new EventCacheStore({
      redisClient: cmdClient,
      subscriberClient: subClient,
      keyPrefix: 'cp',
    });
    await cache.init();

    const received1: number[] = [];
    const received2: number[] = [];

    const unsub1 = await cache.subscribeSession('sess_x', (ev) => {
      received1.push(ev.eventId);
    });
    const unsub2 = await cache.subscribeSession('sess_x', (ev) => {
      received2.push(ev.eventId);
    });

    // SUBSCRIBE called only once for 2 local tabs
    expect(subClient.subscribe).toHaveBeenCalledTimes(1);
    expect(subscribedChannels.has('cp:live:sess_x')).toBe(true);

    await cache.appendEvent('sess_x', 'text_delta', { delta: 'hi' });
    expect(received1).toEqual([1]);
    expect(received2).toEqual([1]);

    // First tab closes -> subscription stays active on this replica
    await unsub1();
    expect(subClient.unsubscribe).not.toHaveBeenCalled();

    // Last tab disconnects (e.g. user moved to Replica B) -> Replica A immediately UNSUBSCRIBEs
    await unsub2();
    await unsub2(); // idempotent
    expect(subClient.unsubscribe).toHaveBeenCalledWith('cp:live:sess_x');
    expect(subscribedChannels.has('cp:live:sess_x')).toBe(false);
    expect(cache.getSubscribedChannelCount()).toBe(0);

    await cache.close();
  });

  it('catches up via Stream without duplicates, skips Stream lookups on sequential live delivery, and fills gaps', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const cache = new EventCacheStore({
      redisClient: cmdClient,
      subscriberClient: subClient,
    });
    await cache.init();

    await cache.appendEvent('s_live', 'text_delta', { delta: '1' });
    await cache.appendEvent('s_live', 'text_delta', { delta: '2' });

    const seen: number[] = [];
    const unsub = await cache.subscribeSessionWithCatchUp('s_live', 1, (ev) => {
      seen.push(ev.eventId);
    });

    // Catch-up delivered eventId 2 (1 XRANGE call so far)
    expect(seen).toEqual([2]);
    const xrangeCallsAfterCatchup = (cmdClient.xrange as ReturnType<typeof vi.fn>).mock.calls.length;

    // Sequential live event (eventId 3) -> 0 Stream XRANGE lookups!
    await cache.appendEvent('s_live', 'text_delta', { delta: '3' });
    expect(seen).toEqual([2, 3]);
    expect((cmdClient.xrange as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      xrangeCallsAfterCatchup
    );

    // Simulate a missed Pub/Sub event: write eventId 4 without delivering to subscriber, then emit 5
    await cmdClient.incr('codepilot:session:s_live:seq');
    const missedEnv = JSON.stringify({
      eventId: 4,
      sessionId: 's_live',
      timestamp: Date.now(),
      type: 'text_delta',
      payload: { delta: '4' },
    });
    await cmdClient.xadd('codepilot:session:s_live:stream', 'MAXLEN', '~', '500', '*', 'eventId', '4', 'data', missedEnv);
    await cache.appendEvent('s_live', 'text_delta', { delta: '5' });

    // Wait async queue flush
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([2, 3, 4, 5]);
    expect((cmdClient.xrange as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      xrangeCallsAfterCatchup + 1
    );

    await unsub();
    await cache.close();
  });

  it('enforces session concurrency lock exclusivity, Lua token validation, and TTL expiry', async () => {
    vi.useFakeTimers();
    const { cmdClient, subClient } = createInProcessRedisBus();
    const cache = new EventCacheStore({ redisClient: cmdClient, subscriberClient: subClient });
    await cache.init();

    const token1 = await cache.acquireSessionLock('sess_lock', 1000);
    expect(token1).toBeTruthy();
    expect(await cache.acquireSessionLock('sess_lock', 1000)).toBeNull();

    expect(await cache.releaseSessionLock('sess_lock', 'wrong-token')).toBe(false);
    expect(await cache.releaseSessionLock('sess_lock', token1!)).toBe(true);

    const token2 = await cache.acquireSessionLock('sess_lock', 1000);
    await vi.advanceTimersByTimeAsync(1001);
    const token3 = await cache.acquireSessionLock('sess_lock', 1000);
    expect(token3).toBeTruthy();
    expect(token3).not.toBe(token2);
    await cache.close();
  });

  it('alerts and fails fatally on startup when REDIS_URL is empty or ping fails', async () => {
    const emptyAlerts: string[] = [];
    const emptyCache = new EventCacheStore({
      redisUrl: '',
      onAlert: (msg) => emptyAlerts.push(msg),
    });
    await expect(emptyCache.init()).rejects.toThrow(/FATAL: REDIS_URL is required/);
    expect(emptyAlerts[0]).toContain('[ALERT][Redis]');

    const pingAlerts: string[] = [];
    const failingCmd = {
      ping: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    } as unknown as RedisCommandClientLike;

    const failingCache = new EventCacheStore({
      redisClient: failingCmd,
      onAlert: (msg) => pingAlerts.push(msg),
    });
    await expect(failingCache.init()).rejects.toThrow(/FATAL: Failed to connect to Redis/);
    expect(pingAlerts[0]).toContain('[ALERT][Redis]');
  });
});
