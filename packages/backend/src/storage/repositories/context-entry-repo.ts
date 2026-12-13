import { and, asc, eq, gte } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { sessionContextEntries } from '../schema.js';
import type { SessionContextEntryRecord } from '../types.js';

export interface InsertContextEntryInput {
  sessionId: string;
  entryId: string;
  parentEntryId?: string | null;
  entryType: string;
  payload: Record<string, unknown>;
  createdAt?: number;
}

/**
 * Pure database repository for the `session_context_entries` table.
 */
export class ContextEntryRepository {
  constructor(private readonly db: Database) {}

  public async insertIgnoreConflict(
    input: InsertContextEntryInput,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .insert(sessionContextEntries)
      .values({
        sessionId: input.sessionId,
        entryId: input.entryId,
        parentEntryId: input.parentEntryId ?? null,
        entryType: input.entryType,
        payload: input.payload,
        createdAt: input.createdAt ?? Date.now(),
      })
      .onConflictDoNothing({
        target: [sessionContextEntries.sessionId, sessionContextEntries.entryId],
      })
      .returning();
    return row ?? null;
  }

  public async findByEntryId(
    sessionId: string,
    entryId: string,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select()
      .from(sessionContextEntries)
      .where(
        and(
          eq(sessionContextEntries.sessionId, sessionId),
          eq(sessionContextEntries.entryId, entryId)
        )
      )
      .limit(1);
    return row ?? null;
  }

  public async listBySession(
    sessionId: string,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sessionContextEntries)
      .where(eq(sessionContextEntries.sessionId, sessionId))
      .orderBy(asc(sessionContextEntries.seq));
  }

  public async listBySessionFromSeq(
    sessionId: string,
    fromSeq: number,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord[]> {
    const executor = tx ?? this.db.client;
    return executor
      .select()
      .from(sessionContextEntries)
      .where(
        and(
          eq(sessionContextEntries.sessionId, sessionId),
          gte(sessionContextEntries.seq, fromSeq)
        )
      )
      .orderBy(asc(sessionContextEntries.seq));
  }
}
