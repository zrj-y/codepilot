import { randomUUID } from 'node:crypto';
import { HardenedDockerSandbox, type ExecResult } from '@codepilot/backend/sandbox';
import type { BenchmarkTask } from './manifest.js';

export interface ValidationSandbox {
  start(initialFiles: Record<string, string>): Promise<string>;
  writeFile(filePath: string, content: string): Promise<void>;
  exec(command: string, options?: { timeoutMs?: number }): Promise<ExecResult>;
  destroy(): Promise<void>;
}

export type ValidationFailureStage =
  | 'baseline_should_fail'
  | 'baseline_timeout'
  | 'patch_apply_failed'
  | 'solution_failed'
  | 'sandbox_error';

export interface TaskValidationResult {
  taskId: string;
  valid: boolean;
  durationMs: number;
  failureStage?: ValidationFailureStage;
  message?: string;
}

export interface ValidateBenchmarkOptions {
  createSandbox?: (sessionId: string) => ValidationSandbox;
  commandTimeoutMs?: number;
}

const PATCH_TEMP_FILE = '.codepilot-solution.patch';

function defaultSandboxFactory(sessionId: string): ValidationSandbox {
  return new HardenedDockerSandbox({ sessionId });
}

function summarizeOutput(res: ExecResult): string {
  const text = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

/**
 * Validates a single benchmark task inside a fresh offline Docker sandbox:
 * 1. Initial `repo/` + `hidden-tests/` MUST fail `hiddenTestCmd`.
 * 2. Applying `solution.patch` MUST succeed cleanly.
 * 3. Re-running `hiddenTestCmd` MUST pass with exit code 0.
 */
export async function validateBenchmarkTask(
  task: BenchmarkTask,
  options: ValidateBenchmarkOptions = {}
): Promise<TaskValidationResult> {
  const startedAt = Date.now();
  const createSandbox = options.createSandbox ?? defaultSandboxFactory;
  const timeoutMs = options.commandTimeoutMs ?? task.manifest.timeoutSec * 1_000;
  const sessionId = `eval-val-${task.manifest.id}-${randomUUID().slice(0, 8)}`;
  const sandbox = createSandbox(sessionId);

  try {
    await sandbox.start({ ...task.repoFiles, ...task.hiddenTestFiles });

    const baseline = await sandbox.exec(task.manifest.hiddenTestCmd, { timeoutMs });
    if (baseline.timedOut) {
      return {
        taskId: task.manifest.id,
        valid: false,
        durationMs: Date.now() - startedAt,
        failureStage: 'baseline_timeout',
        message: `Baseline hidden tests timed out after ${timeoutMs}ms.`,
      };
    }
    if (baseline.exitCode === 0) {
      return {
        taskId: task.manifest.id,
        valid: false,
        durationMs: Date.now() - startedAt,
        failureStage: 'baseline_should_fail',
        message: 'Baseline repo unexpectedly passed hiddenTestCmd before applying solution.patch.',
      };
    }

    await sandbox.writeFile(PATCH_TEMP_FILE, task.solutionPatch);
    const patchRes = await sandbox.exec(
      `git apply ${PATCH_TEMP_FILE} && rm -f ${PATCH_TEMP_FILE}`,
      { timeoutMs }
    );
    if (patchRes.exitCode !== 0 || patchRes.timedOut) {
      return {
        taskId: task.manifest.id,
        valid: false,
        durationMs: Date.now() - startedAt,
        failureStage: 'patch_apply_failed',
        message: `Failed to apply solution.patch: ${summarizeOutput(patchRes)}`,
      };
    }

    const solved = await sandbox.exec(task.manifest.hiddenTestCmd, { timeoutMs });
    if (solved.exitCode !== 0 || solved.timedOut) {
      return {
        taskId: task.manifest.id,
        valid: false,
        durationMs: Date.now() - startedAt,
        failureStage: 'solution_failed',
        message: solved.timedOut
          ? `Solution hidden tests timed out after ${timeoutMs}ms.`
          : `Solution failed hiddenTestCmd (exit=${solved.exitCode}): ${summarizeOutput(solved)}`,
      };
    }

    return {
      taskId: task.manifest.id,
      valid: true,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      taskId: task.manifest.id,
      valid: false,
      durationMs: Date.now() - startedAt,
      failureStage: 'sandbox_error',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await sandbox.destroy().catch(() => {});
  }
}

export async function validateBenchmarkTasks(
  tasks: readonly BenchmarkTask[],
  options: ValidateBenchmarkOptions = {}
): Promise<TaskValidationResult[]> {
  const results: TaskValidationResult[] = [];
  for (const task of tasks) {
    results.push(await validateBenchmarkTask(task, options));
  }
  return results;
}
