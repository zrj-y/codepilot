import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SessionManager as PiSessionManager,
  type ExtensionAPI,
  type ToolResultEvent,
  type ToolResultEventResult,
} from '@earendil-works/pi-coding-agent';
import {
  ApprovalToolCallPairingError,
  ContextEntryConflictError,
  ContextManager,
  INTERRUPTED_TOOL_RESULT_TEXT,
  PAUSED_SIBLING_TOOL_RESULT_TEXT,
  buildApprovalContinuation,
  canonicalJsonStringify,
  extractToolResultText,
  repairUnmatchedToolCallsInMessages,
  selectActiveContextRows,
  truncateToolDetails,
  truncateToolOutput,
  truncateToolResultContent,
} from './context-manager.js';
import { WORKSPACE_ROOT } from './sandbox/docker-sandbox.js';
import {
  ContextEntryRepository,
  Database,
  SessionRepository,
  ToolCallRepository,
  schema,
  type SessionContextEntryRecord,
} from './storage/index.js';

const openPgliteInstances: PGlite[] = [];

afterEach(async () => {
  while (openPgliteInstances.length > 0) {
    const client = openPgliteInstances.pop();
    if (client) {
      await client.close();
    }
  }
});

async function createTestHarness(options?: {
  maxToolOutputChars?: number;
  maxToolDetailsChars?: number;
  passDb?: boolean;
}) {
  const pglite = new PGlite();
  openPgliteInstances.push(pglite);
  const drizzleDb = drizzle(pglite, { schema });
  const db = new Database({ drizzleDb });
  await db.init();

  const sessions = new SessionRepository(db);
  const contextEntryRepo = new ContextEntryRepository(db);
  const manager = new ContextManager({
    contextEntryRepo,
    ...(options?.passDb === false ? {} : { db }),
    maxToolOutputChars: options?.maxToolOutputChars,
    maxToolDetailsChars: options?.maxToolDetailsChars,
  });

  return { db, sessions, contextEntryRepo, manager };
}

type AppendableMessage = Parameters<PiSessionManager['appendMessage']>[0];
type AssistantMessagePayload = Extract<AppendableMessage, { role: 'assistant' }>;
type ToolResultMessagePayload = Extract<AppendableMessage, { role: 'toolResult' }>;

const ZERO_USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function makeUserMessage(text: string): AppendableMessage {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
  };
}

function makeAssistantTextMessage(text: string): AssistantMessagePayload {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-3-7-sonnet',
    usage: ZERO_USAGE,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
}

function makeAssistantToolCallsMessage(
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>
): AssistantMessagePayload {
  return {
    role: 'assistant',
    content: toolCalls.map((call) => ({
      type: 'toolCall' as const,
      id: call.id,
      name: call.name,
      arguments: call.arguments,
    })),
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-3-7-sonnet',
    usage: ZERO_USAGE,
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function makeToolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  isError = false
): ToolResultMessagePayload {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError,
    timestamp: Date.now(),
  };
}

function createFakeExtensionHost() {
  const handlers = new Map<string, Array<(event: unknown, ctx?: unknown) => unknown>>();
  const abort = vi.fn();
  const pi = {
    on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    abort,
    async emit(eventName: string, event: unknown, ctx: unknown = { abort }) {
      const list = handlers.get(eventName) ?? [];
      let lastResult: unknown;
      for (const handler of list) {
        lastResult = await handler(event, ctx);
      }
      return lastResult;
    },
  };
}

