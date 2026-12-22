import os from 'node:os';
import path from 'node:path';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolResultEvent,
} from '@earendil-works/pi-coding-agent';
import {
  BUILTIN_PI_TOOL_NAMES,
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  INTERRUPTED_TOOL_RESULT_TEXT,
  extractToolResultText,
  truncateToolDetails,
  truncateToolOutput,
  truncateToolResultContent,
  type ContextManager,
} from './context-manager.js';
import {
  loadAndCreateGithubMcpExtension,
  type GithubMcpClient,
  type ParsedGithubRepo,
} from './extensions/github-mcp.js';
import {
  createSandboxExtension,
  type CircuitBreakerEvent,
  type SandboxLike,
  type TestRoundEvent,
} from './extensions/sandbox-ext.js';
import {
  createSecurityExtension,
  type PendingApprovalPayload,
  type SecurityRule,
} from './extensions/security-ext.js';
import { WORKSPACE_ROOT } from './sandbox/docker-sandbox.js';
import {
  propagateAttributes,
  startActiveObservation,
  type PropagatedPromptInput,
} from '@langfuse/tracing';
import {
  createPiTraceExtension,
  type PiTraceHandle,
} from './observability/pi-trace-extension.js';
import type {
  SessionContextEntryRecord,
  SseEventType,
  ToolCallStatus,
} from './storage/index.js';
import type { PendingToolCallSpec, PiDeltaEntriesInput } from './task-coordinator.js';

export type PiStreamFn = AgentSession['agent']['streamFunction'];
export type PiModel = NonNullable<CreateAgentSessionOptions['model']>;

export const DEFAULT_COMPACTION_SETTINGS = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
} as const;

