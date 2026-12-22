import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextManager, INTERRUPTED_TOOL_RESULT_TEXT } from './context-manager.js';
import type { SandboxLike } from './extensions/sandbox-ext.js';
import {
  createPiAgentRunner,
  formatToolResultForSse,
  type PiStreamFn,
} from './pi-agent-runner.js';
import {
  ContextEntryRepository,
  Database,
  SessionRepository,
  ToolCallRepository,
  schema,
  type SseEventType,
} from './storage/index.js';

const openPgliteInstances: PGlite[] = [];

async function createDbHarness(maxToolOutputChars = 200) {
  const pglite = new PGlite();
  openPgliteInstances.push(pglite);
  const drizzleDb = drizzle(pglite, { schema });
  const db = new Database({ drizzleDb });
  await db.init();

  const sessions = new SessionRepository(db);
  const contextEntries = new ContextEntryRepository(db);
  const toolCalls = new ToolCallRepository(db);
  const contextManager = new ContextManager({
    contextEntryRepo: contextEntries,
    toolCallRepo: toolCalls,
    db,
    maxToolOutputChars,
  });

  return { db, sessions, contextEntries, toolCalls, contextManager };
}

function createMemorySandbox(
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

type MockStreamResponse = {
  thinking?: string;
  text?: string;
  toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  stopReason?: 'stop' | 'toolUse' | 'error' | 'aborted';
  errorMessage?: string;
};

function makeAssistantStream(
  model: { api: string; provider: string; id: string },
  spec: MockStreamResponse
) {
  const content: Array<Record<string, unknown>> = [];
  if (spec.thinking) {
    content.push({ type: 'thinking', thinking: spec.thinking });
  }
  if (spec.text) {
    content.push({ type: 'text', text: spec.text });
  }
  if (spec.toolCalls) {
    for (const tc of spec.toolCalls) {
      content.push({
        type: 'toolCall',
        id: tc.id,
        name: tc.name,
        arguments: tc.arguments,
      });
    }
  }

  const stopReason =
    spec.stopReason ?? (spec.toolCalls && spec.toolCalls.length > 0 ? 'toolUse' : 'stop');

  const finalMessage = {
    role: 'assistant' as const,
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}),
    timestamp: Date.now(),
  };

  const events: Array<Record<string, unknown>> = [];
  const partial: Record<string, unknown> = {
    ...finalMessage,
    content: [],
  };
  events.push({ type: 'start', partial: { ...partial } });

  let idx = 0;
  if (spec.thinking) {
    partial.content = [...(partial.content as unknown[]), { type: 'thinking', thinking: spec.thinking }];
    events.push({
      type: 'thinking_delta',
      contentIndex: idx,
      delta: spec.thinking,
      partial: { ...partial },
    });
    idx += 1;
  }
  if (spec.text) {
    partial.content = [...(partial.content as unknown[]), { type: 'text', text: spec.text }];
    events.push({
      type: 'text_delta',
      contentIndex: idx,
      delta: spec.text,
      partial: { ...partial },
    });
    idx += 1;
  }
  if (spec.toolCalls) {
    for (const tc of spec.toolCalls) {
      const block = { type: 'toolCall', id: tc.id, name: tc.name, arguments: tc.arguments };
      partial.content = [...(partial.content as unknown[]), block];
      events.push({
        type: 'toolcall_end',
        contentIndex: idx,
        toolCall: block,
        partial: { ...partial },
      });
      idx += 1;
    }
  }

  if (stopReason === 'error' || stopReason === 'aborted') {
    events.push({ type: 'error', reason: stopReason, error: finalMessage });
  } else {
    events.push({ type: 'done', reason: stopReason, message: finalMessage });
  }

  return {
    async *[Symbol.asyncIterator]() {
      for (const ev of events) {
        yield ev;
      }
    },
    async result() {
      return finalMessage;
    },
  };
}

function createScriptedStreamFn(
  responses: MockStreamResponse[],
  onCall?: (callIndex: number, signal?: AbortSignal) => void
): { streamFn: PiStreamFn; getCallCount: () => number } {
  let calls = 0;
  const streamFn = ((model: any, _context: any, options?: { signal?: AbortSignal }) => {
    const idx = calls;
    calls += 1;
    onCall?.(idx, options?.signal);

    if (options?.signal?.aborted) {
      return makeAssistantStream(model, {
        stopReason: 'aborted',
        errorMessage: 'Request aborted',
      });
    }

    const spec = responses[Math.min(idx, responses.length - 1)] ?? { text: 'fallback' };
    return makeAssistantStream(model, spec);
  }) as unknown as PiStreamFn;

  return {
    streamFn,
    getCallCount: () => calls,
  };
}

