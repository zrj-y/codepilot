import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type Docker from 'dockerode';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installSignalHandlers,
  isMainModule,
  loadRuntimeConfig,
  startCodePilotBackend,
  type RunningBackendHandle,
} from './index.js';
import {
  Database,
  RedisConnection,
  schema,
  type RedisCommandClientLike,
  type RedisSubscriberClientLike,
} from './storage/index.js';

function createStubRedisClients(options: { pingFails?: boolean } = {}): {
  cmdClient: RedisCommandClientLike;
  subClient: RedisSubscriberClientLike;
  setPingFails: (fail: boolean) => void;
} {
  let pingFails = Boolean(options.pingFails);
  const cmdClient: RedisCommandClientLike = {
    status: 'ready',
    ping: vi.fn(async () => {
      if (pingFails) throw new Error('ECONNREFUSED');
      return 'PONG';
    }),
    incr: vi.fn(async () => 1),
    xadd: vi.fn(async () => '1-0'),
    xrange: vi.fn(async () => []),
    publish: vi.fn(async () => 0),
    expire: vi.fn(async () => 1),
    get: vi.fn(async () => null),
    set: vi.fn(async () => 'OK' as const),
    evalsha: vi.fn(async () => {
      throw new Error('NOSCRIPT');
    }),
    call: vi.fn(async () => 1),
    del: vi.fn(async () => 0),
    quit: vi.fn(async () => 'OK'),
  };
  const subClient: RedisSubscriberClientLike = {
    ping: vi.fn(async () => {
      if (pingFails) throw new Error('ECONNREFUSED');
      return 'PONG';
    }),
    subscribe: vi.fn(async () => 1),
    unsubscribe: vi.fn(async () => 0),
    on: vi.fn(),
    off: vi.fn(),
    quit: vi.fn(async () => 'OK'),
  };

  return {
    cmdClient,
    subClient,
    setPingFails: (fail: boolean) => {
      pingFails = fail;
    },
  };
}

describe('loadRuntimeConfig & isMainModule', () => {
  it('loads sane defaults for development and production and parses CORS/numeric envs', () => {
    const dev = loadRuntimeConfig({ NODE_ENV: 'development' });
    expect(dev.port).toBe(8000);
    expect(dev.host).toBe('0.0.0.0');
    expect(dev.sandboxRuntime).toBe('runc');
    expect(dev.corsOrigin).toBe(true);

    const prod = loadRuntimeConfig({
      NODE_ENV: 'production',
      PORT: '9000',
      CORS_ORIGIN: 'https://app.example.com, https://admin.example.com ',
      SANDBOX_REAPER_INTERVAL_MS: '30000',
      SANDBOX_REAPER_JITTER_MS: '0',
    });
    expect(prod.port).toBe(9000);
    expect(prod.sandboxRuntime).toBe('runsc');
    expect(prod.corsOrigin).toEqual(['https://app.example.com', 'https://admin.example.com']);
    expect(prod.reaperIntervalMs).toBe(30_000);
    expect(prod.reaperJitterMs).toBe(0);

    // Explicit empty DATABASE_URL / REDIS_URL is preserved so Fail-Fast gates trip properly
    const emptyUrls = loadRuntimeConfig({ DATABASE_URL: '  ', REDIS_URL: '' });
    expect(emptyUrls.databaseUrl).toBe('');
    expect(emptyUrls.redisUrl).toBe('');
  });

  it('rejects invalid numeric environment variables', () => {
    expect(() => loadRuntimeConfig({ PORT: 'abc' })).toThrow(/Invalid PORT/);
    expect(() => loadRuntimeConfig({ PORT: '70000' })).toThrow(/Invalid PORT/);
    expect(() => loadRuntimeConfig({ SANDBOX_REAPER_INTERVAL_MS: '0' })).toThrow(
      /Invalid SANDBOX_REAPER_INTERVAL_MS/
    );
  });

  it('compares Windows paths case-insensitively in isMainModule', () => {
    expect(
      isMainModule(
        'd:\\Projects\\codepilot\\packages\\backend\\dist\\index.js',
        'file:///D:/Projects/codepilot/packages/backend/dist/index.js',
        'win32'
      )
    ).toBe(true);
    expect(isMainModule(undefined, 'file:///D:/Projects/codepilot/index.js', 'win32')).toBe(false);
  });
});

