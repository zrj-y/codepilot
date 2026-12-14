import { EventEmitter } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ContextEntryRepository,
  Database,
  EventCacheStore,
  MessageRepository,
  RedisConnection,
  SandboxRepository,
  SessionLockManager,
  SessionRepository,
  SnapshotRepository,
  TaskNodeRepository,
  TaskRepository,
  schema,
  type DrizzleDb,
  type RedisCommandClientLike,
  type RedisSubscriberClientLike,
} from './index.js';

const openPgliteInstances: PGlite[] = [];

async function createTestDatabase() {
  const pglite = new PGlite();
  openPgliteInstances.push(pglite);
  const drizzleDb = drizzle(pglite, { schema });
  const db = new Database({ drizzleDb });
  await db.init();

  return {
    pglite,
    db,
    sessions: new SessionRepository(db),
    sandboxes: new SandboxRepository(db),
    tasks: new TaskRepository(db),
    taskNodes: new TaskNodeRepository(db),
    messages: new MessageRepository(db),
    contextEntries: new ContextEntryRepository(db),
    snapshots: new SnapshotRepository(db),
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
    status: 'ready',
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
    get: vi.fn(async (key: string) => getValidKv(key)?.value ?? null),
    set: vi.fn(async (key: string, value: string, _px: 'PX', ttlMs: number, _nx: 'NX') => {
      if (getValidKv(key)) return null;
      kv.set(key, { value, expiresAt: Date.now() + ttlMs });
      return 'OK';
    }),
    evalsha: vi.fn(async () => {
      throw new Error('NOSCRIPT No matching script. Please use EVAL.');
    }),
    call: vi.fn(async (command: string, ...args: unknown[]) => {
      if (command.toLowerCase() !== 'eval') {
        throw new Error(`Unsupported mock Redis call command: ${command}`);
      }
      const [scriptRaw, numKeysRaw, ...rest] = args;
      const script = String(scriptRaw);
      const numKeys = Number(numKeysRaw);
      const key = String(rest[0]);
      const scriptArgs = rest.slice(numKeys).map(String);

      if (script.includes('PTTL')) {
        const [expectedValue, minTtlStr, newTtlStr] = scriptArgs;
        const entry = getValidKv(key);
        if (!entry) {
          return [-1, -2];
        }
        const currentTtl =
          entry.expiresAt === null ? 999_999 : Math.max(0, entry.expiresAt - Date.now());
        if (currentTtl < Number(minTtlStr)) {
          return [0, currentTtl];
        }
        if (entry.value === expectedValue) {
          kv.set(key, { value: entry.value, expiresAt: Date.now() + Number(newTtlStr) });
          return [1, currentTtl];
        }
        return [-1, currentTtl];
      }

      if (script.includes('PEXPIRE') || script.includes('pexpire')) {
        const [expectedToken, ttlMsArg] = scriptArgs;
        const existing = getValidKv(key);
        if (!existing || existing.value !== expectedToken) {
          return 0;
        }
        kv.set(key, { value: existing.value, expiresAt: Date.now() + Number(ttlMsArg) });
        return 1;
      }

      const [expectedToken] = scriptArgs;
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

describe('PostgreSQL Drizzle Storage (PGlite)', () => {
  afterEach(async () => {
    while (openPgliteInstances.length > 0) {
      const instance = openPgliteInstances.pop();
      if (instance) {
        await instance.close();
      }
    }
  });

  it('alerts and fails fatally on startup when DATABASE_URL is empty or probe fails', async () => {
    const emptyAlerts: string[] = [];
    const emptyDb = new Database({
      databaseUrl: '',
      onAlert: (m) => emptyAlerts.push(m),
    });
    await expect(emptyDb.init()).rejects.toThrow(/FATAL: DATABASE_URL is required/);
    expect(emptyAlerts[0]).toContain('[ALERT][PostgreSQL]');

    const failAlerts: string[] = [];
    const failingDrizzleDb = {
      execute: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    } as unknown as DrizzleDb;
    const failDb = new Database({
      drizzleDb: failingDrizzleDb,
      onAlert: (m) => failAlerts.push(m),
    });
    await expect(failDb.init()).rejects.toThrow(/FATAL: Failed to initialize PostgreSQL/);
    expect(failAlerts[0]).toContain('[ALERT][PostgreSQL]');
  });

  it('attaches an error listener on owned pg.Pool to forward idle connection errors to onAlert without crashing', async () => {
    const alerts: Array<{ message: string; error?: unknown }> = [];
    let capturedPool: Pool | undefined;
    const origOn = Pool.prototype.on;
    const onSpy = vi.spyOn(Pool.prototype, 'on').mockImplementation(function (
      this: Pool,
      event: string | symbol,
      listener: (...args: any[]) => void
    ) {
      if (event === 'error') {
        capturedPool = this;
      }
      return origOn.call(this, event as any, listener);
    });

    try {
      const db = new Database({
        databaseUrl: 'postgres://127.0.0.1:1/codepilot',
        connectionTimeoutMs: 50,
        onAlert: (message, error) => alerts.push({ message, error }),
      });

      await expect(db.init()).rejects.toThrow(/FATAL: Failed to initialize PostgreSQL/);
      expect(capturedPool).toBeDefined();

      const idleErr = new Error('terminating connection due to administrator command');
      expect(() => capturedPool!.emit('error', idleErr)).not.toThrow();
      expect(
        alerts.some(
          (a) =>
            a.message.includes('Unexpected error on idle pool client') && a.error === idleErr
        )
      ).toBe(true);
    } finally {
      onSpy.mockRestore();
    }
  });

  it('attaches and detaches error listener on externally provided pg.Pool', async () => {
    const alerts: Array<{ message: string; error?: unknown }> = [];
    const externalPool = new EventEmitter() as EventEmitter & {
      query: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    externalPool.query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    externalPool.end = vi.fn(async () => {});

    const db = new Database({
      pool: externalPool as unknown as Pool,
      onAlert: (message, error) => alerts.push({ message, error }),
    });

    await db.init();
    expect(externalPool.listenerCount('error')).toBe(1);

    const extErr = new Error('external pool idle disconnect');
    expect(() => externalPool.emit('error', extErr)).not.toThrow();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].error).toBe(extErr);

    await db.close();
    expect(externalPool.listenerCount('error')).toBe(0);
    expect(externalPool.end).not.toHaveBeenCalled();

    // Also verifies listener is detached if init() fails on external pool
    const failingPool = new EventEmitter() as EventEmitter & {
      query: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
    };
    failingPool.query = vi.fn(async () => {
      throw new Error('probe failed');
    });
    failingPool.end = vi.fn(async () => {});

    const failDb = new Database({
      pool: failingPool as unknown as Pool,
      onAlert: () => {},
    });
    await expect(failDb.init()).rejects.toThrow(/FATAL: Failed to initialize PostgreSQL/);
    expect(failingPool.listenerCount('error')).toBe(0);
    expect(failingPool.end).not.toHaveBeenCalled();
  });

  it('enforces pure session resource lifecycle, activeTaskId CAS, sandbox CAS, and terminal DESTROYED lock', async () => {
    const { sessions } = await createTestDatabase();

    const s1 = await sessions.insert({
      id: 'sess_1',
      repoUrl: 'https://github.com/acme/demo',
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(s1.status).toBe('CREATING');
    expect(s1.sandboxId).toBeNull();
    expect(s1.activeTaskId).toBeNull();
    expect(typeof s1.createdAt).toBe('number');

    // Cannot claim active task while still CREATING
    expect(await sessions.claimActiveTask('sess_1', 'task_early', 1100)).toBeNull();

    // CREATING -> READY binds sandboxId
    const ready = await sessions.markReady('sess_1', 'ctr_1', 1200);
    expect(ready?.status).toBe('READY');
    expect(ready?.sandboxId).toBe('ctr_1');
    expect(ready?.repoUrl).toBe('https://github.com/acme/demo');

    // markReady cannot run twice
    expect(await sessions.markReady('sess_1', 'ctr_dup', 1250)).toBeNull();

    // activeTaskId CAS: claim once, reject concurrent claim, release only with matching taskId
    expect((await sessions.claimActiveTask('sess_1', 'task_1', 1300))?.activeTaskId).toBe('task_1');
    expect(await sessions.claimActiveTask('sess_1', 'task_2', 1310)).toBeNull();
    expect(await sessions.releaseActiveTask('sess_1', 'task_wrong', 1320)).toBeNull();
    expect((await sessions.releaseActiveTask('sess_1', 'task_1', 1330))?.activeTaskId).toBeNull();

    // Sandbox detach & rebind with strict CAS against expectedSandboxId
    expect(await sessions.detachSandbox('sess_1', 'ctr_wrong', 1850)).toBeNull();
    const detached = await sessions.detachSandbox('sess_1', 'ctr_1', 1900);
    expect(detached?.sandboxId).toBeNull();

    expect(await sessions.rebindSandbox('sess_1', 'ctr_conflict', 'ctr_1', 1920)).toBeNull();
    const rebound = await sessions.rebindSandbox('sess_1', 'ctr_2', null, 1950);
    expect(rebound?.sandboxId).toBe('ctr_2');
    expect(await sessions.rebindSandbox('sess_1', 'ctr_loser', null, 1960)).toBeNull();
    expect((await sessions.findById('sess_1'))?.sandboxId).toBe('ctr_2');
    expect((await sessions.rebindSandbox('sess_1', 'ctr_2b', 'ctr_2', 1970))?.sandboxId).toBe(
      'ctr_2b'
    );

    await sessions.touchUpdatedAt('sess_1', 2500);
    expect((await sessions.findById('sess_1'))?.updatedAt).toBe(2500);
    expect(await sessions.findById('missing')).toBeNull();

    await sessions.insert({
      id: 'sess_2',
      createdAt: 2000,
      updatedAt: 2000,
    });
    expect((await sessions.listRecent()).map((s) => s.id)).toEqual(['sess_1', 'sess_2']);

    // Terminal DESTROYED clears sandboxId and activeTaskId and blocks all subsequent mutations
    await sessions.claimActiveTask('sess_1', 'task_before_destroy', 2900);
    const destroyed = await sessions.markDestroyed('sess_1', 3000);
    expect(destroyed?.status).toBe('DESTROYED');
    expect(destroyed?.sandboxId).toBeNull();
    expect(destroyed?.activeTaskId).toBeNull();

    expect(await sessions.claimActiveTask('sess_1', 'task_after', 3100)).toBeNull();
    expect(await sessions.releaseActiveTask('sess_1', 'task_before_destroy', 3100)).toBeNull();
    expect(await sessions.rebindSandbox('sess_1', 'ctr_3', null, 3100)).toBeNull();
    expect(await sessions.detachSandbox('sess_1', 'ctr_2b', 3100)).toBeNull();
    expect(await sessions.markDestroyed('sess_1', 3100)).toBeNull();
    await sessions.touchUpdatedAt('sess_1', 9999);

    const finalState = await sessions.findById('sess_1');
    expect(finalState?.status).toBe('DESTROYED');
    expect(finalState?.sandboxId).toBeNull();
    expect(finalState?.activeTaskId).toBeNull();
    expect(finalState?.updatedAt).toBe(3000);
  });

  it('enforces single active task per session and generic Task -> TaskNode waiting/resume/cancel guards', async () => {
    const { sessions, tasks, taskNodes } = await createTestDatabase();
    await sessions.insert({ id: 'sess_wf', createdAt: 1000, updatedAt: 1000 });
    await sessions.markReady('sess_wf', 'ctr_wf', 1050);

    // 1. Task 1 with APPROVAL node
    const t1 = await tasks.insert({ id: 'task_1', sessionId: 'sess_wf', createdAt: 1100 });
    expect(t1.status).toBe('RUNNING');
    expect((await tasks.findActiveBySession('sess_wf'))?.id).toBe('task_1');

    // Partial unique index prevents a second active (RUNNING/WAITING) task in the same session
    await expect(
      tasks.insert({ id: 'task_dup', sessionId: 'sess_wf', createdAt: 1150 })
    ).rejects.toThrow();

    // Cannot enter WAITING referencing a missing or RUNNING node
    const runningNode = await taskNodes.insertIgnoreConflict({
      id: 'node_agent_1',
      taskId: 'task_1',
      sessionId: 'sess_wf',
      type: 'AGENT_TURN',
      status: 'RUNNING',
      input: { prompt: 'fix tests' },
      createdAt: 1200,
    });
    expect(runningNode?.status).toBe('RUNNING');
    expect(await tasks.enterWaiting('task_1', 'node_agent_1', 1210)).toBeNull();
    expect(await tasks.enterWaiting('task_1', 'node_missing', 1210)).toBeNull();

    // Resolving a RUNNING node returns not_waiting
    const notWaitingRes = await taskNodes.resolveWaiting('sess_wf', 'node_agent_1', 'SUCCEEDED');
    expect(notWaitingRes.status).toBe('not_waiting');

    await taskNodes.completeRunning('node_agent_1', 'SUCCEEDED', {
      output: { summary: 'needs push' },
      resolvedAt: 1250,
    });

    const approvalNode = await taskNodes.insertIgnoreConflict({
      id: 'node_apr_1',
      taskId: 'task_1',
      sessionId: 'sess_wf',
      parentNodeId: 'node_agent_1',
      type: 'APPROVAL',
      status: 'WAITING',
      input: {
        toolCallId: 'tc_1',
        toolName: 'bash',
        toolArgs: { command: 'git push' },
        commandOrArgs: 'git push',
        riskLevel: 'HIGH',
        ruleId: 'bash_git_push',
        reason: 'push requires approval',
      },
      createdAt: 1300,
    });
    expect(approvalNode?.status).toBe('WAITING');

    const waitingTask = await tasks.enterWaiting('task_1', 'node_apr_1', 1350);
    expect(waitingTask?.status).toBe('WAITING');
    expect(waitingTask?.currentNodeId).toBe('node_apr_1');

    // While node_apr_1 is WAITING, task cannot complete, fail, cancel, or resume
    expect(await tasks.markCompleted('task_1', 1400)).toBeNull();
    expect(await tasks.markFailed('task_1', 'boom', 1400)).toBeNull();
    expect(await tasks.markCancelled('task_1', 'cancel', 1400)).toBeNull();
    expect(await tasks.resumeRunning('task_1', 'node_apr_1', 1400)).toBeNull();

    // Resolve WAITING node (session-scoped + idempotent conflict check)
    expect(await taskNodes.resolveWaiting('sess_other', 'node_apr_1', 'SUCCEEDED')).toEqual({
      status: 'not_found',
    });
    expect(await taskNodes.resolveWaiting('sess_wf', 'node_missing', 'SUCCEEDED')).toEqual({
      status: 'not_found',
    });

    const resolved1 = await taskNodes.resolveWaiting(
      'sess_wf',
      'node_apr_1',
      'SUCCEEDED',
      { output: { decision: 'APPROVE', decisionReason: 'LGTM' }, reason: 'LGTM', resolvedAt: 1500 }
    );
    expect(resolved1.status).toBe('resolved');
    if (resolved1.status === 'resolved') {
      expect(resolved1.record.status).toBe('SUCCEEDED');
      expect(resolved1.record.resolvedAt).toBe(1500);
    }

    const resolved2 = await taskNodes.resolveWaiting('sess_wf', 'node_apr_1', 'REJECTED');
    expect(resolved2.status).toBe('already_resolved');

    // Wrong currentNodeId cannot resume; matching nodeId resumes and completes cleanly
    expect(await tasks.resumeRunning('task_1', 'node_other', 1550)).toBeNull();
    expect((await tasks.resumeRunning('task_1', 'node_apr_1', 1600))?.status).toBe('RUNNING');
    expect((await tasks.markCompleted('task_1', 1700))?.status).toBe('COMPLETED');
    expect(await tasks.findActiveBySession('sess_wf')).toBeNull();

    // 2. Task 2 with CIRCUIT_BREAKER node reuses the exact same generic guards & cancellation flow
    const t2 = await tasks.insert({ id: 'task_2', sessionId: 'sess_wf', createdAt: 2000 });
    await taskNodes.insertIgnoreConflict({
      id: 'node_cb_1',
      taskId: t2.id,
      sessionId: 'sess_wf',
      type: 'CIRCUIT_BREAKER',
      status: 'WAITING',
      input: {
        consecutiveFailures: 5,
        maxConsecutiveFailures: 5,
        command: 'pytest -q',
        output: 'AssertionError',
      },
      createdAt: 2100,
    });
    await tasks.enterWaiting(t2.id, 'node_cb_1', 2150);
    expect(await taskNodes.listBySessionAndStatus('sess_wf', 'WAITING')).toHaveLength(1);

    const cancelledNodes = await taskNodes.cancelAllWaitingByTask(
      t2.id,
      'User aborted circuit breaker',
      2200
    );
    expect(cancelledNodes).toHaveLength(1);
    expect(cancelledNodes[0].status).toBe('CANCELLED');

    const cancelledTask = await tasks.markCancelled(t2.id, 'User aborted circuit breaker', 2250);
    expect(cancelledTask?.status).toBe('CANCELLED');
    expect(cancelledTask?.completedAt).toBe(2250);
    expect((await tasks.listBySession('sess_wf')).map((t) => t.id)).toEqual(['task_1', 'task_2']);
  });

  it('orders messages by BIGSERIAL seq and ignores duplicate IDs on conflict', async () => {
    const { sessions, messages } = await createTestDatabase();
    await sessions.insert({ id: 'sess_msg', createdAt: 1000, updatedAt: 1000 });

    const m1 = await messages.insertIgnoreConflict({
      id: 'msg_z',
      sessionId: 'sess_msg',
      role: 'user',
      content: 'first',
      createdAt: 5000,
    });
    expect(m1).toEqual({
      id: 'msg_z',
      sessionId: 'sess_msg',
      parentId: null,
      role: 'user',
      content: 'first',
      createdAt: 5000,
    });

    const dup = await messages.insertIgnoreConflict({
      id: 'msg_z',
      sessionId: 'sess_msg',
      role: 'user',
      content: 'duplicate overwrite attempt',
      createdAt: 6000,
    });
    expect(dup).toBeNull();
    expect((await messages.findById('msg_z'))?.content).toBe('first');

    await messages.insertIgnoreConflict({
      id: 'msg_a',
      sessionId: 'sess_msg',
      parentId: 'msg_z',
      role: 'assistant',
      content: 'second',
      createdAt: 5000,
    });
    await messages.insertIgnoreConflict({
      id: 'msg_m',
      sessionId: 'sess_msg',
      parentId: 'msg_a',
      role: 'user',
      content: 'third',
      createdAt: 5000,
    });

    const list = await messages.listBySession('sess_msg');
    expect(list.map((m) => m.id)).toEqual(['msg_z', 'msg_a', 'msg_m']);
    expect(await messages.findLatestIdBySession('sess_msg')).toBe('msg_m');
    expect(await messages.findLatestIdBySession('missing')).toBeNull();
  });

  it('stores context entries with insertIgnoreConflict, numeric seq, and fromSeq range scans', async () => {
    const { sessions, contextEntries } = await createTestDatabase();
    await sessions.insert({ id: 'sess_ctx', createdAt: 1000, updatedAt: 1000 });

    const e1 = await contextEntries.insertIgnoreConflict({
      sessionId: 'sess_ctx',
      entryId: 'ent_1',
      parentEntryId: null,
      entryType: 'message',
      payload: { role: 'user', text: 'hello' },
      createdAt: 1100,
    });
    expect(e1).not.toBeNull();
    expect(typeof e1?.seq).toBe('number');
    expect(typeof e1?.createdAt).toBe('number');

    const dup = await contextEntries.insertIgnoreConflict({
      sessionId: 'sess_ctx',
      entryId: 'ent_1',
      parentEntryId: null,
      entryType: 'message',
      payload: { role: 'user', text: 'overwritten' },
      createdAt: 1200,
    });
    expect(dup).toBeNull();
    expect((await contextEntries.findByEntryId('sess_ctx', 'ent_1'))?.payload).toEqual({
      role: 'user',
      text: 'hello',
    });

    const e2 = await contextEntries.insertIgnoreConflict({
      sessionId: 'sess_ctx',
      entryId: 'ent_2',
      parentEntryId: 'ent_1',
      entryType: 'compaction',
      payload: { summary: 's1', firstKeptEntryId: 'ent_1' },
      createdAt: 1300,
    });
    const e3 = await contextEntries.insertIgnoreConflict({
      sessionId: 'sess_ctx',
      entryId: 'ent_3',
      parentEntryId: 'ent_2',
      entryType: 'message',
      payload: { role: 'assistant', text: 'done' },
      createdAt: 1400,
    });

    expect((await contextEntries.listBySession('sess_ctx')).map((e) => e.entryId)).toEqual([
      'ent_1',
      'ent_2',
      'ent_3',
    ]);
    expect(
      (await contextEntries.listBySessionFromSeq('sess_ctx', e2!.seq)).map((e) => e.entryId)
    ).toEqual(['ent_2', 'ent_3']);
    expect(e3!.seq).toBeGreaterThan(e2!.seq);
  });

  it('persists task nodes idempotently and distinguishes resolveWaiting outcomes', async () => {
    const { sessions, tasks, taskNodes } = await createTestDatabase();
    await sessions.insert({ id: 'sess_nd', createdAt: 1000, updatedAt: 1000 });
    await tasks.insert({ id: 'task_nd', sessionId: 'sess_nd', createdAt: 1000 });

    const created = await taskNodes.insertIgnoreConflict({
      id: 'node_1',
      taskId: 'task_nd',
      sessionId: 'sess_nd',
      type: 'APPROVAL',
      status: 'WAITING',
      input: {
        toolCallId: 'tc_1',
        toolName: 'mcp__github__create_pull_request',
        toolArgs: { title: 'Fix bug', head: 'fix', base: 'main' },
        commandOrArgs: '{"title":"Fix bug"}',
        riskLevel: 'HIGH',
        ruleId: 'github_mcp_write',
        reason: 'PR creation requires approval',
      },
      createdAt: 2000,
    });
    expect(created?.status).toBe('WAITING');

    const dup = await taskNodes.insertIgnoreConflict({
      id: 'node_1',
      taskId: 'task_nd',
      sessionId: 'sess_nd',
      type: 'AGENT_TURN',
      status: 'RUNNING',
      input: {},
      createdAt: 2100,
    });
    expect(dup).toBeNull();
    expect(await taskNodes.listWaitingByTask('task_nd')).toHaveLength(1);

    const claim1 = await taskNodes.resolveWaiting('sess_nd', 'node_1', 'SUCCEEDED', {
      output: { decision: 'APPROVE', decisionReason: 'LGTM' },
      reason: 'LGTM',
      resolvedAt: 2200,
    });
    expect(claim1.status).toBe('resolved');
    if (claim1.status === 'resolved') {
      expect(claim1.record.status).toBe('SUCCEEDED');
      expect(claim1.record.reason).toBe('LGTM');
      expect(claim1.record.resolvedAt).toBe(2200);
    }

    const claim2 = await taskNodes.resolveWaiting('sess_nd', 'node_1', 'REJECTED', {
      reason: 'Too late',
      resolvedAt: 2300,
    });
    expect(claim2.status).toBe('already_resolved');
    if (claim2.status === 'already_resolved') {
      expect(claim2.record.status).toBe('SUCCEEDED');
    }

    expect(await taskNodes.resolveWaiting('sess_nd', 'node_missing', 'SUCCEEDED')).toEqual({
      status: 'not_found',
    });
    expect(await taskNodes.resolveWaiting('sess_other', 'node_1', 'SUCCEEDED')).toEqual({
      status: 'not_found',
    });

    expect((await taskNodes.findById('node_1'))?.status).toBe('SUCCEEDED');
    expect(await taskNodes.listByTask('task_nd')).toHaveLength(1);
    expect(await taskNodes.listWaitingByTask('task_nd')).toHaveLength(0);
  });

  it('upserts real BYTEA workspace snapshots as Buffer and preserves createdAt', async () => {
    const { sessions, snapshots } = await createTestDatabase();
    await sessions.insert({ id: 'sess_snap', createdAt: 1000, updatedAt: 1000 });

    const buf1 = Buffer.from('mock-tar-archive-v1');
    const saved1 = await snapshots.upsert({
      sessionId: 'sess_snap',
      archiveBytes: buf1,
      createdAt: 2000,
      updatedAt: 2000,
    });
    expect(Buffer.isBuffer(saved1.archiveBytes)).toBe(true);
    expect(saved1.archiveBytes.equals(buf1)).toBe(true);
    expect(saved1.sizeBytes).toBe(buf1.length);

    const buf2 = Buffer.from('mock-tar-archive-version-2');
    const saved2 = await snapshots.upsert({
      sessionId: 'sess_snap',
      archiveBytes: buf2,
      createdAt: 3000,
      updatedAt: 3500,
    });
    expect(saved2.createdAt).toBe(2000);
    expect(saved2.updatedAt).toBe(3500);
    expect(saved2.sizeBytes).toBe(buf2.length);

    const loaded = await snapshots.findBySessionId('sess_snap');
    expect(Buffer.isBuffer(loaded?.archiveBytes)).toBe(true);
    expect(loaded?.archiveBytes.equals(buf2)).toBe(true);

    await snapshots.deleteBySessionId('sess_snap');
    expect(await snapshots.findBySessionId('sess_snap')).toBeNull();
  });

  it('commits and rolls back multi-table writes atomically via Database.transaction()', async () => {
    const { db, sessions, tasks, taskNodes, messages, contextEntries, snapshots } =
      await createTestDatabase();
    await sessions.insert({ id: 'sess_tx', createdAt: 1000, updatedAt: 1000 });
    await sessions.markReady('sess_tx', 'ctr_tx', 1000);
    await sessions.claimActiveTask('sess_tx', 'task_tx', 1000);
    await tasks.insert({ id: 'task_tx', sessionId: 'sess_tx', createdAt: 1000 });

    await expect(
      db.transaction(async (tx) => {
        await contextEntries.insertIgnoreConflict(
          {
            sessionId: 'sess_tx',
            entryId: 'ent_rb',
            entryType: 'message',
            payload: { ok: false },
            createdAt: 2000,
          },
          tx
        );
        await messages.insertIgnoreConflict(
          {
            id: 'msg_rb',
            sessionId: 'sess_tx',
            role: 'assistant',
            content: 'should roll back',
            createdAt: 2000,
          },
          tx
        );
        await taskNodes.insertIgnoreConflict(
          {
            id: 'node_rb',
            taskId: 'task_tx',
            sessionId: 'sess_tx',
            type: 'APPROVAL',
            status: 'WAITING',
            input: {
              toolCallId: 'tc_rb',
              toolName: 'bash',
              toolArgs: { command: 'rm -rf /tmp/x' },
              commandOrArgs: 'rm -rf /tmp/x',
              riskLevel: 'HIGH',
              ruleId: 'bash_destructive_rm',
              reason: 'danger',
            },
            createdAt: 2000,
          },
          tx
        );
        await snapshots.upsert(
          {
            sessionId: 'sess_tx',
            archiveBytes: Buffer.from('rolled-back'),
            createdAt: 2000,
            updatedAt: 2000,
          },
          tx
        );
        await tasks.enterWaiting('task_tx', 'node_rb', 2000, tx);

        throw new Error('simulated mid-transaction failure');
      })
    ).rejects.toThrow('simulated mid-transaction failure');

    expect(await contextEntries.listBySession('sess_tx')).toEqual([]);
    expect(await messages.listBySession('sess_tx')).toEqual([]);
    expect(await taskNodes.listByTask('task_tx')).toEqual([]);
    expect(await snapshots.findBySessionId('sess_tx')).toBeNull();
    expect((await tasks.findById('task_tx'))?.status).toBe('RUNNING');

    await db.transaction(async (tx) => {
      await contextEntries.insertIgnoreConflict(
        {
          sessionId: 'sess_tx',
          entryId: 'ent_ok',
          entryType: 'message',
          payload: { ok: true },
          createdAt: 3000,
        },
        tx
      );
      await messages.insertIgnoreConflict(
        {
          id: 'msg_ok',
          sessionId: 'sess_tx',
          role: 'assistant',
          content: 'committed',
          createdAt: 3000,
        },
        tx
      );
      await taskNodes.insertIgnoreConflict(
        {
          id: 'node_ok',
          taskId: 'task_tx',
          sessionId: 'sess_tx',
          type: 'APPROVAL',
          status: 'WAITING',
          input: {
            toolCallId: 'tc_ok',
            toolName: 'bash',
            toolArgs: { command: 'git push' },
            commandOrArgs: 'git push',
            riskLevel: 'HIGH',
            ruleId: 'bash_git_push',
            reason: 'network mutation',
          },
          createdAt: 3000,
        },
        tx
      );
      await snapshots.upsert(
        {
          sessionId: 'sess_tx',
          archiveBytes: Buffer.from('committed-snapshot'),
          createdAt: 3000,
          updatedAt: 3000,
        },
        tx
      );
      await tasks.enterWaiting('task_tx', 'node_ok', 3000, tx);
    });

    expect((await contextEntries.listBySession('sess_tx')).map((e) => e.entryId)).toEqual([
      'ent_ok',
    ]);
    expect((await messages.listBySession('sess_tx')).map((m) => m.id)).toEqual(['msg_ok']);
    expect((await taskNodes.findById('node_ok'))?.status).toBe('WAITING');
    expect((await snapshots.findBySessionId('sess_tx'))?.archiveBytes.toString()).toBe(
      'committed-snapshot'
    );
    const committedTask = await tasks.findById('task_tx');
    expect(committedTask?.status).toBe('WAITING');
    expect(committedTask?.currentNodeId).toBe('node_ok');
    expect(committedTask?.updatedAt).toBe(3000);
  });

  it('enforces single ACTIVE sandbox per session, monotonic lastActiveAt, two-phase RECLAIMING -> DESTROYED, and idle queries', async () => {
    const { sessions, sandboxes, tasks, taskNodes } = await createTestDatabase();

    const baseTs = 1_700_000_000_000;
    await sessions.insert({ id: 'sess_sb_idle', createdAt: baseTs, updatedAt: baseTs });
    await sessions.markReady('sess_sb_idle', 'ctr_idle', baseTs);
    await sessions.insert({ id: 'sess_sb_run', createdAt: baseTs, updatedAt: baseTs });
    await sessions.markReady('sess_sb_run', 'ctr_run', baseTs);
    await sessions.insert({ id: 'sess_sb_wait', createdAt: baseTs, updatedAt: baseTs });
    await sessions.markReady('sess_sb_wait', 'ctr_wait', baseTs);
    await sessions.insert({ id: 'sess_sb_creating', createdAt: baseTs, updatedAt: baseTs });

    const sbIdle = await sandboxes.insertActive({
      id: 'ctr_idle',
      sessionId: 'sess_sb_idle',
      lastActiveAt: baseTs,
      createdAt: baseTs,
      updatedAt: baseTs,
    });
    expect(sbIdle.status).toBe('ACTIVE');
    expect(sbIdle.lastActiveAt).toBe(baseTs);
    expect(sbIdle.destroyedAt).toBeNull();

    // Partial unique index forbids a second ACTIVE sandbox on the same session
    await expect(
      sandboxes.insertActive({
        id: 'ctr_idle_dup',
        sessionId: 'sess_sb_idle',
        createdAt: baseTs + 10,
      })
    ).rejects.toThrow();

    // Monotonic lastActiveAt handles 13-digit BIGINT epoch ms and ignores older timestamps
    const touched = await sandboxes.touchLastActive('ctr_idle', baseTs + 5_000);
    expect(touched?.lastActiveAt).toBe(baseTs + 5_000);
    const notRolledBack = await sandboxes.touchLastActive('ctr_idle', baseTs + 1_000);
    expect(notRolledBack?.lastActiveAt).toBe(baseTs + 5_000);
    // sessions.updatedAt is completely untouched
    expect((await sessions.findById('sess_sb_idle'))?.updatedAt).toBe(baseTs);

    // markDestroyed refuses skipping RECLAIMING
    expect(await sandboxes.markDestroyed('ctr_idle', baseTs + 6_000)).toBeNull();

    // Active RUNNING task excludes session from listIdleActive; WAITING task stays eligible; CREATING excluded
    await sandboxes.insertActive({
      id: 'ctr_run',
      sessionId: 'sess_sb_run',
      lastActiveAt: baseTs,
      createdAt: baseTs,
    });
    await tasks.insert({ id: 'task_sb_run', sessionId: 'sess_sb_run', createdAt: baseTs });

    await sandboxes.insertActive({
      id: 'ctr_wait',
      sessionId: 'sess_sb_wait',
      lastActiveAt: baseTs + 1_000,
      createdAt: baseTs,
    });
    await tasks.insert({ id: 'task_sb_wait', sessionId: 'sess_sb_wait', createdAt: baseTs });
    await taskNodes.insertIgnoreConflict({
      id: 'node_sb_wait',
      taskId: 'task_sb_wait',
      sessionId: 'sess_sb_wait',
      type: 'APPROVAL',
      status: 'WAITING',
      input: { toolCallId: 'tc_1' },
      createdAt: baseTs,
    });
    await tasks.enterWaiting('task_sb_wait', 'node_sb_wait', baseTs + 500);

    await sandboxes.insertActive({
      id: 'ctr_creating',
      sessionId: 'sess_sb_creating',
      lastActiveAt: baseTs,
      createdAt: baseTs,
    });

    const idleAt4k = await sandboxes.listIdleActive(baseTs + 4_000);
    expect(idleAt4k.map((s) => s.id)).toEqual(['ctr_wait']);

    const idleAt6k = await sandboxes.listIdleActive(baseTs + 6_000);
    expect(idleAt6k.map((s) => s.id)).toEqual(['ctr_wait', 'ctr_idle']);

    // ACTIVE -> RECLAIMING frees the unique ACTIVE slot so replacement container can coexist
    const reclaiming = await sandboxes.markReclaiming('ctr_idle', baseTs + 10_000);
    expect(reclaiming?.status).toBe('RECLAIMING');
    expect(await sandboxes.markReclaiming('ctr_idle', baseTs + 10_500)).toBeNull();

    const replacement = await sandboxes.insertActive({
      id: 'ctr_idle_v2',
      sessionId: 'sess_sb_idle',
      lastActiveAt: baseTs + 11_000,
      createdAt: baseTs + 11_000,
    });
    expect((await sandboxes.findActiveBySession('sess_sb_idle'))?.id).toBe(replacement.id);
    expect((await sandboxes.listReclaiming()).map((s) => s.id)).toEqual(['ctr_idle']);

    // RECLAIMING -> DESTROYED is strict & idempotent
    const destroyed = await sandboxes.markDestroyed('ctr_idle', baseTs + 12_000);
    expect(destroyed?.status).toBe('DESTROYED');
    expect(destroyed?.destroyedAt).toBe(baseTs + 12_000);
    expect(await sandboxes.markDestroyed('ctr_idle', baseTs + 13_000)).toBeNull();
    expect(await sandboxes.listReclaiming()).toEqual([]);
  });
});

describe('RedisConnection', () => {
  it('alerts and fails fatally on startup when REDIS_URL is empty or ping fails', async () => {
    const emptyAlerts: string[] = [];
    const emptyRedis = new RedisConnection({
      redisUrl: '',
      onAlert: (msg) => emptyAlerts.push(msg),
    });
    await expect(emptyRedis.init()).rejects.toThrow(/FATAL: REDIS_URL is required/);
    expect(emptyAlerts[0]).toContain('[ALERT][Redis]');

    const pingAlerts: string[] = [];
    const failingCmd = {
      ping: vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    } as unknown as RedisCommandClientLike;

    const failingRedis = new RedisConnection({
      redisClient: failingCmd,
      onAlert: (msg) => pingAlerts.push(msg),
    });
    await expect(failingRedis.init()).rejects.toThrow(/FATAL: Failed to connect to Redis/);
    expect(pingAlerts[0]).toContain('[ALERT][Redis]');
  });

  it('keeps init() idempotent (sequential and concurrent) and aborts cleanly if closed mid-init', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({
      redisClient: cmdClient,
      subscriberClient: subClient,
    });
    await Promise.all([redis.init(), redis.init()]);
    await redis.init();

    expect(cmdClient.ping).toHaveBeenCalledTimes(1);
    expect(redis.isInitialized).toBe(true);
    await redis.close();
    expect(redis.isInitialized).toBe(false);

    // close() while ping() is in-flight prevents leaked initialized state
    let resolvePing!: (val: string) => void;
    const racingCmd = {
      ping: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolvePing = resolve;
          })
      ),
      quit: vi.fn(async () => 'OK'),
      disconnect: vi.fn(),
    } as unknown as RedisCommandClientLike;

    const racingRedis = new RedisConnection({ redisClient: racingCmd });
    const initPromise = racingRedis.init();
    await racingRedis.close();
    resolvePing('PONG');
    await expect(initPromise).rejects.toThrow(/closed during initialization/);
    expect(racingRedis.isInitialized).toBe(false);
  });
});

describe('EventCacheStore (Redis Streams + Exact Pub/Sub)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('maintains 500-event Redis Stream window via XADD MAXLEN ~ and Last-Event-ID XRANGE replay', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({
      redisClient: cmdClient,
      subscriberClient: subClient,
      keyPrefix: 'testcp',
    });
    await redis.init();
    const stream = new EventCacheStore(redis);

    for (let i = 1; i <= 520; i++) {
      const ev = await stream.appendEvent('s1', 'text_delta', { delta: `c${i}` }, 10_000 + i);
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

    const retained = await stream.getEventsSince('s1', 0);
    expect(retained).toHaveLength(500);
    expect(retained[0].eventId).toBe(21);
    expect(retained[499].eventId).toBe(520);

    const delta = await stream.getEventsSince('s1', 518);
    expect(delta.map((e) => e.eventId)).toEqual([519, 520]);

    await stream.clearSession('s1');
    expect(await stream.getEventsSince('s1', 0)).toEqual([]);
    await redis.close();
  });

  it('reference-counts exact SUBSCRIBE/UNSUBSCRIBE and tears down channel when user moves to another replica', async () => {
    const { cmdClient, subClient, subscribedChannels } = createInProcessRedisBus();
    const redis = new RedisConnection({
      redisClient: cmdClient,
      subscriberClient: subClient,
      keyPrefix: 'cp',
    });
    await redis.init();
    const stream = new EventCacheStore(redis);

    const received1: number[] = [];
    const received2: number[] = [];

    const unsub1 = await stream.subscribeSession('sess_x', (ev) => {
      received1.push(ev.eventId);
    });
    const unsub2 = await stream.subscribeSession('sess_x', (ev) => {
      received2.push(ev.eventId);
    });

    // SUBSCRIBE called only once for 2 local tabs; single message listener bound
    expect(subClient.subscribe).toHaveBeenCalledTimes(1);
    expect(subClient.on).toHaveBeenCalledTimes(1);
    expect(subscribedChannels.has('cp:live:sess_x')).toBe(true);

    await stream.appendEvent('sess_x', 'text_delta', { delta: 'hi' });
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
    expect(stream.getSubscribedChannelCount()).toBe(0);

    await redis.close();
  });

  it('catches up via Stream without duplicates, skips Stream lookups on sequential live delivery, and fills gaps', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({
      redisClient: cmdClient,
      subscriberClient: subClient,
    });
    await redis.init();
    const stream = new EventCacheStore(redis);

    await stream.appendEvent('s_live', 'text_delta', { delta: '1' });
    await stream.appendEvent('s_live', 'text_delta', { delta: '2' });

    const seen: number[] = [];
    const unsub = await stream.subscribeSessionWithCatchUp('s_live', 1, (ev) => {
      seen.push(ev.eventId);
    });

    // Catch-up delivered eventId 2 (1 XRANGE call so far)
    expect(seen).toEqual([2]);
    const xrangeCallsAfterCatchup = (cmdClient.xrange as ReturnType<typeof vi.fn>).mock.calls.length;

    // Sequential live event (eventId 3) -> 0 Stream XRANGE lookups!
    await stream.appendEvent('s_live', 'text_delta', { delta: '3' });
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
    await stream.appendEvent('s_live', 'text_delta', { delta: '5' });

    // Wait async queue flush
    await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([2, 3, 4, 5]);
    expect((cmdClient.xrange as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      xrangeCallsAfterCatchup + 1
    );

    await unsub();
    await redis.close();
  });

  it('rolls back local listener state on subscribe failure and keeps catch-up ordering & queue error recovery', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const alerts: string[] = [];
    const redis = new RedisConnection({
      redisClient: cmdClient,
      subscriberClient: subClient,
      onAlert: (msg) => alerts.push(msg),
    });
    await redis.init();
    const stream = new EventCacheStore(redis);

    // 1. subscribeSession rolls back channelListeners on failure so subsequent retry succeeds
    const origSub = subClient.subscribe as ReturnType<typeof vi.fn>;
    origSub.mockRejectedValueOnce(new Error('subscribe failed'));
    await expect(stream.subscribeSession('s_retry', () => {})).rejects.toThrow('subscribe failed');
    expect(stream.getSubscribedChannelCount()).toBe(0);

    const unsubRetry = await stream.subscribeSession('s_retry', () => {});
    expect(stream.getSubscribedChannelCount()).toBe(1);
    await unsubRetry();

    // 2. Live event arriving while buffered events drain must NOT overtake buffered events
    await stream.appendEvent('s_order', 'text_delta', { delta: '1' });
    let releaseFirstBuffered!: () => void;
    const firstBufferedGate = new Promise<void>((resolve) => {
      releaseFirstBuffered = resolve;
    });

    const origXrange = cmdClient.xrange as ReturnType<typeof vi.fn>;
    origXrange.mockImplementationOnce(async () => {
      // Simulate event 2 arriving via Pub/Sub while catch-up is still in progress
      await stream.appendEvent('s_order', 'text_delta', { delta: '2' });
      return [
        [
          '1-0',
          [
            'data',
            JSON.stringify({
              eventId: 1,
              sessionId: 's_order',
              timestamp: 100,
              type: 'text_delta',
              payload: { delta: '1' },
            }),
          ],
        ],
      ];
    });

    const delivered: number[] = [];
    const catchUpPromise = stream.subscribeSessionWithCatchUp('s_order', 0, async (ev) => {
      if (ev.eventId === 2 && delivered.length === 1) {
        // Pause during buffered event 2 while live event 3 arrives
        await firstBufferedGate;
      }
      delivered.push(ev.eventId);
    });

    await new Promise((r) => setTimeout(r, 10));
    await stream.appendEvent('s_order', 'text_delta', { delta: '3' });
    releaseFirstBuffered();

    const unsubOrder = await catchUpPromise;
    await new Promise((r) => setTimeout(r, 10));
    expect(delivered).toEqual([1, 2, 3]);
    await unsubOrder();

    // 3. Throwing listener on event N does not poison queue for event N+1
    const recovered: number[] = [];
    const unsubQueue = await stream.subscribeSessionWithCatchUp('s_queue', 0, (ev) => {
      if (ev.eventId === 1) {
        throw new Error('transient downstream error');
      }
      recovered.push(ev.eventId);
    });

    await stream.appendEvent('s_queue', 'text_delta', { delta: 'bad' });
    await stream.appendEvent('s_queue', 'text_delta', { delta: 'good' });
    await new Promise((r) => setTimeout(r, 10));

    expect(recovered).toEqual([2]);
    expect(alerts.some((a) => a.includes('SSE listener error'))).toBe(true);

    await unsubQueue();
    await redis.close();
  });
});

