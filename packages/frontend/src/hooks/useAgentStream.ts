'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { buildSessionStreamUrl } from '@/lib/api';
import type {
  ApprovalDecision,
  ApprovalRequiredPayload,
  DonePayload,
  FileDiffPayload,
  GetSessionDetailResponse,
  MessageRecord,
  SessionErrorPayload,
  SseEventEnvelope,
  SseEventType,
  TaskNodeRecord,
  TerminalChunkPayload,
  TextDeltaPayload,
  ThoughtDeltaPayload,
  ToolResultPayload,
  ToolStartPayload,
} from '@/lib/types';

export const MAX_TERMINAL_CHUNKS = 2000;
export const DEFAULT_RECONNECT_BASE_MS = 1000;
export const DEFAULT_RECONNECT_MAX_MS = 15_000;
export const DEFAULT_MAX_TEST_FAILURES = 5;

const PERMANENT_HTTP_CLOSE_CODES = new Set([400, 401, 403, 404, 409, 410]);

export type SseConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'error';

export interface ToolCallActivity {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: 'running' | 'success' | 'error';
  output: string;
  durationMs: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface TerminalChunkItem {
  id: string;
  eventId: number | null;
  stream: 'stdout' | 'stderr';
  chunk: string;
  timestamp: number;
}

export interface FileDiffItem {
  filePath: string;
  originalContent: string;
  modifiedContent: string;
  previousContent: string;
  updatedAt: number;
  eventId: number | null;
}

export interface PendingApprovalItem {
  approvalId: string;
  toolName: string;
  commandOrArgs: string;
  riskLevel: 'HIGH';
  reason: string;
  status: 'PENDING' | 'SUBMITTING' | 'APPROVE' | 'REJECT';
  decisionReason?: string;
  timestamp: number;
}

export interface CircuitBreakerItem {
  nodeId: string;
  taskId?: string;
  message: string;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  command: string;
  status: 'WAITING' | 'SUBMITTING' | 'RESOLVED';
}

export interface TestRoundProgress {
  totalRuns: number;
  consecutiveFailures: number;
  maxFailures: number;
  lastPassed: boolean | null;
  lastCommand: string | null;
}

export interface AgentStreamState {
  sessionId: string | null;
  connectionStatus: SseConnectionStatus;
  reconnectAttempt: number;
  lastEventId: number;
  lastActivityAt: number | null;
  isRunning: boolean;
  messages: MessageRecord[];
  liveThought: string;
  liveText: string;
  toolCalls: ToolCallActivity[];
  terminalChunks: TerminalChunkItem[];
  fileDiffs: Record<string, FileDiffItem>;
  latestDiffPath: string | null;
  pendingApprovals: PendingApprovalItem[];
  circuitBreaker: CircuitBreakerItem | null;
  testRounds: TestRoundProgress;
  lastError: string | null;
  lastDoneStatus: string | null;
}

export function createInitialAgentStreamState(
  sessionId: string | null = null
): AgentStreamState {
  return {
    sessionId,
    connectionStatus: sessionId ? 'connecting' : 'idle',
    reconnectAttempt: 0,
    lastEventId: 0,
    lastActivityAt: null,
    isRunning: false,
    messages: [],
    liveThought: '',
    liveText: '',
    toolCalls: [],
    terminalChunks: [],
    fileDiffs: {},
    latestDiffPath: null,
    pendingApprovals: [],
    circuitBreaker: null,
    testRounds: {
      totalRuns: 0,
      consecutiveFailures: 0,
      maxFailures: DEFAULT_MAX_TEST_FAILURES,
      lastPassed: null,
      lastCommand: null,
    },
    lastError: null,
    lastDoneStatus: null,
  };
}

function isLikelyTestBashCommand(command: string): boolean {
  const segments = command.split(/&&|\|\||[;\n|]/);
  for (const rawSeg of segments) {
    const stripped = rawSeg
      .trim()
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '');
    if (!stripped) continue;
    if (
      /^(?:pytest|py\.test|python3?\s+-m\s+(?:pytest|unittest))(?:\s|$)/.test(stripped) ||
      /^(?:(?:npx|pnpm(?:\s+exec)?|yarn|bunx)\s+)?(?:vitest|jest|mocha)(?:\s|$)/.test(stripped) ||
      /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:\s|$)/.test(stripped) ||
      /^(?:node\s+--test|go\s+test|cargo\s+test)(?:\s|$)/.test(stripped)
    ) {
      return true;
    }
  }
  return false;
}

