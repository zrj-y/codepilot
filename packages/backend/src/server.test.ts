import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  buildServer,
  formatSseFrame,
  type MetricsProvider,
  type SessionManagerLike,
} from './server.js';
import {
  ApprovalConflictError,
  ApprovalNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
  SessionStateError,
  TaskNodeNotFoundError,
} from './session-errors.js';
import { CodePilotSessionManager, type SandboxFactory } from './session-manager.js';
import {
  packWorkspaceSnapshotToTar,
  type HardenedDockerSandbox,
} from './sandbox/docker-sandbox.js';
import {
  Database,
  EventCacheStore,
  RedisConnection,
  SessionLockManager,
  schema,
  type MessageRecord,
  type RedisCommandClientLike,
  type RedisSubscriberClientLike,
  type SandboxRecord,
  type SessionEventListener,
  type SessionRecord,
  type SseEventEnvelope,
  type TaskNodeRecord,
  type TaskRecord,
} from './storage/index.js';
import { WorkspaceSnapshotSizeLimitError } from './task-coordinator.js';

function createMockSessionManager(overrides: Partial<SessionManagerLike> = {}): SessionManagerLike {
  const defaultSession: SessionRecord = {
    id: 'sess_1',
    status: 'READY',
    activeTaskId: 'task_1',
    repoUrl: 'https://github.com/acme/demo',
    createdAt: 1000,
    updatedAt: 2000,
  };
  const defaultSandbox: SandboxRecord = {
    id: 'ctr_abc',
    sessionId: 'sess_1',
    status: 'ACTIVE',
    lastActiveAt: 2000,
    createdAt: 1000,
    updatedAt: 2000,
    destroyedAt: null,
  };
  const defaultMessage: MessageRecord = {
    id: 'msg_1',
    sessionId: 'sess_1',
    parentId: null,
    role: 'user',
    content: 'Fix tests',
    createdAt: 1100,
  };
  const defaultTask: TaskRecord = {
    seq: 1,
    id: 'task_1',
    sessionId: 'sess_1',
    triggerMessageId: 'msg_1',
    status: 'WAITING',
    currentNodeId: 'appr_1',
    errorMessage: null,
    createdAt: 1100,
    updatedAt: 1200,
    completedAt: null,
  };
  const defaultWaitingNode: TaskNodeRecord = {
    seq: 2,
    id: 'appr_1',
    taskId: 'task_1',
    sessionId: 'sess_1',
    parentNodeId: 'node_1',
    type: 'APPROVAL',
    status: 'WAITING',
    input: {
      toolCallId: 'tc_1',
      toolName: 'bash',
      commandOrArgs: 'git push',
      riskLevel: 'HIGH',
      reason: 'git push requires approval',
    },
    output: null,
    reason: null,
    createdAt: 1200,
    updatedAt: 1200,
    resolvedAt: null,
  };

  return {
    createSession: vi.fn(async () => ({
      sessionId: 'sess_1',
      sandboxId: 'ctr_abc',
      status: 'READY' as const,
    })),
    listSessions: vi.fn(async () => [defaultSession]),
    getSession: vi.fn(async (id: string) => (id === 'sess_1' ? defaultSession : null)),
    getActiveSandbox: vi.fn(async (id: string) => (id === 'sess_1' ? defaultSandbox : null)),
    listMessages: vi.fn(async () => [defaultMessage]),
    listTasks: vi.fn(async () => [defaultTask]),
    listTaskNodes: vi.fn(async () => [defaultWaitingNode]),
    listPendingApprovals: vi.fn(async () => [defaultWaitingNode]),
    destroySession: vi.fn(async (id: string) =>
      id === 'sess_1'
        ? {
            session: { ...defaultSession, status: 'DESTROYED' as const, activeTaskId: null },
            cancelledTask: null,
            cancelledNodes: [],
            reclaimingSandboxes: [],
          }
        : null
    ),
    sendMessage: vi.fn(async () => ({
      messageId: 'msg_2',
      taskId: 'task_2',
      accepted: true as const,
    })),
    resolveApproval: vi.fn(async () => ({
      success: true as const,
      status: 'RUNNING' as const,
      taskId: 'task_1',
    })),
    resolveCircuitBreaker: vi.fn(async (_sid, _nid, action) => ({
      success: true as const,
      status: action === 'RESUME' ? ('RUNNING' as const) : ('CANCELLED' as const),
      taskId: 'task_1',
    })),
    getSessionFiles: vi.fn(async (id: string) => ({
      sessionId: id,
      files: [{ path: 'src/app.py', size: 12, content: 'print("hi")\n' }],
    })),
    subscribeEvents: vi.fn(async () => async () => {}),
    countActiveSandboxes: vi.fn(async () => 3),
    ...overrides,
  };
}