export interface CompactionSettingsOverride {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

export interface PiAgentRunnerConfig {
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  systemPromptOverride?: string;
  compactionSettings?: CompactionSettingsOverride;
  extraExtensions?: ExtensionFactory[];
  maxConsecutiveTestFailures?: number;
  maxSseToolOutputChars?: number;
  customSecurityRules?: SecurityRule[];
  generateApprovalId?: () => string;
  /** Optional DI overrides for deterministic testing or custom provider runtimes. */
  modelRuntime?: ModelRuntime;
  model?: PiModel;
  streamFn?: PiStreamFn;
}

export interface ToolCallLifecycleHooks {
  onAssistantToolCallsPending: (input: {
    piDelta: PiDeltaEntriesInput;
    assistantEntryId: string;
    toolCalls: readonly PendingToolCallSpec[];
  }) => Promise<SessionContextEntryRecord[]>;
  onToolCallRunning: (input: {
    assistantEntryId: string;
    toolCallId: string;
  }) => Promise<void>;
  onToolCallCompleted: (input: {
    assistantEntryId: string;
    toolCallId: string;
    status: 'completed' | 'error';
    resultContent: Array<Record<string, unknown>> | null;
    resultDetails: unknown | null;
    isError: boolean;
    interrupted: boolean;
    errorMessage: string | null;
    durationMs: number | null;
  }) => Promise<void>;
  onInterruptPendingToolCalls: (input: {
    errorMessage: string;
  }) => Promise<void>;
}

export interface AgentTraceContext {
  traceName?: string;
  tags?: string[];
  /** Flat scalar key-value pairs propagated to all spans (each encoded value <= 200 chars in Langfuse). */
  metadata?: Record<string, string | number | boolean>;
  /** Langfuse prompt reference linked to all LLM generations in this run. */
  prompt?: PropagatedPromptInput;
}

export interface AgentRunContext {
  sessionId: string;
  prompt: string;
  contextManager: ContextManager;
  sandbox: SandboxLike;
  githubClient?: GithubMcpClient;
  defaultRepo?: ParsedGithubRepo;
  signal: AbortSignal;
  onEvent: (type: SseEventType, payload: Record<string, unknown>) => Promise<void>;
  traceContext?: AgentTraceContext;
  /**
   * Optional fenced persistence hook for intermediate checkpoints (eager prompt sync,
   * intermediate `turn_end`, `session_compact`). When provided, replaces direct repo writes
   * so PostgreSQL can enforce `(active_task_id, current_node_id)` ownership before writing.
   */
  onPersistCheckpoint?: (piDelta: PiDeltaEntriesInput) => Promise<SessionContextEntryRecord[]>;
  /**
   * Optional fenced per-tool lifecycle hooks (`pending` -> `running` -> `completed` | `error`
   * + graceful interruption cleanup). When omitted, falls back to direct `ContextManager` repos.
   */
  onToolLifecycle?: ToolCallLifecycleHooks;
  onTestRound?: (event: TestRoundEvent) => void;
  onCircuitBreakerTripped?: (
    event: CircuitBreakerEvent
  ) => Promise<'RESUME' | 'ABORT' | void>;
}

export type AgentRunOutcome = 'completed' | 'waiting_approval' | 'circuit_breaker' | 'failed';

export interface AgentRunResult {
  outcome: AgentRunOutcome;
  assistantText: string;
  interceptedApproval?: PendingApprovalPayload;
  circuitBreakerEvent?: CircuitBreakerEvent;
  errorMessage?: string;
  piDelta?: PiDeltaEntriesInput;
  /** Langfuse/OTEL trace ID when tracing is active for this run. */
  traceId?: string;
}

export type AgentRunner = (ctx: AgentRunContext) => Promise<AgentRunResult>;

/**
 * Formats any Pi `tool_execution_end` result payload into bounded plain text for SSE streaming.
 * Uses `extractToolResultText` / `truncateToolOutput` so SSE frames never leak oversized output
 * (including immediate/blocked tool results that bypassed the `tool_result` extension hook).
 */
export function formatToolResultForSse(
  result: unknown,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): string {
  if (result === undefined || result === null) {
    return '';
  }
  if (typeof result === 'string') {
    return truncateToolOutput(result, maxChars);
  }
  if (typeof result === 'object') {
    const content = (result as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const text = extractToolResultText(content as ToolResultEvent['content'], maxChars);
      if (text.length > 0 || content.length === 0) {
        return text;
      }
    }
  }
  try {
    return truncateToolOutput(JSON.stringify(result), maxChars);
  } catch {
    return truncateToolOutput(String(result), maxChars);
  }
}

async function resolveModelRuntimeAndModel(config: PiAgentRunnerConfig): Promise<{
  modelRuntime: ModelRuntime;
  model?: PiModel;
}> {
  if (config.modelRuntime) {
    return {
      modelRuntime: config.modelRuntime,
      model: config.model,
    };
  }

  const apiKey = (config.llmApiKey ?? process.env.LLM_API_KEY ?? '').trim();
  const baseUrl = (config.llmBaseUrl ?? process.env.LLM_BASE_URL ?? '').trim();
  const modelSpec = (config.llmModel ?? process.env.LLM_MODEL ?? '').trim();

  if (!apiKey && !baseUrl && !config.model) {
    throw new Error(
      'LLM_API_KEY is not configured. Please set LLM_API_KEY (and optional LLM_BASE_URL / LLM_MODEL).'
    );
  }

  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    authPath: path.join(os.tmpdir(), 'codepilot-pi-auth.json'),
    modelsPath: null,
  });

  if (config.model) {
    if (apiKey) {
      await modelRuntime.setRuntimeApiKey(config.model.provider, apiKey);
    }
    return { modelRuntime, model: config.model };
  }

  if (baseUrl) {
    const modelId = modelSpec || 'gpt-4o';
    modelRuntime.registerProvider('codepilot', {
      name: 'CodePilot Custom Provider',
      baseUrl,
      apiKey: apiKey || 'custom-key',
      api: 'openai-completions',
      authHeader: true,
      models: [
        {
          id: modelId,
          name: modelId,
          api: 'openai-completions',
          reasoning: true,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 16_384,
        },
      ],
    });
    return {
      modelRuntime,
      model: modelRuntime.getModel('codepilot', modelId),
    };
  }

  let providerId = 'anthropic';
  let modelId = modelSpec;
  if (modelSpec.includes('/')) {
    const slashIdx = modelSpec.indexOf('/');
    providerId = modelSpec.slice(0, slashIdx);
    modelId = modelSpec.slice(slashIdx + 1);
  } else if (
    modelSpec.startsWith('gpt-') ||
    modelSpec.startsWith('o1') ||
    modelSpec.startsWith('o3') ||
    modelSpec.startsWith('o4')
  ) {
    providerId = 'openai';
  }

  if (apiKey) {
    await modelRuntime.setRuntimeApiKey(providerId, apiKey);
  }

  const candidates = modelRuntime.getModels(providerId);
  let selectedModel: PiModel | undefined;
  if (modelId) {
    selectedModel = modelRuntime.getModel(providerId, modelId);
    if (!selectedModel) {
      throw new Error(`Unknown model "${modelId}" for provider "${providerId}".`);
    }
  } else {
    selectedModel = candidates[0];
  }

  return {
    modelRuntime,
    model: selectedModel,
  };
}

