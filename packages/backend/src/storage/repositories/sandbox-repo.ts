import { and, asc, eq, exists, lte, notExists, sql } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { sandboxes, sessions, tasks } from '../schema.js';
import type { SandboxRecord } from '../types.js';

export interface InsertSandboxInput {
  id: string;
  sessionId: string;
  lastActiveAt?: number;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Pure repository for Docker sandbox container lifecycle rows (`ACTIVE -> RECLAIMING -> DESTROYED`).
 * Enforces at most one `ACTIVE` container per session via `uq_sandboxes_one_active_per_session`.
 */
export class SandboxRepository {
  constructor(private readonly db: Database) {}

  public async insertActive(input: InsertSandboxInput, tx?: DrizzleDb): Promise<SandboxRecord> {
    const executor = tx ?? this.db.client;
    const now = input.createdAt ?? Date.now();
    const lastActiveAt = input.lastActiveAt ?? now;
    const updatedAt = input.updatedAt ?? now;
    const [row] = await executor
      .insert(sandboxes)
      .values({
        id: input.id,
        sessionId: input.sessionId,
        status: 'ACTIVE',
        lastActiveAt,
        createdAt: now,
        updatedAt,
        destroyedAt: null,
      })
      .returning();
    return row;
  }

  public async findById(id: string, tx?: DrizzleDb): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor.select().from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
    return row ?? null;
  }

  public async findActiveBySession(
    sessionId: string,
    tx?: DrizzleDb
  ): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.sessionId, sessionId), eq(sandboxes.status, 'ACTIVE')))
      .limit(1);
    return row ?? null;
  }

  public async listBySession(sessionId: string, tx?: DrizzleDb): Promise<SandboxRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.sessionId, sessionId))
      .orderBy(asc(sandboxes.createdAt), asc(sandboxes.id));
  }

  /**
   * Monotonically advances `last_active_at` on a specific `ACTIVE` sandbox container
   * without touching `sessions.updated_at`.
   */
  public async touchLastActive(
    id: string,
    lastActiveAt?: number,
    tx?: DrizzleDb
  ): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = lastActiveAt ?? Date.now();
    const [row] = await executor
      .update(sandboxes)
      .set({
        lastActiveAt: sql`GREATEST(${sandboxes.lastActiveAt}, CAST(${ts} AS BIGINT))`,
        updatedAt: sql`GREATEST(${sandboxes.updatedAt}, CAST(${ts} AS BIGINT))`,
      })
      .where(and(eq(sandboxes.id, id), eq(sandboxes.status, 'ACTIVE')))
      .returning();
    return row ?? null;
  }

  /**
   * Monotonically advances `last_active_at` on the session's current `ACTIVE` sandbox (if any)
   * without touching `sessions.updated_at`.
   */
  public async touchActiveBySession(
    sessionId: string,
    lastActiveAt?: number,
    tx?: DrizzleDb
  ): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = lastActiveAt ?? Date.now();
    const [row] = await executor
      .update(sandboxes)
      .set({
        lastActiveAt: sql`GREATEST(${sandboxes.lastActiveAt}, CAST(${ts} AS BIGINT))`,
        updatedAt: sql`GREATEST(${sandboxes.updatedAt}, CAST(${ts} AS BIGINT))`,
      })
      .where(and(eq(sandboxes.sessionId, sessionId), eq(sandboxes.status, 'ACTIVE')))
      .returning();
    return row ?? null;
  }

  /**
   * Strictly transitions an `ACTIVE` sandbox into `RECLAIMING` (two-phase teardown).
   */
  public async markReclaiming(
    id: string,
    updatedAt?: number,
    tx?: DrizzleDb
  ): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = updatedAt ?? Date.now();
    const [row] = await executor
      .update(sandboxes)
      .set({
        status: 'RECLAIMING',
        updatedAt: ts,
      })
      .where(and(eq(sandboxes.id, id), eq(sandboxes.status, 'ACTIVE')))
      .returning();
    return row ?? null;
  }

  /**
   * Strictly transitions a `RECLAIMING` sandbox into terminal `DESTROYED`
   * after the Docker container has been confirmed removed.
   */
  public async markDestroyed(
    id: string,
    destroyedAt?: number,
    tx?: DrizzleDb
  ): Promise<SandboxRecord | null> {
    const executor = tx ?? this.db.client;
    const ts = destroyedAt ?? Date.now();
    const [row] = await executor
      .update(sandboxes)
      .set({
        status: 'DESTROYED',
        updatedAt: ts,
        destroyedAt: ts,
      })
      .where(and(eq(sandboxes.id, id), eq(sandboxes.status, 'RECLAIMING')))
      .returning();
    return row ?? null;
  }

  /**
   * Lists `ACTIVE` sandboxes whose `last_active_at <= lastActiveBeforeMs`, belonging to `READY`
   * sessions that currently have no `RUNNING` task.
   */
  public async listIdleActive(
    lastActiveBeforeMs: number,
    limit = 100,
    tx?: DrizzleDb
  ): Promise<SandboxRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.status, 'ACTIVE'),
          lte(sandboxes.lastActiveAt, lastActiveBeforeMs),
          exists(
            executor
              .select({ id: sessions.id })
              .from(sessions)
              .where(and(eq(sessions.id, sandboxes.sessionId), eq(sessions.status, 'READY')))
          ),
          notExists(
            executor
              .select({ id: tasks.id })
              .from(tasks)
              .where(and(eq(tasks.sessionId, sandboxes.sessionId), eq(tasks.status, 'RUNNING')))
          )
        )
      )
      .orderBy(asc(sandboxes.lastActiveAt), asc(sandboxes.id))
      .limit(limit);
  }

  /**
   * Lists `RECLAIMING` sandboxes awaiting Docker teardown retry (oldest first).
   */
  public async listReclaiming(limit = 100, tx?: DrizzleDb): Promise<SandboxRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.status, 'RECLAIMING'))
      .orderBy(asc(sandboxes.updatedAt), asc(sandboxes.id))
      .limit(limit);
  }

  /**
   * Returns the authoritative cluster-wide count of `ACTIVE` sandboxes directly from PostgreSQL.
   */
  public async countActive(tx?: DrizzleDb): Promise<number> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select({ count: sql<number>`CAST(COUNT(*) AS INTEGER)` })
      .from(sandboxes)
      .where(eq(sandboxes.status, 'ACTIVE'));
    return Number(row?.count ?? 0);
  }
}
