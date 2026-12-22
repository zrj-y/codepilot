import path from 'node:path';
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type EditOperations,
  type ExtensionAPI,
  type ExtensionFactory,
  type ExtensionToolContext,
  type ReadOperations,
  type ToolCallEvent,
  type ToolDefinition,
  type WriteOperations,
} from '@earendil-works/pi-coding-agent';
import {
  WORKSPACE_ROOT,
  resolveWorkspacePath,
  type ExecResult,
  type TerminalChunkEvent,
} from '../sandbox/docker-sandbox.js';

export const DEFAULT_MAX_CONSECUTIVE_TEST_FAILURES = 5;

export interface SandboxFileDiffEvent {
  filePath: string;
  originalContent: string;
  modifiedContent: string;
}

export interface TestRoundEvent {
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  passed: boolean;
  command: string;
  exitCode: number;
}

export interface CircuitBreakerEvent {
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  command: string;
  output: string;
}

export interface SandboxLike {
  readonly commandTimeoutMs: number;
  readFileOrNull(filePath: string): Promise<string | null>;
  writeFile(filePath: string, content: string): Promise<void>;
  exec(
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      emitTerminalChunks?: boolean;
      onChunk?: (event: TerminalChunkEvent) => void;
    }
  ): Promise<ExecResult>;
}

export interface SandboxExtensionOptions {
  sandbox: SandboxLike;
  maxConsecutiveTestFailures?: number;
  onFileDiff?: (diff: SandboxFileDiffEvent) => void;
  onTestRound?: (event: TestRoundEvent) => void;
  onCircuitBreakerTripped?: (
    event: CircuitBreakerEvent
  ) => void | Promise<'RESUME' | 'ABORT' | void>;
}

/**
 * Normalizes paths produced by Pi's host path resolver into strict POSIX /workspace paths.
 * Strips Windows drive letters only when resolving to `<drive>:/workspace(...)`, preserving
 * traversal protection against paths like `D:/etc/passwd` or `../etc/passwd`.
 */
export function toSandboxPath(inputPath: string, hostCwd?: string): string {
  const normalizedInput = inputPath.replace(/\\/g, '/').trim();

  if (hostCwd) {
    const normHostCwd = hostCwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normHostCwd.length > 0) {
      const cmpInput = process.platform === 'win32' ? normalizedInput.toLowerCase() : normalizedInput;
      const cmpHost = process.platform === 'win32' ? normHostCwd.toLowerCase() : normHostCwd;
      if (cmpInput === cmpHost) {
        return WORKSPACE_ROOT;
      }
      if (cmpInput.startsWith(`${cmpHost}/`)) {
        return resolveWorkspacePath(normalizedInput.slice(normHostCwd.length + 1));
      }
    }
  }

  const winWorkspaceMatch = normalizedInput.match(/^[A-Za-z]:(\/workspace(?:\/.*)?)$/);
  const candidate = winWorkspaceMatch ? winWorkspaceMatch[1] : normalizedInput;
  if (/^[A-Za-z]:/.test(candidate)) {
    throw new Error(`Path escapes sandbox workspace: ${inputPath}`);
  }
  return resolveWorkspacePath(candidate);
}

/**
 * Converts a sandbox absolute path to a /workspace-relative POSIX path for UI diffs.
 */
export function toWorkspaceRelativePath(sandboxAbsPath: string): string {
  const resolved = resolveWorkspacePath(sandboxAbsPath);
  return path.posix.relative(WORKSPACE_ROOT, resolved);
}

/**
 * Detects whether a bash command invokes a unit test runner.
 */
