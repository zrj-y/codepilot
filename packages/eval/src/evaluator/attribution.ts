import {
  fetchExperimentItems,
  fetchTraceObservations,
  type LangfuseExperimentItem,
} from '../langfuse/experiments.js';
import type { LangfuseClientInstance } from '../langfuse/sync.js';

export const FAILURE_CATEGORIES = [
  'INFRA_OR_API_ERROR',
  'TIMEOUT_OR_MAX_TURNS',
  'CIRCUIT_BREAKER_TRIPPED',
  'TOOL_CALL_ERROR',
  'SYNTAX_OR_BUILD_ERROR',
  'CONTEXT_TRUNCATION_OR_LOSS',
  'TEST_ASSERTION_FAILED',
] as const;

export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export interface ObservationSignal {
  id: string;
  type?: string;
  name?: string | null;
  level?: string;
  statusMessage?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface TaskOutputSignal {
  taskId?: string;
  outcome?: string;
  resolved?: boolean;
  errorMessage?: string;
  gradingSummary?: string;
}

export interface FailureClassificationInput {
  output?: TaskOutputSignal;
  resolvedComment?: string;
  observations: readonly ObservationSignal[];
}

export interface FailureClassification {
  category: FailureCategory;
  reason: string;
  evidenceObservationId?: string;
}

export interface AttributedFailure {
  taskId: string;
  itemId: string;
  traceId: string;
  category: FailureCategory;
  reason: string;
  evidenceObservationId?: string;
}

export interface AttributeRunOptions {
  runName: string;
  experimentId?: string;
  fromStartTime?: string;
  dryRun?: boolean;
}

export interface AttributeRunResult {
  runName: string;
  experimentId: string;
  totalItems: number;
  failedItems: number;
  failures: AttributedFailure[];
  countsByCategory: Partial<Record<FailureCategory, number>>;
}

const SYNTAX_OR_BUILD_PATTERN =
  /\b(SyntaxError|IndentationError|ImportError|ModuleNotFoundError|TS\d{4}|Transform failed|Cannot find module|Failed to load url|ReferenceError)\b/i;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
}

function getResolvedScore(item: LangfuseExperimentItem) {
  return item.scores?.find((s) => s.name === 'resolved');
}

function isFailedItem(item: LangfuseExperimentItem, output?: TaskOutputSignal): boolean {
  const score = getResolvedScore(item);
  if (score) {
    return score.value === 0 || score.value === false;
  }
  return output?.resolved === false;
}

function extractTaskId(item: LangfuseExperimentItem, output?: TaskOutputSignal): string {
  if (output?.taskId) return output.taskId;
  const input = asRecord(item.input);
  if (typeof input?.taskId === 'string') return input.taskId;
  return item.experimentItemId;
}

/**
 * Deterministic rule classifier mapping Langfuse trace observations and grading
 * summary to one of 7 failure categories.
 */
