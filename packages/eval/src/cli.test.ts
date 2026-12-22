import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from './cli.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createBufferIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

function writeMinimalTask(root: string, id: string) {
  const taskDir = path.join(root, id);
  mkdirSync(path.join(taskDir, 'repo'), { recursive: true });
  mkdirSync(path.join(taskDir, 'grading'), { recursive: true });
  writeFileSync(path.join(taskDir, 'repo/app.py'), 'def inc(x): return x\n');
  writeFileSync(path.join(taskDir, 'grading/test_app.py'), 'from app import inc\n');
  writeFileSync(
    path.join(taskDir, 'task.yaml'),
    `id: ${id}\ntitle: Fix inc\nlanguage: python\ncategory: bugfix\ndifficulty: easy\nprompt: Fix inc\ntestCmd: python -m pytest\n`
  );
  writeFileSync(path.join(taskDir, 'solution.patch'), '--- a/app.py\n+++ b/app.py\n');
}

describe('@codepilot/eval CLI', () => {
  it('prints usage help on empty args or --help', async () => {
    const empty = createBufferIo();
    expect(await runCli([], { io: empty.io })).toBe(0);
    expect(empty.out.join('\n')).toContain('Usage: codepilot-eval');

    const help = createBufferIo();
    expect(await runCli(['--help'], { io: help.io })).toBe(0);
    expect(help.out.join('\n')).toContain('validate');
    expect(help.out.join('\n')).toContain('gate');
  });

  it('rejects unknown commands with exit code 1', async () => {
    const buf = createBufferIo();
    expect(await runCli(['nonexistent'], { io: buf.io })).toBe(1);
    expect(buf.err.join('\n')).toContain('Unknown command "nonexistent"');
  });

  it('runs validate subcommand against a tasks directory and returns 0 when all pass', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'codepilot-eval-cli-'));
    tempDirs.push(root);
    writeMinimalTask(root, 'py-001');

    const buf = createBufferIo();
    const exec = vi
      .fn()
      .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'failed', timedOut: false, durationMs: 5 })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 5 })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '1 passed', stderr: '', timedOut: false, durationMs: 5 });

    const code = await runCli(['validate', '--dir', root, '--task', 'py-001'], {
      io: buf.io,
      validateOptions: {
        createSandbox: () => ({
          start: vi.fn().mockResolvedValue('ctr-cli'),
          writeFile: vi.fn().mockResolvedValue(undefined),
          exec,
          destroy: vi.fn().mockResolvedValue(undefined),
        }),
      },
    });

    expect(code).toBe(0);
    expect(buf.out.join('\n')).toContain('[PASS] py-001');
    expect(buf.out.join('\n')).toContain('Validated 1/1 benchmark tasks.');
  });

  it('runs eval:run subcommand, requires --run-name, and prints summary + Langfuse URL', async () => {
    const missingName = createBufferIo();
    expect(await runCli(['run'], { io: missingName.io })).toBe(1);
    expect(missingName.err.join('\n')).toContain('--run-name');

    const root = mkdtempSync(path.join(os.tmpdir(), 'codepilot-eval-run-cli-'));
    tempDirs.push(root);
    writeMinimalTask(root, 'py-001');

    const buf = createBufferIo();
    const runSuite = vi.fn().mockResolvedValue({
      results: [
        {
          taskId: 'py-001',
          difficulty: 'easy',
          outcome: 'completed',
          resolved: true,
          durationMs: 120,
        },
      ],
      experimentUrl: 'https://us.cloud.langfuse.com/project/p/experiments/e1',
    });

    const code = await runCli(['run', '--run-name', 'baseline', '--dir', root], {
      io: buf.io,
      runSuite,
    });

    expect(code).toBe(0);
    expect(runSuite).toHaveBeenCalledWith(
      expect.objectContaining({ datasetName: 'codepilot-bench', runName: 'baseline' })
    );
    expect(buf.out.join('\n')).toContain('[PASS] py-001');
    expect(buf.out.join('\n')).toContain('Run "baseline": 1/1 resolved.');
    expect(buf.out.join('\n')).toContain('Langfuse Experiment:');
  });

  it('runs attribute subcommand, requires --run, and prints category distribution', async () => {
    const missingRun = createBufferIo();
    expect(await runCli(['attribute'], { io: missingRun.io })).toBe(1);
    expect(missingRun.err.join('\n')).toContain('--run');

    const buf = createBufferIo();
    const attributeRun = vi.fn().mockResolvedValue({
      runName: 'baseline2',
      experimentId: 'exp-1',
      totalItems: 2,
      failedItems: 1,
      failures: [
        {
          taskId: 'py-001',
          itemId: 'item-1',
          traceId: 'trace-1',
          category: 'TEST_ASSERTION_FAILED',
          reason: 'AssertionError',
        },
      ],
      countsByCategory: { TEST_ASSERTION_FAILED: 1 },
    });

    const code = await runCli(['attribute', '--run', 'baseline2', '--dry-run'], {
      io: buf.io,
      attributeRun,
    });

    expect(code).toBe(0);
    expect(attributeRun).toHaveBeenCalledWith({ runName: 'baseline2', dryRun: true });
    expect(buf.out.join('\n')).toContain('[FAIL] py-001 -> TEST_ASSERTION_FAILED');
    expect(buf.out.join('\n')).toContain(
      'Attributed 1/2 failed items in run "baseline2" (TEST_ASSERTION_FAILED=1) [dry-run].'
    );
  });
});
