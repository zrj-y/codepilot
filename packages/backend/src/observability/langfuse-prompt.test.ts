import { TextPromptClient } from '@langfuse/client';
import {
  LangfuseOtelSpanAttributes,
  propagateAttributes,
  setLangfuseTracerProvider,
  startActiveObservation,
} from '@langfuse/tracing';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace-base';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROMPT_FETCH_TIMEOUT_MS,
  DEFAULT_PROMPT_MAX_RETRIES,
  fetchLangfusePrompt,
} from './langfuse-prompt.js';
import { initLangfuseTracing } from './langfuse.js';

const options = { name: 'codepilot-system', fallback: 'Local default prompt' };

function textPrompt(prompt: string, version: number, isFallback = false) {
  return new TextPromptClient(
    { name: options.name, version, type: 'text', prompt, labels: [], tags: [], config: {} },
    isFallback
  );
}

describe('fetchLangfusePrompt', () => {
  it('returns local text when the client is disabled', async () => {
    expect(await fetchLangfusePrompt(null, options)).toEqual({ text: options.fallback });
  });

  it('skips the request when the name is blank', async () => {
    const get = vi.fn();
    const result = await fetchLangfusePrompt({ prompt: { get } }, { ...options, name: '   ' });
    expect(get).not.toHaveBeenCalled();
    expect(result).toEqual({ text: options.fallback });
  });

  it('resolves the production label to the returned version', async () => {
    const get = vi.fn().mockResolvedValue(textPrompt('Production prompt', 2));
    const result = await fetchLangfusePrompt({ prompt: { get } }, { ...options, label: 'production' });

    expect(get).toHaveBeenCalledWith(options.name, {
      type: 'text',
      label: 'production',
      fetchTimeoutMs: DEFAULT_PROMPT_FETCH_TIMEOUT_MS,
      maxRetries: DEFAULT_PROMPT_MAX_RETRIES,
    });
    expect(result).toEqual({
      text: 'Production prompt',
      langfusePrompt: { name: options.name, version: 2, isFallback: false },
    });
  });

  it('fetches a pinned version and forwards cache, timeout and retry overrides', async () => {
    const get = vi.fn().mockResolvedValue(textPrompt('Pinned prompt', 1));
    const overrides = { version: 1, cacheTtlSeconds: 0, fetchTimeoutMs: 5_000, maxRetries: 0 };
    const result = await fetchLangfusePrompt({ prompt: { get } }, { ...options, ...overrides });

    expect(get).toHaveBeenCalledWith(options.name, { type: 'text', ...overrides });
    expect(result).toEqual({
      text: 'Pinned prompt',
      langfusePrompt: { name: options.name, version: 1, isFallback: false },
    });
  });

  it.each([
    ['request failure', vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))],
    ['chat prompt', vi.fn().mockResolvedValue({ type: 'chat', prompt: [] })],
    ['blank text', vi.fn().mockResolvedValue(textPrompt('  \n\t ', 3))],
    ['SDK fallback', vi.fn().mockResolvedValue(textPrompt('SDK fallback text', 0, true))],
  ] as const)('returns only local text on %s', async (_, get) => {
    const result = await fetchLangfusePrompt({ prompt: { get } }, options);
    expect(result).toStrictEqual({ text: options.fallback });
  });

  it('links the resolved prompt to the generation span', async ({ onTestFinished }) => {
    const exporter = new InMemorySpanExporter();
    const handle = initLangfuseTracing({ spanExporter: exporter })!;
    onTestFinished(async () => {
      setLangfuseTracerProvider(null);
      await handle.shutdown();
    });

    const get = vi.fn().mockResolvedValue(textPrompt('Production prompt', 2));
    const resolved = await fetchLangfusePrompt({ prompt: { get } }, { ...options, label: 'production' });
    await propagateAttributes({ prompt: resolved.langfusePrompt }, () =>
      startActiveObservation(
        'llm-call',
        (gen) => {
          gen.update({ model: 'test-model', output: 'ok' });
        },
        { asType: 'generation' }
      )
    );
    await handle.flush();

    const genSpan = exporter.getFinishedSpans().find((s) => s.name === 'llm-call');
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_PROMPT_NAME]).toBe(options.name);
    expect(genSpan?.attributes[LangfuseOtelSpanAttributes.OBSERVATION_PROMPT_VERSION]).toBe(2);
  });
});
