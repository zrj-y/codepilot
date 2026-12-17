import { randomUUID } from 'node:crypto';
import {
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  truncateToolOutput,
  type ApprovalExecOutcome,
  type ContextManager,
} from './context-manager.js';
import {
  parseGithubRepoUrl,
  type GithubMcpClient,
  type ParsedGithubRepo,
} from './extensions/github-mcp.js';
import {
  createSandboxExtension,
  type CircuitBreakerEvent,
  type TestRoundEvent,
} from './extensions/sandbox-ext.js';
import type { PendingApprovalPayload } from './extensions/security-ext.js';
import { formatToolResultForSse, type AgentRunner } from './pi-agent-runner.js';
import { WORKSPACE_ROOT, type HardenedDockerSandbox } from './sandbox/docker-sandbox.js';
import type { SandboxManager } from './sandbox/sandbox-manager.js';
import type {
  ApprovalDecision,
  ApprovalNodeInput,
  CircuitBreakerNodeInput,
  SessionRecord,
  SseEventType,
  TaskNodeRecord,
} from './storage/index.js';
import {
  TaskStateTransitionError,
  type PiDeltaEntriesInput,
  type TaskCoordinator,
  type TurnExecutionState,
} from './task-coordinator.js';

export interface TurnExecutorMetricsHooks {
  onTestRound?: (event: TestRoundEvent) => void;
  onApprovalIntercepted?: (pending: PendingApprovalPayload) => void;
  onCircuitBreakerTripped?: (event: CircuitBreakerEvent) => void;
}

export interface TurnExecutorOptions {
  contextManager: ContextManager;
  taskCoordinator: TaskCoordinator;
  sandboxManager: SandboxManager;
  githubClient: GithubMcpClient;
  agentRunner: AgentRunner;
  maxToolOutputChars?: number;
  emitEvent: (
    sessionId: string,
    type: SseEventType,
    payload: Record<string, unknown>
  ) => Promise<unknown>;
  flushEvents: (sessionId: string) => Promise<void>;
  metrics?: TurnExecutorMetricsHooks;
}

export interface ExecuteTurnParams {
  session: SessionRecord;
  taskId: string;
  turnNodeId: string;
  prompt: string;
  parentMessageId: string | null;
  signal: AbortSignal;
}

export interface ResumeApprovalParams {
  session: SessionRecord;
  taskId: string;
  turnNodeId: string;
  approvalNode: TaskNodeRecord;
  decision: ApprovalDecision;
  reason?: string;
  signal: AbortSignal;
}

function generateId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function normalizeErrorText(raw: string, fallback: string): string {
  const cleaned = raw.includes('\u0000') ? raw.replace(/\u0000/g, '') : raw;
  return cleaned.trim().length > 0 ? cleaned : fallback;
}

function formatErrorMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  return normalizeErrorText(raw, fallback);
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
  emit: (type: SseEventType, payload: Record<string, unknown>) => Promise<unknown>,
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
 * Executes claimed agent turns and human-approval resumptions:
 * - Runs Pi SDK via `AgentRunner` with PostgreSQL `(active_task_id, current_node_id)` fenced checkpoints
 * - Talks to PostgreSQL exclusively via `TaskCoordinator` (no raw repository dependencies)
 * - Reconciles ambiguous commit errors against persisted task/turn state so terminal/waiting SSE
 *   notifications are emitted if and only if PostgreSQL committed the matching state transition
 */
export class TurnExecutor {
  private readonly contextManager: ContextManager;
  private readonly taskCoordinator: TaskCoordinator;
  private readonly sandboxManager: SandboxManager;
  private readonly githubClient: GithubMcpClient;
  private readonly agentRunner: AgentRunner;
  private readonly maxToolOutputChars: number;
  private readonly emitEvent: TurnExecutorOptions['emitEvent'];
  private readonly flushEvents: TurnExecutorOptions['flushEvents'];
  private readonly metrics?: TurnExecutorMetricsHooks;

  constructor(options: TurnExecutorOptions) {
    this.contextManager = options.contextManager;
    this.taskCoordinator = options.taskCoordinator;
    this.sandboxManager = options.sandboxManager;
    this.githubClient = options.githubClient;
    this.agentRunner = options.agentRunner;
    this.maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    this.emitEvent = options.emitEvent;
    this.flushEvents = options.flushEvents;
    this.metrics = options.metrics;
  }

