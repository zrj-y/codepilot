import Docker from 'dockerode';
import tar from 'tar-stream';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { readFileSync } from 'node:fs';

export const WORKSPACE_ROOT = '/workspace';
export const DEFAULT_SANDBOX_IMAGE = 'codepilot-sandbox:latest';
export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
export const SANDBOX_UID = 1000;
export const SANDBOX_GID = 1000;
export const DEFAULT_MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024; // 20 MiB

export interface TerminalChunkEvent {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export interface SandboxFileEntry {
  path: string;
  size: number;
}

export interface WorkspaceSnapshotFile {
  path: string;
  size: number;
  content: string;
}

export const IGNORED_WORKSPACE_DIRS: ReadonlySet<string> = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.pytest_cache',
  '.venv',
]);

export type AttachSandboxResult = 'attached' | 'not_found' | 'stopped';

export class SandboxOwnershipMismatchError extends Error {
  public readonly containerId: string;
  public readonly expectedSessionId: string;

  constructor(containerId: string, expectedSessionId: string, action: string) {
    super(
      `Refusing to ${action} container ${containerId}: labels do not match managed session ${expectedSessionId}.`
    );
    this.name = 'SandboxOwnershipMismatchError';
    this.containerId = containerId;
    this.expectedSessionId = expectedSessionId;
  }
}

export class SandboxSnapshotTooLargeError extends Error {
  public readonly sizeBytes: number;
  public readonly maxBytes: number;

