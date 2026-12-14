import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors, { type FastifyCorsOptions } from '@fastify/cors';
import { Gauge, Registry } from 'prom-client';
import { parseGithubRepoUrl } from './extensions/github-mcp.js';
import {
  SandboxSnapshotTooLargeError,
  WORKSPACE_ROOT,
  resolveWorkspacePath,
} from './sandbox/docker-sandbox.js';
import {
  ApprovalConflictError,
  ApprovalNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
  SessionStateError,
  TaskNodeNotFoundError,
  type CodePilotSessionManager,
} from './session-manager.js';
import type { ApprovalDecision, SseEventEnvelope } from './storage/index.js';
import {
  TaskStateTransitionError,
  WorkspaceSnapshotSizeLimitError,
} from './task-coordinator.js';

export const DEFAULT_SSE_HEARTBEAT_MS = 15_000;
export const DEFAULT_SSE_DRAIN_TIMEOUT_MS = 30_000;
export const MAX_SESSIONS_LIST_LIMIT = 200;

export type SessionManagerLike = Pick<
  CodePilotSessionManager,
  | 'createSession'
  | 'listSessions'
  | 'getSession'
  | 'getActiveSandbox'
  | 'listMessages'
  | 'listTasks'
  | 'listTaskNodes'
  | 'listPendingApprovals'
  | 'destroySession'
  | 'sendMessage'
  | 'resolveApproval'
  | 'resolveCircuitBreaker'
  | 'getSessionFiles'
  | 'subscribeEvents'
  | 'countActiveSandboxes'
>;

export interface MetricsProvider {
  readonly contentType: string;
  renderMetrics(): Promise<string>;
  onSseConnectionChange?(delta: number): void;
}

export interface HealthCheckResult {
  ok: boolean;
  details?: Record<string, unknown>;
}

export interface BuildServerOptions {
  sessionManager: SessionManagerLike;
  metrics?: MetricsProvider;
  healthCheck?: () => Promise<HealthCheckResult>;
  corsOrigin?: FastifyCorsOptions['origin'];
  sseHeartbeatMs?: number;
  sseDrainTimeoutMs?: number;
  logger?: boolean;
  bodyLimit?: number;
}

