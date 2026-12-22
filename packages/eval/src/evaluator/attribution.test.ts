import { describe, expect, it, vi } from 'vitest';
import { attributeExperimentRun, classifyFailure } from './attribution.js';

describe('classifyFailure', () => {
  it('prioritizes CIRCUIT_BREAKER_TRIPPED over aborted outcome', () => {
    const res = classifyFailure({
      output: { outcome: 'aborted', resolved: false },
      observations: [
        {
          id: 'obs-cb',
          type: 'EVENT',
          name: 'circuit-breaker',
          level: 'ERROR',
          statusMessage: 'Circuit breaker tripped after 3/3 consecutive test failures.',
        },
      ],
    });

    expect(res).toEqual({
      category: 'CIRCUIT_BREAKER_TRIPPED',
      reason: 'Circuit breaker tripped after 3/3 consecutive test failures.',
      evidenceObservationId: 'obs-cb',
    });
  });

  it('classifies LLM generation or runner errors as INFRA_OR_API_ERROR', () => {
    const fromGen = classifyFailure({
      output: { outcome: 'completed', resolved: false },
      observations: [
        {
          id: 'obs-gen',
          type: 'GENERATION',
          name: 'llm-generation-turn-1',
          level: 'ERROR',
          statusMessage: '429 Rate limit exceeded',
        },
      ],
    });
    expect(fromGen.category).toBe('INFRA_OR_API_ERROR');
    expect(fromGen.evidenceObservationId).toBe('obs-gen');

    const fromRunner = classifyFailure({
      output: { outcome: 'error', resolved: false, errorMessage: 'Docker daemon unavailable' },
      observations: [],
    });
    expect(fromRunner.category).toBe('INFRA_OR_API_ERROR');
    expect(fromRunner.reason).toContain('Docker daemon unavailable');
  });

  it('classifies aborted runs and timeouts as TIMEOUT_OR_MAX_TURNS', () => {
    expect(
      classifyFailure({
        output: { outcome: 'aborted', resolved: false },
        observations: [],
      }).category
    ).toBe('TIMEOUT_OR_MAX_TURNS');

    expect(
      classifyFailure({
        output: { outcome: 'completed', resolved: false },
        resolvedComment: 'grading timed out',
        observations: [],
      }).category
    ).toBe('TIMEOUT_OR_MAX_TURNS');
  });

  it('classifies high tool error rates as TOOL_CALL_ERROR, ignoring a single recovered error', () => {
    const manyErrors = classifyFailure({
      output: { outcome: 'completed', resolved: false },
      observations: [
        { id: 't1', type: 'TOOL', name: 'tool:edit', level: 'ERROR' },
        { id: 't2', type: 'TOOL', name: 'tool:edit', level: 'ERROR' },
        { id: 't3', type: 'TOOL', name: 'tool:read', level: 'DEFAULT' },
      ],
    });
    expect(manyErrors.category).toBe('TOOL_CALL_ERROR');
    expect(manyErrors.evidenceObservationId).toBe('t1');

    const singleRecoveredError = classifyFailure({
      output: { outcome: 'completed', resolved: false, gradingSummary: 'exit=1 | AssertionError' },
      observations: [
        { id: 't1', type: 'TOOL', name: 'tool:edit', level: 'ERROR' },
        { id: 't2', type: 'TOOL', name: 'tool:edit', level: 'DEFAULT' },
        { id: 't3', type: 'TOOL', name: 'tool:bash', level: 'DEFAULT' },
      ],
    });
    expect(singleRecoveredError.category).toBe('TEST_ASSERTION_FAILED');
  });

  it('classifies syntax/import/type errors as SYNTAX_OR_BUILD_ERROR', () => {
    const res = classifyFailure({
      output: {
        outcome: 'completed',
        resolved: false,
        gradingSummary: 'exit=1 | SyntaxError: Unexpected token',
      },
      observations: [],
    });
    expect(res.category).toBe('SYNTAX_OR_BUILD_ERROR');
    expect(res.reason).toContain('SyntaxError');
  });

  it('classifies failures after compaction as CONTEXT_TRUNCATION_OR_LOSS', () => {
    const res = classifyFailure({
      output: { outcome: 'completed', resolved: false, gradingSummary: 'exit=1 | expected 2 to be 3' },
      observations: [{ id: 'obs-cmp', type: 'SPAN', name: 'context-compaction', level: 'DEFAULT' }],
    });
    expect(res.category).toBe('CONTEXT_TRUNCATION_OR_LOSS');
    expect(res.evidenceObservationId).toBe('obs-cmp');
  });

  it('defaults to TEST_ASSERTION_FAILED when code runs cleanly but assertions fail', () => {
    const res = classifyFailure({
      output: { outcome: 'completed', resolved: false, gradingSummary: 'exit=1 | AssertionError: 1 != 2' },
      observations: [{ id: 't1', type: 'TOOL', name: 'tool:edit', level: 'DEFAULT' }],
    });
    expect(res.category).toBe('TEST_ASSERTION_FAILED');
    expect(res.reason).toContain('AssertionError');
  });
});

