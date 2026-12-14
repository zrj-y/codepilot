import { randomUUID } from 'node:crypto';
import {
  ContextManager,
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  truncateToolOutput,
  type ApprovalExecOutcome,
} from './context-manager.js';
import {
  GithubMcpClient,
  parseGithubRepoUrl,
  type ParsedGithubRepo,
} from './extensions/github-mcp.js';
import {
  createSandboxExtension,
  type CircuitBreakerEvent,
  type TestRoundEvent,
} from './extensions/sandbox-ext.js';
import type { PendingApprovalPayload, SecurityRule } from './extensions/security-ext.js';
import {
  createPiAgentRunner,
  formatToolResultForSse,
  type AgentRunner,
} from './pi-agent-runner.js';
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  HardenedDockerSandbox,
  WORKSPACE_ROOT,
  type TerminalChunkEvent,
} from './sandbox/docker-sandbox.js';
import {
  ContextEntryRepository,
  MessageRepository,
  SessionRepository,
  SnapshotRepository,
  TaskNodeRepository,
  TaskRepository,
  type ApprovalDecision,
  type ApprovalNodeInput,
  type ApprovalNodeOutput,
  type CircuitBreakerNodeInput,
  type CircuitBreakerNodeOutput,
  type Database,
  type EventCacheStore,
  type MessageRecord,
  type SessionEventListener,
  type SessionLockManager,
  type SessionRecord,
  type SseEventEnvelope,
  type SseEventType,
  type TaskNodeRecord,
  type TaskRecord,
} from './storage/index.js';
import {
  TaskCoordinator,
  TaskStateTransitionError,
  type DestroySessionResult,
  type PiDeltaEntriesInput,
  type RecoverOrphanedTaskResult,
} from './task-coordinator.js';

export class SessionNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export class ApprovalNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(approvalId: string) {
    super(`Approval request not found: ${approvalId}`);
    this.name = 'ApprovalNotFoundError';
  }
}

export class TaskNodeNotFoundError extends Error {
  public readonly statusCode = 404;
  constructor(nodeId: string) {
    super(`Task node not found: ${nodeId}`);
    this.name = 'TaskNodeNotFoundError';
  }
}

export class SessionBusyError extends Error {
  public readonly statusCode = 409;
  constructor(sessionId: string) {
    super(`Session ${sessionId} is currently busy executing another task.`);
    this.name = 'SessionBusyError';
  }
}

export class SessionStateError extends Error {
  public readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'SessionStateError';
  }
}

export class ApprovalConflictError extends Error {
  public readonly statusCode = 409;
  constructor(approvalId: string, status: string) {
    super(`Approval ${approvalId} has already been resolved with status ${status}.`);
    this.name = 'ApprovalConflictError';
  }
}

export type SandboxFactory = (options: {
  sessionId: string;
  onTerminalChunk: (event: TerminalChunkEvent) => void;
  onIdleDestroy: (sandboxId: string) => void;
}) => HardenedDockerSandbox;

export interface SessionManagerMetricsHooks {
  onSandboxCountChange?: (delta: number) => void;
  onTestRound?: (event: TestRoundEvent) => void;
  onApprovalIntercepted?: (pending: PendingApprovalPayload) => void;
  onApprovalResolved?: (decision: ApprovalDecision) => void;
  onCircuitBreakerTripped?: (event: CircuitBreakerEvent) => void;
}

export interface CodePilotSessionManagerOptions {
  db: Database;
  lockManager: SessionLockManager;
  eventCache: EventCacheStore;
  contextManager?: ContextManager;
  taskCoordinator?: TaskCoordinator;
  githubClient?: GithubMcpClient;
  sandboxFactory?: SandboxFactory;
  agentRunner?: AgentRunner;
  metrics?: SessionManagerMetricsHooks;
  lockTtlMs?: number;
  maxSnapshotBytes?: number;
  maxToolOutputChars?: number;
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  customSecurityRules?: SecurityRule[];
}

export interface CreateSessionInput {
  files?: Record<string, string>;
  repoUrl?: string;
}

export interface SessionFileContent {
  path: string;
  size: number;
  content: string;
}

export interface ShutdownOptions {
  /** Whether to stop & remove locally tracked Docker containers (default: true). */
  destroySandboxes?: boolean;
}

function generateId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function parseApprovalNodeInput(node: TaskNodeRecord): ApprovalNodeInput {
  const raw = node.input ?? {};
  const toolCallId = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
  const toolName = typeof raw.toolName === 'string' ? raw.toolName : '';
  const commandOrArgs = typeof raw.commandOrArgs === 'string' ? raw.commandOrArgs : '';
  const reason = typeof raw.reason === 'string' ? raw.reason : '';
  const ruleId = typeof raw.ruleId === 'string' ? raw.ruleId : 'unknown';
  const toolArgs =
    raw.toolArgs && typeof raw.toolArgs === 'object' && !Array.isArray(raw.toolArgs)
      ? (raw.toolArgs as Record<string, unknown>)
      : {};

  if (!toolCallId || !toolName) {
    throw new Error(
      `Approval node "${node.id}" is missing required toolCallId or toolName metadata.`
    );
  }

  return {
    toolCallId,
    toolName,
    toolArgs,
    commandOrArgs,
    riskLevel: 'HIGH',
    ruleId,
    reason,
  };
}

/**
 * Deterministically executes a human-approved tool call using exact persisted parameters
 * so the LLM cannot mutate high-risk arguments after approval.
 */