  constructor(sizeBytes: number, maxBytes: number) {
    super(`Workspace snapshot exceeds maximum allowed size (${sizeBytes} > ${maxBytes} bytes).`);
    this.name = 'SandboxSnapshotTooLargeError';
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

export interface HardenedSandboxOptions {
  sessionId: string;
  image?: string;
  runtime?: string;
  commandTimeoutMs?: number;
  docker?: Docker;
  onTerminalChunk?: (event: TerminalChunkEvent) => void;
}

export interface DockerClientConfig {
  dockerHost?: string;
  platform?: NodeJS.Platform;
  certPath?: string;
  tlsVerify?: boolean;
}

/**
 * Resolves cross-platform Docker Engine connection options.
 * Priority: DOCKER_HOST env > Windows named pipe > Unix domain socket.
 */
export function resolveDockerOptions(config: DockerClientConfig = {}): Docker.DockerOptions {
  const dockerHost = config.dockerHost ?? process.env.DOCKER_HOST;
  const platform = config.platform ?? process.platform;

  if (dockerHost && dockerHost.trim().length > 0) {
    const trimmed = dockerHost.trim();
    if (trimmed.startsWith('unix://')) {
      return { socketPath: trimmed.slice('unix://'.length) };
    }
    if (trimmed.startsWith('npipe://')) {
      return { socketPath: trimmed.slice('npipe://'.length) };
    }

    const parsed = new URL(trimmed.replace(/^tcp:\/\//, 'http://'));
    const certPath = config.certPath ?? process.env.DOCKER_CERT_PATH;
    const tlsVerify = config.tlsVerify ?? process.env.DOCKER_TLS_VERIFY === '1';
    const useHttps = parsed.protocol === 'https:' || tlsVerify || Boolean(certPath);

    const options: Docker.DockerOptions = {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : useHttps ? 2376 : 2375,
      protocol: useHttps ? 'https' : 'http',
    };

    if (certPath) {
      options.ca = readFileSync(path.join(certPath, 'ca.pem'));
      options.cert = readFileSync(path.join(certPath, 'cert.pem'));
      options.key = readFileSync(path.join(certPath, 'key.pem'));
    }

    return options;
  }

  if (platform === 'win32') {
    return { socketPath: '//./pipe/docker_engine' };
  }

  return { socketPath: '/var/run/docker.sock' };
}

export function createDockerClient(config: DockerClientConfig = {}): Docker {
  return new Docker(resolveDockerOptions(config));
}

/**
 * Fail-Closed production security gate:
 * When NODE_ENV === 'production' and SANDBOX_RUNTIME === 'runsc',
 * Docker Engine MUST report 'runsc' in Runtimes or startup fails fatally.
 */
export async function verifySandboxRuntimeGate(
  docker: Docker,
  env: { nodeEnv?: string; sandboxRuntime?: string } = {}
): Promise<void> {
  const nodeEnv = env.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const sandboxRuntime = env.sandboxRuntime ?? process.env.SANDBOX_RUNTIME ?? 'runc';

  if (nodeEnv === 'production' && sandboxRuntime === 'runsc') {
    const info = (await docker.info()) as { Runtimes?: Record<string, unknown> } | undefined;
    const runtimes = info?.Runtimes;
    if (!runtimes || !Object.prototype.hasOwnProperty.call(runtimes, 'runsc')) {
      throw new Error(
        'FATAL: Fail-Closed security gate tripped. NODE_ENV=production with SANDBOX_RUNTIME=runsc requires gVisor (runsc) in Docker Engine Runtimes.'
      );
    }
  }
}

/**
 * Normalizes any relative or absolute path strictly inside /workspace using POSIX rules.
 */
export function resolveWorkspacePath(inputPath: string): string {
  const cleaned = inputPath.replace(/\\/g, '/').trim();
  if (!cleaned || cleaned === '.') {
    return WORKSPACE_ROOT;
  }

  const normalized = cleaned.startsWith('/')
    ? path.posix.normalize(cleaned)
    : path.posix.normalize(path.posix.join(WORKSPACE_ROOT, cleaned));

  if (normalized === WORKSPACE_ROOT) {
    return WORKSPACE_ROOT;
  }

  if (!normalized.startsWith(`${WORKSPACE_ROOT}/`)) {
    throw new Error(`Path escapes sandbox workspace: ${inputPath}`);
  }

  return normalized;
}

/**
 * Packs a map of workspace-relative paths -> file contents into an in-memory tar stream.
 * Creates parent directory headers owned by UID/GID 1000 so non-root container users can edit them.
 */
export function packFilesToTar(files: Record<string, string | Buffer>): PassThrough {
  const pack = tar.pack();
  const createdDirs = new Set<string>();

  const ensureDirHeaders = (posixRelDir: string) => {
    if (!posixRelDir || posixRelDir === '.') return;
    const parts = posixRelDir.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!createdDirs.has(current)) {
        createdDirs.add(current);
        pack.entry({
          name: `${current}/`,
          type: 'directory',
          mode: 0o755,
          uid: SANDBOX_UID,
          gid: SANDBOX_GID,
        });
      }
    }
  };

  for (const [rawPath, rawContent] of Object.entries(files)) {
    const absPath = resolveWorkspacePath(rawPath);
    if (absPath === WORKSPACE_ROOT) {
      throw new Error(`Cannot overwrite workspace root as a file: ${rawPath}`);
    }
    const relPath = path.posix.relative(WORKSPACE_ROOT, absPath);
    const parentDir = path.posix.dirname(relPath);
    ensureDirHeaders(parentDir);

    const data = typeof rawContent === 'string' ? Buffer.from(rawContent, 'utf8') : rawContent;
    pack.entry(
      {
        name: relPath,
        type: 'file',
        mode: 0o644,
        size: data.length,
        uid: SANDBOX_UID,
        gid: SANDBOX_GID,
      },
      data
    );
  }

  pack.finalize();
  return pack as unknown as PassThrough;
}

/**
 * Extracts a single file buffer from a Docker getArchive tar stream.
 */
export async function extractSingleFileFromTar(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const extract = tar.extract();
    let fileBuffer: Buffer | null = null;
    let isDirectory = false;

    extract.on('entry', (header, entryStream, next) => {
      if (header.type === 'directory') {
        isDirectory = true;
        entryStream.resume();
        entryStream.on('end', next);
        return;
      }

      const chunks: Buffer[] = [];
      entryStream.on('data', (chunk: unknown) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      });
      entryStream.on('end', () => {
        if (fileBuffer === null) {
          fileBuffer = Buffer.concat(chunks);
        }
        next();
      });
      entryStream.on('error', reject);
    });

    extract.on('finish', () => {
      if (fileBuffer !== null) {
        resolve(fileBuffer);
      } else if (isDirectory) {
        reject(new Error('Target path is a directory, not a file'));
      } else {
        reject(new Error('No file entry found in archive'));
      }
    });

    extract.on('error', reject);
    stream.on('error', reject);
    stream.pipe(extract);
  });
}