describe('attributeExperimentRun', () => {
  it('queries failed items from latest experiment, deduplicates re-attempts, and writes categorical scores', async () => {
    const listItems = vi
      .fn()
      .mockResolvedValueOnce({
        data: [
          {
            id: 'item-pass',
            traceId: 'trace-pass',
            experimentId: 'exp-latest',
            experimentName: 'v1',
            experimentItemId: 'ds-1',
            input: { taskId: 'task-pass' },
            output: { taskId: 'task-pass', outcome: 'completed', resolved: true },
            scores: [{ name: 'resolved', value: 1 }],
          },
          {
            id: 'item-fail-new',
            traceId: 'trace-fail-new',
            experimentId: 'exp-latest',
            experimentName: 'v1',
            experimentItemId: 'ds-2',
            input: { taskId: 'task-fail' },
            output: {
              taskId: 'task-fail',
              outcome: 'completed',
              resolved: false,
              gradingSummary: 'exit=1 | ModuleNotFoundError: No module named foo',
            },
            scores: [{ name: 'resolved', value: 0, comment: 'exit=1 | ModuleNotFoundError' }],
          },
        ],
        meta: { cursor: 'page-2' },
      })
      .mockResolvedValueOnce({
        data: [
          // Duplicate older attempt for ds-2 (should be skipped)
          {
            id: 'item-fail-old',
            traceId: 'trace-fail-old',
            experimentId: 'exp-latest',
            experimentName: 'v1',
            experimentItemId: 'ds-2',
            input: { taskId: 'task-fail' },
            output: { taskId: 'task-fail', outcome: 'aborted', resolved: false },
            scores: [{ name: 'resolved', value: 0 }],
          },
          // Older experiment with same runName (should be skipped)
          {
            id: 'item-prev-exp',
            traceId: 'trace-prev-exp',
            experimentId: 'exp-older',
            experimentName: 'v1',
            experimentItemId: 'ds-3',
            input: { taskId: 'task-older' },
            output: { taskId: 'task-older', outcome: 'aborted', resolved: false },
            scores: [{ name: 'resolved', value: 0 }],
          },
        ],
        meta: { cursor: null },
      });

    const getMany = vi.fn().mockResolvedValue({
      data: [{ id: 'obs-1', type: 'TOOL', name: 'tool:read', level: 'DEFAULT' }],
      meta: { cursor: null },
    });

    const scoreCreate = vi.fn();
    const flush = vi.fn().mockResolvedValue(undefined);

    const client = {
      api: {
        experiments: { listItems },
        observations: { getMany },
      },
      score: { create: scoreCreate },
      flush,
    } as never;

    const result = await attributeExperimentRun(client, { runName: 'v1' });

    expect(result.experimentId).toBe('exp-latest');
    expect(result.totalItems).toBe(2);
    expect(result.failedItems).toBe(1);
    expect(result.countsByCategory).toEqual({ SYNTAX_OR_BUILD_ERROR: 1 });
    expect(getMany).toHaveBeenCalledTimes(1);
    expect(getMany).toHaveBeenCalledWith(expect.objectContaining({ traceId: 'trace-fail-new' }));
    expect(scoreCreate).toHaveBeenCalledTimes(1);
    expect(scoreCreate).toHaveBeenCalledWith({
      id: 'failure_category:item-fail-new',
      traceId: 'trace-fail-new',
      observationId: 'item-fail-new',
      name: 'failure_category',
      value: 'SYNTAX_OR_BUILD_ERROR',
      dataType: 'CATEGORICAL',
      comment: 'Build/syntax error detected (ModuleNotFoundError)',
    });
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it('skips writing scores in dryRun mode', async () => {
    const scoreCreate = vi.fn();
    const flush = vi.fn();
    const client = {
      api: {
        experiments: {
          listItems: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'item-1',
                traceId: 'trace-1',
                experimentId: 'exp-1',
                experimentName: 'v1',
                experimentItemId: 'ds-1',
                input: { taskId: 'task-1' },
                output: { taskId: 'task-1', outcome: 'aborted', resolved: false },
                scores: [{ name: 'resolved', value: 0 }],
              },
            ],
            meta: { cursor: null },
          }),
        },
        observations: {
          getMany: vi.fn().mockResolvedValue({ data: [], meta: { cursor: null } }),
        },
      },
      score: { create: scoreCreate },
      flush,
    } as never;

    const res = await attributeExperimentRun(client, { runName: 'v1', dryRun: true });
    expect(res.failedItems).toBe(1);
    expect(res.failures[0].category).toBe('TIMEOUT_OR_MAX_TURNS');
    expect(scoreCreate).not.toHaveBeenCalled();
    expect(flush).not.toHaveBeenCalled();
  });
});
