import { eq } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { workspaceSnapshots } from '../schema.js';
import type { WorkspaceSnapshotRecord } from '../types.js';

export interface UpsertSnapshotInput {
  sessionId: string;
  archiveBytes: Buffer;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Pure database repository for the `workspace_snapshots` table.
 */
export class SnapshotRepository {
  constructor(private readonly db: Database) {}

  public async upsert(
    input: UpsertSnapshotInput,
    tx?: DrizzleDb
  ): Promise<WorkspaceSnapshotRecord> {
    const executor = tx ?? this.db.client;
    const updatedAt = input.updatedAt ?? Date.now();
    const createdAt = input.createdAt ?? updatedAt;
    const [row] = await executor
      .insert(workspaceSnapshots)
      .values({
        sessionId: input.sessionId,
        archiveBytes: input.archiveBytes,
        sizeBytes: input.archiveBytes.length,
        createdAt,
        updatedAt,
      })
      .onConflictDoUpdate({
        target: workspaceSnapshots.sessionId,
        set: {
          archiveBytes: input.archiveBytes,
          sizeBytes: input.archiveBytes.length,
          updatedAt,
        },
      })
      .returning();
    return row;
  }

  public async findBySessionId(
    sessionId: string,
    tx?: DrizzleDb
  ): Promise<WorkspaceSnapshotRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(workspaceSnapshots)
      .where(eq(workspaceSnapshots.sessionId, sessionId))
      .limit(1);
    return row ?? null;
  }

  public async deleteBySessionId(sessionId: string, tx?: DrizzleDb): Promise<void> {
    const executor = tx ?? this.db.client;
    await executor.delete(workspaceSnapshots).where(eq(workspaceSnapshots.sessionId, sessionId));
  }
}