/**
 * Packs a map of workspace-relative paths -> file contents into a tar archive buffer matching
 * Docker's `container.getArchive({ path: '/workspace' })` layout (`workspace/<relPath>`),
 * so it can be stored directly in `workspace_snapshots` and restored via `putArchive({ path: '/' })`.
 * Deduplicates equivalent normalized paths and fails fast with `SandboxSnapshotTooLargeError`
 * if `maxBytes` is provided and exceeded while streaming.
 */
export async function packWorkspaceSnapshotToTar(
  files: Record<string, string | Buffer>,
  maxBytes?: number
): Promise<Buffer> {
  // Normalize & deduplicate paths first so equivalent keys (e.g. "a.ts" and "/workspace/a.ts")
  // never produce duplicate tar entries.
  const normalizedFiles = new Map<string, Buffer>();
  for (const [rawPath, rawContent] of Object.entries(files)) {
    const absPath = resolveWorkspacePath(rawPath);
    if (absPath === WORKSPACE_ROOT) {
      throw new Error(`Cannot overwrite workspace root as a file: ${rawPath}`);
    }
    const relPath = path.posix.relative(WORKSPACE_ROOT, absPath);
    const data = typeof rawContent === 'string' ? Buffer.from(rawContent, 'utf8') : rawContent;
    normalizedFiles.set(relPath, data);
  }

  const pack = tar.pack();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let sizeExceededError: SandboxSnapshotTooLargeError | null = null;
  const createdDirs = new Set<string>(['workspace']);

  const collectPromise = new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    pack.on('data', (chunk: unknown) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      totalBytes += buf.length;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        sizeExceededError = new SandboxSnapshotTooLargeError(totalBytes, maxBytes);
        pack.destroy();
        fail(sizeExceededError);
        return;
      }
      chunks.push(buf);
    });
    pack.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    pack.on('error', (err: Error) => fail(err));
  });

  pack.entry({
    name: 'workspace/',
    type: 'directory',
    mode: 0o755,
    uid: SANDBOX_UID,
    gid: SANDBOX_GID,
  });

  const ensureDirHeaders = (posixRelDir: string) => {
    if (!posixRelDir || posixRelDir === '.') return;
    const parts = posixRelDir.split('/').filter(Boolean);
    let current = 'workspace';
    for (const part of parts) {
      current = `${current}/${part}`;
      if (!createdDirs.has(current)) {
        createdDirs.add(current);
        pack.entry({
          name: `${current}/`,
          type: 'directory',
          mode: 0o755,
          uid: SANDBOX_UID,
          gid: SANDBOX_GID,
        });
      }
    }
  };

  try {
    const entries = Array.from(normalizedFiles.entries()).sort(([a], [b]) => a.localeCompare(b));
    for (const [relPath, data] of entries) {
      if (sizeExceededError) {
        break;
      }
      const parentDir = path.posix.dirname(relPath);
      ensureDirHeaders(parentDir);

      pack.entry(
        {
          name: `workspace/${relPath}`,
          type: 'file',
          mode: 0o644,
          size: data.length,
          uid: SANDBOX_UID,
          gid: SANDBOX_GID,
        },
        data
      );
    }

    if (!sizeExceededError) {
      pack.finalize();
    }
    return await collectPromise;
  } catch (err) {
    collectPromise.catch(() => {});
    pack.destroy();
    throw err;
  }
}

function normalizeTarWorkspaceRelPath(rawName: string): string | null {
  let cleaned = rawName.replace(/\\/g, '/').trim();
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  while (cleaned.startsWith('/')) {
    cleaned = cleaned.slice(1);
  }
  if (cleaned === 'workspace' || cleaned === 'workspace/') {
    return null;
  }
  if (cleaned.startsWith('workspace/')) {
    cleaned = cleaned.slice('workspace/'.length);
  }
  if (!cleaned || cleaned.endsWith('/')) {
    return null;
  }

  const segments = cleaned.split('/').filter(Boolean);
  if (segments.length === 0) {
    return null;
  }
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return null;
    }
  }
  // Exclude ignored workspace directories (matching `listFiles()`)
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_WORKSPACE_DIRS.has(segments[i])) {
      return null;
    }
  }

  const relPath = segments.join('/');
  const absPath = resolveWorkspacePath(relPath);
  if (absPath === WORKSPACE_ROOT) {
    return null;
  }
  return path.posix.relative(WORKSPACE_ROOT, absPath);
}

