import { and, asc, desc, eq, isNotNull, isNull, lte, ne, notExists } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { sessions, tasks } from '../schema.js';
import type { SessionRecord } from '../types.js';

export interface InsertSessionInput {
  id: string;
  repoUrl?: string | null;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Pure single-table repository for the `sessions` workspace/sandbox resource lifecycle.
 * Task execution and node waiting gates live in TaskRepository / TaskNodeRepository.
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
        sandboxId: null,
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
    sandboxId: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .update(sessions)
      .set({
        status: 'READY',
        sandboxId,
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

  /**
   * Detaches a reclaimed/idle sandbox container from a non-destroyed session
   * using strict Compare-And-Swap against `expectedSandboxId`.
   * Pass `updatedAt: null` to avoid bumping `sessions.updated_at` during background GC.
   */
  public async detachSandbox(
    id: string,
    expectedSandboxId: string,
    updatedAt?: number | null,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const patch: { sandboxId: null; updatedAt?: number } = { sandboxId: null };
    if (updatedAt !== null) {
      patch.updatedAt = updatedAt ?? Date.now();
    }
    const [row] = await executor
      .update(sessions)
      .set(patch)
      .where(
        and(
          eq(sessions.id, id),
          eq(sessions.sandboxId, expectedSandboxId),
          ne(sessions.status, 'DESTROYED')
        )
      )
      .returning();
    return row ?? null;
  }

  /**
   * Binds a newly provisioned/recovered sandbox container to a non-destroyed session
   * using strict Compare-And-Swap against `expectedSandboxId` (`null` for cold start).
   */
  public async rebindSandbox(
    id: string,
    sandboxId: string,
    expectedSandboxId: string | null,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SessionRecord | null> {
    const executor = tx ?? this.db.client;
    const sandboxGuard =
      expectedSandboxId === null
        ? isNull(sessions.sandboxId)
        : eq(sessions.sandboxId, expectedSandboxId);

    const [row] = await executor
      .update(sessions)
      .set({
        sandboxId,
        updatedAt: updatedAt ?? Date.now(),
      })
      .where(and(eq(sessions.id, id), sandboxGuard, ne(sessions.status, 'DESTROYED')))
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
        sandboxId: null,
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

  /**
   * Lists READY sessions that still hold a bound sandbox container, have no `RUNNING` task,
   * and have not been updated since `updatedBeforeMs` (eligible for idle container reclamation).
   */
  public async listIdleWithSandbox(
    updatedBeforeMs: number,
    limit = 100,
    tx?: DrizzleDb
  ): Promise<SessionRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.status, 'READY'),
          isNotNull(sessions.sandboxId),
          lte(sessions.updatedAt, updatedBeforeMs),
          notExists(
            executor
              .select({ id: tasks.id })
              .from(tasks)
              .where(and(eq(tasks.sessionId, sessions.id), eq(tasks.status, 'RUNNING')))
          )
        )
      )
      .orderBy(asc(sessions.updatedAt))
      .limit(limit);
  }
}
