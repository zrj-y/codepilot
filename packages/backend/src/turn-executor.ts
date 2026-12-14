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
  SessionRepository,
  SseEventType,
  TaskNodeRecord,
} from './storage/index.js';
import {
  TaskStateTransitionError,
  type PiDeltaEntriesInput,
  type TaskCoordinator,
} from './task-coordinator.js';

export interface TurnExecutorMetricsHooks {
  onTestRound?: (event: TestRoundEvent) => void;
  onApprovalIntercepted?: (pending: PendingApprovalPayload) => void;
  onCircuitBreakerTripped?: (event: CircuitBreakerEvent) => void;
}

export interface TurnExecutorOptions {
  sessions: SessionRepository;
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
 * - Commits terminal/waiting checkpoints atomically via `TaskCoordinator`
 * - Emits ordered SSE notifications after PostgreSQL commits succeed
 */
export class TurnExecutor {
  private readonly sessions: SessionRepository;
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
    this.sessions = options.sessions;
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

  public async failTurn(params: {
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
        `[TurnExecutor] Unexpected error committing FAILED state for task "${params.taskId}" in session "${params.sessionId}":`,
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
    await this.emitEvent(params.sessionId, 'session_error', {
      message: params.errorMessage,
      taskId: params.taskId,
    }).catch(() => {});
    await this.emitEvent(params.sessionId, 'done', {
      status: 'FAILED',
      taskId: params.taskId,
    }).catch(() => {});
  }

  public async executeTurn(params: ExecuteTurnParams): Promise<void> {
    const sessionId = params.session.id;
    const { taskId, turnNodeId, prompt, parentMessageId, signal } = params;
    let turnCommitted = false;

    try {
      const latestSession = await this.sessions.findById(sessionId);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        turnCommitted = true;
        return;
      }
      if (signal.aborted) {
        throw new Error('Agent run was aborted.');
      }

      const sandbox = await this.sandboxManager.ensureForSession(latestSession);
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
      await this.emitEvent(sessionId, 'done', {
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
    }
  }

  public async resumeAfterApproval(params: ResumeApprovalParams): Promise<void> {
    const { session, taskId, turnNodeId, approvalNode, decision, reason, signal } = params;
    try {
      const latestSession = await this.sessions.findById(session.id);
      if (!latestSession || latestSession.status === 'DESTROYED') {
        return;
      }
      if (signal.aborted) {
        throw new Error('Approval resume was aborted.');
      }

      const sandbox = await this.sandboxManager.ensureForSession(latestSession);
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
      await this.executeTurn({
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
    }
  }
}