export function classifyFailure(input: FailureClassificationInput): FailureClassification {
  const { output, resolvedComment, observations } = input;
  const gradingText = output?.gradingSummary ?? resolvedComment ?? '';

  // 1. Circuit breaker explicitly tripped during agent execution.
  const breaker = observations.find((o) => o.name === 'circuit-breaker');
  if (breaker) {
    return {
      category: 'CIRCUIT_BREAKER_TRIPPED',
      reason: breaker.statusMessage || 'Circuit breaker tripped during test loop',
      evidenceObservationId: breaker.id,
    };
  }

  // 2. Infra, sandbox, or LLM API errors.
  const errorGen = observations.find((o) => o.type === 'GENERATION' && o.level === 'ERROR');
  if (output?.outcome === 'error' || output?.errorMessage || errorGen) {
    return {
      category: 'INFRA_OR_API_ERROR',
      reason: output?.errorMessage || errorGen?.statusMessage || 'LLM generation or sandbox error',
      ...(errorGen ? { evidenceObservationId: errorGen.id } : {}),
    };
  }

  // 3. Task timeout or maxTurns abort.
  const abortedGen = observations.find(
    (o) => o.type === 'GENERATION' && o.metadata?.stopReason === 'aborted'
  );
  if (output?.outcome === 'aborted' || /\btimed out\b/i.test(gradingText) || abortedGen) {
    return {
      category: 'TIMEOUT_OR_MAX_TURNS',
      reason: /\btimed out\b/i.test(gradingText)
        ? 'Grading or task execution timed out'
        : 'Agent aborted after reaching timeout or maxTurns',
      ...(abortedGen ? { evidenceObservationId: abortedGen.id } : {}),
    };
  }

  // 4. Repeated tool call failures derailing execution.
  const toolObs = observations.filter(
    (o) => o.type === 'TOOL' || (typeof o.name === 'string' && o.name.startsWith('tool:'))
  );
  const toolErrors = toolObs.filter((o) => o.level === 'ERROR' || o.metadata?.isError === true);
  if (toolErrors.length >= 3 || (toolErrors.length >= 2 && toolErrors.length / toolObs.length >= 0.4)) {
    return {
      category: 'TOOL_CALL_ERROR',
      reason: `${toolErrors.length}/${toolObs.length} tool calls failed`,
      evidenceObservationId: toolErrors[0].id,
    };
  }

  // 5. Syntax, import, or compile errors surfaced by grading.
  const syntaxMatch = gradingText.match(SYNTAX_OR_BUILD_PATTERN);
  if (syntaxMatch) {
    return {
      category: 'SYNTAX_OR_BUILD_ERROR',
      reason: `Build/syntax error detected (${syntaxMatch[0]})`,
    };
  }

  // 6. Context compaction happened before the task failed.
  const compaction = observations.find((o) => o.name === 'context-compaction');
  if (compaction) {
    return {
      category: 'CONTEXT_TRUNCATION_OR_LOSS',
      reason: 'Context compaction occurred prior to failing grading tests',
      evidenceObservationId: compaction.id,
    };
  }

  // 7. Code executed without infra/syntax failures, but failed grading assertions.
  return {
    category: 'TEST_ASSERTION_FAILED',
    reason: gradingText ? gradingText.slice(0, 200) : 'Failed grading assertions',
  };
}

/**
 * Offline failure attribution: queries failed items in a Langfuse experiment run,
 * inspects each trace's observations, and writes `failure_category` categorical scores
 * back to Langfuse (idempotently per item).
 */
export async function attributeExperimentRun(
  client: Pick<LangfuseClientInstance, 'api' | 'score' | 'flush'>,
  options: AttributeRunOptions
): Promise<AttributeRunResult> {
  const { experimentId, items } = await fetchExperimentItems(client, {
    runName: options.runName,
    experimentId: options.experimentId,
    fromStartTime: options.fromStartTime,
  });

  if (!experimentId || items.length === 0) {
    throw new Error(`No experiment items found for run "${options.runName}".`);
  }

  const failures: AttributedFailure[] = [];
  const countsByCategory: Partial<Record<FailureCategory, number>> = {};

  for (const item of items) {
    const output = asRecord(item.output) as TaskOutputSignal | undefined;
    if (!isFailedItem(item, output)) continue;

    const observations = await fetchTraceObservations(client, item.traceId);
    const resolvedScore = getResolvedScore(item);
    const classification = classifyFailure({
      output,
      resolvedComment: resolvedScore?.comment ?? undefined,
      observations,
    });

    const taskId = extractTaskId(item, output);
    failures.push({
      taskId,
      itemId: item.id,
      traceId: item.traceId,
      ...classification,
    });
    countsByCategory[classification.category] =
      (countsByCategory[classification.category] ?? 0) + 1;

    if (!options.dryRun) {
      client.score.create({
        id: `failure_category:${item.id}`,
        traceId: item.traceId,
        observationId: item.id,
        name: 'failure_category',
        value: classification.category,
        dataType: 'CATEGORICAL',
        comment: classification.reason,
      });
    }
  }

  if (!options.dryRun && failures.length > 0) {
    await client.flush();
  }

  return {
    runName: options.runName,
    experimentId,
    totalItems: items.length,
    failedItems: failures.length,
    failures,
    countsByCategory,
  };
}
