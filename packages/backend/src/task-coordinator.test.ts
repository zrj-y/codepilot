import { PGlite } from '@electric-sql/pglite';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ApprovalToolCallPairingError,
  ContextManager,
  INTERRUPTED_TOOL_RESULT_TEXT,
} from './context-manager.js';
import {
  ContextEntryRepository,
  Database,
  MessageRepository,
  SandboxRepository,
  SessionRepository,
  SnapshotRepository,
  TaskNodeRepository,
  TaskRepository,
  schema,
  type ApprovalNodeInput,
} from './storage/index.js';
import {
  MessageConflictError,
  TaskCoordinator,
  TaskStateTransitionError,
  WorkspaceSnapshotSizeLimitError,
} from './task-coordinator.js';

const openPgliteInstances: PGlite[] = [];

async function createTestHarness(options: { maxSnapshotBytes?: number } = {}) {
  const pglite = new PGlite();
  openPgliteInstances.push(pglite);
  const drizzleDb = drizzle(pglite, { schema });
  const db = new Database({ drizzleDb });
  await db.init();

  const sessions = new SessionRepository(db);
  const sandboxes = new SandboxRepository(db);
  const tasks = new TaskRepository(db);
  const taskNodes = new TaskNodeRepository(db);
  const messages = new MessageRepository(db);
  const contextEntries = new ContextEntryRepository(db);
  const snapshots = new SnapshotRepository(db);
  const contextManager = new ContextManager({
    contextEntryRepo: contextEntries,
    db,
  });

  const coordinator = new TaskCoordinator({
    db,
    sessions,
    sandboxes,
    tasks,
    taskNodes,
    messages,
    snapshots,
    contextManager,
    maxSnapshotBytes: options.maxSnapshotBytes,
  });

  return {
    db,
    sessions,
    sandboxes,
    tasks,
    taskNodes,
    messages,
    contextEntries,
    snapshots,
    contextManager,
    coordinator,
  };
}

function makeAssistantToolCallMessage(toolCallId: string, toolName: string, command: string) {
  return {
    role: 'assistant' as const,
    content: [
      {
        type: 'toolCall' as const,
        id: toolCallId,
        name: toolName,
        arguments: { command },
      },
    ],
    api: 'openai-responses' as const,
    provider: 'openai',
    model: 'gpt-5',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse' as const,
    timestamp: 2000,
  };
}

