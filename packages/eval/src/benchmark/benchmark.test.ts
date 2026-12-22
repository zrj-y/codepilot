import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ExecResult } from '@codepilot/backend/sandbox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadBenchmarkTask, loadBenchmarkTasks } from './loader.js';
import { parseTaskManifest } from './manifest.js';
import { validateBenchmarkTask, type ValidationSandbox } from './validator.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTaskFixture(
  tasksRoot: string,
  id: string,
  overrides: { yaml?: string; patch?: string; withHidden?: boolean } = {}
) {
  const taskDir = path.join(tasksRoot, id);
  mkdirSync(path.join(taskDir, 'repo/src'), { recursive: true });
  if (overrides.withHidden !== false) {
    mkdirSync(path.join(taskDir, 'hidden-tests'), { recursive: true });
    writeFileSync(path.join(taskDir, 'hidden-tests/hidden.test.ts'), 'test("works", () => {});\n');
  }
  writeFileSync(path.join(taskDir, 'repo/src/index.ts'), 'export const add = (a: number, b: number) => a - b;\n');
  writeFileSync(
    path.join(taskDir, 'task.yaml'),
    overrides.yaml ??
      [
        `id: ${id}`,
        'title: Fix add function',
        'language: typescript',
        'category: bugfix',
        'difficulty: easy',
        'prompt: Fix add in src/index.ts',
        'publicTestCmd: vitest run',
        'hiddenTestCmd: vitest run hidden-tests/',
      ].join('\n')
  );
  writeFileSync(
    path.join(taskDir, 'solution.patch'),
    overrides.patch ?? '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export const add = (a: number, b: number) => a - b;\n+export const add = (a: number, b: number) => a + b;\n'
  );
  return taskDir;
}

function makeExecResult(exitCode: number, overrides: Partial<ExecResult> = {}): ExecResult {
  return { exitCode, stdout: '', stderr: '', timedOut: false, durationMs: 10, ...overrides };
}

describe('benchmark schema & loader', () => {
  it('parses valid manifest with default timeoutSec and maxTurns, and rejects invalid fields', () => {
    const manifest = parseTaskManifest({
      id: 'ts-001',
      title: 'Fix bug',
      language: 'typescript',
      category: 'bugfix',
      difficulty: 'medium',
      prompt: 'Fix it',
      publicTestCmd: 'vitest run',
      hiddenTestCmd: 'vitest run hidden/',
    });
    expect(manifest.timeoutSec).toBe(180);
    expect(manifest.maxTurns).toBe(15);

    expect(() => parseTaskManifest({ ...manifest, language: 'rust' })).toThrow(/language/);
    expect(() => parseTaskManifest({ ...manifest, timeoutSec: 0 })).toThrow(/timeoutSec/);
  });

  it('loads task directory files with POSIX relative paths and enforces directory/id match', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codepilot-eval-bench-'));
    tempDirs.push(root);
    createTaskFixture(root, 'ts-bugfix-001');

    const tasks = loadBenchmarkTasks(root);
    expect(tasks).toHaveLength(1);
    expect(tasks[0].manifest.id).toBe('ts-bugfix-001');
    expect(Object.keys(tasks[0].repoFiles)).toEqual(['src/index.ts']);
    expect(Object.keys(tasks[0].hiddenTestFiles)).toEqual(['hidden.test.ts']);

    const mismatchedDir = createTaskFixture(root, 'dir-name', {
      yaml: 'id: other-id\ntitle: t\nlanguage: python\ncategory: bugfix\ndifficulty: easy\nprompt: p\npublicTestCmd: pytest\nhiddenTestCmd: pytest\n',
    });
    expect(() => loadBenchmarkTask(mismatchedDir)).toThrow(/must match directory name/);
  });
});

describe('validateBenchmarkTask', () => {
  it('passes when baseline fails, solution.patch applies cleanly, and solved tests pass', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codepilot-eval-val-'));
    tempDirs.push(root);
    const task = loadBenchmarkTask(createTaskFixture(root, 'ts-ok'));

    const exec = vi
      .fn()
      .mockResolvedValueOnce(makeExecResult(1, { stderr: '1 failed' }))
      .mockResolvedValueOnce(makeExecResult(0))
      .mockResolvedValueOnce(makeExecResult(0, { stdout: '1 passed' }));
    const destroy = vi.fn().mockResolvedValue(undefined);
    const sandbox: ValidationSandbox = {
      start: vi.fn().mockResolvedValue('ctr-1'),
      writeFile: vi.fn().mockResolvedValue(undefined),
      exec,
      destroy,
    };

    const res = await validateBenchmarkTask(task, { createSandbox: () => sandbox });
    expect(res.valid).toBe(true);
    expect(sandbox.start).toHaveBeenCalledWith({
      ...task.repoFiles,
      ...task.hiddenTestFiles,
    });
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('reports failure stages cleanly and always destroys the sandbox', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codepilot-eval-val-fail-'));
    tempDirs.push(root);
    const task = loadBenchmarkTask(createTaskFixture(root, 'ts-fail'));

    const runWithExecs = async (results: ExecResult[]) => {
      const exec = vi.fn();
      for (const r of results) exec.mockResolvedValueOnce(r);
      const destroy = vi.fn().mockResolvedValue(undefined);
      const sandbox: ValidationSandbox = {
        start: vi.fn().mockResolvedValue('ctr-2'),
        writeFile: vi.fn().mockResolvedValue(undefined),
        exec,
        destroy,
      };
      const res = await validateBenchmarkTask(task, { createSandbox: () => sandbox });
      expect(destroy).toHaveBeenCalledTimes(1);
      return res;
    };

    const baselinePassed = await runWithExecs([makeExecResult(0)]);
    expect(baselinePassed.valid).toBe(false);
    expect(baselinePassed.failureStage).toBe('baseline_should_fail');

    const patchFailed = await runWithExecs([
      makeExecResult(1),
      makeExecResult(1, { stderr: 'patch does not apply' }),
    ]);
    expect(patchFailed.valid).toBe(false);
    expect(patchFailed.failureStage).toBe('patch_apply_failed');

    const solutionFailed = await runWithExecs([
      makeExecResult(1),
      makeExecResult(0),
      makeExecResult(1, { stderr: 'AssertionError' }),
    ]);
    expect(solutionFailed.valid).toBe(false);
    expect(solutionFailed.failureStage).toBe('solution_failed');
  });
});