interface RawSseConnection {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  chunks: string[];
  waitForText: (needle: string, timeoutMs?: number) => Promise<string>;
  waitForEnd: (timeoutMs?: number) => Promise<string>;
  abort: () => void;
}

function openRawSse(
  port: number,
  pathWithQuery: string,
  headers: Record<string, string> = {}
): Promise<RawSseConnection> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathWithQuery,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: string[] = [];
        let ended = false;
        const waiters: Array<() => void> = [];

        const notify = () => {
          for (const fn of [...waiters]) fn();
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          notify();
        });
        res.on('end', () => {
          ended = true;
          notify();
        });
        res.on('close', () => {
          ended = true;
          notify();
        });

        const getAll = () => chunks.join('');

        const waitForText = (needle: string, timeoutMs = 3000): Promise<string> => {
          if (getAll().includes(needle)) {
            return Promise.resolve(getAll());
          }
          return new Promise((resWait, rejWait) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(check);
              if (idx >= 0) waiters.splice(idx, 1);
              rejWait(
                new Error(
                  `Timed out waiting for "${needle}" in SSE stream. Received:\n${getAll()}`
                )
              );
            }, timeoutMs);

            const check = () => {
              if (getAll().includes(needle)) {
                clearTimeout(timer);
                const idx = waiters.indexOf(check);
                if (idx >= 0) waiters.splice(idx, 1);
                resWait(getAll());
              }
            };
            waiters.push(check);
          });
        };

        const waitForEnd = (timeoutMs = 3000): Promise<string> => {
          if (ended) {
            return Promise.resolve(getAll());
          }
          return new Promise((resEnd, rejEnd) => {
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(check);
              if (idx >= 0) waiters.splice(idx, 1);
              rejEnd(new Error(`Timed out waiting for SSE stream end. Received:\n${getAll()}`));
            }, timeoutMs);

            const check = () => {
              if (ended) {
                clearTimeout(timer);
                const idx = waiters.indexOf(check);
                if (idx >= 0) waiters.splice(idx, 1);
                resEnd(getAll());
              }
            };
            waiters.push(check);
          });
        };

        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          chunks,
          waitForText,
          waitForEnd,
          abort: () => {
            req.destroy();
          },
        });
      }
    );

    req.on('error', (err) => {
      reject(err);
    });
    req.end();
  });
}