describe('ContextManager', () => {
  describe('hydration and compaction-aware loading', () => {
    it('hydrates an empty session cleanly preserving POSIX /workspace cwd on all platforms', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_empty_1' });

      const hydrated = await manager.hydratePiSession('sess_empty_1');
      expect(hydrated.loadedEntryCount).toBe(0);
      expect(hydrated.loadedEntryIds).toEqual([]);
      expect(hydrated.sessionManager.getSessionId()).toBe('sess_empty_1');
      expect(hydrated.sessionManager.getCwd()).toBe(WORKSPACE_ROOT);
      expect(hydrated.sessionManager.getHeader()?.cwd).toBe(WORKSPACE_ROOT);
      expect(hydrated.sessionManager.buildSessionContext().messages).toEqual([]);
      expect(manager.getStaticSystemPrompt()).toContain('/workspace');
    });

    it('persists entries and hydrates multi-turn messages back into PiSessionManager', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_hydrate_1' });

      const sourcePi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_hydrate_1' });
      const u1 = sourcePi.appendMessage(makeUserMessage('hello world'));
      const a1 = sourcePi.appendMessage(makeAssistantTextMessage('hi there'));

      const persisted = await manager.persistDeltaEntries('sess_hydrate_1', sourcePi, []);
      expect(persisted.map((r) => r.entryId)).toEqual([u1, a1]);

      const hydrated = await manager.hydratePiSession('sess_hydrate_1');
      expect(hydrated.loadedEntryCount).toBe(2);
      expect(hydrated.loadedEntryIds).toEqual([u1, a1]);
      expect(hydrated.sessionManager.getCwd()).toBe(WORKSPACE_ROOT);

      const ctx = hydrated.sessionManager.buildSessionContext();
      expect(ctx.messages).toHaveLength(2);
      expect(ctx.messages[0].role).toBe('user');
      expect(ctx.messages[1].role).toBe('assistant');
    });

    it('trims history before payload.firstKeptEntryId while keeping compaction summary and post-compaction entries', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_compact_1' });

      const sourcePi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_compact_1' });
      const e1 = sourcePi.appendMessage(makeUserMessage('old turn 1'));
      const e2 = sourcePi.appendMessage(makeAssistantTextMessage('old reply 1'));
      const e3 = sourcePi.appendMessage(makeUserMessage('kept turn 2'));
      const e4 = sourcePi.appendMessage(makeAssistantTextMessage('kept reply 2'));
      const compId = sourcePi.appendCompaction('Summary of old turn 1', e3, 2500);
      const e5 = sourcePi.appendMessage(makeUserMessage('post compaction turn'));

      await manager.persistDeltaEntries('sess_compact_1', sourcePi, []);

      const hydrated = await manager.hydratePiSession('sess_compact_1');
      expect(hydrated.loadedEntryIds).toEqual([e3, e4, compId, e5]);
      expect(hydrated.loadedEntryIds).not.toContain(e1);
      expect(hydrated.loadedEntryIds).not.toContain(e2);

      const messages = hydrated.sessionManager.buildSessionContext().messages;
      expect(messages.map((m) => m.role)).toEqual([
        'compactionSummary',
        'user',
        'assistant',
        'user',
      ]);
    });

    it('trims cleanly from compaction entry when firstKeptEntryId is null or missing', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_compact_null' });

      const sourcePi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_compact_null' });
      sourcePi.appendMessage(makeUserMessage('old 1'));
      sourcePi.appendMessage(makeAssistantTextMessage('old 2'));
      const compId = sourcePi.appendCompaction('Summary of everything prior', null, 1200);
      const afterId = sourcePi.appendMessage(makeUserMessage('fresh prompt'));

      await manager.persistDeltaEntries('sess_compact_null', sourcePi, []);
      const hydrated = await manager.hydratePiSession('sess_compact_null');
      expect(hydrated.loadedEntryIds).toEqual([compId, afterId]);

      const messages = hydrated.sessionManager.buildSessionContext().messages;
      expect(messages.map((m) => m.role)).toEqual(['compactionSummary', 'user']);

      const missingTargetRows: SessionContextEntryRecord[] = [
        {
          seq: 1,
          sessionId: 's',
          entryId: 'e1',
          parentEntryId: null,
          entryType: 'message',
          payload: {},
          createdAt: 1,
        },
        {
          seq: 2,
          sessionId: 's',
          entryId: 'c1',
          parentEntryId: 'e1',
          entryType: 'compaction',
          payload: { firstKeptEntryId: 'does_not_exist' },
          createdAt: 2,
        },
        {
          seq: 3,
          sessionId: 's',
          entryId: 'e2',
          parentEntryId: 'c1',
          entryType: 'message',
          payload: {},
          createdAt: 3,
        },
      ];
      expect(selectActiveContextRows(missingTargetRows).map((r) => r.entryId)).toEqual([
        'c1',
        'e2',
      ]);
    });

    it('does not let a compaction on an abandoned branch trim the active branch', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_branch_compact' });

      const sourcePi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_branch_compact' });
      const rootId = sourcePi.appendMessage(makeUserMessage('root prompt'));
      const replyA = sourcePi.appendMessage(makeAssistantTextMessage('branch A reply'));
      const compA = sourcePi.appendCompaction('Branch A summary', replyA, 900);

      // Rewind to rootId and create an uncompacted active branch B
      sourcePi.branch(rootId);
      const replyB = sourcePi.appendMessage(makeAssistantTextMessage('branch B reply'));

      await manager.persistDeltaEntries('sess_branch_compact', sourcePi, []);
      const hydrated = await manager.hydratePiSession('sess_branch_compact');

      expect(hydrated.loadedEntryIds).toEqual([rootId, replyA, compA, replyB]);
      const messages = hydrated.sessionManager.buildSessionContext().messages;
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe('user');
      expect(messages[1].role).toBe('assistant');
    });
  });

  describe('delta persistence, NUL sanitization, transactions, idempotency, and conflicts', () => {
    it('persists only delta entries in order and handles repeated no-op calls', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_delta_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_delta_1' });
      const id1 = pi.appendMessage(makeUserMessage('turn 1'));
      const first = await manager.persistDeltaEntries('sess_delta_1', pi, []);
      expect(first.map((r) => r.entryId)).toEqual([id1]);

      const noop = await manager.persistDeltaEntries('sess_delta_1', pi, [id1]);
      expect(noop).toEqual([]);

      const id2 = pi.appendMessage(makeAssistantTextMessage('reply 1'));
      const second = await manager.persistDeltaEntries('sess_delta_1', pi, [id1]);
      expect(second.map((r) => r.entryId)).toEqual([id2]);

      const rows = await contextEntryRepo.listBySession('sess_delta_1');
      expect(rows.map((r) => r.entryId)).toEqual([id1, id2]);
    });

    it('strips PostgreSQL-incompatible \\u0000 NUL characters from strings and object keys idempotently', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_nul_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_nul_1' });
      pi.appendMessage(makeUserMessage('binary\u0000output\u0000here'));
      const callId = pi.appendMessage(
        makeAssistantToolCallsMessage([
          {
            id: 'tc_nul',
            name: 'bash',
            arguments: { 'key\u0000name': 'val\u0000ue' },
          },
        ])
      );

      const persisted = await manager.persistDeltaEntries('sess_nul_1', pi, []);
      expect(persisted).toHaveLength(2);

      // Re-persisting raw entry with NUL bytes must compare equal and succeed idempotently
      const again = await manager.persistEntry('sess_nul_1', pi.getEntry(callId)!);
      expect(again.entryId).toBe(callId);

      const hydrated = await manager.hydratePiSession('sess_nul_1');
      const userMsg = hydrated.sessionManager.buildSessionContext().messages[0];
      expect(JSON.stringify(userMsg)).toContain('binaryoutputhere');
      expect(JSON.stringify(userMsg)).not.toContain('\\u0000');
    });

    it('participates in an external transaction and rolls back when outer tx fails', async () => {
      const { db, sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_tx_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_tx_1' });
      pi.appendMessage(makeUserMessage('must roll back'));

      await expect(
        db.transaction(async (tx) => {
          await manager.persistDeltaEntries('sess_tx_1', pi, [], tx);
          throw new Error('simulated outer failure');
        })
      ).rejects.toThrow('simulated outer failure');

      expect(await contextEntryRepo.listBySession('sess_tx_1')).toEqual([]);

      await db.transaction(async (tx) => {
        await manager.persistDeltaEntries('sess_tx_1', pi, [], tx);
      });
      expect(await contextEntryRepo.listBySession('sess_tx_1')).toHaveLength(1);
    });

    it('treats identical (session_id, entry_id) writes with reordered keys and undefined fields as idempotent', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_idem_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_idem_1' });
      const entryId = pi.appendMessage(makeUserMessage('idempotent payload'));
      const originalEntry = pi.getEntry(entryId)!;

      const reversedPayload: Record<string, unknown> = {};
      for (const key of Object.keys(originalEntry).reverse()) {
        reversedPayload[key] = (originalEntry as unknown as Record<string, unknown>)[key];
      }
      await contextEntryRepo.insertIgnoreConflict({
        sessionId: 'sess_idem_1',
        entryId,
        parentEntryId: originalEntry.parentId,
        entryType: originalEntry.type,
        payload: reversedPayload,
      });

      expect(canonicalJsonStringify({ a: 1, b: undefined, c: { z: 2, x: 1 } })).toBe(
        canonicalJsonStringify({ c: { x: 1, z: 2 }, a: 1 })
      );

      const entryWithUndefined = {
        ...structuredClone(originalEntry),
        extraUndefined: undefined,
      } as typeof originalEntry;

      const persisted = await manager.persistEntry('sess_idem_1', entryWithUndefined);
      expect(persisted.entryId).toBe(entryId);
    });

    it('throws ContextEntryConflictError on payload, type, or parent conflict and rolls back batch', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_conflict_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_conflict_1' });
      const id1 = pi.appendMessage(makeUserMessage('original text'));
      await manager.persistDeltaEntries('sess_conflict_1', pi, []);

      const id2 = pi.appendMessage(makeAssistantTextMessage('new entry that must roll back'));
      const tamperedEntry1 = structuredClone(pi.getEntry(id1)!) as Extract<
        ReturnType<PiSessionManager['getEntries']>[number],
        { type: 'message' }
      >;
      tamperedEntry1.message = makeUserMessage('tampered text');

      const fakePi = {
        getEntries: () => [tamperedEntry1, pi.getEntry(id2)!],
      } as unknown as PiSessionManager;

      await expect(
        manager.persistDeltaEntries('sess_conflict_1', fakePi, [])
      ).rejects.toBeInstanceOf(ContextEntryConflictError);

      const rows = await contextEntryRepo.listBySession('sess_conflict_1');
      expect(rows.map((r) => r.entryId)).toEqual([id1]);

      const typeMismatch = {
        ...structuredClone(pi.getEntry(id1)!),
        type: 'custom_message',
      } as unknown as ReturnType<PiSessionManager['getEntries']>[number];
      await expect(manager.persistEntry('sess_conflict_1', typeMismatch)).rejects.toBeInstanceOf(
        ContextEntryConflictError
      );
    });

    it('serializes concurrent CheckpointSyncer calls and does not advance committedEntryIds on failure', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_syncer_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_syncer_1' });
      const id1 = pi.appendMessage(makeUserMessage('one'));

      let releaseFirstWrite!: () => void;
      const firstWriteStarted = new Promise<void>((resolve) => {
        const origInsert = contextEntryRepo.insertIgnoreConflict.bind(contextEntryRepo);
        let callCount = 0;
        vi.spyOn(contextEntryRepo, 'insertIgnoreConflict').mockImplementation(async (input, tx) => {
          callCount += 1;
          if (callCount === 1) {
            resolve();
            await new Promise<void>((r) => {
              releaseFirstWrite = r;
            });
          }
          return origInsert(input, tx);
        });
      });

      const syncer = manager.createCheckpointSyncer('sess_syncer_1', pi);
      const p1 = syncer.syncCheckpoint();
      await firstWriteStarted;

      const id2 = pi.appendMessage(makeAssistantTextMessage('two'));
      const p2 = syncer.syncCheckpoint();
      releaseFirstWrite();

      const [r1, r2] = await Promise.all([p1, p2]);
      vi.restoreAllMocks();
      expect(r1.map((r) => r.entryId)).toEqual([id1]);
      expect(r2.map((r) => r.entryId)).toEqual([id2]);
      expect(syncer.getCommittedEntryIds()).toEqual([id1, id2]);

      const id3 = pi.appendMessage(makeUserMessage('three'));
      const originalId3 = pi.getEntry(id3)!;
      await contextEntryRepo.insertIgnoreConflict({
        sessionId: 'sess_syncer_1',
        entryId: id3,
        parentEntryId: originalId3.parentId,
        entryType: originalId3.type,
        payload: { different: true },
      });

      await expect(syncer.syncCheckpoint()).rejects.toBeInstanceOf(ContextEntryConflictError);
      expect(syncer.getCommittedEntryIds()).toEqual([id1, id2]);
    });
  });

  describe('lightweight tool result truncation and checkpoint error abortion', () => {
    it('enforces maxChars strictly (including budget <= 0), preserves head+tail, and respects UTF-16 surrogate pairs', () => {
      expect(truncateToolOutput('short', 100)).toBe('short');
      expect(truncateToolOutput('non-empty', 0)).toBe('');
      expect(truncateToolOutput('non-empty', -5)).toBe('');

      const longText = 'A'.repeat(200) + 'B'.repeat(200);
      const truncated = truncateToolOutput(longText, 120);
      expect(truncated.length).toBeLessThanOrEqual(120);
      expect(truncated.startsWith('A')).toBe(true);
      expect(truncated.endsWith('B')).toBe(true);
      expect(truncated).toContain('[truncated ');

      expect(truncateToolOutput('abcdefghij', 5)).toBe('abcde');

      const emojiText = '😀'.repeat(80);
      const truncatedEmoji = truncateToolOutput(emojiText, 60);
      expect(truncatedEmoji.length).toBeLessThanOrEqual(60);
      expect(truncatedEmoji).toBe(truncatedEmoji.toWellFormed());
    });

    it('preserves diagnostic/error lines from the omitted middle while strictly respecting maxChars', () => {
      const infoLine = (i: number) =>
        `[INFO] seq=${String(i).padStart(3, '0')} event_id=evt-${i} status=OK payload=xxxxxxxxxx`;
      const lines = [
        ...Array.from({ length: 100 }, (_, i) => infoLine(i + 1)),
        '[ERROR] seq=101 currency=eur expected=2200 got=2000',
        '[ERROR] seq=102 tz=-05:00 expected_day=2026-03-11 got_day=2026-03-10',
        ...Array.from({ length: 100 }, (_, i) => infoLine(i + 103)),
      ];
      const noisyOutput = lines.join('\n');
      const truncated = truncateToolOutput(noisyOutput, 2000);

      expect(truncated.length).toBeLessThanOrEqual(2000);
      expect(truncated).toContain('[ERROR] seq=101 currency=eur expected=2200 got=2000');
      expect(truncated).toContain('[ERROR] seq=102 tz=-05:00 expected_day=2026-03-11 got_day=2026-03-10');
      expect(truncated).toContain('preserved error lines');
      expect(truncated).toContain('seq=001');
      expect(truncated).toContain('seq=202');
    });

    it('truncates multi-block tool_result content strictly within maxChars even when individual block shares hit 0', () => {
      const content: ToolResultEvent['content'] = [
        { type: 'text', text: 'X'.repeat(600) },
        { type: 'image', data: 'base64data', mimeType: 'image/png' },
        { type: 'text', text: 'Y'.repeat(400) },
      ];

      const res = truncateToolResultContent(content, 200);
      expect(res.modified).toBe(true);
      expect(res.content[1]).toEqual({ type: 'image', data: 'base64data', mimeType: 'image/png' });

      const totalChars = res.content
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .reduce((sum, b) => sum + b.text.length, 0);
      expect(totalChars).toBeLessThanOrEqual(200);

      // Many blocks where floor((maxChars * blockLen) / total) === 0 for most blocks
      const manyBlocks: ToolResultEvent['content'] = Array.from({ length: 40 }, () => ({
        type: 'text' as const,
        text: '01234567890123456789',
      }));
      const manyRes = truncateToolResultContent(manyBlocks, 15);
      expect(manyRes.modified).toBe(true);
      const manyTotal = manyRes.content
        .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
        .reduce((sum, b) => sum + b.text.length, 0);
      expect(manyTotal).toBeLessThanOrEqual(15);

      const untouched = truncateToolResultContent([{ type: 'text', text: 'ok' }], 200);
      expect(untouched.modified).toBe(false);
    });

    it('replaces circular/unserializable details with a safe JSONB-compatible placeholder', async () => {
      const small = truncateToolDetails({ exitCode: 0, file: 'a.ts' }, 500);
      expect(small.modified).toBe(false);
      expect(small.details).toEqual({ exitCode: 0, file: 'a.ts' });

      const big = truncateToolDetails({ bigLog: 'Z'.repeat(2000) }, 150);
      expect(big.modified).toBe(true);
      expect(big.details).toMatchObject({
        truncated: true,
        originalChars: expect.any(Number),
      });
      expect((big.details as { preview: string }).preview.length).toBeLessThanOrEqual(150);

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const circRes = truncateToolDetails(circular, 500);
      expect(circRes.modified).toBe(true);
      expect(circRes.details).toMatchObject({
        truncated: true,
        unserializable: true,
      });
      expect(() => JSON.stringify(circRes.details)).not.toThrow();
    });

    it('extractToolResultText joins text blocks and applies the truncation budget', () => {
      const text = extractToolResultText(
        [
          { type: 'text', text: 'line1-' + 'A'.repeat(200) },
          { type: 'image', data: 'abc', mimeType: 'image/png' },
          { type: 'text', text: 'line2-' + 'B'.repeat(200) },
        ],
        120
      );
      expect(text.length).toBeLessThanOrEqual(120);
      expect(text.startsWith('line1-')).toBe(true);
      expect(text.endsWith('B')).toBe(true);
    });

    it('exempts built-in tool details while truncating non-built-in tool details, and aborts session on checkpoint failure', async () => {
      const { sessions, manager } = await createTestHarness({
        maxToolOutputChars: 120,
        maxToolDetailsChars: 80,
      });
      await sessions.insert({ id: 'sess_ext_1' });

      let shouldFailCheckpoint = false;
      const onCheckpoint = vi.fn(async () => {
        if (shouldFailCheckpoint) {
          throw new Error('db connection lost');
        }
      });
      const onCheckpointError = vi.fn();

      const extFactory = manager.createContextExtension({
        onCheckpoint,
        onCheckpointError,
      });
      const host = createFakeExtensionHost();
      extFactory(host.pi);

      // Built-in `edit` tool with large `details.diff` -> details MUST stay untouched!
      const builtinEditRes = await host.emit('tool_result', {
        type: 'tool_result',
        toolName: 'edit',
        toolCallId: 'tc_edit',
        input: { path: 'a.ts', oldText: 'a', newText: 'b' },
        content: [{ type: 'text', text: 'Edited a.ts' }],
        details: { diff: '+'.repeat(500), firstChangedLine: 1 },
        isError: false,
      } as unknown as ToolResultEvent);
      expect(builtinEditRes).toBeUndefined();

      // Oversized content + structuredContent on `bash` -> truncates content, leaves built-in details untouched, drops structuredContent
      const largeContentRes = (await host.emit('tool_result', {
        type: 'tool_result',
        toolName: 'bash',
        toolCallId: 'tc_2',
        input: { command: 'cat huge.log' },
        content: [{ type: 'text', text: 'L'.repeat(500) }],
        details: { truncation: { note: 'N'.repeat(300) } } as unknown as undefined,
        structuredContent: { output: 'L'.repeat(500) },
        isError: false,
      } satisfies ToolResultEvent)) as ToolResultEventResult;
      expect(largeContentRes).toBeDefined();
      expect((largeContentRes.content![0] as { text: string }).text.length).toBeLessThanOrEqual(120);
      expect(largeContentRes.structuredContent).toBeUndefined();
      expect(largeContentRes.details).toBeUndefined();

      // Non-built-in MCP tool with oversized details -> truncates details
      const mcpDetailsRes = (await host.emit('tool_result', {
        type: 'tool_result',
        toolName: 'mcp__github__get_issue',
        toolCallId: 'tc_3',
        input: {},
        content: [{ type: 'text', text: 'ok' }],
        details: { blob: 'D'.repeat(400) },
        isError: false,
      } satisfies ToolResultEvent)) as ToolResultEventResult;
      expect(mcpDetailsRes.content).toBeUndefined();
      expect(mcpDetailsRes.details).toMatchObject({ truncated: true });

      // Healthy checkpoints
      await host.emit('turn_end', { type: 'turn_end' });
      await host.emit('session_compact', { type: 'session_compact' });
      expect(onCheckpoint).toHaveBeenCalledTimes(2);
      expect(host.abort).not.toHaveBeenCalled();

      // Failing checkpoint aborts the run and reports the error. Pi's runner swallows the
      // rethrow, so the stop is ctx.abort(), not a rejected emit or a later tool_call block.
      shouldFailCheckpoint = true;
      let swallowed: unknown;
      try {
        await host.emit('turn_end', { type: 'turn_end' });
      } catch (err) {
        swallowed = err;
      }
      expect(swallowed).toBeInstanceOf(Error);
      expect((swallowed as Error).message).toBe('db connection lost');
      expect(host.abort).toHaveBeenCalledTimes(1);
      expect(onCheckpointError).toHaveBeenCalledWith(expect.any(Error), 'turn_end');

      host.abort.mockClear();
      onCheckpointError.mockClear();
      swallowed = undefined;
      try {
        await host.emit('session_compact', { type: 'session_compact' });
      } catch (err) {
        swallowed = err;
      }
      expect(swallowed).toBeInstanceOf(Error);
      expect(host.abort).toHaveBeenCalledTimes(1);
      expect(onCheckpointError).toHaveBeenCalledWith(expect.any(Error), 'session_compact');
    });
  });

  describe('strict approval toolCall -> toolResult pairing', () => {
    it('replaces placeholder toolResult on APPROVE without duplicating output in promptText, and handles idempotent retries', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_appr_1' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_appr_1' });
      pi.appendMessage(makeUserMessage('push the commit'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_push', name: 'bash', arguments: { command: 'git push origin main' } },
        ])
      );
      const placeholderId = pi.appendMessage(
        makeToolResultMessage('tc_push', 'bash', 'WAITING_APPROVAL:appr_1:git push', true)
      );
      await manager.persistDeltaEntries('sess_appr_1', pi, []);

      const result = await manager.applyApprovalOutcome({
        sessionId: 'sess_appr_1',
        approval: {
          toolCallId: 'tc_push',
          toolName: 'bash',
          commandOrArgs: 'git push origin main',
        },
        decision: 'APPROVE',
        reason: 'LGTM',
        execOutcome: {
          isError: false,
          output: 'UNIQUE_PUSH_STDOUT_MARKER_12345',
        },
      });

      expect(result.messageRole).toBe('system');
      expect(result.patchedEntryId).not.toBe(placeholderId);
      expect(result.persistedEntryIds).toEqual([result.patchedEntryId]);
      expect(result.displayContent).toContain('APPROVED');
      expect(result.displayContent).toContain('UNIQUE_PUSH_STDOUT_MARKER_12345');
      // promptText must NOT duplicate the tool execution output
      expect(result.promptText).not.toContain('UNIQUE_PUSH_STDOUT_MARKER_12345');

      const allRowsAfterFirst = await contextEntryRepo.listBySession('sess_appr_1');
      expect(allRowsAfterFirst).toHaveLength(4);

      // Crash-retry with identical approval outcome returns idempotently without creating a new branch
      const retryResult = await manager.applyApprovalOutcome({
        sessionId: 'sess_appr_1',
        approval: {
          toolCallId: 'tc_push',
          toolName: 'bash',
          commandOrArgs: 'git push origin main',
        },
        decision: 'APPROVE',
        reason: 'LGTM',
        execOutcome: {
          isError: false,
          output: 'UNIQUE_PUSH_STDOUT_MARKER_12345',
        },
      });
      expect(retryResult.patchedEntryId).toBe(result.patchedEntryId);
      expect(retryResult.persistedEntryIds).toEqual([]);
      expect(await contextEntryRepo.listBySession('sess_appr_1')).toHaveLength(4);

      // Conflicting decision on an already-resolved toolResult must throw ApprovalToolCallPairingError
      await expect(
        manager.applyApprovalOutcome({
          sessionId: 'sess_appr_1',
          approval: {
            toolCallId: 'tc_push',
            toolName: 'bash',
            commandOrArgs: 'git push origin main',
          },
          decision: 'REJECT',
          reason: 'changed mind too late',
        })
      ).rejects.toBeInstanceOf(ApprovalToolCallPairingError);

      const rehydrated = await manager.hydratePiSession('sess_appr_1');
      const toolResults = rehydrated.sessionManager
        .buildSessionContext()
        .messages.filter(
          (m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult'
        );
      expect(toolResults).toHaveLength(1);
      expect(toolResults[0].toolCallId).toBe('tc_push');
      expect(toolResults[0].isError).toBe(false);
      expect(toolResults[0].content).toEqual([
        { type: 'text', text: 'UNIQUE_PUSH_STDOUT_MARKER_12345' },
      ]);
    });

    it('requires execOutcome on APPROVE and bounds oversized commandOrArgs and reason strings', async () => {
      const { sessions, manager } = await createTestHarness({ maxToolOutputChars: 240 });
      await sessions.insert({ id: 'sess_appr_bounds' });

      expect(() =>
        buildApprovalContinuation({
          approval: { toolCallId: 'tc_1', toolName: 'bash', commandOrArgs: 'rm -rf x' },
          decision: 'APPROVE',
        })
      ).toThrow(/execOutcome is required/);

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_appr_bounds' });
      pi.appendMessage(makeUserMessage('run huge command'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_huge', name: 'bash', arguments: { command: 'C'.repeat(2000) } },
        ])
      );
      pi.appendMessage(makeToolResultMessage('tc_huge', 'bash', 'WAITING_APPROVAL:appr_h', true));
      await manager.persistDeltaEntries('sess_appr_bounds', pi, []);

      await expect(
        manager.applyApprovalOutcome({
          sessionId: 'sess_appr_bounds',
          approval: { toolCallId: 'tc_huge', toolName: 'bash', commandOrArgs: 'C'.repeat(2000) },
          decision: 'APPROVE',
        })
      ).rejects.toThrow(/execOutcome is required/);

      const rejectRes = await manager.applyApprovalOutcome({
        sessionId: 'sess_appr_bounds',
        approval: { toolCallId: 'tc_huge', toolName: 'bash', commandOrArgs: 'C'.repeat(2000) },
        decision: 'REJECT',
        reason: 'R'.repeat(2000),
      });

      expect(rejectRes.displayContent.length).toBeLessThanOrEqual(240);
      expect(rejectRes.promptText.length).toBeLessThanOrEqual(240);

      const rehydrated = await manager.hydratePiSession('sess_appr_bounds');
      const toolResult = rehydrated.sessionManager
        .buildSessionContext()
        .messages.find(
          (m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult'
        )!;
      expect((toolResult.content[0] as { text: string }).text.length).toBeLessThanOrEqual(240);
    });

    it('marks isError=true and truncates oversized execution output on failed APPROVE', async () => {
      const { sessions, manager } = await createTestHarness({ maxToolOutputChars: 140 });
      await sessions.insert({ id: 'sess_appr_err' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_appr_err' });
      pi.appendMessage(makeUserMessage('run risky command'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_fail', name: 'bash', arguments: { command: 'rm -rf /tmp/foo' } },
        ])
      );
      pi.appendMessage(makeToolResultMessage('tc_fail', 'bash', 'WAITING_APPROVAL:appr_2', true));
      await manager.persistDeltaEntries('sess_appr_err', pi, []);

      await manager.applyApprovalOutcome({
        sessionId: 'sess_appr_err',
        approval: {
          toolCallId: 'tc_fail',
          toolName: 'bash',
          commandOrArgs: 'rm -rf /tmp/foo',
        },
        decision: 'APPROVE',
        execOutcome: {
          isError: true,
          output: 'ERR_START:' + 'X'.repeat(500) + ':ERR_END',
        },
      });

      const rehydrated = await manager.hydratePiSession('sess_appr_err');
      const toolResult = rehydrated.sessionManager
        .buildSessionContext()
        .messages.find(
          (m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult'
        )!;
      expect(toolResult.isError).toBe(true);
      const text = (toolResult.content[0] as { text: string }).text;
      expect(text.length).toBeLessThanOrEqual(140);
      expect(text.startsWith('ERR_START:')).toBe(true);
      expect(text.endsWith(':ERR_END')).toBe(true);
    });

    it('rewrites security-ext paused sibling placeholders (both before and after target) so the model knows to re-invoke them', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_paused_siblings' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_paused_siblings' });
      pi.appendMessage(makeUserMessage('run batch'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_before', name: 'read', arguments: { path: 'a.ts' } },
          { id: 'tc_target', name: 'bash', arguments: { command: 'git push' } },
          { id: 'tc_after', name: 'write', arguments: { path: 'b.ts', content: 'x' } },
        ])
      );
      pi.appendMessage(
        makeToolResultMessage(
          'tc_before',
          'read',
          'WAITING_APPROVAL:appr_99:Session paused awaiting human approval.',
          true
        )
      );
      pi.appendMessage(
        makeToolResultMessage('tc_target', 'bash', 'WAITING_APPROVAL:appr_99:git push risk', true)
      );
      pi.appendMessage(
        makeToolResultMessage(
          'tc_after',
          'write',
          'WAITING_APPROVAL:appr_99:Session paused awaiting human approval.',
          true
        )
      );
      await manager.persistDeltaEntries('sess_paused_siblings', pi, []);

      await manager.applyApprovalOutcome({
        sessionId: 'sess_paused_siblings',
        approval: { toolCallId: 'tc_target', toolName: 'bash', commandOrArgs: 'git push' },
        decision: 'APPROVE',
        execOutcome: { isError: false, output: 'pushed ok' },
      });

      const rehydrated = await manager.hydratePiSession('sess_paused_siblings');
      const toolResults = rehydrated.sessionManager
        .buildSessionContext()
        .messages.filter(
          (m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult'
        );

      expect(toolResults.map((r) => r.toolCallId)).toEqual(['tc_before', 'tc_target', 'tc_after']);
      expect((toolResults[0].content[0] as { text: string }).text).toBe(
        PAUSED_SIBLING_TOOL_RESULT_TEXT
      );
      expect(toolResults[0].isError).toBe(true);
      expect((toolResults[1].content[0] as { text: string }).text).toBe('pushed ok');
      expect(toolResults[1].isError).toBe(false);
      expect((toolResults[2].content[0] as { text: string }).text).toBe(
        PAUSED_SIBLING_TOOL_RESULT_TEXT
      );
      expect(toolResults[2].isError).toBe(true);
    });

    it('preserves sibling toolResults and non-message entries (custom_message, custom, usage, label) when branching or appending', async () => {
      const { sessions, manager } = await createTestHarness();
      await sessions.insert({ id: 'sess_non_msg' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_non_msg' });
      pi.appendMessage(makeUserMessage('run three tools'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_1', name: 'read', arguments: { path: 'a.ts' } },
          { id: 'tc_2', name: 'bash', arguments: { command: 'git push origin feat' } },
          { id: 'tc_3', name: 'bash', arguments: { command: 'rm -rf dist' } },
        ])
      );
      pi.appendMessage(makeToolResultMessage('tc_1', 'read', 'file content', false));
      const p2 = pi.appendMessage(
        makeToolResultMessage('tc_2', 'bash', 'WAITING_APPROVAL:a2:git push', true)
      );
      pi.appendCustomEntry('audit_ext', { tag: 'after_p2' });
      pi.appendCustomMessageEntry('hint_ext', 'Extension context note', false);
      pi.appendUsage('cache_warm', 'anthropic', 'claude-3-7-sonnet', ZERO_USAGE);
      pi.appendLabelChange(p2, 'approved-target');
      pi.appendMessage(makeToolResultMessage('tc_3', 'bash', 'WAITING_APPROVAL:a3:rm dist', true));
      await manager.persistDeltaEntries('sess_non_msg', pi, []);

      const firstRes = await manager.applyApprovalOutcome({
        sessionId: 'sess_non_msg',
        approval: { toolCallId: 'tc_2', toolName: 'bash', commandOrArgs: 'git push origin feat' },
        decision: 'APPROVE',
        execOutcome: { isError: false, output: 'pushed feat' },
      });

      const rehydrated = await manager.hydratePiSession('sess_non_msg');
      const activeBranch = rehydrated.sessionManager.getBranch();
      expect(activeBranch.some((e) => e.type === 'custom' && e.customType === 'audit_ext')).toBe(
        true
      );
      expect(
        activeBranch.some((e) => e.type === 'custom_message' && e.customType === 'hint_ext')
      ).toBe(true);
      expect(activeBranch.some((e) => e.type === 'usage' && e.kind === 'cache_warm')).toBe(true);
      // Label targeting p2 was remapped onto patchedEntryId
      expect(rehydrated.sessionManager.getLabel(firstRes.patchedEntryId)).toBe('approved-target');

      const ctxMessages = rehydrated.sessionManager.buildSessionContext().messages;
      expect(ctxMessages.some((m) => m.role === 'custom')).toBe(true);
    });

    it('rejects applyApprovalOutcome when subsequent conversation turns already exist after the placeholder', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_subsequent_turn' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_subsequent_turn' });
      pi.appendMessage(makeUserMessage('turn 1'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_old', name: 'bash', arguments: { command: 'git push' } },
        ])
      );
      pi.appendMessage(
        makeToolResultMessage('tc_old', 'bash', 'WAITING_APPROVAL:appr_old:git push', true)
      );
      pi.appendMessage(makeUserMessage('turn 2 already started'));
      pi.appendMessage(makeAssistantTextMessage('turn 2 reply'));
      await manager.persistDeltaEntries('sess_subsequent_turn', pi, []);

      const beforeCount = (await contextEntryRepo.listBySession('sess_subsequent_turn')).length;

      await expect(
        manager.applyApprovalOutcome({
          sessionId: 'sess_subsequent_turn',
          approval: { toolCallId: 'tc_old', toolName: 'bash', commandOrArgs: 'git push' },
          decision: 'APPROVE',
          execOutcome: { isError: false, output: 'late approval' },
        })
      ).rejects.toBeInstanceOf(ApprovalToolCallPairingError);

      expect((await contextEntryRepo.listBySession('sess_subsequent_turn')).length).toBe(
        beforeCount
      );
    });

    it('throws ApprovalToolCallPairingError when toolCall is missing, on an abandoned branch, or already has a non-placeholder result', async () => {
      const { sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_missing_tc' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_missing_tc' });
      const rootId = pi.appendMessage(makeUserMessage('start'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_abandoned', name: 'bash', arguments: { command: 'git push' } },
        ])
      );
      pi.branch(rootId);
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_normal', name: 'read', arguments: { path: 'a.ts' } },
        ])
      );
      pi.appendMessage(makeToolResultMessage('tc_normal', 'read', 'normal file body', false));
      await manager.persistDeltaEntries('sess_missing_tc', pi, []);

      const beforeCount = (await contextEntryRepo.listBySession('sess_missing_tc')).length;

      await expect(
        manager.applyApprovalOutcome({
          sessionId: 'sess_missing_tc',
          approval: { toolCallId: 'tc_abandoned', toolName: 'bash', commandOrArgs: 'git push' },
          decision: 'APPROVE',
          execOutcome: { isError: false, output: 'ok' },
        })
      ).rejects.toBeInstanceOf(ApprovalToolCallPairingError);

      await expect(
        manager.applyApprovalOutcome({
          sessionId: 'sess_missing_tc',
          approval: { toolCallId: 'tc_normal', toolName: 'read', commandOrArgs: 'a.ts' },
          decision: 'APPROVE',
          execOutcome: { isError: false, output: 'overwrite attempt' },
        })
      ).rejects.toBeInstanceOf(ApprovalToolCallPairingError);

      expect((await contextEntryRepo.listBySession('sess_missing_tc')).length).toBe(beforeCount);
    });

    it('rolls back applyApprovalOutcome writes when passed an external tx that fails', async () => {
      const { db, sessions, manager, contextEntryRepo } = await createTestHarness();
      await sessions.insert({ id: 'sess_appr_tx' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_appr_tx' });
      pi.appendMessage(makeUserMessage('push'));
      pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_tx', name: 'bash', arguments: { command: 'git push' } },
        ])
      );
      pi.appendMessage(makeToolResultMessage('tc_tx', 'bash', 'WAITING_APPROVAL:a_tx', true));
      await manager.persistDeltaEntries('sess_appr_tx', pi, []);

      await expect(
        db.transaction(async (tx) => {
          await manager.applyApprovalOutcome({
            sessionId: 'sess_appr_tx',
            approval: { toolCallId: 'tc_tx', toolName: 'bash', commandOrArgs: 'git push' },
            decision: 'APPROVE',
            execOutcome: { isError: false, output: 'done' },
            tx,
          });
          throw new Error('abort approval tx');
        })
      ).rejects.toThrow('abort approval tx');

      const rows = await contextEntryRepo.listBySession('sess_appr_tx');
      expect(rows).toHaveLength(3);
    });
  });

  describe('hard-crash read-time toolCall repair', () => {
    it('restores completed tool_calls and maps pending/running calls to interrupted error without re-execution', async () => {
      const { db, sessions, manager } = await createTestHarness();
      const toolCalls = new ToolCallRepository(db);
      await sessions.insert({ id: 'sess_crash_repair' });

      const pi = PiSessionManager.inMemory(WORKSPACE_ROOT, { id: 'sess_crash_repair' });
      pi.appendMessage(makeUserMessage('edit app.ts and search docs'));
      const assistantEntryId = pi.appendMessage(
        makeAssistantToolCallsMessage([
          { id: 'tc_edit', name: 'edit', arguments: { path: 'app.ts' } },
          { id: 'tc_search', name: 'bash', arguments: { command: 'rg foo' } },
          { id: 'tc_pending', name: 'read', arguments: { path: 'README.md' } },
        ])
      );
      // Simulate hard crash after assistant + edit completed in tool_calls, before turn_end
      await manager.persistDeltaEntries('sess_crash_repair', pi, []);

      await toolCalls.insertPendingIgnoreConflict({
        sessionId: 'sess_crash_repair',
        assistantEntryId,
        toolCallId: 'tc_edit',
        toolName: 'edit',
        args: { path: 'app.ts' },
      });
      await toolCalls.markRunning('sess_crash_repair', assistantEntryId, 'tc_edit');
      await toolCalls.completeToolCall({
        sessionId: 'sess_crash_repair',
        assistantEntryId,
        toolCallId: 'tc_edit',
        status: 'completed',
        resultContent: [{ type: 'text', text: 'Successfully edited app.ts' }],
        resultDetails: { diff: '+1 -1' },
        isError: false,
        interrupted: false,
        durationMs: 12,
      });

      await toolCalls.insertPendingIgnoreConflict({
        sessionId: 'sess_crash_repair',
        assistantEntryId,
        toolCallId: 'tc_search',
        toolName: 'bash',
        args: { command: 'rg foo' },
      });
      await toolCalls.markRunning('sess_crash_repair', assistantEntryId, 'tc_search');

      await toolCalls.insertPendingIgnoreConflict({
        sessionId: 'sess_crash_repair',
        assistantEntryId,
        toolCallId: 'tc_pending',
        toolName: 'read',
        args: { path: 'README.md' },
      });

      const hydrated = await manager.hydratePiSession('sess_crash_repair');
      expect(hydrated.repairedToolCallIds).toEqual(['tc_edit', 'tc_search', 'tc_pending']);
      // Loaded entries are still only [user, assistant]; repaired toolResults remain delta to be persisted next turn
      expect(hydrated.loadedEntryCount).toBe(2);

      const toolResults = hydrated.sessionManager
        .buildSessionContext()
        .messages.filter(
          (m): m is Extract<typeof m, { role: 'toolResult' }> => m.role === 'toolResult'
        );
      expect(toolResults).toHaveLength(3);

      expect(toolResults[0].toolCallId).toBe('tc_edit');
      expect(toolResults[0].isError).toBe(false);
      expect(toolResults[0].content).toEqual([{ type: 'text', text: 'Successfully edited app.ts' }]);

      expect(toolResults[1].toolCallId).toBe('tc_search');
      expect(toolResults[1].isError).toBe(true);
      expect(toolResults[1].content).toEqual([{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }]);

      expect(toolResults[2].toolCallId).toBe('tc_pending');
      expect(toolResults[2].isError).toBe(true);
      expect(toolResults[2].content).toEqual([{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }]);

      // Next delta persist permanently heals session_context_entries
      const healed = await manager.persistDeltaEntries(
        'sess_crash_repair',
        hydrated.sessionManager,
        hydrated.loadedEntryIds
      );
      expect(healed).toHaveLength(3);

      const rehydrated = await manager.hydratePiSession('sess_crash_repair');
      expect(rehydrated.repairedToolCallIds).toEqual([]);
      expect(rehydrated.loadedEntryCount).toBe(5);
    });

    it('repairs mid-history unmatched tool calls in repairUnmatchedToolCallsInMessages and context hook', async () => {
      const { manager } = await createTestHarness();
      const rawMessages = [
        makeUserMessage('turn 1'),
        makeAssistantToolCallsMessage([
          { id: 'tc_1', name: 'edit', arguments: { path: 'a.ts' } },
          { id: 'tc_2', name: 'bash', arguments: { command: 'npm test' } },
        ]),
        makeToolResultMessage('tc_1', 'edit', 'edited ok', false),
        makeUserMessage('turn 2'),
      ];

      const repaired = repairUnmatchedToolCallsInMessages(rawMessages);
      expect(repaired.modified).toBe(true);
      expect(repaired.repairedToolCallIds).toEqual(['tc_2']);
      expect(repaired.messages).toHaveLength(5);
      const inserted = repaired.messages[3] as Extract<
        (typeof repaired.messages)[number],
        { role: 'toolResult' }
      >;
      expect(inserted.role).toBe('toolResult');
      expect(inserted.toolCallId).toBe('tc_2');
      expect(inserted.isError).toBe(true);
      expect(inserted.content).toEqual([{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }]);
      expect(repaired.messages[4].role).toBe('user');

      // Also verified via context extension hook
      const host = createFakeExtensionHost();
      manager.createContextExtension()(host.pi);
      const hookResult = (await host.emit('context', {
        type: 'context',
        messages: rawMessages,
      })) as { messages?: unknown[] } | undefined;
      expect(hookResult?.messages).toHaveLength(5);
    });
  });
});
