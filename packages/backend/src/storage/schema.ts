import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  MessageRole,
  SandboxStatus,
  SessionStatus,
  TaskNodeStatus,
  TaskNodeType,
  TaskStatus,
} from './types.js';

export const bytea = customType<{ data: Buffer; driverData: Buffer | Uint8Array }>({
  dataType() {
    return 'bytea';
  },
  toDriver(value: Buffer): Buffer {
    return value;
  },
  fromDriver(value: Buffer | Uint8Array): Buffer {
    return Buffer.isBuffer(value) ? value : Buffer.from(value);
  },
});

export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  status: text('status').$type<SessionStatus>().notNull(),
  activeTaskId: text('active_task_id'),
  repoUrl: text('repo_url'),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const sandboxes = pgTable(
  'sandboxes',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    status: text('status').$type<SandboxStatus>().notNull(),
    lastActiveAt: bigint('last_active_at', { mode: 'number' }).notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    destroyedAt: bigint('destroyed_at', { mode: 'number' }),
  },
  (table) => [
    index('idx_sandboxes_session_status').on(table.sessionId, table.status),
    uniqueIndex('uq_sandboxes_one_active_per_session')
      .on(table.sessionId)
      .where(sql`${table.status} = 'ACTIVE'`),
    index('idx_sandboxes_active_last_active')
      .on(table.lastActiveAt)
      .where(sql`${table.status} = 'ACTIVE'`),
    index('idx_sandboxes_reclaiming_updated')
      .on(table.updatedAt)
      .where(sql`${table.status} = 'RECLAIMING'`),
  ]
);

export const messages = pgTable(
  'messages',
  {
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    parentId: text('parent_id'),
    role: text('role').$type<MessageRole>().notNull(),
    content: text('content').notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [index('idx_messages_session_seq').on(table.sessionId, table.seq)]
);

export const sessionContextEntries = pgTable(
  'session_context_entries',
  {
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    entryId: text('entry_id').notNull(),
    parentEntryId: text('parent_entry_id'),
    entryType: text('entry_type').notNull(),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.entryId] }),
    index('idx_session_context_entries_session_seq').on(table.sessionId, table.seq),
  ]
);

export const tasks = pgTable(
  'tasks',
  {
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    triggerMessageId: text('trigger_message_id').references(() => messages.id, {
      onDelete: 'set null',
    }),
    status: text('status').$type<TaskStatus>().notNull(),
    currentNodeId: text('current_node_id'),
    errorMessage: text('error_message'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    completedAt: bigint('completed_at', { mode: 'number' }),
  },
  (table) => [
    index('idx_tasks_session_seq').on(table.sessionId, table.seq),
    uniqueIndex('uq_tasks_one_active_per_session')
      .on(table.sessionId)
      .where(sql`${table.status} IN ('RUNNING', 'WAITING')`),
  ]
);

export const taskNodes = pgTable(
  'task_nodes',
  {
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    id: text('id').primaryKey(),
    taskId: text('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    parentNodeId: text('parent_node_id'),
    type: text('type').$type<TaskNodeType>().notNull(),
    status: text('status').$type<TaskNodeStatus>().notNull(),
    input: jsonb('input').$type<Record<string, unknown>>().notNull(),
    output: jsonb('output').$type<Record<string, unknown>>(),
    reason: text('reason'),
    createdAt: bigint('created_at', { mode: 'number' }).notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
    resolvedAt: bigint('resolved_at', { mode: 'number' }),
  },
  (table) => [
    index('idx_task_nodes_task_seq').on(table.taskId, table.seq),
    index('idx_task_nodes_session_status').on(table.sessionId, table.status),
  ]
);

export const workspaceSnapshots = pgTable('workspace_snapshots', {
  sessionId: text('session_id')
    .primaryKey()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  archiveBytes: bytea('archive_bytes').notNull(),
  sizeBytes: integer('size_bytes').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
});

export const schema = {
  sessions,
  sandboxes,
  messages,
  sessionContextEntries,
  tasks,
  taskNodes,
  workspaceSnapshots,
};

export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    active_task_id TEXT,
    repo_url TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `ALTER TABLE sessions DROP COLUMN IF EXISTS sandbox_id`,
  `CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    last_active_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    destroyed_at BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sandboxes_session_status
    ON sandboxes (session_id, status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sandboxes_one_active_per_session
    ON sandboxes (session_id)
    WHERE status = 'ACTIVE'`,
  `CREATE INDEX IF NOT EXISTS idx_sandboxes_active_last_active
    ON sandboxes (last_active_at)
    WHERE status = 'ACTIVE'`,
  `CREATE INDEX IF NOT EXISTS idx_sandboxes_reclaiming_updated
    ON sandboxes (updated_at)
    WHERE status = 'RECLAIMING'`,
  `CREATE TABLE IF NOT EXISTS messages (
    seq BIGSERIAL NOT NULL,
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session_seq
    ON messages (session_id, seq)`,
  `CREATE TABLE IF NOT EXISTS session_context_entries (
    seq BIGSERIAL NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    entry_id TEXT NOT NULL,
    parent_entry_id TEXT,
    entry_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (session_id, entry_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_session_context_entries_session_seq
    ON session_context_entries (session_id, seq)`,
  `CREATE TABLE IF NOT EXISTS tasks (
    seq BIGSERIAL NOT NULL,
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    trigger_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    status TEXT NOT NULL,
    current_node_id TEXT,
    error_message TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tasks_session_seq
    ON tasks (session_id, seq)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_tasks_one_active_per_session
    ON tasks (session_id)
    WHERE status IN ('RUNNING', 'WAITING')`,
  `CREATE TABLE IF NOT EXISTS task_nodes (
    seq BIGSERIAL NOT NULL,
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_node_id TEXT,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    input JSONB NOT NULL,
    output JSONB,
    reason TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    resolved_at BIGINT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_task_nodes_task_seq
    ON task_nodes (task_id, seq)`,
  `CREATE INDEX IF NOT EXISTS idx_task_nodes_session_status
    ON task_nodes (session_id, status)`,
  `CREATE TABLE IF NOT EXISTS workspace_snapshots (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    archive_bytes BYTEA NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
];
