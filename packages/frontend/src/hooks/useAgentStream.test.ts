import { describe, expect, it } from 'vitest';
import {
  MAX_TERMINAL_CHUNKS,
  applyAgentStreamEvent,
  computeReconnectDelayMs,
  createInitialAgentStreamState,
  createSseStreamParser,
  hydrateAgentStreamState,
} from './useAgentStream';
import type { GetSessionDetailResponse, SseEventEnvelope } from '@/lib/types';

function makeEnvelope<T extends SseEventEnvelope['type']>(
  eventId: number | null,
  type: T,
  payload: SseEventEnvelope<T>['payload'],
  timestamp = 1_700_000_000_000
): SseEventEnvelope<T> {
  return {
    eventId,
    sessionId: 'sess_1',
    timestamp,
    type,
    payload,
  };
}

describe('createSseStreamParser', () => {
  it('parses chunked SSE frames, CRLF endings, heartbeats, and synthetic errors without id', () => {
    const envelopes: SseEventEnvelope[] = [];
    const comments: string[] = [];

    const parser = createSseStreamParser({
      onEnvelope: (ev) => envelopes.push(ev),
      onComment: (c) => comments.push(c),
    });

    const wire = [
      ':connected\r\n\r\n',
      ':ping\n\n',
      'id: 10\nevent: text_delta\ndata: {"eventId":10,"sessionId":"sess_1","timestamp":100,"type":"text_delta","payload":{"delta":"hello"}}\n\n',
      'event: session_error\ndata: {"eventId":null,"sessionId":"sess_1","timestamp":101,"type":"session_error","payload":{"message":"redis error"}}\n\n',
      'event: text_delta\ndata: {broken-json}\n\n',
      'event: unknown_type\ndata: {"type":"unknown_type","payload":{}}\n\n',
    ].join('');

    // Feed in tiny 7-byte slices to stress split boundaries
    for (let i = 0; i < wire.length; i += 7) {
      parser.feed(wire.slice(i, i + 7));
    }
    parser.flush();

    expect(comments).toEqual(['connected', 'ping']);
    expect(envelopes).toHaveLength(2);
    expect(envelopes[0]).toEqual({
      eventId: 10,
      sessionId: 'sess_1',
      timestamp: 100,
      type: 'text_delta',
      payload: { delta: 'hello' },
    });
    expect(envelopes[1]).toEqual({
      eventId: null,
      sessionId: 'sess_1',
      timestamp: 101,
      type: 'session_error',
      payload: { message: 'redis error' },
    });
  });
});