async function executeApprovedTool(
  approval: ApprovalNodeInput,
  sandbox: HardenedDockerSandbox,
  githubClient: GithubMcpClient,
  emit: (type: SseEventType, payload: Record<string, unknown>) => Promise<void>,
  maxToolOutputChars: number,
  signal?: AbortSignal
): Promise<ApprovalExecOutcome> {
  const startedAt = Date.now();
  await emit('tool_start', {
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    args: approval.toolArgs,
  });

  let isError = false;
  let output = '';

  try {
    if (signal?.aborted) {
      throw new Error('Operation aborted');
    }

    if (approval.toolName === 'bash' || approval.toolName === 'powershell') {
      if (typeof approval.toolArgs.command !== 'string' || approval.toolArgs.command.length === 0) {
        throw new Error(`Approved "${approval.toolName}" tool is missing a valid command argument.`);
      }
      const res = await sandbox.exec(approval.toolArgs.command, { signal });
      isError = res.exitCode !== 0 || res.timedOut;
      output = [res.stdout, res.stderr].filter(Boolean).join('\n');
      if (!output) {
        output = res.timedOut
          ? 'Command timed out'
          : `Command exited with code ${res.exitCode}`;
      }
    } else if (approval.toolName === 'write') {
      if (
        typeof approval.toolArgs.path !== 'string' ||
        typeof approval.toolArgs.content !== 'string'
      ) {
        throw new Error('Approved "write" tool is missing required path or content arguments.');
      }
      const sandboxExt = createSandboxExtension({
        sandbox,
        onFileDiff: (diff) => {
          void emit('file_diff', { ...diff }).catch(() => {});
        },
      });
      const res = await sandboxExt.tools.write.execute(
        approval.toolCallId,
        { path: approval.toolArgs.path, content: approval.toolArgs.content },
        signal,
        undefined,
        { cwd: WORKSPACE_ROOT } as any
      );
      isError = Boolean((res as { isError?: boolean } | undefined)?.isError);
      output = formatToolResultForSse(res, maxToolOutputChars);
    } else if (approval.toolName === 'edit') {
      const sandboxExt = createSandboxExtension({
        sandbox,
        onFileDiff: (diff) => {
          void emit('file_diff', { ...diff }).catch(() => {});
        },
      });
      const res = await sandboxExt.tools.edit.execute(
        approval.toolCallId,
        approval.toolArgs as any,
        signal,
        undefined,
        { cwd: WORKSPACE_ROOT } as any
      );
      isError = Boolean((res as { isError?: boolean } | undefined)?.isError);
      output = formatToolResultForSse(res, maxToolOutputChars);
    } else if (approval.toolName.startsWith('mcp__github__')) {
      const mcpToolName = approval.toolName.slice('mcp__github__'.length);
      const mcpRes = await githubClient.callTool(mcpToolName, approval.toolArgs);
      isError = Boolean(mcpRes.isError);
      output = formatToolResultForSse(mcpRes, maxToolOutputChars);
    } else {
      throw new Error(`Unsupported approved tool: ${approval.toolName}`);
    }
  } catch (err) {
    isError = true;
    output = err instanceof Error ? err.message : String(err);
  }

  const boundedOutput = truncateToolOutput(output, maxToolOutputChars);

  await emit('tool_result', {
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    isError,
    output: boundedOutput,
    durationMs: Date.now() - startedAt,
  });

  return { isError, output: boundedOutput };
}

/**
 * Stateless, multi-instance session runtime orchestrator tying together:
 * - PostgreSQL transactional state machine (`TaskCoordinator` + 6 Drizzle repos)
 * - Pi context hydration & approval pairing (`ContextManager` + `pi-agent-runner`)
 * - Redis distributed session lock (`SessionLockManager`) & live SSE/Stream cache (`EventCacheStore`)
 * - Hardened Docker sandbox containers with cold-start snapshot recovery (`HardenedDockerSandbox`)
 */
export class CodePilotSessionManager {
  private readonly sessions: SessionRepository;
  private readonly tasks: TaskRepository;
  private readonly taskNodes: TaskNodeRepository;
  private readonly messages: MessageRepository;
  private readonly snapshots: SnapshotRepository;
  private readonly contextManager: ContextManager;
  private readonly taskCoordinator: TaskCoordinator;
  private readonly lockManager: SessionLockManager;
  private readonly eventCache: EventCacheStore;
  private readonly githubClient: GithubMcpClient;
  private readonly ownsGithubClient: boolean;
  private readonly sandboxFactory: SandboxFactory;
  private readonly agentRunner: AgentRunner;
  private readonly metrics?: SessionManagerMetricsHooks;
  private readonly lockTtlMs?: number;
  private readonly maxSnapshotBytes: number;
  private readonly maxToolOutputChars: number;

  private readonly localSandboxes = new Map<string, HardenedDockerSandbox>();
  private readonly pendingSandboxProvision = new Map<string, Promise<HardenedDockerSandbox>>();
  private readonly activeRuns = new Set<Promise<void>>();
  private readonly sessionAbortControllers = new Map<string, AbortController>();
  private readonly emitQueues = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(options: CodePilotSessionManagerOptions) {
    this.sessions = new SessionRepository(options.db);
    this.tasks = new TaskRepository(options.db);
    this.taskNodes = new TaskNodeRepository(options.db);
    this.messages = new MessageRepository(options.db);
    const contextEntries = new ContextEntryRepository(options.db);
    this.snapshots = new SnapshotRepository(options.db);

    this.maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    this.maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

    this.contextManager =
      options.contextManager ??
      new ContextManager({
        contextEntryRepo: contextEntries,
        db: options.db,
        maxToolOutputChars: this.maxToolOutputChars,
      });

    this.taskCoordinator =
      options.taskCoordinator ??
      new TaskCoordinator({
        db: options.db,
        sessions: this.sessions,
        tasks: this.tasks,
        taskNodes: this.taskNodes,
        messages: this.messages,
        snapshots: this.snapshots,
        contextManager: this.contextManager,
        maxSnapshotBytes: this.maxSnapshotBytes,
      });

    this.lockManager = options.lockManager;
    this.eventCache = options.eventCache;
    this.ownsGithubClient = !options.githubClient;
    this.githubClient = options.githubClient ?? new GithubMcpClient();
    this.metrics = options.metrics;
    this.lockTtlMs = options.lockTtlMs;

    this.sandboxFactory =
      options.sandboxFactory ??
      ((sbOpts) =>
        new HardenedDockerSandbox({
          sessionId: sbOpts.sessionId,
          onTerminalChunk: sbOpts.onTerminalChunk,
          onIdleDestroy: sbOpts.onIdleDestroy,
        }));

    this.agentRunner =
      options.agentRunner ??
      createPiAgentRunner({
        llmApiKey: options.llmApiKey,
        llmBaseUrl: options.llmBaseUrl,
        llmModel: options.llmModel,
        maxSseToolOutputChars: this.maxToolOutputChars,
        customSecurityRules: options.customSecurityRules,
      });
  }

