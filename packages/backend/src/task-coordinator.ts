import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { SessionEntry, SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import {
  INTERRUPTED_TOOL_RESULT_TEXT,
  type ApplyApprovalOutcomeResult,
  type ApprovalExecOutcome,
  type ApprovalToolTarget,
  type ContextManager,
} from './context-manager.js';
import { DEFAULT_MAX_SNAPSHOT_BYTES, WORKSPACE_ROOT } from './sandbox/docker-sandbox.js';
import {
  SandboxRepository,
  ToolCallRepository,
  sessions as sessionsTable,
  type ApprovalDecision,
  type Database,
  type DrizzleDb,
  type MessageRecord,
  type MessageRepository,
  type MessageRole,
  type ResolveWaitingNodeOutcome,
  type SandboxRecord,
  type SessionContextEntryRecord,
  type SessionRecord,
  type SessionRepository,
  type SessionStatus,
  type SnapshotRepository,
  type TaskNodeRecord,
  type TaskNodeRepository,
  type TaskNodeStatus,
  type TaskNodeType,
  type TaskRecord,
  type TaskRepository,
  type TaskStatus,
  type ToolCallRecord,
  type WorkspaceSnapshotRecord,
} from './storage/index.js';

export const DEFAULT_MAX_WORKSPACE_SNAPSHOT_BYTES = DEFAULT_MAX_SNAPSHOT_BYTES;

export class WorkspaceSnapshotSizeLimitError extends Error {
  public readonly sessionId: string;
  public readonly sizeBytes: number;
  public readonly maxBytes: number;

  constructor(sessionId: string, sizeBytes: number, maxBytes: number) {
    super(
      `Workspace snapshot for session "${sessionId}" is ${sizeBytes} bytes, exceeding limit of ${maxBytes} bytes.`
    );
    this.name = 'WorkspaceSnapshotSizeLimitError';
    this.sessionId = sessionId;
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

export class TaskStateTransitionError extends Error {
  public readonly sessionId: string;
  public readonly taskId: string | null;
  public readonly nodeId: string | null;

  constructor(
    sessionId: string,
    message: string,
    ids: { taskId?: string | null; nodeId?: string | null } = {}
  ) {
    super(message);
    this.name = 'TaskStateTransitionError';
    this.sessionId = sessionId;
    this.taskId = ids.taskId ?? null;
    this.nodeId = ids.nodeId ?? null;
  }
}

export class MessageConflictError extends Error {
  public readonly sessionId: string;
  public readonly messageId: string;

  constructor(sessionId: string, messageId: string) {
    super(`Message "${messageId}" already exists (session "${sessionId}").`);
    this.name = 'MessageConflictError';
    this.sessionId = sessionId;
    this.messageId = messageId;
  }
}

export interface TaskCoordinatorOptions {
  db: Database;
  sessions: SessionRepository;
  sandboxes?: SandboxRepository;
  tasks: TaskRepository;
  taskNodes: TaskNodeRepository;
  messages: MessageRepository;
  snapshots: SnapshotRepository;
  toolCalls?: ToolCallRepository;
  contextManager: ContextManager;
  maxSnapshotBytes?: number;
}

export interface PiDeltaEntriesInput {
  piSessionManager: PiSessionManager;
  committedEntryIds: Iterable<string>;
}

export interface TurnMessageInput {
  id: string;
  content: string;
  role?: MessageRole;
  parentId?: string | null;
}

export interface TurnArtifactsInput {
  contextEntries?: readonly SessionEntry[];
  piDelta?: PiDeltaEntriesInput;
  message?: TurnMessageInput;
  workspaceSnapshot?: Buffer;
}

export interface StartUserTurnInput {
  sessionId: string;
  messageId: string;
  content: string;
  parentMessageId?: string | null;
  taskId?: string;
  turnNodeId?: string;
  userContextEntry?: SessionEntry;
  now?: number;
}

export type StartUserTurnResult =
  | {
      status: 'started';
      session: SessionRecord;
      task: TaskRecord;
      turnNode: TaskNodeRecord;
      userMessage: MessageRecord;
      userContextRecord: SessionContextEntryRecord | null;
    }
  | { status: 'session_not_found' }
  | { status: 'session_not_ready'; session: SessionRecord }
  | { status: 'session_destroyed'; session: SessionRecord }
  | { status: 'session_busy'; session: SessionRecord; activeTaskId: string | null };

export interface CommitTurnCompletedInput extends TurnArtifactsInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  turnOutput?: Record<string, unknown> | null;
  now?: number;
}

export interface CommitTurnCompletedResult {
  session: SessionRecord;
  task: TaskRecord;
  turnNode: TaskNodeRecord;
  message: MessageRecord | null;
  snapshot: WorkspaceSnapshotRecord | null;
  persistedContextEntries: SessionContextEntryRecord[];
}

export interface WaitingNodeCreateInput {
  id: string;
  type: TaskNodeType;
  input: Record<string, unknown>;
}

export interface CommitTurnWaitingInput extends TurnArtifactsInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  turnOutput?: Record<string, unknown> | null;
  turnReason?: string | null;
  waitingNode: WaitingNodeCreateInput;
  now?: number;
}

export interface CommitTurnWaitingResult {
  task: TaskRecord;
  completedTurnNode: TaskNodeRecord;
  waitingNode: TaskNodeRecord;
  message: MessageRecord | null;
  snapshot: WorkspaceSnapshotRecord | null;
  persistedContextEntries: SessionContextEntryRecord[];
}

export interface CommitTurnFailedInput extends TurnArtifactsInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  errorMessage: string;
  now?: number;
}

export interface CommitTurnFailedResult {
  session: SessionRecord;
  task: TaskRecord;
  turnNode: TaskNodeRecord;
  message: MessageRecord | null;
  snapshot: WorkspaceSnapshotRecord | null;
  persistedContextEntries: SessionContextEntryRecord[];
}

export interface ClaimWaitingNodeInput {
  sessionId: string;
  nodeId: string;
  outcome: ResolveWaitingNodeOutcome;
  output?: Record<string, unknown> | null;
  reason?: string | null;
  mode: 'resume' | 'cancel';
  nextTurnNodeId?: string;
  nextTurnInput?: Record<string, unknown>;
  /** Optional visible message inserted atomically inside the resume transaction. */
  resumeMessage?: TurnMessageInput;
  now?: number;
}

export type ClaimWaitingNodeResult =
  | {
      status: 'claimed';
      resolvedNode: TaskNodeRecord;
      task: TaskRecord;
      nextTurnNode: TaskNodeRecord;
      resumeMessage: MessageRecord | null;
    }
  | {
      status: 'cancelled';
      resolvedNode: TaskNodeRecord;
      task: TaskRecord;
      session: SessionRecord;
    }
  | { status: 'not_found' }
  | { status: 'already_resolved'; record: TaskNodeRecord }
  | { status: 'not_waiting'; record: TaskNodeRecord };

export interface PersistRunningContextDeltaInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  piDelta: PiDeltaEntriesInput;
  now?: number;
}

export interface PendingToolCallSpec {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface RecordAssistantToolCallsPendingInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  piDelta: PiDeltaEntriesInput;
  assistantEntryId: string;
  toolCalls: readonly PendingToolCallSpec[];
  now?: number;
}

export interface MarkToolCallRunningInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  assistantEntryId: string;
  toolCallId: string;
  now?: number;
}

export interface CompleteToolCallInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  assistantEntryId: string;
  toolCallId: string;
  status: 'completed' | 'error';
  resultContent: Array<Record<string, unknown>> | null;
  resultDetails: unknown | null;
  isError: boolean;
  interrupted: boolean;
  errorMessage: string | null;
  durationMs: number | null;
  now?: number;
}

export interface InterruptActiveToolCallsInput {
  sessionId: string;
  taskId: string;
  turnNodeId: string;
  errorMessage?: string;
  now?: number;
}

export interface RecordApprovalOutcomeInput {
  sessionId: string;
  taskId: string;
  /** Optional active turn node ID fence; when provided, requires `task.currentNodeId === turnNodeId`. */
  turnNodeId?: string;
  approval: ApprovalToolTarget;
  decision: ApprovalDecision;
  reason?: string;
  execOutcome?: ApprovalExecOutcome;
  messageId: string;
  parentMessageId?: string | null;
  workspaceSnapshot?: Buffer;
  cwd?: string;
  now?: number;
}

export interface RecordApprovalOutcomeResult {
  approvalOutcome: ApplyApprovalOutcomeResult;
  message: MessageRecord;
  snapshot: WorkspaceSnapshotRecord | null;
}

export interface ActivateSandboxInput {
  sessionId: string;
  sandboxId: string;
  /**
   * Expected currently `ACTIVE` sandbox ID (CAS guard):
   * - `undefined`: allows activating a `CREATING` session (`CREATING -> READY`) or a `READY`
   *   session with no currently `ACTIVE` sandbox.
   * - `null`: requires a `READY` session with no currently `ACTIVE` sandbox.
   * - `string`: requires a `READY` session whose `ACTIVE` sandbox equals `expectedActiveSandboxId`
   *   (atomically transitioned `ACTIVE -> RECLAIMING` before inserting the new `ACTIVE` row).
   */
  expectedActiveSandboxId?: string | null;
  /** Optional initial workspace snapshot persisted atomically in the same transaction. */
  initialSnapshot?: Buffer;
  now?: number;
}

export type ActivateSandboxResult =
  | {
      status: 'activated';
      session: SessionRecord;
      sandbox: SandboxRecord;
      replacedSandbox: SandboxRecord | null;
      snapshot: WorkspaceSnapshotRecord | null;
    }
  | {
      status: 'conflict';
      session: SessionRecord;
      activeSandbox: SandboxRecord | null;
    };

export type BeginReclaimIdleSandboxInput =
  | {
      sessionId: string;
      sandboxId: string;
      /** Sandbox must still have `lastActiveAt <= idleCutoffMs` inside the locked PG transaction. */
      idleCutoffMs: number;
      /** Live container reclamation: requires a fresh workspace snapshot to avoid silent data loss. */
      mode: 'live';
      workspaceSnapshot: Buffer;
      now?: number;
    }
  | {
      sessionId: string;
      sandboxId: string;
      /** Sandbox must still have `lastActiveAt <= idleCutoffMs` inside the locked PG transaction. */
      idleCutoffMs: number;
      /** Confirmed dead/missing container cleanup: preserves any existing snapshot untouched. */
      mode: 'dead';
      now?: number;
    };

export type BeginReclaimIdleSandboxResult =
  | {
      status: 'reclaiming';
      sandbox: SandboxRecord;
      snapshot: WorkspaceSnapshotRecord | null;
    }
  | {
      status: 'skipped';
      reason:
        | 'session_not_ready'
        | 'sandbox_not_active'
        | 'sandbox_still_active'
        | 'task_running';
    };

export type VerifyAndTouchActiveSandboxResult =
  | { status: 'active'; sandbox: SandboxRecord }
  | { status: 'session_not_ready'; sessionStatus: SessionStatus | 'missing' }
  | { status: 'changed'; activeSandbox: SandboxRecord | null };

export type ReadySessionActiveSandboxResult =
  | { status: 'ready'; session: SessionRecord; activeSandbox: SandboxRecord | null }
  | { status: 'not_ready'; sessionStatus: SessionStatus | 'missing' };

export type ReadySessionSnapshotResult =
  | { status: 'ready'; snapshot: WorkspaceSnapshotRecord | null }
  | { status: 'not_ready'; sessionStatus: SessionStatus | 'missing' };

export interface TurnExecutionState {
  sessionStatus: SessionStatus | 'missing';
  activeTaskId: string | null;
  taskStatus: TaskStatus | 'missing';
  taskCurrentNodeId: string | null;
  turnNodeStatus: TaskNodeStatus | 'missing';
  turnNodeReason: string | null;
}

export interface DestroySessionResult {
  session: SessionRecord;
  /** All sandboxes belonging to this session that still need Docker teardown (`status = 'RECLAIMING'`). */
  reclaimingSandboxes: SandboxRecord[];
  cancelledTask: TaskRecord | null;
  cancelledNodes: TaskNodeRecord[];
}

export interface RecoverOrphanedTaskResult {
  session: SessionRecord;
  task: TaskRecord;
  failedNodes: TaskNodeRecord[];
}

function generateId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Coordinates atomic multi-table PostgreSQL transactions over the 6 pure Drizzle
 * repositories and `ContextManager`. Contains no Docker, Redis, or Pi runtime I/O.
 */
export class TaskCoordinator {
  private readonly db: Database;
  private readonly sessions: SessionRepository;
  private readonly sandboxes: SandboxRepository;
  private readonly tasks: TaskRepository;
  private readonly taskNodes: TaskNodeRepository;
  private readonly messages: MessageRepository;
  private readonly snapshots: SnapshotRepository;
  private readonly toolCalls: ToolCallRepository;
  private readonly contextManager: ContextManager;
  private readonly maxSnapshotBytes: number;

  constructor(options: TaskCoordinatorOptions) {
    this.db = options.db;
    this.sessions = options.sessions;
    this.sandboxes = options.sandboxes ?? new SandboxRepository(options.db);
    this.tasks = options.tasks;
    this.taskNodes = options.taskNodes;
    this.messages = options.messages;
    this.snapshots = options.snapshots;
    this.toolCalls = options.toolCalls ?? new ToolCallRepository(options.db);
    this.contextManager = options.contextManager;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_WORKSPACE_SNAPSHOT_BYTES;
  }