describe('applyAgentStreamEvent', () => {
  it('deduplicates events by eventId and aggregates thought, text, tools, test progress, diffs, approvals, circuit breaker, and done', () => {
    let state = createInitialAgentStreamState('sess_1');

    // 1. Thought & text deltas
    state = applyAgentStreamEvent(state, makeEnvelope(1, 'thought_delta', { delta: 'Checking ' }));
    state = applyAgentStreamEvent(state, makeEnvelope(2, 'thought_delta', { delta: 'tests.' }));
    // Duplicate eventId=2 must be ignored
    state = applyAgentStreamEvent(state, makeEnvelope(2, 'thought_delta', { delta: 'DUP' }));
    state = applyAgentStreamEvent(state, makeEnvelope(3, 'text_delta', { delta: 'Running pytest' }));

    expect(state.lastEventId).toBe(3);
    expect(state.isRunning).toBe(true);
    expect(state.liveThought).toBe('Checking tests.');
    expect(state.liveText).toBe('Running pytest');

    // 2. Test bash tool failure -> increments testRounds.consecutiveFailures
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(4, 'tool_start', {
        toolCallId: 'tc_1',
        toolName: 'bash',
        args: { command: 'pytest -q' },
      })
    );
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(5, 'terminal_chunk', { stream: 'stderr', chunk: '1 failed\n' })
    );
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(6, 'tool_result', {
        toolCallId: 'tc_1',
        toolName: 'bash',
        isError: true,
        output: '1 failed',
        durationMs: 120,
      })
    );
    expect(state.toolCalls[0]).toMatchObject({
      toolCallId: 'tc_1',
      status: 'error',
      durationMs: 120,
    });
    expect(state.terminalChunks).toHaveLength(1);
    expect(state.testRounds).toMatchObject({
      totalRuns: 1,
      consecutiveFailures: 1,
      lastPassed: false,
      lastCommand: 'pytest -q',
    });

    // 3. Multi-step file_diff preserves initial baseline originalContent
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(7, 'file_diff', {
        filePath: 'src/app.py',
        originalContent: 'v1',
        modifiedContent: 'v2',
      })
    );
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(8, 'file_diff', {
        filePath: 'src/app.py',
        originalContent: 'v2',
        modifiedContent: 'v3',
      })
    );
    expect(state.latestDiffPath).toBe('src/app.py');
    expect(state.fileDiffs['src/app.py']).toMatchObject({
      originalContent: 'v1',
      previousContent: 'v2',
      modifiedContent: 'v3',
    });

    // 4. Subsequent test pass resets consecutiveFailures to 0
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(9, 'tool_start', {
        toolCallId: 'tc_2',
        toolName: 'bash',
        args: { command: 'pytest -q' },
      })
    );
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(10, 'tool_result', {
        toolCallId: 'tc_2',
        toolName: 'bash',
        isError: false,
        output: '1 passed',
        durationMs: 80,
      })
    );
    expect(state.testRounds.consecutiveFailures).toBe(0);
    expect(state.testRounds.lastPassed).toBe(true);
    expect(state.testRounds.totalRuns).toBe(2);

    // 5. High-risk approval pauses execution
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(11, 'approval_required', {
        approvalId: 'appr_1',
        toolName: 'bash',
        commandOrArgs: 'git push origin main',
        riskLevel: 'HIGH',
        reason: 'Pushing to remote requires approval',
      })
    );
    expect(state.isRunning).toBe(false);
    expect(state.pendingApprovals).toHaveLength(1);
    expect(state.pendingApprovals[0]).toMatchObject({
      approvalId: 'appr_1',
      status: 'PENDING',
    });

    // 6. Circuit breaker session_error populates circuitBreaker banner
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(12, 'session_error', {
        code: 'CIRCUIT_BREAKER',
        nodeId: 'cb_1',
        taskId: 'task_1',
        message: 'Circuit breaker tripped after 5/5 consecutive test failures.',
        consecutiveFailures: 5,
        maxConsecutiveFailures: 5,
        command: 'pytest -q',
      })
    );
    expect(state.circuitBreaker).toMatchObject({
      nodeId: 'cb_1',
      consecutiveFailures: 5,
      maxConsecutiveFailures: 5,
      status: 'WAITING',
    });

    // 7. Synthetic unpersisted error (eventId: null) updates lastError without altering lastEventId
    state = applyAgentStreamEvent(
      state,
      makeEnvelope(null, 'session_error', { message: 'Temporary stream hiccup' })
    );
    expect(state.lastEventId).toBe(12);
    expect(state.lastError).toBe('Temporary stream hiccup');

    // 8. Done with DESTROYED closes stream status
    state = applyAgentStreamEvent(state, makeEnvelope(13, 'done', { status: 'DESTROYED' }));
    expect(state.isRunning).toBe(false);
    expect(state.lastDoneStatus).toBe('DESTROYED');
    expect(state.connectionStatus).toBe('closed');
  });

  it('caps terminalChunks at MAX_TERMINAL_CHUNKS', () => {
    let state = createInitialAgentStreamState('sess_1');
    for (let i = 1; i <= MAX_TERMINAL_CHUNKS + 25; i += 1) {
      state = applyAgentStreamEvent(
        state,
        makeEnvelope(i, 'terminal_chunk', { stream: 'stdout', chunk: `line ${i}\n` })
      );
    }
    expect(state.terminalChunks).toHaveLength(MAX_TERMINAL_CHUNKS);
    expect(state.terminalChunks[0].eventId).toBe(26);
    expect(state.terminalChunks.at(-1)?.eventId).toBe(MAX_TERMINAL_CHUNKS + 25);
  });
});

