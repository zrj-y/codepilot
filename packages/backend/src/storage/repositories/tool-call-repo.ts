import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { toolCalls } from '../schema.js';
import type { ToolCallRecord } from '../types.js';

export interface InsertPendingToolCallInput {
  sessionId: string;
  taskId?: string | null;
  turnNodeId?: string | null;
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  createdAt?: number;
}

export interface CompleteToolCallRepoInput {
  sessionId: string;
  assistantEntryId: string;
  toolCallId: string;
  status: 'completed' | 'error';
  resultContent?: Array<Record<string, unknown>> | null;
  resultDetails?: unknown | null;
  isError: boolean;
  interrupted?: boolean;
  errorMessage?: string | null;
  durationMs?: number | null;
  completedAt?: number;
}

function stripNullChars(value: string): string {
  return value.includes('\u0000') ? value.replace(/\u0000/g, '') : value;
}

function sanitizeJsonb(value: unknown): unknown {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return stripNullChars(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sanitizeJsonb(item)));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const rawKey of Object.keys(obj)) {
      const prop = obj[rawKey];
      if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        sanitized[stripNullChars(rawKey)] = sanitizeJsonb(prop);
      }
    }
    return sanitized;
  }
  return null;
}

/**
 * Pure single-table Drizzle repository for `tool_calls`.
 * Tracks fine-grained per-tool execution state (`pending` -> `running` -> `completed` | `error`)
 * so completed tool results survive mid-turn crashes while interrupted/in-flight calls can be
 * cleanly finalized or repaired on read without re-executing side effects.
 */
export class ToolCallRepository {
  constructor(private readonly db: Database) {}

  public async insertPendingIgnoreConflict(
    input: InsertPendingToolCallInput,
    tx?: DrizzleDb
  ): Promise<ToolCallRecord | null> {
    const executor = tx ?? this.db.client;
    const now = input.createdAt ?? Date.now();
    const safeArgs = sanitizeJsonb(input.args ?? {}) as Record<string, unknown>;

    const [row] = await executor
      .insert(toolCalls)
      .values({
        sessionId: input.sessionId,
        taskId: input.taskId ?? null,
        turnNodeId: input.turnNodeId ?? null,
        assistantEntryId: input.assistantEntryId,
        toolCallId: input.toolCallId,
        toolName: stripNullChars(input.toolName),
        args: safeArgs,
        status: 'pending',
        resultContent: null,
        resultDetails: null,
        isError: false,
        interrupted: false,
        errorMessage: null,
        durationMs: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      })
      .onConflictDoNothing({
        target: [toolCalls.sessionId, toolCalls.assistantEntryId, toolCalls.toolCallId],
      })
      .returning();

    return row ?? null;
  }

  /**
   * Transitions a `pending` tool call to `running`.
   * Never overwrites a tool call that is already `running`, `completed`, or `error`.
   */
  public async markRunning(
    sessionId: string,
    assistantEntryId: string,
    toolCallId: string,
    now = Date.now(),
    tx?: DrizzleDb
  ): Promise<ToolCallRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(toolCalls)
      .set({
        status: 'running',
        updatedAt: now,
      })
      .where(
        and(
          eq(toolCalls.sessionId, sessionId),
          eq(toolCalls.assistantEntryId, assistantEntryId),
          eq(toolCalls.toolCallId, toolCallId),
          eq(toolCalls.status, 'pending')
        )
      )
      .returning();