function approvalFromTaskNode(node: TaskNodeRecord): PendingApprovalItem {
  const input = node.input ?? {};
  return {
    approvalId: node.id,
    toolName: typeof input.toolName === 'string' ? input.toolName : 'unknown',
    commandOrArgs: typeof input.commandOrArgs === 'string' ? input.commandOrArgs : '',
    riskLevel: 'HIGH',
    reason: typeof input.reason === 'string' ? input.reason : 'High-risk operation requires approval.',
    status: 'PENDING',
    timestamp: node.createdAt,
  };
}

function circuitBreakerFromTaskNode(node: TaskNodeRecord): CircuitBreakerItem {
  const input = node.input ?? {};
  const consecutiveFailures =
    typeof input.consecutiveFailures === 'number'
      ? input.consecutiveFailures
      : DEFAULT_MAX_TEST_FAILURES;
  const maxConsecutiveFailures =
    typeof input.maxConsecutiveFailures === 'number'
      ? input.maxConsecutiveFailures
      : DEFAULT_MAX_TEST_FAILURES;
  const command = typeof input.command === 'string' ? input.command : '';

  return {
    nodeId: node.id,
    taskId: node.taskId,
    message: `Circuit breaker tripped after ${consecutiveFailures}/${maxConsecutiveFailures} consecutive test failures.`,
    consecutiveFailures,
    maxConsecutiveFailures,
    command,
    status: 'WAITING',
  };
}

/**
 * Hydrates durable PostgreSQL session state (messages, active running status,
 * pending approval nodes, and waiting circuit-breaker nodes) into the stream state.
 */
export function hydrateAgentStreamState(
  state: AgentStreamState,
  detail: GetSessionDetailResponse
): AgentStreamState {
  if (state.sessionId !== null && state.sessionId !== detail.session.id) {
    return state;
  }

  const activeTaskStatus = detail.activeTask?.status ?? null;
  const isRunning = activeTaskStatus === 'RUNNING';

  const hydratedApprovals = detail.pendingApprovals.map(approvalFromTaskNode);
  const existingMap = new Map(state.pendingApprovals.map((item) => [item.approvalId, item]));
  const mergedApprovals: PendingApprovalItem[] = hydratedApprovals.map((item) => {
    const existing = existingMap.get(item.approvalId);
    if (existing && existing.status === 'SUBMITTING') {
      return { ...item, status: 'SUBMITTING' };
    }
    return item;
  });

  const waitingCbNode = detail.waitingNodes.find(
    (node) => node.type === 'CIRCUIT_BREAKER' && node.status === 'WAITING'
  );
  const nextCircuitBreaker: CircuitBreakerItem | null = waitingCbNode
    ? state.circuitBreaker?.nodeId === waitingCbNode.id &&
      state.circuitBreaker.status === 'SUBMITTING'
      ? { ...circuitBreakerFromTaskNode(waitingCbNode), status: 'SUBMITTING' }
      : circuitBreakerFromTaskNode(waitingCbNode)
    : null;

  return {
    ...state,
    sessionId: detail.session.id,
    isRunning,
    messages: detail.messages,
    // Clear finished live streaming buffers once authoritative PG messages are hydrated.
    liveText: isRunning ? state.liveText : '',
    liveThought: isRunning ? state.liveThought : state.liveThought,
    pendingApprovals: mergedApprovals,
    circuitBreaker: nextCircuitBreaker,
    testRounds: nextCircuitBreaker
      ? {
          ...state.testRounds,
          consecutiveFailures: nextCircuitBreaker.consecutiveFailures,
          maxFailures: nextCircuitBreaker.maxConsecutiveFailures,
          lastPassed: false,
          lastCommand: nextCircuitBreaker.command || state.testRounds.lastCommand,
        }
      : state.testRounds,
    connectionStatus:
      detail.session.status === 'DESTROYED' ? 'closed' : state.connectionStatus,
  };
}

