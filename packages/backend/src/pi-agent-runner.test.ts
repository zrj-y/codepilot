import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextManager } from './context-manager.js';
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
  const contextManager = new ContextManager({
    contextEntryRepo: contextEntries,
    db,
    maxToolOutputChars,
  });

  return { db, sessions, contextEntries, contextManager };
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
});