    return row ?? null;
  }

  /**
   * Transitions a `pending` or `running` tool call to terminal `completed` or `error`.
   * Never overwrites an already-terminal tool call row.
   */
  public async completeToolCall(
    input: CompleteToolCallRepoInput,
    tx?: DrizzleDb
  ): Promise<ToolCallRecord | null> {
    const executor = tx ?? this.db.client;
    const now = input.completedAt ?? Date.now();
    const safeContent =
      input.resultContent !== undefined && input.resultContent !== null
        ? (sanitizeJsonb(input.resultContent) as Array<Record<string, unknown>>)
        : null;
    const safeDetails =
      input.resultDetails !== undefined && input.resultDetails !== null
        ? sanitizeJsonb(input.resultDetails)
        : null;
    const safeError =
      input.errorMessage !== undefined && input.errorMessage !== null
        ? stripNullChars(input.errorMessage)
        : null;

    const [row] = await executor
      .update(toolCalls)
      .set({
        status: input.status,
        resultContent: safeContent,
        resultDetails: safeDetails,
        isError: input.isError,
        interrupted: Boolean(input.interrupted),
        errorMessage: safeError,
        durationMs: input.durationMs ?? null,
        updatedAt: now,
        completedAt: now,
      })
      .where(
        and(
          eq(toolCalls.sessionId, input.sessionId),
          eq(toolCalls.assistantEntryId, input.assistantEntryId),
          eq(toolCalls.toolCallId, input.toolCallId),
          inArray(toolCalls.status, ['pending', 'running'])
        )
      )
      .returning();

    return row ?? null;
  }

  /**
   * Marks all non-terminal (`pending` / `running`) tool calls for `(sessionId, taskId)`
   * as `error` with `interrupted = true`.
   */
  public async markNonTerminalInterruptedByTask(
    sessionId: string,
    taskId: string,
    errorMessage: string,
    now = Date.now(),
    tx?: DrizzleDb
  ): Promise<ToolCallRecord[]> {
    const executor = tx ?? this.db.client;
    const safeError = stripNullChars(errorMessage);
    return executor
      .update(toolCalls)
      .set({
        status: 'error',
        isError: true,
        interrupted: true,
        errorMessage: safeError,
        resultContent: [{ type: 'text', text: safeError }],
        updatedAt: now,
        completedAt: now,
      })
      .where(
        and(
          eq(toolCalls.sessionId, sessionId),
          eq(toolCalls.taskId, taskId),
          inArray(toolCalls.status, ['pending', 'running'])
        )
      )
      .returning();
  }

  /**
   * Marks all non-terminal (`pending` / `running`) tool calls for `sessionId`
   * as `error` with `interrupted = true`.
   */
  public async markNonTerminalInterruptedBySession(
    sessionId: string,
    errorMessage: string,
    now = Date.now(),
    tx?: DrizzleDb
  ): Promise<ToolCallRecord[]> {
    const executor = tx ?? this.db.client;
    const safeError = stripNullChars(errorMessage);
    return executor
      .update(toolCalls)
      .set({
        status: 'error',
        isError: true,
        interrupted: true,
        errorMessage: safeError,
        resultContent: [{ type: 'text', text: safeError }],
        updatedAt: now,
        completedAt: now,
      })
      .where(
        and(
          eq(toolCalls.sessionId, sessionId),
          inArray(toolCalls.status, ['pending', 'running'])
        )
      )
      .returning();
  }

  public async findByKey(
    sessionId: string,
    assistantEntryId: string,
    toolCallId: string,
    tx?: DrizzleDb
  ): Promise<ToolCallRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(toolCalls)
      .where(
        and(
          eq(toolCalls.sessionId, sessionId),
          eq(toolCalls.assistantEntryId, assistantEntryId),
          eq(toolCalls.toolCallId, toolCallId)
        )
      )
      .limit(1);
    return row ?? null;
  }

  public async listByAssistantEntry(
    sessionId: string,
    assistantEntryId: string,
    tx?: DrizzleDb
  ): Promise<ToolCallRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(toolCalls)
      .where(
        and(
          eq(toolCalls.sessionId, sessionId),
          eq(toolCalls.assistantEntryId, assistantEntryId)
        )
      )
      .orderBy(asc(toolCalls.seq));
  }

  public async listBySession(
    sessionId: string,
    tx?: DrizzleDb
  ): Promise<ToolCallRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(toolCalls)
      .where(eq(toolCalls.sessionId, sessionId))
      .orderBy(asc(toolCalls.seq));
  }
}
