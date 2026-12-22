import { describe, it, expect, vi } from 'vitest';
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolCallEvent,
  ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';
import {
  createSandboxExtension,
  isTestCommand,
  toSandboxPath,
  toWorkspaceRelativePath,
  type CircuitBreakerEvent,
  type SandboxFileDiffEvent,
  type SandboxLike,
  type TestRoundEvent,
} from './sandbox-ext.js';

function createInMemorySandbox(
  initialFiles: Record<string, string> = {},
  execImpl?: SandboxLike['exec']
): { sandbox: SandboxLike; files: Map<string, string> } {
  const files = new Map<string, string>(Object.entries(initialFiles));

  const sandbox: SandboxLike = {
    commandTimeoutMs: 30_000,
    async readFileOrNull(filePath: string) {
      return files.has(filePath) ? (files.get(filePath) ?? null) : null;
    },
    async writeFile(filePath: string, content: string) {
      files.set(filePath, content);
    },
    exec:
      execImpl ??
      (async (_command, options) => {
        options?.onChunk?.({ stream: 'stdout', chunk: 'ok\n' });
        return { exitCode: 0, stdout: 'ok\n', stderr: '', timedOut: false, durationMs: 5 };
      }),
  };

  return { sandbox, files };
}

const dummyCtx = { cwd: '/tmp/host-should-be-overridden' } as unknown as ExtensionToolContext;

describe('toSandboxPath & toWorkspaceRelativePath', () => {
  it('resolves relative, POSIX /workspace, Windows drive-prefixed /workspace, and hostCwd paths', () => {
    expect(toSandboxPath('src/app.py')).toBe('/workspace/src/app.py');
    expect(toSandboxPath('/workspace/tests/test_app.py')).toBe('/workspace/tests/test_app.py');
    expect(toSandboxPath('D:\\workspace\\src\\app.py')).toBe('/workspace/src/app.py');
    expect(toSandboxPath('C:/workspace')).toBe('/workspace');
    expect(toSandboxPath('D:\\Projects\\codepilot\\src\\main.ts', 'D:\\Projects\\codepilot')).toBe(
      '/workspace/src/main.ts'
    );
    expect(toSandboxPath('/tmp/session/app.py', '/tmp/session')).toBe('/workspace/app.py');
    expect(toWorkspaceRelativePath('/workspace/src/app.py')).toBe('src/app.py');
  });

  it('rejects path traversal and non-workspace absolute paths even with Windows drive letters', () => {
    expect(() => toSandboxPath('../etc/passwd')).toThrow(/escapes sandbox workspace/);
    expect(() => toSandboxPath('/etc/passwd')).toThrow(/escapes sandbox workspace/);
    expect(() => toSandboxPath('D:\\etc\\passwd')).toThrow(/escapes sandbox workspace/);
  });
});

describe('isTestCommand', () => {
  it('detects unit test commands including env prefixes and compound commands', () => {
    expect(isTestCommand('pytest -q')).toBe(true);
    expect(isTestCommand('PYTHONPATH=. python3 -m pytest tests/')).toBe(true);
    expect(isTestCommand('python -m unittest discover')).toBe(true);
    expect(isTestCommand('npx vitest run')).toBe(true);
    expect(isTestCommand('pnpm test')).toBe(true);
    expect(isTestCommand('npm run test -- --watch=false')).toBe(true);
    expect(isTestCommand('cd sub && pytest -q')).toBe(true);
    expect(isTestCommand('node --test')).toBe(true);
  });

  it('does not flag regular shell commands', () => {
    expect(isTestCommand('ls -la')).toBe(false);
    expect(isTestCommand('python3 app.py')).toBe(false);
    expect(isTestCommand('git status')).toBe(false);
    expect(isTestCommand('echo "pytest"')).toBe(false);
  });
});