/**
 * Pure, idempotent reducer applying one SSE envelope to `AgentStreamState`.
 * Deduplicates events using monotonically increasing `eventId`.
 */
export function applyAgentStreamEvent(
  state: AgentStreamState,
  envelope: SseEventEnvelope
): AgentStreamState {
  if (typeof envelope.eventId === 'number' && envelope.eventId <= state.lastEventId) {
    return state;
  }

  const nextLastEventId =
    typeof envelope.eventId === 'number' && envelope.eventId > state.lastEventId
      ? envelope.eventId
      : state.lastEventId;

  const base: AgentStreamState = {
    ...state,
    lastEventId: nextLastEventId,
    lastActivityAt: envelope.timestamp || Date.now(),
  };

  switch (envelope.type) {
    case 'thought_delta': {
      const payload = envelope.payload as ThoughtDeltaPayload;
      const delta = typeof payload?.delta === 'string' ? payload.delta : '';
      if (!delta) return base;
      return {
        ...base,
        isRunning: true,
        liveThought: base.liveThought + delta,
      };
    }

    case 'text_delta': {
      const payload = envelope.payload as TextDeltaPayload;
      const delta = typeof payload?.delta === 'string' ? payload.delta : '';
      if (!delta) return base;
      return {
        ...base,
        isRunning: true,
        liveText: base.liveText + delta,
      };
    }

    case 'tool_start': {
      const payload = envelope.payload as ToolStartPayload;
      if (!payload?.toolCallId) return base;

      const existingIdx = base.toolCalls.findIndex(
        (item) => item.toolCallId === payload.toolCallId
      );
      const entry: ToolCallActivity = {
        toolCallId: payload.toolCallId,
        toolName: payload.toolName || 'tool',
        args: payload.args ?? {},
        status: 'running',
        output: '',
        durationMs: null,
        startedAt: envelope.timestamp || Date.now(),
        finishedAt: null,
      };

      const nextToolCalls =
        existingIdx >= 0
          ? base.toolCalls.map((item, idx) => (idx === existingIdx ? entry : item))
          : [...base.toolCalls, entry];

      return {
        ...base,
        isRunning: true,
        toolCalls: nextToolCalls,
      };
    }

    case 'tool_result': {
      const payload = envelope.payload as ToolResultPayload;
      if (!payload?.toolCallId) return base;

      const existingIdx = base.toolCalls.findIndex(
        (item) => item.toolCallId === payload.toolCallId
      );
      const matchedCall = existingIdx >= 0 ? base.toolCalls[existingIdx] : undefined;
      const updatedCall: ToolCallActivity = matchedCall
        ? {
            ...matchedCall,
            status: payload.isError ? 'error' : 'success',
            output: typeof payload.output === 'string' ? payload.output : '',
            durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : null,
            finishedAt: envelope.timestamp || Date.now(),
          }
        : {
            toolCallId: payload.toolCallId,
            toolName: payload.toolName || 'tool',
            args: {},
            status: payload.isError ? 'error' : 'success',
            output: typeof payload.output === 'string' ? payload.output : '',
            durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : null,
            startedAt: envelope.timestamp || Date.now(),
            finishedAt: envelope.timestamp || Date.now(),
          };

      const nextToolCalls =
        existingIdx >= 0
          ? base.toolCalls.map((item, idx) => (idx === existingIdx ? updatedCall : item))
          : [...base.toolCalls, updatedCall];

      let nextTestRounds = base.testRounds;
      const commandArg =
        updatedCall.toolName === 'bash' && typeof updatedCall.args.command === 'string'
          ? updatedCall.args.command
          : null;
      if (commandArg && isLikelyTestBashCommand(commandArg)) {
        const passed = !payload.isError;
        nextTestRounds = {
          ...base.testRounds,
          totalRuns: base.testRounds.totalRuns + 1,
          consecutiveFailures: passed ? 0 : base.testRounds.consecutiveFailures + 1,
          lastPassed: passed,
          lastCommand: commandArg,
        };
      }

      return {
        ...base,
        toolCalls: nextToolCalls,
        testRounds: nextTestRounds,
      };
    }

    case 'terminal_chunk': {
      const payload = envelope.payload as TerminalChunkPayload;
      const chunk = typeof payload?.chunk === 'string' ? payload.chunk : '';
      if (!chunk) return base;

      const stream: 'stdout' | 'stderr' = payload.stream === 'stderr' ? 'stderr' : 'stdout';
      const item: TerminalChunkItem = {
        id:
          typeof envelope.eventId === 'number'
            ? `ev_${envelope.eventId}`
            : `chunk_${base.terminalChunks.length}_${envelope.timestamp}`,
        eventId: envelope.eventId,
        stream,
        chunk,
        timestamp: envelope.timestamp || Date.now(),
      };

      const appended = [...base.terminalChunks, item];
      const bounded =
        appended.length > MAX_TERMINAL_CHUNKS
          ? appended.slice(appended.length - MAX_TERMINAL_CHUNKS)
          : appended;

      return {
        ...base,
        terminalChunks: bounded,
      };
    }

    case 'file_diff': {
      const payload = envelope.payload as FileDiffPayload;
      if (!payload?.filePath) return base;

      const existing = base.fileDiffs[payload.filePath];
      const nextDiff: FileDiffItem = {
        filePath: payload.filePath,
        // Preserve initial pre-edit baseline when a file is modified across multiple steps.
        originalContent: existing ? existing.originalContent : (payload.originalContent ?? ''),
        previousContent: payload.originalContent ?? '',
        modifiedContent: payload.modifiedContent ?? '',
        updatedAt: envelope.timestamp || Date.now(),
        eventId: envelope.eventId,
      };

      return {
        ...base,
        fileDiffs: {
          ...base.fileDiffs,
          [payload.filePath]: nextDiff,
        },
        latestDiffPath: payload.filePath,
      };
    }

    case 'approval_required': {
      const payload = envelope.payload as ApprovalRequiredPayload;
      if (!payload?.approvalId) return base;

      const item: PendingApprovalItem = {
        approvalId: payload.approvalId,
        toolName: payload.toolName,
        commandOrArgs: payload.commandOrArgs,
        riskLevel: payload.riskLevel ?? 'HIGH',
        reason: payload.reason,
        status: 'PENDING',
        timestamp: envelope.timestamp || Date.now(),
      };

      const exists = base.pendingApprovals.some((a) => a.approvalId === payload.approvalId);
      const nextApprovals = exists
        ? base.pendingApprovals.map((a) => (a.approvalId === payload.approvalId ? item : a))
        : [...base.pendingApprovals, item];

      return {
        ...base,
        isRunning: false,
        pendingApprovals: nextApprovals,
      };
    }

    case 'session_error': {
      const payload = envelope.payload as SessionErrorPayload;
      const message =
        typeof payload?.message === 'string' && payload.message.trim().length > 0
          ? payload.message
          : 'An unexpected session error occurred.';

      if (payload?.code === 'CIRCUIT_BREAKER' && typeof payload.nodeId === 'string') {
        const consecutiveFailures =
          typeof payload.consecutiveFailures === 'number'
            ? payload.consecutiveFailures
            : DEFAULT_MAX_TEST_FAILURES;
        const maxConsecutiveFailures =
          typeof payload.maxConsecutiveFailures === 'number'
            ? payload.maxConsecutiveFailures
            : DEFAULT_MAX_TEST_FAILURES;

        return {
          ...base,
          isRunning: false,
          lastError: message,
          circuitBreaker: {
            nodeId: payload.nodeId,
            taskId: payload.taskId,
            message,
            consecutiveFailures,
            maxConsecutiveFailures,
            command: typeof payload.command === 'string' ? payload.command : '',
            status: 'WAITING',
          },
          testRounds: {
            ...base.testRounds,
            consecutiveFailures,
            maxFailures: maxConsecutiveFailures,
            lastPassed: false,
            lastCommand:
              typeof payload.command === 'string' ? payload.command : base.testRounds.lastCommand,
          },
        };
      }

      return {
        ...base,
        lastError: message,
      };
    }

    case 'done': {
      const payload = (envelope.payload ?? {}) as DonePayload;
      const status = typeof payload.status === 'string' ? payload.status : 'READY';

      return {
        ...base,
        isRunning: false,
        lastDoneStatus: status,
        connectionStatus: status === 'DESTROYED' ? 'closed' : base.connectionStatus,
      };
    }

    default:
      return base;
  }
}