  private safeMetric(fn: () => void): void {
    try {
      fn();
    } catch {
      // Metrics callbacks must never break task state transitions or strand active runs.
    }
  }

  /**
   * Executes a `TaskCoordinator` turn state commit and reconciles ambiguous non-transition
   * errors (e.g. connection drop after PG commit) against persisted turn state.
   * - Returns `'committed'` iff PostgreSQL holds the expected transitioned state.
   * - Returns `'fenced'` if PostgreSQL explicitly rejected ownership (`TaskStateTransitionError`).
   * - Rethrows if the transaction rolled back or PostgreSQL could not confirm the transition.
   */
  private async commitOrReconcile(
    commitFn: () => Promise<unknown>,
    ids: { sessionId: string; taskId: string; turnNodeId: string },
    isCommittedState: (state: TurnExecutionState) => boolean
  ): Promise<'committed' | 'fenced'> {
    try {
      await commitFn();
      return 'committed';
    } catch (err) {
      if (err instanceof TaskStateTransitionError) {
        return 'fenced';
      }
      const state = await this.taskCoordinator
        .getTurnExecutionState(ids.sessionId, ids.taskId, ids.turnNodeId)
        .catch(() => null);
      if (state && isCommittedState(state)) {
        return 'committed';
      }
      throw err;
    }
  }

  public async failTurn(params: {
    sessionId: string;
    taskId: string;
    turnNodeId: string;
    errorMessage: string;
    piDelta?: PiDeltaEntriesInput;
  }): Promise<boolean> {
    const errorMessage = normalizeErrorText(params.errorMessage, 'Agent turn failed.');
    const isCommittedFailure = (state: TurnExecutionState): boolean =>
      state.sessionStatus === 'READY' &&
      state.taskStatus === 'FAILED' &&
      state.turnNodeStatus === 'FAILED' &&
      state.turnNodeReason === errorMessage;

    let committed = false;

    try {
      await this.taskCoordinator.commitTurnFailed({
        sessionId: params.sessionId,
        taskId: params.taskId,
        turnNodeId: params.turnNodeId,
        errorMessage,
        piDelta: params.piDelta,
      });
      committed = true;
    } catch (firstErr) {
      if (firstErr instanceof TaskStateTransitionError) {
        // Task is no longer RUNNING under this worker (destroyed, cancelled, waiting,
        // completed, or superseded by a newer task). Never emit stale failure events.
        return false;
      }

      console.error(
        `[TurnExecutor] Error committing FAILED state for task "${params.taskId}" in session "${params.sessionId}":`,
        firstErr
      );

      // Reconcile against persisted turn state to distinguish:
      // (a) Ambiguous commit: PG committed Attempt 1 before the driver/network threw.
      // (b) Rolled back while still RUNNING: retry minimal state-only commit without piDelta.
      // (c) Concurrently destroyed / no longer RUNNING: stop without emitting stale SSE.
      // (d) PG unreachable: stop without emitting a false done:FAILED contradicting PG.
      const stateAfterFirst = await this.taskCoordinator
        .getTurnExecutionState(params.sessionId, params.taskId, params.turnNodeId)
        .catch(() => null);

      if (!stateAfterFirst) {
        return false;
      }

      if (isCommittedFailure(stateAfterFirst)) {
        committed = true;
      } else if (
        stateAfterFirst.sessionStatus === 'READY' &&
        stateAfterFirst.activeTaskId === params.taskId &&
        stateAfterFirst.taskStatus === 'RUNNING' &&
        stateAfterFirst.turnNodeStatus === 'RUNNING'
      ) {
        try {
          await this.taskCoordinator.commitTurnFailed({
            sessionId: params.sessionId,
            taskId: params.taskId,
            turnNodeId: params.turnNodeId,
            errorMessage,
          });
          committed = true;
        } catch (retryErr) {
          if (retryErr instanceof TaskStateTransitionError) {
            return false;
          }
          console.error(
            `[TurnExecutor] Fallback state-only FAILED commit failed for task "${params.taskId}" in session "${params.sessionId}":`,
            retryErr
          );
          const stateAfterRetry = await this.taskCoordinator
            .getTurnExecutionState(params.sessionId, params.taskId, params.turnNodeId)
            .catch(() => null);
          if (stateAfterRetry && isCommittedFailure(stateAfterRetry)) {
            committed = true;
          }
        }
      }
    }

    if (!committed) {
      return false;
    }

    await this.flushEvents(params.sessionId).catch(() => {});
    await this.emitEvent(params.sessionId, 'session_error', {
      message: errorMessage,
      taskId: params.taskId,
    }).catch(() => {});
    await this.emitEvent(params.sessionId, 'done', {
      status: 'FAILED',
      taskId: params.taskId,
    }).catch(() => {});
    return true;
  }