/**
 * Extracts workspace files from an in-memory tar archive buffer previously created by
 * `exportWorkspaceSnapshot` or `packWorkspaceSnapshotToTar`, excluding ignored directories
 * (`.git`, `node_modules`, `__pycache__`, `.pytest_cache`, `.venv`) to match `listFiles()`.
 */
export async function extractWorkspaceFilesFromTar(
  tarBuffer: Buffer
): Promise<WorkspaceSnapshotFile[]> {
  if (tarBuffer.length === 0) {
    return [];
  }

  return new Promise<WorkspaceSnapshotFile[]>((resolve, reject) => {
    const extract = tar.extract();
    const byPath = new Map<string, WorkspaceSnapshotFile>();
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    extract.on('entry', (header, entryStream, next) => {
      if (header.type !== 'file') {
        entryStream.resume();
        entryStream.on('end', next);
        entryStream.on('error', fail);
        return;
      }

      const relPath = normalizeTarWorkspaceRelPath(header.name);
      if (!relPath) {
        entryStream.resume();
        entryStream.on('end', next);
        entryStream.on('error', fail);
        return;
      }

      const chunks: Buffer[] = [];
      entryStream.on('data', (chunk: unknown) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      });
      entryStream.on('end', () => {
        const buf = Buffer.concat(chunks);
        byPath.set(relPath, {
          path: relPath,
          size: buf.length,
          content: buf.toString('utf8'),
        });
        next();
      });
      entryStream.on('error', fail);
    });

    extract.on('finish', () => {
      if (settled) return;
      settled = true;
      const sorted = Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path));
      resolve(sorted);
    });

    extract.on('error', fail);

    const src = Readable.from([tarBuffer]);
    src.on('error', fail);
    src.pipe(extract);
  });
}

function isDockerNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const statusCode = (err as { statusCode?: number }).statusCode;
  return statusCode === 404;
}

export class HardenedDockerSandbox {
  public readonly sessionId: string;
  public readonly image: string;
  public readonly runtime: string;
  public readonly commandTimeoutMs: number;

  private readonly docker: Docker;
  private readonly onTerminalChunk?: (event: TerminalChunkEvent) => void;

  private container: Docker.Container | null = null;
  private containerId: string | null = null;
  private destroyed = false;

  constructor(options: HardenedSandboxOptions) {
    this.sessionId = options.sessionId;
    this.image = options.image ?? process.env.SANDBOX_IMAGE ?? DEFAULT_SANDBOX_IMAGE;
    this.runtime = options.runtime ?? process.env.SANDBOX_RUNTIME ?? 'runc';
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.docker = options.docker ?? createDockerClient();
    this.onTerminalChunk = options.onTerminalChunk;
  }

  public get id(): string | null {
    return this.containerId;
  }

  public get isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Builds the hardened Docker container configuration with Cgroups limits and anti-escape flags.
   */
  public buildContainerConfig(): Docker.ContainerCreateOptions {
    const hostConfig: Docker.HostConfig = {
      Memory: 1024 * 1024 * 1024, // 1 GiB
      MemorySwap: 1024 * 1024 * 1024, // Disable swap
      NanoCpus: 1_000_000_000, // 1 vCPU
      PidsLimit: 256, // Allow multi-worker test pools (e.g. Vitest/Node threads) while blocking fork bombs
      NetworkMode: 'none', // Zero egress / no SSRF
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      AutoRemove: false,
    };

    if (this.runtime && this.runtime !== 'default') {
      hostConfig.Runtime = this.runtime;
    }

    return {
      Image: this.image,
      WorkingDir: WORKSPACE_ROOT,
      Cmd: ['sleep', 'infinity'],
      Tty: false,
      OpenStdin: false,
      Labels: {
        'codepilot.managed': 'true',
        'codepilot.session_id': this.sessionId,
      },
      HostConfig: hostConfig,
    };
  }

