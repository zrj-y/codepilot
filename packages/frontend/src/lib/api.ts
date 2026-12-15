import type {
  CreateSessionRequest,
  CreateSessionResponse,
  DestroySessionResponse,
  GetSessionDetailResponse,
  GetSessionFilesResponse,
  HealthResponse,
  ListSessionsResponse,
  ResolveApprovalRequest,
  ResolveApprovalResponse,
  ResolveCircuitBreakerRequest,
  ResolveCircuitBreakerResponse,
  SendMessageResponse,
} from './types';

export const DEFAULT_API_BASE_URL = 'http://localhost:8000';

export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
  }

  public get isBadRequest(): boolean {
    return this.statusCode === 400;
  }

  public get isNotFound(): boolean {
    return this.statusCode === 404;
  }

  public get isConflict(): boolean {
    return this.statusCode === 409;
  }

  public get isPayloadTooLarge(): boolean {
    return this.statusCode === 413;
  }
}

export function normalizeBaseUrl(rawUrl?: string): string {
  const candidate = (rawUrl ?? process.env.NEXT_PUBLIC_API_URL ?? DEFAULT_API_BASE_URL).trim();
  const effective = candidate.length > 0 ? candidate : DEFAULT_API_BASE_URL;
  return effective.replace(/\/+$/, '');
}

export function buildSessionStreamUrl(
  sessionId: string,
  lastEventId = 0,
  baseUrl?: string
): string {
  const root = normalizeBaseUrl(baseUrl);
  const encodedId = encodeURIComponent(sessionId);
  const query = lastEventId > 0 ? `?lastEventId=${encodeURIComponent(String(lastEventId))}` : '';
  return `${root}/api/sessions/${encodedId}/stream${query}`;
}

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  signal?: AbortSignal;
}

async function parseErrorPayload(
  response: Response
): Promise<{ code: string; message: string }> {
  const fallbackMessage = response.statusText || `HTTP ${response.status}`;
  let rawText = '';
  try {
    rawText = await response.text();
  } catch {
    return { code: 'HttpError', message: fallbackMessage };
  }

  if (!rawText.trim()) {
    return { code: 'HttpError', message: fallbackMessage };
  }

  try {
    const parsed = JSON.parse(rawText) as { error?: unknown; message?: unknown };
    return {
      code: typeof parsed.error === 'string' ? parsed.error : 'HttpError',
      message: typeof parsed.message === 'string' ? parsed.message : rawText,
    };
  } catch {
    return { code: 'HttpError', message: rawText };
  }
}

export class CodePilotApiClient {
  public readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ApiClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  private async request<T>(
    path: string,
    init: {
      method: 'GET' | 'POST' | 'DELETE';
      body?: unknown;
      signal?: AbortSignal;
    }
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const fetchInit: RequestInit = {
      method: init.method,
      headers,
      signal: init.signal,
    };

    if (init.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchInit.body = JSON.stringify(init.body);
    }

    const response = await this.fetchImpl(`${this.baseUrl}${path}`, fetchInit);
    if (!response.ok) {
      const errInfo = await parseErrorPayload(response);
      throw new ApiError(response.status, errInfo.code, errInfo.message);
    }

    return (await response.json()) as T;
  }

  public getStreamUrl(sessionId: string, lastEventId = 0): string {
    return buildSessionStreamUrl(sessionId, lastEventId, this.baseUrl);
  }

  public health(options?: RequestOptions): Promise<HealthResponse> {
    return this.request<HealthResponse>('/health', {
      method: 'GET',
      signal: options?.signal,
    });
  }

  public createSession(
    input: CreateSessionRequest = {},
    options?: RequestOptions
  ): Promise<CreateSessionResponse> {
    return this.request<CreateSessionResponse>('/api/sessions', {
      method: 'POST',
      body: input,
      signal: options?.signal,
    });
  }

  public listSessions(
    limit = 50,
    options?: RequestOptions
  ): Promise<ListSessionsResponse> {
    const query = `?limit=${encodeURIComponent(String(limit))}`;
    return this.request<ListSessionsResponse>(`/api/sessions${query}`, {
      method: 'GET',
      signal: options?.signal,
    });
  }

  public getSession(
    sessionId: string,
    options?: RequestOptions
  ): Promise<GetSessionDetailResponse> {
    return this.request<GetSessionDetailResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        signal: options?.signal,
      }
    );
  }

  public destroySession(
    sessionId: string,
    reason?: string,
    options?: RequestOptions
  ): Promise<DestroySessionResponse> {
    return this.request<DestroySessionResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'DELETE',
        body: reason !== undefined ? { reason } : undefined,
        signal: options?.signal,
      }
    );
  }

  public sendMessage(
    sessionId: string,
    content: string,
    options?: RequestOptions
  ): Promise<SendMessageResponse> {
    return this.request<SendMessageResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: 'POST',
        body: { content },
        signal: options?.signal,
      }
    );
  }

  public resolveApproval(
    sessionId: string,
    approvalId: string,
    body: ResolveApprovalRequest,
    options?: RequestOptions
  ): Promise<ResolveApprovalResponse> {
    return this.request<ResolveApprovalResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      {
        method: 'POST',
        body,
        signal: options?.signal,
      }
    );
  }

  public resolveCircuitBreaker(
    sessionId: string,
    nodeId: string,
    body: ResolveCircuitBreakerRequest,
    options?: RequestOptions
  ): Promise<ResolveCircuitBreakerResponse> {
    return this.request<ResolveCircuitBreakerResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/circuit-breakers/${encodeURIComponent(nodeId)}`,
      {
        method: 'POST',
        body,
        signal: options?.signal,
      }
    );
  }

  public getSessionFiles(
    sessionId: string,
    options?: RequestOptions
  ): Promise<GetSessionFilesResponse> {
    return this.request<GetSessionFilesResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/files`,
      {
        method: 'GET',
        signal: options?.signal,
      }
    );
  }
}

export const apiClient = new CodePilotApiClient();
