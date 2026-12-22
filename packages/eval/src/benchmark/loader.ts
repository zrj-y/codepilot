import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { parseTaskManifest, type BenchmarkTask } from './manifest.js';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.pytest_cache']);

export function getDefaultTasksDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../benchmarks/tasks');
}

export function readDirectoryFiles(rootDir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (dir: string, relPrefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) {
          walk(path.join(dir, entry.name), relPath);
        }
      } else if (entry.isFile()) {
        files[relPath] = readFileSync(path.join(dir, entry.name), 'utf8');
      }
    }
  };

  walk(rootDir, '');
  return files;
}

export function loadBenchmarkTask(taskDir: string): BenchmarkTask {
  const manifest = parseTaskManifest(
    YAML.parse(readFileSync(path.join(taskDir, 'task.yaml'), 'utf8'))
  );

  const dirName = path.basename(taskDir);
  if (manifest.id !== dirName) {
    throw new Error(`Task id "${manifest.id}" must match directory name "${dirName}".`);
  }

  const repoFiles = readDirectoryFiles(path.join(taskDir, 'repo'));
  const gradingFiles = readDirectoryFiles(path.join(taskDir, 'grading'));
  const solutionPatch = readFileSync(path.join(taskDir, 'solution.patch'), 'utf8');

  if (Object.keys(repoFiles).length === 0) {
    throw new Error(`${manifest.id}: "repo/" must not be empty.`);
  }
  if (Object.keys(gradingFiles).length === 0) {
    throw new Error(`${manifest.id}: "grading/" must not be empty.`);
  }
  if (!solutionPatch.trim()) {
    throw new Error(`${manifest.id}: "solution.patch" must not be empty.`);
  }

  return { manifest, taskDir, repoFiles, gradingFiles, solutionPatch };
}

export function loadBenchmarkTasks(tasksRoot: string, filterIds?: string[]): BenchmarkTask[] {
  const names = filterIds?.length
    ? filterIds
    : readdirSync(tasksRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

  return names.map((name) => loadBenchmarkTask(path.join(tasksRoot, name)));
}