  private enqueueEvent(
    sessionId: string,
    type: SseEventType,
    payload: Record<string, unknown>
  ): Promise<SseEventEnvelope> {
    const prev = this.emitQueues.get(sessionId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.eventCache.appendEvent(sessionId, type, payload));
    const tail = next.then(
      () => {},
      () => {}
    );
    this.emitQueues.set(sessionId, tail);
    void tail.finally(() => {
      if (this.emitQueues.get(sessionId) === tail) {
        this.emitQueues.delete(sessionId);
      }
    });
    return next;
  }

  private async flushEvents(sessionId: string): Promise<void> {
    const pending = this.emitQueues.get(sessionId);
    if (pending) {
      await pending;
    }
  }

  private safeMetric(fn: () => void): void {
    try {
      fn();
    } catch {
      // Metrics callbacks must never break task state transitions or strand active runs.
    }
  }

  private trackLocalSandbox(sessionId: string, sandbox: HardenedDockerSandbox): void {
    const previous = this.localSandboxes.get(sessionId);
    if (previous === sandbox) {
      return;
    }
    if (previous) {
      this.localSandboxes.delete(sessionId);
      this.safeMetric(() => this.metrics?.onSandboxCountChange?.(-1));
      previous.detach();
    }
    this.localSandboxes.set(sessionId, sandbox);
    this.safeMetric(() => this.metrics?.onSandboxCountChange?.(1));
  }

  private untrackLocalSandbox(sessionId: string, sandbox: HardenedDockerSandbox): boolean {
    if (this.localSandboxes.get(sessionId) !== sandbox) {
      return false;
    }
    this.localSandboxes.delete(sessionId);
    this.safeMetric(() => this.metrics?.onSandboxCountChange?.(-1));
    return true;
  }

  private createBoundSandbox(sessionId: string): HardenedDockerSandbox {
    const sandbox = this.sandboxFactory({
      sessionId,
      onTerminalChunk: (chunk) => {
        void this.enqueueEvent(sessionId, 'terminal_chunk', { ...chunk }).catch(() => {});
      },
      onIdleDestroy: (destroyedSandboxId) => {
        this.untrackLocalSandbox(sessionId, sandbox);
        void this.taskCoordinator.detachSandbox(sessionId, destroyedSandboxId).catch(() => {});
      },
    });
    return sandbox;
  }

  private async ensureSandboxForSession(
    session: SessionRecord,
    options: { allowColdStart?: boolean } = {}
  ): Promise<HardenedDockerSandbox> {
    const allowColdStart = options.allowColdStart ?? true;
    if (session.status !== 'READY') {
      throw new SessionStateError(`Session ${session.id} is not ready (status=${session.status}).`);
    }

    const existing = this.localSandboxes.get(session.id);
    if (existing && !existing.isDestroyed && existing.id) {
      if (session.sandboxId && existing.id === session.sandboxId) {
        return existing;
      }
      this.untrackLocalSandbox(session.id, existing);
      existing.detach();
    }

    const inFlight = this.pendingSandboxProvision.get(session.id);
    if (inFlight) {
      return inFlight;
    }

    if (!allowColdStart) {
      return this.provisionOrAttachSandbox(session, false);
    }

    const provisionPromise = this.provisionOrAttachSandbox(session, true);
    this.pendingSandboxProvision.set(session.id, provisionPromise);
    try {
      return await provisionPromise;
    } finally {
      if (this.pendingSandboxProvision.get(session.id) === provisionPromise) {
        this.pendingSandboxProvision.delete(session.id);
      }
    }
  }