export function computeReconnectDelayMs(
  attempt: number,
  baseMs = DEFAULT_RECONNECT_BASE_MS,
  maxMs = DEFAULT_RECONNECT_MAX_MS
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  return Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
}

const KNOWN_SSE_TYPES = new Set<SseEventType>([
  'thought_delta',
  'text_delta',
  'tool_start',
  'tool_result',
  'terminal_chunk',
  'file_diff',
  'approval_required',
  'session_error',
  'done',
]);

/**
 * Incremental standards-compliant SSE frame parser supporting chunked UTF-8 reads,
 * `\r\n` / `\n` line endings, comment heartbeats (`:ping`), `id:`, `event:`, and multi-line `data:`.
 */
export function createSseStreamParser(callbacks: {
  onEnvelope: (envelope: SseEventEnvelope) => void;
  onComment?: (comment: string) => void;
}) {
  let buffer = '';
  let currentEvent: string | null = null;
  let currentId: string | null = null;
  let dataLines: string[] = [];

  const dispatchFrame = () => {
    if (dataLines.length === 0) {
      currentEvent = null;
      currentId = null;
      return;
    }

    const rawData = dataLines.join('\n');
    const frameEvent = currentEvent;
    const frameId = currentId;

    currentEvent = null;
    currentId = null;
    dataLines = [];

    try {
      const parsed = JSON.parse(rawData) as Partial<SseEventEnvelope>;
      const type = (parsed.type ?? frameEvent) as SseEventType | undefined;
      if (!type || !KNOWN_SSE_TYPES.has(type)) {
        return;
      }

      let eventId: number | null =
        typeof parsed.eventId === 'number' && Number.isSafeInteger(parsed.eventId)
          ? parsed.eventId
          : null;
      if (eventId === null && frameId !== null && /^\d+$/.test(frameId.trim())) {
        const num = Number(frameId.trim());
        if (Number.isSafeInteger(num)) {
          eventId = num;
        }
      }

      callbacks.onEnvelope({
        eventId,
        sessionId: typeof parsed.sessionId === 'string' ? parsed.sessionId : '',
        timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : Date.now(),
        type,
        payload: (parsed.payload ?? {}) as SseEventEnvelope['payload'],
      });
    } catch {
      // Ignore malformed JSON frames cleanly
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      dispatchFrame();
      return;
    }
    if (line.startsWith(':')) {
      callbacks.onComment?.(line.slice(1).trim());
      return;
    }

    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'event') {
      currentEvent = value;
    } else if (field === 'id') {
      currentId = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  };

  return {
    feed(chunk: string): void {
      buffer += chunk;
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
        newlineIdx = buffer.indexOf('\n');
      }
    },
    flush(): void {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = '';
      }
      dispatchFrame();
    },
  };
}