describe('createSandboxExtension file tools (read / write / edit)', () => {
  it('routes write, edit, and read to sandbox and emits file_diff events', async () => {
    const diffs: SandboxFileDiffEvent[] = [];
    const { sandbox, files } = createInMemorySandbox({
      '/workspace/src/math.ts': 'export const add = (a: number, b: number) => a - b;\n',
    });

    const { tools } = createSandboxExtension({
      sandbox,
      onFileDiff: (d) => diffs.push(d),
    });

    // 1. write new file -> originalContent is ''
    await tools.write.execute(
      'tc_1',
      { path: 'src/new.ts', content: 'export const x = 1;\n' },
      undefined,
      undefined,
      dummyCtx
    );
    expect(files.get('/workspace/src/new.ts')).toBe('export const x = 1;\n');
    expect(diffs[0]).toEqual({
      filePath: 'src/new.ts',
      originalContent: '',
      modifiedContent: 'export const x = 1;\n',
    });

    // 2. overwrite existing file -> originalContent captured before write
    await tools.write.execute(
      'tc_2',
      { path: 'src/new.ts', content: 'export const x = 2;\n' },
      undefined,
      undefined,
      dummyCtx
    );
    expect(diffs[1]).toEqual({
      filePath: 'src/new.ts',
      originalContent: 'export const x = 1;\n',
      modifiedContent: 'export const x = 2;\n',
    });

    // 3. edit existing file with Pi v1.8 schema { path, edits: [{ oldText, newText }] }
    const editResult = await tools.edit.execute(
      'tc_3',
      {
        path: 'src/math.ts',
        edits: [{ oldText: 'a - b', newText: 'a + b' }],
      },
      undefined,
      undefined,
      dummyCtx
    );
    expect(files.get('/workspace/src/math.ts')).toBe(
      'export const add = (a: number, b: number) => a + b;\n'
    );
    expect(editResult.details?.patch).toContain('+export const add = (a: number, b: number) => a + b;');
    expect(diffs[2]).toEqual({
      filePath: 'src/math.ts',
      originalContent: 'export const add = (a: number, b: number) => a - b;\n',
      modifiedContent: 'export const add = (a: number, b: number) => a + b;\n',
    });

    // 4. read existing file and error cleanly on missing file
    const readRes = await tools.read.execute(
      'tc_4',
      { path: 'src/math.ts' },
      undefined,
      undefined,
      dummyCtx
    );
    const textBlock = readRes.content.find((c) => c.type === 'text');
    expect(textBlock && 'text' in textBlock ? textBlock.text : '').toContain('a + b');

    await expect(
      tools.read.execute('tc_5', { path: 'src/missing.ts' }, undefined, undefined, dummyCtx)
    ).rejects.toThrow(/ENOENT/);
  });
});

