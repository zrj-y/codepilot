import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { sessions } from '../schema.js';
import type { SessionRecord } from '../types.js';

export interface InsertSessionInput {
  id: string;
  repoUrl?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Pure single-table repository for `sessions` lifecycle metadata.
 * Container lifecycle lives in `SandboxRepository`; task execution lives in `TaskRepository` / `TaskNodeRepository`.
 */
export class SessionRepository {
  constructor(private readonly db: Database) {}

  public async insert(input: InsertSessionInput, tx?: DrizzleDb): Promise<SessionRecord> {
    const executor = tx ?? this.db.client;
    const now = input.createdAt ?? Date.now();
    const updatedAt = input.updatedAt ?? now;
    const [row] = await executor
      .insert(sessions)
      .values({
        id: input.id,
        status: 'CREATING',
        activeTaskId: null,
        repoUrl: input.repoUrl ?? null,
        createdAt: now,
        updatedAt,
      })
      .returning();
    return row;
  }

  public async findById(id: string, tx?: DrizzleDb): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return row ?? null;
  }

  public async listRecent(limit = 50, tx?: DrizzleDb): Promise<SessionRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sessions)
      .orderBy(desc(sessions.updatedAt), desc(sessions.createdAt))
      .limit(limit);
  }

  public async markReady(
    id: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(sessions)
      .set({
        status: 'READY',
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(and(eq(sessions.id, id), eq(sessions.status, 'CREATING')))
      .returning();
    return row ?? null;
  }

  /**
   * Atomically claims the session's activeTaskId slot (`READY` + `active_task_id IS NULL`).
   */
  public async claimActiveTask(
    id: string,
    taskId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(sessions)
      .set({
        activeTaskId: taskId,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(and(eq(sessions.id, id), eq(sessions.status, 'READY'), isNull(sessions.activeTaskId)))
      .returning();
    return row ?? null;
  }

  /**
   * Releases the session's activeTaskId slot using strict CAS against `expectedTaskId`.
   */
  public async releaseActiveTask(
    id: string,
    expectedTaskId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(sessions)
      .set({
        activeTaskId: null,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.activeTaskId, expectedTaskId),
          ne(sessions.status, 'DESTROYED')
        )
      )
      .returning();
    return row ?? null;
  }

  public async markDestroyed(
    id: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(sessions)
      .set({
        status: 'DESTROYED',
        activeTaskId: null,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(and(eq(sessions.id, id), ne(sessions.status, 'DESTROYED')))
      .returning();
    return row ?? null;
  }

  public async touchUpdatedAt(id: string, updatedAt?: number, tx?: DrizzleDb): Promise<void> {
    const executor = tx ?? this.db.client;
    await executor
      .update(sessions)
      .set({ updatedAt: updatedAt ?? Date.now() })
      .where(and(eq(sessions.id, id), ne(sessions.status, 'DESTROYED')));
  }
}
