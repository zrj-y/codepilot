import { asc, desc, eq } from 'drizzle-orm';
import type { Database, DrizzleDb } from '../db.js';
import { messages } from '../schema.js';
import type { MessageRecord, MessageRole } from '../types.js';

export interface InsertMessageInput {
  id: string;
  sessionId: string;
  parentId?: string | null;
  role: MessageRole;
  content: string;
  createdAt?: number;
}

function toMessageRecord(row: typeof messages.$inferSelect): MessageRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    parentId: row.parentId,
    role: row.role,
    content: row.content,
    createdAt: row.createdAt,
  };
}

/**
 * Pure database repository for the `messages` table.
 */
export class MessageRepository {
  constructor(private readonly db: Database) {}

  public async insertIgnoreConflict(
    input: InsertMessageInput,
    tx?: DrizzleDb
  ): Promise<MessageRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .insert(messages)
      .values({
        id: input.id,
        sessionId: input.sessionId,
        parentId: input.parentId ?? null,
        role: input.role,
        content: input.content,
        createdAt: input.createdAt ?? Date.now(),
      })
      .onConflictDoNothing({ target: messages.id })
      .returning();
    return row ? toMessageRecord(row) : null;
  }

  public async findById(id: string, tx?: DrizzleDb): Promise<MessageRecord | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor.select().from(messages).where(eq(messages.id, id)).limit(1);
    return row ? toMessageRecord(row) : null;
  }

  public async listBySession(sessionId: string, tx?: DrizzleDb): Promise<MessageRecord[]> {
    const executor = tx ?? this.db.client;
    const rows = await executor
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.seq));
    return rows.map(toMessageRecord);
  }

  public async findLatestIdBySession(sessionId: string, tx?: DrizzleDb): Promise<string | null> {
    const executor = tx ?? this.db.client;
    const [row] = await executor
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(desc(messages.seq))
      .limit(1);
    return row?.id ?? null;
  }
}
