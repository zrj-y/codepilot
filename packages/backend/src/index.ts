import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { sql } from 'drizzle-orm';
import type Docker from 'dockerode';
import type { FastifyInstance } from 'fastify';
import { GithubMcpClient } from './extensions/github-mcp.js';
import {
  initLangfuseTracing,
  loadLangfuseConfig,
  type LangfuseConfig,
  type LangfuseTracingHandle,
} from './observability/langfuse.js';
import type { AgentRunner } from './pi-agent-runner.js';
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_SANDBOX_IMAGE,
  HardenedDockerSandbox,
  createDockerClient,
  verifySandboxRuntimeGate,
} from './sandbox/docker-sandbox.js';
import {
  DEFAULT_SSE_HEARTBEAT_MS,
  buildServer,
  type MetricsProvider,
} from './server.js';
import {
  CodePilotSessionManager,
  DEFAULT_REAPER_INTERVAL_MS,
  type SandboxFactory,
  type SessionManagerMetricsHooks,
} from './session-manager.js';
import {
  DEFAULT_DATABASE_URL,
  DEFAULT_REDIS_URL,
  Database,
  EventCacheStore,
  RedisConnection,
  SessionLockManager,
} from './storage/index.js';

export const DEFAULT_PORT = 8000;
export const DEFAULT_HOST = '0.0.0.0';
export const DEFAULT_REAPER_JITTER_MS = 5_000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_000;

export interface BackendRuntimeConfig {
  nodeEnv: string;
  host: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  sandboxImage: string;
  sandboxRuntime: string;
  dockerHost?: string;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  githubToken?: string;
  langfuse: LangfuseConfig;
  corsOrigin: boolean | string[];
  sseHeartbeatMs: number;
  reaperIntervalMs: number;
  reaperJitterMs: number;
  reaperIdleTimeoutMs: number;
  shutdownTimeoutMs: number;
  logger: boolean;
}

export interface StartBackendOptions {
  env?: NodeJS.ProcessEnv;
  config?: Partial<BackendRuntimeConfig>;
  docker?: Docker;
  verifyRuntimeGate?: (
    docker: Docker,
    env: { nodeEnv: string; sandboxRuntime: string }
  ) => Promise<void>;
  db?: Database;
  redis?: RedisConnection;
  githubClient?: GithubMcpClient;
  langfuse?: LangfuseTracingHandle | null;
  sandboxFactory?: SandboxFactory;
  agentRunner?: AgentRunner;
  metrics?: MetricsProvider;
  sessionMetricsHooks?: SessionManagerMetricsHooks;
  enableIdleReaper?: boolean;
  healthProbeTimeoutMs?: number;
  onAlert?: (message: string, error?: unknown) => void;
  onLog?: (message: string) => void;
}

export interface RunningBackendHandle {
  readonly config: BackendRuntimeConfig;
  readonly address: string;
  readonly app: FastifyInstance;
  readonly sessionManager: CodePilotSessionManager;
  readonly langfuse: LangfuseTracingHandle | null;
  readonly db: Database;
  readonly redis: RedisConnection;
  close(reason?: string): Promise<void>;
}

function parseIntEnv(
  raw: string | undefined,
  defaultValue: number,
  name: string,
  bounds: { min: number; max?: number }
): number {
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`FATAL: Invalid ${name}="${raw}"; expected an integer.`);
  }
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < bounds.min ||
    (bounds.max !== undefined && parsed > bounds.max)
  ) {
    const rangeDesc = bounds.max !== undefined ? `${bounds.min}..${bounds.max}` : `>= ${bounds.min}`;
    throw new Error(`FATAL: Invalid ${name}="${raw}"; must be within ${rangeDesc}.`);
  }
  return parsed;
}

function parseCorsOrigin(raw: string | undefined): boolean | string[] {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === '*') {
    return true;
  }
  const origins = trimmed
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return origins.length > 0 ? origins : true;
}

/**
 * Loads and validates backend runtime configuration from environment variables.
 */