  public async executeTurn(params: ExecuteTurnParams): Promise<void> {
    const sessionId = params.session.id;
    const { taskId, turnNodeId, prompt, parentMessageId, signal } = params;
    let turnCommitted = false;

    try {
      const latestSession = await this.taskCoordinator.getSession(sessionId);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        turnCommitted = true;
        return;
      }
      if (signal.aborted) {
        throw new Error('Agent run was aborted.');
      }

      const sandbox = await this.sandboxManager.ensureForSession(sessionId);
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
          await this.emitEvent(sessionId, type, payload);
        },
        onPersistCheckpoint: (piDelta) =>
          this.taskCoordinator.persistRunningContextDelta({
            sessionId,
            taskId,
            turnNodeId,
            piDelta,
          }),
        onToolLifecycle: {
          onAssistantToolCallsPending: async ({ piDelta, assistantEntryId, toolCalls }) => {
            const res = await this.taskCoordinator.recordAssistantToolCallsPending({
              sessionId,
              taskId,
              turnNodeId,
              piDelta,
              assistantEntryId,
              toolCalls,
            });
            return res.persistedContextEntries;
          },
          onToolCallRunning: async ({ assistantEntryId, toolCallId }) => {
            await this.taskCoordinator.markToolCallRunning({
              sessionId,
              taskId,
              turnNodeId,
              assistantEntryId,
              toolCallId,
            });
          },
          onToolCallCompleted: async (input) => {
            await this.taskCoordinator.completeToolCall({
              sessionId,
              taskId,
              turnNodeId,
              ...input,
            });
          },
          onInterruptPendingToolCalls: async ({ errorMessage }) => {
            await this.taskCoordinator.interruptActiveToolCalls({
              sessionId,
              taskId,
              turnNodeId,
              errorMessage,
            });
          },
        },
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
        const snapshotBytes = await this.sandboxManager.exportRequiredSnapshot(sandbox);
        const approvalInput: ApprovalNodeInput = {
          toolCallId: pending.toolCallId,
          toolName: pending.toolName,
          toolArgs: pending.toolArgs,
          commandOrArgs: pending.commandOrArgs,
          riskLevel: pending.riskLevel,
          ruleId: pending.ruleId,
          reason: pending.reason,
        };

        const commitStatus = await this.commitOrReconcile(
          () =>
            this.taskCoordinator.commitTurnWaiting({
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
            }),
          { sessionId, taskId, turnNodeId },
          (state) =>
            state.sessionStatus === 'READY' &&
            state.activeTaskId === taskId &&
            state.taskStatus === 'WAITING' &&
            state.taskCurrentNodeId === pending.approvalId &&
            state.turnNodeStatus === 'SUCCEEDED'
        );
        turnCommitted = true;
        if (commitStatus === 'fenced') {
          return;
        }

