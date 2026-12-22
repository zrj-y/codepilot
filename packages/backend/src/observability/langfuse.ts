import { LangfuseClient } from '@langfuse/client';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import { setLangfuseTracerProvider } from '@langfuse/tracing';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { BasicTracerProvider, type SpanExporter } from '@opentelemetry/sdk-trace-base';

export const DEFAULT_LANGFUSE_BASE_URL = 'https://us.cloud.langfuse.com';

export interface LangfuseConfig {
  secretKey?: string;
  publicKey?: string;
  baseUrl?: string;
  environment?: string;
  release?: string;
  /** Optional custom OTEL SpanExporter (e.g. InMemorySpanExporter in tests). */
  spanExporter?: SpanExporter;
}

export interface LangfuseTracingHandle {
  readonly provider: BasicTracerProvider;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

let contextManagerInstalled = false;

function normalizeLangfuseConfig(config: LangfuseConfig, defaultEnvironment?: string): LangfuseConfig {
  return {
    secretKey: config.secretKey?.trim() || undefined,
    publicKey: config.publicKey?.trim() || undefined,
    baseUrl: config.baseUrl?.trim() || DEFAULT_LANGFUSE_BASE_URL,
    environment: config.environment?.trim() || defaultEnvironment?.trim() || 'development',
    release: config.release?.trim() || undefined,
    spanExporter: config.spanExporter,
  };
}

export function loadLangfuseConfig(env: NodeJS.ProcessEnv = process.env): LangfuseConfig {
  return normalizeLangfuseConfig({
    secretKey: env.LANGFUSE_SECRET_KEY,
    publicKey: env.LANGFUSE_PUBLIC_KEY,
    baseUrl: env.LANGFUSE_BASE_URL,
    environment: env.NODE_ENV,
    release: env.LANGFUSE_RELEASE,
  });
}

/**
 * Creates a Langfuse API client when credentials are present; returns `null` when disabled.
 */
export function createLangfuseClient(config: LangfuseConfig = {}): LangfuseClient | null {
  const { secretKey, publicKey, baseUrl } = normalizeLangfuseConfig(config);
  if (!secretKey || !publicKey) return null;

  return new LangfuseClient({ secretKey, publicKey, baseUrl });
}

/**
 * Initializes Langfuse v4 OpenTelemetry tracing when credentials (or a custom exporter) are present.
 * Returns `null` when disabled.
 */
export function initLangfuseTracing(config: LangfuseConfig = {}): LangfuseTracingHandle | null {
  const { secretKey, publicKey, baseUrl, environment, release, spanExporter } =
    normalizeLangfuseConfig(config, process.env.NODE_ENV);
  if (!(secretKey && publicKey) && !spanExporter) return null;

  if (!contextManagerInstalled) {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    contextManagerInstalled = true;
  }

  const processor = new LangfuseSpanProcessor({
    publicKey,
    secretKey,
    baseUrl,
    environment,
    release,
    exporter: spanExporter,
    ...(spanExporter ? { exportMode: 'immediate' as const } : {}),
  });

  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  trace.setGlobalTracerProvider(provider);
  setLangfuseTracerProvider(provider);

  return {
    provider,
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