export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): BackendRuntimeConfig {
  const nodeEnv = env.NODE_ENV?.trim() || 'development';
  const host = env.HOST?.trim() || DEFAULT_HOST;
  const port = parseIntEnv(env.PORT, DEFAULT_PORT, 'PORT', { min: 0, max: 65_535 });
  const databaseUrl =
    env.DATABASE_URL !== undefined ? env.DATABASE_URL.trim() : DEFAULT_DATABASE_URL;
  const redisUrl = env.REDIS_URL !== undefined ? env.REDIS_URL.trim() : DEFAULT_REDIS_URL;
  const sandboxImage = env.SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE;
  const sandboxRuntime =
    env.SANDBOX_RUNTIME?.trim() || (nodeEnv === 'production' ? 'runsc' : 'runc');

  const dockerHost = env.DOCKER_HOST?.trim() || undefined;
  const llmApiKey = env.LLM_API_KEY?.trim() || undefined;
  const llmBaseUrl = env.LLM_BASE_URL?.trim() || undefined;
  const llmModel = env.LLM_MODEL?.trim() || undefined;
  const githubToken = env.GITHUB_TOKEN?.trim() || undefined;
  const langfuse = loadLangfuseConfig(env);
  const corsOrigin = parseCorsOrigin(env.CORS_ORIGIN);

  const sseHeartbeatMs = parseIntEnv(
    env.SSE_HEARTBEAT_MS,
    DEFAULT_SSE_HEARTBEAT_MS,
    'SSE_HEARTBEAT_MS',
    { min: 0 }
  );
  const reaperIntervalMs = parseIntEnv(
    env.SANDBOX_REAPER_INTERVAL_MS,
    DEFAULT_REAPER_INTERVAL_MS,
    'SANDBOX_REAPER_INTERVAL_MS',
    { min: 1 }
  );
  const reaperJitterMs = parseIntEnv(
    env.SANDBOX_REAPER_JITTER_MS,
    DEFAULT_REAPER_JITTER_MS,
    'SANDBOX_REAPER_JITTER_MS',
    { min: 0 }
  );
  const reaperIdleTimeoutMs = parseIntEnv(
    env.SANDBOX_IDLE_TIMEOUT_MS,
    DEFAULT_IDLE_TIMEOUT_MS,
    'SANDBOX_IDLE_TIMEOUT_MS',
    { min: 1 }
  );
  const shutdownTimeoutMs = parseIntEnv(
    env.SHUTDOWN_TIMEOUT_MS,
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
    'SHUTDOWN_TIMEOUT_MS',
    { min: 1 }
  );

  const logger =
    env.LOG_HTTP !== undefined ? env.LOG_HTTP.trim().toLowerCase() === 'true' : nodeEnv !== 'test';

  return {
    nodeEnv,
    host,
    port,
    databaseUrl,
    redisUrl,
    sandboxImage,
    sandboxRuntime,
    ...(dockerHost ? { dockerHost } : {}),
    ...(llmApiKey ? { llmApiKey } : {}),
    ...(llmBaseUrl ? { llmBaseUrl } : {}),
    ...(llmModel ? { llmModel } : {}),
    ...(githubToken ? { githubToken } : {}),
    langfuse,
    corsOrigin,
    sseHeartbeatMs,
    reaperIntervalMs,
    reaperJitterMs,
    reaperIdleTimeoutMs,
    shutdownTimeoutMs,
    logger,
  };
}

/**
 * Bootstraps CodePilot Backend with strict Fail-Fast startup gates:
 * 1. Sandbox runtime gate (`runsc` Fail-Closed when NODE_ENV=production & SANDBOX_RUNTIME=runsc)
 * 2. PostgreSQL connection & schema initialization
 * 3. Redis dual-connection (cmd + sub) verification (zero memory fallback)
 * 4. SessionManager, Fastify HTTP/SSE server listen, and background SandboxReaper
 *
 * Cleans up any partially initialized resources if a later startup step fails.
 */
