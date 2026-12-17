import { randomUUID } from 'node:crypto';
import { ContextManager, DEFAULT_MAX_TOOL_OUTPUT_CHARS } from './context-manager.js';
import { GithubMcpClient, parseGithubRepoUrl } from './extensions/github-mcp.js';
import type { CircuitBreakerEvent, TestRoundEvent } from './extensions/sandbox-ext.js';
import type { PendingApprovalPayload, SecurityRule } from './extensions/security-ext.js';
import { createPiAgentRunner, type AgentRunner } from './pi-agent-runner.js';
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  SandboxSnapshotTooLargeError,
  packWorkspaceSnapshotToTar,
} from './sandbox/docker-sandbox.js';
import {
  SandboxManager,
  type ReclaimIdleSandboxesOptions,
  type ReclaimedSandboxRecord,
  type SandboxFactory,
  type SweepReclaimingSandboxesOptions,
} from './sandbox/sandbox-manager.js';
import {
  DEFAULT_REAPER_INTERVAL_MS,
  DEFAULT_REAPER_LIMIT,
  SandboxReaper,
  type IdleReaperCycleSummary,
  type IdleReaperOptions,
  type SandboxReaperPhase,
  type SandboxReaperState,
} from './sandbox/sandbox-reaper.js';
import {
  ApprovalConflictError,
  ApprovalNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
  SessionStateError,
  TaskNodeNotFoundError,
} from './session-errors.js';
import {
  ContextEntryRepository,
  MessageRepository,
  SandboxRepository,
  SessionRepository,
  SnapshotRepository,
  TaskNodeRepository,
  TaskRepository,
  ToolCallRepository,
  type ApprovalDecision,
  type ApprovalNodeOutput,
  type CircuitBreakerNodeOutput,
  type Database,
  type EventCacheStore,
  type MessageRecord,
  type SandboxRecord,
  type SessionEventListener,
  type SessionLockManager,
  type SessionRecord,
  type SseEventEnvelope,
  type SseEventType,
  type TaskNodeRecord,
  type TaskRecord,
  type ToolCallRecord,
} from './storage/index.js';
import {
  TaskCoordinator,
  TaskStateTransitionError,
  WorkspaceSnapshotSizeLimitError,
  type DestroySessionResult,
  type RecoverOrphanedTaskResult,
} from './task-coordinator.js';
import { TurnExecutor } from './turn-executor.js';

export {
  ApprovalConflictError,
  ApprovalNotFoundError,
  SessionBusyError,
  SessionNotFoundError,
  SessionStateError,
  TaskNodeNotFoundError,
} from './session-errors.js';
export {
  DEFAULT_REAPER_INTERVAL_MS,
  DEFAULT_REAPER_LIMIT,
  SandboxReaper,
  type IdleReaperCycleSummary,
  type IdleReaperOptions,
  type SandboxReaperPhase,
  type SandboxReaperState,
} from './sandbox/sandbox-reaper.js';
export type {
  ReclaimIdleSandboxesOptions,
  ReclaimedSandboxRecord,
  SandboxFactory,
  SweepReclaimingSandboxesOptions,
} from './sandbox/sandbox-manager.js';

export interface SessionManagerMetricsHooks {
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
  /** Optional default configuration applied when `startIdleReaper()` is invoked. */
  idleReaper?: IdleReaperOptions;
  /** Automatically start the background idle/reclaiming reaper in the constructor (default: false). */
  autoStartIdleReaper?: boolean;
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

function generateId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Thin session orchestration facade exposing the HTTP-facing lifecycle API:
 * - Delegates Docker container lifecycle & PG-backed idle reclamation to `SandboxManager`
 * - Delegates agent turn execution & deterministic approval execution to `TurnExecutor`
 * - Delegates atomic PostgreSQL state transitions & fencing to `TaskCoordinator`
 */
export class CodePilotSessionManager {
  private readonly sessions: SessionRepository;
  private readonly sandboxes: SandboxRepository;
  private readonly tasks: TaskRepository;
  private readonly taskNodes: TaskNodeRepository;
  private readonly messages: MessageRepository;
  private readonly taskCoordinator: TaskCoordinator;
  private readonly lockManager: SessionLockManager;
  private readonly eventCache: EventCacheStore;
  private readonly githubClient: GithubMcpClient;
  private readonly ownsGithubClient: boolean;
  private readonly sandboxManager: SandboxManager;
  private readonly sandboxReaper: SandboxReaper;
  private readonly defaultIdleReaperOptions?: IdleReaperOptions;
  private readonly turnExecutor: TurnExecutor;
  private readonly metrics?: SessionManagerMetricsHooks;
  private readonly maxSnapshotBytes: number;
  private readonly lockTtlMs?: number;