describe('startCodePilotBackend (Fail-Fast gates & graceful shutdown)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('aborts fatally at Gate 1 (Fail-Closed runsc) before initializing PG or Redis', async () => {
    const mockDocker = {
      info: vi.fn(async () => ({ Runtimes: { runc: {} } })),
    } as unknown as Docker;
    const dbInit = vi.fn();
    const redisInit = vi.fn();
    const alerts: string[] = [];

    await expect(
      startCodePilotBackend({
        env: { NODE_ENV: 'production', SANDBOX_RUNTIME: 'runsc' },
        docker: mockDocker,
        db: { init: dbInit } as unknown as Database,
        redis: { init: redisInit } as unknown as RedisConnection,
        onAlert: (msg) => alerts.push(msg),
        onLog: () => {},
      })
    ).rejects.toThrow(/Fail-Closed/);

    expect(dbInit).not.toHaveBeenCalled();
    expect(redisInit).not.toHaveBeenCalled();
    expect(alerts.some((m) => m.includes('[ALERT][Sandbox]'))).toBe(true);
  });

  it('aborts fatally at Gate 2 (PostgreSQL) before initializing Redis', async () => {
    const mockDocker = { info: vi.fn(async () => ({ Runtimes: { runc: {} } })) } as unknown as Docker;
    const redisInit = vi.fn();

    await expect(
      startCodePilotBackend({
        env: { NODE_ENV: 'test', SANDBOX_RUNTIME: 'runc' },
        docker: mockDocker,
        db: {
          init: vi.fn(async () => {
            throw new Error('FATAL: pg unreachable');
          }),
        } as unknown as Database,
        redis: { init: redisInit } as unknown as RedisConnection,
        onAlert: () => {},
        onLog: () => {},
      })
    ).rejects.toThrow(/pg unreachable/);

    expect(redisInit).not.toHaveBeenCalled();
  });

  it('aborts fatally at Gate 3 (Redis) and rolls back the already-initialized PostgreSQL handle', async () => {
    const mockDocker = { info: vi.fn(async () => ({ Runtimes: { runc: {} } })) } as unknown as Docker;
    const dbClose = vi.fn(async () => {});
    const redisClose = vi.fn(async () => {});

    await expect(
      startCodePilotBackend({
        env: { NODE_ENV: 'test', SANDBOX_RUNTIME: 'runc' },
        docker: mockDocker,
        db: {
          init: vi.fn(async () => {}),
          close: dbClose,
        } as unknown as Database,
        redis: {
          init: vi.fn(async () => {
            throw new Error('FATAL: redis unreachable');
          }),
          close: redisClose,
        } as unknown as RedisConnection,
        onAlert: () => {},
        onLog: () => {},
      })
    ).rejects.toThrow(/redis unreachable/);

    expect(dbClose).toHaveBeenCalledTimes(1);
    expect(redisClose).toHaveBeenCalledTimes(1);
  });

  it('bootstraps HTTP server, probes PG+Redis in /health, runs SandboxReaper, and shuts down cleanly in order', async () => {
    const pglite = new PGlite();
    cleanups.push(() => pglite.close());

    const db = new Database({ drizzleDb: drizzle(pglite, { schema }) });
    const { cmdClient, subClient, setPingFails } = createStubRedisClients();
    const redis = new RedisConnection({ redisClient: cmdClient, subscriberClient: subClient });
    const mockDocker = {
      info: vi.fn(async () => ({ Runtimes: { runc: {}, runsc: {} } })),
    } as unknown as Docker;

    const handle = await startCodePilotBackend({
      env: {
        NODE_ENV: 'test',
        HOST: '127.0.0.1',
        PORT: '0',
        SANDBOX_RUNTIME: 'runc',
        SANDBOX_REAPER_INTERVAL_MS: '60000',
        SANDBOX_REAPER_JITTER_MS: '0',
      },
      docker: mockDocker,
      db,
      redis,
      onAlert: () => {},
      onLog: () => {},
    });
    cleanups.push(() => handle.close().catch(() => {}));

    expect(handle.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(handle.sessionManager.isIdleReaperRunning()).toBe(true);

    // Healthy probe
    const okHealth = await handle.app.inject({ method: 'GET', url: '/health' });
    expect(okHealth.statusCode).toBe(200);
    expect(okHealth.json()).toMatchObject({
      status: 'ok',
      details: { postgres: true, redis: true },
    });

    // Degraded probe when Redis fails
    setPingFails(true);
    const degradedHealth = await handle.app.inject({ method: 'GET', url: '/health' });
    expect(degradedHealth.statusCode).toBe(503);
    expect(degradedHealth.json()).toMatchObject({
      status: 'degraded',
      details: { postgres: true, redis: false },
    });
    setPingFails(false);

    // Track shutdown order and verify idempotency
    const order: string[] = [];
    const origAppClose = handle.app.close.bind(handle.app);
    const origSmShutdown = handle.sessionManager.shutdown.bind(handle.sessionManager);
    const origRedisClose = handle.redis.close.bind(handle.redis);
    const origDbClose = handle.db.close.bind(handle.db);

    vi.spyOn(handle.app, 'close').mockImplementation(async () => {
      order.push('app.close');
      await origAppClose();
    });
    vi.spyOn(handle.sessionManager, 'shutdown').mockImplementation(async () => {
      order.push('sessionManager.shutdown');
      await origSmShutdown();
    });
    vi.spyOn(handle.redis, 'close').mockImplementation(async () => {
      order.push('redis.close');
      await origRedisClose();
    });
    vi.spyOn(handle.db, 'close').mockImplementation(async () => {
      order.push('db.close');
      await origDbClose();
    });

    // Concurrent close calls coalesce into a single graceful teardown
    await Promise.all([handle.close('SIGTERM'), handle.close('SIGINT')]);

    expect(order).toEqual(['app.close', 'sessionManager.shutdown', 'redis.close', 'db.close']);
    expect(handle.sessionManager.isIdleReaperRunning()).toBe(false);
    expect(handle.redis.isInitialized).toBe(false);
  });
});

