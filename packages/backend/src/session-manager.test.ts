import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPiAgentRunner, type PiStreamFn } from './pi-agent-runner.js';
import {
  SandboxOwnershipMismatchError,
  SandboxSnapshotTooLargeError,
  extractWorkspaceFilesFromTar,
  packWorkspaceSnapshotToTar,
  type ExecResult,
  type HardenedDockerSandbox,
  type TerminalChunkEvent,
} from './sandbox/docker-sandbox.js';
import {
  ApprovalConflictError,
  ApprovalNotFoundError,
  CodePilotSessionManager,
  SessionBusyError,
  SessionNotFoundError,
  SessionStateError,
  TaskNodeNotFoundError,
  type SandboxFactory,
} from './session-manager.js';
import { WorkspaceSnapshotSizeLimitError } from './task-coordinator.js';
import {
  Database,
  EventCacheStore,
  RedisConnection,
  SessionLockManager,
  schema,
  type RedisCommandClientLike,
  type RedisSubscriberClientLike,
  type SseEventEnvelope,
} from './storage/index.js';

const openPgliteInstances: PGlite[] = [];

interface KvEntry {
  value: string;
  expiresAt: number | null;
}

function createInProcessRedisBus(): {
  cmdClient: RedisCommandClientLike;
  subClient: RedisSubscriberClientLike;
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
    xrange: vi.fn(async (key: string) => [...(streams.get(key) ?? [])]),
    publish: vi.fn(async (channel: string, message: string) => {
      if (!subscribedChannels.has(channel)) return 0;
      for (const listener of [...messageListeners]) {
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
        if (!entry) return [-1, -2];
        const currentTtl =
          entry.expiresAt === null ? 999_999 : Math.max(0, entry.expiresAt - Date.now());
        if (currentTtl < Number(minTtlStr)) return [0, currentTtl];
        if (entry.value === expectedValue) {
          kv.set(key, { value: entry.value, expiresAt: Date.now() + Number(newTtlStr) });
          return [1, currentTtl];
        }
        return [-1, currentTtl];
      }

      if (script.includes('PEXPIRE') || script.includes('pexpire')) {
        const [expectedToken, ttlMsArg] = scriptArgs;
        const existing = getValidKv(key);
        if (!existing || existing.value !== expectedToken) return 0;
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

  return { cmdClient, subClient };
}

interface FakeContainerRecord {
  id: string;
  sessionId: string;
  running: boolean;
  removed: boolean;
  files: Map<string, string>;
}

class FakeSandboxCluster {
  public readonly containers = new Map<string, FakeContainerRecord>();
  public readonly executedCommands: Array<{ containerId: string; command: string }> = [];
  public nextCounter = 1;
  private execHandler?: (command: string, container: FakeContainerRecord) => Promise<ExecResult>;

  public setExecHandler(
    fn: (command: string, container: FakeContainerRecord) => Promise<ExecResult>
  ): void {
    this.execHandler = fn;
  }

  public createFactory(): SandboxFactory {
    const cluster = this;
    return (opts) => {
      let boundId: string | null = null;
      let destroyed = false;

      const getContainer = (): FakeContainerRecord => {
        if (destroyed || !boundId) {
          throw new Error('Sandbox container not running');
        }
        const rec = cluster.containers.get(boundId);
        if (!rec || !rec.running) {
          throw new Error('Sandbox container not running');
        }
        return rec;
      };

      const sandbox = {
        sessionId: opts.sessionId,
        image: 'codepilot-sandbox:test',
        runtime: 'runc',
        commandTimeoutMs: 30_000,
        get id() {
          return boundId;
        },
        get isDestroyed() {
          return destroyed;
        },
        async start(initialFiles?: Record<string, string>) {
          if (destroyed) throw new Error('Cannot start destroyed sandbox');
          const id = `ctr_${cluster.nextCounter++}`;
          const files = new Map<string, string>();
          if (initialFiles) {
            for (const [k, v] of Object.entries(initialFiles)) {
              const norm = k.startsWith('/workspace/') ? k : `/workspace/${k.replace(/^\/+/, '')}`;
              files.set(norm, v);
            }
          }
          cluster.containers.set(id, {
            id,
            sessionId: opts.sessionId,
            running: true,
            removed: false,
            files,
          });
          boundId = id;
          return id;
        },
        detach() {
          boundId = null;
        },
        async attach(containerId: string) {
          const rec = cluster.containers.get(containerId);
          if (!rec || rec.removed) {
            return 'not_found' as const;
          }
          if (rec.sessionId !== opts.sessionId) {
            throw new SandboxOwnershipMismatchError(containerId, opts.sessionId, 'attach to');
          }
          if (!rec.running) {
            return 'stopped' as const;
          }
          boundId = containerId;
          return 'attached' as const;
        },
        async writeFiles(files: Record<string, string | Buffer>) {
          const rec = getContainer();
          for (const [k, v] of Object.entries(files)) {
            const norm = k.startsWith('/workspace/') ? k : `/workspace/${k.replace(/^\/+/, '')}`;
            rec.files.set(norm, typeof v === 'string' ? v : v.toString('utf8'));
          }
        },
        async writeFile(filePath: string, content: string) {
          const rec = getContainer();
          const norm = filePath.startsWith('/workspace/')
            ? filePath
            : `/workspace/${filePath.replace(/^\/+/, '')}`;
          rec.files.set(norm, content);
        },
        async readFileOrNull(filePath: string) {
          const rec = getContainer();
          const norm = filePath.startsWith('/workspace/')
            ? filePath
            : `/workspace/${filePath.replace(/^\/+/, '')}`;
          return rec.files.has(norm) ? (rec.files.get(norm) ?? null) : null;
        },
        async readFile(filePath: string) {
          const content = await sandbox.readFileOrNull(filePath);
          if (content === null) throw new Error(`Not found: ${filePath}`);
          return content;
        },
        async exportWorkspaceSnapshot(maxBytes = 20 * 1024 * 1024) {
          const rec = getContainer();
          const obj = Object.fromEntries(rec.files.entries());
          const buf = await packWorkspaceSnapshotToTar(obj);
          if (buf.length > maxBytes) {
            throw new SandboxSnapshotTooLargeError(buf.length, maxBytes);
          }
          return buf;
        },
        async exportWorkspaceSnapshotById(containerId: string, maxBytes = 20 * 1024 * 1024) {
          const rec = cluster.containers.get(containerId);
          if (!rec || rec.removed) {
            return null;
          }
          if (rec.sessionId !== opts.sessionId) {
            throw new SandboxOwnershipMismatchError(
              containerId,
              opts.sessionId,
              'export snapshot from'
            );
          }
          const obj = Object.fromEntries(rec.files.entries());
          const buf = await packWorkspaceSnapshotToTar(obj);
          if (buf.length > maxBytes) {
            throw new SandboxSnapshotTooLargeError(buf.length, maxBytes);
          }
          return buf;
        },
        async restoreWorkspaceSnapshot(tarBuffer: Buffer) {
          const rec = getContainer();
          const extracted = await extractWorkspaceFilesFromTar(tarBuffer);
          rec.files.clear();
          for (const f of extracted) {
            rec.files.set(`/workspace/${f.path}`, f.content);
          }
        },
        async exec(
          command: string,
          execOpts?: { onChunk?: (event: TerminalChunkEvent) => void }
        ): Promise<ExecResult> {
          const rec = getContainer();
          cluster.executedCommands.push({ containerId: rec.id, command });
          if (cluster.execHandler) {
            const res = await cluster.execHandler(command, rec);
            if (res.stdout) {
              opts.onTerminalChunk({ stream: 'stdout', chunk: res.stdout });
              execOpts?.onChunk?.({ stream: 'stdout', chunk: res.stdout });
            }
            return res;
          }
          const out = `ran: ${command}\n`;
          opts.onTerminalChunk({ stream: 'stdout', chunk: out });
          execOpts?.onChunk?.({ stream: 'stdout', chunk: out });
          return { exitCode: 0, stdout: out, stderr: '', timedOut: false, durationMs: 5 };
        },
        async listFiles() {
          const rec = getContainer();
          return Array.from(rec.files.entries()).map(([absPath, content]) => ({
            path: absPath.replace(/^\/workspace\//, ''),
            size: Buffer.byteLength(content, 'utf8'),
          }));
        },
        async destroy() {
          if (destroyed) return;
          destroyed = true;
          if (boundId) {
            const rec = cluster.containers.get(boundId);
            if (rec) {
              rec.running = false;
              rec.removed = true;
            }
          }
        },
        async removeById(containerId: string) {
          const rec = cluster.containers.get(containerId);
          if (!rec || rec.removed) {
            return;
          }
          if (rec.sessionId !== opts.sessionId) {
            throw new SandboxOwnershipMismatchError(containerId, opts.sessionId, 'remove');
          }
          rec.running = false;
          rec.removed = true;
          if (boundId === containerId) {
            boundId = null;
            destroyed = true;
          }
        },
      };

      return sandbox as unknown as HardenedDockerSandbox;
    };
  }
}

async function createInfra() {
  const pglite = new PGlite();
  openPgliteInstances.push(pglite);
  const drizzleDb = drizzle(pglite, { schema });
  const db = new Database({ drizzleDb });
  await db.init();

  const bus = createInProcessRedisBus();
  const redis = new RedisConnection({
    redisClient: bus.cmdClient,
    subscriberClient: bus.subClient,
    keyPrefix: 'test-cp',
  });
  await redis.init();

  const lockManager = new SessionLockManager(redis);
  const eventCache = new EventCacheStore(redis);

  return { db, redis, lockManager, eventCache };
}

function makeAssistantStream(
  model: { api: string; provider: string; id: string },
  spec: {
    text?: string;
    toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  }
) {
  const content: Array<Record<string, unknown>> = [];
  if (spec.text) content.push({ type: 'text', text: spec.text });
  if (spec.toolCalls) {
    for (const tc of spec.toolCalls) {
      content.push({ type: 'toolCall', id: tc.id, name: tc.name, arguments: tc.arguments });
    }
  }
  const stopReason = spec.toolCalls && spec.toolCalls.length > 0 ? 'toolUse' : 'stop';
  const finalMessage = {
    role: 'assistant' as const,
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };

  const events: Array<Record<string, unknown>> = [{ type: 'start', partial: { ...finalMessage, content: [] } }];
  if (spec.text) {
    events.push({
      type: 'text_delta',
      contentIndex: 0,
      delta: spec.text,
      partial: { ...finalMessage },
    });
  }
  events.push({ type: 'done', reason: stopReason, message: finalMessage });

  return {
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev;
    },
    async result() {
      return finalMessage;
    },
  };
}

describe('CodePilotSessionManager (stateless runtime orchestration)', () => {
  afterEach(async () => {
    while (openPgliteInstances.length > 0) {
      const instance = openPgliteInstances.pop();
      if (instance) {
        await instance.close();
      }
    }
  });

  it('creates sessions, streams events with Last-Event-ID catch-up, lists files, and rejects concurrent sendMessage', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    let releaseTurn!: () => void;
    const turnBlocker = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async (ctx) => {
        await ctx.onEvent('thought_delta', { delta: 'Planning...' });
        await ctx.sandbox.writeFile('hello.txt', 'updated');
        await turnBlocker;
        await ctx.onEvent('text_delta', { delta: 'Done!' });
        return { outcome: 'completed', assistantText: 'Done!' };
      },
    });

    const created = await manager.createSession({ files: { 'hello.txt': 'initial' } });
    expect(created.status).toBe('READY');
    expect(await manager.countActiveSandboxes()).toBe(1);

    // Reject empty prompt
    await expect(manager.sendMessage(created.sessionId, '   ')).rejects.toThrow(SessionStateError);

    const accepted = await manager.sendMessage(created.sessionId, 'Update hello.txt');
    expect(accepted.accepted).toBe(true);

    // Concurrent sendMessage while locked rejects immediately with 409 SessionBusyError
    await expect(manager.sendMessage(created.sessionId, 'Second prompt')).rejects.toThrow(
      SessionBusyError
    );

    const streamed: SseEventEnvelope[] = [];
    const unsubscribe = await manager.subscribeEvents(created.sessionId, 0, (ev) => {
      streamed.push(ev);
    });

    releaseTurn();
    await manager.waitForBackgroundRuns();
    await unsubscribe();

    expect(streamed.map((e) => e.type)).toEqual(['thought_delta', 'text_delta', 'done']);
    expect((await manager.getSession(created.sessionId))?.activeTaskId).toBeNull();
    expect((await manager.listMessages(created.sessionId)).map((m) => m.role)).toEqual([
      'user',
      'assistant',
    ]);

    const filesRes = await manager.getSessionFiles(created.sessionId);
    expect(filesRes.files).toEqual([
      { path: 'hello.txt', size: Buffer.byteLength('updated', 'utf8'), content: 'updated' },
    ]);

    await manager.destroySession(created.sessionId);
    expect(await manager.countActiveSandboxes()).toBe(0);
    await manager.shutdown();
  });

  it('pauses on high-risk approval, recovers workspace snapshot on a second stateless replica after container GC, executes approved tool deterministically, and completes', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    // Turn 1 (Replica A): real Pi SDK calls write (safe) + bash("git push") (high-risk)
    const replicaAStream = ((model: any) =>
      makeAssistantStream(model, {
        text: 'Writing release note and pushing.',
        toolCalls: [
          { id: 'tc_write', name: 'write', arguments: { path: 'RELEASE.md', content: 'v1.0\n' } },
          { id: 'tc_push', name: 'bash', arguments: { command: 'git push origin main' } },
        ],
      })) as unknown as PiStreamFn;

    const replicaA = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: createPiAgentRunner({
        llmBaseUrl: 'http://127.0.0.1:19999/v1',
        llmApiKey: 'test-key',
        llmModel: 'mock-model',
        generateApprovalId: () => 'appr_push_1',
        streamFn: replicaAStream,
      }),
    });

    const { sessionId, sandboxId: originalContainerId } = await replicaA.createSession({
      files: { 'README.md': '# app\n' },
    });

    const eventsA: SseEventEnvelope[] = [];
    const unsubA = await replicaA.subscribeEvents(sessionId, 0, (ev) => {
      eventsA.push(ev);
    });

    await replicaA.sendMessage(sessionId, 'Prepare release and push');
    await replicaA.waitForBackgroundRuns();
    await unsubA();

    // Verify atomic WAITING state persisted in PG and approval_required emitted
    const pendingApprovals = await replicaA.listPendingApprovals(sessionId);
    expect(pendingApprovals).toHaveLength(1);
    expect(pendingApprovals[0].id).toBe('appr_push_1');
    expect(eventsA.some((e) => e.type === 'approval_required')).toBe(true);
    expect(
      eventsA.some((e) => e.type === 'done' && e.payload.status === 'WAITING_APPROVAL')
    ).toBe(true);

    // While WAITING_APPROVAL, new sendMessage must be rejected
    await expect(replicaA.sendMessage(sessionId, 'interrupt')).rejects.toThrow(SessionBusyError);

    // Simulate 15-min idle timeout destroying the original container + Replica A shutting down (detaching)
    cluster.containers.get(originalContainerId)!.running = false;
    await replicaA.shutdown();

    // Turn 2 (Replica B): completely fresh stateless replica resumes approval
    let observedResumedMessages: unknown[] = [];
    const replicaBStream = ((model: any, context: { messages: unknown[] }) => {
      observedResumedMessages = context.messages;
      return makeAssistantStream(model, {
        text: 'Push succeeded and RELEASE.md is up to date.',
      });
    }) as unknown as PiStreamFn;

    const replicaB = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: createPiAgentRunner({
        llmBaseUrl: 'http://127.0.0.1:19999/v1',
        llmApiKey: 'test-key',
        llmModel: 'mock-model',
        streamFn: replicaBStream,
      }),
    });

    // Concurrent approval race on Replica B: one succeeds, second fails with 409
    const raceResults = await Promise.allSettled([
      replicaB.resolveApproval(sessionId, 'appr_push_1', 'APPROVE', 'Ship it'),
      replicaB.resolveApproval(sessionId, 'appr_push_1', 'REJECT', 'Hold on'),
    ]);

    const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
    const rejected = raceResults.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    await replicaB.waitForBackgroundRuns();

    // Fresh container was spun up & snapshot restored RELEASE.md from PG BYTEA
    const refreshedSession = await replicaB.getSession(sessionId);
    const activeSandbox = await replicaB.getActiveSandbox(sessionId);
    expect(refreshedSession?.activeTaskId).toBeNull();
    expect(activeSandbox?.id).not.toBe(originalContainerId);
    expect(activeSandbox?.id).toBeTruthy();

    const filesAfter = await replicaB.getSessionFiles(sessionId);
    expect(filesAfter.files.find((f) => f.path === 'RELEASE.md')?.content).toBe('v1.0\n');

    // Exact approved command executed once inside the recovered container
    expect(
      cluster.executedCommands.filter((c) => c.command === 'git push origin main')
    ).toHaveLength(1);

    // Resumed LLM call saw paired toolResult (isError=false, no WAITING_APPROVAL placeholder!)
    const toolResults = observedResumedMessages.filter(
      (m) => (m as { role?: string }).role === 'toolResult'
    ) as Array<{ toolCallId: string; isError: boolean; content: Array<{ text?: string }> }>;
    const pushResult = toolResults.find((m) => m.toolCallId === 'tc_push');
    expect(pushResult).toBeDefined();
    expect(pushResult?.isError).toBe(false);
    expect(pushResult?.content[0]?.text).toContain('git push origin main');

    // Re-submitting an already resolved approval throws ApprovalConflictError (409)
    await expect(
      replicaB.resolveApproval(sessionId, 'appr_push_1', 'APPROVE')
    ).rejects.toThrow(ApprovalConflictError);

    await replicaB.shutdown();
  });

  it('handles approval REJECT without executing the high-risk command', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    let callIndex = 0;
    const streamFn = ((model: any) => {
      callIndex += 1;
      if (callIndex === 1) {
        return makeAssistantStream(model, {
          toolCalls: [{ id: 'tc_rm', name: 'bash', arguments: { command: 'rm -rf /workspace/src' } }],
        });
      }
      return makeAssistantStream(model, {
        text: 'Understood, skipping deletion.',
      });
    }) as unknown as PiStreamFn;

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: createPiAgentRunner({
        llmBaseUrl: 'http://127.0.0.1:19999/v1',
        llmApiKey: 'test-key',
        llmModel: 'mock-model',
        generateApprovalId: () => 'appr_rm_1',
        streamFn,
      }),
    });

    const { sessionId } = await manager.createSession({ files: { 'src/a.ts': 'keep' } });
    await manager.sendMessage(sessionId, 'Clean up src');
    await manager.waitForBackgroundRuns();

    const res = await manager.resolveApproval(sessionId, 'appr_rm_1', 'REJECT', 'Keep src/');
    expect(res.status).toBe('RUNNING');
    await manager.waitForBackgroundRuns();

    expect(cluster.executedCommands).toHaveLength(0);
    expect((await manager.getSession(sessionId))?.activeTaskId).toBeNull();
    const tasks = await manager.listTasks(sessionId);
    expect(tasks[0]?.status).toBe('COMPLETED');
    await manager.shutdown();
  });

  it('handles circuit breaker pause, ABORT cancellation, and RESUME continuation', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    let runCount = 0;
    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => {
        runCount += 1;
        if (runCount === 1 || runCount === 2) {
          return {
            outcome: 'circuit_breaker',
            assistantText: '',
            circuitBreakerEvent: {
              consecutiveFailures: 5,
              maxConsecutiveFailures: 5,
              command: 'pytest -q',
              output: 'AssertionError',
            },
          };
        }
        return { outcome: 'completed', assistantText: 'All tests green!' };
      },
    });

    // Session 1: ABORT cancels the task
    const s1 = await manager.createSession();
    await manager.sendMessage(s1.sessionId, 'Fix tests');
    await manager.waitForBackgroundRuns();
    const s1Tasks = await manager.listTasks(s1.sessionId);
    expect(s1Tasks[0]?.status).toBe('WAITING');
    const cbNode1 = s1Tasks[0]!.currentNodeId!;

    const aborted = await manager.resolveCircuitBreaker(s1.sessionId, cbNode1, 'ABORT', 'Stop');
    expect(aborted.status).toBe('CANCELLED');
    await manager.waitForBackgroundRuns();
    expect((await manager.listTasks(s1.sessionId))[0]?.status).toBe('CANCELLED');
    expect((await manager.getSession(s1.sessionId))?.activeTaskId).toBeNull();

    // Session 2: RESUME continues and completes
    const s2 = await manager.createSession();
    await manager.sendMessage(s2.sessionId, 'Fix tests');
    await manager.waitForBackgroundRuns();
    const s2Tasks = await manager.listTasks(s2.sessionId);
    const cbNode2 = s2Tasks[0]!.currentNodeId!;

    const resumed = await manager.resolveCircuitBreaker(
      s2.sessionId,
      cbNode2,
      'RESUME',
      'Check fixture'
    );
    expect(resumed.status).toBe('RUNNING');
    await manager.waitForBackgroundRuns();
    expect((await manager.listTasks(s2.sessionId))[0]?.status).toBe('COMPLETED');
    expect((await manager.getSession(s2.sessionId))?.activeTaskId).toBeNull();

    await manager.shutdown();
  });

  it('recovers cleanly from turn failures and aborts in-flight turns on destroySession without corrupting state', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    let mode: 'throw' | 'hang' | 'ok' = 'throw';
    let abortObserved = false;
    let enteredHang!: () => void;
    const hangEntered = new Promise<void>((resolve) => {
      enteredHang = resolve;
    });

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async (ctx) => {
        if (mode === 'throw') {
          throw new Error('Synthetic runner failure');
        }
        if (mode === 'hang') {
          enteredHang();
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              abortObserved = true;
              resolve();
              return;
            }
            ctx.signal.addEventListener(
              'abort',
              () => {
                abortObserved = true;
                resolve();
              },
              { once: true }
            );
          });
          return { outcome: 'failed', assistantText: '', errorMessage: 'aborted' };
        }
        return { outcome: 'completed', assistantText: 'Recovered!' };
      },
    });

    const { sessionId } = await manager.createSession();

    // 1. Failing turn releases activeTaskId so next message succeeds
    await manager.sendMessage(sessionId, 'Fail once');
    await manager.waitForBackgroundRuns();
    expect((await manager.listTasks(sessionId))[0]?.status).toBe('FAILED');
    expect((await manager.getSession(sessionId))?.activeTaskId).toBeNull();

    mode = 'ok';
    await manager.sendMessage(sessionId, 'Retry now');
    await manager.waitForBackgroundRuns();
    expect((await manager.listTasks(sessionId))[1]?.status).toBe('COMPLETED');

    // 2. destroySession during an active running turn aborts signal, cancels task, and destroys container
    mode = 'hang';
    await manager.sendMessage(sessionId, 'Long running work');
    await hangEntered;

    const destroyed = await manager.destroySession(sessionId, 'User closed tab');
    expect(destroyed?.session.status).toBe('DESTROYED');
    expect(destroyed?.cancelledTask?.status).toBe('CANCELLED');
    await manager.waitForBackgroundRuns();

    expect(abortObserved).toBe(true);
    expect((await manager.getSession(sessionId))?.status).toBe('DESTROYED');
    expect((await manager.listTasks(sessionId))[2]?.status).toBe('CANCELLED');

    // Guard errors on missing/destroyed sessions and missing nodes
    await expect(manager.sendMessage('missing_sess', 'hi')).rejects.toThrow(SessionNotFoundError);
    await expect(manager.sendMessage(sessionId, 'after destroy')).rejects.toThrow(
      SessionStateError
    );
    await expect(
      manager.resolveApproval(sessionId, 'missing_appr', 'APPROVE')
    ).rejects.toThrow(ApprovalNotFoundError);
    await expect(
      manager.resolveCircuitBreaker(sessionId, 'missing_cb', 'ABORT')
    ).rejects.toThrow(TaskNodeNotFoundError);

    await manager.shutdown();
  });

  it('destroys remote containers across replicas, handles snapshot failure on approval pause without orphan nodes, and isolates throwing metrics hooks', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    // 1. Replica A creates session; Replica B destroys it and stops the remote container
    const replicaA = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });
    const replicaB = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });

    const created = await replicaA.createSession({ files: { 'a.txt': '1' } });
    expect(cluster.containers.get(created.sandboxId)?.running).toBe(true);

    const destroyedRemote = await replicaB.destroySession(created.sessionId, 'Remote delete');
    expect(destroyedRemote?.session.status).toBe('DESTROYED');
    expect(cluster.containers.get(created.sandboxId)?.running).toBe(false);

    // 2. Oversized workspace snapshot during approval pause fails turn cleanly with zero orphan APPROVAL nodes
    const smallLimitManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      maxSnapshotBytes: 8,
      sandboxFactory: cluster.createFactory(),
      metrics: {
        onApprovalResolved: () => {
          throw new Error('metrics sink unavailable');
        },
      },
      agentRunner: async ({ sandbox }) => {
        await sandbox.writeFile('big.txt', 'this file is much larger than 8 bytes');
        return {
          outcome: 'waiting_approval',
          assistantText: '',
          interceptedApproval: {
            approvalId: 'appr_oversize',
            toolCallId: 'tc_big',
            toolName: 'bash',
            toolArgs: { command: 'git push origin main' },
            commandOrArgs: 'git push origin main',
            riskLevel: 'HIGH',
            ruleId: 'bash_git_push',
            reason: 'requires approval',
          },
        };
      },
    });

    // Oversized initialFiles fails fast BEFORE starting any Docker container
    const countBeforeOversizeInit = cluster.containers.size;
    await expect(
      smallLimitManager.createSession({
        files: { 'big.txt': 'this file is much larger than 8 bytes' },
      })
    ).rejects.toThrow(WorkspaceSnapshotSizeLimitError);
    expect(cluster.containers.size).toBe(countBeforeOversizeInit);

    const bigSess = await smallLimitManager.createSession();
    await smallLimitManager.sendMessage(bigSess.sessionId, 'push');
    await smallLimitManager.waitForBackgroundRuns();

    expect((await smallLimitManager.listTasks(bigSess.sessionId))[0]?.status).toBe('FAILED');
    expect((await smallLimitManager.getSession(bigSess.sessionId))?.activeTaskId).toBeNull();
    expect(await smallLimitManager.listPendingApprovals(bigSess.sessionId)).toEqual([]);

    // 3. A throwing onApprovalResolved metrics hook must never strand a claimed approval task
    let approvalRunCount = 0;
    const throwingMetricsManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      metrics: {
        onApprovalIntercepted: () => {
          throw new Error('metrics sink down');
        },
        onApprovalResolved: () => {
          throw new Error('metrics sink down');
        },
      },
      agentRunner: createPiAgentRunner({
        llmBaseUrl: 'http://127.0.0.1:19999/v1',
        llmApiKey: 'test-key',
        llmModel: 'mock-model',
        generateApprovalId: () => 'appr_metric_1',
        streamFn: ((model: any) => {
          approvalRunCount += 1;
          if (approvalRunCount === 1) {
            return makeAssistantStream(model, {
              toolCalls: [
                { id: 'tc_m', name: 'bash', arguments: { command: 'git push origin main' } },
              ],
            });
          }
          return makeAssistantStream(model, { text: 'Completed despite metrics error.' });
        }) as unknown as PiStreamFn,
      }),
    });

    const metricSess = await throwingMetricsManager.createSession();
    await throwingMetricsManager.sendMessage(metricSess.sessionId, 'push');
    await throwingMetricsManager.waitForBackgroundRuns();
    await throwingMetricsManager.resolveApproval(metricSess.sessionId, 'appr_metric_1', 'APPROVE');
    await throwingMetricsManager.waitForBackgroundRuns();

    expect((await throwingMetricsManager.listTasks(metricSess.sessionId))[0]?.status).toBe(
      'COMPLETED'
    );
    expect((await throwingMetricsManager.getSession(metricSess.sessionId))?.activeTaskId).toBeNull();

    await replicaA.shutdown();
    await replicaB.shutdown();
    await smallLimitManager.shutdown();
    await throwingMetricsManager.shutdown();
  });

  it('prevents stale split-brain workers from writing context entries or emitting FAILED events, recovers idle-detach CAS races, and rejects new runs during shutdown', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    // 1. Simulate split-brain: worker A starts task_1, another task takes over PG ownership,
    // worker A attempts onPersistCheckpoint + failTurn -> both are fenced with zero stale writes/events.
    let workerStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      workerStarted = resolve;
    });
    let resumeStaleWorker!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      resumeStaleWorker = resolve;
    });
    let fenceError: unknown;

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async (ctx) => {
        workerStarted();
        await staleGate;
        const { SessionManager: PiSessionManager } = await import(
          '@earendil-works/pi-coding-agent'
        );
        const sm = PiSessionManager.inMemory('/workspace', { id: ctx.sessionId });
        sm.appendMessage({ role: 'user', content: 'stale branch', timestamp: Date.now() });
        try {
          await ctx.onPersistCheckpoint?.({ piSessionManager: sm, committedEntryIds: [] });
        } catch (err) {
          fenceError = err;
          throw err;
        }
        return { outcome: 'completed', assistantText: 'should not commit' };
      },
    });

    const created = await manager.createSession({ files: { 'index.ts': 'export const a = 1;' } });
    const events: SseEventEnvelope[] = [];
    const unsub = await manager.subscribeEvents(created.sessionId, 0, (ev) => {
      events.push(ev);
    });

    await manager.sendMessage(created.sessionId, 'start task 1');
    await startedPromise;

    // Destroy session while worker A is paused mid-turn
    await manager.destroySession(created.sessionId, 'Destroyed concurrently');
    const eventCountAfterDestroy = events.length;

    resumeStaleWorker();
    await manager.waitForBackgroundRuns();
    await unsub();

    expect(fenceError).toBeDefined();
    // Stale worker emitted NO session_error or done:FAILED after destroy
    expect(events.slice(eventCountAfterDestroy).some((e) => e.type === 'session_error')).toBe(false);
    expect(
      events.slice(eventCountAfterDestroy).some((e) => e.type === 'done' && e.payload.status === 'FAILED')
    ).toBe(false);

    // 2. Cold-start retries CAS against null if async idle-reclaim marked the dead sandbox RECLAIMING mid-start
    let detachTriggered = false;
    const raceManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: (opts) => {
        const inner = cluster.createFactory()(opts);
        const origStart = inner.start.bind(inner);
        inner.start = async (initialFiles?: Record<string, string>) => {
          const id = await origStart(initialFiles);
          if (!initialFiles && !detachTriggered) {
            detachTriggered = true;
            const active = await raceManager.getActiveSandbox(opts.sessionId);
            if (active) {
              const { SandboxRepository } = await import('./storage/index.js');
              await new SandboxRepository(db).markReclaiming(active.id);
            }
          }
          return id;
        };
        return inner;
      },
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });

    const raceSess = await raceManager.createSession({ files: { 'a.txt': 'ok' } });
    // Kill & remove original container so next sendMessage triggers cold start (and getSessionFiles reads PG snapshot!)
    cluster.containers.get(raceSess.sandboxId)!.running = false;
    cluster.containers.get(raceSess.sandboxId)!.removed = true;
    await raceManager.shutdown();

    // Create a fresh replica for the cold-start CAS race test
    let replicaDetachTriggered = false;
    const replicaC = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: (opts) => {
        const inner = cluster.createFactory()(opts);
        const origStart = inner.start.bind(inner);
        inner.start = async (initialFiles?: Record<string, string>) => {
          const id = await origStart(initialFiles);
          if (!initialFiles && !replicaDetachTriggered) {
            replicaDetachTriggered = true;
            const active = await replicaC.getActiveSandbox(opts.sessionId);
            if (active) {
              const { SandboxRepository } = await import('./storage/index.js');
              await new SandboxRepository(db).markReclaiming(active.id);
            }
          }
          return id;
        };
        return inner;
      },
      agentRunner: async ({ sandbox }) => ({
        outcome: 'completed',
        assistantText: `restored:${await sandbox.readFile('a.txt')}`,
      }),
    });

    // getSessionFiles is strictly read-only: serves initial files from PG snapshot WITHOUT creating a container!
    const containersBeforeReadOnly = cluster.containers.size;
    const snapOnlyFiles = await replicaC.getSessionFiles(raceSess.sessionId);
    expect(snapOnlyFiles.files.find((f) => f.path === 'a.txt')?.content).toBe('ok');
    expect(cluster.containers.size).toBe(containersBeforeReadOnly);
    expect(replicaDetachTriggered).toBe(false);

    // sendMessage triggers cold-start, retries CAS against null, and restores initial snapshot
    await replicaC.sendMessage(raceSess.sessionId, 'run after crash');
    await replicaC.waitForBackgroundRuns();
    expect(replicaDetachTriggered).toBe(true);
    expect((await replicaC.getActiveSandbox(raceSess.sessionId))?.id).toBeTruthy();
    expect((await replicaC.listMessages(raceSess.sessionId)).at(-1)?.content).toBe('restored:ok');

    // 3. shutdown() rejects new sendMessage immediately
    await replicaC.shutdown();
    await expect(replicaC.sendMessage(raceSess.sessionId, 'after shutdown')).rejects.toThrow(
      SessionStateError
    );

    await manager.shutdown();
  });

  it('auto-recovers orphaned RUNNING tasks on sendMessage, guards getSessionFiles during RUNNING turns, reclaims idle containers via PG without touching RUNNING turns, and closes owned githubClient on shutdown', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'recovered and done' }),
    });

    const { sessionId, sandboxId } = await manager.createSession({ files: { 'app.ts': '1' } });

    // 1. Seed an orphaned RUNNING task directly in PostgreSQL (no live Redis lock held, simulating OOM/SIGKILL)
    const {
      ContextEntryRepository,
      MessageRepository,
      SessionRepository,
      SnapshotRepository,
      TaskNodeRepository,
      TaskRepository,
    } = await import('./storage/index.js');
    const { ContextManager } = await import('./context-manager.js');
    const { TaskCoordinator } = await import('./task-coordinator.js');
    const rawCoordinator = new TaskCoordinator({
      db,
      sessions: new SessionRepository(db),
      tasks: new TaskRepository(db),
      taskNodes: new TaskNodeRepository(db),
      messages: new MessageRepository(db),
      snapshots: new SnapshotRepository(db),
      contextManager: new ContextManager({
        contextEntryRepo: new ContextEntryRepository(db),
        db,
      }),
    });

    await rawCoordinator.startUserTurn({
      sessionId,
      taskId: 'task_crashed',
      turnNodeId: 'turn_crashed',
      messageId: 'msg_crashed',
      content: 'died mid-flight',
    });

    // While a task is marked RUNNING and container is gone on a fresh replica,
    // getSessionFiles is strictly read-only: serves initial PG snapshot WITHOUT cold-starting a container.
    cluster.containers.get(sandboxId)!.running = false;
    cluster.containers.get(sandboxId)!.removed = true;
    const readReplica = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });
    const containersBeforeFiles = cluster.containers.size;
    const readOnlyFiles = await readReplica.getSessionFiles(sessionId);
    expect(readOnlyFiles.files.find((f) => f.path === 'app.ts')?.content).toBe('1');
    expect(cluster.containers.size).toBe(containersBeforeFiles);

    // sendMessage holds the exclusive Redis lock -> auto-recovers orphaned RUNNING task_crashed -> runs new turn
    const accepted = await manager.sendMessage(sessionId, 'continue after crash');
    expect(accepted.accepted).toBe(true);
    await manager.waitForBackgroundRuns();

    const allTasks = await manager.listTasks(sessionId);
    expect(allTasks.find((t) => t.id === 'task_crashed')?.status).toBe('FAILED');
    expect(allTasks.find((t) => t.id === accepted.taskId)?.status).toBe('COMPLETED');

    // 2. PG-backed idle reclamation:
    //    - Reclaims idle sessions (saving initial files snapshot if absent) & marks sandbox DESTROYED
    //    - Never reclaims a session with an actively RUNNING turn
    const idleSess = await manager.createSession({ files: { 'init.txt': 'saved-before-reclaim' } });
    const futureNow = Date.now() + 20 * 60 * 1000;

    let liveStarted!: () => void;
    const liveStartedPromise = new Promise<void>((r) => {
      liveStarted = r;
    });
    let releaseLive!: () => void;
    const liveGate = new Promise<void>((r) => {
      releaseLive = r;
    });

    const injectedGithubClose = vi.fn(async () => {});
    const liveManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      githubClient: {
        isConfigured: false,
        isConnected: false,
        close: injectedGithubClose,
      } as any,
      agentRunner: async () => {
        liveStarted();
        await liveGate;
        return { outcome: 'completed', assistantText: 'live finished' };
      },
    });

    await liveManager.sendMessage(sessionId, 'live work');
    await liveStartedPromise;

    // Live RUNNING session is skipped by BOTH recoverOrphanedTask and reclaimIdleSandboxes
    expect(await readReplica.recoverOrphanedTask(sessionId)).toBeNull();
    const reclaimed = await readReplica.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    expect(reclaimed.map((r) => r.sessionId)).toEqual([idleSess.sessionId]);
    expect(cluster.containers.get(idleSess.sandboxId)?.running).toBe(false);
    expect(await readReplica.getActiveSandbox(idleSess.sessionId)).toBeNull();

    // Reading a reclaimed idle session serves its initial files straight from PG snapshot WITHOUT cold-starting!
    const containersBeforeIdleRead = cluster.containers.size;
    const restoredFiles = await readReplica.getSessionFiles(idleSess.sessionId);
    expect(restoredFiles.files).toEqual([
      {
        path: 'init.txt',
        size: Buffer.byteLength('saved-before-reclaim', 'utf8'),
        content: 'saved-before-reclaim',
      },
    ]);
    expect(cluster.containers.size).toBe(containersBeforeIdleRead);
    expect(await readReplica.getActiveSandbox(idleSess.sessionId)).toBeNull();

    releaseLive();
    await liveManager.waitForBackgroundRuns();

    // Injected githubClient is NOT closed by shutdown (caller owns its lifecycle)
    await liveManager.shutdown();
    expect(injectedGithubClose).not.toHaveBeenCalled();

    // Internally owned githubClient IS closed by shutdown
    const ownedCloseSpy = vi.spyOn((manager as any).githubClient, 'close');
    await manager.shutdown();
    expect(ownedCloseSpy).toHaveBeenCalledTimes(1);

    await readReplica.shutdown();
  });

  it('protects live handles from stale ensureForSession callers, refreshes stale snapshots on reclaim, preserves updatedAt, isolates GC errors, and blocks/drains createSession on shutdown', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();
    const baseFactory = cluster.createFactory();

    const failExportSessionIds = new Set<string>();
    let blockStartForNext = false;
    let releaseBlockedStart!: () => void;
    let blockedStartEntered!: () => void;
    const blockedStartEnteredPromise = new Promise<void>((r) => {
      blockedStartEntered = r;
    });
    const blockedStartGate = new Promise<void>((r) => {
      releaseBlockedStart = r;
    });

    const customFactory: SandboxFactory = (opts) => {
      const sb = baseFactory(opts);
      const origStart = sb.start.bind(sb);
      const origExport = sb.exportWorkspaceSnapshot.bind(sb);
      sb.start = async (initialFiles) => {
        if (blockStartForNext) {
          blockStartForNext = false;
          blockedStartEntered();
          await blockedStartGate;
        }
        return origStart(initialFiles);
      };
      sb.exportWorkspaceSnapshot = async (maxBytes) => {
        if (failExportSessionIds.has(opts.sessionId)) {
          throw new Error('Simulated tar export failure');
        }
        return origExport(maxBytes);
      };
      return sb;
    };

    let turnPaused!: () => void;
    const turnPausedPromise = new Promise<void>((r) => {
      turnPaused = r;
    });
    let resumeTurn!: () => void;
    const turnGate = new Promise<void>((r) => {
      resumeTurn = r;
    });

    let turnCount = 0;
    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: customFactory,
      agentRunner: async ({ sandbox }) => {
        turnCount += 1;
        if (turnCount === 1) {
          await sandbox.writeFile('state.txt', 'v1');
          return { outcome: 'completed', assistantText: 'wrote v1' };
        }
        // Turn 2 runs on a freshly cold-started container; verify it restored the refreshed
        // v2-unsnapshotted snapshot from idle reclamation, then pause mid-turn so a stale
        // caller races with `ensureForSession`, and verify the handle still works.
        const restoredBeforeTurn2 = await sandbox.readFile('state.txt');
        await sandbox.writeFile('state.txt', `${restoredBeforeTurn2}->v2-during-turn`);
        turnPaused();
        await turnGate;
        const stillReadable = await sandbox.readFile('state.txt');
        return { outcome: 'completed', assistantText: `read:${stillReadable}` };
      },
    });

    // 1. Stale snapshot refresh + updatedAt preservation + per-candidate error isolation + failed backup skip
    const s1 = await manager.createSession({ files: { 'state.txt': 'v0' } });
    await manager.sendMessage(s1.sessionId, 'turn 1');
    await manager.waitForBackgroundRuns();

    // Simulate a later un-snapshotted edit in the live container (e.g. failed turn / missed best-effort snapshot)
    cluster.containers.get(s1.sandboxId)!.files.set('/workspace/state.txt', 'v2-unsnapshotted');

    const sFailBackup = await manager.createSession({ files: { 'important.txt': 'do-not-lose' } });
    failExportSessionIds.add(sFailBackup.sessionId);

    const sLockError = await manager.createSession({ files: { 'err.txt': 'ok' } });

    const s1Before = await manager.getSession(s1.sessionId);
    const futureNow = Date.now() + 30 * 60 * 1000;

    // Force lockManager.withSessionLock to throw for `sLockError` only
    const origWithLock = lockManager.withSessionLock.bind(lockManager);
    const lockSpy = vi
      .spyOn(lockManager, 'withSessionLock')
      .mockImplementation(async (sid, fn, opts) => {
        if (sid === sLockError.sessionId) {
          throw new Error('Simulated Redis timeout');
        }
        return origWithLock(sid, fn, opts);
      });

    const reclaimed = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    lockSpy.mockRestore();

    // Only s1 was reclaimed; sFailBackup kept its live container intact; sLockError did not abort sweep
    expect(reclaimed.map((r) => r.sessionId)).toEqual([s1.sessionId]);
    expect(cluster.containers.get(s1.sandboxId)?.running).toBe(false);
    expect(cluster.containers.get(sFailBackup.sandboxId)?.running).toBe(true);
    expect((await manager.getActiveSandbox(sFailBackup.sessionId))?.id).toBe(
      sFailBackup.sandboxId
    );

    // Reclaiming s1 did NOT bump s1.updatedAt to futureNow
    const s1AfterReclaim = await manager.getSession(s1.sessionId);
    expect(await manager.getActiveSandbox(s1.sessionId)).toBeNull();
    expect(s1AfterReclaim?.updatedAt).toBe(s1Before?.updatedAt);

    // 2. Concurrent ensureForSession caller during an active turn gets an independent
    //    ephemeral handle and cannot detach or disrupt the running turn's live sandbox handle.
    await manager.sendMessage(s1.sessionId, 'turn 2');
    await turnPausedPromise;

    const liveHandle = await (manager as any).sandboxManager.ensureForSession(s1.sessionId);
    expect(liveHandle.id).toBeTruthy();
    liveHandle.detach();

    resumeTurn();
    await manager.waitForBackgroundRuns();

    const s1Msgs = await manager.listMessages(s1.sessionId);
    expect(s1Msgs.at(-1)?.content).toBe('read:v2-unsnapshotted->v2-during-turn');

    // Verify stale snapshot refresh explicitly: mutate s1 container again, reclaim, then read strictly from PG snapshot
    const s1Active = (await manager.getActiveSandbox(s1.sessionId))!;
    cluster.containers.get(s1Active.id)!.files.set('/workspace/state.txt', 'v3-refreshed');
    failExportSessionIds.delete(sFailBackup.sessionId);
    const reclaimed2 = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: Date.now() + 60 * 60 * 1000,
    });
    expect(reclaimed2.some((r) => r.sessionId === s1.sessionId)).toBe(true);

    const containersBeforeSnapRead = cluster.containers.size;
    const restored = await manager.getSessionFiles(s1.sessionId);
    expect(restored.files.find((f) => f.path === 'state.txt')?.content).toBe('v3-refreshed');
    expect(cluster.containers.size).toBe(containersBeforeSnapRead);
    expect(await manager.getActiveSandbox(s1.sessionId)).toBeNull();

    // 3. shutdown() drains in-flight provisionInitial without leaking its candidate container
    //    and leaves already-ACTIVE sessions untouched (pure stateless replica shutdown)
    const activeSessForShutdown = await manager.createSession({ files: { 'keep.txt': 'alive' } });
    const activeBeforeShutdown = (await manager.getActiveSandbox(activeSessForShutdown.sessionId))!;
    blockStartForNext = true;
    const inflightCreate = manager.createSession({ files: { 'late.txt': 'x' } });
    await blockedStartEnteredPromise;

    const shutdownPromise = manager.shutdown();
    releaseBlockedStart();

    await expect(inflightCreate).rejects.toBeInstanceOf(SessionStateError);
    await shutdownPromise;

    // Candidate started during shutdown was immediately cleaned up; already-ACTIVE container stays running
    expect(cluster.containers.get(activeBeforeShutdown.id)?.running).toBe(true);
    expect(await manager.countActiveSandboxes()).toBe(1);
    for (const [id, ctr] of cluster.containers.entries()) {
      if (id !== activeBeforeShutdown.id) {
        expect(ctr.running).toBe(false);
        expect(ctr.removed).toBe(true);
      }
    }

    await expect(manager.createSession()).rejects.toBeInstanceOf(SessionStateError);
    expect(await manager.reclaimIdleSandboxes()).toEqual([]);
    expect(await manager.sweepReclaimingSandboxes()).toEqual([]);
  });

  it('aborts reclamation on lockSignal abort, keeps container ACTIVE on Docker attach error, removes stopped containers on RECLAIMING/dead retries, verifies active ID after remote attach, and preserves ACTIVE containers on default shutdown', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();
    const baseFactory = cluster.createFactory();

    const throwAttachForContainer = new Set<string>();
    const stopThenFailRemoveForContainer = new Set<string>();
    const failExportByIdForContainer = new Set<string>();
    let swapOnFirstAttachSessionId: string | null = null;
    let swapCallback: (() => Promise<void>) | null = null;
    let abortOnExportController: AbortController | null = null;

    const customFactory: SandboxFactory = (opts) => {
      const sb = baseFactory(opts);
      const origAttach = sb.attach.bind(sb);
      const origRemoveById = sb.removeById.bind(sb);
      const origExport = sb.exportWorkspaceSnapshot.bind(sb);
      const origExportById = sb.exportWorkspaceSnapshotById.bind(sb);

      sb.attach = async (containerId: string) => {
        if (throwAttachForContainer.has(containerId)) {
          throw new Error('Docker daemon timeout');
        }
        const status = await origAttach(containerId);
        if (status === 'attached' && swapOnFirstAttachSessionId === opts.sessionId && swapCallback) {
          const cb = swapCallback;
          swapCallback = null;
          await cb();
        }
        return status;
      };
      sb.removeById = async (containerId: string) => {
        if (stopThenFailRemoveForContainer.has(containerId)) {
          // Simulate real partial failure: stop() succeeded (Running=false), remove() failed (removed=false)
          const rec = cluster.containers.get(containerId);
          if (rec) {
            rec.running = false;
          }
          throw new Error('Transient Docker remove failure after stop');
        }
        return origRemoveById(containerId);
      };
      sb.exportWorkspaceSnapshot = async (maxBytes) => {
        const res = await origExport(maxBytes);
        if (abortOnExportController) {
          abortOnExportController.abort(new Error('Lock lease expired'));
        }
        return res;
      };
      sb.exportWorkspaceSnapshotById = async (containerId: string, maxBytes?: number) => {
        if (failExportByIdForContainer.has(containerId)) {
          throw new Error('Simulated getArchive failure on stopped container');
        }
        return origExportById(containerId, maxBytes);
      };
      return sb;
    };

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: customFactory,
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });

    const { SandboxRepository } = await import('./storage/index.js');
    const sandboxRepo = new SandboxRepository(db);
    const futureNow = Date.now() + 30 * 60 * 1000;

    // 1. Docker attach() throwing during reclaimIdleSandboxes must NOT treat container as dead
    const sAttachErr = await manager.createSession({ files: { 'keep.txt': 'precious' } });
    throwAttachForContainer.add(sAttachErr.sandboxId);

    const reclaimAttachErr = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    expect(reclaimAttachErr).toEqual([]);
    expect((await manager.getActiveSandbox(sAttachErr.sessionId))?.id).toBe(sAttachErr.sandboxId);
    expect(cluster.containers.get(sAttachErr.sandboxId)?.running).toBe(true);
    throwAttachForContainer.delete(sAttachErr.sandboxId);

    // 2. Lock lease abort during snapshot export prevents transition to RECLAIMING or removeById()
    const origWithLock = lockManager.withSessionLock.bind(lockManager);
    const lockAbortSpy = vi
      .spyOn(lockManager, 'withSessionLock')
      .mockImplementation(async (sid, fn, opts) => {
        if (sid === sAttachErr.sessionId) {
          const ac = new AbortController();
          abortOnExportController = ac;
          const value = await fn(ac.signal as any);
          abortOnExportController = null;
          return { acquired: true, value };
        }
        return origWithLock(sid, fn, opts);
      });

    const reclaimLockLost = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    lockAbortSpy.mockRestore();
    expect(reclaimLockLost).toEqual([]);
    expect((await manager.getActiveSandbox(sAttachErr.sessionId))?.id).toBe(sAttachErr.sandboxId);
    expect(cluster.containers.get(sAttachErr.sandboxId)?.running).toBe(true);

    // 3. Partial teardown failure (stop succeeded => running=false, remove failed => removed=false):
    //    must stay RECLAIMING, and subsequent sweepReclaimingSandboxes MUST force-remove the exited container!
    stopThenFailRemoveForContainer.add(sAttachErr.sandboxId);
    const reclaimRemoveErr = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    expect(reclaimRemoveErr).toEqual([]);
    expect(await manager.getActiveSandbox(sAttachErr.sessionId)).toBeNull();
    expect((await sandboxRepo.findById(sAttachErr.sandboxId))?.status).toBe('RECLAIMING');
    expect(cluster.containers.get(sAttachErr.sandboxId)?.running).toBe(false);
    expect(cluster.containers.get(sAttachErr.sandboxId)?.removed).toBe(false);

    // Retry via sweepReclaimingSandboxes once Docker recovers -> exited container is actually removed & marked DESTROYED
    stopThenFailRemoveForContainer.delete(sAttachErr.sandboxId);
    const swept = await manager.sweepReclaimingSandboxes({ now: futureNow + 1000 });
    expect(swept).toEqual([
      { sessionId: sAttachErr.sessionId, sandboxId: sAttachErr.sandboxId },
    ]);
    expect(cluster.containers.get(sAttachErr.sandboxId)?.removed).toBe(true);
    expect((await sandboxRepo.findById(sAttachErr.sandboxId))?.status).toBe('DESTROYED');

    // 3b. Stopped/exited container (`running=false, removed=false`):
    //     - If salvage fails during idle GC, keep container ACTIVE & unremoved (no silent data loss)
    //     - Once salvage succeeds, persist salvaged snapshot (`mode: 'live'`), remove container, and restore on cold start
    const sExited = await manager.createSession({ files: { 'oom.txt': 'v0' } });
    // Unsnapshotted edit sitting only on the stopped container's overlay filesystem
    cluster.containers.get(sExited.sandboxId)!.files.set('/workspace/oom.txt', 'salvaged-from-stopped');
    cluster.containers.get(sExited.sandboxId)!.running = false;
    failExportByIdForContainer.add(sExited.sandboxId);

    const skippedStopped = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    expect(skippedStopped).toEqual([]);
    expect((await manager.getActiveSandbox(sExited.sessionId))?.id).toBe(sExited.sandboxId);
    expect(cluster.containers.get(sExited.sandboxId)?.removed).toBe(false);

    failExportByIdForContainer.delete(sExited.sandboxId);
    const stoppedReclaimed = await manager.reclaimIdleSandboxes({
      idleTimeoutMs: 15 * 60 * 1000,
      now: futureNow,
    });
    expect(stoppedReclaimed).toEqual([{ sessionId: sExited.sessionId, sandboxId: sExited.sandboxId }]);
    expect(cluster.containers.get(sExited.sandboxId)?.removed).toBe(true);
    expect((await sandboxRepo.findById(sExited.sandboxId))?.status).toBe('DESTROYED');
    // Reading after stopped-container reclaim serves the salvaged file straight from PG snapshot (zero cold-start!)
    const countBeforeSalvageRead = cluster.containers.size;
    const afterSalvageReclaim = await manager.getSessionFiles(sExited.sessionId);
    expect(afterSalvageReclaim.files.find((f) => f.path === 'oom.txt')?.content).toBe(
      'salvaged-from-stopped'
    );
    expect(cluster.containers.size).toBe(countBeforeSalvageRead);
    expect(await manager.getActiveSandbox(sExited.sessionId)).toBeNull();

    // 3c. Stopped container read via getSessionFiles is strictly read-only (reads overlay without replacing container),
    //     while sendMessage (ensureForSession) salvages `/workspace` into a replacement container and removes the stopped one.
    const sStoppedEnsure = await manager.createSession({ files: { 'edit.txt': 'before' } });
    cluster.containers.get(sStoppedEnsure.sandboxId)!.files.set('/workspace/edit.txt', 'unsaved-crash-edit');
    cluster.containers.get(sStoppedEnsure.sandboxId)!.running = false;

    const countBeforeStoppedRead = cluster.containers.size;
    const readFromStopped = await manager.getSessionFiles(sStoppedEnsure.sessionId);
    expect(readFromStopped.files.find((f) => f.path === 'edit.txt')?.content).toBe(
      'unsaved-crash-edit'
    );
    expect(cluster.containers.size).toBe(countBeforeStoppedRead);
    expect(cluster.containers.get(sStoppedEnsure.sandboxId)?.removed).toBe(false);

    await manager.sendMessage(sStoppedEnsure.sessionId, 'continue after stop');
    await manager.waitForBackgroundRuns();
    const afterTurnFiles = await manager.getSessionFiles(sStoppedEnsure.sessionId);
    expect(afterTurnFiles.files.find((f) => f.path === 'edit.txt')?.content).toBe(
      'unsaved-crash-edit'
    );
    expect(cluster.containers.get(sStoppedEnsure.sandboxId)?.removed).toBe(true);
    expect((await sandboxRepo.findById(sStoppedEnsure.sandboxId))?.status).toBe('DESTROYED');

    // 3d. Oversize stopped container fails closed on BOTH getSessionFiles and ensureForSession
    //     without deleting or replacing the stopped container's disk state.
    const smallLimitManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      maxSnapshotBytes: 64,
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });
    const sOversizeStopped = await smallLimitManager.createSession();
    cluster.containers.get(sOversizeStopped.sandboxId)!.files.set('/workspace/big.txt', 'x'.repeat(256));
    cluster.containers.get(sOversizeStopped.sandboxId)!.running = false;
    const containersBeforeOversize = cluster.containers.size;
    await expect(smallLimitManager.getSessionFiles(sOversizeStopped.sessionId)).rejects.toThrow(
      SandboxSnapshotTooLargeError
    );
    await expect(
      (smallLimitManager as any).sandboxManager.ensureForSession(sOversizeStopped.sessionId)
    ).rejects.toThrow(SandboxSnapshotTooLargeError);
    expect(cluster.containers.size).toBe(containersBeforeOversize);
    expect((await smallLimitManager.getActiveSandbox(sOversizeStopped.sessionId))?.id).toBe(
      sOversizeStopped.sandboxId
    );
    expect(cluster.containers.get(sOversizeStopped.sandboxId)?.removed).toBe(false);
    await smallLimitManager.destroySession(sOversizeStopped.sessionId);
    await smallLimitManager.shutdown();

    await manager.destroySession(sExited.sessionId);
    await manager.destroySession(sStoppedEnsure.sessionId);

    // 4. Remote attach detects concurrent active container swap and re-attaches to the newer container
    const sSwap = await manager.createSession({ files: { 'ver.txt': 'old' } });
    const replacementHandle = baseFactory({
      sessionId: sSwap.sessionId,
      onTerminalChunk: () => {},
    });
    const replacementId = await replacementHandle.start({ 'ver.txt': 'new' });
    swapOnFirstAttachSessionId = sSwap.sessionId;
    swapCallback = async () => {
      await (manager as any).taskCoordinator.activateSandbox({
        sessionId: sSwap.sessionId,
        sandboxId: replacementId,
        expectedActiveSandboxId: sSwap.sandboxId,
      });
    };

    const filesFromNew = await manager.getSessionFiles(sSwap.sessionId);
    expect(filesFromNew.files.find((f) => f.path === 'ver.txt')?.content).toBe('new');

    // 4b. Repeated concurrent swaps exhausting attach retries must throw SessionStateError
    //     WITHOUT cold-starting or displacing the latest live ACTIVE container.
    const sDoubleSwap = await manager.createSession({ files: { 'v.txt': '0' } });
    const swapHandle1 = baseFactory({ sessionId: sDoubleSwap.sessionId, onTerminalChunk: () => {} });
    const swapId1 = await swapHandle1.start({ 'v.txt': '1' });
    const swapHandle2 = baseFactory({ sessionId: sDoubleSwap.sessionId, onTerminalChunk: () => {} });
    const swapId2 = await swapHandle2.start({ 'v.txt': '2' });
    let swapStep = 0;
    swapOnFirstAttachSessionId = sDoubleSwap.sessionId;
    swapCallback = async () => {
      swapStep += 1;
      if (swapStep === 1) {
        await (manager as any).taskCoordinator.activateSandbox({
          sessionId: sDoubleSwap.sessionId,
          sandboxId: swapId1,
          expectedActiveSandboxId: sDoubleSwap.sandboxId,
        });
        swapCallback = async () => {
          swapStep += 1;
          await (manager as any).taskCoordinator.activateSandbox({
            sessionId: sDoubleSwap.sessionId,
            sandboxId: swapId2,
            expectedActiveSandboxId: swapId1,
          });
        };
      }
    };

    const containerCountBefore = cluster.containers.size;
    await expect(manager.getSessionFiles(sDoubleSwap.sessionId)).rejects.toThrow(SessionStateError);
    expect(cluster.containers.size).toBe(containerCountBefore);
    expect((await manager.getActiveSandbox(sDoubleSwap.sessionId))?.id).toBe(swapId2);
    expect(cluster.containers.get(swapId2)?.running).toBe(true);
    await manager.destroySession(sDoubleSwap.sessionId);

    // 5. destroySession tears down BOTH prior RECLAIMING (sSwap.sandboxId) and ACTIVE (replacementId)
    const destroyed = await manager.destroySession(sSwap.sessionId);
    expect(destroyed?.reclaimingSandboxes.map((s) => s.id)).toEqual([
      sSwap.sandboxId,
      replacementId,
    ]);
    expect(cluster.containers.get(sSwap.sandboxId)?.removed).toBe(true);
    expect(cluster.containers.get(replacementId)?.removed).toBe(true);
    expect(await sandboxRepo.listReclaiming()).toEqual([]);

    // 6. Stateless replica shutdown() NEVER tears down ACTIVE containers; a peer replica
    //    continues serving ACTIVE sessions and cleans up RECLAIMING rows via sweepReclaimingSandboxes
    const sKeepActive = await manager.createSession({ files: { 'live.txt': 'still-running' } });
    const sAlreadyReclaiming = await manager.createSession({ files: { 'old.txt': 'cleanup' } });
    await sandboxRepo.markReclaiming(sAlreadyReclaiming.sandboxId);

    await manager.shutdown();
    expect(cluster.containers.get(sKeepActive.sandboxId)?.running).toBe(true);
    expect(cluster.containers.get(sKeepActive.sandboxId)?.removed).toBe(false);
    expect((await sandboxRepo.findById(sKeepActive.sandboxId))?.status).toBe('ACTIVE');

    const peerReplica = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });
    const peerFiles = await peerReplica.getSessionFiles(sKeepActive.sessionId);
    expect(peerFiles.files.find((f) => f.path === 'live.txt')?.content).toBe('still-running');

    // Concurrent destroy before snapshot fallback rejects with SessionStateError (never returns empty [])
    const sConcurrentDestroy = await peerReplica.createSession({ files: { 'c.txt': 'ok' } });
    cluster.containers.get(sConcurrentDestroy.sandboxId)!.running = false;
    cluster.containers.get(sConcurrentDestroy.sandboxId)!.removed = true;
    await peerReplica.destroySession(sConcurrentDestroy.sessionId);
    await expect(
      (peerReplica as any).sandboxManager.readSessionFiles(sConcurrentDestroy.sessionId)
    ).rejects.toThrow(SessionStateError);

    const peerSwept = await peerReplica.sweepReclaimingSandboxes();
    expect(peerSwept).toEqual([
      { sessionId: sAlreadyReclaiming.sessionId, sandboxId: sAlreadyReclaiming.sandboxId },
    ]);
    expect(cluster.containers.get(sAlreadyReclaiming.sandboxId)?.removed).toBe(true);
    expect((await sandboxRepo.findById(sAlreadyReclaiming.sandboxId))?.status).toBe('DESTROYED');
    // Authoritative PG active sandbox count matches identically across replicas (no negative drift!)
    expect(await peerReplica.countActiveSandboxes()).toBe(1);
    await peerReplica.destroySession(sKeepActive.sessionId);
    expect(await peerReplica.countActiveSandboxes()).toBe(0);
    await peerReplica.shutdown();
  });

  it('runs background startIdleReaper/stopIdleReaper cycles, drains cleanly on shutdown, and avoids multi-replica double-reporting on sweepReclaimingSandboxes', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });

    const { SandboxRepository } = await import('./storage/index.js');
    const sandboxRepo = new SandboxRepository(db);

    const idleSess = await manager.createSession({ files: { 'reaper.txt': 'persisted-by-reaper' } });
    const stuckReclaiming = await manager.createSession({ files: { 'old.txt': 'x' } });
    await sandboxRepo.markReclaiming(stuckReclaiming.sandboxId);

    // Wait briefly so idleSess exceeds the 15ms idleTimeoutMs configured for this test
    await new Promise((r) => setTimeout(r, 25));

    let resolveReaped!: () => void;
    const reapedPromise = new Promise<void>((resolve) => {
      resolveReaped = resolve;
    });
    const sweptIds: string[] = [];
    const reclaimedIds: string[] = [];

    expect(manager.isIdleReaperRunning()).toBe(false);
    manager.startIdleReaper({
      intervalMs: 20,
      idleTimeoutMs: 15,
      runImmediately: true,
      onCycleComplete: (summary) => {
        for (const s of summary.sweptReclaiming) sweptIds.push(s.sandboxId);
        for (const r of summary.reclaimedIdle) reclaimedIds.push(r.sandboxId);
        if (
          sweptIds.includes(stuckReclaiming.sandboxId) &&
          reclaimedIds.includes(idleSess.sandboxId)
        ) {
          resolveReaped();
        }
      },
    });
    expect(manager.isIdleReaperRunning()).toBe(true);

    await reapedPromise;
    await manager.stopIdleReaper();
    expect(manager.isIdleReaperRunning()).toBe(false);

    expect(cluster.containers.get(stuckReclaiming.sandboxId)?.removed).toBe(true);
    expect(cluster.containers.get(idleSess.sandboxId)?.removed).toBe(true);
    expect((await sandboxRepo.findById(stuckReclaiming.sandboxId))?.status).toBe('DESTROYED');
    expect((await sandboxRepo.findById(idleSess.sandboxId))?.status).toBe('DESTROYED');
    expect(await manager.getActiveSandbox(idleSess.sessionId)).toBeNull();

    // Snapshot survived idle reclamation without cold-starting a new container
    const countBeforeRead = cluster.containers.size;
    const files = await manager.getSessionFiles(idleSess.sessionId);
    expect(files.files.find((f) => f.path === 'reaper.txt')?.content).toBe('persisted-by-reaper');
    expect(cluster.containers.size).toBe(countBeforeRead);

    // Multi-replica concurrent sweepReclaimingSandboxes: only ONE replica wins RECLAIMING -> DESTROYED
    const sRace = await manager.createSession({ files: { 'race.txt': '1' } });
    await sandboxRepo.markReclaiming(sRace.sandboxId);
    const replica2 = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async () => ({ outcome: 'completed', assistantText: 'ok' }),
    });
    const [sweepA, sweepB] = await Promise.all([
      manager.sweepReclaimingSandboxes(),
      replica2.sweepReclaimingSandboxes(),
    ]);
    expect(sweepA.length + sweepB.length).toBe(1);
    expect(cluster.containers.get(sRace.sandboxId)?.removed).toBe(true);
    await replica2.shutdown();

    // shutdown() auto-stops & drains an active reaper and blocks restarting afterward
    let inFlightStarted!: () => void;
    const inFlightStartedPromise = new Promise<void>((r) => {
      inFlightStarted = r;
    });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((r) => {
      releaseInFlight = r;
    });
    const sweepSpy = vi
      .spyOn((manager as any).sandboxManager, 'sweepReclaimingSandboxes')
      .mockImplementationOnce(async () => {
        inFlightStarted();
        await inFlightGate;
        return [];
      });

    manager.startIdleReaper({ intervalMs: 25, runImmediately: true });
    await inFlightStartedPromise;

    let shutdownResolved = false;
    const shutdownPromise = manager.shutdown().then(() => {
      shutdownResolved = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(shutdownResolved).toBe(false);

    releaseInFlight();
    await shutdownPromise;
    sweepSpy.mockRestore();

    expect(shutdownResolved).toBe(true);
    expect(manager.isIdleReaperRunning()).toBe(false);
    expect(() => manager.startIdleReaper()).toThrow(SessionStateError);
  });

  it('keeps PostgreSQL and SSE strictly aligned across poison piDelta fallback, ambiguous commit acks, and rolled-back DB failures', async () => {
    const { db, lockManager, eventCache } = await createInfra();
    const cluster = new FakeSandboxCluster();

    const { SessionManager: PiSessionManager } = await import('@earendil-works/pi-coding-agent');
    const { ContextEntryRepository } = await import('./storage/index.js');
    const contextEntryRepo = new ContextEntryRepository(db);

    // 1. Poison piDelta (ContextEntryConflictError) -> failTurn reconciles PG, retries state-only
    //    commitTurnFailed without piDelta, releases activeTaskId, and emits session_error + done:FAILED.
    let mode: 'poison_delta' | 'ambiguous_fail' | 'persistent_db_fail' | 'ambiguous_complete' | 'ambiguous_waiting' =
      'poison_delta';

    const manager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      sandboxFactory: cluster.createFactory(),
      agentRunner: async (ctx) => {
        if (mode === 'poison_delta') {
          const sm = PiSessionManager.inMemory('/workspace', { id: ctx.sessionId });
          const entryId = sm.appendMessage({ role: 'user', content: 'poison-new', timestamp: Date.now() });
          // Pre-insert conflicting payload for the same entryId so persistDeltaEntries throws ContextEntryConflictError
          await contextEntryRepo.insertIgnoreConflict({
            sessionId: ctx.sessionId,
            entryId,
            parentEntryId: null,
            entryType: 'message',
            payload: { type: 'message', id: entryId, message: { role: 'user', content: 'different-stored' } },
          });
          return {
            outcome: 'failed',
            assistantText: '',
            errorMessage: 'Model failed with poison delta',
            piDelta: { piSessionManager: sm, committedEntryIds: [] },
          };
        }
        if (mode === 'ambiguous_fail') {
          return {
            outcome: 'failed',
            assistantText: '',
            errorMessage: 'Simulated ambiguous fail',
          };
        }
        if (mode === 'persistent_db_fail') {
          return {
            outcome: 'failed',
            assistantText: '',
            errorMessage: 'Simulated rolled-back fail',
          };
        }
        if (mode === 'ambiguous_complete') {
          return {
            outcome: 'completed',
            assistantText: 'Completed before socket drop',
          };
        }
        return {
          outcome: 'waiting_approval',
          assistantText: 'Needs push approval',
          interceptedApproval: {
            approvalId: 'appr_ambig_1',
            toolCallId: 'tc_ambig',
            toolName: 'bash',
            toolArgs: { command: 'git push origin main' },
            commandOrArgs: 'git push origin main',
            riskLevel: 'HIGH',
            ruleId: 'bash_git_push',
            reason: 'Push requires approval',
          },
        };
      },
    });

    const coordinator = (manager as any).taskCoordinator;

    // Case 1: Poison piDelta fallback
    const s1 = await manager.createSession();
    const events1: SseEventEnvelope[] = [];
    const unsub1 = await manager.subscribeEvents(s1.sessionId, 0, (ev) => {
      events1.push(ev);
    });
    const t1 = await manager.sendMessage(s1.sessionId, 'trigger poison delta');
    await manager.waitForBackgroundRuns();
    await unsub1();

    expect((await manager.getSession(s1.sessionId))?.activeTaskId).toBeNull();
    expect((await manager.listTasks(s1.sessionId))[0]?.status).toBe('FAILED');
    expect(events1.some((e) => e.type === 'session_error' && e.payload.taskId === t1.taskId)).toBe(
      true
    );
    expect(
      events1.some(
        (e) => e.type === 'done' && e.payload.status === 'FAILED' && e.payload.taskId === t1.taskId
      )
    ).toBe(true);

    // Case 2: Ambiguous commit on commitTurnFailed (commits in PG, then throws ECONNRESET)
    mode = 'ambiguous_fail';
    const origCommitFailed = coordinator.commitTurnFailed.bind(coordinator);
    const ambigFailSpy = vi
      .spyOn(coordinator, 'commitTurnFailed')
      .mockImplementationOnce(async (input: any) => {
        await origCommitFailed(input);
        throw new Error('ECONNRESET after PG commit');
      });

    const events2: SseEventEnvelope[] = [];
    const unsub2 = await manager.subscribeEvents(s1.sessionId, events1.at(-1)?.eventId ?? 0, (ev) => {
      events2.push(ev);
    });
    const t2 = await manager.sendMessage(s1.sessionId, 'trigger ambiguous fail');
    await manager.waitForBackgroundRuns();
    await unsub2();
    ambigFailSpy.mockRestore();

    expect((await manager.getSession(s1.sessionId))?.activeTaskId).toBeNull();
    expect((await manager.listTasks(s1.sessionId)).find((t) => t.id === t2.taskId)?.status).toBe(
      'FAILED'
    );
    expect(
      events2.some(
        (e) => e.type === 'done' && e.payload.status === 'FAILED' && e.payload.taskId === t2.taskId
      )
    ).toBe(true);

    // Case 3: Ambiguous commit on commitTurnCompleted (commits in PG, then throws ECONNRESET)
    mode = 'ambiguous_complete';
    const origCommitCompleted = coordinator.commitTurnCompleted.bind(coordinator);
    const ambigCompleteSpy = vi
      .spyOn(coordinator, 'commitTurnCompleted')
      .mockImplementationOnce(async (input: any) => {
        await origCommitCompleted(input);
        throw new Error('ECONNRESET after COMPLETED commit');
      });

    const events3: SseEventEnvelope[] = [];
    const unsub3 = await manager.subscribeEvents(s1.sessionId, events2.at(-1)?.eventId ?? 0, (ev) => {
      events3.push(ev);
    });
    const t3 = await manager.sendMessage(s1.sessionId, 'trigger ambiguous complete');
    await manager.waitForBackgroundRuns();
    await unsub3();
    ambigCompleteSpy.mockRestore();

    expect((await manager.getSession(s1.sessionId))?.activeTaskId).toBeNull();
    expect((await manager.listTasks(s1.sessionId)).find((t) => t.id === t3.taskId)?.status).toBe(
      'COMPLETED'
    );
    expect(
      events3.some(
        (e) => e.type === 'done' && e.payload.status === 'READY' && e.payload.taskId === t3.taskId
      )
    ).toBe(true);
    expect(events3.some((e) => e.type === 'session_error')).toBe(false);

    // Case 4: Ambiguous commit on commitTurnWaiting (commits in PG, then throws ECONNRESET)
    mode = 'ambiguous_waiting';
    const origCommitWaiting = coordinator.commitTurnWaiting.bind(coordinator);
    const ambigWaitSpy = vi
      .spyOn(coordinator, 'commitTurnWaiting')
      .mockImplementationOnce(async (input: any) => {
        await origCommitWaiting(input);
        throw new Error('ECONNRESET after WAITING commit');
      });

    const events4: SseEventEnvelope[] = [];
    const unsub4 = await manager.subscribeEvents(s1.sessionId, events3.at(-1)?.eventId ?? 0, (ev) => {
      events4.push(ev);
    });
    const t4 = await manager.sendMessage(s1.sessionId, 'trigger ambiguous waiting');
    await manager.waitForBackgroundRuns();
    await unsub4();
    ambigWaitSpy.mockRestore();

    expect((await manager.listTasks(s1.sessionId)).find((t) => t.id === t4.taskId)?.status).toBe(
      'WAITING'
    );
    expect(events4.some((e) => e.type === 'approval_required' && e.payload.approvalId === 'appr_ambig_1')).toBe(
      true
    );
    expect(
      events4.some(
        (e) =>
          e.type === 'done' &&
          e.payload.status === 'WAITING_APPROVAL' &&
          e.payload.approvalId === 'appr_ambig_1'
      )
    ).toBe(true);

    // Case 5: Persistent DB failure rolling back BOTH attempts -> PG stays RUNNING, ZERO false done:FAILED!
    const s5 = await manager.createSession();
    mode = 'persistent_db_fail';
    const rollbackSpy = vi
      .spyOn(coordinator, 'commitTurnFailed')
      .mockRejectedValue(new Error('PG connection refused'));

    const events5: SseEventEnvelope[] = [];
    const unsub5 = await manager.subscribeEvents(s5.sessionId, 0, (ev) => {
      events5.push(ev);
    });
    const t5 = await manager.sendMessage(s5.sessionId, 'trigger rolled-back fail');
    await manager.waitForBackgroundRuns();
    await unsub5();
    rollbackSpy.mockRestore();

    // PG is still RUNNING (did not commit) and SSE emitted ZERO contradictory session_error / done:FAILED
    expect((await manager.getSession(s5.sessionId))?.activeTaskId).toBe(t5.taskId);
    expect((await manager.listTasks(s5.sessionId))[0]?.status).toBe('RUNNING');
    expect(events5.some((e) => e.type === 'session_error')).toBe(false);
    expect(events5.some((e) => e.type === 'done')).toBe(false);

    // Self-heal when PG recovers: next sendMessage acquires Redis lock and auto-recovers orphaned RUNNING task!
    mode = 'ambiguous_complete';
    const t6 = await manager.sendMessage(s5.sessionId, 'recover after PG blip');
    await manager.waitForBackgroundRuns();
    const s5Tasks = await manager.listTasks(s5.sessionId);
    expect(s5Tasks.find((t) => t.id === t5.taskId)?.status).toBe('FAILED');
    expect(s5Tasks.find((t) => t.id === t6.taskId)?.status).toBe('COMPLETED');

    await manager.shutdown();
  });
});