function extractAssistantMessageText(message: { content?: unknown }): string {
  if (!Array.isArray(message.content)) {
    return '';
  }
  return message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        Boolean(
          block &&
            typeof block === 'object' &&
            (block as { type?: unknown }).type === 'text' &&
            typeof (block as { text?: unknown }).text === 'string'
        )
    )
    .map((block) => block.text)
    .join('');
}

function extractAssistantToolCalls(content: unknown): PendingToolCallSpec[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const calls: PendingToolCallSpec[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'toolCall' &&
      typeof (block as { id?: unknown }).id === 'string' &&
      typeof (block as { name?: unknown }).name === 'string'
    ) {
      const rawArgs = (block as { arguments?: unknown }).arguments;
      calls.push({
        toolCallId: (block as { id: string }).id,
        toolName: (block as { name: string }).name,
        args:
          rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? ({ ...(rawArgs as Record<string, unknown>) })
            : {},
      });
    }
  }
  return calls;
}

function normalizeToolResultForPersistence(
  toolName: string,
  result: unknown,
  maxOutputChars: number,
  maxDetailsChars: number
): {
  content: Array<Record<string, unknown>>;
  details: unknown | null;
  rawText: string;
} {
  let contentBlocks: ToolResultEvent['content'];
  let rawDetails: unknown = null;

  if (result && typeof result === 'object') {
    const obj = result as { content?: unknown; details?: unknown };
    if (Array.isArray(obj.content)) {
      contentBlocks = obj.content as ToolResultEvent['content'];
    } else {
      contentBlocks = [{ type: 'text', text: formatToolResultForSse(result, maxOutputChars) }];
    }
    rawDetails = obj.details ?? null;
  } else if (result === undefined || result === null) {
    contentBlocks = [{ type: 'text', text: '' }];
  } else {
    contentBlocks = [{ type: 'text', text: formatToolResultForSse(result, maxOutputChars) }];
  }

  const boundedContent = truncateToolResultContent(contentBlocks, maxOutputChars).content;
  const boundedDetails = BUILTIN_PI_TOOL_NAMES.has(toolName)
    ? rawDetails
    : truncateToolDetails(rawDetails, maxDetailsChars).details;
  const rawText = extractToolResultText(boundedContent, maxOutputChars);

  return {
    content: boundedContent as unknown as Array<Record<string, unknown>>,
    details: boundedDetails ?? null,
    rawText,
  };
}

/**
 * Builds an `AgentRunner` backed by `@earendil-works/pi-coding-agent` headless SDK.
 *
 * Responsibilities:
 * - Hydrates Pi `SessionManager` from PostgreSQL via `ContextManager`.
 * - Suppresses host built-in tools (`noTools: 'builtin'`) so only sandboxed tools + optional GitHub MCP tools exist.
 * - Eagerly persists the initial user prompt context entry before the first LLM request (matching Pi durable semantics),
 *   and checkpoints intermediate completed turns / compactions while deferring paused (approval/circuit-breaker) turns
 *   so `SessionManager` commits them atomically inside `TaskCoordinator.commitTurnWaiting`.
 * - Wraps `session.agent.finishTurn` to end mixed tool batches (`[safeTool, highRiskTool]` or circuit breaker trips)
 *   cleanly without issuing a follow-up LLM request.
 */
