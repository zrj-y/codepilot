import type { LangfuseClientInstance } from './sync.js';

export type LangfuseExperimentItem = Awaited<
  ReturnType<LangfuseClientInstance['api']['experiments']['listItems']>
>['data'][number];

export type LangfuseObservation = Awaited<
  ReturnType<LangfuseClientInstance['api']['observations']['getMany']>
>['data'][number];

export interface FetchExperimentItemsOptions {
  runName: string;
  experimentId?: string;
  fromStartTime?: string;
  fields?: string;
}

export interface FetchedExperimentRun {
  experimentId?: string;
  items: LangfuseExperimentItem[];
}

const DEFAULT_LOOKBACK_DAYS = 90;

function defaultFromStartTime(): string {
  return new Date(Date.now() - DEFAULT_LOOKBACK_DAYS * 86_400_000).toISOString();
}

/**
 * Fetches experiment items for a given run from Langfuse via cursor pagination.
 * When multiple experiments share the same `runName`, keeps the most recent experiment
 * and deduplicates re-attempted items by keeping each item's latest attempt.
 */
export async function fetchExperimentItems(
  client: Pick<LangfuseClientInstance, 'api'>,
  options: FetchExperimentItemsOptions
): Promise<FetchedExperimentRun> {
  const fromStartTime = options.fromStartTime ?? defaultFromStartTime();
  const fields = options.fields ?? 'core,io,scores';
  const raw: LangfuseExperimentItem[] = [];

  let cursor: string | undefined;
  do {
    const page = await client.api.experiments.listItems({
      fromStartTime,
      fields,
      limit: 100,
      ...(options.experimentId
        ? { experimentId: options.experimentId }
        : { experimentName: options.runName }),
      ...(cursor ? { cursor } : {}),
    });
    raw.push(...page.data);
    cursor = page.meta.cursor ?? undefined;
  } while (cursor);

  if (raw.length === 0) {
    return { items: [] };
  }

  const targetExperimentId = options.experimentId ?? raw[0].experimentId;
  const seenItemIds = new Set<string>();
  const items: LangfuseExperimentItem[] = [];

  for (const item of raw) {
    if (item.experimentId !== targetExperimentId) continue;
    if (seenItemIds.has(item.experimentItemId)) continue;
    seenItemIds.add(item.experimentItemId);
    items.push(item);
  }

  return { experimentId: targetExperimentId, items };
}

/**
 * Fetches trace observations from Langfuse's real-time observations v2 API.
 */
export async function fetchTraceObservations(
  client: Pick<LangfuseClientInstance, 'api'>,
  traceId: string,
  fields = 'core,basic,metadata'
): Promise<LangfuseObservation[]> {
  const observations: LangfuseObservation[] = [];

  let cursor: string | undefined;
  do {
    const page = await client.api.observations.getMany({
      traceId,
      fields,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    observations.push(...page.data);
    cursor = page.meta.cursor ?? undefined;
  } while (cursor);

  return observations;
}