function readStoredLastEventId(sessionId: string): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.sessionStorage.getItem(`codepilot:lastEventId:${sessionId}`);
    if (raw && /^\d+$/.test(raw)) {
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    }
  } catch {
    // Ignore storage access failures in restricted contexts
  }
  return 0;
}

function writeStoredLastEventId(sessionId: string, eventId: number): void {
  if (typeof window === 'undefined' || eventId <= 0) return;
  try {
    window.sessionStorage.setItem(`codepilot:lastEventId:${sessionId}`, String(eventId));
  } catch {
    // Ignore storage quota / security errors
  }
}

export interface UseAgentStreamOptions {
  sessionId: string | null;
  baseUrl?: string;
  enabled?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onDone?: (payload: DonePayload) => void;
  onFileDiff?: (payload: FileDiffPayload) => void;
  onApprovalRequired?: (payload: ApprovalRequiredPayload) => void;
  onPermanentClose?: (statusCode: number, message: string) => void;
}

export interface UseAgentStreamResult {
  state: AgentStreamState;
  hydrateFromDetail: (detail: GetSessionDetailResponse) => void;
  appendOptimisticUserMessage: (content: string, id?: string) => void;
  beginTurn: () => void;
  markApprovalSubmitting: (approvalId: string) => void;
  markApprovalResolved: (
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string
  ) => void;
  markApprovalError: (approvalId: string, errorMessage?: string) => void;
  markCircuitBreakerSubmitting: (nodeId: string) => void;
  markCircuitBreakerResolved: (nodeId: string, action: 'RESUME' | 'ABORT') => void;
  markCircuitBreakerError: (nodeId: string, errorMessage?: string) => void;
  clearTerminal: () => void;
  clearError: () => void;
  reconnectNow: () => void;
}

