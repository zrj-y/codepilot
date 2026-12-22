export const TASK_LANGUAGES = ['typescript', 'python'] as const;
export const TASK_CATEGORIES = ['bugfix', 'feature', 'refactor', 'debug'] as const;
export const TASK_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;

export type TaskLanguage = (typeof TASK_LANGUAGES)[number];
export type TaskCategory = (typeof TASK_CATEGORIES)[number];
export type TaskDifficulty = (typeof TASK_DIFFICULTIES)[number];

export interface BenchmarkTaskManifest {
  id: string;
  title: string;
  language: TaskLanguage;
  category: TaskCategory;
  difficulty: TaskDifficulty;
  timeoutSec: number;
  maxTurns: number;
  prompt: string;
  publicTestCmd: string;
  hiddenTestCmd: string;
}

export interface BenchmarkTask {
  manifest: BenchmarkTaskManifest;
  taskDir: string;
  repoFiles: Record<string, string>;
  hiddenTestFiles: Record<string, string>;
  solutionPatch: string;
}

const DEFAULT_TIMEOUT_SEC = 180;
const DEFAULT_MAX_TURNS = 15;

function requireString(obj: Record<string, unknown>, field: string): string {
  const val = obj[field];
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Invalid task.yaml: "${field}" must be a non-empty string.`);
  }
  return val.trim();
}

function requireEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  allowed: readonly T[]
): T {
  const val = requireString(obj, field);
  if (!(allowed as readonly string[]).includes(val)) {
    throw new Error(`Invalid task.yaml: "${field}" must be one of [${allowed.join(', ')}].`);
  }
  return val as T;
}

function optionalPositiveInt(obj: Record<string, unknown>, field: string, fallback: number): number {
  const val = obj[field];
  if (val === undefined) return fallback;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 1) {
    throw new Error(`Invalid task.yaml: "${field}" must be a positive integer.`);
  }
  return val;
}

export function parseTaskManifest(raw: unknown): BenchmarkTaskManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid task.yaml: expected a YAML object.');
  }
  const obj = raw as Record<string, unknown>;

  return {
    id: requireString(obj, 'id'),
    title: requireString(obj, 'title'),
    language: requireEnum(obj, 'language', TASK_LANGUAGES),
    category: requireEnum(obj, 'category', TASK_CATEGORIES),
    difficulty: requireEnum(obj, 'difficulty', TASK_DIFFICULTIES),
    timeoutSec: optionalPositiveInt(obj, 'timeoutSec', DEFAULT_TIMEOUT_SEC),
    maxTurns: optionalPositiveInt(obj, 'maxTurns', DEFAULT_MAX_TURNS),
    prompt: requireString(obj, 'prompt'),
    publicTestCmd: requireString(obj, 'publicTestCmd'),
    hiddenTestCmd: requireString(obj, 'hiddenTestCmd'),
  };
}