describe('SessionLockManager (redlock-universal)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('enforces exclusive session lock via withSessionLock, supports contention & re-acquisition after release/throw', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({ redisClient: cmdClient, subscriberClient: subClient });
    await redis.init();
    const locks = new SessionLockManager(redis);

    let gateResolve!: () => void;
    const gate = new Promise<void>((resolve) => {
      gateResolve = resolve;
    });

    const firstRun = locks.withSessionLock('sess_1', async (signal) => {
      expect(signal.aborted).toBe(false);
      // Competing replica gets { acquired: false } fail-fast
      const contender = await locks.withSessionLock('sess_1', async () => 'should-not-run');
      expect(contender).toEqual({ acquired: false });
      gateResolve();
      return 'first-done';
    });

    await gate;
    expect(await firstRun).toEqual({ acquired: true, value: 'first-done' });

    // Lock released even when fn throws, and next acquirer succeeds
    await expect(
      locks.withSessionLock('sess_1', async () => {
        throw new Error('turn crashed');
      })
    ).rejects.toThrow('turn crashed');

    const thirdRun = await locks.withSessionLock('sess_1', async () => 'recovered');
    expect(thirdRun).toEqual({ acquired: true, value: 'recovered' });

    await redis.close();
  });

  it('auto-extends TTL past initial expiry and aborts signal when lock ownership is lost externally', async () => {
    vi.useFakeTimers();
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({ redisClient: cmdClient, subscriberClient: subClient });
    await redis.init();
    const locks = new SessionLockManager(redis);

    // 1. Auto-extension keeps lock held past initial 5000ms TTL (extends at 80% -> 4000ms)
    let finishExt!: () => void;
    const extDone = new Promise<void>((resolve) => {
      finishExt = resolve;
    });

    let capturedSignal!: AbortSignal;
    const heldPromise = locks.withSessionLock(
      'sess_ext',
      async (signal) => {
        capturedSignal = signal;
        await extDone;
        return !signal.aborted;
      },
      { ttlMs: 5000 }
    );

    // Let lock.acquire() resolve before advancing fake timers
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4000);
    await vi.advanceTimersByTimeAsync(4000);

    expect(capturedSignal.aborted).toBe(false);
    // Competing acquirer still blocked at t=8000ms (> 5000ms initial TTL)
    expect(
      await locks.withSessionLock('sess_ext', async () => 'blocked', { ttlMs: 5000 })
    ).toEqual({ acquired: false });

    finishExt();
    expect(await heldPromise).toEqual({ acquired: true, value: true });

    // 2. External deletion (stolen/expired) causes redlock-universal extension to abort AbortSignal
    let finishLoss!: () => void;
    const lossDone = new Promise<void>((resolve) => {
      finishLoss = resolve;
    });
    let lossSignal!: AbortSignal;
    const lossPromise = locks.withSessionLock(
      'sess_loss',
      async (signal) => {
        lossSignal = signal;
        await lossDone;
        return signal.aborted;
      },
      { ttlMs: 5000 }
    );

    await vi.advanceTimersByTimeAsync(0);
    await cmdClient.del(locks.lockKey('sess_loss'));
    await vi.advanceTimersByTimeAsync(4000);

    expect(lossSignal.aborted).toBe(true);
    finishLoss();
    expect(await lossPromise).toEqual({ acquired: true, value: true });

    await redis.close();
  });

  it('surfaces Redis outages during lock acquisition rather than misclassifying them as contention', async () => {
    const { cmdClient, subClient } = createInProcessRedisBus();
    const redis = new RedisConnection({ redisClient: cmdClient, subscriberClient: subClient });
    await redis.init();
    const locks = new SessionLockManager(redis);

    const setMock = cmdClient.set as ReturnType<typeof vi.fn>;
    setMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await expect(locks.withSessionLock('sess_down', async () => 'x')).rejects.toThrow();
    await expect(locks.withSessionLock('sess_down', async () => 'ok')).resolves.toEqual({
      acquired: true,
      value: 'ok',
    });

    await redis.close();
  });
});
