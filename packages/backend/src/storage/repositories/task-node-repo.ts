import { and, asc, eq } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { taskNodes } from '../schema.js';
import type { TaskNodeRecord, TaskNodeType } from '../types.js';

export interface InsertTaskNodeInput {
  id: string;
  taskId: string;
  sessionId: string;
  parentNodeId?: string | null;
  type: TaskNodeType;
  status: 'RUNNING' | 'WAITING';
  input: Record<string, unknown>;
  createdAt?: number;
  updatedAt?: number;
}

export interface ResolveNodeOptions {
  output?: Record<string, unknown> | null;
  reason?: string | null;
  resolvedAt?: number;
}

export type ResolveWaitingNodeOutcome = 'SUCCEEDED' | 'REJECTED' | 'CANCELLED';
export type CompleteRunningNodeOutcome = 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

export type ResolveWaitingNodeResult =
  | { status: 'resolved'; record: TaskNodeRecord }
  | { status: 'already_resolved'; record: TaskNodeRecord }
  | { status: 'not_waiting'; record: TaskNodeRecord }
  | { status: 'not_found' };

/**
 * Pure database repository for the `task_nodes` workflow node table.
 */
export class TaskNodeRepository {
  constructor(private readonly db: Database) {}

  public async insertIgnoreConflict(
    input: InsertTaskNodeInput,
    tx?: DrizzleDb
  ): Promise<TaskNodeRecord | null> {
    const executor = tx ?? this.db.client;
    const now = input.createdAt ?? Date.now();
    const updatedAt = input.updatedAt ?? now;
    const [row] = await executor
      .insert(taskNodes)
      .values({
        id: input.id,
        taskId: input.taskId,
        sessionId: input.sessionId,
        parentNodeId: input.parentNodeId ?? null,
        type: input.type,
        status: input.status,
        input: input.input,
        output: null,
        reason: null,
        createdAt: now,
        updatedAt,
        resolvedAt: null,
      })
      .onConflictDoNothing({ target: taskNodes.id })
      .returning();
    return row ?? null;
  }

  public async findById(nodeId: string, tx?: DrizzleDb): Promise<TaskNodeRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(taskNodes)
      .where(eq(taskNodes.id, nodeId))
      .limit(1);
    return row ?? null;
  }

  public async findBySessionAndId(
    sessionId: string,
    nodeId: string,
    tx?: DrizzleDb
  ): Promise<TaskNodeRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(taskNodes)
      .where(and(eq(taskNodes.sessionId, sessionId), eq(taskNodes.id, nodeId)))
      .limit(1);
    return row ?? null;
  }

  public async listByTask(taskId: string, tx?: DrizzleDb): Promise<TaskNodeRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(taskNodes)
      .where(eq(taskNodes.taskId, taskId))
      .orderBy(asc(taskNodes.seq));
  }

  public async listWaitingByTask(taskId: string, tx?: DrizzleDb): Promise<TaskNodeRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(taskNodes)
      .where(and(eq(taskNodes.taskId, taskId), eq(taskNodes.status, 'WAITING')))
      .orderBy(asc(taskNodes.seq));
  }

  public async listBySessionAndStatus(
    sessionId: string,
    status: TaskNodeRecord['status'],
    tx?: DrizzleDb
  ): Promise<TaskNodeRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(taskNodes)
      .where(and(eq(taskNodes.sessionId, sessionId), eq(taskNodes.status, status)))
      .orderBy(asc(taskNodes.seq));
  }

  public async completeRunning(
    nodeId: string,
    outcome: CompleteRunningNodeOutcome,
    options: ResolveNodeOptions = {},
    tx?: DrizzleDb
  ): Promise<TaskNodeRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = options.resolvedAt ?? Date.now();
    const [row] = await executor
      .update(taskNodes)
      .set({
        status: outcome,
        output: options.output ?? null,
        reason: options.reason ?? null,
        updatedAt: ts,
        resolvedAt: ts,
      })
      .where(and(eq(taskNodes.id, nodeId), eq(taskNodes.status, 'RUNNING')))
      .returning();
    return row ?? null;
  }

  /**
   * Atomically resolves a WAITING node scoped to `sessionId`.
   * Single-query hot path; on 0 updated rows, inspects whether the node is missing,
   * still RUNNING (`not_waiting`), or already terminal (`already_resolved`).
   */
  public async resolveWaiting(
    sessionId: string,
    nodeId: string,
    outcome: ResolveWaitingNodeOutcome,
    options: ResolveNodeOptions = {},
    tx?: DrizzleDb
  ): Promise<ResolveWaitingNodeResult> {
    const executor = tx ?? this.db.client;
    const ts = options.resolvedAt ?? Date.now();
    const [updated] = await executor
      .update(taskNodes)
      .set({
        status: outcome,
        output: options.output ?? null,
        reason: options.reason ?? null,
        updatedAt: ts,
        resolvedAt: ts,
      })
      .where(
        and(
          eq(taskNodes.sessionId, sessionId),
          eq(taskNodes.id, nodeId),
          eq(taskNodes.status, 'WAITING')
        )
      )
      .returning();

    if (updated) {
      return { status: 'resolved', record: updated };
    }

    const existing = await this.findBySessionAndId(sessionId, nodeId, executor);
    if (!existing) {
      return { status: 'not_found' };
    }
    if (existing.status === 'RUNNING') {
      return { status: 'not_waiting', record: existing };
    }
    return { status: 'already_resolved', record: existing };
  }

  public async cancelAllWaitingByTask(
    taskId: string,
    reason: string,
    resolvedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskNodeRecord[]> {
    const executor = tx ?? this.db.client;
    const ts = resolvedAt ?? Date.now();
    return executor
      .update(taskNodes)
      .set({
        status: 'CANCELLED',
        reason,
        updatedAt: ts,
        resolvedAt: ts,
      })
      .where(and(eq(taskNodes.taskId, taskId), eq(taskNodes.status, 'WAITING')))
      .returning();
  }
}