describe('createPiAgentRunner (real Pi SDK headless integration)', () => {
  afterEach(async () => {
    while (openPgliteInstances.length > 0) {
      const instance = openPgliteInstances.pop();
      if (instance) {
        await instance.close();
      }
    }
  });

  it('executes safe sandbox tools, streams bounded SSE events, and persists context entries', async () => {
    const { sessions, contextEntries, contextManager } = await createDbHarness(180);
    await sessions.insert({ id: 'sess_ok', createdAt: 1000, updatedAt: 1000 });

    const longContent = 'LINE_DATA_'.repeat(60); // 600 chars > 180 cap
    const { sandbox, files } = createMemorySandbox({
      '/workspace/notes.txt': longContent,
    });

    const scripted = createScriptedStreamFn([
      {
        thinking: 'Inspecting notes first.',
        toolCalls: [{ id: 'tc_read', name: 'read', arguments: { path: 'notes.txt' } }],
      },
      {
        toolCalls: [
          {
            id: 'tc_write',
            name: 'write',
            arguments: { path: 'out.txt', content: 'fixed\n' },
          },
        ],
      },
      {
        text: 'Updated out.txt successfully.',
      },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      maxSseToolOutputChars: 180,
      streamFn: scripted.streamFn,
    });

    const events: Array<{ type: SseEventType; payload: Record<string, unknown> }> = [];
    const result = await runner({
      sessionId: 'sess_ok',
      prompt: 'Read notes.txt and write out.txt',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async (type, payload) => {
        events.push({ type, payload });
      },
    });

    expect(result.outcome).toBe('completed');
    expect(result.assistantText).toBe('Updated out.txt successfully.');
    expect(scripted.getCallCount()).toBe(3);
    expect(files.get('/workspace/out.txt')).toBe('fixed\n');

    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.some((e) => e.type === 'file_diff' && e.payload.filePath === 'out.txt')).toBe(
      true
    );

    const readResultEvent = events.find(
      (e) => e.type === 'tool_result' && e.payload.toolCallId === 'tc_read'
    );
    expect(readResultEvent).toBeDefined();
    expect(String(readResultEvent?.payload.output ?? '').length).toBeLessThanOrEqual(180);

    // Persisted entries in PG should already contain the truncated toolResult
    const stored = await contextEntries.listBySession('sess_ok');
    expect(stored.length).toBeGreaterThanOrEqual(5);
    const readEntry = stored.find(
      (r) =>
        r.entryType === 'message' &&
        (r.payload.message as { role?: string; toolCallId?: string } | undefined)?.toolCallId ===
          'tc_read'
    );
    expect(readEntry).toBeDefined();
    const persistedText = (
      (readEntry!.payload.message as { content: Array<{ type: string; text?: string }> }).content[0]
        ?.text ?? ''
    );
    expect(persistedText.length).toBeLessThanOrEqual(180);
  });

  it('ends mixed [safeTool, highRiskTool] batches via finishTurn without a second LLM call and defers paused-turn delta persistence', async () => {
    const { sessions, contextEntries, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_mix', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox({ '/workspace/a.txt': 'hello' });

    const scripted = createScriptedStreamFn([
      {
        text: 'Reading a.txt and pushing branch.',
        toolCalls: [
          { id: 'tc_safe', name: 'read', arguments: { path: 'a.txt' } },
          {
            id: 'tc_push',
            name: 'bash',
            arguments: { command: 'git push origin main' },
          },
        ],
      },
      {
        text: 'SHOULD_NEVER_BE_CALLED',
      },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      generateApprovalId: () => 'appr_fixed_1',
      streamFn: scripted.streamFn,
    });

    const result = await runner({
      sessionId: 'sess_mix',
      prompt: 'Read a.txt and push',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('waiting_approval');
    expect(scripted.getCallCount()).toBe(1);
    expect(result.interceptedApproval?.approvalId).toBe('appr_fixed_1');
    expect(result.interceptedApproval?.toolCallId).toBe('tc_push');
    expect(result.interceptedApproval?.toolName).toBe('bash');

    // Eager user prompt was persisted before LLM call, while paused assistant/toolResult entries
    // stay uncommitted in piDelta for atomic commit inside TaskCoordinator.commitTurnWaiting.
    const storedBeforeCommit = await contextEntries.listBySession('sess_mix');
    expect(
      storedBeforeCommit.some(
        (r) =>
          r.entryType === 'message' &&
          (r.payload.message as { role?: string } | undefined)?.role === 'user'
      )
    ).toBe(true);
    expect(
      storedBeforeCommit.some(
        (r) =>
          r.entryType === 'message' &&
          (r.payload.message as { role?: string } | undefined)?.role === 'toolResult'
      )
    ).toBe(false);

    expect(result.piDelta).toBeDefined();
    const committedSet = new Set(result.piDelta!.committedEntryIds);
    const uncommitted = result.piDelta!.piSessionManager
      .getEntries()
      .filter((e) => !committedSet.has(e.id));
    expect(
      uncommitted.some(
        (e) =>
          e.type === 'message' &&
          e.message.role === 'toolResult' &&
          e.message.toolCallId === 'tc_push'
      )
    ).toBe(true);
  });

  it('ends cleanly on circuit breaker trip without an extra LLM call', async () => {
    const { sessions, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_cb', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox({}, async () => ({
      exitCode: 1,
      stdout: '',
      stderr: 'FAILED test_math.py',
      timedOut: false,
      durationMs: 10,
    }));

    const scripted = createScriptedStreamFn([
      { toolCalls: [{ id: 'tc_t1', name: 'bash', arguments: { command: 'pytest -q' } }] },
      { toolCalls: [{ id: 'tc_t2', name: 'bash', arguments: { command: 'pytest -q' } }] },
      { text: 'SHOULD_NOT_RUN_AFTER_CB' },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      maxConsecutiveTestFailures: 2,
      streamFn: scripted.streamFn,
    });

    const rounds: number[] = [];
    const result = await runner({
      sessionId: 'sess_cb',
      prompt: 'Fix tests',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
      onTestRound: (r) => rounds.push(r.consecutiveFailures),
    });

    expect(result.outcome).toBe('circuit_breaker');
    expect(scripted.getCallCount()).toBe(2);
    expect(rounds).toEqual([1, 2]);
    expect(result.circuitBreakerEvent?.consecutiveFailures).toBe(2);
    expect(result.circuitBreakerEvent?.command).toBe('pytest -q');
  });

  it('reports outcome=failed when assistant stops with error while keeping eager user prompt persisted', async () => {
    const { sessions, contextEntries, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_err', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox();
    const scripted = createScriptedStreamFn([
      { stopReason: 'error', errorMessage: 'Invalid request payload (400)' },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    const result = await runner({
      sessionId: 'sess_err',
      prompt: 'Do work',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('failed');
    expect(result.errorMessage).toContain('Invalid request payload (400)');

    // Eager user prompt is already persisted in PG even though LLM returned an error
    const stored = await contextEntries.listBySession('sess_err');
    expect(
      stored.some(
        (r) =>
          r.entryType === 'message' &&
          (r.payload.message as { role?: string } | undefined)?.role === 'user'
      )
    ).toBe(true);
  });

  it('immediately returns failed without invoking LLM when AbortSignal is already aborted', async () => {
    const { sessions, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_abort', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox();
    const scripted = createScriptedStreamFn([{ text: 'never' }]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    const ac = new AbortController();
    ac.abort(new Error('already cancelled'));

    const result = await runner({
      sessionId: 'sess_abort',
      prompt: 'Do work',
      contextManager,
      sandbox,
      signal: ac.signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('failed');
    expect(scripted.getCallCount()).toBe(0);
  });

  it('aborts the run and surfaces persistence error when eager prompt checkpoint fails', async () => {
    const failingRepo = {
      insertIgnoreConflict: async () => {
        throw new Error('PG disk full');
      },
      findByEntryId: async () => null,
      listBySession: async () => [],
    };
    const contextManager = new ContextManager({ contextEntryRepo: failingRepo });
    const { sandbox } = createMemorySandbox();

    let observedSignalAborted = false;
    const scripted = createScriptedStreamFn([{ text: 'ok' }], (_idx, signal) => {
      observedSignalAborted = Boolean(signal?.aborted);
    });

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    await expect(
      runner({
        sessionId: 'sess_ckpt_fail',
        prompt: 'Write code',
        contextManager,
        sandbox,
        signal: new AbortController().signal,
        onEvent: async () => {},
      })
    ).rejects.toThrow('PG disk full');

    expect(observedSignalAborted).toBe(true);
  });

  it('truncates oversized tool outputs cleanly in formatToolResultForSse', () => {
    const out = formatToolResultForSse(
      { content: [{ type: 'text', text: 'x'.repeat(500) }] },
      100
    );
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out).toContain('truncated');
  });

  it('routes intermediate checkpoints through onPersistCheckpoint and skips turn_end persistence on error responses', async () => {
    const { sessions, contextEntries, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_cb_hook', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox();
    const scripted = createScriptedStreamFn([
      { stopReason: 'error', errorMessage: 'Invalid request payload (400)' },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    let checkpointCalls = 0;
    const result = await runner({
      sessionId: 'sess_cb_hook',
      prompt: 'Trigger error',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
      onPersistCheckpoint: async (piDelta) => {
        checkpointCalls += 1;
        return contextManager.persistDeltaEntries(
          'sess_cb_hook',
          piDelta.piSessionManager,
          piDelta.committedEntryIds
        );
      },
    });

    expect(result.outcome).toBe('failed');
    // Called once for eager user prompt before LLM call; skipped on errored turn_end
    expect(checkpointCalls).toBe(1);
    const stored = await contextEntries.listBySession('sess_cb_hook');
    expect(
      stored.some(
        (r) =>
          r.entryType === 'message' &&
          (r.payload.message as { role?: string } | undefined)?.role === 'assistant'
      )
    ).toBe(false);
  });

  it('returns outcome=failed with piDelta intact when streamFn throws or session.prompt throws directly', async () => {
    const { sessions, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_prompt_throw', createdAt: 1000, updatedAt: 1000 });

    const { sandbox } = createMemorySandbox();
    const throwingStreamFn = (() => {
      throw new Error('Malformed request payload (400)');
    }) as unknown as PiStreamFn;

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: throwingStreamFn,
    });

    const result = await runner({
      sessionId: 'sess_prompt_throw',
      prompt: 'Check status',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('failed');
    expect(result.errorMessage).toContain('Malformed request payload (400)');
    expect(result.piDelta).toBeDefined();
    expect(result.piDelta!.piSessionManager.getEntries().length).toBeGreaterThanOrEqual(1);

    // Direct session.prompt() rejection (no configured model) also returns outcome=failed cleanly
    const { ModelRuntime } = await import('@earendil-works/pi-coding-agent');
    const emptyRuntime = await ModelRuntime.create({
      refreshOnCreate: false,
      authPath: undefined,
      modelsPath: null,
    });
    const noModelRunner = createPiAgentRunner({
      modelRuntime: emptyRuntime,
    });
    const directThrowResult = await noModelRunner({
      sessionId: 'sess_prompt_throw',
      prompt: 'Should fail preflight',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(directThrowResult.outcome).toBe('failed');
    expect(directThrowResult.errorMessage).toBeTruthy();
    expect(directThrowResult.piDelta).toBeDefined();
  });

  it('persists assistant + completed edit tool_call to PostgreSQL immediately while a sibling tool is still running', async () => {
    const { sessions, contextEntries, toolCalls, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_mid_batch', createdAt: 1000, updatedAt: 1000 });

    let observedAssistantPersistedMidBatch = false;
    let observedEditCompletedMidBatch = false;
    let observedSlowRunningMidBatch = false;

    const { sandbox, files } = createMemorySandbox(
      { '/workspace/app.ts': 'export const value = 1;\n' },
      async () => {
        // Poll briefly until the parallel sibling `edit` tool has completed and persisted to PG
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const rows = await toolCalls.listBySession('sess_mid_batch');
          const editRow = rows.find((r) => r.toolCallId === 'tc_edit');
          const slowRow = rows.find((r) => r.toolCallId === 'tc_slow');
          if (editRow?.status === 'completed' && slowRow?.status === 'running') {
            const entries = await contextEntries.listBySession('sess_mid_batch');
            observedAssistantPersistedMidBatch = entries.some(
              (e) =>
                e.entryType === 'message' &&
                (e.payload.message as { role?: string } | undefined)?.role === 'assistant'
            );
            observedEditCompletedMidBatch = true;
            observedSlowRunningMidBatch = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        return { exitCode: 0, stdout: 'search-done\n', stderr: '', timedOut: false, durationMs: 25 };
      }
    );

    const scripted = createScriptedStreamFn([
      {
        toolCalls: [
          {
            id: 'tc_edit',
            name: 'edit',
            arguments: { path: 'app.ts', oldText: 'value = 1', newText: 'value = 2' },
          },
          {
            id: 'tc_slow',
            name: 'bash',
            arguments: { command: 'echo search-done' },
          },
        ],
      },
      { text: 'All done.' },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    const result = await runner({
      sessionId: 'sess_mid_batch',
      prompt: 'Edit app.ts and run search',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('completed');
    expect(files.get('/workspace/app.ts')).toBe('export const value = 2;\n');
    expect(observedAssistantPersistedMidBatch).toBe(true);
    expect(observedEditCompletedMidBatch).toBe(true);
    expect(observedSlowRunningMidBatch).toBe(true);

    const finalRows = await toolCalls.listBySession('sess_mid_batch');
    expect(finalRows.map((r) => ({ id: r.toolCallId, status: r.status }))).toEqual([
      { id: 'tc_edit', status: 'completed' },
      { id: 'tc_slow', status: 'completed' },
    ]);
  });

  it('gracefully marks unfinished sibling tool_calls as error(interrupted) on abort while keeping completed edit intact', async () => {
    const { sessions, toolCalls, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_graceful_abort', createdAt: 1000, updatedAt: 1000 });

    const ac = new AbortController();
    const { sandbox } = createMemorySandbox(
      { '/workspace/app.ts': 'const x = 1;\n' },
      async (_cmd, options) => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
          const rows = await toolCalls.listBySession('sess_graceful_abort');
          if (rows.find((r) => r.toolCallId === 'tc_edit')?.status === 'completed') {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        // Trigger graceful abort while slow tool is still running
        ac.abort(new Error('Graceful shutdown'));
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            resolve();
            return;
          }
          options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 200);
        });
        throw new Error('Operation aborted');
      }
    );

    const scripted = createScriptedStreamFn([
      {
        toolCalls: [
          {
            id: 'tc_edit',
            name: 'edit',
            arguments: { path: 'app.ts', oldText: 'x = 1', newText: 'x = 2' },
          },
          {
            id: 'tc_slow',
            name: 'bash',
            arguments: { command: 'sleep 30' },
          },
        ],
      },
      { text: 'SHOULD_NOT_BE_REACHED' },
    ]);

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: scripted.streamFn,
    });

    const result = await runner({
      sessionId: 'sess_graceful_abort',
      prompt: 'Edit and wait',
      contextManager,
      sandbox,
      signal: ac.signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('failed');
    const rows = await toolCalls.listBySession('sess_graceful_abort');
    const editRow = rows.find((r) => r.toolCallId === 'tc_edit');
    const slowRow = rows.find((r) => r.toolCallId === 'tc_slow');

    expect(editRow?.status).toBe('completed');
    expect(editRow?.isError).toBe(false);
    expect(editRow?.interrupted).toBe(false);

    expect(slowRow?.status).toBe('error');
    expect(slowRow?.isError).toBe(true);
    expect(slowRow?.interrupted).toBe(true);
    expect(slowRow?.errorMessage).toBe(INTERRUPTED_TOOL_RESULT_TEXT);
  });

  it('repairs hard-crashed tool calls on read before the next LLM call without re-executing them', async () => {
    const { sessions, contextEntries, toolCalls, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_hard_crash', createdAt: 1000, updatedAt: 1000 });

    // Seed PostgreSQL with the exact state left by a SIGKILL right after `edit` completed
    const { SessionManager: PiSessionManager } = await import('@earendil-works/pi-coding-agent');
    const crashedPi = PiSessionManager.inMemory('/workspace', { id: 'sess_hard_crash' });
    crashedPi.appendMessage({
      role: 'user',
      content: 'Edit app.ts and search docs',
      timestamp: 1000,
    });
    const astEntryId = crashedPi.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'tc_edit_1',
          name: 'edit',
          arguments: { path: 'app.ts', oldText: 'v=1', newText: 'v=2' },
        },
        {
          type: 'toolCall',
          id: 'tc_search_1',
          name: 'bash',
          arguments: { command: 'curl https://example.com' },
        },
      ],
      api: 'openai-completions',
      provider: 'codepilot',
      model: 'mock-model',
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 1001,
    });
    await contextManager.persistDeltaEntries('sess_hard_crash', crashedPi, []);

    await toolCalls.insertPendingIgnoreConflict({
      sessionId: 'sess_hard_crash',
      assistantEntryId: astEntryId,
      toolCallId: 'tc_edit_1',
      toolName: 'edit',
      args: { path: 'app.ts', oldText: 'v=1', newText: 'v=2' },
    });
    await toolCalls.markRunning('sess_hard_crash', astEntryId, 'tc_edit_1');
    await toolCalls.completeToolCall({
      sessionId: 'sess_hard_crash',
      assistantEntryId: astEntryId,
      toolCallId: 'tc_edit_1',
      status: 'completed',
      resultContent: [{ type: 'text', text: 'Successfully replaced text in app.ts.' }],
      resultDetails: null,
      isError: false,
      interrupted: false,
      durationMs: 8,
    });

    // Sibling tool stayed `running` when process died
    await toolCalls.insertPendingIgnoreConflict({
      sessionId: 'sess_hard_crash',
      assistantEntryId: astEntryId,
      toolCallId: 'tc_search_1',
      toolName: 'bash',
      args: { command: 'curl https://example.com' },
    });
    await toolCalls.markRunning('sess_hard_crash', astEntryId, 'tc_search_1');

    let execCount = 0;
    let writeCount = 0;
    const { sandbox } = createMemorySandbox(
      { '/workspace/app.ts': 'v=2\n' },
      async () => {
        execCount += 1;
        return { exitCode: 0, stdout: 'ran', stderr: '', timedOut: false, durationMs: 1 };
      }
    );
    const origWrite = sandbox.writeFile.bind(sandbox);
    sandbox.writeFile = async (p, c) => {
      writeCount += 1;
      return origWrite(p, c);
    };

    let capturedMessages: Array<Record<string, unknown>> = [];
    const inspectStreamFn = ((model: any, context: { messages: Array<Record<string, unknown>> }) => {
      capturedMessages = context.messages;
      return makeAssistantStream(model, {
        text: 'I see app.ts was already edited and the search was interrupted.',
      });
    }) as unknown as PiStreamFn;

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: inspectStreamFn,
    });

    const result = await runner({
      sessionId: 'sess_hard_crash',
      prompt: 'Please continue from where you left off',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('completed');
    // Neither crashed tool was automatically re-executed!
    expect(execCount).toBe(0);
    expect(writeCount).toBe(0);

    const toolResultMessages = capturedMessages.filter((m) => m.role === 'toolResult') as Array<{
      toolCallId: string;
      isError: boolean;
      content: Array<{ type: string; text?: string }>;
    }>;
    expect(toolResultMessages).toHaveLength(2);
    expect(toolResultMessages[0].toolCallId).toBe('tc_edit_1');
    expect(toolResultMessages[0].isError).toBe(false);
    expect(toolResultMessages[0].content[0]?.text).toBe('Successfully replaced text in app.ts.');

    expect(toolResultMessages[1].toolCallId).toBe('tc_search_1');
    expect(toolResultMessages[1].isError).toBe(true);
    expect(toolResultMessages[1].content[0]?.text).toBe(INTERRUPTED_TOOL_RESULT_TEXT);

    // Repaired toolResult entries were also healed into session_context_entries
    const persistedEntries = await contextEntries.listBySession('sess_hard_crash');
    const persistedToolResults = persistedEntries.filter(
      (e) =>
        e.entryType === 'message' &&
        (e.payload.message as { role?: string } | undefined)?.role === 'toolResult'
    );
    expect(persistedToolResults).toHaveLength(2);
  });

  it('handles dual-write failure (edit succeeded on disk but DB completeToolCall failed) without re-running edit on next turn', async () => {
    const { sessions, toolCalls, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_dual_write', createdAt: 1000, updatedAt: 1000 });

    let writeCount = 0;
    const { sandbox, files } = createMemorySandbox({
      '/workspace/app.ts': 'export const version = 1;\n',
    });
    const origWrite = sandbox.writeFile.bind(sandbox);
    sandbox.writeFile = async (p, c) => {
      writeCount += 1;
      return origWrite(p, c);
    };

    const runner1 = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: createScriptedStreamFn([
        {
          toolCalls: [
            {
              id: 'tc_edit_dw',
              name: 'edit',
              arguments: { path: 'app.ts', oldText: 'version = 1', newText: 'version = 2' },
            },
          ],
        },
        { text: 'SHOULD_NOT_REACH' },
      ]).streamFn,
    });

    // Fail DB write right when marking `tc_edit_dw` completed (after disk write already succeeded)
    await expect(
      runner1({
        sessionId: 'sess_dual_write',
        prompt: 'Bump version to 2',
        contextManager,
        sandbox,
        signal: new AbortController().signal,
        onEvent: async () => {},
        onToolLifecycle: {
          onAssistantToolCallsPending: async ({ piDelta, assistantEntryId, toolCalls: specs }) => {
            const persisted = await contextManager.persistDeltaEntries(
              'sess_dual_write',
              piDelta.piSessionManager,
              piDelta.committedEntryIds
            );
            for (const tc of specs) {
              await toolCalls.insertPendingIgnoreConflict({
                sessionId: 'sess_dual_write',
                assistantEntryId,
                toolCallId: tc.toolCallId,
                toolName: tc.toolName,
                args: tc.args,
              });
            }
            return persisted;
          },
          onToolCallRunning: async ({ assistantEntryId, toolCallId }) => {
            await toolCalls.markRunning('sess_dual_write', assistantEntryId, toolCallId);
          },
          onToolCallCompleted: async () => {
            throw new Error('PG connection dropped before marking edit completed');
          },
          onInterruptPendingToolCalls: async () => {
            // Simulate hard crash: DB row stays `running` (never marked completed or interrupted)
          },
        },
      })
    ).rejects.toThrow('PG connection dropped before marking edit completed');

    // Disk was already modified, while DB tool_calls row stayed `running`
    expect(files.get('/workspace/app.ts')).toBe('export const version = 2;\n');
    expect(writeCount).toBe(1);
    expect((await toolCalls.listBySession('sess_dual_write'))[0]?.status).toBe('running');

    // Next turn after restart: does NOT re-run edit; LLM sees interrupted error and reads real disk state
    let turn2Messages: Array<Record<string, unknown>> = [];
    const runner2 = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      streamFn: ((model: any, context: { messages: Array<Record<string, unknown>> }) => {
        turn2Messages = context.messages;
        return makeAssistantStream(model, { text: 'Edit was interrupted; checking file next.' });
      }) as unknown as PiStreamFn,
    });

    const res2 = await runner2({
      sessionId: 'sess_dual_write',
      prompt: 'Continue',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(res2.outcome).toBe('completed');
    expect(writeCount).toBe(1); // Zero duplicate writes!
    expect(files.get('/workspace/app.ts')).toBe('export const version = 2;\n');

    const repairedEditResult = turn2Messages.find(
      (m) => m.role === 'toolResult' && m.toolCallId === 'tc_edit_dw'
    ) as { isError: boolean; content: Array<{ type: string; text?: string }> } | undefined;
    expect(repairedEditResult?.isError).toBe(true);
    expect(repairedEditResult?.content[0]?.text).toBe(INTERRUPTED_TOOL_RESULT_TEXT);
  });

  it('applies systemPromptOverride, compactionSettings, and extraExtensions', async () => {
    const { sessions, contextManager } = await createDbHarness(500);
    await sessions.insert({ id: 'sess_overrides', createdAt: 1000, updatedAt: 1000 });
    const { sandbox } = createMemorySandbox();

    let seenContextJson = '';
    const seenEvents: string[] = [];

    const runner = createPiAgentRunner({
      llmBaseUrl: 'http://127.0.0.1:19999/v1',
      llmApiKey: 'test-key',
      llmModel: 'mock-model',
      systemPromptOverride: 'CUSTOM_SYSTEM_PROMPT_V2',
      compactionSettings: { enabled: false, keepRecentTokens: 4_000 },
      extraExtensions: [
        (pi) => {
          pi.on('turn_start', () => {
            seenEvents.push('turn_start');
          });
        },
      ],
      streamFn: ((model: any, context: { messages: unknown[] }) => {
        seenContextJson = JSON.stringify(context.messages);
        return makeAssistantStream(model, { text: 'Done.' });
      }) as unknown as PiStreamFn,
    });

    const result = await runner({
      sessionId: 'sess_overrides',
      prompt: 'Say hi',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(result.outcome).toBe('completed');
    expect(seenContextJson).toContain('CUSTOM_SYSTEM_PROMPT_V2');
    expect(seenContextJson).not.toContain(contextManager.getStaticSystemPrompt());
    expect(seenEvents).toEqual(['turn_start']);
  });
});
