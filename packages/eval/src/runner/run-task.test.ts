import type { AgentRunner } from '@codepilot/backend/runner';
import type { ExecResult } from '@codepilot/backend/sandbox';
import { describe, expect, it, vi } from 'vitest';
import type { BenchmarkTask } from '../benchmark/manifest.js';
import { runBenchmarkTask, type EvalSandbox } from './run-task.js';

function makeTask(): BenchmarkTask {
  return {
    manifest: {
      id: 'ts-001',
      title: 'Fix bug',
      language: 'typescript',
      category: 'bugfix',
      difficulty: 'medium',
      timeoutSec: 60,
      maxTurns: 8,
      prompt: 'Fix src/index.ts',
      publicTestCmd: 'vitest run tests/public.test.ts',
      hiddenTestCmd: 'vitest run tests/hidden.test.ts',
    },
    taskDir: '/tmp/ts-001',
    repoFiles: { 'src/index.ts': 'export const a = 1;' },
    hiddenTestFiles: { 'tests/hidden.test.ts': 'test("h", () => {});' },
    solutionPatch: '--- a/src/index.ts\n+++ b/src/index.ts\n',
  };
}

function makeExec(exitCode: number, stderr = ''): ExecResult {
  return { exitCode, stdout: '', stderr, timedOut: false, durationMs: 10 };
}

describe('runBenchmarkTask', () => {
  it('hides hidden-tests during agent run, injects them for grading, propagates traceContext, and destroys sandbox', async () => {
    const start = vi.fn().mockResolvedValue('ctr-1');
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const exec = vi
      .fn()
      .mockResolvedValueOnce(makeExec(0))
      .mockResolvedValueOnce(makeExec(0));
    const destroy = vi.fn().mockResolvedValue(undefined);
    const sandbox: EvalSandbox = {
      commandTimeoutMs: 30_000,
      start,
      readFileOrNull: vi.fn().mockResolvedValue(null),
      writeFile,
      exec,
      destroy,
    };

    const agentRunner: AgentRunner = vi.fn(async (ctx) => {
      // Hidden tests must NOT have been written yet while agent runs.
      expect(writeFile).not.toHaveBeenCalled();
      expect(ctx.traceContext).toEqual({
        traceName: 'eval:ts-001',
        tags: ['eval', 'baseline'],
        metadata: {
          runName: 'baseline',
          taskId: 'ts-001',
          difficulty: 'medium',
          language: 'typescript',
        },
        prompt: { name: 'codepilot-system', version: 2, isFallback: false },
      });
      return { outcome: 'completed', assistantText: 'Fixed.', traceId: 'trace-abc' };
    });

    const res = await runBenchmarkTask(makeTask(), {
      runName: 'baseline',
      langfusePrompt: { name: 'codepilot-system', version: 2, isFallback: false },
      createSandbox: () => sandbox,
      agentRunner,
    });

    expect(start).toHaveBeenCalledWith({ 'src/index.ts': 'export const a = 1;' });
    expect(writeFile).toHaveBeenCalledWith('tests/hidden.test.ts', 'test("h", () => {});');
    expect(res).toMatchObject({
      taskId: 'ts-001',
      outcome: 'completed',
      publicPass: true,
      hiddenPass: true,
      pass: true,
      traceId: 'trace-abc',
    });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('marks pass=false with gradingSummary when hidden tests fail, and destroys sandbox on runner throw', async () => {
    const destroy = vi.fn().mockResolvedValue(undefined);
    const sandbox: EvalSandbox = {
      commandTimeoutMs: 30_000,
      start: vi.fn().mockResolvedValue('ctr-2'),
      readFileOrNull: vi.fn().mockResolvedValue(null),
      writeFile: vi.fn().mockResolvedValue(undefined),
      exec: vi
        .fn()
        .mockResolvedValueOnce(makeExec(0))
        .mockResolvedValueOnce(makeExec(1, 'AssertionError: expected 1')),
      destroy,
    };

    const failRes = await runBenchmarkTask(makeTask(), {
      runName: 'v2',
      createSandbox: () => sandbox,
      agentRunner: vi.fn().mockResolvedValue({ outcome: 'completed', assistantText: 'ok' }),
    });
    expect(failRes.publicPass).toBe(true);
    expect(failRes.hiddenPass).toBe(false);
    expect(failRes.pass).toBe(false);
    expect(failRes.gradingSummary).toContain('AssertionError');
    expect(destroy).toHaveBeenCalledTimes(1);

    const errRes = await runBenchmarkTask(makeTask(), {
      runName: 'v2',
      createSandbox: () => sandbox,
      agentRunner: vi.fn().mockRejectedValue(new Error('LLM 500')),
    });
    expect(errRes.outcome).toBe('error');
    expect(errRes.pass).toBe(false);
    expect(errRes.errorMessage).toBe('LLM 500');
    expect(destroy).toHaveBeenCalledTimes(2);
  });
});
