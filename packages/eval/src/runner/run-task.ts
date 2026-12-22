import { randomUUID } from 'node:crypto';
import { ContextManager, type ContextEntryRepoLike } from '@codepilot/backend/context';
import {
  createPiAgentRunner,
  type AgentRunOutcome,
  type AgentRunner,
  type AgentTraceContext,
  type PiAgentRunnerConfig,
} from '@codepilot/backend/runner';
import { HardenedDockerSandbox, type ExecResult } from '@codepilot/backend/sandbox';
import type { BenchmarkTask, TaskDifficulty } from '../benchmark/manifest.js';

export interface EvalSandbox {
  readonly commandTimeoutMs: number;
  start(initialFiles: Record<string, string>): Promise<string>;
  readFileOrNull(filePath: string): Promise<string | null>;
  writeFile(filePath: string, content: string): Promise<void>;
  exec(
    command: string,
    options?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<ExecResult>;
  destroy(): Promise<void>;
}

export interface TaskRunResult {
  taskId: string;
  difficulty: TaskDifficulty;
  outcome: AgentRunOutcome | 'error';
  resolved: boolean;
  durationMs: number;
  traceId?: string;
  errorMessage?: string;
  gradingSummary?: string;
}

export interface RunTaskOptions {
  runName: string;
  model?: string;
  systemPromptOverride?: string;
  langfusePrompt?: AgentTraceContext['prompt'];
  createSandbox?: (sessionId: string) => EvalSandbox;
  agentRunner?: AgentRunner;
}

function createMemoryContextManager(): ContextManager {
  const rows: Array<{
    seq: number;
    sessionId: string;
    entryId: string;
    parentEntryId: string | null;
    entryType: string;
    payload: Record<string, unknown>;
    createdAt: number;
  }> = [];
  let seq = 0;

  const repo: ContextEntryRepoLike = {
    async insertIgnoreConflict(input) {
      if (rows.some((r) => r.sessionId === input.sessionId && r.entryId === input.entryId)) {
        return null;
      }
      const record = {
        seq: ++seq,
        sessionId: input.sessionId,
        entryId: input.entryId,
        parentEntryId: input.parentEntryId ?? null,
        entryType: input.entryType,
        payload: input.payload,
        createdAt: input.createdAt ?? Date.now(),
      };
      rows.push(record);
      return record;
    },
    async findByEntryId(sessionId, entryId) {
      return rows.find((r) => r.sessionId === sessionId && r.entryId === entryId) ?? null;
    },
    async listBySession(sessionId) {
      return rows.filter((r) => r.sessionId === sessionId);
    },
  };

  return new ContextManager({ contextEntryRepo: repo });
}

function createMaxTurnsExtension(
  maxTurns: number
): NonNullable<PiAgentRunnerConfig['extraExtensions']>[number] {
  return (pi) => {
    let turns = 0;
    pi.on('turn_start', (_event, ctx) => {
      turns += 1;
      if (turns > maxTurns) {
        ctx.abort();
      }
    });
  };
}

function summarizeExec(res: ExecResult): string {
  const output = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  const clipped = output.length > 400 ? `${output.slice(0, 400)}...` : output;
  return res.timedOut
    ? 'grading timed out'
    : `exit=${res.exitCode}${clipped ? ` | ${clipped}` : ''}`;
}

/**
 * Executes one benchmark task in a fresh offline sandbox, then injects `grading/`
 * tests to evaluate the final workspace. Always destroys the sandbox on exit.
 */
export async function runBenchmarkTask(
  task: BenchmarkTask,
  options: RunTaskOptions
): Promise<TaskRunResult> {
  const startedAt = Date.now();
  const { manifest } = task;
  const sessionId = `eval-${options.runName}-${manifest.id}-${randomUUID().slice(0, 6)}`;
  const sandbox = options.createSandbox
    ? options.createSandbox(sessionId)
    : new HardenedDockerSandbox({ sessionId });

  const timeoutMs = manifest.timeoutSec * 1_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    // Only mount repoFiles while the agent runs (never expose grading/).
    await sandbox.start(task.repoFiles);

    const runner =
      options.agentRunner ??
      createPiAgentRunner({
        ...(options.model ? { llmModel: options.model } : {}),
        ...(options.systemPromptOverride
          ? { systemPromptOverride: options.systemPromptOverride }
          : {}),
        extraExtensions: [createMaxTurnsExtension(manifest.maxTurns)],
      });

    const runResult = await runner({
      sessionId,
      prompt: manifest.prompt,
      contextManager: createMemoryContextManager(),
      sandbox,
      signal: controller.signal,
      onEvent: async () => {},
      traceContext: {
        traceName: `eval:${manifest.id}`,
        tags: ['eval', options.runName],
        metadata: {
          runName: options.runName,
          taskId: manifest.id,
          difficulty: manifest.difficulty,
          language: manifest.language,
        },
        ...(options.langfusePrompt ? { prompt: options.langfusePrompt } : {}),
      },
    });

    // Inject grading tests after agent finishes and evaluate the workspace.
    for (const [relPath, content] of Object.entries(task.gradingFiles)) {
      await sandbox.writeFile(relPath, content);
    }

    const gradeRes = await sandbox.exec(manifest.testCmd, { timeoutMs });
    const resolved = gradeRes.exitCode === 0 && !gradeRes.timedOut;

    return {
      taskId: manifest.id,
      difficulty: manifest.difficulty,
      outcome: runResult.outcome,
      resolved,
      durationMs: Date.now() - startedAt,
      ...(runResult.traceId ? { traceId: runResult.traceId } : {}),
      ...(runResult.errorMessage ? { errorMessage: runResult.errorMessage } : {}),
      ...(!resolved ? { gradingSummary: summarizeExec(gradeRes) } : {}),
    };
  } catch (err) {
    return {
      taskId: manifest.id,
      difficulty: manifest.difficulty,
      outcome: 'error',
      resolved: false,
      durationMs: Date.now() - startedAt,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
    await sandbox.destroy().catch(() => {});
  }
}