  private async provisionOrAttachSandbox(
    session: SessionRecord,
    allowColdStart: boolean
  ): Promise<HardenedDockerSandbox> {
    const sandbox = this.createBoundSandbox(session.id);

    if (session.sandboxId) {
      const attached = await sandbox.attach(session.sandboxId);
      if (attached) {
        const latest = await this.sessions.findById(session.id);
        if (!latest || latest.status === 'DESTROYED') {
          sandbox.detach();
          throw new SessionStateError(`Session ${session.id} has been destroyed.`);
        }
        this.trackLocalSandbox(session.id, sandbox);
        return sandbox;
      }
    }

    if (!allowColdStart) {
      throw new SessionStateError(
        `Sandbox container for session ${session.id} is unavailable while a task is actively running.`
      );
    }

    // Container missing or GC'd after idle timeout -> spin up a fresh container and restore snapshot
    const newSandboxId = await sandbox.start();
    try {
      const snapshot = await this.snapshots.findBySessionId(session.id);
      if (snapshot) {
        await sandbox.restoreWorkspaceSnapshot(snapshot.archiveBytes);
      }

      let rebound = await this.taskCoordinator.rebindSandbox(
        session.id,
        newSandboxId,
        session.sandboxId
      );
      if (!rebound) {
        const latest = await this.sessions.findById(session.id);
        if (!latest || latest.status !== 'READY') {
          await sandbox.destroy().catch(() => {});
          throw new SessionStateError(
            `Session ${session.id} is not ready (status=${latest?.status ?? 'missing'}).`
          );
        }

        // If an async idle-destroy detached the dead container (`sandbox_id` -> null)
        // while we were cold-starting, retry CAS against `null` before discarding this container.
        if (latest.sandboxId === null && session.sandboxId !== null) {
          rebound = await this.taskCoordinator.rebindSandbox(session.id, newSandboxId, null);
        }

        if (!rebound) {
          await sandbox.destroy().catch(() => {});
          const afterRetry = await this.sessions.findById(session.id);
          if (!afterRetry || afterRetry.status !== 'READY') {
            throw new SessionStateError(
              `Session ${session.id} is not ready (status=${afterRetry?.status ?? 'missing'}).`
            );
          }
          if (afterRetry.sandboxId) {
            const fallback = this.createBoundSandbox(session.id);
            const attached = await fallback.attach(afterRetry.sandboxId);
            if (attached) {
              const postAttach = await this.sessions.findById(session.id);
              if (!postAttach || postAttach.status !== 'READY') {
                fallback.detach();
                throw new SessionStateError(`Session ${session.id} has been destroyed.`);
              }
              this.trackLocalSandbox(session.id, fallback);
              return fallback;
            }
          }
          throw new SessionStateError(
            `Failed to rebind sandbox for session ${session.id} after concurrent update.`
          );
        }
      }

      this.trackLocalSandbox(session.id, sandbox);
      return sandbox;
    } catch (err) {
      if (!sandbox.isDestroyed) {
        await sandbox.destroy().catch(() => {});
      }
      throw err;
    }
  }

  private trackBackgroundRun(task: Promise<void>): void {
    this.activeRuns.add(task);
    void task.finally(() => {
      this.activeRuns.delete(task);
    });
  }

  /**
   * Acquires the distributed per-session Redis lock (with automatic TTL renewal),
   * runs `prepare(signal)` synchronously before returning the HTTP response, and keeps
   * the lock held across the background `run()` lifecycle until completion.
   */
  private launchLockedBackgroundRun<TResult>(
    sessionId: string,
    prepare: (signal: AbortSignal) => Promise<{
      response: TResult;
      run?: () => Promise<void>;
    }>
  ): Promise<TResult> {
    if (this.shuttingDown) {
      return Promise.reject(new SessionStateError('SessionManager is shutting down.'));
    }

    let resolveReady!: (value: TResult) => void;
    let rejectReady!: (err: unknown) => void;
    const readyPromise = new Promise<TResult>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const lockTask = (async () => {
      let prepared = false;
      try {
        const lockRes = await this.lockManager.withSessionLock(
          sessionId,
          async (lockSignal) => {
            if (this.shuttingDown) {
              throw new SessionStateError('SessionManager is shutting down.');
            }

            const abortController = new AbortController();
            const onLockAbort = () => abortController.abort(lockSignal.reason);
            if (lockSignal.aborted) {
              abortController.abort(lockSignal.reason);
            } else {
              lockSignal.addEventListener('abort', onLockAbort, { once: true });
            }
            this.sessionAbortControllers.set(sessionId, abortController);

            try {
              const { response, run } = await prepare(abortController.signal);
              prepared = true;
              resolveReady(response);
              if (run) {
                await run();
              }
            } finally {
              lockSignal.removeEventListener('abort', onLockAbort);
              if (this.sessionAbortControllers.get(sessionId) === abortController) {
                this.sessionAbortControllers.delete(sessionId);
              }
            }
          },
          this.lockTtlMs !== undefined ? { ttlMs: this.lockTtlMs } : undefined
        );

        if (!lockRes.acquired && !prepared) {
          rejectReady(new SessionBusyError(sessionId));
        }
      } catch (err) {
        if (!prepared) {
          rejectReady(err);
        }
      }
    })();

    this.trackBackgroundRun(lockTask);
    return readyPromise;
  }

  public async createSession(
    input: CreateSessionInput = {}
  ): Promise<{ sessionId: string; sandboxId: string; status: 'READY' }> {
    const sessionId = generateId('sess');
    const repoUrl = input.repoUrl?.trim() || null;

    let initialFiles: Record<string, string> = { ...(input.files ?? {}) };
    if (repoUrl) {
      parseGithubRepoUrl(repoUrl);
      const fetched = await this.githubClient.fetchRepositoryFiles(repoUrl);
      initialFiles = { ...fetched.files, ...initialFiles };
    }

    await this.taskCoordinator.createSession({
      id: sessionId,
      repoUrl,
    });

    const sandbox = this.createBoundSandbox(sessionId);
    try {
      const sandboxId = await sandbox.start(initialFiles);
      const ready = await this.taskCoordinator.markSessionReady(sessionId, sandboxId);
      if (!ready) {
        await sandbox.destroy().catch(() => {});
        throw new SessionStateError(`Session ${sessionId} was destroyed during initialization.`);
      }
      this.trackLocalSandbox(sessionId, sandbox);
      return { sessionId, sandboxId, status: 'READY' };
    } catch (err) {
      this.untrackLocalSandbox(sessionId, sandbox);
      await sandbox.destroy().catch(() => {});
      await this.taskCoordinator
        .destroySession(sessionId, 'Session initialization failed')
        .catch(() => {});
      throw err;
    }
  }

  public async sendMessage(
    sessionId: string,
    content: string
  ): Promise<{ messageId: string; taskId: string; accepted: true }> {
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new SessionStateError('Message content cannot be empty.');
    }