  private assertSnapshotSize(sessionId: string, archiveBytes: Buffer | undefined): void {
    if (archiveBytes && archiveBytes.length > this.maxSnapshotBytes) {
      throw new WorkspaceSnapshotSizeLimitError(
        sessionId,
        archiveBytes.length,
        this.maxSnapshotBytes
      );
    }
  }

  /**
   * Single transaction entry point for every per-session multi-table mutation.
   * Always acquires an exclusive row lock (`FOR UPDATE`) on the `sessions` aggregate root
   * first, so all concurrent operations on the same session serialize at one canonical root
   * lock and cannot deadlock regardless of child-table write order.
   */
  private async withLockedSession<T>(
    sessionId: string,
    fn: (tx: DrizzleDb, session: SessionRecord | null) => Promise<T>,
    existingTx?: DrizzleDb
  ): Promise<T> {
    const execute = async (tx: DrizzleDb): Promise<T> => {
      const [row] = await tx
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId))
        .for('update')
        .limit(1);
      return fn(tx, row ?? null);
    };
    return existingTx ? execute(existingTx) : this.db.transaction(execute);
  }

  private async insertMessageStrict(
    sessionId: string,
    msg: TurnMessageInput,
    ts: number,
    tx: DrizzleDb
  ): Promise<MessageRecord> {
    const parentId =
      msg.parentId !== undefined
        ? msg.parentId
        : await this.messages.findLatestIdBySession(sessionId, tx);

    const inserted = await this.messages.insertIgnoreConflict(
      {
        id: msg.id,
        sessionId,
        parentId,
        role: msg.role ?? 'assistant',
        content: msg.content,
        createdAt: ts,
      },
      tx
    );

    if (!inserted) {
      throw new MessageConflictError(sessionId, msg.id);
    }
    return inserted;
  }

  private async persistTurnArtifacts(
    sessionId: string,
    artifacts: TurnArtifactsInput,
    ts: number,
    tx: DrizzleDb
  ): Promise<{
    persistedContextEntries: SessionContextEntryRecord[];
    message: MessageRecord | null;
    snapshot: WorkspaceSnapshotRecord | null;
  }> {
    const persistedContextEntries: SessionContextEntryRecord[] = [];

    if (artifacts.contextEntries && artifacts.contextEntries.length > 0) {
      for (const entry of artifacts.contextEntries) {
        persistedContextEntries.push(
          await this.contextManager.persistEntry(sessionId, entry, tx)
        );
      }
    }

    if (artifacts.piDelta) {
      const deltaRecords = await this.contextManager.persistDeltaEntries(
        sessionId,
        artifacts.piDelta.piSessionManager,
        artifacts.piDelta.committedEntryIds,
        tx
      );
      persistedContextEntries.push(...deltaRecords);
    }

    const message = artifacts.message
      ? await this.insertMessageStrict(sessionId, artifacts.message, ts, tx)
      : null;

    const snapshot = artifacts.workspaceSnapshot
      ? await this.snapshots.upsert(
          {
            sessionId,
            archiveBytes: artifacts.workspaceSnapshot,
            createdAt: ts,
            updatedAt: ts,
          },
          tx
        )
      : null;

    return { persistedContextEntries, message, snapshot };
  }

  public async createSession(input: {
    id: string;
    repoUrl?: string | null;
    now?: number;
  }): Promise<SessionRecord> {
    const ts = input.now ?? Date.now();
    return this.sessions.insert({
      id: input.id,
      repoUrl: input.repoUrl ?? null,
      createdAt: ts,
      updatedAt: ts,
    });
  }

  /**
   * Atomically activates a Docker sandbox for `sessionId` under the `sessions` root row lock:
   * - On a `CREATING` session (with `expectedActiveSandboxId === undefined`): transitions
   *   `CREATING -> READY`, inserts the `ACTIVE` row in `sandboxes`, and optionally persists
   *   `initialSnapshot`.
   * - On a `READY` session: enforces CAS against `expectedActiveSandboxId` (`null`/`undefined`
   *   requires no currently `ACTIVE` sandbox; a `string` transitions that matching `ACTIVE`
   *   sandbox to `RECLAIMING` before inserting the new `ACTIVE` row) without touching `sessions.updated_at`.
   */
  public async activateSandbox(input: ActivateSandboxInput): Promise<ActivateSandboxResult> {
    this.assertSnapshotSize(input.sessionId, input.initialSnapshot);
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED') {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot activate sandbox "${input.sandboxId}": session "${input.sessionId}" is missing or destroyed.`
        );
      }

      const currentActive = await this.sandboxes.findActiveBySession(input.sessionId, tx);

      if (session.status === 'CREATING') {
        if (input.expectedActiveSandboxId !== undefined) {
          throw new TaskStateTransitionError(
            input.sessionId,
            `Cannot activate sandbox "${input.sandboxId}" on CREATING session "${input.sessionId}" with explicit expectedActiveSandboxId.`
          );
        }

        const readySession = await this.sessions.markReady(input.sessionId, ts, tx);
        if (!readySession) {
          throw new TaskStateTransitionError(
            input.sessionId,
            `Cannot transition session "${input.sessionId}" from CREATING to READY.`
          );
        }

        const sandbox = await this.sandboxes.insertActive(
          {
            id: input.sandboxId,
            sessionId: input.sessionId,
            lastActiveAt: ts,
            createdAt: ts,
            updatedAt: ts,
          },
          tx
        );

        const snapshot = input.initialSnapshot
          ? await this.snapshots.upsert(
              {
                sessionId: input.sessionId,
                archiveBytes: input.initialSnapshot,
                createdAt: ts,
                updatedAt: ts,
              },
              tx
            )
          : null;

        return {
          status: 'activated',
          session: readySession,
          sandbox,
          replacedSandbox: null,
          snapshot,
        };
      }

      let replacedSandbox: SandboxRecord | null = null;
      if (input.expectedActiveSandboxId === undefined || input.expectedActiveSandboxId === null) {
        if (currentActive !== null) {
          return {
            status: 'conflict',
            session,
            activeSandbox: currentActive,
          };
        }
      } else {
        if (!currentActive || currentActive.id !== input.expectedActiveSandboxId) {
          return {
            status: 'conflict',
            session,
            activeSandbox: currentActive,
          };
        }
        replacedSandbox = await this.sandboxes.markReclaiming(currentActive.id, ts, tx);
        if (!replacedSandbox) {
          throw new TaskStateTransitionError(
            input.sessionId,
            `Cannot transition active sandbox "${currentActive.id}" to RECLAIMING during replacement.`
          );
        }
      }

      const sandbox = await this.sandboxes.insertActive(
        {
          id: input.sandboxId,
          sessionId: input.sessionId,
          lastActiveAt: ts,
          createdAt: ts,
          updatedAt: ts,
        },
        tx
      );

      const snapshot = input.initialSnapshot
        ? await this.snapshots.upsert(
            {
              sessionId: input.sessionId,
              archiveBytes: input.initialSnapshot,
              createdAt: ts,
              updatedAt: ts,
            },
            tx
          )
        : null;

      return {
        status: 'activated',
        session,
        sandbox,
        replacedSandbox,
        snapshot,
      };
    });
  }

  /**
   * Two-phase idle container reclamation gate executed atomically under the `sessions` root row lock:
   * verifies `session.status === 'READY'`, `sandbox` is still `ACTIVE` with `lastActiveAt <= idleCutoffMs`,
   * and no `RUNNING` task exists (preventing split-brain teardown even after Redis lock loss).
   * Atomically persists `workspaceSnapshot` (`mode: 'live'`) and transitions `ACTIVE -> RECLAIMING`
   * without touching `sessions.updated_at`.
   */
  public async beginReclaimIdleSandbox(
    input: BeginReclaimIdleSandboxInput
  ): Promise<BeginReclaimIdleSandboxResult> {
    if (input.mode === 'live') {
      if (!Buffer.isBuffer(input.workspaceSnapshot)) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot reclaim live sandbox "${input.sandboxId}" without a workspaceSnapshot Buffer.`
        );
      }
      this.assertSnapshotSize(input.sessionId, input.workspaceSnapshot);
    }
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status !== 'READY') {
        return { status: 'skipped', reason: 'session_not_ready' };
      }

      const activeSandbox = await this.sandboxes.findActiveBySession(input.sessionId, tx);
      if (!activeSandbox || activeSandbox.id !== input.sandboxId) {
        return { status: 'skipped', reason: 'sandbox_not_active' };
      }

      if (activeSandbox.lastActiveAt > input.idleCutoffMs) {
        return { status: 'skipped', reason: 'sandbox_still_active' };
      }

      const activeTask = await this.tasks.findActiveBySession(input.sessionId, tx);
      if (activeTask && activeTask.status === 'RUNNING') {
        return { status: 'skipped', reason: 'task_running' };
      }

      const snapshot =
        input.mode === 'live'
          ? await this.snapshots.upsert(
              {
                sessionId: input.sessionId,
                archiveBytes: input.workspaceSnapshot,
                createdAt: ts,
                updatedAt: ts,
              },
              tx
            )
          : null;

      const reclaiming = await this.sandboxes.markReclaiming(activeSandbox.id, ts, tx);
      if (!reclaiming) {
        return { status: 'skipped', reason: 'sandbox_not_active' };
      }

      return {
        status: 'reclaiming',
        sandbox: reclaiming,
        snapshot,
      };
    });
  }

  /**
   * Marks a `RECLAIMING` sandbox row as terminal `DESTROYED` once Docker confirms removal.
   */
  public async markSandboxDestroyed(
    sandboxId: string,
    now?: number
  ): Promise<SandboxRecord | null> {
    return this.sandboxes.markDestroyed(sandboxId, now ?? Date.now());
  }

  /**
   * Monotonically advances `sandboxes.last_active_at` on an `ACTIVE` sandbox
   * without modifying `sessions.updated_at`.
   */
  public async touchSandboxActivity(
    sandboxId: string,
    now?: number
  ): Promise<SandboxRecord | null> {
    return this.sandboxes.touchLastActive(sandboxId, now ?? Date.now());
  }

  /**
   * Atomically verifies under the `sessions` root row lock (`FOR UPDATE`) that `sessionId`
   * is still `READY` and `sandboxId` is still its `ACTIVE` sandbox, advancing `last_active_at`
   * in the same transaction so `beginReclaimIdleSandbox` cannot race between check and renewal.
   */
  public async verifyAndTouchActiveSandbox(
    sessionId: string,
    sandboxId: string,
    now?: number
  ): Promise<VerifyAndTouchActiveSandboxResult> {
    const ts = now ?? Date.now();
    return this.withLockedSession(sessionId, async (tx, session) => {
      if (!session || session.status !== 'READY') {
        return {
          status: 'session_not_ready',
          sessionStatus: session?.status ?? 'missing',
        };
      }

      const activeSandbox = await this.sandboxes.findActiveBySession(sessionId, tx);
      if (!activeSandbox || activeSandbox.id !== sandboxId) {
        return { status: 'changed', activeSandbox };
      }

      const touched = await this.sandboxes.touchLastActive(sandboxId, ts, tx);
      if (!touched) {
        return { status: 'changed', activeSandbox: null };
      }

      return { status: 'active', sandbox: touched };
    });
  }

  /**
   * Reads a session's readiness and current `ACTIVE` sandbox via pure single-table repositories
   * (zero write lock, no cross-table SQL joins).
   */
  public async getReadySessionActiveSandbox(
    sessionId: string
  ): Promise<ReadySessionActiveSandboxResult> {
    const session = await this.sessions.findById(sessionId);
    if (!session || session.status !== 'READY') {
      return { status: 'not_ready', sessionStatus: session?.status ?? 'missing' };
    }
    const activeSandbox = await this.sandboxes.findActiveBySession(sessionId);
    return { status: 'ready', session, activeSandbox };
  }

  public listIdleActiveSandboxes(
    lastActiveBeforeMs: number,
    limit = 100
  ): Promise<SandboxRecord[]> {
    return this.sandboxes.listIdleActive(lastActiveBeforeMs, limit);
  }

  public listReclaimingSandboxes(limit = 100): Promise<SandboxRecord[]> {
    return this.sandboxes.listReclaiming(limit);
  }

  public countActiveSandboxes(): Promise<number> {
    return this.sandboxes.countActive();
  }

  public getSession(sessionId: string): Promise<SessionRecord | null> {
    return this.sessions.findById(sessionId);
  }

  /**
   * Reads `(task, turnNode, session)` via pure single-table repositories so `TurnExecutor`
   * can reconcile ambiguous commit errors without coupling to cross-table SQL joins.
   * Reads monotonic `(task, turnNode)` first and `session` last so a concurrent destroy is
   * observed immediately.
   */
  public async getTurnExecutionState(
    sessionId: string,
    taskId: string,
    turnNodeId: string
  ): Promise<TurnExecutionState> {
    const [task, turnNode] = await Promise.all([
      this.tasks.findById(taskId),
      this.taskNodes.findBySessionAndId(sessionId, turnNodeId),
    ]);
    const session = await this.sessions.findById(sessionId);

    if (!session) {
      return {
        sessionStatus: 'missing',
        activeTaskId: null,
        taskStatus: 'missing',
        taskCurrentNodeId: null,
        turnNodeStatus: 'missing',
        turnNodeReason: null,
      };
    }

    const matchedTask = task && task.sessionId === sessionId ? task : null;
    const matchedNode = turnNode && turnNode.taskId === taskId ? turnNode : null;

    return {
      sessionStatus: session.status,
      activeTaskId: session.activeTaskId,
      taskStatus: matchedTask?.status ?? 'missing',
      taskCurrentNodeId: matchedTask?.currentNodeId ?? null,
      turnNodeStatus: matchedNode?.status ?? 'missing',
      turnNodeReason: matchedNode?.reason ?? null,
    };
  }

  public findWorkspaceSnapshot(sessionId: string): Promise<WorkspaceSnapshotRecord | null> {
    return this.snapshots.findBySessionId(sessionId);
  }

  /**
   * Reads session readiness and persisted `workspace_snapshots` via pure single-table repositories
   * (zero write lock, storage-agnostic across future snapshot backends).
   */
  public async readReadySessionSnapshot(sessionId: string): Promise<ReadySessionSnapshotResult> {
    const session = await this.sessions.findById(sessionId);
    if (!session || session.status !== 'READY') {
      return { status: 'not_ready', sessionStatus: session?.status ?? 'missing' };
    }
    const snapshot = await this.snapshots.findBySessionId(sessionId);
    return { status: 'ready', snapshot };
  }

  public async saveWorkspaceSnapshot(
    sessionId: string,
    archiveBytes: Buffer,
    options: { now?: number; touchSession?: boolean; tx?: DrizzleDb } = {}
  ): Promise<WorkspaceSnapshotRecord> {
    this.assertSnapshotSize(sessionId, archiveBytes);
    const ts = options.now ?? Date.now();

    return this.withLockedSession(
      sessionId,
      async (tx, session) => {
        if (!session || session.status === 'DESTROYED') {
          throw new TaskStateTransitionError(
            sessionId,
            `Cannot save workspace snapshot: session "${sessionId}" is missing or destroyed.`
          );
        }

        const snapshot = await this.snapshots.upsert(
          {
            sessionId,
            archiveBytes,
            createdAt: ts,
            updatedAt: ts,
          },
          tx
        );
        if (options.touchSession !== false) {
          await this.sessions.touchUpdatedAt(sessionId, ts, tx);
        }
        return snapshot;
      },
      options.tx
    );
  }

  /**
   * Destroys a session atomically: cancels any active task and its RUNNING/WAITING nodes,
   * transitions the session to terminal `DESTROYED`, and removes its stored workspace snapshot.
   * Returns `null` if the session does not exist or is already `DESTROYED`.
   */
  public async destroySession(
    sessionId: string,
    reason = 'Session destroyed',
    now?: number
  ): Promise<DestroySessionResult | null> {
    const ts = now ?? Date.now();

    return this.withLockedSession(sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED') {
        return null;
      }
      const activeSandbox = await this.sandboxes.findActiveBySession(sessionId, tx);
      if (activeSandbox) {
        await this.sandboxes.markReclaiming(activeSandbox.id, ts, tx);
      }
      const allSessionSandboxes = await this.sandboxes.listBySession(sessionId, tx);
      const reclaimingSandboxes = allSessionSandboxes.filter((sb) => sb.status === 'RECLAIMING');

      const destroyedSession = await this.sessions.markDestroyed(sessionId, ts, tx);
      if (!destroyedSession) {
        return null;
      }

      let cancelledTask: TaskRecord | null = null;
      const cancelledNodes: TaskNodeRecord[] = [];

      const activeTask = await this.tasks.findActiveBySession(sessionId, tx);
      if (activeTask) {
        const waitingCancelled = await this.taskNodes.cancelAllWaitingByTask(
          activeTask.id,
          reason,
          ts,
          tx
        );
        cancelledNodes.push(...waitingCancelled);

        const allNodes = await this.taskNodes.listByTask(activeTask.id, tx);
        for (const node of allNodes) {
          if (node.status === 'RUNNING') {
            const stopped = await this.taskNodes.completeRunning(
              node.id,
              'CANCELLED',
              { reason, resolvedAt: ts },
              tx
            );
            if (stopped) {
              cancelledNodes.push(stopped);
            }
          }
        }

        cancelledTask = await this.tasks.markCancelled(activeTask.id, reason, ts, tx);
        await this.toolCalls.markNonTerminalInterruptedByTask(
          sessionId,
          activeTask.id,
          INTERRUPTED_TOOL_RESULT_TEXT,
          ts,
          tx
        );
      }

      await this.snapshots.deleteBySessionId(sessionId, tx);

      return {
        session: destroyedSession,
        reclaimingSandboxes,
        cancelledTask,
        cancelledNodes,
      };
    });
  }

  /**
   * Atomically starts a user turn: claims the session's `activeTaskId` slot (row-locked),
   * persists the user message, creates the `RUNNING` task + initial `AGENT_TURN` node,
   * and optionally persists the eager user Pi context entry.
   */
  public async startUserTurn(input: StartUserTurnInput): Promise<StartUserTurnResult> {
    const ts = input.now ?? Date.now();
    const taskId = input.taskId ?? generateId('task');
    const turnNodeId = input.turnNodeId ?? generateId('node');

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session) {
        return { status: 'session_not_found' };
      }
      if (session.status === 'CREATING') {
        return { status: 'session_not_ready', session };
      }
      if (session.status === 'DESTROYED') {
        return { status: 'session_destroyed', session };
      }
      if (session.activeTaskId !== null) {
        return {
          status: 'session_busy',
          session,
          activeTaskId: session.activeTaskId,
        };
      }

      const claimedSession = await this.sessions.claimActiveTask(
        input.sessionId,
        taskId,
        ts,
        tx
      );
      if (!claimedSession) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot claim active task "${taskId}" on session "${input.sessionId}".`,
          { taskId, nodeId: turnNodeId }
        );
      }

      const userMessage = await this.insertMessageStrict(
        input.sessionId,
        {
          id: input.messageId,
          role: 'user',
          content: input.content,
          parentId: input.parentMessageId,
        },
        ts,
        tx
      );

      const task = await this.tasks.insert(
        {
          id: taskId,
          sessionId: input.sessionId,
          triggerMessageId: userMessage.id,
          currentNodeId: turnNodeId,
          createdAt: ts,
          updatedAt: ts,
        },
        tx
      );

      const turnNode = await this.taskNodes.insertIgnoreConflict(
        {
          id: turnNodeId,
          taskId: task.id,
          sessionId: input.sessionId,
          parentNodeId: null,
          type: 'AGENT_TURN',
          status: 'RUNNING',
          input: {
            messageId: userMessage.id,
            content: input.content,
          },
          createdAt: ts,
          updatedAt: ts,
        },
        tx
      );

      if (!turnNode) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Turn node "${turnNodeId}" already exists for task "${task.id}".`,
          { taskId: task.id, nodeId: turnNodeId }
        );
      }

      const userContextRecord = input.userContextEntry
        ? await this.contextManager.persistEntry(input.sessionId, input.userContextEntry, tx)
        : null;

      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        status: 'started',
        session: claimedSession,
        task,
        turnNode,
        userMessage,
        userContextRecord,
      };
    });
  }

  /**
   * Atomically commits a completed turn checkpoint: persists delta context entries,
   * optional assistant message & workspace snapshot, completes the `AGENT_TURN` node,
   * marks the task `COMPLETED`, and releases `sessions.activeTaskId`.
   */
  public async commitTurnCompleted(
    input: CommitTurnCompletedInput
  ): Promise<CommitTurnCompletedResult> {
    this.assertSnapshotSize(input.sessionId, input.workspaceSnapshot);
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED' || session.activeTaskId !== input.taskId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot complete task "${input.taskId}": session "${input.sessionId}" is missing, destroyed, or not bound to this task.`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const turnNode = await this.taskNodes.completeRunning(
        input.turnNodeId,
        'SUCCEEDED',
        { output: input.turnOutput ?? null, resolvedAt: ts },
        tx
      );
      if (
        !turnNode ||
        turnNode.taskId !== input.taskId ||
        turnNode.sessionId !== input.sessionId ||
        turnNode.type !== 'AGENT_TURN'
      ) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot complete turn node "${input.turnNodeId}" for task "${input.taskId}" in session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const task = await this.tasks.markCompleted(input.taskId, ts, tx);
      if (!task || task.sessionId !== input.sessionId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot mark task "${input.taskId}" COMPLETED in session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const releasedSession = await this.sessions.releaseActiveTask(
        input.sessionId,
        input.taskId,
        ts,
        tx
      );
      if (!releasedSession) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot release active task "${input.taskId}" on session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const artifacts = await this.persistTurnArtifacts(input.sessionId, input, ts, tx);
      await this.toolCalls.markNonTerminalInterruptedByTask(
        input.sessionId,
        input.taskId,
        INTERRUPTED_TOOL_RESULT_TEXT,
        ts,
        tx
      );
      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        session: releasedSession,
        task,
        turnNode,
        ...artifacts,
      };
    });
  }

  /**
   * Atomically pauses a turn on a `WAITING` node (e.g. `APPROVAL` or `CIRCUIT_BREAKER`):
   * persists delta context entries, optional message & workspace snapshot, completes the
   * current `AGENT_TURN` node, inserts the `WAITING` node, and transitions the task to `WAITING`
   * while keeping `sessions.activeTaskId` claimed.
   */
  public async commitTurnWaiting(input: CommitTurnWaitingInput): Promise<CommitTurnWaitingResult> {
    this.assertSnapshotSize(input.sessionId, input.workspaceSnapshot);
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED' || session.activeTaskId !== input.taskId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot pause task "${input.taskId}": session "${input.sessionId}" is missing, destroyed, or not bound to this task.`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const completedTurnNode = await this.taskNodes.completeRunning(
        input.turnNodeId,
        'SUCCEEDED',
        {
          output: input.turnOutput ?? null,
          reason: input.turnReason ?? null,
          resolvedAt: ts,
        },
        tx
      );
      if (
        !completedTurnNode ||
        completedTurnNode.taskId !== input.taskId ||
        completedTurnNode.sessionId !== input.sessionId ||
        completedTurnNode.type !== 'AGENT_TURN'
      ) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot complete turn node "${input.turnNodeId}" before waiting on task "${input.taskId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const waitingNode = await this.taskNodes.insertIgnoreConflict(
        {
          id: input.waitingNode.id,
          taskId: input.taskId,
          sessionId: input.sessionId,
          parentNodeId: completedTurnNode.id,
          type: input.waitingNode.type,
          status: 'WAITING',
          input: input.waitingNode.input,
          createdAt: ts,
          updatedAt: ts,
        },
        tx
      );
      if (!waitingNode) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Waiting node "${input.waitingNode.id}" already exists.`,
          { taskId: input.taskId, nodeId: input.waitingNode.id }
        );
      }

      const task = await this.tasks.enterWaiting(input.taskId, waitingNode.id, ts, tx);
      if (!task || task.sessionId !== input.sessionId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot transition task "${input.taskId}" to WAITING on node "${waitingNode.id}".`,
          { taskId: input.taskId, nodeId: waitingNode.id }
        );
      }

      const artifacts = await this.persistTurnArtifacts(input.sessionId, input, ts, tx);
      await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        task,
        completedTurnNode,
        waitingNode,
        ...artifacts,
      };
    });
  }

  /**
   * Atomically marks a `RUNNING` turn and task as `FAILED` and releases `sessions.activeTaskId`.
   * Row-level guards ensure a task that already entered `WAITING` (or a terminal state) can never
   * be overwritten into `FAILED`.
   */
  public async commitTurnFailed(input: CommitTurnFailedInput): Promise<CommitTurnFailedResult> {
    this.assertSnapshotSize(input.sessionId, input.workspaceSnapshot);
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED' || session.activeTaskId !== input.taskId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot fail task "${input.taskId}": session "${input.sessionId}" is missing, destroyed, or not bound to this task.`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const turnNode = await this.taskNodes.completeRunning(
        input.turnNodeId,
        'FAILED',
        { reason: input.errorMessage, resolvedAt: ts },
        tx
      );
      if (
        !turnNode ||
        turnNode.taskId !== input.taskId ||
        turnNode.sessionId !== input.sessionId ||
        turnNode.type !== 'AGENT_TURN'
      ) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot mark turn node "${input.turnNodeId}" FAILED for task "${input.taskId}" in session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const task = await this.tasks.markFailed(input.taskId, input.errorMessage, ts, tx);
      if (!task || task.sessionId !== input.sessionId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot mark task "${input.taskId}" FAILED (it may already be WAITING or terminal).`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const releasedSession = await this.sessions.releaseActiveTask(
        input.sessionId,
        input.taskId,
        ts,
        tx
      );
      if (!releasedSession) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot release active task "${input.taskId}" on session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId }
        );
      }

      const artifacts = await this.persistTurnArtifacts(input.sessionId, input, ts, tx);
      await this.toolCalls.markNonTerminalInterruptedByTask(
        input.sessionId,
        input.taskId,
        INTERRUPTED_TOOL_RESULT_TEXT,
        ts,
        tx
      );
      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        session: releasedSession,
        task,
        turnNode,
        ...artifacts,
      };
    });
  }

  /**
   * Atomically claims and resolves a `WAITING` node (e.g. `APPROVAL` or `CIRCUIT_BREAKER`).
   * Concurrent submissions serialize on the `sessions` root row lock so exactly one caller
   * transitions the task (`resume` -> `RUNNING` + new `AGENT_TURN` node, or `cancel` -> `CANCELLED`).
   */
  public async claimWaitingNode(input: ClaimWaitingNodeInput): Promise<ClaimWaitingNodeResult> {
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session) {
        return { status: 'not_found' };
      }

      const resolved = await this.taskNodes.resolveWaiting(
        input.sessionId,
        input.nodeId,
        input.outcome,
        {
          output: input.output ?? null,
          reason: input.reason ?? null,
          resolvedAt: ts,
        },
        tx
      );

      if (resolved.status !== 'resolved') {
        return resolved;
      }

      const node = resolved.record;
      if (session.status === 'DESTROYED' || session.activeTaskId !== node.taskId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot resolve waiting node "${node.id}": session "${input.sessionId}" is destroyed or not bound to task "${node.taskId}".`,
          { taskId: node.taskId, nodeId: node.id }
        );
      }

      if (input.mode === 'cancel') {
        const cancelledTask = await this.tasks.markCancelled(
          node.taskId,
          input.reason ?? null,
          ts,
          tx
        );
        if (!cancelledTask) {
          throw new TaskStateTransitionError(
            input.sessionId,
            `Cannot cancel task "${node.taskId}" after resolving node "${node.id}".`,
            { taskId: node.taskId, nodeId: node.id }
          );
        }

        const releasedSession = await this.sessions.releaseActiveTask(
          input.sessionId,
          node.taskId,
          ts,
          tx
        );
        if (!releasedSession) {
          throw new TaskStateTransitionError(
            input.sessionId,
            `Cannot release active task "${node.taskId}" on session "${input.sessionId}".`,
            { taskId: node.taskId, nodeId: node.id }
          );
        }

        return {
          status: 'cancelled',
          resolvedNode: node,
          task: cancelledTask,
          session: releasedSession,
        };
      }

      const resumedTask = await this.tasks.resumeRunning(node.taskId, node.id, ts, tx);
      if (!resumedTask) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot resume task "${node.taskId}" from waiting node "${node.id}".`,
          { taskId: node.taskId, nodeId: node.id }
        );
      }

      const nextTurnNodeId = input.nextTurnNodeId ?? generateId('node');
      const nextTurnNode = await this.taskNodes.insertIgnoreConflict(
        {
          id: nextTurnNodeId,
          taskId: node.taskId,
          sessionId: input.sessionId,
          parentNodeId: node.id,
          type: 'AGENT_TURN',
          status: 'RUNNING',
          input: input.nextTurnInput ?? { resumedFromNodeId: node.id },
          createdAt: ts,
          updatedAt: ts,
        },
        tx
      );
      if (!nextTurnNode) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Next turn node "${nextTurnNodeId}" already exists.`,
          { taskId: node.taskId, nodeId: nextTurnNodeId }
        );
      }

      const updatedTask = await this.tasks.setCurrentNode(node.taskId, nextTurnNode.id, ts, tx);
      if (!updatedTask) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Failed to point task "${node.taskId}" at resumed turn node "${nextTurnNode.id}".`,
          { taskId: node.taskId, nodeId: nextTurnNode.id }
        );
      }

      const resumeMessage = input.resumeMessage
        ? await this.insertMessageStrict(input.sessionId, input.resumeMessage, ts, tx)
        : null;

      await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        status: 'claimed',
        resolvedNode: node,
        task: updatedTask,
        nextTurnNode,
        resumeMessage,
      };
    });
  }

  private async assertRunningTurnOwnership(
    tx: DrizzleDb,
    session: SessionRecord | null,
    sessionId: string,
    taskId: string,
    turnNodeId: string,
    action: string
  ): Promise<void> {
    if (!session || session.status === 'DESTROYED' || session.activeTaskId !== taskId) {
      throw new TaskStateTransitionError(
        sessionId,
        `Cannot ${action} for task "${taskId}": session "${sessionId}" is missing, destroyed, or bound to a different task.`,
        { taskId, nodeId: turnNodeId }
      );
    }

    const task = await this.tasks.findById(taskId, tx);
    if (
      !task ||
      task.sessionId !== sessionId ||
      task.status !== 'RUNNING' ||
      task.currentNodeId !== turnNodeId
    ) {
      throw new TaskStateTransitionError(
        sessionId,
        `Cannot ${action}: task "${taskId}" is not RUNNING on turn node "${turnNodeId}" in session "${sessionId}".`,
        { taskId, nodeId: turnNodeId }
      );
    }
  }

  /**
   * Atomically persists intermediate Pi context delta entries for an actively running turn.
   * Enforces PostgreSQL-level ownership fencing under `withLockedSession`:
   * rejects writes if the session is destroyed or `(active_task_id, current_node_id)` no longer
   * matches `(taskId, turnNodeId)` (e.g. split-brain after Redis lock loss or concurrent destroy).
   */
  public async persistRunningContextDelta(
    input: PersistRunningContextDeltaInput
  ): Promise<SessionContextEntryRecord[]> {
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      await this.assertRunningTurnOwnership(
        tx,
        session,
        input.sessionId,
        input.taskId,
        input.turnNodeId,
        'persist context delta'
      );

      const persisted = await this.contextManager.persistDeltaEntries(
        input.sessionId,
        input.piDelta.piSessionManager,
        input.piDelta.committedEntryIds,
        tx
      );
      if (persisted.length > 0) {
        await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
        await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);
      }
      return persisted;
    });
  }

  /**
   * Atomically persists the assistant message containing tool calls alongside `pending`
   * `tool_calls` rows before any tool in the batch executes, fenced by `(active_task_id, current_node_id)`.
   */
  public async recordAssistantToolCallsPending(
    input: RecordAssistantToolCallsPendingInput
  ): Promise<{
    persistedContextEntries: SessionContextEntryRecord[];
    toolCalls: ToolCallRecord[];
  }> {
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      await this.assertRunningTurnOwnership(
        tx,
        session,
        input.sessionId,
        input.taskId,
        input.turnNodeId,
        'record pending tool calls'
      );

      const persistedContextEntries = await this.contextManager.persistDeltaEntries(
        input.sessionId,
        input.piDelta.piSessionManager,
        input.piDelta.committedEntryIds,
        tx
      );

      const insertedToolCalls: ToolCallRecord[] = [];
      for (const tc of input.toolCalls) {
        const inserted = await this.toolCalls.insertPendingIgnoreConflict(
          {
            sessionId: input.sessionId,
            taskId: input.taskId,
            turnNodeId: input.turnNodeId,
            assistantEntryId: input.assistantEntryId,
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            args: tc.args,
            createdAt: ts,
          },
          tx
        );
        if (inserted) {
          insertedToolCalls.push(inserted);
        }
      }

      if (persistedContextEntries.length > 0 || insertedToolCalls.length > 0) {
        await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
        await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);
      }

      return {
        persistedContextEntries,
        toolCalls: insertedToolCalls,
      };
    });
  }

  /**
   * Fenced transition `pending -> running` for a single tool call.
   */
  public async markToolCallRunning(
    input: MarkToolCallRunningInput
  ): Promise<ToolCallRecord | null> {
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      await this.assertRunningTurnOwnership(
        tx,
        session,
        input.sessionId,
        input.taskId,
        input.turnNodeId,
        'mark tool call running'
      );

      const updated = await this.toolCalls.markRunning(
        input.sessionId,
        input.assistantEntryId,
        input.toolCallId,
        ts,
        tx
      );
      if (updated) {
        await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);
      }
      return updated;
    });
  }

  /**
   * Fenced transition `pending | running -> completed | error` for a single finished tool call.
   */
  public async completeToolCall(
    input: CompleteToolCallInput
  ): Promise<ToolCallRecord | null> {
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      await this.assertRunningTurnOwnership(
        tx,
        session,
        input.sessionId,
        input.taskId,
        input.turnNodeId,
        'complete tool call'
      );

      const updated = await this.toolCalls.completeToolCall(
        {
          sessionId: input.sessionId,
          assistantEntryId: input.assistantEntryId,
          toolCallId: input.toolCallId,
          status: input.status,
          resultContent: input.resultContent,
          resultDetails: input.resultDetails,
          isError: input.isError,
          interrupted: input.interrupted,
          errorMessage: input.errorMessage,
          durationMs: input.durationMs,
          completedAt: ts,
        },
        tx
      );
      if (updated) {
        await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
        await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);
      }
      return updated;
    });
  }

  /**
   * Gracefully finalizes any non-terminal (`pending` / `running`) tool calls for an active
   * running turn to `error` (`interrupted = true`) during abort/stream-disconnect cleanup.
   */
  public async interruptActiveToolCalls(
    input: InterruptActiveToolCallsInput
  ): Promise<ToolCallRecord[]> {
    const ts = input.now ?? Date.now();
    const errorMessage = input.errorMessage ?? INTERRUPTED_TOOL_RESULT_TEXT;

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      await this.assertRunningTurnOwnership(
        tx,
        session,
        input.sessionId,
        input.taskId,
        input.turnNodeId,
        'interrupt active tool calls'
      );

      return this.toolCalls.markNonTerminalInterruptedByTask(
        input.sessionId,
        input.taskId,
        errorMessage,
        ts,
        tx
      );
    });
  }

  public listToolCallsBySession(sessionId: string): Promise<ToolCallRecord[]> {
    return this.toolCalls.listBySession(sessionId);
  }

  /**
   * Atomically recovers an orphaned `RUNNING` task (e.g. left behind when a backend replica
   * crashed with OOM/SIGKILL and its Redis session lock subsequently expired).
   *
   * Callers MUST hold the exclusive per-session Redis lock before calling this method.
   * Never touches `WAITING` tasks (pending human approval or circuit breaker) or non-`READY` sessions.
   */
  public async recoverOrphanedRunningTask(
    sessionId: string,
    reason = 'Recovered orphaned RUNNING task after worker crash or lock expiration.',
    now?: number
  ): Promise<RecoverOrphanedTaskResult | null> {
    const ts = now ?? Date.now();

    return this.withLockedSession(sessionId, async (tx, session) => {
      if (!session || session.status !== 'READY' || !session.activeTaskId) {
        return null;
      }

      const task = await this.tasks.findById(session.activeTaskId, tx);
      if (!task || task.sessionId !== sessionId || task.status !== 'RUNNING') {
        return null;
      }

      const failedNodes: TaskNodeRecord[] = [];
      const nodes = await this.taskNodes.listByTask(task.id, tx);
      for (const node of nodes) {
        if (node.status === 'RUNNING') {
          const stopped = await this.taskNodes.completeRunning(
            node.id,
            'FAILED',
            { reason, resolvedAt: ts },
            tx
          );
          if (stopped) {
            failedNodes.push(stopped);
          }
        }
      }

      const failedTask = await this.tasks.markFailed(task.id, reason, ts, tx);
      if (!failedTask) {
        return null;
      }

      await this.toolCalls.markNonTerminalInterruptedByTask(
        sessionId,
        task.id,
        INTERRUPTED_TOOL_RESULT_TEXT,
        ts,
        tx
      );

      const releasedSession = await this.sessions.releaseActiveTask(sessionId, task.id, ts, tx);
      if (!releasedSession) {
        throw new TaskStateTransitionError(
          sessionId,
          `Cannot release orphaned active task "${task.id}" on session "${sessionId}".`,
          { taskId: task.id }
        );
      }

      return {
        session: releasedSession,
        task: failedTask,
        failedNodes,
      };
    });
  }

  /**
   * Atomically pairs a resolved human approval outcome into Pi context entries,
   * appends the visible continuation message, and optionally updates the workspace snapshot.
   * `taskId` must be the session's active `RUNNING` task.
   */
  public async recordApprovalOutcome(
    input: RecordApprovalOutcomeInput
  ): Promise<RecordApprovalOutcomeResult> {
    this.assertSnapshotSize(input.sessionId, input.workspaceSnapshot);
    const ts = input.now ?? Date.now();

    return this.withLockedSession(input.sessionId, async (tx, session) => {
      if (!session || session.status === 'DESTROYED') {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot record approval outcome: session "${input.sessionId}" is missing or destroyed.`,
          { taskId: input.taskId }
        );
      }
      if (session.activeTaskId !== input.taskId) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot record approval outcome: session "${input.sessionId}" is no longer bound to task "${input.taskId}".`,
          { taskId: input.taskId }
        );
      }
      const task = await this.tasks.findById(input.taskId, tx);
      if (
        !task ||
        task.sessionId !== input.sessionId ||
        task.status !== 'RUNNING' ||
        (input.turnNodeId !== undefined && task.currentNodeId !== input.turnNodeId)
      ) {
        throw new TaskStateTransitionError(
          input.sessionId,
          `Cannot record approval outcome: task "${input.taskId}" is not RUNNING${input.turnNodeId ? ` on turn node "${input.turnNodeId}"` : ''} in session "${input.sessionId}".`,
          { taskId: input.taskId, nodeId: input.turnNodeId ?? null }
        );
      }

      const approvalOutcome = await this.contextManager.applyApprovalOutcome({
        sessionId: input.sessionId,
        approval: input.approval,
        decision: input.decision,
        reason: input.reason,
        execOutcome: input.execOutcome,
        cwd: input.cwd ?? WORKSPACE_ROOT,
        tx,
      });

      const message = await this.insertMessageStrict(
        input.sessionId,
        {
          id: input.messageId,
          role: approvalOutcome.messageRole,
          content: approvalOutcome.displayContent,
          parentId: input.parentMessageId,
        },
        ts,
        tx
      );

      const snapshot = input.workspaceSnapshot
        ? await this.snapshots.upsert(
            {
              sessionId: input.sessionId,
              archiveBytes: input.workspaceSnapshot,
              createdAt: ts,
              updatedAt: ts,
            },
            tx
          )
        : null;

      await this.sessions.touchUpdatedAt(input.sessionId, ts, tx);
      await this.sandboxes.touchActiveBySession(input.sessionId, ts, tx);

      return {
        approvalOutcome,
        message,
        snapshot,
      };
    });
  }
}