  private readonly activeRuns = new Set<Promise<void>>();
  private readonly sessionAbortControllers = new Map<string, AbortController>();
  private readonly emitQueues = new Map<string, Promise<void>>();
  private shuttingDown = false;

  constructor(options: CodePilotSessionManagerOptions) {
    this.sessions = new SessionRepository(options.db);
    this.sandboxes = new SandboxRepository(options.db);
    this.tasks = new TaskRepository(options.db);
    this.taskNodes = new TaskNodeRepository(options.db);
    this.messages = new MessageRepository(options.db);
    const contextEntries = new ContextEntryRepository(options.db);
    const snapshots = new SnapshotRepository(options.db);
    const toolCalls = new ToolCallRepository(options.db);

    const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
    const maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

    const contextManager =
      options.contextManager ??
      new ContextManager({
        contextEntryRepo: contextEntries,
        toolCallRepo: toolCalls,
        db: options.db,
        maxToolOutputChars,
      });

    this.taskCoordinator =
      options.taskCoordinator ??
      new TaskCoordinator({
        db: options.db,
        sessions: this.sessions,
        sandboxes: this.sandboxes,
        tasks: this.tasks,
        taskNodes: this.taskNodes,
        messages: this.messages,
        snapshots,
        toolCalls,
        contextManager,
        maxSnapshotBytes,
      });

    this.lockManager = options.lockManager;
    this.eventCache = options.eventCache;
    this.ownsGithubClient = !options.githubClient;
    this.githubClient = options.githubClient ?? new GithubMcpClient();
    this.metrics = options.metrics;
    this.maxSnapshotBytes = maxSnapshotBytes;
    this.lockTtlMs = options.lockTtlMs;

    const agentRunner: AgentRunner =
      options.agentRunner ??
      createPiAgentRunner({
        llmApiKey: options.llmApiKey,
        llmBaseUrl: options.llmBaseUrl,
        llmModel: options.llmModel,
        maxSseToolOutputChars: maxToolOutputChars,
        customSecurityRules: options.customSecurityRules,
      });

    this.sandboxManager = new SandboxManager({
      taskCoordinator: this.taskCoordinator,
      lockManager: this.lockManager,
      sandboxFactory: options.sandboxFactory,
      maxSnapshotBytes,
      lockTtlMs: this.lockTtlMs,
      onTerminalChunk: (sessionId, chunk) => {
        void this.enqueueEvent(sessionId, 'terminal_chunk', { ...chunk }).catch(() => {});
      },
    });

    this.defaultIdleReaperOptions = options.idleReaper;
    this.sandboxReaper = new SandboxReaper({
      reclaimIdleSandboxes: (reclaimOpts) => this.reclaimIdleSandboxes(reclaimOpts),
      sweepReclaimingSandboxes: (sweepOpts) => this.sweepReclaimingSandboxes(sweepOpts),
    });

    this.turnExecutor = new TurnExecutor({
      contextManager,
      taskCoordinator: this.taskCoordinator,
      sandboxManager: this.sandboxManager,
      githubClient: this.githubClient,
      agentRunner,
      maxToolOutputChars,
      emitEvent: (sessionId, type, payload) => this.enqueueEvent(sessionId, type, payload),
      flushEvents: (sessionId) => this.flushEvents(sessionId),
      metrics: options.metrics,
    });

    if (options.autoStartIdleReaper) {
      this.startIdleReaper();
    }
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
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }

    const sessionId = generateId('sess');
    const repoUrl = input.repoUrl?.trim() || null;

    let initialFiles: Record<string, string> = { ...(input.files ?? {}) };
    if (repoUrl) {
      parseGithubRepoUrl(repoUrl);
      const fetched = await this.githubClient.fetchRepositoryFiles(repoUrl);
      if (this.shuttingDown) {
        throw new SessionStateError('SessionManager is shutting down.');
      }
      initialFiles = { ...fetched.files, ...initialFiles };
    }

    let initialSnapshot: Buffer | undefined;
    if (Object.keys(initialFiles).length > 0) {
      try {
        initialSnapshot = await packWorkspaceSnapshotToTar(initialFiles, this.maxSnapshotBytes);
      } catch (err) {
        if (err instanceof SandboxSnapshotTooLargeError) {
          throw new WorkspaceSnapshotSizeLimitError(sessionId, err.sizeBytes, err.maxBytes);
        }
        throw err;
      }
    }