        this.safeMetric(() => this.metrics?.onApprovalIntercepted?.(pending));
        await this.flushEvents(sessionId).catch(() => {});
        await this.emitEvent(sessionId, 'approval_required', {
          approvalId: pending.approvalId,
          toolName: pending.toolName,
          commandOrArgs: pending.commandOrArgs,
          riskLevel: pending.riskLevel,
          reason: pending.reason,
        }).catch(() => {});
        await this.emitEvent(sessionId, 'done', {
          status: 'WAITING_APPROVAL',
          taskId,
          approvalId: pending.approvalId,
        }).catch(() => {});
        return;
      }

      if (result.outcome === 'circuit_breaker' && result.circuitBreakerEvent) {
        const cbEvent = result.circuitBreakerEvent;
        const snapshotBytes = await this.sandboxManager.exportRequiredSnapshot(sandbox);
        const cbNodeId = generateId('cb');
        const cbInput: CircuitBreakerNodeInput = {
          consecutiveFailures: cbEvent.consecutiveFailures,
          maxConsecutiveFailures: cbEvent.maxConsecutiveFailures,
          command: cbEvent.command,
          output: truncateToolOutput(cbEvent.output, this.maxToolOutputChars),
        };

        const commitStatus = await this.commitOrReconcile(
          () =>
            this.taskCoordinator.commitTurnWaiting({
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
            }),
          { sessionId, taskId, turnNodeId },
          (state) =>
            state.sessionStatus === 'READY' &&
            state.activeTaskId === taskId &&
            state.taskStatus === 'WAITING' &&
            state.taskCurrentNodeId === cbNodeId &&
            state.turnNodeStatus === 'SUCCEEDED'
        );
        turnCommitted = true;
        if (commitStatus === 'fenced') {
          return;
        }

        this.safeMetric(() => this.metrics?.onCircuitBreakerTripped?.(cbEvent));
        await this.flushEvents(sessionId).catch(() => {});
        await this.emitEvent(sessionId, 'session_error', {
          code: 'CIRCUIT_BREAKER',
          nodeId: cbNodeId,
          taskId,
          message: `Circuit breaker tripped after ${cbEvent.consecutiveFailures}/${cbEvent.maxConsecutiveFailures} consecutive test failures.`,
          consecutiveFailures: cbEvent.consecutiveFailures,
          maxConsecutiveFailures: cbEvent.maxConsecutiveFailures,
          command: cbEvent.command,
        }).catch(() => {});
        await this.emitEvent(sessionId, 'done', {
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

      const snapshotBytes = await this.sandboxManager.exportBestEffortSnapshot(sandbox);
      const commitStatus = await this.commitOrReconcile(
        () =>
          this.taskCoordinator.commitTurnCompleted({
            sessionId,
            taskId,
            turnNodeId,
            piDelta: result.piDelta,
            message: assistantMsgInput,
            workspaceSnapshot: snapshotBytes,
          }),
        { sessionId, taskId, turnNodeId },
        (state) =>
          state.sessionStatus === 'READY' &&
          state.taskStatus === 'COMPLETED' &&
          state.turnNodeStatus === 'SUCCEEDED'
      );
      turnCommitted = true;
      if (commitStatus === 'fenced') {
        return;
      }

      await this.flushEvents(sessionId).catch(() => {});
      await this.emitEvent(sessionId, 'done', {
        status: 'READY',
        taskId,
      }).catch(() => {});
    } catch (err) {
      if (turnCommitted) {
        return;
      }
      const errorMessage = formatErrorMessage(err, 'Agent turn failed.');
      await this.failTurn({
        sessionId,
        taskId,
        turnNodeId,
        errorMessage,
      });
    }
  }

  public async resumeAfterApproval(params: ResumeApprovalParams): Promise<void> {
    const { session, taskId, turnNodeId, approvalNode, decision, reason, signal } = params;
    try {
      const latestSession = await this.taskCoordinator.getSession(session.id);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        return;
      }
      if (signal.aborted) {
        throw new Error('Approval resume was aborted.');
      }

      const sandbox = await this.sandboxManager.ensureForSession(session.id);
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
            await this.emitEvent(session.id, type, payload);
          },
          this.maxToolOutputChars,
          signal
        );
        postExecSnapshot = await this.sandboxManager.exportBestEffortSnapshot(sandbox);
      }

      const recorded = await this.taskCoordinator.recordApprovalOutcome({
        sessionId: session.id,
        taskId,
        turnNodeId,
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

      const refreshedSession = (await this.taskCoordinator.getSession(session.id)) ?? latestSession;
      await this.executeTurn({
        session: refreshedSession,
        taskId,
        turnNodeId,
        prompt: recorded.approvalOutcome.promptText,
        parentMessageId: recorded.message.id,
        signal,
      });
    } catch (err) {
      const errorMessage = formatErrorMessage(err, 'Approval resume failed.');
      await this.failTurn({
        sessionId: session.id,
        taskId,
        turnNodeId,
        errorMessage,
      });
    }
  }
}
