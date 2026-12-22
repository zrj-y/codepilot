import { describe, expect, it } from 'vitest';
import { EVAL_COMMANDS, runCli } from './cli.js';

function createBufferIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

describe('@codepilot/eval CLI', () => {
  it('prints usage help on empty args or --help', async () => {
    const empty = createBufferIo();
    expect(await runCli([], empty.io)).toBe(0);
    expect(empty.out.join('\n')).toContain('Usage: codepilot-eval');

    const help = createBufferIo();
    expect(await runCli(['--help'], help.io)).toBe(0);
    expect(help.out.join('\n')).toContain('validate');
    expect(help.out.join('\n')).toContain('gate');
  });

  it('rejects unknown commands with exit code 1', async () => {
    const buf = createBufferIo();
    expect(await runCli(['nonexistent'], buf.io)).toBe(1);
    expect(buf.err.join('\n')).toContain('Unknown command "nonexistent"');
  });

  it('recognizes all declared subcommands', async () => {
    for (const cmd of EVAL_COMMANDS) {
      const buf = createBufferIo();
      expect(await runCli([cmd], buf.io)).toBe(1);
      expect(buf.err.join('\n')).toContain(`Command "${cmd}" is not implemented yet.`);
    }
  });
});