describe('hydrateAgentStreamState & computeReconnectDelayMs', () => {
  it('hydrates messages, approvals, and circuit-breaker nodes while rejecting stale cross-session responses', () => {
    let state = createInitialAgentStreamState('sess_1');
    state = {
      ...state,
      liveText: 'old finished text',
      pendingApprovals: [
        {
          approvalId: 'appr_1',
          toolName: 'bash',
          commandOrArgs: 'git push',
          riskLevel: 'HIGH',
          reason: 'requires approval',
          status: 'SUBMITTING',
          timestamp: 100,
        },
      ],
    };

    const detail: GetSessionDetailResponse = {
      session: {
        id: 'sess_1',
        sandboxId: 'ctr_1',
        status: 'READY',
        activeTaskId: 'task_1',
        repoUrl: null,
        createdAt: 100,
        updatedAt: 200,
      },
      activeSandbox: null,
      activeTask: {
        seq: 1,
        id: 'task_1',
        sessionId: 'sess_1',
        triggerMessageId: 'msg_1',
        status: 'WAITING',
        currentNodeId: 'appr_1',
        errorMessage: null,
        createdAt: 100,
        updatedAt: 200,
        completedAt: null,
      },
      waitingNodes: [
        {
          seq: 2,
          id: 'cb_1',
          taskId: 'task_1',
          sessionId: 'sess_1',
          parentNodeId: 'node_1',
          type: 'CIRCUIT_BREAKER',
          status: 'WAITING',
          input: {
            consecutiveFailures: 5,
            maxConsecutiveFailures: 5,
            command: 'vitest run',
            output: 'fail',
          },
          output: null,
          reason: null,
          createdAt: 180,
          updatedAt: 180,
          resolvedAt: null,
        },
      ],
      pendingApprovals: [
        {
          seq: 1,
          id: 'appr_1',
          taskId: 'task_1',
          sessionId: 'sess_1',
          parentNodeId: 'node_1',
          type: 'APPROVAL',
          status: 'WAITING',
          input: {
            toolName: 'bash',
            commandOrArgs: 'git push',
            riskLevel: 'HIGH',
            reason: 'requires approval',
          },
          output: null,
          reason: null,
          createdAt: 150,
          updatedAt: 150,
          resolvedAt: null,
        },
      ],
      messages: [
        {
          id: 'msg_1',
          sessionId: 'sess_1',
          parentId: null,
          role: 'user',
          content: 'Fix tests',
          createdAt: 100,
        },
      ],
      tasks: [],
    };

    const hydrated = hydrateAgentStreamState(state, detail);
    expect(hydrated.messages).toHaveLength(1);
    expect(hydrated.isRunning).toBe(false);
    expect(hydrated.liveText).toBe('');
    // Preserves in-flight SUBMITTING state across concurrent refreshes
    expect(hydrated.pendingApprovals[0].status).toBe('SUBMITTING');
    expect(hydrated.circuitBreaker).toMatchObject({
      nodeId: 'cb_1',
      consecutiveFailures: 5,
      command: 'vitest run',
    });

    // Stale response for a different session is ignored
    const staleOtherSession: GetSessionDetailResponse = {
      ...detail,
      session: { ...detail.session, id: 'sess_other' },
      messages: [],
    };
    expect(hydrateAgentStreamState(hydrated, staleOtherSession)).toBe(hydrated);
  });

  it('caps exponential reconnect backoff at maxMs', () => {
    expect(computeReconnectDelayMs(0)).toBe(1000);
    expect(computeReconnectDelayMs(1)).toBe(2000);
    expect(computeReconnectDelayMs(2)).toBe(4000);
    expect(computeReconnectDelayMs(3)).toBe(8000);
    expect(computeReconnectDelayMs(4)).toBe(15_000);
    expect(computeReconnectDelayMs(10)).toBe(15_000);
  });
});