    return this.launchLockedBackgroundRun(sessionId, async (signal) => {
      const messageId = generateId('msg');
      let started = await this.taskCoordinator.startUserTurn({
        sessionId,
        messageId,
        content,
      });

      if (started.status === 'session_busy') {
        // Because we hold the exclusive per-session Redis lock, any PG task still marked RUNNING
        // is an orphan from a crashed/partitioned worker (WAITING tasks are never touched).
        const recovered = await this.taskCoordinator.recoverOrphanedRunningTask(sessionId);
        if (recovered) {
          started = await this.taskCoordinator.startUserTurn({
            sessionId,
            messageId,
            content,
          });
        }
      }

      if (started.status === 'session_not_found') {
        throw new SessionNotFoundError(sessionId);
      }
      if (started.status === 'session_not_ready') {
        throw new SessionStateError(
          `Session ${sessionId} is not ready yet (status=${started.session.status}).`
        );
      }
      if (started.status === 'session_destroyed') {
        throw new SessionStateError(`Session ${sessionId} has been destroyed.`);
      }
      if (started.status === 'session_busy') {
        throw new SessionBusyError(sessionId);
      }

      return {
        response: {
          messageId: started.userMessage.id,
          taskId: started.task.id,
          accepted: true as const,
        },
        run: () =>
          this.executeAgentTurn({
            session: started.session,
            taskId: started.task.id,
            turnNodeId: started.turnNode.id,
            prompt: content,
            parentMessageId: started.userMessage.id,
            signal,
          }),
      };
    });
  }

  private async tryExportBestEffortSnapshot(
    sandbox: HardenedDockerSandbox
  ): Promise<Buffer | undefined> {
    try {
      return await sandbox.exportWorkspaceSnapshot(this.maxSnapshotBytes);
    } catch {
      return undefined;
    }
  }

  private async failTurn(params: {
    sessionId: string;
    taskId: string;
    turnNodeId: string;
    errorMessage: string;
    piDelta?: PiDeltaEntriesInput;
  }): Promise<void> {
    let transitionedToFailed = false;
    try {
      await this.taskCoordinator.commitTurnFailed({
        sessionId: params.sessionId,
        taskId: params.taskId,
        turnNodeId: params.turnNodeId,
        errorMessage: params.errorMessage,
        piDelta: params.piDelta,
      });
      transitionedToFailed = true;
    } catch (err) {
      if (err instanceof TaskStateTransitionError) {
        // Task is no longer RUNNING under this worker (destroyed, cancelled, waiting,
        // completed, or superseded by a newer task). Do not emit stale failure events.
        return;
      }
      console.error(
        `[SessionManager] Unexpected error committing FAILED state for task "${params.taskId}" in session "${params.sessionId}":`,
        err
      );
    }

    if (!transitionedToFailed) {
      const latestSession = await this.sessions.findById(params.sessionId).catch(() => null);
      if (
        !latestSession ||
        latestSession.status === 'DESTROYED' ||
        latestSession.activeTaskId !== params.taskId
      ) {
        return;
      }
    }

    await this.flushEvents(params.sessionId).catch(() => {});
    await this.enqueueEvent(params.sessionId, 'session_error', {
      message: params.errorMessage,
      taskId: params.taskId,
    }).catch(() => {});
    await this.enqueueEvent(params.sessionId, 'done', {
      status: 'FAILED',
      taskId: params.taskId,
    }).catch(() => {});
  }

  private async executeAgentTurn(params: {
    session: SessionRecord;
    taskId: string;
    turnNodeId: string;
    prompt: string;
    parentMessageId: string | null;
    signal: AbortSignal;
  }): Promise<void> {
    const { sessionId, taskId, turnNodeId, prompt, parentMessageId, signal } = {
      sessionId: params.session.id,
      taskId: params.taskId,
      turnNodeId: params.turnNodeId,
      prompt: params.prompt,
      parentMessageId: params.parentMessageId,
      signal: params.signal,
    };

    let turnCommitted = false;
    let activeSandbox: HardenedDockerSandbox | null = null;

    try {
      const latestSession = await this.sessions.findById(sessionId);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        turnCommitted = true;
        return;
      }
      if (signal.aborted) {
        throw new Error('Agent run was aborted.');
      }

      const sandbox = await this.ensureSandboxForSession(latestSession);
      activeSandbox = sandbox;
      sandbox.pauseIdleTimer?.();

      const defaultRepo: ParsedGithubRepo | undefined = latestSession.repoUrl
        ? parseGithubRepoUrl(latestSession.repoUrl)
        : undefined;

      const result = await this.agentRunner({
        sessionId,
        prompt,
        contextManager: this.contextManager,
        sandbox,
        githubClient: this.githubClient,
        defaultRepo,
        signal,
        onEvent: async (type, payload) => {
          await this.enqueueEvent(sessionId, type, payload);
        },
        onPersistCheckpoint: (piDelta) =>
          this.taskCoordinator.persistRunningContextDelta({
            sessionId,
            taskId,
            turnNodeId,
            piDelta,
          }),
        onTestRound: (round) => {
          this.safeMetric(() => this.metrics?.onTestRound?.(round));
        },
      });

      const assistantMsgInput =
        result.assistantText.trim().length > 0
          ? {
              id: generateId('msg'),
              ...(parentMessageId !== null ? { parentId: parentMessageId } : {}),
              role: 'assistant' as const,
              content: result.assistantText,
            }
          : undefined;

      if (result.outcome === 'waiting_approval' && result.interceptedApproval) {
        const pending = result.interceptedApproval;
        const snapshotBytes = await sandbox.exportWorkspaceSnapshot(this.maxSnapshotBytes);
        const approvalInput: ApprovalNodeInput = {
          toolCallId: pending.toolCallId,
          toolName: pending.toolName,
          toolArgs: pending.toolArgs,
          commandOrArgs: pending.commandOrArgs,
          riskLevel: pending.riskLevel,
          ruleId: pending.ruleId,
          reason: pending.reason,
        };

        await this.taskCoordinator.commitTurnWaiting({
          sessionId,
          taskId,
          turnNodeId,
          turnReason: pending.reason,
          waitingNode: {
            id: pending.approvalId,
            type: 'APPROVAL',
            input: { ...approvalInput },
          },
          piDelta: result.piDelta,
          message: assistantMsgInput,
          workspaceSnapshot: snapshotBytes,
        });
        turnCommitted = true;

        this.safeMetric(() => this.metrics?.onApprovalIntercepted?.(pending));
        await this.flushEvents(sessionId).catch(() => {});
        await this.enqueueEvent(sessionId, 'approval_required', {
          approvalId: pending.approvalId,
          toolName: pending.toolName,
          commandOrArgs: pending.commandOrArgs,
          riskLevel: pending.riskLevel,
          reason: pending.reason,
        }).catch(() => {});
        await this.enqueueEvent(sessionId, 'done', {
          status: 'WAITING_APPROVAL',
          taskId,
          approvalId: pending.approvalId,
        }).catch(() => {});
        return;
      }

      if (result.outcome === 'circuit_breaker' && result.circuitBreakerEvent) {
        const cbEvent = result.circuitBreakerEvent;
        const snapshotBytes = await sandbox.exportWorkspaceSnapshot(this.maxSnapshotBytes);
        const cbNodeId = generateId('cb');
        const cbInput: CircuitBreakerNodeInput = {
          consecutiveFailures: cbEvent.consecutiveFailures,
          maxConsecutiveFailures: cbEvent.maxConsecutiveFailures,
          command: cbEvent.command,
          output: truncateToolOutput(cbEvent.output, this.maxToolOutputChars),
        };

        await this.taskCoordinator.commitTurnWaiting({
          sessionId,
          taskId,
          turnNodeId,
          turnReason: `Circuit breaker tripped after ${cbEvent.consecutiveFailures}/${cbEvent.maxConsecutiveFailures} consecutive test failures.`,
          waitingNode: {
            id: cbNodeId,
            type: 'CIRCUIT_BREAKER',
            input: { ...cbInput },
          },
          piDelta: result.piDelta,
          message: assistantMsgInput,
          workspaceSnapshot: snapshotBytes,
        });
        turnCommitted = true;

        this.safeMetric(() => this.metrics?.onCircuitBreakerTripped?.(cbEvent));
        await this.flushEvents(sessionId).catch(() => {});
        await this.enqueueEvent(sessionId, 'session_error', {
          code: 'CIRCUIT_BREAKER',
          nodeId: cbNodeId,
          taskId,
          message: `Circuit breaker tripped after ${cbEvent.consecutiveFailures}/${cbEvent.maxConsecutiveFailures} consecutive test failures.`,
          consecutiveFailures: cbEvent.consecutiveFailures,
          maxConsecutiveFailures: cbEvent.maxConsecutiveFailures,
          command: cbEvent.command,
        }).catch(() => {});
        await this.enqueueEvent(sessionId, 'done', {
          status: 'WAITING_CIRCUIT_BREAKER',
          taskId,
          nodeId: cbNodeId,
        }).catch(() => {});
        return;
      }

      if (result.outcome === 'failed') {
        await this.failTurn({
          sessionId,
          taskId,
          turnNodeId,
          errorMessage: result.errorMessage ?? 'Agent turn failed.',
          piDelta: result.piDelta,
        });
        turnCommitted = true;
        return;
      }

      const snapshotBytes = await this.tryExportBestEffortSnapshot(sandbox);
      await this.taskCoordinator.commitTurnCompleted({
        sessionId,
        taskId,
        turnNodeId,
        piDelta: result.piDelta,
        message: assistantMsgInput,
        workspaceSnapshot: snapshotBytes,
      });
      turnCommitted = true;

      await this.flushEvents(sessionId).catch(() => {});
      await this.enqueueEvent(sessionId, 'done', {
        status: 'READY',
        taskId,
      }).catch(() => {});
    } catch (err) {
      if (turnCommitted) {
        return;
      }
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.failTurn({
        sessionId,
        taskId,
        turnNodeId,
        errorMessage,
      });
    } finally {
      activeSandbox?.resumeIdleTimer?.();
    }
  }

  public async resolveApproval(
    sessionId: string,
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string
  ): Promise<{ success: true; status: 'RUNNING'; taskId: string }> {
    return this.launchLockedBackgroundRun(sessionId, async (signal) => {
      const session = await this.sessions.findById(sessionId);
      if (!session) {
        throw new SessionNotFoundError(sessionId);
      }

      const existingNode = await this.taskNodes.findBySessionAndId(sessionId, approvalId);
      if (!existingNode || existingNode.type !== 'APPROVAL') {
        throw new ApprovalNotFoundError(approvalId);
      }

      const outcome = decision === 'APPROVE' ? 'SUCCEEDED' : 'REJECTED';
      const output: ApprovalNodeOutput = {
        decision,
        decisionReason: reason ?? null,
      };

      let claimed;
      try {
        claimed = await this.taskCoordinator.claimWaitingNode({
          sessionId,
          nodeId: approvalId,
          outcome,
          output: { ...output },
          reason: reason ?? null,
          mode: 'resume',
          nextTurnInput: {
            resumedFromApprovalId: approvalId,
            decision,
          },
        });
      } catch (err) {
        if (err instanceof TaskStateTransitionError) {
          throw new SessionStateError(err.message);
        }
        throw err;
      }

      if (claimed.status === 'not_found') {
        throw new ApprovalNotFoundError(approvalId);
      }
      if (claimed.status === 'already_resolved' || claimed.status === 'not_waiting') {
        throw new ApprovalConflictError(approvalId, claimed.record.status);
      }
      if (claimed.status !== 'claimed') {
        throw new SessionStateError(`Unexpected claim outcome for approval ${approvalId}.`);
      }

      this.safeMetric(() => this.metrics?.onApprovalResolved?.(decision));

      return {
        response: {
          success: true as const,
          status: 'RUNNING' as const,
          taskId: claimed.task.id,
        },
        run: () =>
          this.resumeAfterApproval({
            session,
            taskId: claimed.task.id,
            turnNodeId: claimed.nextTurnNode.id,
            approvalNode: claimed.resolvedNode,
            decision,
            reason,
            signal,
          }),
      };
    });
  }

  private async resumeAfterApproval(params: {
    session: SessionRecord;
    taskId: string;
    turnNodeId: string;
    approvalNode: TaskNodeRecord;
    decision: ApprovalDecision;
    reason?: string;
    signal: AbortSignal;
  }): Promise<void> {
    const { session, taskId, turnNodeId, approvalNode, decision, reason, signal } = params;
    let activeSandbox: HardenedDockerSandbox | null = null;
    try {
      const latestSession = await this.sessions.findById(session.id);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        return;
      }

      if (signal.aborted) {
        const refreshed = await this.sessions.findById(session.id);
        if (!refreshed || refreshed.status === 'DESTROYED') {
          return;
        }
        throw new Error('Approval resume was aborted.');
      }

      const sandbox = await this.ensureSandboxForSession(latestSession);
      activeSandbox = sandbox;
      sandbox.pauseIdleTimer?.();
      const approval = parseApprovalNodeInput(approvalNode);

      let execOutcome: ApprovalExecOutcome | undefined;
      let postExecSnapshot: Buffer | undefined;

      if (decision === 'APPROVE') {
        if (signal.aborted) {
          throw new Error('Approval execution was aborted.');
        }
        execOutcome = await executeApprovedTool(
          approval,
          sandbox,
          this.githubClient,
          async (type, payload) => {
            await this.enqueueEvent(session.id, type, payload);
          },
          this.maxToolOutputChars,
          signal
        );
        postExecSnapshot = await this.tryExportBestEffortSnapshot(sandbox);
      }

      const recorded = await this.taskCoordinator.recordApprovalOutcome({
        sessionId: session.id,
        taskId,
        approval: {
          toolCallId: approval.toolCallId,
          toolName: approval.toolName,
          commandOrArgs: approval.commandOrArgs,
        },
        decision,
        reason,
        execOutcome,
        messageId: generateId('msg'),
        workspaceSnapshot: postExecSnapshot,
      });

      const refreshedSession = (await this.sessions.findById(session.id)) ?? latestSession;
      await this.executeAgentTurn({
        session: refreshedSession,
        taskId,
        turnNodeId,
        prompt: recorded.approvalOutcome.promptText,
        parentMessageId: recorded.message.id,
        signal,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      await this.failTurn({
        sessionId: session.id,
        taskId,
        turnNodeId,
        errorMessage,
      });
    } finally {
      activeSandbox?.resumeIdleTimer?.();
    }
  }

  public async resolveCircuitBreaker(
    sessionId: string,
    nodeId: string,
    action: 'RESUME' | 'ABORT',
    reason?: string
  ): Promise<{ success: true; status: 'RUNNING' | 'CANCELLED'; taskId: string }> {
    return this.launchLockedBackgroundRun<{
      success: true;
      status: 'RUNNING' | 'CANCELLED';
      taskId: string;
    }>(sessionId, async (signal) => {
      const session = await this.sessions.findById(sessionId);
      if (!session) {
        throw new SessionNotFoundError(sessionId);
      }

      const existingNode = await this.taskNodes.findBySessionAndId(sessionId, nodeId);
      if (!existingNode || existingNode.type !== 'CIRCUIT_BREAKER') {
        throw new TaskNodeNotFoundError(nodeId);
      }

      const output: CircuitBreakerNodeOutput = {
        action,
        reason: reason ?? null,
      };

      const resumePrompt = reason?.trim()
        ? `Human reviewer chose to RESUME after circuit breaker pause. Guidance: ${reason.trim()}. Re-examine the failing tests and try a different approach.`
        : 'Human reviewer chose to RESUME after circuit breaker pause. Re-examine the failing tests and try a different approach.';

      let claimed;
      try {
        claimed = await this.taskCoordinator.claimWaitingNode({
          sessionId,
          nodeId,
          outcome: action === 'RESUME' ? 'SUCCEEDED' : 'CANCELLED',
          output: { ...output },
          reason: reason ?? null,
          mode: action === 'RESUME' ? 'resume' : 'cancel',
          nextTurnInput: {
            resumedFromCircuitBreakerId: nodeId,
            action,
          },
          ...(action === 'RESUME'
            ? {
                resumeMessage: {
                  id: generateId('msg'),
                  role: 'user' as const,
                  content: resumePrompt,
                },
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof TaskStateTransitionError) {
          throw new SessionStateError(err.message);
        }
        throw err;
      }

      if (claimed.status === 'not_found') {
        throw new TaskNodeNotFoundError(nodeId);
      }
      if (claimed.status === 'already_resolved' || claimed.status === 'not_waiting') {
        throw new SessionStateError(
          `Circuit breaker node ${nodeId} cannot be resolved (status=${claimed.record.status}).`
        );
      }

      if (claimed.status === 'cancelled') {
        await this.flushEvents(sessionId).catch(() => {});
        await this.enqueueEvent(sessionId, 'done', {
          status: 'CANCELLED',
          taskId: claimed.task.id,
        }).catch(() => {});
        return {
          response: {
            success: true as const,
            status: 'CANCELLED' as const,
            taskId: claimed.task.id,
          },
        };
      }

      return {
        response: {
          success: true as const,
          status: 'RUNNING' as const,
          taskId: claimed.task.id,
        },
        run: () =>
          this.executeAgentTurn({
            session,
            taskId: claimed.task.id,
            turnNodeId: claimed.nextTurnNode.id,
            prompt: resumePrompt,
            parentMessageId: claimed.resumeMessage?.id ?? null,
            signal,
          }),
      };
    });
  }

  public async destroySession(
    sessionId: string,
    reason = 'Session destroyed'
  ): Promise<DestroySessionResult | null> {
    // Commit terminal DESTROYED + CANCELLED in PostgreSQL FIRST under the session root lock,
    // capturing the authoritative pre-destroy `sandboxId` and preventing any in-flight turn
    // from waking up and racing to commit FAILED before cancellation lands.
    const destroyed = await this.taskCoordinator.destroySession(sessionId, reason);

    this.sessionAbortControllers.get(sessionId)?.abort(new Error(reason));

    // Wait for any in-flight local container provision/attach on this session to settle so
    // a newly started container cannot register into `localSandboxes` after teardown runs.
    const inFlightProvision = this.pendingSandboxProvision.get(sessionId);
    if (inFlightProvision) {
      await inFlightProvision.catch(() => {});
    }

    const localSandbox = this.localSandboxes.get(sessionId);
    if (localSandbox) {
      this.untrackLocalSandbox(sessionId, localSandbox);
      await localSandbox.destroy().catch(() => {});
    } else if (destroyed?.previousSandboxId) {
      const remoteSandbox = this.createBoundSandbox(sessionId);
      try {
        const attached = await remoteSandbox.attach(destroyed.previousSandboxId);
        if (attached) {
          await remoteSandbox.destroy();
        }
      } catch {
        // Best-effort remote container teardown
      }
    }

    if (destroyed) {
      await this.flushEvents(sessionId).catch(() => {});
      await this.enqueueEvent(sessionId, 'done', { status: 'DESTROYED' }).catch(() => {});
      await this.eventCache.clearSession(sessionId).catch(() => {});
    }

    return destroyed;
  }

  public async subscribeEvents(
    sessionId: string,
    lastEventId: number,
    onEvent: SessionEventListener
  ): Promise<() => Promise<void>> {
    const session = await this.sessions.findById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    return this.eventCache.subscribeSessionWithCatchUp(sessionId, lastEventId, onEvent);
  }

  /**
   * Attempts to recover an orphaned `RUNNING` task on `sessionId` by acquiring the exclusive
   * per-session Redis lock first. Returns `null` if a live worker currently holds the lock
   * or if no orphaned `RUNNING` task exists (never touches `WAITING` tasks).
   */
  public async recoverOrphanedTask(
    sessionId: string,
    reason?: string
  ): Promise<RecoverOrphanedTaskResult | null> {
    if (this.shuttingDown) {
      return null;
    }

    const lockRes = await this.lockManager.withSessionLock(
      sessionId,
      async () => this.taskCoordinator.recoverOrphanedRunningTask(sessionId, reason),
      this.lockTtlMs !== undefined ? { ttlMs: this.lockTtlMs } : undefined
    );

    return lockRes.acquired ? lockRes.value : null;
  }

  public async getSessionFiles(sessionId: string): Promise<{
    sessionId: string;
    files: SessionFileContent[];
  }> {
    const session = await this.sessions.findById(sessionId);
    if (!session) {
      throw new SessionNotFoundError(sessionId);
    }
    if (session.status !== 'READY') {
      throw new SessionStateError(`Session ${sessionId} is not ready (status=${session.status}).`);
    }

    const activeTask = session.activeTaskId
      ? await this.tasks.findById(session.activeTaskId)
      : null;
    const allowColdStart = activeTask?.status !== 'RUNNING';
    const sandbox = await this.ensureSandboxForSession(session, { allowColdStart });
    const entries = await sandbox.listFiles();
    const files: SessionFileContent[] = [];

    for (const entry of entries) {
      const content = (await sandbox.readFileOrNull(entry.path)) ?? '';
      files.push({
        path: entry.path,
        size: entry.size,
        content,
      });
    }

    return { sessionId, files };
  }

  public getSession(sessionId: string): Promise<SessionRecord | null> {
    return this.sessions.findById(sessionId);
  }

  public listSessions(limit = 50): Promise<SessionRecord[]> {
    return this.sessions.listRecent(limit);
  }

  public listMessages(sessionId: string): Promise<MessageRecord[]> {
    return this.messages.listBySession(sessionId);
  }

  public listTasks(sessionId: string): Promise<TaskRecord[]> {
    return this.tasks.listBySession(sessionId);
  }

  public listTaskNodes(taskId: string): Promise<TaskNodeRecord[]> {
    return this.taskNodes.listByTask(taskId);
  }

  public async listPendingApprovals(sessionId: string): Promise<TaskNodeRecord[]> {
    const waiting = await this.taskNodes.listBySessionAndStatus(sessionId, 'WAITING');
    return waiting.filter((node) => node.type === 'APPROVAL');
  }

  public async waitForBackgroundRuns(): Promise<void> {
    while (this.activeRuns.size > 0) {
      await Promise.allSettled([...this.activeRuns]);
    }
  }

  public async shutdown(options: ShutdownOptions = {}): Promise<void> {
    const destroySandboxes = options.destroySandboxes ?? true;
    this.shuttingDown = true;

    for (const ac of this.sessionAbortControllers.values()) {
      ac.abort(new Error('SessionManager shutting down'));
    }
    await this.waitForBackgroundRuns();
    if (this.pendingSandboxProvision.size > 0) {
      await Promise.allSettled([...this.pendingSandboxProvision.values()]);
    }

    const entries = Array.from(this.localSandboxes.entries());
    this.localSandboxes.clear();

    await Promise.allSettled(
      entries.map(async ([, sb]) => {
        this.safeMetric(() => this.metrics?.onSandboxCountChange?.(-1));
        if (destroySandboxes) {
          if (!sb.isDestroyed) {
            await sb.destroy();
          }
        } else {
          sb.detach();
        }
      })
    );

    if (this.ownsGithubClient) {
      await this.githubClient.close().catch(() => {});
    }
  }
}
