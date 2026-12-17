import { spawn, type ChildProcess } from 'node:child_process';
import http, { type Server } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ENTRY = path.resolve(__dirname, '../dist/index.js');

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://codepilot:codepilot@127.0.0.1:5432/codepilot';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT ?? 18_100);
const BASE_URL = `http://127.0.0.1:${BACKEND_PORT}`;
const INTERRUPTED_TEXT = '[Tool execution was interrupted]';

interface OpenAiToolCallSpec {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

interface MockTurnScript {
  text?: string;
  toolCalls?: OpenAiToolCallSpec[];
}

interface RecordedLlmRequest {
  messages: Array<Record<string, unknown>>;
}

/**
 * Minimal standard OpenAI `/v1/chat/completions` SSE mock server (~45 lines).
 * No Pi SDK internals are mocked — the real backend talks to this over HTTP.
 */
async function startMockOpenAiServer() {
  let scriptQueue: MockTurnScript[] = [];
  const recorded: RecordedLlmRequest[] = [];

  const server: Server = http.createServer((req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RecordedLlmRequest;
      recorded.push(body);

      const next = scriptQueue.shift() ?? { text: 'OK' };
      const id = `chatcmpl_${Date.now()}`;
      const model = 'gpt-4o';

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });

      const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        const frame = {
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
      };

      sendChunk({ role: 'assistant' });
      if (next.text) {
        sendChunk({ content: next.text });
      }
      if (next.toolCalls?.length) {
        next.toolCalls.forEach((tc, index) => {
          sendChunk({
            tool_calls: [
              {
                index,
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              },
            ],
          });
        });
        sendChunk({}, 'tool_calls');
      } else {
        sendChunk({}, 'stop');
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    recorded,
    setScripts(scripts: MockTurnScript[]) {
      scriptQueue = [...scripts];
    },
    clearRecorded() {
      recorded.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Spawns the real compiled backend process (`node dist/index.js`) and waits for `/health`.
 */
async function startBackendProcess(llmBaseUrl: string): Promise<ChildProcess> {
  const proc = spawn(process.execPath, [BACKEND_ENTRY], {
    env: {
      ...process.env,
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: String(BACKEND_PORT),
      DATABASE_URL,
      REDIS_URL,
      LLM_BASE_URL: llmBaseUrl,
      LLM_API_KEY: 'e2e-mock-key',
      LLM_MODEL: 'gpt-4o',
      LOG_HTTP: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const logs: string[] = [];
  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Backend exited prematurely (code=${proc.exitCode}):\n${logs.join('')}`);
    }
    try {
      const r = await fetch(`${BASE_URL}/health`);
      if (r.ok) return proc;
    } catch {
      // keep polling until listening
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  proc.kill();
  throw new Error(`Backend did not become healthy in time:\n${logs.join('')}`);
}

async function waitForExit(proc: ChildProcess, timeoutMs = 15_000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for backend exit')), timeoutMs);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
  intervalMs = 100
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function apiJson<T>(urlPath: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${urlPath}: ${text}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

/**
 * Real-process CI/CD E2E suite for multi-tool crash & restart recovery.
 *
 * Prerequisites (real infrastructure, zero fake PG/Redis/Docker):
 *   1. PostgreSQL running at DATABASE_URL
 *   2. Redis running at REDIS_URL
 *   3. Docker Engine running with `codepilot-sandbox:latest` built (`pnpm sandbox:build`)
 *   4. Backend built (`pnpm --filter @codepilot/backend build`)
 *
 * Run:
 *   pnpm test:e2e
 */
describe('Real-process E2E: multi-tool crash recovery (real PG + Redis + Docker)', () => {
  let mockLlm: Awaited<ReturnType<typeof startMockOpenAiServer>>;
  let pg: Pool;
  let redis: Redis;
  let backend: ChildProcess | null = null;
  const createdSessions: string[] = [];

  beforeAll(async () => {
    mockLlm = await startMockOpenAiServer();
    pg = new Pool({ connectionString: DATABASE_URL });
    redis = new Redis(REDIS_URL);

    // Fail fast with a clear message if real PG / Redis are unavailable
    await pg.query('SELECT 1');
    await redis.ping();
    backend = await startBackendProcess(mockLlm.baseUrl);
  });

  afterAll(async () => {
    // Best-effort destroy created sandboxes if backend is up
    if (backend && backend.exitCode === null) {
      for (const sid of createdSessions) {
        await fetch(`${BASE_URL}/api/sessions/${sid}`, { method: 'DELETE' }).catch(() => {});
      }
      backend.kill();
      await waitForExit(backend).catch(() => {});
    }
    await mockLlm?.close();
    await redis?.quit();
    await pg?.end();
  });

  it('SIGKILL mid-batch after edit finishes: keeps file + edit result, marks bash interrupted, and resumes on restart without re-running tools', async () => {
    mockLlm.clearRecorded();
    mockLlm.setScripts([
      {
        toolCalls: [
          {
            id: 'tc_e2e_edit',
            name: 'edit',
            arguments: { path: 'app.ts', oldText: 'version = 1', newText: 'version = 2' },
          },
          {
            id: 'tc_e2e_bash',
            name: 'bash',
            arguments: { command: 'sleep 20 && echo done' },
          },
        ],
      },
    ]);

    const { sessionId } = await apiJson<{ sessionId: string }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ files: { 'app.ts': 'export const version = 1;\n' } }),
    });
    createdSessions.push(sessionId);

    await apiJson(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Edit app.ts and run slow bash command' }),
    });

    // Wait until real PG shows `edit` is already `completed` while `bash` is still `running`
    await pollUntil(async () => {
      const { rows } = await pg.query(
        'SELECT tool_call_id, status FROM tool_calls WHERE session_id = $1',
        [sessionId]
      );
      const editRow = rows.find((r) => r.tool_call_id === 'tc_e2e_edit');
      const bashRow = rows.find((r) => r.tool_call_id === 'tc_e2e_bash');
      return editRow?.status === 'completed' && bashRow?.status === 'running';
    });

    // Hard-kill the real backend process mid-batch
    backend!.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    await waitForExit(backend!);

    // Verify orphaned RUNNING state in real PG right after crash
    const crashedTasks = await pg.query('SELECT status FROM tasks WHERE session_id = $1', [sessionId]);
    expect(crashedTasks.rows[0]?.status).toBe('RUNNING');

    // Restart real backend process & clear dead worker's Redis lock to avoid waiting 30s TTL
    backend = await startBackendProcess(mockLlm.baseUrl);
    await redis.del(`codepilot:session:${sessionId}:lock`);

    // Send next turn to restarted backend
    mockLlm.setScripts([{ text: 'I see edit succeeded and bash was interrupted.' }]);
    await apiJson(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Continue and report status' }),
    });

    // Wait for the new task to complete
    await pollUntil(async () => {
      const { rows } = await pg.query(
        'SELECT status FROM tasks WHERE session_id = $1 ORDER BY seq ASC',
        [sessionId]
      );
      return rows.length === 2 && rows[0].status === 'FAILED' && rows[1].status === 'COMPLETED';
    });

    // 1. Real PG `tool_calls`: edit stayed `completed`, bash finalized as `error(interrupted)`
    const { rows: toolRows } = await pg.query(
      'SELECT tool_call_id, status, is_error, interrupted, error_message FROM tool_calls WHERE session_id = $1 ORDER BY seq',
      [sessionId]
    );
    expect(toolRows).toEqual([
      expect.objectContaining({ tool_call_id: 'tc_e2e_edit', status: 'completed', interrupted: false }),
      expect.objectContaining({
        tool_call_id: 'tc_e2e_bash',
        status: 'error',
        is_error: true,
        interrupted: true,
        error_message: INTERRUPTED_TEXT,
      }),
    ]);

    // 2. Real Docker container file preserved `version = 2`
    const { files } = await apiJson<{ files: Array<{ path: string; content: string }> }>(
      `/api/sessions/${sessionId}/files`
    );
    expect(files.find((f) => f.path === 'app.ts')?.content).toBe('export const version = 2;\n');

    // 3. Mock OpenAI's 2nd request received paired tool results: edit success + bash interrupted
    expect(mockLlm.recorded).toHaveLength(2);
    const secondReqToolMsgs = mockLlm.recorded[1].messages.filter((m) => m.role === 'tool');
    expect(secondReqToolMsgs).toHaveLength(2);
    expect(secondReqToolMsgs[0]).toMatchObject({ tool_call_id: 'tc_e2e_edit' });
    expect(String(secondReqToolMsgs[0].content)).not.toContain(INTERRUPTED_TEXT);
    expect(secondReqToolMsgs[1]).toMatchObject({
      tool_call_id: 'tc_e2e_bash',
      content: INTERRUPTED_TEXT,
    });
  });

  it('dual-write crash window (real Docker file edited, PG tool_calls stuck in running): repairs to interrupted without re-running edit', async () => {
    mockLlm.clearRecorded();
    mockLlm.setScripts([
      {
        toolCalls: [
          {
            id: 'tc_dw_edit',
            name: 'edit',
            arguments: { path: 'app.ts', oldText: 'version = 1', newText: 'version = 2' },
          },
          {
            id: 'tc_dw_bash',
            name: 'bash',
            arguments: { command: 'sleep 20 && echo done' },
          },
        ],
      },
    ]);

    const { sessionId } = await apiJson<{ sessionId: string }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ files: { 'app.ts': 'export const version = 1;\n' } }),
    });
    createdSessions.push(sessionId);

    await apiJson(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Edit app.ts and sleep' }),
    });

    await pollUntil(async () => {
      const { rows } = await pg.query(
        'SELECT tool_call_id, status FROM tool_calls WHERE session_id = $1',
        [sessionId]
      );
      return rows.find((r) => r.tool_call_id === 'tc_dw_edit')?.status === 'completed';
    });

    // Kill backend right after disk edit, then rewind `tc_dw_edit` back to `running` in PG
    // to deterministically reproduce crashing in the 1ms window before `completeToolCall` committed
    backend!.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    await waitForExit(backend!);

    await pg.query(
      `UPDATE tool_calls
       SET status = 'running', result_content = NULL, result_details = NULL, completed_at = NULL
       WHERE session_id = $1 AND tool_call_id = 'tc_dw_edit'`,
      [sessionId]
    );

    backend = await startBackendProcess(mockLlm.baseUrl);
    await redis.del(`codepilot:session:${sessionId}:lock`);

    // Next turn: model sees interrupted for `tc_dw_edit` and inspects real file via `read`
    mockLlm.setScripts([
      { toolCalls: [{ id: 'tc_dw_read', name: 'read', arguments: { path: 'app.ts' } }] },
      { text: 'Verified app.ts already has version = 2.' },
    ]);

    await apiJson(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: 'Verify state and continue' }),
    });

    await pollUntil(async () => {
      const { rows } = await pg.query(
        'SELECT status FROM tasks WHERE session_id = $1 ORDER BY seq ASC',
        [sessionId]
      );
      return rows.length === 2 && rows[0].status === 'FAILED' && rows[1].status === 'COMPLETED';
    });

    // 1. Model saw `[Tool execution was interrupted]` for `tc_dw_edit` (no 400, no auto-re-edit)
    const turn2ToolMsgs = mockLlm.recorded[1].messages.filter((m) => m.role === 'tool');
    expect(turn2ToolMsgs).toContainEqual(
      expect.objectContaining({ tool_call_id: 'tc_dw_edit', content: INTERRUPTED_TEXT })
    );

    // 2. Subsequent `read` tool saw the real Docker file already contained `version = 2`
    const turn3ToolMsgs = mockLlm.recorded[2].messages.filter((m) => m.role === 'tool');
    const readMsg = turn3ToolMsgs.find((m) => m.tool_call_id === 'tc_dw_read');
    expect(String(readMsg?.content)).toContain('version = 2');
  });

  it.skipIf(process.platform === 'win32')(
    'SIGTERM graceful restart: immediately marks unfinished bash interrupted & task FAILED without waiting for lock TTL',
    async () => {
      mockLlm.clearRecorded();
      mockLlm.setScripts([
        {
          toolCalls: [
            {
              id: 'tc_sigterm_edit',
              name: 'edit',
              arguments: { path: 'app.ts', oldText: 'version = 1', newText: 'version = 2' },
            },
            {
              id: 'tc_sigterm_bash',
              name: 'bash',
              arguments: { command: 'sleep 20 && echo done' },
            },
          ],
        },
      ]);

      const { sessionId } = await apiJson<{ sessionId: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ files: { 'app.ts': 'export const version = 1;\n' } }),
      });
      createdSessions.push(sessionId);

      await apiJson(`/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content: 'Edit and sleep' }),
      });

      await pollUntil(async () => {
        const { rows } = await pg.query(
          'SELECT tool_call_id, status FROM tool_calls WHERE session_id = $1',
          [sessionId]
        );
        return (
          rows.find((r) => r.tool_call_id === 'tc_sigterm_edit')?.status === 'completed' &&
          rows.find((r) => r.tool_call_id === 'tc_sigterm_bash')?.status === 'running'
        );
      });

      backend!.kill('SIGTERM');
      await waitForExit(backend!);

      // Even before restarting or touching Redis lock, PG already finalized cleanly
      const { rows: tasks } = await pg.query('SELECT status FROM tasks WHERE session_id = $1', [
        sessionId,
      ]);
      expect(tasks[0]?.status).toBe('FAILED');

      const { rows: calls } = await pg.query(
        'SELECT tool_call_id, status, interrupted FROM tool_calls WHERE session_id = $1 ORDER BY seq',
        [sessionId]
      );
      expect(calls).toEqual([
        expect.objectContaining({ tool_call_id: 'tc_sigterm_edit', status: 'completed', interrupted: false }),
        expect.objectContaining({ tool_call_id: 'tc_sigterm_bash', status: 'error', interrupted: true }),
      ]);

      backend = await startBackendProcess(mockLlm.baseUrl);
    }
  );
});