  /**
   * Verifies Fail-Closed runtime gate, creates and starts the hardened sandbox container.
   */
  public async start(initialFiles?: Record<string, string>): Promise<string> {
    if (this.destroyed) {
      throw new Error('Cannot start a destroyed sandbox');
    }
    if (this.containerId && this.container) {
      return this.containerId;
    }

    await verifySandboxRuntimeGate(this.docker, {
      sandboxRuntime: this.runtime,
    });

    const container = await this.docker.createContainer(this.buildContainerConfig());
    await container.start();

    this.container = container;
    this.containerId = container.id;

    if (initialFiles && Object.keys(initialFiles).length > 0) {
      await this.writeFiles(initialFiles);
    }

    return this.containerId;
  }

  /**
   * Detaches local container references without stopping or removing the remote Docker container
   * (safe for stateless request-scoped wrappers).
   */
  public detach(): void {
    this.container = null;
    this.containerId = null;
  }

  /**
   * Attaches this sandbox instance to an existing running container (used by stateless replicas).
   * - Returns `'attached'` when the container is running and matches this session's managed labels.
   * - Returns `'not_found'` when Docker reports 404 (or empty container ID).
   * - Returns `'stopped'` when the managed container exists for this session but is not running.
   * - Throws on label mismatch (foreign/unmanaged container), destroyed sandbox, or transient Docker errors.
   */
  public async attach(containerId: string): Promise<AttachSandboxResult> {
    if (this.destroyed) {
      throw new Error('Cannot attach to a destroyed sandbox');
    }
    const normalizedId = containerId.trim();
    if (!normalizedId) {
      return 'not_found';
    }
    if (this.container && this.containerId && this.containerId !== normalizedId) {
      throw new Error(
        `Sandbox is already bound to container ${this.containerId}; cannot attach to ${normalizedId}`
      );
    }

    const container = this.docker.getContainer(normalizedId);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        if (this.containerId === normalizedId) {
          this.detach();
        }
        return 'not_found';
      }
      throw err;
    }

    if (this.destroyed) {
      throw new Error('Cannot attach to a destroyed sandbox');
    }
    if (this.container && this.containerId && this.containerId !== normalizedId) {
      throw new Error(
        `Sandbox is already bound to container ${this.containerId}; cannot attach to ${normalizedId}`
      );
    }

    const labels = info?.Config?.Labels;
    if (
      labels?.['codepilot.managed'] !== 'true' ||
      labels?.['codepilot.session_id'] !== this.sessionId
    ) {
      throw new SandboxOwnershipMismatchError(normalizedId, this.sessionId, 'attach to');
    }

    if (info?.State?.Running !== true) {
      if (this.containerId === normalizedId) {
        this.detach();
      }
      return 'stopped';
    }

    this.container = container;
    this.containerId = normalizedId;
    return 'attached';
  }

  private ensureRunningContainer(): Docker.Container {
    if (this.destroyed) {
      throw new Error('Sandbox has been destroyed');
    }
    if (!this.container) {
      throw new Error('Sandbox container has not been started');
    }
    return this.container;
  }

  /**
   * Writes one or more files into /workspace via in-memory tar stream.
   */
  public async writeFiles(files: Record<string, string | Buffer>): Promise<void> {
    const container = this.ensureRunningContainer();
    if (Object.keys(files).length === 0) return;
    const tarStream = packFilesToTar(files);
    await container.putArchive(tarStream, { path: WORKSPACE_ROOT });
  }

  public async writeFile(filePath: string, content: string): Promise<void> {
    await this.writeFiles({ [filePath]: content });
  }

  /**
   * Reads a UTF-8 file from /workspace via tar stream. Returns null if the file does not exist.
   */
  public async readFileOrNull(filePath: string): Promise<string | null> {
    const container = this.ensureRunningContainer();
    const absPath = resolveWorkspacePath(filePath);
    try {
      const archiveStream = await container.getArchive({ path: absPath });
      const buf = await extractSingleFileFromTar(archiveStream);
      return buf.toString('utf8');
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  public async readFile(filePath: string): Promise<string> {
    const content = await this.readFileOrNull(filePath);
    if (content === null) {
      throw new Error(`File not found in sandbox: ${filePath}`);
    }
    return content;
  }

  private async readWorkspaceArchive(container: Docker.Container, maxBytes: number): Promise<Buffer> {
    const archiveStream = await container.getArchive({ path: WORKSPACE_ROOT });

    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        (archiveStream as unknown as { destroy?: () => void }).destroy?.();
        reject(err);
      };

      archiveStream.on('data', (chunk: unknown) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          fail(new SandboxSnapshotTooLargeError(totalBytes, maxBytes));
          return;
        }
        chunks.push(buf);
      });

      archiveStream.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });

      archiveStream.on('error', (err: Error) => fail(err));
    });
  }

  /**
   * Exports /workspace as an in-memory tar archive buffer for durable approval persistence.
   * Rejects with `SandboxSnapshotTooLargeError` if the archive exceeds `maxBytes`.
   */
  public async exportWorkspaceSnapshot(maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES): Promise<Buffer> {
    const container = this.ensureRunningContainer();
    return this.readWorkspaceArchive(container, maxBytes);
  }

  /**
   * Exports `/workspace` from any managed container (running OR already stopped/exited) by ID.
   * - Returns `Buffer` when export succeeds.
   * - Returns `null` when Docker reports 404 (container already removed).
   * - Throws `SandboxOwnershipMismatchError` on label mismatch, `SandboxSnapshotTooLargeError`
   *   when exceeding `maxBytes`, or the underlying error on transient Docker failures.
   */
  public async exportWorkspaceSnapshotById(
    containerId: string,
    maxBytes = DEFAULT_MAX_SNAPSHOT_BYTES
  ): Promise<Buffer | null> {
    const normalizedId = containerId.trim();
    if (!normalizedId) {
      return null;
    }

    const container = this.docker.getContainer(normalizedId);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        return null;
      }
      throw err;
    }

    const labels = info?.Config?.Labels;
    if (
      labels?.['codepilot.managed'] !== 'true' ||
      labels?.['codepilot.session_id'] !== this.sessionId
    ) {
      throw new SandboxOwnershipMismatchError(normalizedId, this.sessionId, 'export snapshot from');
    }

    try {
      return await this.readWorkspaceArchive(container, maxBytes);
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Restores a /workspace tar archive previously captured by exportWorkspaceSnapshot.
   */
  public async restoreWorkspaceSnapshot(tarBuffer: Buffer): Promise<void> {
    const container = this.ensureRunningContainer();
    const pass = new PassThrough();
    pass.end(tarBuffer);
    await container.putArchive(pass, { path: '/' });
  }

  /**
   * Executes a shell command inside /workspace with hard timeout and streaming stdout/stderr.
   */
  public async exec(
    command: string,
    options: {
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      emitTerminalChunks?: boolean;
      onChunk?: (event: TerminalChunkEvent) => void;
    } = {}
  ): Promise<ExecResult> {
    const container = this.ensureRunningContainer();
    if (options.signal?.aborted) {
      throw new Error('Command aborted');
    }

    const emitTerminalChunks = options.emitTerminalChunks ?? true;
    const timeoutMs = options.timeoutMs ?? this.commandTimeoutMs;
    const workDir = options.cwd ? resolveWorkspacePath(options.cwd) : WORKSPACE_ROOT;
    const startedAt = Date.now();

    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1000));
    const cmd = ['timeout', '-k', '2', String(timeoutSeconds), 'bash', '-lc', command];

    const execInstance = await container.exec({
      Cmd: cmd,
      WorkingDir: workDir,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });

    if (options.signal?.aborted) {
      throw new Error('Command aborted');
    }

    const rawStream = await execInstance.start({ hijack: true, stdin: false });

    const stdoutPass = new PassThrough();
    const stderrPass = new PassThrough();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    stdoutPass.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdoutChunks.push(text);
      const event: TerminalChunkEvent = { stream: 'stdout', chunk: text };
      if (emitTerminalChunks) {
        this.onTerminalChunk?.(event);
      }
      options.onChunk?.(event);
    });

    stderrPass.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderrChunks.push(text);
      const event: TerminalChunkEvent = { stream: 'stderr', chunk: text };
      if (emitTerminalChunks) {
        this.onTerminalChunk?.(event);
      }
      options.onChunk?.(event);
    });

    this.docker.modem.demuxStream(rawStream, stdoutPass, stderrPass);

    let timedOut = false;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        (rawStream as unknown as { destroy?: () => void }).destroy?.();
        finish(new Error('Command aborted'));
      };
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        stdoutPass.end();
        stderrPass.end();
        if (err) reject(err);
        else resolve();
      };

      // Host-side safety timeout slightly above container `timeout -k 2`
      const timer = setTimeout(() => {
        timedOut = true;
        const msg = `\n[sandbox] Command timed out after ${timeoutMs}ms\n`;
        stderrChunks.push(msg);
        const event: TerminalChunkEvent = { stream: 'stderr', chunk: msg };
        if (emitTerminalChunks) {
          this.onTerminalChunk?.(event);
        }
        options.onChunk?.(event);
        (rawStream as unknown as { destroy?: () => void }).destroy?.();
        finish();
      }, timeoutMs + 2500);

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      rawStream.on('end', () => finish());
      rawStream.on('close', () => finish());
      rawStream.on('error', (err: Error) => finish(err));
    });

    let exitCode = timedOut ? 124 : 0;
    if (!timedOut) {
      const inspectData = await execInstance.inspect();
      exitCode = inspectData.ExitCode ?? 0;
      if (exitCode === 124) {
        timedOut = true;
      }
    }

    return {
      exitCode,
      stdout: stdoutChunks.join(''),
      stderr: stderrChunks.join(''),
      timedOut,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Lists workspace files (relative to /workspace), excluding .git and node_modules.
   * Suppresses terminal chunk streaming so internal JSON metadata never leaks into UI terminals.
   */
  public async listFiles(subDir = '.'): Promise<SandboxFileEntry[]> {
    const targetDir = resolveWorkspacePath(subDir);
    const pyScript = [
      'import os, sys, json',
      'root = sys.argv[1]',
      'out = []',
      'for dp, dn, fn in os.walk(root):',
      "    dn[:] = sorted([d for d in dn if d not in ('.git', 'node_modules', '__pycache__', '.pytest_cache', '.venv')])",
      '    for f in sorted(fn):',
      '        p = os.path.join(dp, f)',
      '        if os.path.islink(p):',
      '            continue',
      "        rel = os.path.relpath(p, '/workspace').replace('\\\\', '/')",
      "        out.append({'path': rel, 'size': os.path.getsize(p)})",
      'print(json.dumps(out))',
    ].join('\n');

    const quotePosix = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const res = await this.exec(`python3 -c ${quotePosix(pyScript)} ${quotePosix(targetDir)}`, {
      emitTerminalChunks: false,
    });
    if (res.exitCode !== 0) {
      throw new Error(`Failed to list sandbox files: ${res.stderr || res.stdout}`);
    }
    return JSON.parse(res.stdout.trim() || '[]') as SandboxFileEntry[];
  }

  /**
   * Stops and removes the underlying container.
   */
  public async destroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;

    if (!this.container) {
      return;
    }

    const target = this.container;
    this.container = null;

    try {
      await target.stop({ t: 2 });
    } catch {
      // Container may already be stopped
    }

    try {
      await target.remove({ force: true });
    } catch (err) {
      if (!isDockerNotFoundError(err)) {
        throw err;
      }
    }
  }

  /**
   * Stops (if still running) and force-removes a managed container by ID, including
   * already-exited containers (`Running === false`). Returns cleanly when Docker reports 404,
   * and throws on label mismatch or transient Docker errors so `RECLAIMING` retries safely.
   */
  public async removeById(containerId: string): Promise<void> {
    const normalizedId = containerId.trim();
    if (!normalizedId) {
      return;
    }

    const container = this.docker.getContainer(normalizedId);
    let info: Docker.ContainerInspectInfo;
    try {
      info = await container.inspect();
    } catch (err) {
      if (isDockerNotFoundError(err)) {
        return;
      }
      throw err;
    }

    const labels = info?.Config?.Labels;
    if (
      labels?.['codepilot.managed'] !== 'true' ||
      labels?.['codepilot.session_id'] !== this.sessionId
    ) {
      throw new SandboxOwnershipMismatchError(normalizedId, this.sessionId, 'remove');
    }

    if (info?.State?.Running === true) {
      try {
        await container.stop({ t: 2 });
      } catch {
        // Proceed to force-remove even if container exited mid-stop
      }
    }

    try {
      await container.remove({ force: true });
    } catch (err) {
      if (!isDockerNotFoundError(err)) {
        throw err;
      }
    }

    if (this.containerId === normalizedId) {
      this.container = null;
      this.containerId = null;
      this.destroyed = true;
    }
  }
}