export async function startCodePilotBackend(
  options: StartBackendOptions = {}
): Promise<RunningBackendHandle> {
  const onAlert =
    options.onAlert ??
    ((message: string, error?: unknown) => {
      console.error(message, error ?? '');
    });
  const onLog =
    options.onLog ??
    ((message: string) => {
      console.log(message);
    });

  const config: BackendRuntimeConfig = {
    ...loadRuntimeConfig(options.env ?? process.env),
    ...(options.config ?? {}),
  };

  // Gate 1: Fail-Closed Sandbox Runtime Verification
  const verifyGate = options.verifyRuntimeGate ?? verifySandboxRuntimeGate;
  let docker: Docker;
  try {
    docker = options.docker ?? createDockerClient({ dockerHost: config.dockerHost });
    await verifyGate(docker, {
      nodeEnv: config.nodeEnv,
      sandboxRuntime: config.sandboxRuntime,
    });
  } catch (err) {
    onAlert('[ALERT][Sandbox] Startup runtime gate check failed.', err);
    throw err;
  }

  // Gate 2: PostgreSQL Fail-Fast Initialization
  const db =
    options.db ??
    new Database({
      databaseUrl: config.databaseUrl,
      onAlert,
    });
  await db.init();

  // Gate 3: Redis Dual-Connection Fail-Fast Initialization (no memory fallback)
  const redis =
    options.redis ??
    new RedisConnection({
      redisUrl: config.redisUrl,
      onAlert,
    });

  let githubClient: GithubMcpClient | null = null;
  let ownsGithubClient = false;
  let langfuseTracing: LangfuseTracingHandle | null = null;
  let ownsLangfuseTracing = false;
  let sessionManager: CodePilotSessionManager | null = null;
  let app: FastifyInstance | null = null;

  try {
    await redis.init();

    const lockManager = new SessionLockManager(redis);
    const eventCache = new EventCacheStore(redis);

    ownsGithubClient = !options.githubClient;
    githubClient = options.githubClient ?? new GithubMcpClient({ token: config.githubToken });

    ownsLangfuseTracing = options.langfuse === undefined;
    langfuseTracing =
      options.langfuse !== undefined ? options.langfuse : initLangfuseTracing(config.langfuse);

    const sandboxFactory: SandboxFactory =
      options.sandboxFactory ??
      (({ sessionId, onTerminalChunk }) =>
        new HardenedDockerSandbox({
          sessionId,
          image: config.sandboxImage,
          runtime: config.sandboxRuntime,
          docker,
          onTerminalChunk,
        }));

    sessionManager = new CodePilotSessionManager({
      db,
      lockManager,
      eventCache,
      githubClient,
      sandboxFactory,
      agentRunner: options.agentRunner,
      metrics: options.sessionMetricsHooks,
      llmApiKey: config.llmApiKey,
      llmBaseUrl: config.llmBaseUrl,
      llmModel: config.llmModel,
      idleReaper: {
        intervalMs: config.reaperIntervalMs,
        jitterMs: config.reaperJitterMs,
        idleTimeoutMs: config.reaperIdleTimeoutMs,
        runImmediately: true,
        onError: (phase, err) => {
          onAlert(`[ALERT][SandboxReaper] Cycle phase "${phase}" failed.`, err);
        },
      },
    });

    let shuttingDown = false;
    const healthProbeTimeoutMs = options.healthProbeTimeoutMs ?? DEFAULT_HEALTH_PROBE_TIMEOUT_MS;

    const withProbeTimeout = <T>(probe: Promise<T>): Promise<T> => {
      if (healthProbeTimeoutMs <= 0) {
        return probe;
      }
      let timer: NodeJS.Timeout | null = null;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Health probe timed out after ${healthProbeTimeoutMs}ms`));
        }, healthProbeTimeoutMs);
        timer.unref?.();
      });
      return Promise.race([probe, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    };

    app = await buildServer({
      sessionManager,
      metrics: options.metrics,
      corsOrigin: config.corsOrigin,
      sseHeartbeatMs: config.sseHeartbeatMs,
      logger: config.logger,
      healthCheck: async () => {
        if (shuttingDown) {
          return {
            ok: false,
            details: { shuttingDown: true },
          };
        }

        const [pgResult, redisResult] = await Promise.allSettled([
          withProbeTimeout(db.client.execute(sql`SELECT 1`)),
          withProbeTimeout(redis.cmd.ping()),
        ]);

        const postgresOk = pgResult.status === 'fulfilled';
        const redisOk = redisResult.status === 'fulfilled';
        return {
          ok: postgresOk && redisOk,
          details: {
            postgres: postgresOk,
            redis: redisOk,
          },
        };
      },
    });

    const address = await app.listen({ host: config.host, port: config.port });

    if (options.enableIdleReaper ?? true) {
      sessionManager.startIdleReaper();
    }

    onLog(
      `[CodePilot] Backend listening on ${address} (env=${config.nodeEnv}, sandboxRuntime=${config.sandboxRuntime}, langfuse=${langfuseTracing ? 'enabled' : 'disabled'})`
    );

    let closePromise: Promise<void> | null = null;
    const close = (reason = 'shutdown'): Promise<void> => {
      if (closePromise) {
        return closePromise;
      }
      shuttingDown = true;
      onLog(`[CodePilot] Initiating graceful shutdown (reason=${reason})...`);

      closePromise = (async () => {
        const errors: unknown[] = [];

        if (app) {
          try {
            await app.close();
          } catch (err) {
            errors.push(err);
            onAlert('[ALERT][Server] Error closing Fastify HTTP server.', err);
          }
        }

        if (sessionManager) {
          try {
            await sessionManager.shutdown();
          } catch (err) {
            errors.push(err);
            onAlert('[ALERT][SessionManager] Error shutting down session manager.', err);
          }
        }

        if (ownsGithubClient && githubClient) {
          try {
            await githubClient.close();
          } catch (err) {
            errors.push(err);
            onAlert('[ALERT][GitHubMCP] Error closing GitHub MCP client.', err);
          }
        }

        if (ownsLangfuseTracing && langfuseTracing) {
          try {
            await langfuseTracing.shutdown();
          } catch (err) {
            errors.push(err);
            onAlert('[ALERT][Langfuse] Error shutting down Langfuse tracing.', err);
          }
        }

        try {
          await redis.close();
        } catch (err) {
          errors.push(err);
          onAlert('[ALERT][Redis] Error closing Redis connections.', err);
        }

        try {
          await db.close();
        } catch (err) {
          errors.push(err);
          onAlert('[ALERT][PostgreSQL] Error closing PostgreSQL pool.', err);
        }

        onLog('[CodePilot] Graceful shutdown complete.');

        if (errors.length > 0) {
          throw new AggregateError(errors, 'Errors occurred during graceful shutdown.');
        }
      })();

      return closePromise;
    };

    return {
      config,
      address,
      app,
      sessionManager,
      langfuse: langfuseTracing,
      db,
      redis,
      close,
    };
  } catch (err) {
    // Roll back partially initialized resources on failed startup.
    if (app) {
      await app.close().catch(() => {});
    }
    if (sessionManager) {
      await sessionManager.shutdown().catch(() => {});
    }
    if (ownsGithubClient && githubClient) {
      await githubClient.close().catch(() => {});
    }
    if (ownsLangfuseTracing && langfuseTracing) {
      await langfuseTracing.shutdown().catch(() => {});
    }
    await redis.close().catch(() => {});
    await db.close().catch(() => {});
    throw err;
  }
}

export interface SignalHandlerOptions {
  shutdownTimeoutMs?: number;
  exit?: (code: number) => void;
  onAlert?: (message: string, error?: unknown) => void;
  signals?: NodeJS.Signals[];
}

/**
 * Installs idempotent SIGINT/SIGTERM graceful shutdown hooks with a bounded hard timeout.
 * Returns an uninstall callback to cleanly detach listeners (useful in tests).
 */
export function installSignalHandlers(
  handle: Pick<RunningBackendHandle, 'close'>,
  options: SignalHandlerOptions = {}
): () => void {
  const timeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const onAlert =
    options.onAlert ??
    ((message: string, error?: unknown) => {
      console.error(message, error ?? '');
    });
  const signals: NodeJS.Signals[] = options.signals ?? ['SIGINT', 'SIGTERM'];

  let shutdownStarted = false;

  const onSignal = (signal: NodeJS.Signals) => {
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;

    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Graceful shutdown timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
    });

    void Promise.race([handle.close(signal), timeoutPromise])
      .then(() => {
        if (timer) clearTimeout(timer);
        exit(0);
      })
      .catch((err) => {
        if (timer) clearTimeout(timer);
        onAlert(`[ALERT][Shutdown] Forced exit during ${signal} shutdown.`, err);
        exit(1);
      });
  };

  for (const sig of signals) {
    process.on(sig, onSignal);
  }

  return () => {
    for (const sig of signals) {
      process.off(sig, onSignal);
    }
  };
}

function loadEnvFiles(): void {
  // Load backend-local .env first, then monorepo root .env (dotenv never overrides existing vars).
  dotenv.config();
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const rootEnvPath = path.resolve(currentDir, '../../../.env');
  dotenv.config({ path: rootEnvPath });
}

function canonicalizePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isMainModule(
  entryArg: string | undefined = process.argv[1],
  moduleUrl: string = import.meta.url,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!entryArg) {
    return false;
  }
  try {
    const left = canonicalizePath(entryArg);
    const right = canonicalizePath(fileURLToPath(moduleUrl));
    return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  loadEnvFiles();
  void startCodePilotBackend()
    .then((handle) => {
      installSignalHandlers(handle, {
        shutdownTimeoutMs: handle.config.shutdownTimeoutMs,
      });
    })
    .catch((err) => {
      console.error('[FATAL][CodePilot] Backend failed to start:', err);
      process.exit(1);
    });
}