describe('TaskCoordinator (PostgreSQL transactions via PGlite)', () => {
  afterEach(async () => {
    while (openPgliteInstances.length > 0) {
      const instance = openPgliteInstances.pop();
      if (instance) {
        await instance.close();
      }
    }
  });

  it('manages session lifecycle, sandbox activation CAS, and workspace snapshot size limit guard', async () => {
    const { coordinator, snapshots, sandboxes } = await createTestHarness({ maxSnapshotBytes: 16 });

    const created = await coordinator.createSession({
      id: 'sess_life',
      repoUrl: 'https://github.com/acme/repo',
      now: 1000,
    });
    expect(created.status).toBe('CREATING');

    const activated = await coordinator.activateSandbox({
      sessionId: 'sess_life',
      sandboxId: 'ctr_1',
      now: 1100,
    });
    expect(activated.status).toBe('activated');
    if (activated.status === 'activated') {
      expect(activated.session.status).toBe('READY');
      expect(activated.sandbox.id).toBe('ctr_1');
    }

    // CAS mismatch rejected; matching expectedActiveSandboxId succeeds
    const mismatch = await coordinator.activateSandbox({
      sessionId: 'sess_life',
      sandboxId: 'ctr_2',
      expectedActiveSandboxId: 'ctr_wrong',
      now: 1200,
    });
    expect(mismatch.status).toBe('conflict');

    const swapped = await coordinator.activateSandbox({
      sessionId: 'sess_life',
      sandboxId: 'ctr_2',
      expectedActiveSandboxId: 'ctr_1',
      now: 1300,
    });
    expect(swapped.status).toBe('activated');
    expect((await sandboxes.findActiveBySession('sess_life'))?.id).toBe('ctr_2');

    const saved = await coordinator.saveWorkspaceSnapshot('sess_life', Buffer.from('0123456789'), {
      now: 1400,
    });
    expect(saved.sizeBytes).toBe(10);

    await expect(
      coordinator.saveWorkspaceSnapshot('sess_life', Buffer.alloc(17))
    ).rejects.toThrow(WorkspaceSnapshotSizeLimitError);

    // Destroying session rejects future snapshots
    await coordinator.destroySession('sess_life', 'done', 1500);
    expect(await snapshots.findBySessionId('sess_life')).toBeNull();
    await expect(
      coordinator.saveWorkspaceSnapshot('sess_life', Buffer.from('ok'))
    ).rejects.toThrow(TaskStateTransitionError);
  });

  it('starts user turns atomically, handles session state guards, rolls back conflicts, and serializes concurrent races', async () => {
    const { coordinator, sessions, tasks, taskNodes, messages, contextEntries } =
      await createTestHarness();

    expect(
      await coordinator.startUserTurn({
        sessionId: 'missing',
        messageId: 'm0',
        content: 'hello',
      })
    ).toEqual({ status: 'session_not_found' });

    await coordinator.createSession({ id: 'sess_turn', now: 1000 });
    const notReady = await coordinator.startUserTurn({
      sessionId: 'sess_turn',
      messageId: 'm0',
      content: 'hello',
    });
    expect(notReady.status).toBe('session_not_ready');

    await coordinator.activateSandbox({ sessionId: 'sess_turn', sandboxId: 'ctr_1', now: 1100 });

    // Pre-insert a message ID collision on another session to verify full rollback of activeTaskId claim
    await coordinator.createSession({ id: 'sess_other', now: 1000 });
    await messages.insertIgnoreConflict({
      id: 'dup_msg',
      sessionId: 'sess_other',
      role: 'user',
      content: 'existing',
      createdAt: 1050,
    });
    await expect(
      coordinator.startUserTurn({
        sessionId: 'sess_turn',
        messageId: 'dup_msg',
        content: 'collide',
      })
    ).rejects.toThrow(MessageConflictError);
    expect((await sessions.findById('sess_turn'))?.activeTaskId).toBeNull();
    expect(await tasks.listBySession('sess_turn')).toEqual([]);

    // Eager user Pi entry persisted inside startUserTurn
    const piSm = PiSessionManager.inMemory('/workspace', { id: 'sess_turn' });
    const userEntryId = piSm.appendMessage({
      role: 'user',
      content: 'Fix the test',
      timestamp: 1200,
    });
    const userEntry = piSm.getEntry(userEntryId)!;

    // Concurrent race: two callers try to start a turn simultaneously; exactly one wins
    const [r1, r2] = await Promise.all([
      coordinator.startUserTurn({
        sessionId: 'sess_turn',
        taskId: 'task_a',
        turnNodeId: 'node_a',
        messageId: 'msg_a',
        content: 'Fix the test',
        userContextEntry: userEntry,
        now: 1200,
      }),
      coordinator.startUserTurn({
        sessionId: 'sess_turn',
        taskId: 'task_b',
        turnNodeId: 'node_b',
        messageId: 'msg_b',
        content: 'Second concurrent message',
        now: 1201,
      }),
    ]);

    const started = [r1, r2].filter((r) => r.status === 'started');
    const busy = [r1, r2].filter((r) => r.status === 'session_busy');
    expect(started).toHaveLength(1);
    expect(busy).toHaveLength(1);

    if (started[0].status === 'started' && busy[0].status === 'session_busy') {
      expect(busy[0].activeTaskId).toBe(started[0].task.id);
      expect(started[0].task.status).toBe('RUNNING');
      expect(started[0].turnNode.type).toBe('AGENT_TURN');
      expect(started[0].turnNode.status).toBe('RUNNING');
      expect(await taskNodes.listByTask(started[0].task.id)).toHaveLength(1);
      if (started[0].task.id === 'task_a') {
        expect(await contextEntries.listBySession('sess_turn')).toHaveLength(1);
      }
    }
  });

  it('commits completed turns atomically and rolls back all tables on guard failure', async () => {
    const { coordinator, sessions, tasks, messages, contextEntries, snapshots } =
      await createTestHarness();
    await coordinator.createSession({ id: 'sess_done', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_done', sandboxId: 'ctr_1', now: 1100 });

    const piSm = PiSessionManager.inMemory('/workspace', { id: 'sess_done' });
    const uId = piSm.appendMessage({ role: 'user', content: 'hi', timestamp: 1200 });
    const started = await coordinator.startUserTurn({
      sessionId: 'sess_done',
      taskId: 'task_1',
      turnNodeId: 'node_1',
      messageId: 'msg_u1',
      content: 'hi',
      userContextEntry: piSm.getEntry(uId)!,
      now: 1200,
    });
    expect(started.status).toBe('started');

    piSm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'All tests pass.' }],
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: 1300,
    });

    // Wrong turnNodeId must fail and roll back assistant message, delta entries, and snapshot
    await expect(
      coordinator.commitTurnCompleted({
        sessionId: 'sess_done',
        taskId: 'task_1',
        turnNodeId: 'wrong_node',
        piDelta: { piSessionManager: piSm, committedEntryIds: [uId] },
        message: { id: 'msg_a_rb', content: 'rolled back' },
        workspaceSnapshot: Buffer.from('rolled-back-tar'),
        now: 1300,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    expect(await contextEntries.listBySession('sess_done')).toHaveLength(1);
    expect((await messages.listBySession('sess_done')).map((m) => m.id)).toEqual(['msg_u1']);
    expect(await snapshots.findBySessionId('sess_done')).toBeNull();
    expect((await sessions.findById('sess_done'))?.activeTaskId).toBe('task_1');

    // Valid completion commits everything and frees activeTaskId for the next turn
    const committed = await coordinator.commitTurnCompleted({
      sessionId: 'sess_done',
      taskId: 'task_1',
      turnNodeId: 'node_1',
      turnOutput: { summary: 'done' },
      piDelta: { piSessionManager: piSm, committedEntryIds: [uId] },
      message: { id: 'msg_a1', content: 'All tests pass.' },
      workspaceSnapshot: Buffer.from('good-tar'),
      now: 1400,
    });

    expect(committed.task.status).toBe('COMPLETED');
    expect(committed.turnNode.status).toBe('SUCCEEDED');
    expect(committed.session.activeTaskId).toBeNull();
    expect(committed.message?.parentId).toBe('msg_u1');
    expect(committed.snapshot?.archiveBytes.toString()).toBe('good-tar');
    expect(committed.persistedContextEntries).toHaveLength(1);
    expect(await contextEntries.listBySession('sess_done')).toHaveLength(2);
    expect((await tasks.findById('task_1'))?.completedAt).toBe(1400);

    // Next user turn can immediately start
    const nextTurn = await coordinator.startUserTurn({
      sessionId: 'sess_done',
      messageId: 'msg_u2',
      content: 'follow up',
      now: 1500,
    });
    expect(nextTurn.status).toBe('started');
    if (nextTurn.status === 'started') {
      expect(nextTurn.userMessage.parentId).toBe('msg_a1');
    }
  });

  it('transitions to WAITING on approval pause, refuses commitTurnFailed override, and handles genuine failures', async () => {
    const { coordinator, sessions, tasks, taskNodes } = await createTestHarness();
    await coordinator.createSession({ id: 'sess_wait', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_wait', sandboxId: 'ctr_1', now: 1100 });

    await coordinator.startUserTurn({
      sessionId: 'sess_wait',
      taskId: 'task_w',
      turnNodeId: 'turn_1',
      messageId: 'msg_w1',
      content: 'Push branch',
      now: 1200,
    });

    const approvalInput: ApprovalNodeInput = {
      toolCallId: 'tc_push',
      toolName: 'bash',
      toolArgs: { command: 'git push origin main' },
      commandOrArgs: 'git push origin main',
      riskLevel: 'HIGH',
      ruleId: 'bash_git_push',
      reason: 'Pushing commits requires approval.',
    };

    const paused = await coordinator.commitTurnWaiting({
      sessionId: 'sess_wait',
      taskId: 'task_w',
      turnNodeId: 'turn_1',
      waitingNode: {
        id: 'appr_1',
        type: 'APPROVAL',
        input: { ...approvalInput },
      },
      workspaceSnapshot: Buffer.from('paused-workspace'),
      now: 1300,
    });

    expect(paused.task.status).toBe('WAITING');
    expect(paused.task.currentNodeId).toBe('appr_1');
    expect(paused.waitingNode.status).toBe('WAITING');
    expect((await sessions.findById('sess_wait'))?.activeTaskId).toBe('task_w');

    // Session remains busy while task is WAITING
    const blockedSend = await coordinator.startUserTurn({
      sessionId: 'sess_wait',
      messageId: 'msg_blocked',
      content: 'another prompt',
      now: 1350,
    });
    expect(blockedSend.status).toBe('session_busy');

    // A catch handler attempting commitTurnFailed after WAITING must NOT overwrite WAITING -> FAILED
    await expect(
      coordinator.commitTurnFailed({
        sessionId: 'sess_wait',
        taskId: 'task_w',
        turnNodeId: 'turn_1',
        errorMessage: 'late stream error',
        now: 1400,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    expect((await tasks.findById('task_w'))?.status).toBe('WAITING');
    expect((await taskNodes.findById('appr_1'))?.status).toBe('WAITING');

    // Separate session tests genuine RUNNING -> FAILED release
    await coordinator.createSession({ id: 'sess_fail', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_fail', sandboxId: 'ctr_2', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_fail',
      taskId: 'task_f',
      turnNodeId: 'turn_f',
      messageId: 'msg_f1',
      content: 'trigger crash',
      now: 1200,
    });

    const failed = await coordinator.commitTurnFailed({
      sessionId: 'sess_fail',
      taskId: 'task_f',
      turnNodeId: 'turn_f',
      errorMessage: 'LLM API 500',
      now: 1300,
    });
    expect(failed.task.status).toBe('FAILED');
    expect(failed.task.errorMessage).toBe('LLM API 500');
    expect(failed.turnNode.status).toBe('FAILED');
    expect(failed.session.activeTaskId).toBeNull();
  });

  it('claims waiting nodes atomically under concurrency and records paired approval outcomes with rollback safety', async () => {
    const { coordinator, contextManager, sessions, tasks, messages, snapshots } =
      await createTestHarness();
    await coordinator.createSession({ id: 'sess_apr', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_apr', sandboxId: 'ctr_1', now: 1100 });

    // Seed Pi context with user + assistant(toolCall) + WAITING_APPROVAL placeholder toolResult
    const piSm = PiSessionManager.inMemory('/workspace', { id: 'sess_apr' });
    const uId = piSm.appendMessage({ role: 'user', content: 'push changes', timestamp: 1200 });
    await coordinator.startUserTurn({
      sessionId: 'sess_apr',
      taskId: 'task_apr',
      turnNodeId: 'turn_apr_1',
      messageId: 'msg_apr_u1',
      content: 'push changes',
      userContextEntry: piSm.getEntry(uId)!,
      now: 1200,
    });

    piSm.appendMessage(makeAssistantToolCallMessage('tc_push_1', 'bash', 'git push origin main'));
    piSm.appendMessage({
      role: 'toolResult',
      toolCallId: 'tc_push_1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'WAITING_APPROVAL:appr_node_1:Requires human approval.' }],
      isError: true,
      timestamp: 1250,
    });

    const approvalInput: ApprovalNodeInput = {
      toolCallId: 'tc_push_1',
      toolName: 'bash',
      toolArgs: { command: 'git push origin main' },
      commandOrArgs: 'git push origin main',
      riskLevel: 'HIGH',
      ruleId: 'bash_git_push',
      reason: 'Pushing commits requires approval.',
    };

    await coordinator.commitTurnWaiting({
      sessionId: 'sess_apr',
      taskId: 'task_apr',
      turnNodeId: 'turn_apr_1',
      piDelta: { piSessionManager: piSm, committedEntryIds: [uId] },
      waitingNode: {
        id: 'appr_node_1',
        type: 'APPROVAL',
        input: { ...approvalInput },
      },
      now: 1300,
    });

    // Not found & not waiting checks
    expect(
      await coordinator.claimWaitingNode({
        sessionId: 'sess_apr',
        nodeId: 'missing_node',
        outcome: 'SUCCEEDED',
        mode: 'resume',
      })
    ).toEqual({ status: 'not_found' });

    // Concurrent claim race: exactly one caller wins, the other gets already_resolved
    const [claim1, claim2] = await Promise.all([
      coordinator.claimWaitingNode({
        sessionId: 'sess_apr',
        nodeId: 'appr_node_1',
        outcome: 'SUCCEEDED',
        output: { decision: 'APPROVE', decisionReason: 'LGTM' },
        reason: 'LGTM',
        mode: 'resume',
        nextTurnNodeId: 'turn_apr_2',
        now: 1400,
      }),
      coordinator.claimWaitingNode({
        sessionId: 'sess_apr',
        nodeId: 'appr_node_1',
        outcome: 'REJECTED',
        output: { decision: 'REJECT', decisionReason: 'No' },
        reason: 'No',
        mode: 'resume',
        nextTurnNodeId: 'turn_apr_2_dup',
        now: 1401,
      }),
    ]);

    const winners = [claim1, claim2].filter((r) => r.status === 'claimed');
    const losers = [claim1, claim2].filter((r) => r.status === 'already_resolved');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    if (winners[0].status === 'claimed') {
      expect(winners[0].task.status).toBe('RUNNING');
      expect(winners[0].task.currentNodeId).toBe(winners[0].nextTurnNode.id);
      expect(winners[0].nextTurnNode.parentNodeId).toBe('appr_node_1');
    }

    // Pairing failure rolls back message & snapshot cleanly
    await expect(
      coordinator.recordApprovalOutcome({
        sessionId: 'sess_apr',
        taskId: 'task_apr',
        approval: {
          toolCallId: 'tc_nonexistent',
          toolName: 'bash',
          commandOrArgs: 'git push',
        },
        decision: 'APPROVE',
        execOutcome: { isError: false, output: 'pushed' },
        messageId: 'msg_bad_pair',
        workspaceSnapshot: Buffer.from('bad-pair-snap'),
        now: 1500,
      })
    ).rejects.toThrow(ApprovalToolCallPairingError);
    expect(await messages.findById('msg_bad_pair')).toBeNull();
    expect(await snapshots.findBySessionId('sess_apr')).toBeNull();

    // Valid approval outcome pairs toolResult, appends display message, and saves snapshot atomically
    const recorded = await coordinator.recordApprovalOutcome({
      sessionId: 'sess_apr',
      taskId: 'task_apr',
      approval: {
        toolCallId: 'tc_push_1',
        toolName: 'bash',
        commandOrArgs: 'git push origin main',
      },
      decision: 'APPROVE',
      reason: 'LGTM',
      execOutcome: { isError: false, output: 'Everything up-to-date' },
      messageId: 'msg_apr_outcome',
      workspaceSnapshot: Buffer.from('post-push-snap'),
      now: 1600,
    });

    expect(recorded.message.role).toBe('system');
    expect(recorded.message.parentId).toBe('msg_apr_u1');
    expect(recorded.snapshot?.archiveBytes.toString()).toBe('post-push-snap');

    // Re-hydrating Pi session confirms toolCall -> real toolResult (isError=false)
    const hydrated = await contextManager.hydratePiSession('sess_apr');
    const projected = hydrated.sessionManager.buildSessionContext().messages;
    const toolResultMsg = projected.find((m) => m.role === 'toolResult');
    expect(toolResultMsg).toBeDefined();
    if (toolResultMsg && toolResultMsg.role === 'toolResult') {
      expect(toolResultMsg.toolCallId).toBe('tc_push_1');
      expect(toolResultMsg.isError).toBe(false);
    }

    // Cancel mode on a waiting node cancels the task and releases activeTaskId
    await coordinator.createSession({ id: 'sess_cb', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_cb', sandboxId: 'ctr_cb', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_cb',
      taskId: 'task_cb',
      turnNodeId: 'turn_cb',
      messageId: 'msg_cb1',
      content: 'run tests',
      now: 1200,
    });
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_cb',
      taskId: 'task_cb',
      turnNodeId: 'turn_cb',
      waitingNode: {
        id: 'cb_1',
        type: 'CIRCUIT_BREAKER',
        input: { consecutiveFailures: 5, maxConsecutiveFailures: 5, command: 'pytest', output: 'fail' },
      },
      now: 1300,
    });

    const cancelled = await coordinator.claimWaitingNode({
      sessionId: 'sess_cb',
      nodeId: 'cb_1',
      outcome: 'CANCELLED',
      output: { action: 'ABORT' },
      reason: 'User aborted after circuit breaker',
      mode: 'cancel',
      now: 1400,
    });
    expect(cancelled.status).toBe('cancelled');
    if (cancelled.status === 'cancelled') {
      expect(cancelled.task.status).toBe('CANCELLED');
      expect(cancelled.session.activeTaskId).toBeNull();
    }
    expect((await sessions.findById('sess_cb'))?.activeTaskId).toBeNull();
    expect((await tasks.findById('task_cb'))?.status).toBe('CANCELLED');
  });

  it('destroys a session atomically by cancelling active tasks/nodes and deleting snapshots idempotently', async () => {
    const { coordinator, sessions, tasks, taskNodes, snapshots } = await createTestHarness();
    await coordinator.createSession({ id: 'sess_del', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_del', sandboxId: 'ctr_del', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_del',
      taskId: 'task_del',
      turnNodeId: 'turn_del',
      messageId: 'msg_del',
      content: 'work',
      now: 1200,
    });
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_del',
      taskId: 'task_del',
      turnNodeId: 'turn_del',
      waitingNode: {
        id: 'appr_del',
        type: 'APPROVAL',
        input: {
          toolCallId: 'tc_d',
          toolName: 'bash',
          toolArgs: {},
          commandOrArgs: 'rm -rf x',
          riskLevel: 'HIGH',
          ruleId: 'bash_destructive_rm',
          reason: 'destructive',
        },
      },
      workspaceSnapshot: Buffer.from('to-delete'),
      now: 1300,
    });

    const destroyed = await coordinator.destroySession('sess_del', 'User closed session', 1400);
    expect(destroyed).not.toBeNull();
    expect(destroyed!.session.status).toBe('DESTROYED');
    expect(destroyed!.session.activeTaskId).toBeNull();
    expect(destroyed!.reclaimingSandboxes.map((s) => s.id)).toEqual(['ctr_del']);
    expect(destroyed!.cancelledTask?.status).toBe('CANCELLED');
    expect(destroyed!.cancelledNodes.map((n) => n.id)).toEqual(['appr_del']);

    expect((await sessions.findById('sess_del'))?.status).toBe('DESTROYED');
    expect((await tasks.findById('task_del'))?.status).toBe('CANCELLED');
    expect((await taskNodes.findById('appr_del'))?.status).toBe('CANCELLED');
    expect(await snapshots.findBySessionId('sess_del')).toBeNull();

    // Idempotent second destroy returns null
    expect(await coordinator.destroySession('sess_del', 'again', 1500)).toBeNull();
    // Claiming a node cancelled by destroySession reports already_resolved
    const postDestroyClaim = await coordinator.claimWaitingNode({
      sessionId: 'sess_del',
      nodeId: 'appr_del',
      outcome: 'SUCCEEDED',
      mode: 'resume',
    });
    expect(postDestroyClaim.status).toBe('already_resolved');
    // Starting a new turn on a destroyed session reports session_destroyed
    expect(
      (
        await coordinator.startUserTurn({
          sessionId: 'sess_del',
          messageId: 'msg_after_del',
          content: 'too late',
        })
      ).status
    ).toBe('session_destroyed');
  });

  it('enforces state guards for missing sessions, non-waiting claims, non-RUNNING approval outcomes, and RUNNING destroy cancellation', async () => {
    const { coordinator, sessions, tasks, taskNodes } = await createTestHarness();

    // claimWaitingNode on missing session returns not_found
    expect(
      await coordinator.claimWaitingNode({
        sessionId: 'sess_missing',
        nodeId: 'node_x',
        outcome: 'SUCCEEDED',
        mode: 'resume',
      })
    ).toEqual({ status: 'not_found' });

    await coordinator.createSession({ id: 'sess_guard', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_guard', sandboxId: 'ctr_g', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_guard',
      taskId: 'task_g',
      turnNodeId: 'turn_g',
      messageId: 'msg_g1',
      content: 'run check',
      now: 1200,
    });

    // Claiming a RUNNING AGENT_TURN node returns not_waiting
    const claimRunning = await coordinator.claimWaitingNode({
      sessionId: 'sess_guard',
      nodeId: 'turn_g',
      outcome: 'SUCCEEDED',
      mode: 'resume',
    });
    expect(claimRunning.status).toBe('not_waiting');

    // Wrong taskId fails commitTurnCompleted / commitTurnWaiting / commitTurnFailed
    await expect(
      coordinator.commitTurnCompleted({
        sessionId: 'sess_guard',
        taskId: 'wrong_task',
        turnNodeId: 'turn_g',
      })
    ).rejects.toThrow(TaskStateTransitionError);

    // Pause onto an APPROVAL node; recordApprovalOutcome must reject while task is still WAITING
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_guard',
      taskId: 'task_g',
      turnNodeId: 'turn_g',
      waitingNode: {
        id: 'appr_g',
        type: 'APPROVAL',
        input: {
          toolCallId: 'tc_g',
          toolName: 'bash',
          toolArgs: { command: 'git push' },
          commandOrArgs: 'git push',
          riskLevel: 'HIGH',
          ruleId: 'bash_git_push',
          reason: 'requires approval',
        },
      },
      now: 1300,
    });

    await expect(
      coordinator.recordApprovalOutcome({
        sessionId: 'sess_guard',
        taskId: 'task_g',
        approval: { toolCallId: 'tc_g', toolName: 'bash', commandOrArgs: 'git push' },
        decision: 'APPROVE',
        execOutcome: { isError: false, output: 'ok' },
        messageId: 'msg_premature',
        now: 1350,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    // Destroying a session with an actively RUNNING AGENT_TURN cancels both task and RUNNING node
    await coordinator.createSession({ id: 'sess_run_del', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_run_del', sandboxId: 'ctr_rd', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_run_del',
      taskId: 'task_rd',
      turnNodeId: 'turn_rd',
      messageId: 'msg_rd',
      content: 'long task',
      now: 1200,
    });

    const destroyedRunning = await coordinator.destroySession('sess_run_del', 'Aborted', 1300);
    expect(destroyedRunning?.session.status).toBe('DESTROYED');
    expect(destroyedRunning?.reclaimingSandboxes.map((s) => s.id)).toEqual(['ctr_rd']);
    expect(destroyedRunning?.cancelledTask?.status).toBe('CANCELLED');
    expect(destroyedRunning?.cancelledNodes.map((n) => n.id)).toEqual(['turn_rd']);
    expect((await taskNodes.findById('turn_rd'))?.status).toBe('CANCELLED');
    expect((await tasks.findById('task_rd'))?.status).toBe('CANCELLED');
    expect((await sessions.findById('sess_run_del'))?.activeTaskId).toBeNull();

    // Commit after destroy is rejected
    await expect(
      coordinator.commitTurnCompleted({
        sessionId: 'sess_run_del',
        taskId: 'task_rd',
        turnNodeId: 'turn_rd',
        now: 1400,
      })
    ).rejects.toThrow(TaskStateTransitionError);
  });

  it('enforces (active_task_id, current_node_id) ownership fencing on persistRunningContextDelta and atomically inserts resumeMessage on claimWaitingNode', async () => {
    const { coordinator, contextEntries, messages } = await createTestHarness();
    await coordinator.createSession({ id: 'sess_fence', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_fence', sandboxId: 'ctr_f', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_fence',
      taskId: 'task_f1',
      turnNodeId: 'turn_f1',
      messageId: 'msg_f1',
      content: 'run',
      now: 1200,
    });

    const piSm = PiSessionManager.inMemory('/workspace', { id: 'sess_fence' });
    const e1 = piSm.appendMessage({ role: 'user', content: 'run', timestamp: 1200 });

    // Valid active (taskId, turnNodeId) persists delta
    const persisted = await coordinator.persistRunningContextDelta({
      sessionId: 'sess_fence',
      taskId: 'task_f1',
      turnNodeId: 'turn_f1',
      piDelta: { piSessionManager: piSm, committedEntryIds: [] },
      now: 1250,
    });
    expect(persisted.map((r) => r.entryId)).toEqual([e1]);

    // Wrong turnNodeId or wrong taskId is rejected before writing
    const e2 = piSm.appendMessage({ role: 'user', content: 'stale write', timestamp: 1260 });
    await expect(
      coordinator.persistRunningContextDelta({
        sessionId: 'sess_fence',
        taskId: 'task_f1',
        turnNodeId: 'stale_turn_node',
        piDelta: { piSessionManager: piSm, committedEntryIds: [e1] },
      })
    ).rejects.toThrow(TaskStateTransitionError);
    await expect(
      coordinator.persistRunningContextDelta({
        sessionId: 'sess_fence',
        taskId: 'other_task',
        turnNodeId: 'turn_f1',
        piDelta: { piSessionManager: piSm, committedEntryIds: [e1] },
      })
    ).rejects.toThrow(TaskStateTransitionError);
    expect((await contextEntries.listBySession('sess_fence')).map((r) => r.entryId)).toEqual([e1]);

    // Transition to WAITING -> persistRunningContextDelta rejected for old turn_f1
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_fence',
      taskId: 'task_f1',
      turnNodeId: 'turn_f1',
      waitingNode: {
        id: 'cb_f1',
        type: 'CIRCUIT_BREAKER',
        input: { consecutiveFailures: 5, maxConsecutiveFailures: 5, command: 'pytest', output: 'fail' },
      },
      now: 1300,
    });
    await expect(
      coordinator.persistRunningContextDelta({
        sessionId: 'sess_fence',
        taskId: 'task_f1',
        turnNodeId: 'turn_f1',
        piDelta: { piSessionManager: piSm, committedEntryIds: [e1] },
      })
    ).rejects.toThrow(TaskStateTransitionError);

    // Resume with atomic resumeMessage -> new turn_f2 owns fencing; old turn_f1 still rejected
    const resumed = await coordinator.claimWaitingNode({
      sessionId: 'sess_fence',
      nodeId: 'cb_f1',
      outcome: 'SUCCEEDED',
      mode: 'resume',
      nextTurnNodeId: 'turn_f2',
      resumeMessage: {
        id: 'msg_cb_resume',
        role: 'user',
        content: 'Resume with hint',
      },
      now: 1400,
    });
    expect(resumed.status).toBe('claimed');
    if (resumed.status === 'claimed') {
      expect(resumed.resumeMessage?.id).toBe('msg_cb_resume');
      expect(resumed.resumeMessage?.parentId).toBe('msg_f1');
    }
    expect((await messages.findById('msg_cb_resume'))?.content).toBe('Resume with hint');

    await expect(
      coordinator.persistRunningContextDelta({
        sessionId: 'sess_fence',
        taskId: 'task_f1',
        turnNodeId: 'turn_f1',
        piDelta: { piSessionManager: piSm, committedEntryIds: [e1] },
      })
    ).rejects.toThrow(TaskStateTransitionError);

    const persistedOnNewTurn = await coordinator.persistRunningContextDelta({
      sessionId: 'sess_fence',
      taskId: 'task_f1',
      turnNodeId: 'turn_f2',
      piDelta: { piSessionManager: piSm, committedEntryIds: [e1] },
      now: 1450,
    });
    expect(persistedOnNewTurn.map((r) => r.entryId)).toEqual([e2]);
  });

  it('recovers orphaned RUNNING tasks atomically while leaving WAITING tasks untouched', async () => {
    const { coordinator, sessions, tasks, taskNodes } = await createTestHarness();

    // 1. Orphaned RUNNING task -> marked FAILED, RUNNING node FAILED, activeTaskId cleared
    await coordinator.createSession({ id: 'sess_orph', now: 1000 });
    await coordinator.activateSandbox({ sessionId: 'sess_orph', sandboxId: 'ctr_o', now: 1100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_orph',
      taskId: 'task_o',
      turnNodeId: 'turn_o',
      messageId: 'msg_o',
      content: 'crash mid-turn',
      now: 1200,
    });

    const recovered = await coordinator.recoverOrphanedRunningTask(
      'sess_orph',
      'Worker crashed',
      1500
    );
    expect(recovered).not.toBeNull();
    expect(recovered!.task.status).toBe('FAILED');
    expect(recovered!.task.errorMessage).toBe('Worker crashed');
    expect(recovered!.failedNodes.map((n) => n.id)).toEqual(['turn_o']);
    expect((await taskNodes.findById('turn_o'))?.status).toBe('FAILED');
    expect((await sessions.findById('sess_orph'))?.activeTaskId).toBeNull();

    // Calling again on now-idle session returns null
    expect(await coordinator.recoverOrphanedRunningTask('sess_orph')).toBeNull();

    // 2. WAITING task (pending human approval) is NEVER touched by recoverOrphanedRunningTask
    await coordinator.startUserTurn({
      sessionId: 'sess_orph',
      taskId: 'task_wait',
      turnNodeId: 'turn_w',
      messageId: 'msg_w',
      content: 'push branch',
      now: 1600,
    });
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_orph',
      taskId: 'task_wait',
      turnNodeId: 'turn_w',
      waitingNode: {
        id: 'appr_w',
        type: 'APPROVAL',
        input: {
          toolCallId: 'tc_w',
          toolName: 'bash',
          toolArgs: { command: 'git push' },
          commandOrArgs: 'git push',
          riskLevel: 'HIGH',
          ruleId: 'bash_git_push',
          reason: 'requires approval',
        },
      },
      now: 1700,
    });

    expect(await coordinator.recoverOrphanedRunningTask('sess_orph')).toBeNull();
    expect((await tasks.findById('task_wait'))?.status).toBe('WAITING');
    expect((await sessions.findById('sess_orph'))?.activeTaskId).toBe('task_wait');
  });

  it('manages atomic sandbox activation, replacement CAS, two-phase idle reclamation under RUNNING/activity guards, and destroySession RECLAIMING handoff', async () => {
    const { coordinator, sessions, sandboxes, snapshots } = await createTestHarness({
      maxSnapshotBytes: 32,
    });

    await coordinator.createSession({ id: 'sess_sb', now: 1_000 });

    // 1. Initial activation transitions CREATING -> READY, creates ACTIVE sandbox, and saves initialSnapshot atomically
    await expect(
      coordinator.activateSandbox({
        sessionId: 'sess_sb',
        sandboxId: 'ctr_oversize',
        initialSnapshot: Buffer.alloc(33),
        now: 1_050,
      })
    ).rejects.toThrow(WorkspaceSnapshotSizeLimitError);
    expect((await sessions.findById('sess_sb'))?.status).toBe('CREATING');

    const activated1 = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_1',
      initialSnapshot: Buffer.from('initial-tar'),
      now: 1_100,
    });
    expect(activated1.status).toBe('activated');
    if (activated1.status !== 'activated') throw new Error('expected activated');
    expect(activated1.session.status).toBe('READY');
    expect(activated1.sandbox.id).toBe('ctr_1');
    expect(activated1.sandbox.status).toBe('ACTIVE');
    expect(activated1.sandbox.lastActiveAt).toBe(1_100);
    expect(activated1.replacedSandbox).toBeNull();
    expect(activated1.snapshot?.archiveBytes.toString()).toBe('initial-tar');

    // Repository-backed read helpers return consistent ready state, active sandbox, and snapshot
    const readyActive = await coordinator.getReadySessionActiveSandbox('sess_sb');
    expect(readyActive.status).toBe('ready');
    if (readyActive.status === 'ready') {
      expect(readyActive.activeSandbox?.id).toBe('ctr_1');
    }
    const readySnap = await coordinator.readReadySessionSnapshot('sess_sb');
    expect(readySnap.status).toBe('ready');
    if (readySnap.status === 'ready') {
      expect(readySnap.snapshot?.archiveBytes.toString()).toBe('initial-tar');
    }

    // 2. CAS conflicts prevent duplicate activation when another container is ACTIVE
    const conflictNull = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_dup',
      expectedActiveSandboxId: null,
      now: 1_200,
    });
    expect(conflictNull.status).toBe('conflict');
    if (conflictNull.status === 'conflict') {
      expect(conflictNull.activeSandbox?.id).toBe('ctr_1');
    }

    const conflictWrong = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_dup2',
      expectedActiveSandboxId: 'ctr_other',
      now: 1_200,
    });
    expect(conflictWrong.status).toBe('conflict');

    // 3. Replacing a dead container atomically marks old ACTIVE -> RECLAIMING and inserts new ACTIVE
    const replaced = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_2',
      expectedActiveSandboxId: 'ctr_1',
      now: 1_300,
    });
    expect(replaced.status).toBe('activated');
    if (replaced.status !== 'activated') throw new Error('expected activated');
    expect(replaced.sandbox.id).toBe('ctr_2');
    expect(replaced.replacedSandbox?.id).toBe('ctr_1');
    expect(replaced.replacedSandbox?.status).toBe('RECLAIMING');
    expect((await sandboxes.listReclaiming()).map((s) => s.id)).toEqual(['ctr_1']);

    const destroyedOld = await coordinator.markSandboxDestroyed('ctr_1', 1_350);
    expect(destroyedOld?.status).toBe('DESTROYED');
    expect(await sandboxes.listReclaiming()).toEqual([]);

    // 4. touchSandboxActivity & verifyAndTouchActiveSandbox bump sandboxes.lastActiveAt without touching sessions.updatedAt
    const sessionBeforeTouch = (await sessions.findById('sess_sb'))!;
    await coordinator.touchSandboxActivity('ctr_2', 1_450);
    expect((await sandboxes.findById('ctr_2'))?.lastActiveAt).toBe(1_450);
    const verifiedActive = await coordinator.verifyAndTouchActiveSandbox('sess_sb', 'ctr_2', 1_500);
    expect(verifiedActive.status).toBe('active');
    if (verifiedActive.status === 'active') {
      expect(verifiedActive.sandbox.lastActiveAt).toBe(1_500);
    }
    expect((await sessions.findById('sess_sb'))?.updatedAt).toBe(sessionBeforeTouch.updatedAt);
    expect(await coordinator.verifyAndTouchActiveSandbox('sess_sb', 'ctr_1', 1_550)).toEqual({
      status: 'changed',
      activeSandbox: expect.objectContaining({ id: 'ctr_2' }),
    });

    // 5. beginReclaimIdleSandbox enforces live snapshot requirement & skips when still recently active
    await expect(
      coordinator.beginReclaimIdleSandbox({
        sessionId: 'sess_sb',
        sandboxId: 'ctr_2',
        idleCutoffMs: 5_000,
        mode: 'live',
        workspaceSnapshot: undefined as unknown as Buffer,
        now: 2_000,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    const skippedActive = await coordinator.beginReclaimIdleSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_2',
      idleCutoffMs: 1_400,
      mode: 'live',
      workspaceSnapshot: Buffer.from('should-not-write'),
      now: 2_000,
    });
    expect(skippedActive).toEqual({ status: 'skipped', reason: 'sandbox_still_active' });
    expect((await snapshots.findBySessionId('sess_sb'))?.archiveBytes.toString()).toBe(
      'initial-tar'
    );

    // 6. beginReclaimIdleSandbox skips when a RUNNING task exists (even if Redis lock was lost!)
    await coordinator.startUserTurn({
      sessionId: 'sess_sb',
      taskId: 'task_sb',
      turnNodeId: 'turn_sb',
      messageId: 'msg_sb',
      content: 'run work',
      now: 1_600,
    });
    // startUserTurn automatically refreshed sandboxes.lastActiveAt to 1_600
    expect((await sandboxes.findById('ctr_2'))?.lastActiveAt).toBe(1_600);

    const skippedRunning = await coordinator.beginReclaimIdleSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_2',
      idleCutoffMs: 5_000,
      mode: 'live',
      workspaceSnapshot: Buffer.from('must-not-overwrite'),
      now: 6_000,
    });
    expect(skippedRunning).toEqual({ status: 'skipped', reason: 'task_running' });
    expect((await sandboxes.findById('ctr_2'))?.status).toBe('ACTIVE');
    expect((await snapshots.findBySessionId('sess_sb'))?.archiveBytes.toString()).toBe(
      'initial-tar'
    );

    // 7. Once task pauses into WAITING, idle reclamation IS allowed and preserves sessions.updatedAt
    await coordinator.commitTurnWaiting({
      sessionId: 'sess_sb',
      taskId: 'task_sb',
      turnNodeId: 'turn_sb',
      waitingNode: {
        id: 'appr_sb',
        type: 'APPROVAL',
        input: {
          toolCallId: 'tc_sb',
          toolName: 'bash',
          toolArgs: { command: 'git push' },
          commandOrArgs: 'git push',
          riskLevel: 'HIGH',
          ruleId: 'bash_git_push',
          reason: 'needs approval',
        },
      },
      now: 1_700,
    });
    const updatedAtBeforeReclaim = (await sessions.findById('sess_sb'))!.updatedAt;
    expect(updatedAtBeforeReclaim).toBe(1_700);

    const reclaimed = await coordinator.beginReclaimIdleSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_2',
      idleCutoffMs: 5_000,
      mode: 'live',
      workspaceSnapshot: Buffer.from('reclaim-snap-v2'),
      now: 10_000,
    });
    expect(reclaimed.status).toBe('reclaiming');
    if (reclaimed.status !== 'reclaiming') throw new Error('expected reclaiming');
    expect(reclaimed.sandbox.status).toBe('RECLAIMING');
    expect(reclaimed.snapshot?.archiveBytes.toString()).toBe('reclaim-snap-v2');
    // sessions.updatedAt was NOT bumped by idle reclamation
    expect((await sessions.findById('sess_sb'))?.updatedAt).toBe(updatedAtBeforeReclaim);

    // Repeated reclaim attempt is skipped cleanly
    expect(
      await coordinator.beginReclaimIdleSandbox({
        sessionId: 'sess_sb',
        sandboxId: 'ctr_2',
        idleCutoffMs: 5_000,
        mode: 'dead',
        now: 10_100,
      })
    ).toEqual({ status: 'skipped', reason: 'sandbox_not_active' });

    // New cold-start container can activate while ctr_2 is still RECLAIMING, and dead-mode reclaim preserves existing snapshot
    const activated3 = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_3',
      expectedActiveSandboxId: null,
      now: 11_000,
    });
    expect(activated3.status).toBe('activated');
    expect((await sandboxes.listReclaiming()).map((s) => s.id)).toEqual(['ctr_2']);

    const deadReclaimed = await coordinator.beginReclaimIdleSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_3',
      idleCutoffMs: 11_500,
      mode: 'dead',
      now: 11_600,
    });
    expect(deadReclaimed.status).toBe('reclaiming');
    if (deadReclaimed.status === 'reclaiming') {
      expect(deadReclaimed.snapshot).toBeNull();
    }
    expect((await snapshots.findBySessionId('sess_sb'))?.archiveBytes.toString()).toBe(
      'reclaim-snap-v2'
    );

    const activated4 = await coordinator.activateSandbox({
      sessionId: 'sess_sb',
      sandboxId: 'ctr_4',
      expectedActiveSandboxId: null,
      now: 11_700,
    });
    expect(activated4.status).toBe('activated');

    // 8. destroySession hands off ALL non-DESTROYED sandboxes (both prior RECLAIMING and newly transitioned ACTIVE)
    const destroyedSession = await coordinator.destroySession('sess_sb', 'user closed', 12_000);
    expect(destroyedSession?.reclaimingSandboxes.map((s) => s.id)).toEqual([
      'ctr_2',
      'ctr_3',
      'ctr_4',
    ]);
    expect((await sandboxes.listReclaiming()).map((s) => s.id)).toEqual([
      'ctr_2',
      'ctr_3',
      'ctr_4',
    ]);

    await coordinator.markSandboxDestroyed('ctr_2', 12_100);
    await coordinator.markSandboxDestroyed('ctr_3', 12_150);
    await coordinator.markSandboxDestroyed('ctr_4', 12_200);
    expect(await sandboxes.listReclaiming()).toEqual([]);
  });

  it('reads repository-backed turn execution state across lifecycle transitions and fences recordApprovalOutcome by turnNodeId', async () => {
    const { coordinator, contextEntries } = await createTestHarness();

    expect(
      await coordinator.getTurnExecutionState('missing_sess', 't1', 'n1')
    ).toEqual({
      sessionStatus: 'missing',
      activeTaskId: null,
      taskStatus: 'missing',
      taskCurrentNodeId: null,
      turnNodeStatus: 'missing',
      turnNodeReason: null,
    });

    await coordinator.createSession({ id: 'sess_mvcc', now: 1_000 });
    await coordinator.activateSandbox({ sessionId: 'sess_mvcc', sandboxId: 'ctr_1', now: 1_100 });

    const piSm = PiSessionManager.inMemory('/workspace', { id: 'sess_mvcc' });
    const uId = piSm.appendMessage({ role: 'user', content: 'push', timestamp: 1_200 });

    await coordinator.startUserTurn({
      sessionId: 'sess_mvcc',
      taskId: 'task_m1',
      turnNodeId: 'turn_m1',
      messageId: 'msg_m1',
      content: 'push',
      userContextEntry: piSm.getEntry(uId)!,
      now: 1_200,
    });

    expect(
      await coordinator.getTurnExecutionState('sess_mvcc', 'task_m1', 'turn_m1')
    ).toEqual({
      sessionStatus: 'READY',
      activeTaskId: 'task_m1',
      taskStatus: 'RUNNING',
      taskCurrentNodeId: 'turn_m1',
      turnNodeStatus: 'RUNNING',
      turnNodeReason: null,
    });

    piSm.appendMessage(makeAssistantToolCallMessage('tc_m1', 'bash', 'git push origin main'));
    piSm.appendMessage({
      role: 'toolResult',
      toolCallId: 'tc_m1',
      toolName: 'bash',
      content: [{ type: 'text', text: 'WAITING_APPROVAL:appr_m1:Session paused awaiting human approval.' }],
      isError: true,
      timestamp: 1_250,
    });

    await coordinator.commitTurnWaiting({
      sessionId: 'sess_mvcc',
      taskId: 'task_m1',
      turnNodeId: 'turn_m1',
      waitingNode: {
        id: 'appr_m1',
        type: 'APPROVAL',
        input: {
          toolCallId: 'tc_m1',
          toolName: 'bash',
          toolArgs: { command: 'git push origin main' },
          commandOrArgs: 'git push origin main',
          riskLevel: 'HIGH',
          ruleId: 'bash_git_push',
          reason: 'requires approval',
        },
      },
      piDelta: { piSessionManager: piSm, committedEntryIds: [uId] },
      now: 1_300,
    });

    expect(
      await coordinator.getTurnExecutionState('sess_mvcc', 'task_m1', 'turn_m1')
    ).toEqual({
      sessionStatus: 'READY',
      activeTaskId: 'task_m1',
      taskStatus: 'WAITING',
      taskCurrentNodeId: 'appr_m1',
      turnNodeStatus: 'SUCCEEDED',
      turnNodeReason: null,
    });

    const claimed = await coordinator.claimWaitingNode({
      sessionId: 'sess_mvcc',
      nodeId: 'appr_m1',
      outcome: 'SUCCEEDED',
      mode: 'resume',
      nextTurnNodeId: 'turn_m2',
      now: 1_400,
    });
    expect(claimed.status).toBe('claimed');

    // Wrong turnNodeId is fenced by recordApprovalOutcome
    await expect(
      coordinator.recordApprovalOutcome({
        sessionId: 'sess_mvcc',
        taskId: 'task_m1',
        turnNodeId: 'wrong_turn_node',
        approval: { toolCallId: 'tc_m1', toolName: 'bash', commandOrArgs: 'git push origin main' },
        decision: 'APPROVE',
        execOutcome: { isError: false, output: 'pushed' },
        messageId: 'msg_fenced',
        now: 1_450,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    // Matching turnNodeId succeeds
    await coordinator.recordApprovalOutcome({
      sessionId: 'sess_mvcc',
      taskId: 'task_m1',
      turnNodeId: 'turn_m2',
      approval: { toolCallId: 'tc_m1', toolName: 'bash', commandOrArgs: 'git push origin main' },
      decision: 'APPROVE',
      execOutcome: { isError: false, output: 'pushed' },
      messageId: 'msg_ok',
      now: 1_460,
    });
    expect((await contextEntries.listBySession('sess_mvcc')).length).toBeGreaterThanOrEqual(3);

    await coordinator.commitTurnFailed({
      sessionId: 'sess_mvcc',
      taskId: 'task_m1',
      turnNodeId: 'turn_m2',
      errorMessage: 'upstream timeout',
      now: 1_500,
    });

    expect(
      await coordinator.getTurnExecutionState('sess_mvcc', 'task_m1', 'turn_m2')
    ).toEqual({
      sessionStatus: 'READY',
      activeTaskId: null,
      taskStatus: 'FAILED',
      taskCurrentNodeId: 'turn_m2',
      turnNodeStatus: 'FAILED',
      turnNodeReason: 'upstream timeout',
    });
  });

  it('fences fine-grained tool_calls transitions and marks stale running/pending tool_calls interrupted on orphan recovery', async () => {
    const { coordinator } = await createTestHarness();

    await coordinator.createSession({ id: 'sess_tc', now: 1_000 });
    await coordinator.activateSandbox({ sessionId: 'sess_tc', sandboxId: 'ctr_tc', now: 1_100 });
    await coordinator.startUserTurn({
      sessionId: 'sess_tc',
      taskId: 'task_tc',
      turnNodeId: 'turn_tc',
      messageId: 'msg_tc',
      content: 'edit and search',
      now: 1_200,
    });

    const pi = PiSessionManager.inMemory('/workspace', { id: 'sess_tc' });
    pi.appendMessage({ role: 'user', content: 'edit and search', timestamp: 1_200 });
    const astId = pi.appendMessage({
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'tc_1', name: 'edit', arguments: { path: 'a.ts' } },
        { type: 'toolCall', id: 'tc_2', name: 'bash', arguments: { command: 'rg foo' } },
      ],
      api: 'openai-completions',
      provider: 'openai',
      model: 'gpt-4o',
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 1_250,
    });

    // Fenced against wrong turnNodeId
    await expect(
      coordinator.recordAssistantToolCallsPending({
        sessionId: 'sess_tc',
        taskId: 'task_tc',
        turnNodeId: 'wrong_turn',
        piDelta: { piSessionManager: pi, committedEntryIds: [] },
        assistantEntryId: astId,
        toolCalls: [{ toolCallId: 'tc_1', toolName: 'edit', args: { path: 'a.ts' } }],
        now: 1_260,
      })
    ).rejects.toThrow(TaskStateTransitionError);

    // Valid transition: pending -> running -> completed for tc_1; pending -> running for tc_2
    const pendingRes = await coordinator.recordAssistantToolCallsPending({
      sessionId: 'sess_tc',
      taskId: 'task_tc',
      turnNodeId: 'turn_tc',
      piDelta: { piSessionManager: pi, committedEntryIds: [] },
      assistantEntryId: astId,
      toolCalls: [
        { toolCallId: 'tc_1', toolName: 'edit', args: { path: 'a.ts' } },
        { toolCallId: 'tc_2', toolName: 'bash', args: { command: 'rg foo' } },
      ],
      now: 1_260,
    });
    expect(pendingRes.persistedContextEntries).toHaveLength(2);
    expect(pendingRes.toolCalls.map((r) => r.status)).toEqual(['pending', 'pending']);

    const running1 = await coordinator.markToolCallRunning({
      sessionId: 'sess_tc',
      taskId: 'task_tc',
      turnNodeId: 'turn_tc',
      assistantEntryId: astId,
      toolCallId: 'tc_1',
      now: 1_270,
    });
    expect(running1?.status).toBe('running');

    const completed1 = await coordinator.completeToolCall({
      sessionId: 'sess_tc',
      taskId: 'task_tc',
      turnNodeId: 'turn_tc',
      assistantEntryId: astId,
      toolCallId: 'tc_1',
      status: 'completed',
      resultContent: [{ type: 'text', text: 'Edited a.ts' }],
      resultDetails: null,
      isError: false,
      interrupted: false,
      errorMessage: null,
      durationMs: 10,
      now: 1_280,
    });
    expect(completed1?.status).toBe('completed');

    await coordinator.markToolCallRunning({
      sessionId: 'sess_tc',
      taskId: 'task_tc',
      turnNodeId: 'turn_tc',
      assistantEntryId: astId,
      toolCallId: 'tc_2',
      now: 1_285,
    });

    // Simulate hard crash & orphan recovery: tc_2 is marked error(interrupted), tc_1 stays completed
    const recovered = await coordinator.recoverOrphanedRunningTask('sess_tc', 'Worker SIGKILL', 1_500);
    expect(recovered?.task.status).toBe('FAILED');

    const allCalls = await coordinator.listToolCallsBySession('sess_tc');
    const row1 = allCalls.find((r) => r.toolCallId === 'tc_1');
    const row2 = allCalls.find((r) => r.toolCallId === 'tc_2');
    expect(row1?.status).toBe('completed');
    expect(row1?.interrupted).toBe(false);
    expect(row2?.status).toBe('error');
    expect(row2?.isError).toBe(true);
    expect(row2?.interrupted).toBe(true);
    expect(row2?.errorMessage).toBe(INTERRUPTED_TOOL_RESULT_TEXT);
  });
});
