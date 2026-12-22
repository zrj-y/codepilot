import type { createLangfuseClient } from '@codepilot/backend/observability';
import type { BenchmarkTask } from '../benchmark/manifest.js';
import { runBenchmarkTask, type RunTaskOptions, type TaskRunResult } from '../runner/run-task.js';

export type LangfuseClientInstance = NonNullable<ReturnType<typeof createLangfuseClient>>;

export interface RunEvalSuiteOptions {
  datasetName: string;
  runName: string;
  tasks: readonly BenchmarkTask[];
  taskOptions: Omit<RunTaskOptions, 'runName'>;
  concurrency?: number;
  langfuseClient?: LangfuseClientInstance | null;
  runTask?: (task: BenchmarkTask, options: RunTaskOptions) => Promise<TaskRunResult>;
}

export interface EvalSuiteResult {
  results: TaskRunResult[];
  experimentId?: string;
  experimentUrl?: string;
}

function buildScoreEvaluations(output: TaskRunResult) {
  const comment = output.gradingSummary ?? output.errorMessage;
  return [
    { name: 'pass', value: output.pass ? 1 : 0, ...(comment ? { comment } : {}) },
    { name: 'public_pass', value: output.publicPass ? 1 : 0 },
    { name: 'hidden_pass', value: output.hiddenPass ? 1 : 0 },
  ];
}

async function syncTasksToDataset(
  client: LangfuseClientInstance,
  datasetName: string,
  tasks: readonly BenchmarkTask[]
) {
  await client.api.datasets.create({ name: datasetName });
  for (const task of tasks) {
    await client.dataset.createItem({
      id: `${datasetName}:${task.manifest.id}`,
      datasetName,
      input: {
        taskId: task.manifest.id,
        title: task.manifest.title,
        prompt: task.manifest.prompt,
      },
      metadata: {
        language: task.manifest.language,
        category: task.manifest.category,
        difficulty: task.manifest.difficulty,
      },
    });
  }
  return client.dataset.get(datasetName);
}

/**
 * Runs benchmark tasks and, when a Langfuse client is configured, records the run as a
 * Langfuse Dataset Experiment with item-level `pass` / `public_pass` / `hidden_pass` scores.
 */
export async function runEvalSuite(options: RunEvalSuiteOptions): Promise<EvalSuiteResult> {
  const executeTask = options.runTask ?? runBenchmarkTask;
  const fullTaskOptions: RunTaskOptions = {
    ...options.taskOptions,
    runName: options.runName,
  };

  if (!options.langfuseClient) {
    const results: TaskRunResult[] = [];
    for (const task of options.tasks) {
      results.push(await executeTask(task, fullTaskOptions));
    }
    return { results };
  }

  const dataset = await syncTasksToDataset(
    options.langfuseClient,
    options.datasetName,
    options.tasks
  );
  const taskById = new Map(options.tasks.map((t) => [t.manifest.id, t]));
  const items = dataset.items.filter((item) => {
    const id = (item.input as { taskId?: string } | null)?.taskId;
    return typeof id === 'string' && taskById.has(id);
  });

  const results: TaskRunResult[] = [];
  const exp = await options.langfuseClient.experiment.run({
    name: options.datasetName,
    runName: options.runName,
    data: items,
    maxConcurrency: options.concurrency ?? 1,
    metadata: {
      ...(options.taskOptions.model ? { model: options.taskOptions.model } : {}),
      ...(options.taskOptions.langfusePrompt
        ? {
            promptName: options.taskOptions.langfusePrompt.name,
            promptVersion: options.taskOptions.langfusePrompt.version,
          }
        : {}),
    },
    task: async (item) => {
      const taskId = (item.input as { taskId: string }).taskId;
      const result = await executeTask(taskById.get(taskId)!, fullTaskOptions);
      results.push(result);
      return result;
    },
    evaluators: [async ({ output }) => buildScoreEvaluations(output as TaskRunResult)],
  });

  return {
    results,
    experimentId: exp.experimentId,
    experimentUrl: exp.experimentUrl,
  };
}
