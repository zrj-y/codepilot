import { describe, expect, it, vi } from 'vitest';
import type { BenchmarkTask } from '../benchmark/manifest.js';
import type { TaskRunResult } from '../runner/run-task.js';
import { runEvalSuite, type LangfuseClientInstance } from './sync.js';

const sampleTask: BenchmarkTask = {
  manifest: {
    id: 'py-001',
    title: 'Fix cache',
    language: 'python',
    category: 'bugfix',
    difficulty: 'medium',
    timeoutSec: 120,
    maxTurns: 12,
    prompt: 'Fix cache',
    testCmd: 'python -m pytest tests/test_grading.py',
  },
  taskDir: '/tmp/py-001',
  repoFiles: { 'lru_cache.py': '' },
  gradingFiles: { 'tests/test_grading.py': '' },
  solutionPatch: '--- a/lru_cache.py\n+++ b/lru_cache.py\n',
};

describe('runEvalSuite', () => {
  it('runs tasks locally when langfuseClient is null', async () => {
    const runTask = vi.fn(async (): Promise<TaskRunResult> => ({
      taskId: 'py-001',
      difficulty: 'medium',
      outcome: 'completed',
      resolved: true,
      durationMs: 42,
    }));

    const suite = await runEvalSuite({
      datasetName: 'codepilot-bench',
      runName: 'local-run',
      tasks: [sampleTask],
      taskOptions: {},
      langfuseClient: null,
      runTask,
    });

    expect(runTask).toHaveBeenCalledTimes(1);
    expect(suite.results).toHaveLength(1);
    expect(suite.experimentUrl).toBeUndefined();
  });

  it('syncs dataset items, runs Langfuse experiment, and emits resolved score', async () => {
    const datasetCreate = vi.fn().mockResolvedValue({});
    const createItem = vi.fn().mockResolvedValue({});
    const datasetGet = vi.fn().mockResolvedValue({
      items: [{ id: 'codepilot-bench:py-001', input: { taskId: 'py-001' } }],
    });

    let emittedScores: unknown;
    const experimentRun = vi.fn(async (params: any) => {
      const output = await params.task(params.data[0]);
      emittedScores = await params.evaluators[0]({ output });
      return {
        experimentId: 'exp-123',
        experimentUrl: 'https://cloud.langfuse.com/project/p/experiments/exp-123',
      };
    });

    const fakeClient = {
      api: { datasets: { create: datasetCreate } },
      dataset: { createItem, get: datasetGet },
      experiment: { run: experimentRun },
    } as unknown as LangfuseClientInstance;

    const suite = await runEvalSuite({
      datasetName: 'codepilot-bench',
      runName: 'baseline',
      tasks: [sampleTask],
      taskOptions: { model: 'gpt-4o' },
      langfuseClient: fakeClient,
      runTask: vi.fn(async () => ({
        taskId: 'py-001',
        difficulty: 'medium',
        outcome: 'completed',
        resolved: false,
        durationMs: 100,
        gradingSummary: 'exit=1 | AssertionError',
      })),
    });

    expect(datasetCreate).toHaveBeenCalledWith({ name: 'codepilot-bench' });
    expect(createItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'codepilot-bench:py-001', datasetName: 'codepilot-bench' })
    );
    expect(suite.experimentId).toBe('exp-123');
    expect(suite.experimentUrl).toContain('exp-123');
    expect(emittedScores).toEqual([
      { name: 'resolved', value: 0, comment: 'exit=1 | AssertionError' },
    ]);
  });
});
