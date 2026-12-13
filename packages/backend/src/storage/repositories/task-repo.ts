import { and, asc, eq, exists, inArray, notExists } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { taskNodes, tasks } from '../schema.js';
import type { TaskRecord } from '../types.js';

export interface InsertTaskInput {
  id: string;
  sessionId: string;
  triggerMessageId?: string | null;
  currentNodeId?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Repository for the `tasks` table (per-instruction Agent workflow runs).
 * Generic state guards query `task_nodes` (`WAITING` status) regardless of node type.
 */
export class TaskRepository {
  constructor(private readonly db: Database) {}

  private noWaitingNodes(executor: DrizzleDb, taskId: string) {
    return notExists(
      executor
        .select({ id: taskNodes.id })
        .from(taskNodes)
        .where(and(eq(taskNodes.taskId, taskId), eq(taskNodes.status, 'WAITING')))
    );
  }

  private hasWaitingNode(executor: DrizzleDb, taskId: string, nodeId: string) {
    return exists(
      executor
        .select({ id: taskNodes.id })
        .from(taskNodes)
        .where(
          and(
            eq(taskNodes.taskId, taskId),
            eq(taskNodes.id, nodeId),
            eq(taskNodes.status, 'WAITING')
          )
        )
    );
  }

  public async insert(input: InsertTaskInput, tx?: DrizzleDb): Promise<TaskRecord> {
    const executor = tx ?? this.db.client;
    const now = input.createdAt ?? Date.now();
    const updatedAt = input.updatedAt ?? now;
    const [row] = await executor
      .insert(tasks)
      .values({
        id: input.id,
        sessionId: input.sessionId,
        triggerMessageId: input.triggerMessageId ?? null,
        status: 'RUNNING',
        currentNodeId: input.currentNodeId ?? null,
        errorMessage: null,
        createdAt: now,
        updatedAt,
        completedAt: null,
      })
      .returning();
    return row;
  }

  public async findById(id: string, tx?: DrizzleDb): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor.select().from(tasks).where(eq(tasks.id, id)).limit(1);
    return row ?? null;
  }

  public async findActiveBySession(
    sessionId: string,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(tasks)
      .where(and(eq(tasks.sessionId, sessionId), inArray(tasks.status, ['RUNNING', 'WAITING'])))
      .limit(1);
    return row ?? null;
  }

  public async listBySession(sessionId: string, tx?: DrizzleDb): Promise<TaskRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(tasks)
      .where(eq(tasks.sessionId, sessionId))
      .orderBy(asc(tasks.seq));
  }

  public async setCurrentNode(
    taskId: string,
    nodeId: string | null,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(tasks)
      .set({
        currentNodeId: nodeId,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(and(eq(tasks.id, taskId), eq(tasks.status, 'RUNNING')))
      .returning();
    return row ?? null;
  }

  /**
   * Transitions a RUNNING task into WAITING, requiring `nodeId` to exist in WAITING status.
   */
  public async enterWaiting(
    taskId: string,
    nodeId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(tasks)
      .set({
        status: 'WAITING',
        currentNodeId: nodeId,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, 'RUNNING'),
          this.hasWaitingNode(executor, taskId, nodeId)
        )
      )
      .returning();
    return row ?? null;
  }

  /**
   * Resumes a WAITING task back to RUNNING after `expectedWaitingNodeId` has been resolved
   * and no WAITING nodes remain on the task.
   */
  public async resumeRunning(
    taskId: string,
    expectedWaitingNodeId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(tasks)
      .set({
        status: 'RUNNING',
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, 'WAITING'),
          eq(tasks.currentNodeId, expectedWaitingNodeId),
          this.noWaitingNodes(executor, taskId)
        )
      )
      .returning();
    return row ?? null;
  }

  public async markCompleted(
    taskId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = updatedAt ?? Date.now();
    const [row] = await executor
      .update(tasks)
      .set({
        status: 'COMPLETED',
        updatedAt: ts,
        completedAt: ts,
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, 'RUNNING'),
          this.noWaitingNodes(executor, taskId)
        )
      )
      .returning();
    return row ?? null;
  }

  public async markFailed(
    taskId: string,
    errorMessage: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = updatedAt ?? Date.now();
    const [row] = await executor
      .update(tasks)
      .set({
        status: 'FAILED',
        errorMessage,
        updatedAt: ts,
        completedAt: ts,
      })
      .where(
        and(
          eq(tasks.id, taskId),
          eq(tasks.status, 'RUNNING'),
          this.noWaitingNodes(executor, taskId)
        )
      )
      .returning();
    return row ?? null;
  }

  public async markCancelled(
    taskId: string,
    reason?: string | null,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<TaskRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = updatedAt ?? Date.now();
    const [row] = await executor
      .update(tasks)
      .set({
        status: 'CANCELLED',
        errorMessage: reason ?? null,
        updatedAt: ts,
        completedAt: ts,
      })
      .where(
        and(
          eq(tasks.id, taskId),
          inArray(tasks.status, ['RUNNING', 'WAITING']),
          this.noWaitingNodes(executor, taskId)
        )
      )
      .returning();
    return row ?? null;
  }
}
