import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import type Docker from 'dockerode';
import {
  HardenedDockerSandbox,
  SandboxOwnershipMismatchError,
  SandboxSnapshotTooLargeError,
  resolveDockerOptions,
  verifySandboxRuntimeGate,
  resolveWorkspacePath,
  packFilesToTar,
  packWorkspaceSnapshotToTar,
  extractSingleFileFromTar,
  extractWorkspaceFilesFromTar,
  WORKSPACE_ROOT,
} from './docker-sandbox.js';

describe('resolveDockerOptions', () => {
  it('uses DOCKER_HOST when specified (tcp / unix / npipe)', () => {
    expect(resolveDockerOptions({ dockerHost: 'tcp://10.0.0.5:2376', tlsVerify: true })).toMatchObject({
      host: '10.0.0.5',
      port: 2376,
      protocol: 'https',
    });
    expect(resolveDockerOptions({ dockerHost: 'unix:///var/run/custom.sock' })).toEqual({
      socketPath: '/var/run/custom.sock',
    });
    expect(resolveDockerOptions({ dockerHost: 'npipe:////./pipe/docker_engine' })).toEqual({
      socketPath: '//./pipe/docker_engine',
    });
  });

  it('uses Windows named pipe on win32 when DOCKER_HOST is unset', () => {
    expect(resolveDockerOptions({ dockerHost: '', platform: 'win32' })).toEqual({
      socketPath: '//./pipe/docker_engine',
    });
  });

  it('uses unix socket on linux/darwin when DOCKER_HOST is unset', () => {
    expect(resolveDockerOptions({ dockerHost: '', platform: 'linux' })).toEqual({
      socketPath: '/var/run/docker.sock',
    });
    expect(resolveDockerOptions({ dockerHost: '', platform: 'darwin' })).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });
});

describe('verifySandboxRuntimeGate', () => {
  it('throws fatal error in production + runsc when runsc is absent', async () => {
    const mockDocker = {
      info: vi.fn().mockResolvedValue({ Runtimes: { runc: {} } }),
    } as unknown as Docker;

    await expect(
      verifySandboxRuntimeGate(mockDocker, { nodeEnv: 'production', sandboxRuntime: 'runsc' })
    ).rejects.toThrow(/Fail-Closed/);
  });

  it('passes in production + runsc when runsc is registered', async () => {
    const mockDocker = {
      info: vi.fn().mockResolvedValue({ Runtimes: { runc: {}, runsc: {} } }),
    } as unknown as Docker;

    await expect(
      verifySandboxRuntimeGate(mockDocker, { nodeEnv: 'production', sandboxRuntime: 'runsc' })
    ).resolves.toBeUndefined();
  });

  it('skips runsc check in development', async () => {
    const mockDocker = {
      info: vi.fn(),
    } as unknown as Docker;

    await expect(
      verifySandboxRuntimeGate(mockDocker, { nodeEnv: 'development', sandboxRuntime: 'runc' })
    ).resolves.toBeUndefined();
    expect(mockDocker.info).not.toHaveBeenCalled();
  });
});

describe('resolveWorkspacePath', () => {
  it('normalizes relative and workspace paths', () => {
    expect(resolveWorkspacePath('.')).toBe(WORKSPACE_ROOT);
    expect(resolveWorkspacePath('src/app.py')).toBe('/workspace/src/app.py');
    expect(resolveWorkspacePath('/workspace/tests/test_app.py')).toBe('/workspace/tests/test_app.py');
    expect(resolveWorkspacePath('src\\nested\\file.ts')).toBe('/workspace/src/nested/file.ts');
  });

  it('blocks path traversal outside /workspace', () => {
    expect(() => resolveWorkspacePath('../etc/passwd')).toThrow(/escapes sandbox workspace/);
    expect(() => resolveWorkspacePath('/etc/passwd')).toThrow(/escapes sandbox workspace/);
  });
});

