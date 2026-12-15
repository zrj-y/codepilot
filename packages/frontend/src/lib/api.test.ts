import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  CodePilotApiClient,
  DEFAULT_API_BASE_URL,
  buildSessionStreamUrl,
  normalizeBaseUrl,
} from './api';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('normalizeBaseUrl & buildSessionStreamUrl', () => {
  it('strips trailing slashes and falls back cleanly', () => {
    expect(normalizeBaseUrl('http://localhost:8000///')).toBe('http://localhost:8000');
    expect(normalizeBaseUrl('   ')).toBe(DEFAULT_API_BASE_URL);
  });

  it('builds stream URLs with optional lastEventId and URI encoding', () => {
    expect(buildSessionStreamUrl('sess_1', 0, 'http://api.local:8000/')).toBe(
      'http://api.local:8000/api/sessions/sess_1/stream'
    );
    expect(buildSessionStreamUrl('sess/a b', 42, 'http://api.local:8000')).toBe(
      'http://api.local:8000/api/sessions/sess%2Fa%20b/stream?lastEventId=42'
    );
  });
});

describe('CodePilotApiClient', () => {
  it('calls session, message, approval, circuit-breaker, files, delete, and health endpoints', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, init });

      if (url.endsWith('/health')) {
        return jsonResponse({ status: 'ok', timestamp: 1 });
      }
      if (url.endsWith('/api/sessions') && init?.method === 'POST') {
        return jsonResponse({ sessionId: 'sess_1', sandboxId: 'ctr_1', status: 'READY' }, 201);
      }
      if (url.includes('/api/sessions?limit=20')) {
        return jsonResponse({ sessions: [] });
      }
      if (url.endsWith('/api/sessions/sess_1') && init?.method === 'GET') {
        return jsonResponse({
          session: {
            id: 'sess_1',
            sandboxId: 'ctr_1',
            status: 'READY',
            activeTaskId: null,
            repoUrl: null,
            createdAt: 1,
            updatedAt: 1,
          },
          activeSandbox: null,
          activeTask: null,
          waitingNodes: [],
          pendingApprovals: [],
          messages: [],
          tasks: [],
        });
      }
      if (url.endsWith('/api/sessions/sess_1/messages')) {
        return jsonResponse({ messageId: 'msg_1', taskId: 'task_1', accepted: true }, 202);
      }
      if (url.endsWith('/api/sessions/sess_1/approvals/appr_1')) {
        return jsonResponse({ success: true, status: 'RUNNING', taskId: 'task_1' });
      }
      if (url.endsWith('/api/sessions/sess_1/circuit-breakers/cb_1')) {
        return jsonResponse({ success: true, status: 'CANCELLED', taskId: 'task_1' });
      }
      if (url.endsWith('/api/sessions/sess_1/files')) {
        return jsonResponse({ sessionId: 'sess_1', files: [] });
      }
      if (url.endsWith('/api/sessions/sess_1') && init?.method === 'DELETE') {
        return jsonResponse({ success: true, status: 'DESTROYED', alreadyDestroyed: false });
      }
      return jsonResponse({ error: 'NotFound', message: 'unexpected' }, 404);
    });

    const client = new CodePilotApiClient({
      baseUrl: 'http://backend.test:8000/',
      fetchImpl: fetchMock,
    });

    expect((await client.health()).status).toBe('ok');
    expect((await client.createSession({ files: { 'a.py': 'x=1' } })).sessionId).toBe('sess_1');
    expect((await client.listSessions(20)).sessions).toEqual([]);
    expect((await client.getSession('sess_1')).session.sandboxId).toBe('ctr_1');
    expect((await client.sendMessage('sess_1', 'Fix tests')).accepted).toBe(true);
    expect(
      (await client.resolveApproval('sess_1', 'appr_1', { decision: 'APPROVE', reason: 'LGTM' }))
        .status
    ).toBe('RUNNING');
    expect(
      (await client.resolveCircuitBreaker('sess_1', 'cb_1', { action: 'ABORT' })).status
    ).toBe('CANCELLED');
    expect((await client.getSessionFiles('sess_1')).files).toEqual([]);
    expect((await client.destroySession('sess_1')).alreadyDestroyed).toBe(false);

    // DELETE without reason omits body & Content-Type header cleanly
    const deleteCall = calls.at(-1)!;
    expect(deleteCall.init?.method).toBe('DELETE');
    expect(deleteCall.init?.body).toBeUndefined();
    expect((deleteCall.init?.headers as Record<string, string>)['Content-Type']).toBeUndefined();
  });

  it('surfaces structured ApiError for 409 conflicts and falls back cleanly on plain-text 502 responses', async () => {
    const fetchMock: typeof fetch = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: 'ApprovalConflictError', message: 'Approval appr_1 already resolved.' },
          409
        )
      )
      .mockResolvedValueOnce(
        new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
      );

    const client = new CodePilotApiClient({
      baseUrl: 'http://backend.test:8000',
      fetchImpl: fetchMock,
    });

    try {
      await client.resolveApproval('sess_1', 'appr_1', { decision: 'APPROVE' });
      expect.unreachable('Should throw ApiError');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.statusCode).toBe(409);
      expect(apiErr.code).toBe('ApprovalConflictError');
      expect(apiErr.isConflict).toBe(true);
      expect(apiErr.isNotFound).toBe(false);
    }

    await expect(client.getSession('sess_1')).rejects.toMatchObject({
      statusCode: 502,
      code: 'HttpError',
      message: 'Bad Gateway',
    });
  });

  it('forwards AbortSignal to fetchImpl', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(controller.signal);
      return jsonResponse({ sessions: [] });
    });

    const client = new CodePilotApiClient({
      baseUrl: 'http://backend.test:8000',
      fetchImpl: fetchMock,
    });
    await client.listSessions(10, { signal: controller.signal });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