export class BadRequestError extends Error {
  public readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseNonNegativeInt(raw: string, fieldName: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new BadRequestError(`Invalid ${fieldName}: expected a non-negative integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new BadRequestError(`Invalid ${fieldName}: out of safe integer range.`);
  }
  return parsed;
}

function parseLastEventId(request: FastifyRequest): number {
  const headerVal = request.headers['last-event-id'];
  const headerStr = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (typeof headerStr === 'string' && headerStr.trim().length > 0) {
    return parseNonNegativeInt(headerStr, 'Last-Event-ID');
  }

  const query = (request.query ?? {}) as Record<string, unknown>;
  const rawQuery = query.lastEventId ?? query.last_event_id;
  if (rawQuery === undefined || rawQuery === null || rawQuery === '') {
    return 0;
  }
  if (typeof rawQuery !== 'string') {
    throw new BadRequestError('Invalid lastEventId query parameter.');
  }
  return parseNonNegativeInt(rawQuery, 'lastEventId');
}

function parseListLimit(raw: unknown): number {
  if (raw === undefined || raw === null || raw === '') {
    return 50;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    throw new BadRequestError('Invalid limit query parameter.');
  }
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) {
    throw new BadRequestError('Invalid limit: expected a positive integer.');
  }
  const n = Number(str);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_SESSIONS_LIST_LIMIT) {
    throw new BadRequestError(`Invalid limit: must be between 1 and ${MAX_SESSIONS_LIST_LIMIT}.`);
  }
  return n;
}

function parseCreateSessionBody(body: unknown): {
  files?: Record<string, string>;
  repoUrl?: string;
} {
  if (body === undefined || body === null) {
    return {};
  }
  if (!isPlainRecord(body)) {
    throw new BadRequestError('Request body must be a JSON object.');
  }

  let files: Record<string, string> | undefined;
  if (body.files !== undefined) {
    if (!isPlainRecord(body.files)) {
      throw new BadRequestError('Field "files" must be an object mapping file paths to string contents.');
    }
    const validatedFiles: Record<string, string> = {};
    for (const [filePath, content] of Object.entries(body.files)) {
      if (typeof filePath !== 'string' || filePath.trim().length === 0) {
        throw new BadRequestError('Field "files" cannot contain empty file paths.');
      }
      if (typeof content !== 'string') {
        throw new BadRequestError(`File content for "${filePath}" must be a string.`);
      }
      let resolvedPath: string;
      try {
        resolvedPath = resolveWorkspacePath(filePath);
      } catch (err) {
        throw new BadRequestError(
          err instanceof Error ? err.message : `Invalid file path "${filePath}".`
        );
      }
      if (resolvedPath === WORKSPACE_ROOT) {
        throw new BadRequestError(`Cannot write a file to workspace root "${filePath}".`);
      }
      validatedFiles[filePath] = content;
    }
    files = validatedFiles;
  }

  let repoUrl: string | undefined;
  if (body.repoUrl !== undefined && body.repoUrl !== null) {
    if (typeof body.repoUrl !== 'string') {
      throw new BadRequestError('Field "repoUrl" must be a string.');
    }
    const trimmed = body.repoUrl.trim();
    if (trimmed.length > 0) {
      try {
        parseGithubRepoUrl(trimmed);
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : 'Invalid repoUrl.');
      }
      repoUrl = trimmed;
    }
  }

  return {
    ...(files !== undefined ? { files } : {}),
    ...(repoUrl !== undefined ? { repoUrl } : {}),
  };
}

function parseSendMessageBody(body: unknown): { content: string } {
  if (!isPlainRecord(body)) {
    throw new BadRequestError('Request body must be a JSON object.');
  }
  if (typeof body.content !== 'string' || body.content.trim().length === 0) {
    throw new BadRequestError('Field "content" must be a non-empty string.');
  }
  return { content: body.content };
}

function parseApprovalBody(body: unknown): { decision: ApprovalDecision; reason?: string } {
  if (!isPlainRecord(body)) {
    throw new BadRequestError('Request body must be a JSON object.');
  }
  if (body.decision !== 'APPROVE' && body.decision !== 'REJECT') {
    throw new BadRequestError('Field "decision" must be "APPROVE" or "REJECT".');
  }
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    throw new BadRequestError('Field "reason" must be a string.');
  }
  return {
    decision: body.decision,
    ...(body.reason !== undefined ? { reason: body.reason } : {}),
  };
}

function parseCircuitBreakerBody(body: unknown): { action: 'RESUME' | 'ABORT'; reason?: string } {
  if (!isPlainRecord(body)) {
    throw new BadRequestError('Request body must be a JSON object.');
  }
  if (body.action !== 'RESUME' && body.action !== 'ABORT') {
    throw new BadRequestError('Field "action" must be "RESUME" or "ABORT".');
  }
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    throw new BadRequestError('Field "reason" must be a string.');
  }
  return {
    action: body.action,
    ...(body.reason !== undefined ? { reason: body.reason } : {}),
  };
}

function parseDeleteSessionBody(body: unknown): { reason?: string } {
  if (body === undefined || body === null) {
    return {};
  }
  if (!isPlainRecord(body)) {
    throw new BadRequestError('Request body must be a JSON object.');
  }
  if (body.reason !== undefined && typeof body.reason !== 'string') {
    throw new BadRequestError('Field "reason" must be a string.');
  }
  return body.reason !== undefined ? { reason: body.reason } : {};
}

export function formatSseFrame(envelope: SseEventEnvelope): string {
  const safeEvent = envelope.type.replace(/[\r\n]/g, '');
  const data = JSON.stringify(envelope);
  return `id: ${envelope.eventId}\nevent: ${safeEvent}\ndata: ${data}\n\n`;
}

function collectReplyHeaders(reply: FastifyReply): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, val] of Object.entries(reply.getHeaders())) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      headers[key] = val.map((item) => String(item));
    } else {
      headers[key] = String(val);
    }
  }
  return headers;
}

function createFallbackMetrics(sessionManager: SessionManagerLike): MetricsProvider {
  const registry = new Registry();
  const sseActive = new Gauge({
    name: 'codepilot_sse_connections_active',
    help: 'Number of currently open SSE client streams on this replica',
    registers: [registry],
  });
  new Gauge({
    name: 'codepilot_active_sandboxes',
    help: 'Authoritative cluster-wide count of ACTIVE sandboxes from PostgreSQL',
    registers: [registry],
    async collect() {
      const count = await sessionManager.countActiveSandboxes();
      this.set(count);
    },
  });

  let activeCount = 0;
  return {
    get contentType() {
      return registry.contentType;
    },
    renderMetrics: () => registry.metrics(),
    onSseConnectionChange(delta: number) {
      activeCount = Math.max(0, activeCount + delta);
      sseActive.set(activeCount);
    },
  };
}

function mapErrorResponse(err: unknown): { statusCode: number; error: string; message: string } | null {
  if (
    err instanceof BadRequestError ||
    err instanceof SessionNotFoundError ||
    err instanceof ApprovalNotFoundError ||
    err instanceof TaskNodeNotFoundError ||
    err instanceof SessionBusyError ||
    err instanceof SessionStateError ||
    err instanceof ApprovalConflictError
  ) {
    return {
      statusCode: err.statusCode,
      error: err.name,
      message: err.message,
    };
  }

  if (
    err instanceof WorkspaceSnapshotSizeLimitError ||
    err instanceof SandboxSnapshotTooLargeError
  ) {
    return {
      statusCode: 413,
      error: err.name,
      message: err.message,
    };
  }

  if (err instanceof TaskStateTransitionError) {
    return {
      statusCode: 409,
      error: err.name,
      message: err.message,
    };
  }

  if (err && typeof err === 'object') {
    const maybe = err as { statusCode?: unknown; validation?: unknown; message?: unknown; name?: unknown };
    if (maybe.validation || maybe.statusCode === 400) {
      return {
        statusCode: 400,
        error: 'BadRequestError',
        message: typeof maybe.message === 'string' ? maybe.message : 'Bad request',
      };
    }
    if (maybe.statusCode === 413) {
      return {
        statusCode: 413,
        error: 'PayloadTooLargeError',
        message: typeof maybe.message === 'string' ? maybe.message : 'Request body too large',
      };
    }
    if (maybe.statusCode === 415) {
      return {
        statusCode: 415,
        error: 'UnsupportedMediaTypeError',
        message: typeof maybe.message === 'string' ? maybe.message : 'Unsupported media type',
      };
    }
  }

  return null;
}

/**
 * Builds the Fastify HTTP + SSE gateway exposing CodePilot's REST API,
 * multiplexed SSE stream with Last-Event-ID catch-up & heartbeat, and Prometheus `/metrics`.
 */
export async function buildServer(options: BuildServerOptions): Promise<FastifyInstance> {
  const {
    sessionManager,
    healthCheck,
    corsOrigin = true,
    sseHeartbeatMs = DEFAULT_SSE_HEARTBEAT_MS,
    sseDrainTimeoutMs = DEFAULT_SSE_DRAIN_TIMEOUT_MS,
    logger = false,
    bodyLimit = 25 * 1024 * 1024, // Supports initial file dicts up to 25MB (snapshot limit is 20MB)
  } = options;

  const metrics = options.metrics ?? createFallbackMetrics(sessionManager);

  const app = Fastify({
    logger,
    bodyLimit,
  });

  // Allow empty bodies with `Content-Type: application/json` (common on POST /api/sessions and DELETE)
  // while keeping strict JSON parsing and 400 errors for malformed non-empty JSON payloads.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (raw.trim().length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(
        new BadRequestError(
          err instanceof Error ? `Invalid JSON body: ${err.message}` : 'Invalid JSON body.'
        )
      );
    }
  });

  await app.register(cors, {
    origin: corsOrigin,
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Last-Event-ID', 'Cache-Control', 'Authorization'],
    exposedHeaders: ['Last-Event-ID'],
  });

  const activeSseClosers = new Set<() => Promise<void>>();
  let serverClosing = false;

  const closeAllSseStreams = async (): Promise<void> => {
    serverClosing = true;
    const closers = [...activeSseClosers];
    await Promise.allSettled(closers.map((close) => close()));
  };

  app.addHook('preClose', async () => {
    await closeAllSseStreams();
  });

  app.addHook('onClose', async () => {
    await closeAllSseStreams();
  });

  app.setErrorHandler((err, request, reply) => {
    if (reply.raw.headersSent) {
      request.log.error({ err }, 'Error occurred after response headers were already sent');
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
      return;
    }

    const mapped = mapErrorResponse(err);
    if (mapped) {
      void reply.code(mapped.statusCode).send({
        error: mapped.error,
        message: mapped.message,
      });
      return;
    }

    request.log.error({ err }, 'Unhandled server error');
    void reply.code(500).send({
      error: 'InternalServerError',
      message: 'Internal server error',
    });
  });

  app.get('/health', async (_request, reply) => {
    if (!healthCheck) {
      return reply.code(200).send({
        status: 'ok',
        timestamp: Date.now(),
      });
    }

    try {
      const result = await healthCheck();
      return reply.code(result.ok ? 200 : 503).send({
        status: result.ok ? 'ok' : 'degraded',
        timestamp: Date.now(),
        ...(result.details ? { details: result.details } : {}),
      });
    } catch (err) {
      return reply.code(503).send({
        status: 'degraded',
        timestamp: Date.now(),
        message: err instanceof Error ? err.message : 'Health check failed',
      });
    }
  });

  app.get('/metrics', async (_request, reply) => {
    const body = await metrics.renderMetrics();
    return reply.code(200).header('content-type', metrics.contentType).send(body);
  });

  app.post('/api/sessions', async (request, reply) => {
    const input = parseCreateSessionBody(request.body);
    const created = await sessionManager.createSession(input);
    return reply.code(201).send(created);
  });

  app.get('/api/sessions', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const limit = parseListLimit(query.limit);
    const sessions = await sessionManager.listSessions(limit);
    return reply.code(200).send({ sessions });
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params;
    const session = await sessionManager.getSession(id);
    if (!session) {
      throw new SessionNotFoundError(id);
    }

    const [activeSandbox, messages, tasks, pendingApprovals, activeTaskNodes] = await Promise.all([
      sessionManager.getActiveSandbox(id),
      sessionManager.listMessages(id),
      sessionManager.listTasks(id),
      sessionManager.listPendingApprovals(id),
      session.activeTaskId ? sessionManager.listTaskNodes(session.activeTaskId) : Promise.resolve([]),
    ]);

    const activeTask = session.activeTaskId
      ? (tasks.find((task) => task.id === session.activeTaskId) ?? null)
      : null;
    const waitingNodes = activeTaskNodes.filter((node) => node.status === 'WAITING');

    return reply.code(200).send({
      session: {
        ...session,
        sandboxId: activeSandbox?.id ?? null,
      },
      activeSandbox,
      activeTask,
      waitingNodes,
      pendingApprovals,
      messages,
      tasks,
    });
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const { id } = request.params;
    const { reason } = parseDeleteSessionBody(request.body);
    const destroyed = await sessionManager.destroySession(id, reason);

    if (!destroyed) {
      const existing = await sessionManager.getSession(id);
      if (!existing) {
        throw new SessionNotFoundError(id);
      }
      return reply.code(200).send({
        success: true,
        status: 'DESTROYED',
        alreadyDestroyed: true,
      });
    }

    return reply.code(200).send({
      success: true,
      status: 'DESTROYED',
      alreadyDestroyed: false,
    });
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/messages', async (request, reply) => {
    const { id } = request.params;
    const { content } = parseSendMessageBody(request.body);
    const result = await sessionManager.sendMessage(id, content);
    return reply.code(202).send(result);
  });

  app.post<{ Params: { id: string; approvalId: string } }>(
    '/api/sessions/:id/approvals/:approvalId',
    async (request, reply) => {
      const { id, approvalId } = request.params;
      const { decision, reason } = parseApprovalBody(request.body);
      const result = await sessionManager.resolveApproval(id, approvalId, decision, reason);
      return reply.code(200).send(result);
    }
  );

  app.post<{ Params: { id: string; nodeId: string } }>(
    '/api/sessions/:id/circuit-breakers/:nodeId',
    async (request, reply) => {
      const { id, nodeId } = request.params;
      const { action, reason } = parseCircuitBreakerBody(request.body);
      const result = await sessionManager.resolveCircuitBreaker(id, nodeId, action, reason);
      return reply.code(200).send(result);
    }
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id/files', async (request, reply) => {
    const { id } = request.params;
    const result = await sessionManager.getSessionFiles(id);
    return reply.code(200).send(result);
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/stream', async (request, reply) => {
    const { id } = request.params;
    const lastEventId = parseLastEventId(request);

    if (serverClosing) {
      throw new SessionStateError('Server is shutting down.');
    }

    const session = await sessionManager.getSession(id);
    if (!session) {
      throw new SessionNotFoundError(id);
    }
    if (session.status === 'DESTROYED') {
      throw new SessionStateError(`Session ${id} has been destroyed.`);
    }

    if (serverClosing) {
      throw new SessionStateError('Server is shutting down.');
    }

    const forwardedHeaders = collectReplyHeaders(reply);
    reply.hijack();

    const rawRes = reply.raw;
    const rawReq = request.raw;

    if (rawReq.aborted || rawRes.writableEnded || rawRes.destroyed) {
      return;
    }

    rawRes.writeHead(200, {
      ...forwardedHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    rawRes.flushHeaders?.();
    rawRes.write(':connected\n\n');

    let closed = false;
    let unsubscribe: (() => Promise<void>) | null = null;
    let subscribeInFlight: Promise<void> | null = null;
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let cleanupPromise: Promise<void> | null = null;
    let metricIncremented = false;

    const safeMetricDelta = (delta: number) => {
      try {
        metrics.onSseConnectionChange?.(delta);
      } catch {
        // Metrics errors must never crash SSE lifecycle cleanup
      }
    };

    const cleanup = (): Promise<void> => {
      if (cleanupPromise) {
        return cleanupPromise;
      }
      closed = true;
      activeSseClosers.delete(cleanup);

      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }

      rawReq.off('aborted', onDisconnect);
      rawRes.off('close', onDisconnect);
      rawRes.off('error', onDisconnect);

      if (metricIncremented) {
        metricIncremented = false;
        safeMetricDelta(-1);
      }

      // Close HTTP response promptly so server.close() never blocks on an open socket,
      // then wait for any in-flight subscribeEvents() and unsubscribe cleanly.
      if (!rawRes.destroyed) {
        if (rawRes.writableNeedDrain) {
          rawRes.destroy();
        } else if (!rawRes.writableEnded) {
          rawRes.end();
        }
      }

      cleanupPromise = (async () => {
        if (subscribeInFlight) {
          await subscribeInFlight.catch(() => {});
        }
        const unsub = unsubscribe;
        unsubscribe = null;
        if (unsub) {
          try {
            await unsub();
          } catch (err) {
            request.log.warn({ err, sessionId: id }, 'Error unsubscribing SSE listener');
          }
        }
      })();

      return cleanupPromise;
    };

    const onDisconnect = () => {
      void cleanup();
    };

    rawReq.on('aborted', onDisconnect);
    rawRes.on('close', onDisconnect);
    rawRes.on('error', onDisconnect);

    activeSseClosers.add(cleanup);
    metricIncremented = true;
    safeMetricDelta(1);

    if (sseHeartbeatMs > 0) {
      heartbeatTimer = setInterval(() => {
        if (closed || rawRes.writableEnded || rawRes.destroyed) {
          void cleanup();
          return;
        }
        // Skip heartbeat while socket buffer is already backpressured to avoid unbounded memory growth.
        if (rawRes.writableNeedDrain) {
          return;
        }
        try {
          rawRes.write(':ping\n\n');
        } catch {
          void cleanup();
        }
      }, sseHeartbeatMs);
      heartbeatTimer.unref?.();
    }

    const writeChunk = async (frame: string): Promise<void> => {
      if (closed || rawRes.writableEnded || rawRes.destroyed) {
        return;
      }

      let canContinue: boolean;
      try {
        canContinue = rawRes.write(frame);
      } catch {
        // Do not await cleanup() here: writeChunk may be called synchronously during
        // subscribeEvents() catch-up, while cleanup() awaits subscribeInFlight.
        void cleanup();
        return;
      }

      if (canContinue) {
        return;
      }

      await new Promise<void>((resolve) => {
        let settled = false;
        let drainTimer: NodeJS.Timeout | null = null;

        const finish = (timedOut = false) => {
          if (settled) return;
          settled = true;
          if (drainTimer) clearTimeout(drainTimer);
          rawRes.off('drain', onDrain);
          rawRes.off('close', onEnd);
          rawRes.off('error', onEnd);
          if (timedOut) {
            void cleanup();
            if (!rawRes.destroyed) {
              rawRes.destroy();
            }
          }
          resolve();
        };

        const onDrain = () => finish(false);
        const onEnd = () => finish(false);

        rawRes.once('drain', onDrain);
        rawRes.once('close', onEnd);
        rawRes.once('error', onEnd);

        if (sseDrainTimeoutMs > 0) {
          drainTimer = setTimeout(() => finish(true), sseDrainTimeoutMs);
          drainTimer.unref?.();
        }
      });
    };

    let resolveSubscribe!: () => void;
    subscribeInFlight = new Promise<void>((resolve) => {
      resolveSubscribe = resolve;
    });

    try {
      const subUnsub = await sessionManager.subscribeEvents(id, lastEventId, async (envelope) => {
        if (closed) {
          return;
        }
        await writeChunk(formatSseFrame(envelope));
      });

      unsubscribe = subUnsub;
      resolveSubscribe();

      if (closed || serverClosing) {
        await cleanup();
        return;
      }
    } catch (err) {
      resolveSubscribe();
      request.log.error({ err, sessionId: id }, 'Failed to subscribe SSE stream');
      if (!closed && !rawRes.writableEnded && !rawRes.destroyed) {
        const errorEnvelope = {
          eventId: null,
          sessionId: id,
          timestamp: Date.now(),
          type: 'session_error' as const,
          payload: {
            message: err instanceof Error ? err.message : 'Failed to subscribe to session stream.',
          },
        };
        try {
          // Omit `id:` so EventSource preserves its last persisted Last-Event-ID cursor.
          rawRes.write(`event: session_error\ndata: ${JSON.stringify(errorEnvelope)}\n\n`);
        } catch {
          // Ignore write errors during failure teardown
        }
      }
      await cleanup();
    }
  });

  return app;
}