describe('tar-stream helpers', () => {
  it('packs and extracts file content cleanly', async () => {
    const packed = packFilesToTar({ 'src/hello.txt': 'hello codepilot' });
    const extracted = await extractSingleFileFromTar(packed);
    expect(extracted.toString('utf8')).toBe('hello codepilot');
  });
});

describe('HardenedDockerSandbox', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds hardened container config with Cgroups and anti-escape options', () => {
    const mockDocker = {} as Docker;
    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_1',
      runtime: 'runsc',
      docker: mockDocker,
    });

    const cfg = sandbox.buildContainerConfig();
    expect(cfg.Image).toBe('codepilot-sandbox:latest');
    expect(cfg.WorkingDir).toBe('/workspace');
    expect(cfg.HostConfig).toMatchObject({
      Memory: 1024 * 1024 * 1024,
      MemorySwap: 1024 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      PidsLimit: 256,
      NetworkMode: 'none',
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Runtime: 'runsc',
    });
  });

  it('starts container, seeds files, reads missing/existing files, and handles exec streaming', async () => {
    const putArchive = vi.fn().mockResolvedValue(undefined);
    const getArchive = vi.fn().mockImplementation(async ({ path: reqPath }: { path: string }) => {
      if (reqPath === '/workspace/missing.txt') {
        const err = new Error('No such container path') as Error & { statusCode: number };
        err.statusCode = 404;
        throw err;
      }
      return packFilesToTar({ 'app.py': 'print(42)' });
    });

    const execInspect = vi.fn().mockResolvedValue({ ExitCode: 0 });
    const execStart = vi.fn().mockImplementation(async () => {
      const stream = new PassThrough();
      queueMicrotask(() => {
        stream.write('ok\n');
        stream.end();
      });
      return stream;
    });

    const containerExec = vi.fn().mockResolvedValue({
      start: execStart,
      inspect: execInspect,
    });

    const mockContainer = {
      id: 'ctr_abc123',
      start: vi.fn().mockResolvedValue(undefined),
      putArchive,
      getArchive,
      exec: containerExec,
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };

    const mockDocker = {
      info: vi.fn().mockResolvedValue({ Runtimes: { runc: {} } }),
      createContainer: vi.fn().mockResolvedValue(mockContainer),
      modem: {
        demuxStream: (src: Readable, out: PassThrough, _err: PassThrough) => {
          src.pipe(out, { end: false });
        },
      },
    } as unknown as Docker;

    const chunks: string[] = [];
    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_2',
      runtime: 'runc',
      docker: mockDocker,
      onTerminalChunk: (ev) => chunks.push(`${ev.stream}:${ev.chunk}`),
    });

    const id = await sandbox.start({ 'app.py': 'print(42)' });
    expect(id).toBe('ctr_abc123');
    expect(putArchive).toHaveBeenCalledTimes(1);

    expect(await sandbox.readFileOrNull('missing.txt')).toBeNull();
    expect(await sandbox.readFile('app.py')).toBe('print(42)');

    const execRes = await sandbox.exec('python3 app.py');
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toBe('ok\n');
    expect(chunks).toContain('stdout:ok\n');

    await sandbox.destroy();
    await sandbox.destroy(); // idempotent
    expect(mockContainer.stop).toHaveBeenCalledTimes(1);
    expect(mockContainer.remove).toHaveBeenCalledTimes(1);
  });

  it('exports and restores /workspace tar snapshots and enforces maxBytes limit', async () => {
    const getArchive = vi.fn().mockImplementation(async ({ path: reqPath }: { path: string }) => {
      expect(reqPath).toBe('/workspace');
      const s = new PassThrough();
      queueMicrotask(() => {
        s.write(Buffer.from('tar-chunk-1-'));
        s.write(Buffer.from('tar-chunk-2'));
        s.end();
      });
      return s;
    });
    const putArchive = vi.fn().mockImplementation(async (stream: Readable, opts: { path: string }) => {
      expect(opts.path).toBe('/');
      const chunks: Buffer[] = [];
      for await (const c of stream) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      expect(Buffer.concat(chunks).toString('utf8')).toBe('tar-chunk-1-tar-chunk-2');
    });

    const mockContainer = {
      id: 'ctr_snap',
      start: vi.fn().mockResolvedValue(undefined),
      getArchive,
      putArchive,
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    };
    const mockDocker = {
      createContainer: vi.fn().mockResolvedValue(mockContainer),
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_snap',
      runtime: 'runc',
      docker: mockDocker,
    });
    await sandbox.start();

    const snapshot = await sandbox.exportWorkspaceSnapshot(1024);
    expect(snapshot.toString('utf8')).toBe('tar-chunk-1-tar-chunk-2');

    await sandbox.restoreWorkspaceSnapshot(snapshot);
    expect(putArchive).toHaveBeenCalledTimes(1);

    await expect(sandbox.exportWorkspaceSnapshot(10)).rejects.toThrow(
      /exceeds maximum allowed size/
    );
  });

  it('safely quotes subDir with spaces, quotes, and $ characters in listFiles', async () => {
    let capturedCmd: string[] = [];
    const containerExec = vi.fn().mockImplementation(async (opts: { Cmd: string[] }) => {
      capturedCmd = opts.Cmd;
      return {
        start: async () => {
          const stream = new PassThrough();
          queueMicrotask(() => {
            stream.write(JSON.stringify([{ path: "sub's dir/$app.py", size: 12 }]));
            stream.end();
          });
          return stream;
        },
        inspect: async () => ({ ExitCode: 0 }),
      };
    });

    const mockContainer = {
      id: 'ctr_list',
      start: vi.fn().mockResolvedValue(undefined),
      exec: containerExec,
    };
    const mockDocker = {
      createContainer: vi.fn().mockResolvedValue(mockContainer),
      modem: {
        demuxStream: (src: Readable, out: PassThrough, _err: PassThrough) => {
          src.pipe(out, { end: false });
        },
      },
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_list',
      runtime: 'runc',
      docker: mockDocker,
    });
    await sandbox.start();

    const entries = await sandbox.listFiles("sub's dir/$test");
    expect(entries).toEqual([{ path: "sub's dir/$app.py", size: 12 }]);
    expect(capturedCmd[capturedCmd.length - 1]).toContain("'\\''");
    expect(capturedCmd[capturedCmd.length - 1]).toContain("sys.argv[1]");
    expect(capturedCmd[capturedCmd.length - 1]).toContain('os.path.islink(p)');
  });

  it('attaches to running managed containers matching sessionId and rejects missing, stopped, or mismatched ones', async () => {
    const inspectRunning = vi.fn().mockResolvedValue({
      State: { Running: true },
      Config: {
        Labels: {
          'codepilot.managed': 'true',
          'codepilot.session_id': 'sess_attach',
        },
      },
    });
    const execMock = vi.fn().mockResolvedValue({
      start: async () => {
        const s = new PassThrough();
        queueMicrotask(() => {
          s.write('attached-ok');
          s.end();
        });
        return s;
      },
      inspect: async () => ({ ExitCode: 0 }),
    });
    const stopMock = vi.fn().mockResolvedValue(undefined);
    const removeMock = vi.fn().mockResolvedValue(undefined);

    const inspectById: Record<string, ReturnType<typeof vi.fn>> = {
      ctr_running: inspectRunning,
      ctr_stopped: vi.fn().mockResolvedValue({
        State: { Running: false },
        Config: {
          Labels: {
            'codepilot.managed': 'true',
            'codepilot.session_id': 'sess_attach',
          },
        },
      }),
      ctr_missing: vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 })),
      ctr_unlabeled: vi.fn().mockResolvedValue({ State: { Running: true } }),
      ctr_other_sess: vi.fn().mockResolvedValue({
        State: { Running: true },
        Config: {
          Labels: {
            'codepilot.managed': 'true',
            'codepilot.session_id': 'other_session',
          },
        },
      }),
      ctr_daemon_err: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('daemon unavailable'), { statusCode: 500 })),
    };

    const mockDocker = {
      getContainer: vi.fn((id: string) => ({
        inspect: inspectById[id],
        exec: execMock,
        stop: stopMock,
        remove: removeMock,
      })),
      modem: {
        demuxStream: (src: Readable, out: PassThrough) => {
          src.pipe(out, { end: false });
        },
      },
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_attach',
      runtime: 'runc',
      docker: mockDocker,
    });

    expect(await sandbox.attach('')).toBe('not_found');
    expect(await sandbox.attach('ctr_missing')).toBe('not_found');
    expect(await sandbox.attach('ctr_stopped')).toBe('stopped');
    await expect(sandbox.attach('ctr_unlabeled')).rejects.toThrow(/labels do not match/);
    await expect(sandbox.attach('ctr_other_sess')).rejects.toThrow(/labels do not match/);
    await expect(sandbox.attach('ctr_daemon_err')).rejects.toThrow('daemon unavailable');

    expect(await sandbox.attach('ctr_running')).toBe('attached');
    expect(sandbox.id).toBe('ctr_running');

    // Accepts whitespace-padded id matching the already-bound normalized id
    expect(await sandbox.attach(' ctr_running ')).toBe('attached');
    expect(sandbox.id).toBe('ctr_running');

    // Rejects binding to a different container while already attached
    await expect(sandbox.attach('ctr_other')).rejects.toThrow(/already bound/);

    // Operations work on attached container
    const res = await sandbox.exec('echo attached-ok');
    expect(res.stdout).toBe('attached-ok');

    // Re-attaching same container after remote stop clears local handle cleanly and reports 'stopped'
    inspectRunning.mockResolvedValueOnce({
      State: { Running: false },
      Config: {
        Labels: {
          'codepilot.managed': 'true',
          'codepilot.session_id': 'sess_attach',
        },
      },
    });
    expect(await sandbox.attach('ctr_running')).toBe('stopped');
    expect(sandbox.id).toBeNull();

    // Re-attach then detach: drops local references without stopping/removing remote container
    expect(await sandbox.attach('ctr_running')).toBe('attached');
    sandbox.detach();
    expect(sandbox.id).toBeNull();
    expect(sandbox.isDestroyed).toBe(false);
    expect(stopMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();

    // Race: destroy() called while inspect() is in-flight rejects late attach binding
    let resolveSlowInspect!: (val: unknown) => void;
    inspectRunning.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlowInspect = resolve;
        })
    );
    const racingAttach = sandbox.attach('ctr_running');
    await sandbox.destroy();
    resolveSlowInspect({
      State: { Running: true },
      Config: {
        Labels: {
          'codepilot.managed': 'true',
          'codepilot.session_id': 'sess_attach',
        },
      },
    });
    await expect(racingAttach).rejects.toThrow(/destroyed sandbox/);

    // Destroyed sandbox refuses attach
    await expect(sandbox.attach('ctr_running')).rejects.toThrow(/destroyed sandbox/);
  });

  it('suppresses terminal chunks during listFiles and supports AbortSignal in exec', async () => {
    const emittedChunks: string[] = [];
    let holdExecStream = false;
    const containerExec = vi.fn().mockImplementation(async (opts: { Cmd: string[] }) => ({
      start: async () => {
        const stream = new PassThrough();
        if (!holdExecStream) {
          queueMicrotask(() => {
            const cmd = opts.Cmd[opts.Cmd.length - 1] ?? '';
            stream.write(cmd.includes('os.walk') ? JSON.stringify([{ path: 'a.ts', size: 3 }]) : 'hello');
            stream.end();
          });
        }
        return stream;
      },
      inspect: async () => ({ ExitCode: 0 }),
    }));

    const stopMock = vi.fn().mockResolvedValue(undefined);
    const removeMock = vi.fn().mockResolvedValue(undefined);
    const mockDocker = {
      createContainer: vi.fn().mockResolvedValue({
        id: 'ctr_ctrl',
        start: vi.fn().mockResolvedValue(undefined),
        exec: containerExec,
        stop: stopMock,
        remove: removeMock,
      }),
      modem: {
        demuxStream: (src: Readable, out: PassThrough) => {
          src.pipe(out, { end: false });
        },
      },
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_ctrl',
      runtime: 'runc',
      docker: mockDocker,
      onTerminalChunk: (ev) => emittedChunks.push(ev.chunk),
    });

    await sandbox.start();

    // 1. listFiles suppresses onTerminalChunk while normal exec still emits it
    const listed = await sandbox.listFiles();
    expect(listed).toEqual([{ path: 'a.ts', size: 3 }]);
    expect(emittedChunks).toEqual([]);

    const normalRes = await sandbox.exec('echo hello');
    expect(normalRes.stdout).toBe('hello');
    expect(emittedChunks).toEqual(['hello']);

    // 2. exec aborts cleanly when AbortSignal fires
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(sandbox.exec('echo skip', { signal: preAborted.signal })).rejects.toThrow(
      /aborted/i
    );

    holdExecStream = true;
    const liveAc = new AbortController();
    const pendingExec = sandbox.exec('sleep 60', { signal: liveAc.signal });
    await Promise.resolve();
    liveAc.abort();
    await expect(pendingExec).rejects.toThrow(/aborted/i);
  });

  it('removeById force-removes both running and exited managed containers, ignores 404, refuses foreign labels, and propagates Docker errors', async () => {
    const runningStop = vi.fn().mockResolvedValue(undefined);
    const runningRemove = vi.fn().mockResolvedValue(undefined);
    const exitedStop = vi.fn().mockResolvedValue(undefined);
    const exitedRemove = vi.fn().mockResolvedValue(undefined);
    const foreignRemove = vi.fn().mockResolvedValue(undefined);
    const errRemove = vi.fn().mockRejectedValue(new Error('overlay2 device busy'));

    const mockDocker = {
      getContainer: (id: string) => {
        if (id === 'ctr_running') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: true },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'sess_rm' },
              },
            }),
            stop: runningStop,
            remove: runningRemove,
          };
        }
        if (id === 'ctr_exited') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: false },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'sess_rm' },
              },
            }),
            stop: exitedStop,
            remove: exitedRemove,
          };
        }
        if (id === 'ctr_missing') {
          return {
            inspect: vi.fn().mockRejectedValue({ statusCode: 404, message: 'no such container' }),
          };
        }
        if (id === 'ctr_foreign') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: false },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'other_sess' },
              },
            }),
            remove: foreignRemove,
          };
        }
        if (id === 'ctr_busy') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: false },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'sess_rm' },
              },
            }),
            remove: errRemove,
          };
        }
        throw new Error(`unexpected id ${id}`);
      },
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_rm',
      runtime: 'runc',
      docker: mockDocker,
    });

    await sandbox.removeById('ctr_running');
    expect(runningStop).toHaveBeenCalledTimes(1);
    expect(runningRemove).toHaveBeenCalledWith({ force: true });

    // Exited container skips stop() but STILL calls remove({ force: true })
    await sandbox.removeById('ctr_exited');
    expect(exitedStop).not.toHaveBeenCalled();
    expect(exitedRemove).toHaveBeenCalledWith({ force: true });

    // 404 already-removed container succeeds cleanly
    await expect(sandbox.removeById('ctr_missing')).resolves.toBeUndefined();

    // Foreign container is never removed and throws SandboxOwnershipMismatchError
    await expect(sandbox.removeById('ctr_foreign')).rejects.toThrow(SandboxOwnershipMismatchError);
    expect(foreignRemove).not.toHaveBeenCalled();

    // Transient Docker remove error propagates so RECLAIMING retries later
    await expect(sandbox.removeById('ctr_busy')).rejects.toThrow(/overlay2 device busy/);
  });

  it('exportWorkspaceSnapshotById salvages /workspace from stopped containers, returns null on 404, throws typed errors on oversize or label mismatch', async () => {
    const tarPayload = Buffer.from('salvaged-tar-bytes');
    const mockDocker = {
      getContainer: (id: string) => {
        if (id === 'ctr_stopped') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: false },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'sess_salvage' },
              },
            }),
            getArchive: vi.fn().mockResolvedValue(Readable.from([tarPayload])),
          };
        }
        if (id === 'ctr_missing') {
          return {
            inspect: vi.fn().mockRejectedValue({ statusCode: 404, message: 'no such container' }),
          };
        }
        if (id === 'ctr_foreign') {
          return {
            inspect: vi.fn().mockResolvedValue({
              State: { Running: false },
              Config: {
                Labels: { 'codepilot.managed': 'true', 'codepilot.session_id': 'other_sess' },
              },
            }),
          };
        }
        throw new Error(`unexpected id ${id}`);
      },
    } as unknown as Docker;

    const sandbox = new HardenedDockerSandbox({
      sessionId: 'sess_salvage',
      runtime: 'runc',
      docker: mockDocker,
    });

    const salvaged = await sandbox.exportWorkspaceSnapshotById('ctr_stopped', 1024);
    expect(salvaged?.equals(tarPayload)).toBe(true);

    await expect(sandbox.exportWorkspaceSnapshotById('ctr_stopped', 5)).rejects.toThrow(
      SandboxSnapshotTooLargeError
    );
    expect(await sandbox.exportWorkspaceSnapshotById('ctr_missing', 1024)).toBeNull();
    await expect(sandbox.exportWorkspaceSnapshotById('ctr_foreign', 1024)).rejects.toThrow(
      SandboxOwnershipMismatchError
    );
  });

  it('packWorkspaceSnapshotToTar and extractWorkspaceFilesFromTar roundtrip nested files, filter ignored dirs, and reject path escapes', async () => {
    const archive = await packWorkspaceSnapshotToTar({
      'src/b.ts': 'export const b = 2;\n',
      'README.md': '# 你好\n',
      'node_modules/pkg/index.js': 'ignored',
      '.git/HEAD': 'ref: refs/heads/main',
      '__pycache__/mod.pyc': 'ignored',
      '.venv/bin/python': 'ignored',
    });

    const files = await extractWorkspaceFilesFromTar(archive);
    expect(files).toEqual([
      {
        path: 'README.md',
        size: Buffer.byteLength('# 你好\n', 'utf8'),
        content: '# 你好\n',
      },
      {
        path: 'src/b.ts',
        size: Buffer.byteLength('export const b = 2;\n', 'utf8'),
        content: 'export const b = 2;\n',
      },
    ]);

    expect(await extractWorkspaceFilesFromTar(Buffer.alloc(0))).toEqual([]);
    await expect(
      packWorkspaceSnapshotToTar({ '../escape.txt': 'nope' })
    ).rejects.toThrow(/escapes sandbox workspace/);

    // Deduplicates equivalent paths and enforces maxBytes fail-fast while streaming
    const dedupArchive = await packWorkspaceSnapshotToTar({
      'a.ts': 'old',
      '/workspace/a.ts': 'new',
    });
    expect(await extractWorkspaceFilesFromTar(dedupArchive)).toEqual([
      { path: 'a.ts', size: 3, content: 'new' },
    ]);
    await expect(
      packWorkspaceSnapshotToTar({ 'big.txt': 'x'.repeat(2048) }, 512)
    ).rejects.toThrow(SandboxSnapshotTooLargeError);
  });
});