/**
 * Manages the multiplexed SSE stream (`GET /api/sessions/:id/stream`) with
 * `Last-Event-ID` incremental catch-up, exponential backoff auto-reconnect,
 * and unified state aggregation for ChatStream, CodeDiffViewer, and TerminalPanel.
 */
export function useAgentStream(options: UseAgentStreamOptions): UseAgentStreamResult {
  const {
    sessionId,
    baseUrl,
    enabled = true,
    reconnectBaseMs = DEFAULT_RECONNECT_BASE_MS,
    reconnectMaxMs = DEFAULT_RECONNECT_MAX_MS,
  } = options;

  const [state, setState] = useState<AgentStreamState>(() =>
    createInitialAgentStreamState(sessionId)
  );
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const lastEventIdRef = useRef<number>(0);
  const callbacksRef = useRef({
    onDone: options.onDone,
    onFileDiff: options.onFileDiff,
    onApprovalRequired: options.onApprovalRequired,
    onPermanentClose: options.onPermanentClose,
  });

  useEffect(() => {
    callbacksRef.current = {
      onDone: options.onDone,
      onFileDiff: options.onFileDiff,
      onApprovalRequired: options.onApprovalRequired,
      onPermanentClose: options.onPermanentClose,
    };
  }, [options.onDone, options.onFileDiff, options.onApprovalRequired, options.onPermanentClose]);

  // Reset stream state strictly when active sessionId changes (never when toggling `enabled`,
  // so callers can hydrate session details first and then enable SSE without wiping hydrated state).
  useEffect(() => {
    const initialCursor = sessionId ? readStoredLastEventId(sessionId) : 0;
    lastEventIdRef.current = initialCursor;
    setState(() => ({
      ...createInitialAgentStreamState(sessionId),
      lastEventId: initialCursor,
      connectionStatus: sessionId ? 'connecting' : 'idle',
    }));
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !enabled) {
      setState((prev) =>
        prev.connectionStatus === 'closed' || prev.connectionStatus === 'idle'
          ? prev
          : { ...prev, connectionStatus: 'idle' }
      );
      return;
    }

    let cancelled = false;
    let activeAbort: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleReconnect = (errorMessage?: string) => {
      if (cancelled) return;
      const delayMs = computeReconnectDelayMs(attempt, reconnectBaseMs, reconnectMaxMs);
      attempt += 1;
      setState((prev) => ({
        ...prev,
        connectionStatus: 'reconnecting',
        reconnectAttempt: attempt,
        ...(errorMessage ? { lastError: errorMessage } : {}),
      }));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect();
      }, delayMs);
    };

    const connect = async (): Promise<void> => {
      if (cancelled) return;

      const controller = new AbortController();
      activeAbort = controller;

      setState((prev) => ({
        ...prev,
        connectionStatus: attempt === 0 ? 'connecting' : 'reconnecting',
      }));

      const cursor = lastEventIdRef.current;
      const url = buildSessionStreamUrl(sessionId, cursor, baseUrl);
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
      };
      if (cursor > 0) {
        headers['Last-Event-ID'] = String(cursor);
      }

      try {
        const response = await fetch(url, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });

        if (cancelled) return;

        if (!response.ok) {
          let errMessage = response.statusText || `HTTP ${response.status}`;
          try {
            const parsed = (await response.json()) as { message?: unknown };
            if (typeof parsed.message === 'string') {
              errMessage = parsed.message;
            }
          } catch {
            // Keep HTTP status fallback
          }

          if (PERMANENT_HTTP_CLOSE_CODES.has(response.status)) {
            setState((prev) => ({
              ...prev,
              connectionStatus: 'closed',
              isRunning: false,
              lastError: response.status === 409 ? null : errMessage,
            }));
            callbacksRef.current.onPermanentClose?.(response.status, errMessage);
            return;
          }

          scheduleReconnect(`Stream disconnected (${response.status}): ${errMessage}`);
          return;
        }

        if (!response.body) {
          scheduleReconnect('SSE response stream is unavailable.');
          return;
        }

        attempt = 0;
        setState((prev) => ({
          ...prev,
          connectionStatus: 'connected',
          reconnectAttempt: 0,
          lastActivityAt: Date.now(),
        }));

        let destroyedByServer = false;

        const parser = createSseStreamParser({
          onComment: () => {
            setState((prev) => ({
              ...prev,
              lastActivityAt: Date.now(),
            }));
          },
          onEnvelope: (envelope) => {
            if (typeof envelope.eventId === 'number') {
              if (envelope.eventId <= lastEventIdRef.current) {
                return;
              }
              lastEventIdRef.current = envelope.eventId;
              writeStoredLastEventId(sessionId, envelope.eventId);
            }

            setState((prev) => applyAgentStreamEvent(prev, envelope));

            if (envelope.type === 'file_diff') {
              callbacksRef.current.onFileDiff?.(envelope.payload as FileDiffPayload);
            } else if (envelope.type === 'approval_required') {
              callbacksRef.current.onApprovalRequired?.(
                envelope.payload as ApprovalRequiredPayload
              );
            } else if (envelope.type === 'done') {
              const donePayload = (envelope.payload ?? {}) as DonePayload;
              if (donePayload.status === 'DESTROYED') {
                destroyedByServer = true;
              }
              callbacksRef.current.onDone?.(donePayload);
            }
          },
        });

        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');

        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value) {
            parser.feed(decoder.decode(value, { stream: true }));
          }
          if (destroyedByServer) {
            await reader.cancel().catch(() => {});
            break;
          }
        }

        parser.feed(decoder.decode());
        parser.flush();

        if (!cancelled && !destroyedByServer) {
          scheduleReconnect();
        }
      } catch (err) {
        if (cancelled || controller.signal.aborted) {
          return;
        }
        const message = err instanceof Error ? err.message : 'SSE connection lost.';
        scheduleReconnect(message);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activeAbort) {
        activeAbort.abort();
        activeAbort = null;
      }
    };
  }, [sessionId, baseUrl, enabled, reconnectBaseMs, reconnectMaxMs, reconnectNonce]);

  const hydrateFromDetail = useCallback((detail: GetSessionDetailResponse) => {
    setState((prev) => hydrateAgentStreamState(prev, detail));
  }, []);

  const appendOptimisticUserMessage = useCallback(
    (content: string, id?: string) => {
      setState((prev) => {
        if (!prev.sessionId) return prev;
        const msgId = id ?? `optimistic_${Date.now()}`;
        const lastMsg = prev.messages.at(-1);
        const optimistic: MessageRecord = {
          id: msgId,
          sessionId: prev.sessionId,
          parentId: lastMsg?.id ?? null,
          role: 'user',
          content,
          createdAt: Date.now(),
        };
        return {
          ...prev,
          isRunning: true,
          liveThought: '',
          liveText: '',
          lastError: null,
          messages: [...prev.messages, optimistic],
        };
      });
    },
    []
  );

  const beginTurn = useCallback(() => {
    setState((prev) => ({
      ...prev,
      isRunning: true,
      liveThought: '',
      liveText: '',
      lastError: null,
    }));
  }, []);

  const markApprovalSubmitting = useCallback((approvalId: string) => {
    setState((prev) => ({
      ...prev,
      pendingApprovals: prev.pendingApprovals.map((item) =>
        item.approvalId === approvalId ? { ...item, status: 'SUBMITTING' } : item
      ),
    }));
  }, []);

  const markApprovalResolved = useCallback(
    (approvalId: string, decision: ApprovalDecision, reason?: string) => {
      setState((prev) => ({
        ...prev,
        isRunning: true,
        liveThought: '',
        liveText: '',
        pendingApprovals: prev.pendingApprovals.map((item) =>
          item.approvalId === approvalId
            ? { ...item, status: decision, decisionReason: reason }
            : item
        ),
      }));
    },
    []
  );

  const markApprovalError = useCallback((approvalId: string, errorMessage?: string) => {
    setState((prev) => ({
      ...prev,
      lastError: errorMessage ?? prev.lastError,
      pendingApprovals: prev.pendingApprovals.map((item) =>
        item.approvalId === approvalId ? { ...item, status: 'PENDING' } : item
      ),
    }));
  }, []);

  const markCircuitBreakerSubmitting = useCallback((nodeId: string) => {
    setState((prev) => ({
      ...prev,
      circuitBreaker:
        prev.circuitBreaker?.nodeId === nodeId
          ? { ...prev.circuitBreaker, status: 'SUBMITTING' }
          : prev.circuitBreaker,
    }));
  }, []);

  const markCircuitBreakerResolved = useCallback(
    (nodeId: string, action: 'RESUME' | 'ABORT') => {
      setState((prev) => ({
        ...prev,
        isRunning: action === 'RESUME',
        liveThought: action === 'RESUME' ? '' : prev.liveThought,
        liveText: action === 'RESUME' ? '' : prev.liveText,
        circuitBreaker:
          prev.circuitBreaker?.nodeId === nodeId ? null : prev.circuitBreaker,
        testRounds:
          action === 'RESUME'
            ? { ...prev.testRounds, consecutiveFailures: 0 }
            : prev.testRounds,
      }));
    },
    []
  );

  const markCircuitBreakerError = useCallback((nodeId: string, errorMessage?: string) => {
    setState((prev) => ({
      ...prev,
      lastError: errorMessage ?? prev.lastError,
      circuitBreaker:
        prev.circuitBreaker?.nodeId === nodeId
          ? { ...prev.circuitBreaker, status: 'WAITING' }
          : prev.circuitBreaker,
    }));
  }, []);

  const clearTerminal = useCallback(() => {
    setState((prev) => ({
      ...prev,
      terminalChunks: [],
    }));
  }, []);

  const clearError = useCallback(() => {
    setState((prev) => ({
      ...prev,
      lastError: null,
    }));
  }, []);

  const reconnectNow = useCallback(() => {
    setReconnectNonce((n) => n + 1);
  }, []);

  return {
    state,
    hydrateFromDetail,
    appendOptimisticUserMessage,
    beginTurn,
    markApprovalSubmitting,
    markApprovalResolved,
    markApprovalError,
    markCircuitBreakerSubmitting,
    markCircuitBreakerResolved,
    markCircuitBreakerError,
    clearTerminal,
    clearError,
    reconnectNow,
  };
}