describe('createSandboxExtension bash & circuit breaker', () => {
  it('streams output, returns isError on non-zero exit code, and surfaces timeouts', async () => {
    let mode: 'fail' | 'timeout' = 'fail';
    const { sandbox } = createInMemorySandbox({}, async (_cmd, opts) => {
      if (mode === 'timeout') {
        opts?.onChunk?.({ stream: 'stderr', chunk: 'timed out\n' });
        return { exitCode: 124, stdout: '', stderr: 'timed out\n', timedOut: true, durationMs: 30000 };
      }
      opts?.onChunk?.({ stream: 'stdout', chunk: 'failing output\n' });
      return { exitCode: 2, stdout: 'failing output\n', stderr: '', timedOut: false, durationMs: 12 };
    });

    const { tools } = createSandboxExtension({ sandbox });
    const updates: string[] = [];
    const res = await tools.bash.execute(
      'tc_b1',
      { command: 'ls -la' },
      undefined,
      (u) => {
        const t = u.content.find((c) => c.type === 'text');
        if (t && 'text' in t) updates.push(t.text);
      },
      dummyCtx
    );
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(updates.some((u) => u.includes('failing output'))).toBe(true);

    mode = 'timeout';
    await expect(
      tools.bash.execute('tc_b2', { command: 'sleep 60', timeout: 5 }, undefined, undefined, dummyCtx)
    ).rejects.toThrow(/timed out after 5 seconds/i);
  });

  it('resets consecutive failures on test pass and trips circuit breaker after 5 consecutive failures', async () => {
    let shouldPass = false;
    const rounds: TestRoundEvent[] = [];
    const trippedEvents: CircuitBreakerEvent[] = [];

    const { sandbox } = createInMemorySandbox({}, async () => {
      if (shouldPass) {
        return { exitCode: 0, stdout: '1 passed', stderr: '', timedOut: false, durationMs: 5 };
      }
      return { exitCode: 1, stdout: '', stderr: 'AssertionError', timedOut: false, durationMs: 5 };
    });

    const { extension, circuitBreaker, tools } = createSandboxExtension({
      sandbox,
      onTestRound: (r) => rounds.push(r),
      onCircuitBreakerTripped: (e) => {
        trippedEvents.push(e);
      },
    });

    let toolCallHandler:
      | ((event: ToolCallEvent) => Promise<ToolCallEventResult | undefined>)
      | undefined;
    const registeredNames: string[] = [];
    const mockPi = {
      registerTool: vi.fn((tool: { name: string }) => registeredNames.push(tool.name)),
      on: vi.fn((eventName: string, handler: any) => {
        if (eventName === 'tool_call') toolCallHandler = handler;
        return () => {};
      }),
    } as unknown as ExtensionAPI;

    extension(mockPi);
    expect(registeredNames.sort()).toEqual(['bash', 'edit', 'read', 'write']);
    expect(toolCallHandler).toBeDefined();

    // 4 consecutive failures then 1 pass resets counter
    for (let i = 0; i < 4; i++) {
      await tools.bash.execute(`f_${i}`, { command: 'pytest -q' }, undefined, undefined, dummyCtx);
    }
    expect(circuitBreaker.consecutiveFailures).toBe(4);
    expect(circuitBreaker.isTripped).toBe(false);

    shouldPass = true;
    await tools.bash.execute('pass_1', { command: 'pytest -q' }, undefined, undefined, dummyCtx);
    expect(circuitBreaker.consecutiveFailures).toBe(0);
    expect(rounds.at(-1)?.passed).toBe(true);

    // 5 consecutive failures trip circuit breaker
    shouldPass = false;
    for (let i = 0; i < 4; i++) {
      await tools.bash.execute(`fail_${i}`, { command: 'pytest -q' }, undefined, undefined, dummyCtx);
    }
    await expect(
      tools.bash.execute('fail_4', { command: 'pytest -q' }, undefined, undefined, dummyCtx)
    ).rejects.toThrow(/\[CIRCUIT_BREAKER\]/);

    expect(circuitBreaker.isTripped).toBe(true);
    expect(trippedEvents).toHaveLength(1);
    expect(trippedEvents[0]).toMatchObject({
      consecutiveFailures: 5,
      maxConsecutiveFailures: 5,
      command: 'pytest -q',
      output: 'AssertionError',
    });

    // tool_call handler blocks subsequent bash/write/edit when tripped, but allows read
    const bashBlock = await toolCallHandler!({
      type: 'tool_call',
      toolCallId: 'tc_block_1',
      toolName: 'bash',
      input: { command: 'echo hi' },
    });
    expect(bashBlock?.block).toBe(true);

    const readAllow = await toolCallHandler!({
      type: 'tool_call',
      toolCallId: 'tc_allow_1',
      toolName: 'read',
      input: { path: 'src/app.py' },
    });
    expect(readAllow).toBeUndefined();
  });

  it('allows RESUME from onCircuitBreakerTripped to reset the breaker', async () => {
    const { sandbox } = createInMemorySandbox({}, async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'fail',
      timedOut: false,
      durationMs: 5,
    }));

    const { circuitBreaker, tools } = createSandboxExtension({
      sandbox,
      maxConsecutiveTestFailures: 2,
      onCircuitBreakerTripped: async () => 'RESUME',
    });

    await tools.bash.execute('t1', { command: 'vitest run' }, undefined, undefined, dummyCtx);
    const res = await tools.bash.execute(
      't2',
      { command: 'vitest run' },
      undefined,
      undefined,
      dummyCtx
    );
    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(circuitBreaker.isTripped).toBe(false);
    expect(circuitBreaker.consecutiveFailures).toBe(0);
  });

  it('pins systemPromptOptions.cwd to /workspace on before_agent_start', async () => {
    const { sandbox } = createInMemorySandbox({});
    const { extension } = createSandboxExtension({ sandbox });

    let beforeStartHandler: ((event: { systemPromptOptions: { cwd: string } }) => void) | undefined;
    const mockPi = {
      registerTool: vi.fn(),
      on: vi.fn((eventName: string, handler: any) => {
        if (eventName === 'before_agent_start') beforeStartHandler = handler;
        return () => {};
      }),
    } as unknown as ExtensionAPI;

    extension(mockPi);
    expect(beforeStartHandler).toBeDefined();

    const event = { systemPromptOptions: { cwd: 'D:\\workspace' } };
    beforeStartHandler!(event);
    expect(event.systemPromptOptions.cwd).toBe('/workspace');
  });
});
