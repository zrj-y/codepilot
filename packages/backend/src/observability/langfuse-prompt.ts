import type { LangfuseClient } from '@langfuse/client';
import type { PropagatedPromptInput } from '@langfuse/tracing';

export const DEFAULT_PROMPT_FETCH_TIMEOUT_MS = 3_000;
export const DEFAULT_PROMPT_MAX_RETRIES = 1;

export type PromptSelector =
  | { version?: number; label?: never }
  | { version?: never; label?: string };

export type FetchLangfusePromptOptions = PromptSelector & {
  name: string;
  fallback: string;
  cacheTtlSeconds?: number;
  fetchTimeoutMs?: number;
  maxRetries?: number;
};

export interface ResolvedPrompt {
  text: string;
  /** Present only when fetched from Langfuse; omit on fallback so fallback prompts are never linked. */
  langfusePrompt?: PropagatedPromptInput;
}

/**
 * Fetches a static text prompt from Langfuse Prompt Registry by `name` + `version` or `label`.
 * Falls back to `options.fallback` (without `langfusePrompt`) when disabled, unreachable, or invalid.
 */
export async function fetchLangfusePrompt(
  client: { prompt: Pick<LangfuseClient['prompt'], 'get'> } | null | undefined,
  options: FetchLangfusePromptOptions
): Promise<ResolvedPrompt> {
  const {
    name,
    fallback,
    fetchTimeoutMs = DEFAULT_PROMPT_FETCH_TIMEOUT_MS,
    maxRetries = DEFAULT_PROMPT_MAX_RETRIES,
    ...selector
  } = options;

  const trimmedName = name.trim();
  if (!client || !trimmedName) return { text: fallback };

  const prompt = await client.prompt
    .get(trimmedName, {
      type: 'text',
      fetchTimeoutMs,
      maxRetries,
      ...selector,
    })
    .catch(() => null);

  if (prompt?.type !== 'text' || prompt.isFallback || !prompt.prompt.trim()) {
    return { text: fallback };
  }

  return {
    text: prompt.prompt,
    langfusePrompt: {
      name: prompt.name,
      version: prompt.version,
      isFallback: false,
    },
  };
}