export function createPiAgentRunner(config: PiAgentRunnerConfig = {}): AgentRunner {
  const maxSseToolOutputChars = config.maxSseToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;

  return async (ctx: AgentRunContext): Promise<AgentRunResult> => {
    const { modelRuntime, model: selectedModel } = await resolveModelRuntimeAndModel(config);

    const executeRun = async (piTrace?: PiTraceHandle): Promise<AgentRunResult> => {
    let interceptedApproval: PendingApprovalPayload | undefined;
    let trippedCircuitBreaker: CircuitBreakerEvent | undefined;
    let checkpointError: unknown;

    let emitChain: Promise<void> = Promise.resolve();
    const emit = (type: SseEventType, payload: Record<string, unknown>): Promise<void> => {
      const next = emitChain
        .catch(() => {})
        .then(() => ctx.onEvent(type, payload));
      emitChain = next.catch(() => {});
      return next;
    };

    const sandboxExt = createSandboxExtension({
      sandbox: ctx.sandbox,
      maxConsecutiveTestFailures: config.maxConsecutiveTestFailures,
      onFileDiff: (diff) => {
        void emit('file_diff', { ...diff }).catch(() => {});
      },
      onTestRound: (round) => {
        piTrace?.recordTestRound(round);
        ctx.onTestRound?.(round);
      },
      onCircuitBreakerTripped: async (cbEvent) => {
        const action = await ctx.onCircuitBreakerTripped?.(cbEvent);
        piTrace?.recordCircuitBreaker(cbEvent, action);
        if (action !== 'RESUME') {
          trippedCircuitBreaker = cbEvent;
        }
        return action;
      },
    });

    const securityExt = createSecurityExtension({
      customRules: config.customSecurityRules,
      generateApprovalId: config.generateApprovalId,
      onHighRiskIntercept: (pending) => {
        interceptedApproval = pending;
      },
    });

    const githubExt = ctx.githubClient
      ? await loadAndCreateGithubMcpExtension({
          client: ctx.githubClient,
          defaultRepo: ctx.defaultRepo,
        })
      : { extension: (() => {}) as ExtensionFactory, registeredTools: [] };

    const { sessionManager: piSessionManager, loadedEntryIds } =
      await ctx.contextManager.hydratePiSession(ctx.sessionId, WORKSPACE_ROOT);

    const committedEntryIds = new Set<string>(loadedEntryIds);
    let checkpointMutex: Promise<void> = Promise.resolve();
    const runSerializedCheckpoint = <T>(fn: () => Promise<T>): Promise<T> => {
      const run = checkpointMutex.then(fn);
      checkpointMutex = run.then(
        () => {},
        () => {}
      );
      return run;
    };

    const syncDelta = (): Promise<void> =>
      runSerializedCheckpoint(async () => {
        const deltaInput: PiDeltaEntriesInput = {
          piSessionManager,
          committedEntryIds: Array.from(committedEntryIds),
        };
        const persisted = ctx.onPersistCheckpoint
          ? await ctx.onPersistCheckpoint(deltaInput)
          : await ctx.contextManager.persistDeltaEntries(
              ctx.sessionId,
              deltaInput.piSessionManager,
              deltaInput.committedEntryIds
            );
        for (const record of persisted) {
          committedEntryIds.add(record.entryId);
        }
      });

    const maxPersistOutputChars = ctx.contextManager.getMaxToolOutputChars();
    const maxPersistDetailsChars = ctx.contextManager.getMaxToolDetailsChars();
    const fallbackToolCallRepo = ctx.contextManager.getToolCallRepo();

    interface TrackedToolCallState {
      assistantEntryId: string;
      toolName: string;
      status: ToolCallStatus;
      isError?: boolean;
      resultContent?: Array<Record<string, unknown>>;
      resultDetails?: unknown;
      durationMs?: number | null;
      interrupted?: boolean;
    }

    const persistedAssistantEntries = new Set<string>();
    const trackedToolCalls = new Map<string, TrackedToolCallState>();

    const findAssistantEntryForToolCall = (
      toolCallId: string
    ): { entryId: string; toolCalls: PendingToolCallSpec[] } | null => {
      const branch = piSessionManager.getBranch();
      for (let i = branch.length - 1; i >= 0; i -= 1) {
        const entry = branch[i];
        if (entry.type === 'message' && entry.message.role === 'assistant') {
          const calls = extractAssistantToolCalls(entry.message.content);
          if (calls.some((tc) => tc.toolCallId === toolCallId)) {
            return { entryId: entry.id, toolCalls: calls };
          }
        }
      }
      return null;
    };

    const ensureAssistantToolCallsPending = async (toolCallId: string): Promise<string | null> => {
      const existing = trackedToolCalls.get(toolCallId);
      if (existing) {
        return existing.assistantEntryId;
      }

      const found = findAssistantEntryForToolCall(toolCallId);
      if (!found) {
        return null;
      }

      if (!persistedAssistantEntries.has(found.entryId)) {
        await runSerializedCheckpoint(async () => {
          if (persistedAssistantEntries.has(found.entryId)) {
            return;
          }
          const deltaInput: PiDeltaEntriesInput = {
            piSessionManager,
            committedEntryIds: Array.from(committedEntryIds),
          };
          let persisted: SessionContextEntryRecord[];
          if (ctx.onToolLifecycle) {
            persisted = await ctx.onToolLifecycle.onAssistantToolCallsPending({
              piDelta: deltaInput,
              assistantEntryId: found.entryId,
              toolCalls: found.toolCalls,
            });
          } else {
            persisted = ctx.onPersistCheckpoint
              ? await ctx.onPersistCheckpoint(deltaInput)
              : await ctx.contextManager.persistDeltaEntries(
                  ctx.sessionId,
                  deltaInput.piSessionManager,
                  deltaInput.committedEntryIds
                );
            if (fallbackToolCallRepo) {
              for (const tc of found.toolCalls) {
                await fallbackToolCallRepo.insertPendingIgnoreConflict({
                  sessionId: ctx.sessionId,
                  assistantEntryId: found.entryId,
                  toolCallId: tc.toolCallId,
                  toolName: tc.toolName,
                  args: tc.args,
                });
              }
            }
          }
          for (const record of persisted) {
            committedEntryIds.add(record.entryId);
          }
          persistedAssistantEntries.add(found.entryId);
          for (const tc of found.toolCalls) {
            if (!trackedToolCalls.has(tc.toolCallId)) {
              trackedToolCalls.set(tc.toolCallId, {
                assistantEntryId: found.entryId,
                toolName: tc.toolName,
                status: 'pending',
              });
            }
          }
        });
      }

      return trackedToolCalls.get(toolCallId)?.assistantEntryId ?? found.entryId;
    };

    const isPausedTurn = (): boolean =>
      interceptedApproval !== undefined || trippedCircuitBreaker !== undefined;

    const assistantParts: string[] = [];
    let lastAssistantStopReason: string | undefined;
    let lastAssistantErrorMessage: string | undefined;

    let initialPromptSynced = false;
    const eagerPromptSyncExtension: ExtensionFactory = (pi: ExtensionAPI) => {
      pi.on('context', async (_event, extCtx) => {
        if (initialPromptSynced || ctx.signal.aborted) {
          return undefined;
        }
        initialPromptSynced = true;
        try {
          await syncDelta();
        } catch (err) {
          checkpointError ??= err;
          // Do not await: AgentSession.abort() waits for extension hooks to return.
          extCtx?.abort?.();
          throw err;
        }
        return undefined;
      });
    };

    const toolLifecycleExtension: ExtensionFactory = (pi: ExtensionAPI) => {
      pi.on('tool_execution_start', async (event, extCtx) => {
        try {
          const assistantEntryId = await ensureAssistantToolCallsPending(event.toolCallId);
          if (!assistantEntryId || ctx.signal.aborted) {
            return;
          }

          await runSerializedCheckpoint(async () => {
            const current = trackedToolCalls.get(event.toolCallId);
            if (!current || current.status !== 'pending') {
              return;
            }
            if (ctx.onToolLifecycle) {
              await ctx.onToolLifecycle.onToolCallRunning({
                assistantEntryId,
                toolCallId: event.toolCallId,
              });
            } else if (fallbackToolCallRepo) {
              await fallbackToolCallRepo.markRunning(
                ctx.sessionId,
                assistantEntryId,
                event.toolCallId
              );
            }
            current.status = 'running';
          });
        } catch (err) {
          checkpointError ??= err;
          extCtx?.abort?.();
          throw err;
        }
      });

      pi.on('tool_execution_end', async (event, extCtx) => {
        const tracked = trackedToolCalls.get(event.toolCallId);
        if (!tracked) {
          return;
        }

        const normalized = normalizeToolResultForPersistence(
          event.toolName,
          event.result,
          maxPersistOutputChars,
          maxPersistDetailsChars
        );

        // Defer WAITING_APPROVAL placeholder persistence to atomic commitTurnWaiting so a
        // mid-pause crash never leaks a WAITING_APPROVAL result without a paired APPROVAL node.
        if (normalized.rawText.startsWith('WAITING_APPROVAL:')) {
          return;
        }

        const isInterrupted = Boolean(
          event.isError &&
            (ctx.signal.aborted || normalized.rawText.trim() === 'Operation aborted')
        );
        const finalStatus: 'completed' | 'error' = event.isError ? 'error' : 'completed';
        const finalContent: Array<Record<string, unknown>> = isInterrupted
          ? [{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }]
          : normalized.content;
        const finalDetails = isInterrupted ? null : normalized.details;
        const finalErrorMessage = isInterrupted
          ? INTERRUPTED_TOOL_RESULT_TEXT
          : event.isError
            ? normalized.rawText || 'Tool execution failed.'
            : null;
        const durationMs = typeof event.durationMs === 'number' ? event.durationMs : null;

        try {
          await runSerializedCheckpoint(async () => {
            if (ctx.onToolLifecycle) {
              await ctx.onToolLifecycle.onToolCallCompleted({
                assistantEntryId: tracked.assistantEntryId,
                toolCallId: event.toolCallId,
                status: finalStatus,
                resultContent: finalContent,
                resultDetails: finalDetails,
                isError: Boolean(event.isError),
                interrupted: isInterrupted,
                errorMessage: finalErrorMessage,
                durationMs,
              });
            } else if (fallbackToolCallRepo) {
              await fallbackToolCallRepo.completeToolCall({
                sessionId: ctx.sessionId,
                assistantEntryId: tracked.assistantEntryId,
                toolCallId: event.toolCallId,
                status: finalStatus,
                resultContent: finalContent,
                resultDetails: finalDetails,
                isError: Boolean(event.isError),
                interrupted: isInterrupted,
                errorMessage: finalErrorMessage,
                durationMs,
              });
            }

            tracked.status = finalStatus;
            tracked.isError = Boolean(event.isError);
            tracked.resultContent = finalContent;
            tracked.resultDetails = finalDetails;
            tracked.durationMs = durationMs;
            tracked.interrupted = isInterrupted;
          });
        } catch (err) {
          checkpointError ??= err;
          extCtx?.abort?.();
          throw err;
        }
      });
    };

    const contextExt = ctx.contextManager.createContextExtension({
      onCheckpoint: async () => {
        // Defer persisting paused, aborted, or errored turns so SessionManager commits
        // them atomically inside TaskCoordinator.commitTurnWaiting / commitTurnFailed
        // (and never writes stale/aborted entries into a destroyed or superseded session).
        if (
          isPausedTurn() ||
          checkpointError !== undefined ||
          ctx.signal.aborted ||
          lastAssistantStopReason === 'error' ||
          lastAssistantStopReason === 'aborted'
        ) {
          return;
        }
        await syncDelta();
      },
      onCheckpointError: (err) => {
        checkpointError ??= err;
      },
    });

    const settingsManager = SettingsManager.inMemory({
      compaction: { ...DEFAULT_COMPACTION_SETTINGS, ...config.compactionSettings },
    });

    const resourceLoader = new DefaultResourceLoader({
      cwd: WORKSPACE_ROOT,
      agentDir: os.tmpdir(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        sandboxExt.extension,
        securityExt.extension,
        githubExt.extension,
        eagerPromptSyncExtension,
        toolLifecycleExtension,
        contextExt,
        ...(config.extraExtensions ?? []),
        ...(piTrace ? [piTrace.extension] : []),
      ],
      appendSystemPrompt: [
        config.systemPromptOverride ?? ctx.contextManager.getStaticSystemPrompt(),
      ],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
      cwd: WORKSPACE_ROOT,
      agentDir: os.tmpdir(),
      modelRuntime,
      ...(selectedModel ? { model: selectedModel } : {}),
      noTools: 'builtin',
      resourceLoader,
      sessionManager: piSessionManager,
      settingsManager,
    });

    if (config.streamFn) {
      session.agent.streamFunction = config.streamFn;
    }

    // End the agent loop cleanly after any turn that paused on high-risk approval or circuit breaker,
    // even in mixed tool batches like [safeRead, highRiskGitPush] where Pi's batch terminate flag is false.
    const originalFinishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await originalFinishTurn?.(turn, signal);
      if (isPausedTurn()) {
        return { action: 'end' };
      }
      return decision ?? undefined;
    };

    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'agent_start') {
        if (ctx.signal.aborted) {
          void session.abort();
        }
        return;
      }
      if (event.type === 'message_update') {
        const ame = event.assistantMessageEvent;
        if (ame.type === 'thinking_delta') {
          void emit('thought_delta', { delta: ame.delta }).catch(() => {});
        } else if (ame.type === 'text_delta') {
          void emit('text_delta', { delta: ame.delta }).catch(() => {});
        }
      } else if (event.type === 'message_end' && event.message.role === 'assistant') {
        const assistantMsg = event.message as {
          stopReason?: string;
          errorMessage?: string;
          content?: unknown;
        };
        lastAssistantStopReason = assistantMsg.stopReason;
        lastAssistantErrorMessage = assistantMsg.errorMessage;
        if (assistantMsg.stopReason !== 'error' && assistantMsg.stopReason !== 'aborted') {
          const text = extractAssistantMessageText(assistantMsg).trim();
          if (text.length > 0) {
            assistantParts.push(text);
          }
        }
      } else if (event.type === 'tool_execution_start') {
        void emit('tool_start', {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: (event.args ?? {}) as Record<string, unknown>,
        }).catch(() => {});
      } else if (event.type === 'tool_execution_end') {
        void emit('tool_result', {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          output: formatToolResultForSse(event.result, maxSseToolOutputChars),
          durationMs: event.durationMs ?? 0,
        }).catch(() => {});
      }
    });

    if (ctx.signal.aborted) {
      unsubscribe();
      session.dispose();
      return {
        outcome: 'failed',
        assistantText: '',
        errorMessage: 'Agent run was aborted.',
        piDelta: {
          piSessionManager,
          committedEntryIds: Array.from(committedEntryIds),
        },
      };
    }

    const onAbort = () => {
      void session.abort();
    };
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    let promptError: unknown;
    try {
      await session.prompt(ctx.prompt);
    } catch (err) {
      promptError = err;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      unsubscribe();
      await checkpointMutex;
      await emitChain;
      session.dispose();
    }

    // Graceful interruption cleanup: finalize any non-terminal (`pending` / `running`)
    // tool calls to `error` (`interrupted = true`) and close any dangling tail `assistant`
    // tool calls in `piSessionManager` before returning `piDelta` (skip clean approval/CB pauses).
    const hasNonTerminalTrackedTools = Array.from(trackedToolCalls.values()).some(
      (tc) => tc.status === 'pending' || tc.status === 'running'
    );
    const shouldFinalizeInterruptedTools =
      !isPausedTurn() &&
      (hasNonTerminalTrackedTools ||
        Boolean(promptError) ||
        ctx.signal.aborted ||
        lastAssistantStopReason === 'aborted' ||
        lastAssistantStopReason === 'error');

    if (shouldFinalizeInterruptedTools && hasNonTerminalTrackedTools) {
      try {
        await runSerializedCheckpoint(async () => {
          if (ctx.onToolLifecycle) {
            await ctx.onToolLifecycle.onInterruptPendingToolCalls({
              errorMessage: INTERRUPTED_TOOL_RESULT_TEXT,
            });
          } else if (fallbackToolCallRepo) {
            await fallbackToolCallRepo.markNonTerminalInterruptedBySession(
              ctx.sessionId,
              INTERRUPTED_TOOL_RESULT_TEXT
            );
          }
          for (const tracked of trackedToolCalls.values()) {
            if (tracked.status === 'pending' || tracked.status === 'running') {
              tracked.status = 'error';
              tracked.isError = true;
              tracked.interrupted = true;
              tracked.resultContent = [{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }];
              tracked.resultDetails = null;
            }
          }
        });
      } catch {
        // Best-effort cleanup: never mask the primary abort/fencing/prompt error.
      }
    }

    if (shouldFinalizeInterruptedTools && !interceptedApproval) {
      const branch = piSessionManager.getBranch();
      let tailAssistantIdx = -1;
      for (let i = branch.length - 1; i >= 0; i -= 1) {
        const entry = branch[i];
        if (entry.type === 'compaction' || entry.type === 'branch_summary') {
          break;
        }
        if (entry.type === 'message') {
          if (entry.message.role === 'assistant') {
            tailAssistantIdx = i;
            break;
          }
          if (entry.message.role !== 'toolResult') {
            break;
          }
        }
      }

      if (tailAssistantIdx !== -1) {
        const astEntry = branch[tailAssistantIdx];
        if (astEntry.type === 'message' && astEntry.message.role === 'assistant') {
          const stopReason = (astEntry.message as { stopReason?: string }).stopReason;
          if (stopReason !== 'error' && stopReason !== 'aborted') {
            const calls = extractAssistantToolCalls(astEntry.message.content);
            const answeredIds = new Set<string>();
            for (let i = tailAssistantIdx + 1; i < branch.length; i += 1) {
              const entry = branch[i];
              if (entry.type === 'message' && entry.message.role === 'toolResult') {
                answeredIds.add(entry.message.toolCallId);
              }
            }

            for (const tc of calls) {
              if (!answeredIds.has(tc.toolCallId)) {
                const tracked = trackedToolCalls.get(tc.toolCallId);
                if (
                  tracked &&
                  (tracked.status === 'completed' ||
                    (tracked.status === 'error' && !tracked.interrupted)) &&
                  tracked.resultContent
                ) {
                  piSessionManager.appendMessage({
                    role: 'toolResult',
                    toolCallId: tc.toolCallId,
                    toolName: tc.toolName,
                    content: tracked.resultContent as any,
                    ...(tracked.resultDetails !== null && tracked.resultDetails !== undefined
                      ? { details: tracked.resultDetails as any }
                      : {}),
                    isError: Boolean(tracked.isError),
                    ...(typeof tracked.durationMs === 'number'
                      ? { durationMs: tracked.durationMs }
                      : {}),
                    timestamp: Date.now(),
                  });
                } else {
                  piSessionManager.appendMessage({
                    role: 'toolResult',
                    toolCallId: tc.toolCallId,
                    toolName: tc.toolName,
                    content: [{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }],
                    isError: true,
                    timestamp: Date.now(),
                  });
                }
              }
            }
          }
        }
      }
    }

    if (checkpointError) {
      throw checkpointError;
    }

    const assistantText = assistantParts.join('\n\n');
    const piDelta: PiDeltaEntriesInput = {
      piSessionManager,
      committedEntryIds: Array.from(committedEntryIds),
    };

    if (promptError) {
      const rawMessage = promptError instanceof Error ? promptError.message : String(promptError);
      const errorMessage =
        rawMessage.trim().length > 0 ? rawMessage : 'Agent prompt execution failed.';
      return {
        outcome: 'failed',
        assistantText,
        errorMessage,
        // Never persist a dangling WAITING_APPROVAL placeholder if prompt() failed after interception.
        ...(interceptedApproval ? {} : { piDelta }),
      };
    }

    if (interceptedApproval) {
      return {
        outcome: 'waiting_approval',
        assistantText,
        interceptedApproval,
        piDelta,
      };
    }

    if (trippedCircuitBreaker) {
      return {
        outcome: 'circuit_breaker',
        assistantText,
        circuitBreakerEvent: trippedCircuitBreaker,
        piDelta,
      };
    }

    if (
      lastAssistantStopReason === 'error' ||
      lastAssistantStopReason === 'aborted' ||
      ctx.signal.aborted
    ) {
      const errorMessage =
        lastAssistantErrorMessage ||
        (ctx.signal.aborted || lastAssistantStopReason === 'aborted'
          ? 'Agent run was aborted.'
          : 'Assistant response ended with an error.');
      return {
        outcome: 'failed',
        assistantText,
        errorMessage,
        piDelta,
      };
    }

    return {
      outcome: 'completed',
      assistantText,
      piDelta,
    };
    };

    const tc = ctx.traceContext;
    const tags = tc?.tags?.length ? Array.from(new Set(['codepilot', ...tc.tags])) : ['codepilot'];

    return propagateAttributes(
      {
        sessionId: ctx.sessionId,
        tags,
        ...(tc?.traceName ? { traceName: tc.traceName } : {}),
        ...(tc?.metadata ? { metadata: tc.metadata } : {}),
        ...(tc?.prompt ? { prompt: tc.prompt } : {}),
      },
      () =>
        startActiveObservation(
          'codepilot.agent_run',
          async (trace) => {
            if (!trace.otelSpan.isRecording()) {
              return executeRun();
            }

            trace.update({
              input: { prompt: ctx.prompt },
              metadata: {
                model: selectedModel?.id ?? config.llmModel,
                provider: selectedModel?.provider,
              },
            });

            const piTrace = createPiTraceExtension(trace, {
              defaultModel: selectedModel?.id ?? config.llmModel,
              defaultProvider: selectedModel?.provider,
            });

            try {
              const runResult = await executeRun(piTrace);
              trace.update({
                output: {
                  outcome: runResult.outcome,
                  assistantText: runResult.assistantText,
                  errorMessage: runResult.errorMessage,
                },
                level:
                  runResult.outcome === 'failed'
                    ? 'ERROR'
                    : runResult.outcome === 'completed'
                      ? 'DEFAULT'
                      : 'WARNING',
                statusMessage: runResult.errorMessage,
                metadata: { outcome: runResult.outcome },
              });
              return { ...runResult, traceId: trace.traceId };
            } finally {
              piTrace.closeOpenSpans();
            }
          },
          { asType: 'agent' }
        )
    );
  };
}
