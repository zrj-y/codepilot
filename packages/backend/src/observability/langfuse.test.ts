import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  LangfuseOtelSpanAttributes,
  propagateAttributes,
  setLangfuseTracerProvider,
  startActiveObservation,
} from '@langfuse/tracing';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextManager } from '../context-manager.js';
import type { SandboxLike } from '../extensions/sandbox-ext.js';
import { createPiAgentRunner, type PiStreamFn } from '../pi-agent-runner.js';
import {
  ContextEntryRepository,
  Database,
  SessionRepository,
  ToolCallRepository,
  schema,
} from '../storage/index.js';
import {
  createLangfuseClient,
  initLangfuseTracing,
  loadLangfuseConfig,
  type LangfuseTracingHandle,
} from './langfuse.js';
import { createPiTraceExtension } from './pi-trace-extension.js';

function createFakePiApi() {
  const handlers = new Map<string, Array<(event: any, ctx?: any) => unknown>>();
  const pi = {
    on(event: string, handler: (event: any, ctx?: any) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
  } as unknown as ExtensionAPI;

  const emit = async (name: string, payload: Record<string, unknown>) => {
    for (const fn of handlers.get(name) ?? []) {
      await fn(payload, {});
    }
  };
  return { pi, emit };
}

const openPgliteInstances: PGlite[] = [];
const openHandles: LangfuseTracingHandle[] = [];

afterEach(async () => {
  while (openHandles.length > 0) {
    await openHandles.pop()?.shutdown();
  }
  trace.disable();
  setLangfuseTracerProvider(null);
  while (openPgliteInstances.length > 0) {
    await openPgliteInstances.pop()?.close().catch(() => {});
  }
});

describe('loadLangfuseConfig, createLangfuseClient & initLangfuseTracing', () => {
  it('uses the process environment only when no env is supplied', () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      expect(loadLangfuseConfig().environment).toBe('production');
      expect(loadLangfuseConfig({}).environment).toBe('development');
      expect(loadLangfuseConfig({ NODE_ENV: '  ' }).environment).toBe('development');
      expect(loadLangfuseConfig({ NODE_ENV: ' staging ' }).environment).toBe('staging');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('returns null when keys are missing and parses env vars cleanly', async () => {
    expect(initLangfuseTracing(loadLangfuseConfig({}))).toBeNull();
    expect(createLangfuseClient({})).toBeNull();
    expect(createLangfuseClient({ secretKey: '   ', publicKey: 'pk-lf' })).toBeNull();

    const parsed = loadLangfuseConfig({
      LANGFUSE_SECRET_KEY: '  sk-lf-test  ',
      LANGFUSE_PUBLIC_KEY: '  pk-lf-test  ',
      LANGFUSE_BASE_URL: 'https://us.cloud.langfuse.com',
      LANGFUSE_RELEASE: 'v1.2.3',
      NODE_ENV: 'production',
    });
    expect(parsed).toMatchObject({
      secretKey: 'sk-lf-test',
      publicKey: 'pk-lf-test',
      baseUrl: 'https://us.cloud.langfuse.com',
      release: 'v1.2.3',
      environment: 'production',
    });

    const client = createLangfuseClient(parsed);
    expect(client).not.toBeNull();
    expect(typeof client?.prompt.get).toBe('function');
    await client?.shutdown();
  });
});

describe('Langfuse v4 tracing + createPiTraceExtension', () => {
  it('propagates sessionId/tags and exports full OTEL span hierarchy for Pi SDK events', async () => {
    const exporter = new InMemorySpanExporter();
    const handle = initLangfuseTracing({ spanExporter: exporter, release: 'v1.0.0' })!;
    openHandles.push(handle);
    expect(
      (trace.getTracerProvider() as { getDelegate?: () => unknown }).getDelegate?.()
    ).toBe(handle.provider);

    await propagateAttributes({ sessionId: 'sess_trace_1', tags: ['codepilot'] }, () =>
      startActiveObservation(
        'codepilot.agent_run',
        async (trace) => {
          trace.update({ input: { prompt: 'Fix rate limiter' } });
          const piTrace = createPiTraceExtension(trace, {
            defaultModel: 'deepseek-v4.1-flash',
            defaultProvider: 'codepilot',
          });
          const { pi, emit } = createFakePiApi();
          piTrace.extension(pi);

          await emit('context', { messages: [{ role: 'user', content: 'Fix rate limiter' }] });
          await emit('turn_start', { turnIndex: 0 });
          await emit('message_start', { message: { role: 'assistant' } });
          await emit('message_update', { message: { role: 'assistant' } });
          await emit('message_end', {
            message: {
              role: 'assistant',
              model: 'deepseek-v4.1-flash',
              provider: 'codepilot',
              stopReason: 'toolUse',
              content: [
                { type: 'thinking', thinking: 'Check test failures first' },
                { type: 'text', text: 'Running tests.' },
                { type: 'toolCall', id: 'tc_1', name: 'bash', arguments: { command: 'npm test' } },
              ],
              usage: {
                input: 1200,
                output: 150,
                cacheRead: 300,
                reasoning: 40,
                totalTokens: 1650,
                cost: { input: 0.0012, output: 0.0003, total: 0.0015 },
              },
            },
          });
          await emit('tool_execution_start', {
            toolCallId: 'tc_1',
            toolName: 'bash',
            args: { command: 'npm test' },
          });
          piTrace.recordTestRound({
            command: 'npm test',
            exitCode: 1,
            passed: false,
            consecutiveFailures: 5,
            maxConsecutiveFailures: 5,
          });
          piTrace.recordCircuitBreaker({
            command: 'npm test',
            output: '1 failed',
            consecutiveFailures: 5,
            maxConsecutiveFailures: 5,
          });
          await emit('tool_execution_end', {
            toolCallId: 'tc_1',
            toolName: 'bash',
            result: '1 failed',
            isError: true,
          });
          await emit('turn_end', {
            turnIndex: 0,
            message: { role: 'assistant', stopReason: 'toolUse' },
            toolResults: [{ toolCallId: 'tc_1' }],
          });
          await emit('session_before_compact', { reason: 'threshold', branchEntries: [{ id: 'e1' }] });
          await emit('session_compact', {
            reason: 'threshold',
            compactionEntry: { firstKeptEntryId: 'e1', summary: 'sum' },
          });

          piTrace.closeOpenSpans();
          trace.update({ output: { outcome: 'completed' }, level: 'DEFAULT' });
        },
        { asType: 'agent' }
      )
    );

    await handle.flush();

    const spans = exporter.getFinishedSpans();
    const byName = (name: string) => spans.find((s) => s.name === name);

    const agentSpan = byName('codepilot.agent_run');
    const turnSpan = byName('turn-0');
    const genSpan = byName('llm-generation-turn-0');
    const toolSpan = byName('tool:bash');
    const testRoundSpan = byName('test-round');
    const circuitBreakerSpan = byName('circuit-breaker');
    const compactSpan = byName('context-compaction');

    expect(agentSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_TYPE]).toBe('agent');
    expect(agentSpan?.attributes[LangfuseOtelSpanAttributes.TRACE_SESSION_ID]).toBe('sess_trace_1');
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.TRACE_SESSION_ID]).toBe('sess_trace_1');
    expect(turnSpan?.parentSpanContext?.spanId).toBe(agentSpan?.spanContext().spanId);
    expect(genSpan?.parentSpanContext?.spanId).toBe(turnSpan?.spanContext().spanId);
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_MODEL]).toBe('deepseek-v4.1-flash');
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_INPUT]).toContain('Fix rate limiter');
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_COMPLETION_START_TIME]).toBeTruthy();
    expect(toolSpan?.parentSpanContext?.spanId).toBe(turnSpan?.spanContext().spanId);
    expect(toolSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_LEVEL]).toBe('ERROR');
    expect(testRoundSpan?.parentSpanContext?.spanId).toBe(turnSpan?.spanContext().spanId);
    expect(testRoundSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_TYPE]).toBe('event');
    expect(testRoundSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_LEVEL]).toBe('WARNING');
    expect(circuitBreakerSpan?.parentSpanContext?.spanId).toBe(turnSpan?.spanContext().spanId);
    expect(circuitBreakerSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_TYPE]).toBe('event');
    expect(circuitBreakerSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_LEVEL]).toBe('ERROR');
    expect(compactSpan?.parentSpanContext?.spanId).toBe(agentSpan?.spanContext().spanId);
  });

  it('integrates end-to-end with createPiAgentRunner and exports real OTEL spans', async () => {
    const pglite = new PGlite();
    openPgliteInstances.push(pglite);
    const db = new Database({ drizzleDb: drizzle(pglite, { schema }) });
    await db.init();

    const sessions = new SessionRepository(db);
    await sessions.insert({ id: 'sess_e2e_lf', createdAt: 1000, updatedAt: 1000 });
    const contextManager = new ContextManager({
      contextEntryRepo: new ContextEntryRepository(db),
      toolCallRepo: new ToolCallRepository(db),
      db,
    });

    const sandbox: SandboxLike = {
      commandTimeoutMs: 10_000,
      async readFileOrNull() {
        return 'export const x = 1;\n';
      },
      async writeFile() {},
      async exec() {
        return { exitCode: 0, stdout: 'PASS\n', stderr: '', timedOut: false, durationMs: 12 };
      },
    };

    const exporter = new InMemorySpanExporter();
    const handle = initLangfuseTracing({ spanExporter: exporter, release: 'test-rel' })!;
    openHandles.push(handle);

    const streamFn = vi.fn((model) => {
      const finalMessage = {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'All tests pass.' }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 250,
          output: 30,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 280,
          cost: { input: 0.0002, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
        },
        stopReason: 'stop' as const,
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start' as const, partial: { ...finalMessage, content: [] } };
          yield { type: 'text_delta' as const, contentIndex: 0, delta: 'All tests pass.', partial: finalMessage };
          yield { type: 'done' as const, reason: 'stop' as const, message: finalMessage };
        },
        async result() {
          return finalMessage;
        },
      };
    }) as unknown as PiStreamFn;

    const runner = createPiAgentRunner({
      llmApiKey: 'test-key',
      llmBaseUrl: 'http://localhost:9999/v1',
      llmModel: 'test-model',
      streamFn,
    });

    const result = await runner({
      sessionId: 'sess_e2e_lf',
      prompt: 'Check status',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
      traceContext: {
        traceName: 'eval:ts-bugfix-001',
        tags: ['eval', 'codepilot'],
        metadata: {
          experimentRunId: 'run-42',
          taskId: 'ts-bugfix-001',
          contextStrategy: 'baseline',
          toolProfile: 'minimal',
        },
        prompt: { name: 'codepilot-system', version: 2, isFallback: false },
      },
    });

    await handle.flush();

    expect(result.outcome).toBe('completed');
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(
      expect.arrayContaining(['codepilot.agent_run', 'turn-0', 'llm-generation-turn-0'])
    );
    const agentSpan = spans.find((s) => s.name === 'codepilot.agent_run');
    const genSpan = spans.find((s) => s.name === 'llm-generation-turn-0');
    expect(result.traceId).toBe(agentSpan?.spanContext().traceId);
    expect(agentSpan?.attributes[LangfuseOtelSpanAttributes.TRACE_SESSION_ID]).toBe('sess_e2e_lf');
    expect(agentSpan?.attributes[LangfuseOtelSpanAttributes.TRACE_NAME]).toBe('eval:ts-bugfix-001');
    expect(agentSpan?.attributes[LangfuseOtelSpanAttributes.TRACE_TAGS]).toEqual([
      'codepilot',
      'eval',
    ]);
    expect(
      agentSpan?.attributes[`${LangfuseOtelSpanAttributes.TRACE_METADATA}.experimentRunId`]
    ).toBe('"run-42"');
    expect(
      agentSpan?.attributes[`${LangfuseOtelSpanAttributes.TRACE_METADATA}.contextStrategy`]
    ).toBe('"baseline"');
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_INPUT]).toContain(
      'Check status'
    );
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_PROMPT_NAME]).toBe(
      'codepilot-system'
    );
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_PROMPT_VERSION]).toBe(2);

    // When tracing is disabled, traceId is omitted.
    trace.disable();
    setLangfuseTracerProvider(null);
    const untraced = await runner({
      sessionId: 'sess_e2e_lf',
      prompt: 'Check again',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(untraced.outcome).toBe('completed');
    expect(untraced.traceId).toBeUndefined();
  });

  it('records test-round and circuit-breaker events with traceId during a real Pi agent run', async () => {
    const pglite = new PGlite();
    openPgliteInstances.push(pglite);
    const db = new Database({ drizzleDb: drizzle(pglite, { schema }) });
    await db.init();

    const sessions = new SessionRepository(db);
    await sessions.insert({ id: 'sess_cb_lf', createdAt: 1000, updatedAt: 1000 });
    const contextManager = new ContextManager({
      contextEntryRepo: new ContextEntryRepository(db),
      toolCallRepo: new ToolCallRepository(db),
      db,
    });

    const sandbox: SandboxLike = {
      commandTimeoutMs: 10_000,
      async readFileOrNull() {
        return null;
      },
      async writeFile() {},
      async exec() {
        return { exitCode: 1, stdout: '', stderr: 'AssertionError', timedOut: false, durationMs: 15 };
      },
    };

    const exporter = new InMemorySpanExporter();
    const handle = initLangfuseTracing({ spanExporter: exporter })!;
    openHandles.push(handle);

    const streamFn = vi.fn((model) => {
      const toolCallMessage = {
        role: 'assistant' as const,
        content: [
          { type: 'toolCall' as const, id: 'tc_test_1', name: 'bash', arguments: { command: 'npm test' } },
        ],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 100,
          output: 20,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 120,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse' as const,
        timestamp: Date.now(),
      };
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'start' as const, partial: { ...toolCallMessage, content: [] } };
          yield { type: 'done' as const, reason: 'toolUse' as const, message: toolCallMessage };
        },
        async result() {
          return toolCallMessage;
        },
      };
    }) as unknown as PiStreamFn;

    const runner = createPiAgentRunner({
      llmApiKey: 'test-key',
      llmBaseUrl: 'http://localhost:9999/v1',
      llmModel: 'test-model',
      maxConsecutiveTestFailures: 1,
      streamFn,
    });

    const result = await runner({
      sessionId: 'sess_cb_lf',
      prompt: 'Run tests',
      contextManager,
      sandbox,
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await handle.flush();

    expect(result.outcome).toBe('circuit_breaker');
    expect(result.traceId).toBeTruthy();

    const spans = exporter.getFinishedSpans();
    const testRound = spans.find((s) => s.name === 'test-round');
    const cb = spans.find((s) => s.name === 'circuit-breaker');
    expect(testRound?.spanContext().traceId).toBe(result.traceId);
    expect(cb?.spanContext().traceId).toBe(result.traceId);
    expect(cb?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_LEVEL]).toBe('ERROR');
  });
});
