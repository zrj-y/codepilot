import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import dotenv from 'dotenv';
import { getDefaultTasksDir, loadBenchmarkTasks } from './benchmark/loader.js';
import {
  validateBenchmarkTasks,
  type ValidateBenchmarkOptions,
} from './benchmark/validator.js';

export const EVAL_COMMANDS = ['validate', 'run', 'attribute', 'gate'] as const;
export type EvalCommand = (typeof EVAL_COMMANDS)[number];

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface RunCliOptions {
  io?: CliIo;
  validateOptions?: ValidateBenchmarkOptions;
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
  '  run        Execute an experiment matrix and grade hidden tests',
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
