import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const EVAL_COMMANDS = ['validate', 'run', 'attribute', 'gate'] as const;
export type EvalCommand = (typeof EVAL_COMMANDS)[number];

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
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
  '  run        Execute an experiment matrix and grade hidden tests',
  '  attribute  Classify failures from a Langfuse experiment run',
  '  gate       Compare baseline vs candidate runs against release thresholds',
].join('\n');

function isEvalCommand(value: string): value is EvalCommand {
  return (EVAL_COMMANDS as readonly string[]).includes(value);
}

export async function runCli(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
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

  io.stderr(`Command "${command}" is not implemented yet.`);
  return 1;
}

function loadRootEnv(): void {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  dotenv.config({ path: path.resolve(currentDir, '../../../.env') });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const left = realpathSync(path.resolve(entry));
    const right = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? left.toLowerCase() === right.toLowerCase()
      : left === right;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  loadRootEnv();
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