describe('installSignalHandlers', () => {
  it('coalesces duplicate signals and exits 0 on clean shutdown', async () => {
    const closeSpy = vi.fn(async () => {});
    const exitSpy = vi.fn();
    const handle: Pick<RunningBackendHandle, 'close'> = { close: closeSpy };

    const uninstall = installSignalHandlers(handle, {
      signals: ['SIGTERM'],
      shutdownTimeoutMs: 5000,
      exit: exitSpy,
      onAlert: () => {},
    });

    try {
      process.emit('SIGTERM', 'SIGTERM');
      process.emit('SIGTERM', 'SIGTERM');

      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(0);
      });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(closeSpy).toHaveBeenCalledWith('SIGTERM');
    } finally {
      uninstall();
    }
  });

  it('forces exit 1 if graceful shutdown exceeds timeout', async () => {
    const neverEndingClose = vi.fn(() => new Promise<void>(() => {}));
    const exitSpy = vi.fn();
    const alerts: string[] = [];

    const uninstall = installSignalHandlers(
      { close: neverEndingClose },
      {
        signals: ['SIGINT'],
        shutdownTimeoutMs: 30,
        exit: exitSpy,
        onAlert: (msg) => alerts.push(msg),
      }
    );

    try {
      process.emit('SIGINT', 'SIGINT');

      await vi.waitFor(() => {
        expect(exitSpy).toHaveBeenCalledWith(1);
      });
      expect(alerts.some((m) => m.includes('[ALERT][Shutdown]'))).toBe(true);
    } finally {
      uninstall();
    }
  });
});