export function isTestCommand(command: string): boolean {
  const segments = command.split(/&&|\|\||[;\n|]/);
  for (const rawSeg of segments) {
    const stripped = rawSeg
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
    if (!stripped) continue;

    if (
      /^(?:pytest|py\.test|python3?\s+-m\s+(?:pytest|unittest))(?:\s|$)/.test(stripped) ||
      /^(?:(?:npx|pnpm(?:\s+exec)?|yarn|bunx)\s+)?(?:vitest|jest|mocha)(?:\s|$)/.test(stripped) ||
      /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/.test(stripped) ||
      /^(?:node\s+--test|go\s+test|cargo\s+test)(?:\s|$)/.test(stripped)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Tracks consecutive unit test failures and trips once the threshold is reached.
 */
export class TestCircuitBreaker {
  private readonly _maxFailures: number;
  private _consecutiveFailures = 0;
  private _tripped = false;
  private _lastCommand: string | undefined;

  constructor(maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_TEST_FAILURES) {
    if (!Number.isInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) {
      throw new Error(`Invalid maxConsecutiveFailures: ${maxConsecutiveFailures}`);
    }
    this._maxFailures = maxConsecutiveFailures;
  }

  public get maxFailures(): number {
    return this._maxFailures;
  }

  public get consecutiveFailures(): number {
    return this._consecutiveFailures;
  }

  public get isTripped(): boolean {
    return this._tripped;
  }

  public get lastCommand(): string | undefined {
    return this._lastCommand;
  }

  public reset(): void {
    this._consecutiveFailures = 0;
    this._tripped = false;
    this._lastCommand = undefined;
  }

  public recordTestResult(
    command: string,
    exitCode: number,
    timedOut: boolean
  ): { passed: boolean; consecutiveFailures: number; justTripped: boolean } {
    if (exitCode === 0 && !timedOut) {
      this._consecutiveFailures = 0;
      this._tripped = false;
      return { passed: true, consecutiveFailures: 0, justTripped: false };
    }

    this._consecutiveFailures += 1;
    this._lastCommand = command;
    const justTripped = this._consecutiveFailures >= this._maxFailures;
    if (justTripped) {
      this._tripped = true;
    }
    return {
      passed: false,
      consecutiveFailures: this._consecutiveFailures,
      justTripped,
    };
  }
}

function createEnoentError(filePath: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory: ${filePath}`), {
    code: 'ENOENT',
  });
}

function withSandboxCwd<T extends ToolDefinition<any, any, any>>(tool: T): T {
  return {
    ...tool,
    execute(toolCallId, params, signal, onUpdate, ctx) {
      const sandboxCtx = (ctx
        ? { ...ctx, cwd: WORKSPACE_ROOT }
        : { cwd: WORKSPACE_ROOT }) as ExtensionToolContext;
      return tool.execute(toolCallId, params, signal, onUpdate, sandboxCtx);
    },
  };
}

/**
 * Creates a Pi extension factory and tool definitions that route all bash/read/write/edit
 * operations into the session's HardenedDockerSandbox, emit file_diff events on mutations,
 * and trip a circuit breaker after consecutive unit-test failures.
 */
export function createSandboxExtension(options: SandboxExtensionOptions) {
  const { sandbox } = options;
  const circuitBreaker = new TestCircuitBreaker(
    options.maxConsecutiveTestFailures ?? DEFAULT_MAX_CONSECUTIVE_TEST_FAILURES
  );

  const writeWithDiff = async (absPath: string, content: string): Promise<void> => {
    const sandboxPath = toSandboxPath(absPath);
    const originalContent = (await sandbox.readFileOrNull(sandboxPath)) ?? '';
    await sandbox.writeFile(sandboxPath, content);
    const modifiedContent = (await sandbox.readFileOrNull(sandboxPath)) ?? content;

    options.onFileDiff?.({
      filePath: toWorkspaceRelativePath(sandboxPath),
      originalContent,
      modifiedContent,
    });
  };

  const readOps: ReadOperations = {
    access: async (absolutePath: string) => {
      const sandboxPath = toSandboxPath(absolutePath);
      const content = await sandbox.readFileOrNull(sandboxPath);
      if (content === null) {
        throw createEnoentError(sandboxPath);
      }
    },
    readFile: async (absolutePath: string) => {
      const sandboxPath = toSandboxPath(absolutePath);
      const content = await sandbox.readFileOrNull(sandboxPath);
      if (content === null) {
        throw createEnoentError(sandboxPath);
      }
      return Buffer.from(content, 'utf8');
    },
    detectImageMimeType: async () => null,
  };

  const writeOps: WriteOperations = {
    mkdir: async (dir: string) => {
      toSandboxPath(dir);
    },
    writeFile: async (absolutePath: string, content: string) => {
      await writeWithDiff(absolutePath, content);
    },
  };

  const editOps: EditOperations = {
    access: readOps.access,
    readFile: readOps.readFile,
    writeFile: writeOps.writeFile,
  };

  const bashOps: BashOperations = {
    exec: async (command, _cwd, { onData, signal, timeout }) => {
      if (signal?.aborted) {
        throw new Error('aborted');
      }

      const effectiveTimeoutMs =
        timeout !== undefined && Number.isFinite(timeout) && timeout > 0
          ? Math.min(Math.round(timeout * 1000), sandbox.commandTimeoutMs)
          : sandbox.commandTimeoutMs;

      const res = await sandbox.exec(command, {
        cwd: WORKSPACE_ROOT,
        timeoutMs: effectiveTimeoutMs,
        signal,
        onChunk: ({ chunk }) => onData(Buffer.from(chunk, 'utf8')),
      });

      if (isTestCommand(command)) {
        const rec = circuitBreaker.recordTestResult(command, res.exitCode, res.timedOut);
        options.onTestRound?.({
          consecutiveFailures: rec.consecutiveFailures,
          maxConsecutiveFailures: circuitBreaker.maxFailures,
          passed: rec.passed,
          command,
          exitCode: res.exitCode,
        });

        if (rec.justTripped) {
          const output = [res.stdout, res.stderr].filter(Boolean).join('\n');
          const action = await options.onCircuitBreakerTripped?.({
            consecutiveFailures: rec.consecutiveFailures,
            maxConsecutiveFailures: circuitBreaker.maxFailures,
            command,
            output,
          });
          if (action === 'RESUME') {
            circuitBreaker.reset();
          } else {
            throw new Error(
              `[CIRCUIT_BREAKER] Consecutive unit test failures reached ${rec.consecutiveFailures}/${circuitBreaker.maxFailures}. Execution suspended pending user intervention.`
            );
          }
        }
      }

      if (res.timedOut) {
        throw new Error(`timeout:${Math.ceil(effectiveTimeoutMs / 1000)}`);
      }

      return { exitCode: res.exitCode };
    },
  };

  const bash = withSandboxCwd(
    createBashToolDefinition(WORKSPACE_ROOT, {
      operations: bashOps,
      exposeSessionEnvironment: false,
    })
  );
  const read = withSandboxCwd(createReadToolDefinition(WORKSPACE_ROOT, { operations: readOps }));
  const write = withSandboxCwd(createWriteToolDefinition(WORKSPACE_ROOT, { operations: writeOps }));
  const edit = withSandboxCwd(createEditToolDefinition(WORKSPACE_ROOT, { operations: editOps }));

  const extension: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.registerTool(bash);
    pi.registerTool(read);
    pi.registerTool(write);
    pi.registerTool(edit);

    pi.on('before_agent_start', (event) => {
      event.systemPromptOptions.cwd = WORKSPACE_ROOT;
    });

    pi.on('tool_call', async (event: ToolCallEvent) => {
      if (
        circuitBreaker.isTripped &&
        (event.toolName === 'bash' || event.toolName === 'write' || event.toolName === 'edit')
      ) {
        return {
          block: true,
          reason:
            'Circuit breaker tripped after consecutive unit test failures. Reset or resume required.',
        };
      }
      return undefined;
    });
  };

  return {
    extension,
    circuitBreaker,
    tools: {
      bash,
      read,
      write,
      edit,
    },
  };
}