describe('buildServer (Fastify REST + SSE gateway)', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop()!;
      await app.close();
    }
  });

  async function setup(options: Parameters<typeof buildServer>[0]) {
    const app = await buildServer(options);
    apps.push(app);
    return app;
  }

  it('serves /health (default, healthy, degraded, throwing) and /metrics (fallback & injected)', async () => {
    const sm = createMockSessionManager();
    const app = await setup({ sessionManager: sm });

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({ status: 'ok' });

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.headers['content-type']).toContain('text/plain');
    expect(metricsRes.body).toContain('codepilot_active_sandboxes 3');
    expect(metricsRes.body).toContain('codepilot_sse_connections_active 0');

    // Degraded health check
    const degradedApp = await setup({
      sessionManager: sm,
      healthCheck: async () => ({ ok: false, details: { redis: false } }),
    });
    const degradedRes = await degradedApp.inject({ method: 'GET', url: '/health' });
    expect(degradedRes.statusCode).toBe(503);
    expect(degradedRes.json()).toMatchObject({ status: 'degraded', details: { redis: false } });

    // Throwing health check + custom MetricsProvider
    const customMetrics: MetricsProvider = {
      contentType: 'text/plain; version=0.0.4',
      renderMetrics: async () => 'custom_metric 42\n',
    };
    const throwingApp = await setup({
      sessionManager: sm,
      metrics: customMetrics,
      healthCheck: async () => {
        throw new Error('pg unreachable');
      },
    });
    const failHealth = await throwingApp.inject({ method: 'GET', url: '/health' });
    expect(failHealth.statusCode).toBe(503);
    expect(failHealth.json()).toMatchObject({ status: 'degraded', message: 'pg unreachable' });

    const customMetricsRes = await throwingApp.inject({ method: 'GET', url: '/metrics' });
    expect(customMetricsRes.statusCode).toBe(200);
    expect(customMetricsRes.body).toBe('custom_metric 42\n');
  });

  it('handles session CRUD, validation, and 400/404/413 error mapping', async () => {
    const sm = createMockSessionManager();
    const app = await setup({ sessionManager: sm });

    // POST /api/sessions with files & repoUrl
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: {
        files: { 'main.py': 'print(1)' },
        repoUrl: 'https://github.com/acme/demo',
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json()).toEqual({
      sessionId: 'sess_1',
      sandboxId: 'ctr_abc',
      status: 'READY',
    });

    // POST /api/sessions with empty body (no payload)
    const emptyCreate = await app.inject({ method: 'POST', url: '/api/sessions' });
    expect(emptyCreate.statusCode).toBe(201);

    // Validation errors -> 400
    const badFiles = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { files: { 'a.txt': 123 } },
    });
    expect(badFiles.statusCode).toBe(400);

    const badRepo = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { repoUrl: 'https://gitlab.com/acme/demo' },
    });
    expect(badRepo.statusCode).toBe(400);

    // Snapshot too large -> 413
    vi.mocked(sm.createSession).mockRejectedValueOnce(
      new WorkspaceSnapshotSizeLimitError('sess_big', 25_000_000, 20_000_000)
    );
    const tooBig = await app.inject({ method: 'POST', url: '/api/sessions', payload: {} });
    expect(tooBig.statusCode).toBe(413);

    // GET /api/sessions
    const listRes = await app.inject({ method: 'GET', url: '/api/sessions?limit=10' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().sessions).toHaveLength(1);
    expect(sm.listSessions).toHaveBeenCalledWith(10);

    const badLimit = await app.inject({ method: 'GET', url: '/api/sessions?limit=999' });
    expect(badLimit.statusCode).toBe(400);

    // GET /api/sessions/:id (found & 404)
    const detailRes = await app.inject({ method: 'GET', url: '/api/sessions/sess_1' });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json();
    expect(detail.session.sandboxId).toBe('ctr_abc');
    expect(detail.activeTask.id).toBe('task_1');
    expect(detail.waitingNodes).toHaveLength(1);
    expect(detail.pendingApprovals).toHaveLength(1);
    expect(detail.messages).toHaveLength(1);

    const notFoundDetail = await app.inject({ method: 'GET', url: '/api/sessions/missing' });
    expect(notFoundDetail.statusCode).toBe(404);

    // DELETE /api/sessions/:id (live, alreadyDestroyed, missing)
    const delLive = await app.inject({ method: 'DELETE', url: '/api/sessions/sess_1' });
    expect(delLive.statusCode).toBe(200);
    expect(delLive.json()).toEqual({
      success: true,
      status: 'DESTROYED',
      alreadyDestroyed: false,
    });

    vi.mocked(sm.destroySession).mockResolvedValueOnce(null);
    vi.mocked(sm.getSession).mockResolvedValueOnce({
      id: 'sess_1',
      status: 'DESTROYED',
      activeTaskId: null,
      repoUrl: null,
      createdAt: 1000,
      updatedAt: 2000,
    });
    const delAlready = await app.inject({ method: 'DELETE', url: '/api/sessions/sess_1' });
    expect(delAlready.statusCode).toBe(200);
    expect(delAlready.json().alreadyDestroyed).toBe(true);

    const delMissing = await app.inject({ method: 'DELETE', url: '/api/sessions/missing' });
    expect(delMissing.statusCode).toBe(404);
  });

  it('handles messages, approvals, circuit-breakers, files, and domain error codes', async () => {
    const sm = createMockSessionManager();
    const app = await setup({ sessionManager: sm });

    // POST /messages
    const msgOk = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/messages',
      payload: { content: 'Fix failing tests' },
    });
    expect(msgOk.statusCode).toBe(202);
    expect(msgOk.json()).toEqual({ messageId: 'msg_2', taskId: 'task_2', accepted: true });

    const msgEmpty = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/messages',
      payload: { content: '   ' },
    });
    expect(msgEmpty.statusCode).toBe(400);

    vi.mocked(sm.sendMessage).mockRejectedValueOnce(new SessionBusyError('sess_1'));
    const msgBusy = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/messages',
      payload: { content: 'hi' },
    });
    expect(msgBusy.statusCode).toBe(409);

    // POST /approvals/:approvalId
    const apprOk = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/approvals/appr_1',
      payload: { decision: 'APPROVE', reason: 'LGTM' },
    });
    expect(apprOk.statusCode).toBe(200);
    expect(apprOk.json()).toEqual({ success: true, status: 'RUNNING', taskId: 'task_1' });
    expect(sm.resolveApproval).toHaveBeenCalledWith('sess_1', 'appr_1', 'APPROVE', 'LGTM');

    const apprBad = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/approvals/appr_1',
      payload: { decision: 'MAYBE' },
    });
    expect(apprBad.statusCode).toBe(400);

    vi.mocked(sm.resolveApproval).mockRejectedValueOnce(
      new ApprovalConflictError('appr_1', 'SUCCEEDED')
    );
    const apprConflict = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/approvals/appr_1',
      payload: { decision: 'APPROVE' },
    });
    expect(apprConflict.statusCode).toBe(409);

    vi.mocked(sm.resolveApproval).mockRejectedValueOnce(new ApprovalNotFoundError('appr_missing'));
    const apprMissing = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/approvals/appr_missing',
      payload: { decision: 'REJECT' },
    });
    expect(apprMissing.statusCode).toBe(404);

    // POST /circuit-breakers/:nodeId
    const cbResume = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/circuit-breakers/cb_1',
      payload: { action: 'RESUME', reason: 'Try mocking DB' },
    });
    expect(cbResume.statusCode).toBe(200);
    expect(cbResume.json()).toEqual({ success: true, status: 'RUNNING', taskId: 'task_1' });

    const cbAbort = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/circuit-breakers/cb_1',
      payload: { action: 'ABORT' },
    });
    expect(cbAbort.statusCode).toBe(200);
    expect(cbAbort.json()).toEqual({ success: true, status: 'CANCELLED', taskId: 'task_1' });

    const cbBad = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/circuit-breakers/cb_1',
      payload: { action: 'RETRY' },
    });
    expect(cbBad.statusCode).toBe(400);

    vi.mocked(sm.resolveCircuitBreaker).mockRejectedValueOnce(new TaskNodeNotFoundError('cb_404'));
    const cbNotFound = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/circuit-breakers/cb_404',
      payload: { action: 'ABORT' },
    });
    expect(cbNotFound.statusCode).toBe(404);

    // GET /files
    const filesOk = await app.inject({ method: 'GET', url: '/api/sessions/sess_1/files' });
    expect(filesOk.statusCode).toBe(200);
    expect(filesOk.json().files).toHaveLength(1);

    vi.mocked(sm.getSessionFiles).mockRejectedValueOnce(new SessionStateError('Not ready'));
    const filesNotReady = await app.inject({ method: 'GET', url: '/api/sessions/sess_1/files' });
    expect(filesNotReady.statusCode).toBe(409);

    // Unhandled unexpected error -> 500 without leaking raw message
    vi.mocked(sm.getSessionFiles).mockRejectedValueOnce(new Error('secret db credentials leaked'));
    const unexpectedErr = await app.inject({ method: 'GET', url: '/api/sessions/sess_1/files' });
    expect(unexpectedErr.statusCode).toBe(500);
    expect(unexpectedErr.json()).toEqual({
      error: 'InternalServerError',
      message: 'Internal server error',
    });
  });

  it('rejects SSE requests with invalid Last-Event-ID (400) or missing session (404) before hijacking', async () => {
    const sm = createMockSessionManager();
    const app = await setup({ sessionManager: sm });

    const badHeader = await app.inject({
      method: 'GET',
      url: '/api/sessions/sess_1/stream',
      headers: { 'last-event-id': '-5' },
    });
    expect(badHeader.statusCode).toBe(400);

    const badQuery = await app.inject({
      method: 'GET',
      url: '/api/sessions/sess_1/stream?last_event_id=abc',
    });
    expect(badQuery.statusCode).toBe(400);

    const missingSession = await app.inject({
      method: 'GET',
      url: '/api/sessions/missing/stream',
    });
    expect(missingSession.statusCode).toBe(404);
    expect(sm.subscribeEvents).not.toHaveBeenCalled();
  });

  it('streams SSE catch-up + live events, preserves CORS headers, sends heartbeats, and unsubscribes on disconnect', async () => {
    let activeListener: SessionEventListener | null = null;
    let recordedLastEventId = -1;
    const unsubscribeSpy = vi.fn(async () => {
      activeListener = null;
    });
    const sseDeltas: number[] = [];

    const sm = createMockSessionManager({
      subscribeEvents: vi.fn(async (_sid, lastEventId, onEvent) => {
        recordedLastEventId = lastEventId;
        activeListener = onEvent;
        // Simulate immediate catch-up replay event
        await onEvent({
          eventId: lastEventId + 1,
          sessionId: 'sess_1',
          timestamp: 1000,
          type: 'text_delta',
          payload: { delta: 'replayed' },
        });
        return unsubscribeSpy;
      }),
    });

    const app = await setup({
      sessionManager: sm,
      sseHeartbeatMs: 40,
      metrics: {
        contentType: 'text/plain',
        renderMetrics: async () => '',
        onSseConnectionChange: (delta) => sseDeltas.push(delta),
      },
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    const conn = await openRawSse(address.port, '/api/sessions/sess_1/stream?last_event_id=10', {
      Origin: 'http://localhost:3000',
    });

    expect(conn.statusCode).toBe(200);
    expect(conn.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(conn.headers['cache-control']).toBe('no-cache, no-transform');
    expect(conn.headers['x-accel-buffering']).toBe('no');
    expect(conn.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(recordedLastEventId).toBe(10);

    // Wait for catch-up event and heartbeat
    const afterReplay = await conn.waitForText('replayed');
    expect(afterReplay).toContain('id: 11\nevent: text_delta\ndata: ');
    await conn.waitForText(':ping\n\n');

    // Push live event
    const liveEvent: SseEventEnvelope = {
      eventId: 12,
      sessionId: 'sess_1',
      timestamp: 1001,
      type: 'file_diff',
      payload: { filePath: 'app.py', originalContent: 'a', modifiedContent: 'b' },
    };
    await activeListener!(liveEvent);
    const afterLive = await conn.waitForText('file_diff');
    expect(afterLive).toContain(formatSseFrame(liveEvent));

    // Disconnect client and verify unsubscribe + metric decrement
    conn.abort();
    await vi.waitFor(() => {
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    });
    expect(sseDeltas).toEqual([1, -1]);
  });

  it('prefers Last-Event-ID header over query param, handles subscribe failures, and closes open streams promptly on app.close()', async () => {
    const receivedIds: number[] = [];
    const unsubscribeSpy = vi.fn(async () => {});
    const sseDeltas: number[] = [];

    const sm = createMockSessionManager({
      subscribeEvents: vi.fn(async (_sid, lastEventId) => {
        receivedIds.push(lastEventId);
        if (lastEventId === 99) {
          throw new Error('redis stream unavailable');
        }
        return unsubscribeSpy;
      }),
    });

    const app = await setup({
      sessionManager: sm,
      sseHeartbeatMs: 5000,
      metrics: {
        contentType: 'text/plain',
        renderMetrics: async () => '',
        onSseConnectionChange: (delta) => sseDeltas.push(delta),
      },
    });

    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    // 1. Subscribe failure emits session_error without `id:` and closes cleanly
    const errConn = await openRawSse(address.port, '/api/sessions/sess_1/stream?lastEventId=5', {
      'Last-Event-ID': '99',
    });
    const errBody = await errConn.waitForEnd();
    expect(receivedIds[0]).toBe(99);
    expect(errBody).toContain('event: session_error\ndata: ');
    expect(errBody).toContain('redis stream unavailable');
    expect(errBody).not.toContain('id: 99');

    // 2. Open live SSE stream is cleanly closed by app.close() via preClose hook without hanging
    const liveConn = await openRawSse(address.port, '/api/sessions/sess_1/stream', {
      'Last-Event-ID': '42',
    });
    await liveConn.waitForText(':connected\n\n');
    expect(receivedIds[1]).toBe(42);

    // Pop before explicit close so afterEach does not double-close
    apps.pop();
    await app.close();
    await liveConn.waitForEnd();

    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(sseDeltas).toEqual([1, -1, 1, -1]);
  });

  it('validates traversal file paths (400), allows empty JSON bodies, rejects malformed JSON (400), and blocks SSE on DESTROYED sessions (409)', async () => {
    const sm = createMockSessionManager();
    const app = await setup({ sessionManager: sm });

    // Path traversal or workspace root in files -> 400 (not 500)
    const traversal = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { files: { '../etc/passwd': 'evil' } },
    });
    expect(traversal.statusCode).toBe(400);

    const rootTarget = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      payload: { files: { '.': 'root' } },
    });
    expect(rootTarget.statusCode).toBe(400);

    // Empty body with Content-Type: application/json is accepted on POST /api/sessions and DELETE
    const emptyJsonCreate = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(emptyJsonCreate.statusCode).toBe(201);

    const emptyJsonDelete = await app.inject({
      method: 'DELETE',
      url: '/api/sessions/sess_1',
      headers: { 'content-type': 'application/json' },
      payload: '',
    });
    expect(emptyJsonDelete.statusCode).toBe(200);

    // Malformed non-empty JSON -> 400
    const badJson = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess_1/messages',
      headers: { 'content-type': 'application/json' },
      payload: '{not-valid-json',
    });
    expect(badJson.statusCode).toBe(400);

    // SSE on DESTROYED session -> 409 before hijacking
    vi.mocked(sm.getSession).mockResolvedValueOnce({
      id: 'sess_dead',
      status: 'DESTROYED',
      activeTaskId: null,
      repoUrl: null,
      createdAt: 1000,
      updatedAt: 2000,
    });
    const destroyedStream = await app.inject({
      method: 'GET',
      url: '/api/sessions/sess_dead/stream',
    });
    expect(destroyedStream.statusCode).toBe(409);
    expect(sm.subscribeEvents).not.toHaveBeenCalled();
  });

  it('awaits in-flight subscribeEvents settlement and unsubscribes cleanly when app.close() races with subscribe', async () => {
    let resolveSub!: (unsub: () => Promise<void>) => void;
    let subStarted!: () => void;
    const subStartedPromise = new Promise<void>((r) => {
      subStarted = r;
    });
    const unsubscribeSpy = vi.fn(async () => {});

    const sm = createMockSessionManager({
      subscribeEvents: vi.fn(
        () =>
          new Promise<() => Promise<void>>((resolve) => {
            resolveSub = resolve;
            subStarted();
          })
      ),
    });

    const app = await setup({ sessionManager: sm, sseHeartbeatMs: 5000 });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }

    const conn = await openRawSse(address.port, '/api/sessions/sess_1/stream');
    await conn.waitForText(':connected\n\n');
    await subStartedPromise;

    // Trigger app.close() while subscribeEvents is still pending
    apps.pop();
    let closeResolved = false;
    const closePromise = app.close().then(() => {
      closeResolved = true;
    });

    // Socket should close immediately while close() waits for in-flight subscribeEvents to finish
    await conn.waitForEnd();
    expect(closeResolved).toBe(false);

    // Now resolve subscribeEvents -> cleanup must invoke unsubscribeSpy before close() resolves
    resolveSub(unsubscribeSpy);
    await closePromise;

    expect(closeResolved).toBe(true);
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });

  it('runs full-stack HTTP + SSE lifecycle against real CodePilotSessionManager (PGlite + Redis bus)', async () => {
    const pglite = new PGlite();
    const db = new Database({ drizzleDb: drizzle(pglite, { schema }) });
    await db.init();

    // Minimal in-process Redis command + pubsub bus
    const kv = new Map<string, string>();
    const streams = new Map<string, [string, string[]][]>();
    const subscribed = new Set<string>();
    const listeners = new Set<(ch: string, msg: string) => void>();
    let seq = 0;

    const cmdClient: RedisCommandClientLike = {
      status: 'ready',
      ping: async () => 'PONG',
      incr: async (key) => {
        const next = Number(kv.get(key) ?? '0') + 1;
        kv.set(key, String(next));
        return next;
      },
      xadd: async (key, ...args) => {
        const starIdx = args.indexOf('*');
        const fields = starIdx >= 0 ? args.slice(starIdx + 1) : args;
        seq += 1;
        const arr = streams.get(key) ?? [];
        arr.push([`${Date.now()}-${seq}`, fields]);
        streams.set(key, arr);
        return `${Date.now()}-${seq}`;
      },
      xrange: async (key) => [...(streams.get(key) ?? [])],
      publish: async (ch, msg) => {
        if (!subscribed.has(ch)) return 0;
        for (const fn of [...listeners]) fn(ch, msg);
        return 1;
      },
      expire: async () => 1,
      get: async (key) => kv.get(key) ?? null,
      set: async (key, value) => {
        if (kv.has(key)) return null;
        kv.set(key, value);
        return 'OK';
      },
      evalsha: async () => {
        throw new Error('NOSCRIPT');
      },
      call: async (cmd, ...args) => {
        if (String(cmd).toLowerCase() === 'eval') {
          const script = String(args[0]);
          const key = String(args[2]);
          const val = String(args[3]);
          if (script.includes('del') && kv.get(key) === val) {
            kv.delete(key);
            return 1;
          }
          if (script.includes('pexpire') && kv.get(key) === val) {
            return 1;
          }
          return 0;
        }
        return null;
      },
      del: async (...keys) => {
        let count = 0;
        for (const k of keys) {
          if (kv.delete(k)) count += 1;
          if (streams.delete(k)) count += 1;
        }
        return count;
      },
      quit: async () => 'OK',
    };

    const subClient: RedisSubscriberClientLike = {
      ping: async () => 'PONG',
      subscribe: async (...channels) => {
        for (const ch of channels) subscribed.add(ch);
        return channels.length;
      },
      unsubscribe: async (...channels) => {
        for (const ch of channels) subscribed.delete(ch);
        return 0;
      },
      on: (_ev, fn) => {
        listeners.add(fn);
      },
      off: (_ev, fn) => {
        listeners.delete(fn);
      },
      quit: async () => 'OK',
    };

    const redis = new RedisConnection({ redisClient: cmdClient, subscriberClient: subClient });
    await redis.init();

    const filesMap = new Map<string, string>();
    let sandboxCounter = 0;
    const sandboxFactory: SandboxFactory = ({ sessionId }) => {
      let id: string | null = null;
      let destroyed = false;
      const fake = {
        sessionId,
        commandTimeoutMs: 30_000,
        get id() {
          return id;
        },
        get isDestroyed() {
          return destroyed;
        },
        start: async (initial?: Record<string, string>) => {
          sandboxCounter += 1;
          id = `ctr_e2e_${sandboxCounter}`;
          for (const [k, v] of Object.entries(initial ?? {})) {
            filesMap.set(k, v);
          }
          return id;
        },
        attach: async (cid: string) => {
          if (destroyed || !cid) return { attached: false as const, reason: 'not_found' as const };
          id = cid;
          return { attached: true as const };
        },
        detach: () => {},
        pauseIdleTimer: () => {},
        resumeIdleTimer: () => {},
        destroy: async () => {
          destroyed = true;
        },
        removeById: async () => {
          destroyed = true;
        },
        readFileOrNull: async (p: string) => filesMap.get(p.replace(/^\/workspace\//, '')) ?? null,
        readFile: async (p: string) => filesMap.get(p.replace(/^\/workspace\//, '')) ?? '',
        writeFile: async (p: string, c: string) => {
          filesMap.set(p.replace(/^\/workspace\//, ''), c);
        },
        listFiles: async () =>
          Array.from(filesMap.entries()).map(([p, c]) => ({
            path: p,
            size: Buffer.byteLength(c, 'utf8'),
          })),
        exportWorkspaceSnapshot: async () =>
          packWorkspaceSnapshotToTar(Object.fromEntries(filesMap.entries())),
        restoreWorkspaceSnapshot: async () => {},
        exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 }),
      };
      return fake as unknown as HardenedDockerSandbox;
    };

    const sessionManager = new CodePilotSessionManager({
      db,
      lockManager: new SessionLockManager(redis),
      eventCache: new EventCacheStore(redis),
      sandboxFactory,
      agentRunner: async (ctx) => {
        await ctx.onEvent('thought_delta', { delta: 'thinking...' });
        await ctx.onEvent('text_delta', { delta: 'All tests fixed!' });
        return {
          outcome: 'completed',
          assistantText: 'All tests fixed!',
        };
      },
    });

    try {
      const app = await setup({ sessionManager, sseHeartbeatMs: 5000 });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }

      // 1. Create session
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        payload: { files: { 'app.py': 'def f(): return 1\n' } },
      });
      expect(createRes.statusCode).toBe(201);
      const { sessionId, sandboxId } = createRes.json();
      expect(sandboxId).toBe('ctr_e2e_1');

      // 2. Metrics reports 1 active sandbox
      const m1 = await app.inject({ method: 'GET', url: '/metrics' });
      expect(m1.body).toContain('codepilot_active_sandboxes 1');

      // 3. Read workspace files
      const filesRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}/files` });
      expect(filesRes.statusCode).toBe(200);
      expect(filesRes.json().files).toEqual([
        { path: 'app.py', size: 18, content: 'def f(): return 1\n' },
      ]);

      // 4. Open SSE stream and send a message
      const sse = await openRawSse(address.port, `/api/sessions/${sessionId}/stream`);
      await sse.waitForText(':connected\n\n');

      const msgRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${sessionId}/messages`,
        payload: { content: 'Fix app.py' },
      });
      expect(msgRes.statusCode).toBe(202);

      const streamOutput = await sse.waitForText('event: done');
      expect(streamOutput).toContain('event: thought_delta');
      expect(streamOutput).toContain('All tests fixed!');
      sse.abort();

      await sessionManager.waitForBackgroundRuns();

      // 5. Reconnect with Last-Event-ID: 1 -> skips eventId 1 (thought_delta), replays eventId >= 2
      const replayConn = await openRawSse(address.port, `/api/sessions/${sessionId}/stream`, {
        'Last-Event-ID': '1',
      });
      const replayed = await replayConn.waitForText('event: done');
      expect(replayed).not.toContain('id: 1\n');
      expect(replayed).toContain('id: 2\nevent: text_delta');
      replayConn.abort();

      // 6. Session detail reflects persisted messages & completed task
      const detailRes = await app.inject({ method: 'GET', url: `/api/sessions/${sessionId}` });
      expect(detailRes.statusCode).toBe(200);
      expect(detailRes.json().messages).toHaveLength(2);
      expect(detailRes.json().session.sandboxId).toBe('ctr_e2e_1');

      // 7. Destroy session -> metrics drops back to 0 active sandboxes
      const delRes = await app.inject({ method: 'DELETE', url: `/api/sessions/${sessionId}` });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({
        success: true,
        status: 'DESTROYED',
        alreadyDestroyed: false,
      });

      const m2 = await app.inject({ method: 'GET', url: '/metrics' });
      expect(m2.body).toContain('codepilot_active_sandboxes 0');
    } finally {
      await sessionManager.shutdown();
      await redis.close();
      await db.close();
      await pglite.close();
    }
  });
});
