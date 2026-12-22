import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_SYSTEM_PROMPT } from '@codepilot/backend/context';
import {
  createLangfuseClient,
  initLangfuseTracing,
  loadLangfuseConfig,
} from '@codepilot/backend/observability';
import { fetchLangfusePrompt } from '@codepilot/backend/observability/prompt';
import dotenv from 'dotenv';
import { getDefaultTasksDir, loadBenchmarkTasks } from './benchmark/loader.js';
import {
  validateBenchmarkTasks,
  type ValidateBenchmarkOptions,
} from './benchmark/validator.js';
import { runEvalSuite, type EvalSuiteResult, type RunEvalSuiteOptions } from './langfuse/sync.js';

export const EVAL_COMMANDS = ['validate', 'run', 'attribute', 'gate'] as const;
export type EvalCommand = (typeof EVAL_COMMANDS)[number];

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface RunCliOptions {
  io?: CliIo;
  validateOptions?: ValidateBenchmarkOptions;
  runSuite?: (options: RunEvalSuiteOptions) => Promise<EvalSuiteResult>;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
};

const HELP_TEXT = [
  'Usage: codepilot-eval <command> [options]',
  '',
  'Commands:',
  '  validate   Validate benchmark tasks (offline FAIL -> solution.patch PASS)',
  '             Options: --dir <tasksDir>  --task <taskId> (repeatable)',
  '  run        Run tasks in offline sandboxes, grade hidden tests, and record in Langfuse',
  '             Options: --run-name <name> [--dataset codepilot-bench] [--dir <tasksDir>]',
  '                      [--task <taskId>] [--model <id>] [--concurrency <n>]',
  '                      [--prompt-name <name> (--prompt-version <n> | --prompt-label <l>)]',
  '  attribute  Classify failures from a Langfuse experiment run',
  '  gate       Compare baseline vs candidate runs against release thresholds',
].join('\n');

function isEvalCommand(value: string): value is EvalCommand {
  return (EVAL_COMMANDS as readonly string[]).includes(value);
}

async function runValidateCommand(
  args: string[],
  io: CliIo,
  validateOptions?: ValidateBenchmarkOptions
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      dir: { type: 'string' },
      task: { type: 'string', multiple: true },
    },
    strict: true,
  });

  const tasksDir = values.dir ? path.resolve(values.dir) : getDefaultTasksDir();
  const tasks = loadBenchmarkTasks(tasksDir, values.task);
  if (tasks.length === 0) {
    io.stderr(`No benchmark tasks found in "${tasksDir}".`);
    return 1;
  }

  const results = await validateBenchmarkTasks(tasks, validateOptions);
  let passed = 0;
  for (const res of results) {
    if (res.valid) {
      passed += 1;
      io.stdout(`[PASS] ${res.taskId} (${res.durationMs}ms)`);
    } else {
      io.stderr(`[FAIL] ${res.taskId} (${res.failureStage}): ${res.message ?? ''}`);
    }
  }
  io.stdout(`Validated ${passed}/${results.length} benchmark tasks.`);
  return passed === results.length ? 0 : 1;
}

async function runEvalCommand(
  args: string[],
  io: CliIo,
  runSuiteImpl?: (options: RunEvalSuiteOptions) => Promise<EvalSuiteResult>
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      'run-name': { type: 'string' },
      dataset: { type: 'string' },
      dir: { type: 'string' },
      task: { type: 'string', multiple: true },
      model: { type: 'string' },
      concurrency: { type: 'string' },
      'prompt-name': { type: 'string' },
      'prompt-version': { type: 'string' },
      'prompt-label': { type: 'string' },
    },
    strict: true,
  });

  const runName = values['run-name']?.trim();
  if (!runName) {
    io.stderr('Missing required option: --run-name <name>');
    return 1;
  }

  const tasksDir = values.dir ? path.resolve(values.dir) : getDefaultTasksDir();
  const tasks = loadBenchmarkTasks(tasksDir, values.task);
  if (tasks.length === 0) {
    io.stderr(`No benchmark tasks found in "${tasksDir}".`);
    return 1;
  }

  const lfConfig = loadLangfuseConfig();
  const tracing = runSuiteImpl ? null : initLangfuseTracing(lfConfig);
  const lfClient = runSuiteImpl ? null : createLangfuseClient(lfConfig);

  try {
    let systemPromptOverride: string | undefined;
    let langfusePrompt: RunEvalSuiteOptions['taskOptions']['langfusePrompt'];

    if (values['prompt-name']) {
      const promptVersion = values['prompt-version']
        ? Number(values['prompt-version'])
        : undefined;
      const selector =
        promptVersion !== undefined
          ? { version: promptVersion }
          : { label: values['prompt-label'] };
      const resolved = await fetchLangfusePrompt(lfClient, {
        name: values['prompt-name'],
        fallback: DEFAULT_SYSTEM_PROMPT,
        ...selector,
      });
      systemPromptOverride = resolved.text;
      langfusePrompt = resolved.langfusePrompt;
    }

    const executeSuite = runSuiteImpl ?? runEvalSuite;
    const suite = await executeSuite({
      datasetName: values.dataset?.trim() || 'codepilot-bench',
      runName,
      tasks,
      concurrency: values.concurrency ? Number(values.concurrency) : 1,
      langfuseClient: lfClient,
      taskOptions: {
        ...(values.model ? { model: values.model } : {}),
        ...(systemPromptOverride ? { systemPromptOverride } : {}),
        ...(langfusePrompt ? { langfusePrompt } : {}),
      },
    });

    let passed = 0;
    for (const r of suite.results) {
      if (r.pass) passed += 1;
      const status = r.pass ? 'PASS' : 'FAIL';
      const parts = [
        r.errorMessage ? `error=${r.errorMessage}` : '',
        !r.pass && r.gradingSummary ? r.gradingSummary : '',
      ].filter(Boolean);
      const detail = parts.length > 0 ? ` | ${parts.join(' | ')}` : '';
      io.stdout(
        `[${status}] ${r.taskId} (outcome=${r.outcome}, public=${r.publicPass ? 1 : 0}, hidden=${r.hiddenPass ? 1 : 0}, ${r.durationMs}ms)${detail}`
      );
    }

    io.stdout(`Run "${runName}": ${passed}/${suite.results.length} passed.`);
    if (suite.experimentUrl) {
      io.stdout(`Langfuse Experiment: ${suite.experimentUrl}`);
    }
    return 0;
  } finally {
    await lfClient?.shutdown().catch(() => {});
    await tracing?.shutdown().catch(() => {});
  }
}

export async function runCli(argv: string[], options: RunCliOptions = {}): Promise<number> {
  const io = options.io ?? DEFAULT_IO;
  const [command, ...rest] = argv;

  if (!command || command === '-h' || command === '--help') {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (!isEvalCommand(command)) {
    io.stderr(`Unknown command "${command}". Run with --help to see available commands.`);
    return 1;
  }

  if (rest.includes('-h') || rest.includes('--help')) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  if (command === 'validate') {
    try {
      return await runValidateCommand(rest, io, options.validateOptions);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  if (command === 'run') {
    try {
      return await runEvalCommand(rest, io, options.runSuite);
    } catch (err) {
      io.stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
  }

  io.stderr(`Command "${command}" is not implemented yet.`);
  return 1;
}

function loadRootEnv(): void {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  dotenv.config({ path: path.resolve(currentDir, '../../../.env') });
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  const left = path.resolve(process.argv[1]);
  const right = fileURLToPath(import.meta.url);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

if (isMainModule()) {
  loadRootEnv();
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
