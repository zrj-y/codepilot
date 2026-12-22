import { LangfuseSpanProcessor } from '@langfuse/otel';
import { setLangfuseTracerProvider } from '@langfuse/tracing';
import { context } from '@opentelemetry/api';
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

export function loadLangfuseConfig(env: NodeJS.ProcessEnv = process.env): LangfuseConfig {
  return {
    secretKey: env.LANGFUSE_SECRET_KEY?.trim() || undefined,
    publicKey: env.LANGFUSE_PUBLIC_KEY?.trim() || undefined,
    baseUrl: env.LANGFUSE_BASE_URL?.trim() || DEFAULT_LANGFUSE_BASE_URL,
    environment: env.NODE_ENV?.trim() || 'development',
    release: env.LANGFUSE_RELEASE?.trim() || undefined,
  };
}

/**
 * Initializes Langfuse v4 OpenTelemetry tracing when credentials (or a custom exporter) are present.
 * Returns `null` when disabled.
 */
export function initLangfuseTracing(config: LangfuseConfig = {}): LangfuseTracingHandle | null {
  const hasKeys = Boolean(config.secretKey && config.publicKey);
  if (!hasKeys && !config.spanExporter) return null;

  if (!contextManagerInstalled) {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    contextManagerInstalled = true;
  }

  const processor = new LangfuseSpanProcessor({
    publicKey: config.publicKey,
    secretKey: config.secretKey,
    baseUrl: config.baseUrl ?? DEFAULT_LANGFUSE_BASE_URL,
    environment: config.environment ?? process.env.NODE_ENV ?? 'development',
    release: config.release,
    exporter: config.spanExporter,
    ...(config.spanExporter ? { exportMode: 'immediate' as const } : {}),
  });

  const provider = new BasicTracerProvider({ spanProcessors: [processor] });
  setLangfuseTracerProvider(provider);

  return {
    provider,
    flush: () => provider.forceFlush(),
    shutdown: () => provider.shutdown(),
  };
}
