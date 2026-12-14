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
  DEFAULT_MAX_TOOL_OUTPUT_CHARS,
  extractToolResultText,
  truncateToolOutput,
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
import type { SessionContextEntryRecord, SseEventType } from './storage/index.js';
import type { PiDeltaEntriesInput } from './task-coordinator.js';

export type PiStreamFn = AgentSession['agent']['streamFunction'];
export type PiModel = NonNullable<CreateAgentSessionOptions['model']>;

export const DEFAULT_COMPACTION_SETTINGS = {
  enabled: true,
  reserveTokens: 16_384,
  keepRecentTokens: 20_000,
} as const;

export interface PiAgentRunnerConfig {
  llmApiKey?: string;
  llmBaseUrl?: string;
  llmModel?: string;
  maxConsecutiveTestFailures?: number;
  maxSseToolOutputChars?: number;
  customSecurityRules?: SecurityRule[];
  generateApprovalId?: () => string;
  /** Optional DI overrides for deterministic testing or custom provider runtimes. */
  modelRuntime?: ModelRuntime;
  model?: PiModel;
  streamFn?: PiStreamFn;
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
  /**
   * Optional fenced persistence hook for intermediate checkpoints (eager prompt sync,
   * intermediate `turn_end`, `session_compact`). When provided, replaces direct repo writes
   * so PostgreSQL can enforce `(active_task_id, current_node_id)` ownership before writing.
   */
  onPersistCheckpoint?: (piDelta: PiDeltaEntriesInput) => Promise<SessionContextEntryRecord[]>;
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
        ctx.onTestRound?.(round);
      },
      onCircuitBreakerTripped: async (cbEvent) => {
        const action = await ctx.onCircuitBreakerTripped?.(cbEvent);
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
    const syncDelta = (): Promise<void> => {
      const run = checkpointMutex.then(async () => {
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
      checkpointMutex = run.then(
        () => {},
        () => {}
      );
      return run;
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

    const contextExt = ctx.contextManager.createContextExtension({
      onCheckpoint: async () => {
        // Defer persisting paused, aborted, or errored turns so SessionManager commits
        // them atomically inside TaskCoordinator.commitTurnWaiting / commitTurnFailed
        // (and never writes stale/aborted entries into a destroyed or superseded session).
        if (
          isPausedTurn() ||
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
      compaction: { ...DEFAULT_COMPACTION_SETTINGS },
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
        contextExt,
      ],
      appendSystemPrompt: [ctx.contextManager.getStaticSystemPrompt()],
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
      await emitChain;
      session.dispose();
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
}
