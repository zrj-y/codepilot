import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type {
  LangfuseAgent,
  LangfuseGeneration,
  LangfuseSpan,
  LangfuseTool,
  ObservationLevel,
} from '@langfuse/tracing';
import type { CircuitBreakerEvent, TestRoundEvent } from '../extensions/sandbox-ext.js';

interface AssistantMsgLike {
  role?: string;
  content?: unknown;
  provider?: string;
  model?: string;
  responseModel?: string;
  responseId?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    totalTokens?: number;
    cost?: { input?: number; output?: number; total?: number };
  };
}

export interface PiTraceExtensionOptions {
  defaultModel?: string;
  defaultProvider?: string;
}

export interface PiTraceHandle {
  extension: ExtensionFactory;
  recordTestRound: (event: TestRoundEvent) => void;
  recordCircuitBreaker: (
    event: CircuitBreakerEvent,
    action?: 'RESUME' | 'ABORT' | void
  ) => void;
  closeOpenSpans: () => void;
}

/**
 * Pi SDK lifecycle tracing adapter.
 * Maps Pi Agent events (`turn`, `message`, `tool_execution`, `compaction`) and sandbox
 * test/circuit-breaker events onto a root `LangfuseAgent`.
 */
export function createPiTraceExtension(
  root: LangfuseAgent,
  options: PiTraceExtensionOptions = {}
): PiTraceHandle {
  let turnIndex = 0;
  let activeTurn: LangfuseSpan | null = null;
  let activeGen: LangfuseGeneration | null = null;
  let activeCompaction: LangfuseSpan | null = null;
  let firstTokenAt: Date | undefined;
  let latestMessages: unknown[] | undefined;
  let currentModel = options.defaultModel;
  let currentProvider = options.defaultProvider;
  const activeTools = new Map<string, { span: LangfuseTool; toolName: string }>();

  const parent = () => activeTurn ?? root;

  const extension: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.on('context', (event) => {
      latestMessages = Array.isArray(event.messages) ? event.messages : undefined;
      return undefined;
    });

    pi.on('turn_start', (event) => {
      turnIndex = typeof event.turnIndex === 'number' ? event.turnIndex : turnIndex + 1;
      activeTurn?.end();
      activeTurn = root.startObservation(`turn-${turnIndex}`, {
        metadata: { turnIndex, contextMessageCount: latestMessages?.length },
      });
    });

    pi.on('message_start', (event) => {
      if ((event.message as AssistantMsgLike)?.role !== 'assistant') return;
      activeGen?.end();
      firstTokenAt = undefined;
      activeGen = parent().startObservation(
        `llm-generation-turn-${turnIndex}`,
        { model: currentModel ?? 'unknown', input: latestMessages },
        { asType: 'generation' }
      );
    });

    pi.on('message_update', () => {
      if (activeGen && !firstTokenAt) firstTokenAt = new Date();
    });

    pi.on('message_end', (event) => {
      const msg = event.message as AssistantMsgLike | undefined;
      if (msg?.role !== 'assistant') return;

      const completionStartTime = firstTokenAt;
      firstTokenAt = undefined;
      const gen =
        activeGen ??
        parent().startObservation(
          `llm-generation-turn-${turnIndex}`,
          { model: currentModel ?? 'unknown', input: latestMessages },
          { asType: 'generation' }
        );
      activeGen = null;

      currentModel = msg.responseModel || msg.model || currentModel;
      currentProvider = msg.provider || currentProvider;

      const u = msg.usage;
      const input = Number(u?.input ?? 0) || 0;
      const output = Number(u?.output ?? 0) || 0;
      const cacheRead = Number(u?.cacheRead ?? 0) || 0;
      const cacheWrite = Number(u?.cacheWrite ?? 0) || 0;
      const reasoning = Number(u?.reasoning ?? 0) || 0;
      const total = Number(u?.totalTokens ?? 0) || input + output + cacheRead + cacheWrite;
      const costTotal = Number(u?.cost?.total ?? 0) || 0;

      const usageDetails: Record<string, number> = { input, output, total };
      if (cacheRead > 0) usageDetails.cache_read_input_tokens = cacheRead;
      if (cacheWrite > 0) usageDetails.cache_creation_input_tokens = cacheWrite;
      if (reasoning > 0) usageDetails.reasoning = reasoning;

      const level: ObservationLevel =
        msg.stopReason === 'error' ? 'ERROR' : msg.stopReason === 'aborted' ? 'WARNING' : 'DEFAULT';

      gen.update({
        model: currentModel ?? 'unknown',
        completionStartTime,
        output: msg.content,
        usageDetails,
        costDetails:
          costTotal > 0
            ? {
                input: Number(u?.cost?.input ?? 0) || 0,
                output: Number(u?.cost?.output ?? 0) || 0,
                total: costTotal,
              }
            : undefined,
        level,
        statusMessage: msg.errorMessage,
        metadata: {
          turnIndex,
          provider: currentProvider,
          stopReason: msg.stopReason,
          responseId: msg.responseId,
        },
      });
      gen.end();
    });

    pi.on('tool_execution_start', (event) => {
      const span = parent().startObservation(
        `tool:${event.toolName}`,
        {
          input: event.args,
          metadata: { toolCallId: event.toolCallId, toolName: event.toolName, turnIndex },
        },
        { asType: 'tool' }
      );
      activeTools.set(event.toolCallId, { span, toolName: event.toolName });
    });

    pi.on('tool_execution_end', (event) => {
      const active = activeTools.get(event.toolCallId);
      if (!active) return;
      activeTools.delete(event.toolCallId);

      active.span.update({
        output: event.result,
        level: event.isError ? 'ERROR' : 'DEFAULT',
        statusMessage: event.isError ? `Tool "${event.toolName}" returned an error.` : undefined,
        metadata: { isError: Boolean(event.isError) },
      });
      active.span.end();
    });

    pi.on('turn_end', (event) => {
      activeTurn?.update({
        metadata: {
          turnIndex: event.turnIndex,
          toolResultCount: event.toolResults?.length ?? 0,
          stopReason: (event.message as AssistantMsgLike)?.stopReason,
        },
      });
      activeTurn?.end();
      activeTurn = null;
    });

    pi.on('session_before_compact', (event) => {
      activeCompaction = root.startObservation('context-compaction', {
        metadata: { reason: event.reason, branchEntryCount: event.branchEntries?.length ?? 0 },
      });
      return undefined;
    });

    pi.on('session_compact', (event) => {
      activeCompaction?.update({
        metadata: {
          firstKeptEntryId: event.compactionEntry?.firstKeptEntryId ?? null,
          summaryChars: event.compactionEntry?.summary?.length ?? 0,
        },
      });
      activeCompaction?.end();
      activeCompaction = null;
    });

    pi.on('session_compact_failed', (event) => {
      activeCompaction?.update({
        level: 'ERROR',
        statusMessage: event.errorMessage ?? 'Compaction failed',
      });
      activeCompaction?.end();
      activeCompaction = null;
    });
  };

  const recordTestRound = (event: TestRoundEvent) => {
    parent().startObservation(
      'test-round',
      {
        input: { command: event.command },
        output: { passed: event.passed, exitCode: event.exitCode },
        level: event.passed ? 'DEFAULT' : 'WARNING',
        metadata: {
          turnIndex,
          consecutiveFailures: event.consecutiveFailures,
          maxConsecutiveFailures: event.maxConsecutiveFailures,
        },
      },
      { asType: 'event' }
    );
  };

  const recordCircuitBreaker = (
    event: CircuitBreakerEvent,
    action?: 'RESUME' | 'ABORT' | void
  ) => {
    const resolvedAction = action ?? 'PAUSE';
    parent().startObservation(
      'circuit-breaker',
      {
        input: { command: event.command },
        output: { action: resolvedAction },
        level: 'ERROR',
        statusMessage: `Circuit breaker tripped after ${event.consecutiveFailures}/${event.maxConsecutiveFailures} consecutive test failures.`,
        metadata: {
          turnIndex,
          consecutiveFailures: event.consecutiveFailures,
          maxConsecutiveFailures: event.maxConsecutiveFailures,
        },
      },
      { asType: 'event' }
    );
  };

  const closeOpenSpans = () => {
    for (const { span, toolName } of activeTools.values()) {
      span.update({ level: 'WARNING', statusMessage: `Tool "${toolName}" interrupted.` });
      span.end();
    }
    activeTools.clear();
    activeGen?.end();
    activeGen = null;
    activeCompaction?.end();
    activeCompaction = null;
    activeTurn?.end();
    activeTurn = null;
  };

  return { extension, recordTestRound, recordCircuitBreaker, closeOpenSpans };
}