    await this.taskCoordinator.createSession({ id: sessionId, repoUrl });
    const sandboxId = await this.sandboxManager.provisionInitial(sessionId, initialFiles, {
      initialSnapshot,
    });
    return { sessionId, sandboxId, status: 'READY' };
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
        // Holding the exclusive Redis session lock proves no live worker is running a turn;
        // safely recover any orphaned RUNNING task left behind by a crashed replica (WAITING tasks untouched).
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
          this.turnExecutor.executeTurn({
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
          this.turnExecutor.resumeAfterApproval({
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
          this.turnExecutor.executeTurn({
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
    const destroyed = await this.taskCoordinator.destroySession(sessionId, reason);
    this.sessionAbortControllers.get(sessionId)?.abort(new Error(reason));
    if (destroyed && destroyed.reclaimingSandboxes.length > 0) {
      await this.sandboxManager.teardownSandboxes(destroyed.reclaimingSandboxes);
    }

    if (destroyed) {
      await this.flushEvents(sessionId).catch(() => {});
      await this.enqueueEvent(sessionId, 'done', { status: 'DESTROYED' }).catch(() => {});
      await this.eventCache.clearSession(sessionId).catch(() => {});
    }

    return destroyed;
  }

  /**
   * Attempts to recover an orphaned `RUNNING` task on `sessionId` after acquiring the
   * exclusive per-session Redis lock. Returns `null` if a live worker owns the lock
   * or no orphaned `RUNNING` task exists (never touches `WAITING` tasks).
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

  /**
   * Reclaims idle Docker containers across replicas using PostgreSQL `sandboxes` state and
   * per-session Redis locks (never touches sessions with an active `RUNNING` task).
   */
  public reclaimIdleSandboxes(
    options?: ReclaimIdleSandboxesOptions
  ): Promise<ReclaimedSandboxRecord[]> {
    if (this.shuttingDown) {
      return Promise.resolve([]);
    }
    return this.sandboxManager.reclaimIdleSandboxes(options);
  }

  /**
   * Retries Docker teardown for any `RECLAIMING` sandboxes left behind by prior transient
   * `destroy()` failures, container replacements, or crashed `destroySession()` calls.
   */
  public sweepReclaimingSandboxes(
    options?: SweepReclaimingSandboxesOptions
  ): Promise<ReclaimedSandboxRecord[]> {
    if (this.shuttingDown) {
      return Promise.resolve([]);
    }
    return this.sandboxManager.sweepReclaimingSandboxes(options);
  }

  /**
   * Starts the re-entrancy-safe background maintenance loop (`sweepReclaimingSandboxes`
   * followed by `reclaimIdleSandboxes`). Idempotent while already running; throws
   * `SessionStateError` if shutting down or while a prior `stopIdleReaper()` is draining.
   */
  public startIdleReaper(options?: IdleReaperOptions): void {
    if (this.shuttingDown) {
      throw new SessionStateError('SessionManager is shutting down.');
    }
    const merged: IdleReaperOptions = {
      ...this.defaultIdleReaperOptions,
      ...options,
    };
    this.sandboxReaper.start(merged);
  }

  /**
   * Cancels any scheduled maintenance timer, signals any in-flight sweep to stop cleanly
   * between candidates, and awaits full drain before resolving.
   */
  public stopIdleReaper(): Promise<void> {
    return this.sandboxReaper.stop();
  }

  public isIdleReaperRunning(): boolean {
    return this.sandboxReaper.isRunning;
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

    const files = await this.sandboxManager.readSessionFiles(sessionId);
    return { sessionId, files };
  }

  public getSession(sessionId: string): Promise<SessionRecord | null> {
    return this.sessions.findById(sessionId);
  }

  public getActiveSandbox(sessionId: string): Promise<SandboxRecord | null> {
    return this.sandboxes.findActiveBySession(sessionId);
  }

  /**
   * Returns the authoritative cluster-wide count of `ACTIVE` sandboxes directly from PostgreSQL
   * (zero cross-replica drift, safe for Prometheus gauges).
   */
  public countActiveSandboxes(): Promise<number> {
    return this.taskCoordinator.countActiveSandboxes();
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

  public listToolCalls(sessionId: string): Promise<ToolCallRecord[]> {
    return this.taskCoordinator.listToolCallsBySession(sessionId);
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

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;

    const reaperStopPromise = this.sandboxReaper.stop();
    const sandboxDrainPromise = this.sandboxManager.shutdown();

    for (const ac of this.sessionAbortControllers.values()) {
      ac.abort(new Error('SessionManager shutting down'));
    }

    await Promise.all([reaperStopPromise, this.waitForBackgroundRuns(), sandboxDrainPromise]);
    // Re-drain in case an aborting background run launched a final tracked sandbox op before exiting.
    await this.sandboxManager.shutdown();

    if (this.ownsGithubClient) {
      await this.githubClient.close().catch(() => {});
    }
  }
}
