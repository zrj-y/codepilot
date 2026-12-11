import { Pool } from 'pg';
import type {
  ApprovalAuditRecord,
  ApprovalStatus,
  MessageRecord,
  MessageRole,
  SessionRecord,
  SessionStatus,
  WorkspaceSnapshotRecord,
} from './types.js';

export const DEFAULT_DATABASE_URL = 'postgres://codepilot:codepilot@localhost:5432/codepilot';
export const MAX_WORKSPACE_SNAPSHOT_BYTES = 20 * 1024 * 1024; // 20 MiB

export interface PgQueryResult<TRow = Record<string, unknown>> {
  rows: TRow[];
  rowCount: number | null;
}

export interface PgPoolLike {
  query<TRow = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<PgQueryResult<TRow>>;
  end(): Promise<void>;
}

export interface PostgresStoreOptions {
  databaseUrl?: string;
  pool?: PgPoolLike;
  connectionTimeoutMs?: number;
  onAlert?: (message: string, error?: unknown) => void;
}

interface SessionRow {
  id: string;
  sandbox_id: string | null;
  status: SessionStatus;
  repo_url: string | null;
  created_at: string | number;
  updated_at: string | number;
}

interface MessageRow {
  id: string;
  session_id: string;
  parent_id: string | null;
  role: MessageRole;
  content: string;
  created_at: string | number;
}

interface ApprovalRow {
  approval_id: string;
  session_id: string;
  tool_call_id: string;
  tool_name: string;
  tool_args: Record<string, unknown> | string;
  command_or_args: string;
  risk_level: 'HIGH';
  reason: string;
  status: ApprovalStatus;
  decision_reason: string | null;
  created_at: string | number;
  resolved_at: string | number | null;
}

interface SnapshotRow {
  session_id: string;
  archive_bytes: Buffer;
  size_bytes: string | number;
  created_at: string | number;
  updated_at: string | number;
}

function mapSessionRow(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    sandboxId: row.sandbox_id,
    status: row.status,
    repoUrl: row.repo_url,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapMessageRow(row: MessageRow): MessageRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    role: row.role,
    content: row.content,
    createdAt: Number(row.created_at),
  };
}

function parseToolArgs(raw: Record<string, unknown> | string): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function mapApprovalRow(row: ApprovalRow): ApprovalAuditRecord {
  return {
    approvalId: row.approval_id,
    sessionId: row.session_id,
    toolCallId: row.tool_call_id,
    toolName: row.tool_name,
    toolArgs: parseToolArgs(row.tool_args),
    commandOrArgs: row.command_or_args,
    riskLevel: row.risk_level,
    reason: row.reason,
    status: row.status,
    decisionReason: row.decision_reason,
    createdAt: Number(row.created_at),
    resolvedAt:
      row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
  };
}

function mapSnapshotRow(row: SnapshotRow): WorkspaceSnapshotRecord {
  return {
    sessionId: row.session_id,
    archiveBytes: Buffer.isBuffer(row.archive_bytes)
      ? row.archive_bytes
      : Buffer.from(row.archive_bytes),
    sizeBytes: Number(row.size_bytes),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    sandbox_id TEXT,
    status TEXT NOT NULL,
    repo_url TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    parent_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at BIGINT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_messages_session_created
    ON messages (session_id, created_at);

  CREATE TABLE IF NOT EXISTS approvals (
    approval_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    tool_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tool_args JSONB NOT NULL,
    command_or_args TEXT NOT NULL,
    risk_level TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL,
    decision_reason TEXT,
    created_at BIGINT NOT NULL,
    resolved_at BIGINT
  );

  CREATE INDEX IF NOT EXISTS idx_approvals_session_created
    ON approvals (session_id, created_at);

  CREATE TABLE IF NOT EXISTS workspace_snapshots (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    archive_bytes BYTEA NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  );
`;

/**
 * Multi-instance shared PostgreSQL store for sessions, message trees,
 * durable approval state machine records, and /workspace tar snapshots (BYTEA).
 * Fail-Fast on startup: alerts and throws fatally if PostgreSQL is unreachable.
 */
export class PostgresSessionStore {
  private readonly databaseUrl: string;
  private readonly injectedPool?: PgPoolLike;
  private readonly connectionTimeoutMs: number;
  private readonly onAlert: (message: string, error?: unknown) => void;

  private pool: PgPoolLike | null = null;
  private ownsPool = false;

  constructor(options: PostgresStoreOptions = {}) {
    this.databaseUrl =
      options.databaseUrl !== undefined
        ? options.databaseUrl.trim()
        : (process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL).trim();
    this.injectedPool = options.pool;
    this.connectionTimeoutMs = options.connectionTimeoutMs ?? 5000;
    this.onAlert =
      options.onAlert ??
      ((message, error) => {
        console.error(message, error ?? '');
      });
  }

  private ensurePool(): PgPoolLike {
    if (!this.pool) {
      throw new Error('PostgresSessionStore has not been initialized. Call init() first.');
    }
    return this.pool;
  }

  public async init(): Promise<void> {
    if (this.pool) {
      return;
    }

    let candidatePool: PgPoolLike;
    let owns = false;

    if (this.injectedPool) {
      candidatePool = this.injectedPool;
    } else {
      if (!this.databaseUrl) {
        const msg = '[ALERT][PostgreSQL] DATABASE_URL is required and cannot be empty.';
        this.onAlert(msg);
        throw new Error('FATAL: DATABASE_URL is required and cannot be empty.');
      }

      const pgPool = new Pool({
        connectionString: this.databaseUrl,
        connectionTimeoutMillis: this.connectionTimeoutMs,
      });
      pgPool.on('error', (err) => {
        this.onAlert('[ALERT][PostgreSQL] pool error', err);
      });
      candidatePool = pgPool as unknown as PgPoolLike;
      owns = true;
    }

    try {
      await candidatePool.query('SELECT 1');
      await candidatePool.query(SCHEMA_DDL);
      this.pool = candidatePool;
      this.ownsPool = owns;
    } catch (err) {
      if (owns) {
        try {
          await candidatePool.end();
        } catch {
          // Best-effort cleanup after failed startup probe
        }
      }
      const msg = '[ALERT][PostgreSQL] Failed to connect or initialize schema during startup.';
      this.onAlert(msg, err);
      throw new Error(`FATAL: Failed to initialize PostgreSQL: ${String(err)}`, { cause: err });
    }
  }

  public async createSession(input: {
    id: string;
    sandboxId?: string | null;
    status?: SessionStatus;
    repoUrl?: string | null;
    now?: number;
  }): Promise<SessionRecord> {
    const pool = this.ensurePool();
    const now = input.now ?? Date.now();
    const status: SessionStatus = input.status ?? 'CREATING';
    const sandboxId = input.sandboxId ?? null;
    const repoUrl = input.repoUrl ?? null;

    await pool.query(
      `INSERT INTO sessions (id, sandbox_id, status, repo_url, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, sandboxId, status, repoUrl, now, now]
    );

    return {
      id: input.id,
      sandboxId,
      status,
      repoUrl,
      createdAt: now,
      updatedAt: now,
    };
  }

  public async getSession(id: string): Promise<SessionRecord | null> {
    const pool = this.ensurePool();
    const res = await pool.query<SessionRow>('SELECT * FROM sessions WHERE id = $1', [id]);
    return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
  }

  public async listSessions(limit = 50): Promise<SessionRecord[]> {
    const pool = this.ensurePool();
    const res = await pool.query<SessionRow>(
      'SELECT * FROM sessions ORDER BY updated_at DESC, created_at DESC LIMIT $1',
      [limit]
    );
    return res.rows.map(mapSessionRow);
  }

  public async updateSession(
    id: string,
    patch: { sandboxId?: string | null; status?: SessionStatus; now?: number }
  ): Promise<SessionRecord | null> {
    const pool = this.ensurePool();
    const existing = await this.getSession(id);
    if (!existing) {
      return null;
    }

    const updatedAt = patch.now ?? Date.now();
    const nextSandboxId = patch.sandboxId !== undefined ? patch.sandboxId : existing.sandboxId;
    const nextStatus = patch.status !== undefined ? patch.status : existing.status;

    const res = await pool.query<SessionRow>(
      `UPDATE sessions
       SET sandbox_id = $1, status = $2, updated_at = $3
       WHERE id = $4
       RETURNING *`,
      [nextSandboxId, nextStatus, updatedAt, id]
    );

    return res.rows[0] ? mapSessionRow(res.rows[0]) : null;
  }

  public async appendMessage(input: {
    id: string;
    sessionId: string;
    parentId?: string | null;
    role: MessageRole;
    content: string;
    now?: number;
  }): Promise<MessageRecord> {
    const pool = this.ensurePool();
    const createdAt = input.now ?? Date.now();
    const parentId = input.parentId ?? null;

    await pool.query(
      `INSERT INTO messages (id, session_id, parent_id, role, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [input.id, input.sessionId, parentId, input.role, input.content, createdAt]
    );

    await pool.query('UPDATE sessions SET updated_at = $1 WHERE id = $2', [
      createdAt,
      input.sessionId,
    ]);

    return {
      id: input.id,
      sessionId: input.sessionId,
      parentId,
      role: input.role,
      content: input.content,
      createdAt,
    };
  }

  public async listMessages(sessionId: string): Promise<MessageRecord[]> {
    const pool = this.ensurePool();
    const res = await pool.query<MessageRow>(
      'SELECT * FROM messages WHERE session_id = $1 ORDER BY created_at ASC, id ASC',
      [sessionId]
    );
    return res.rows.map(mapMessageRow);
  }

  public async recordApprovalRequest(input: {
    approvalId: string;
    sessionId: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    commandOrArgs: string;
    riskLevel: 'HIGH';
    reason: string;
    now?: number;
  }): Promise<ApprovalAuditRecord> {
    const pool = this.ensurePool();
    const createdAt = input.now ?? Date.now();

    await pool.query(
      `INSERT INTO approvals (
        approval_id, session_id, tool_call_id, tool_name, tool_args, command_or_args,
        risk_level, reason, status, decision_reason, created_at, resolved_at
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, 'PENDING', NULL, $9, NULL)`,
      [
        input.approvalId,
        input.sessionId,
        input.toolCallId,
        input.toolName,
        JSON.stringify(input.toolArgs ?? {}),
        input.commandOrArgs,
        input.riskLevel,
        input.reason,
        createdAt,
      ]
    );

    return {
      approvalId: input.approvalId,
      sessionId: input.sessionId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      toolArgs: input.toolArgs ?? {},
      commandOrArgs: input.commandOrArgs,
      riskLevel: input.riskLevel,
      reason: input.reason,
      status: 'PENDING',
      decisionReason: null,
      createdAt,
      resolvedAt: null,
    };
  }

  public async getApproval(approvalId: string): Promise<ApprovalAuditRecord | null> {
    const pool = this.ensurePool();
    const res = await pool.query<ApprovalRow>(
      'SELECT * FROM approvals WHERE approval_id = $1',
      [approvalId]
    );
    return res.rows[0] ? mapApprovalRow(res.rows[0]) : null;
  }

  /**
   * Atomically transitions a PENDING approval to APPROVE or REJECT.
   * Returns claimed=false if the approval does not exist or was already resolved by another request/replica.
   */
  public async claimApprovalDecision(
    approvalId: string,
    decision: 'APPROVE' | 'REJECT',
    decisionReason?: string | null,
    now?: number
  ): Promise<
    | { claimed: true; record: ApprovalAuditRecord }
    | { claimed: false; existing: ApprovalAuditRecord | null }
  > {
    const pool = this.ensurePool();
    const resolvedAt = now ?? Date.now();
    const normalizedReason = decisionReason ?? null;

    const res = await pool.query<ApprovalRow>(
      `UPDATE approvals
       SET status = $1, decision_reason = $2, resolved_at = $3
       WHERE approval_id = $4 AND status = 'PENDING'
       RETURNING *`,
      [decision, normalizedReason, resolvedAt, approvalId]
    );

    if (res.rows[0]) {
      return { claimed: true, record: mapApprovalRow(res.rows[0]) };
    }

    const existing = await this.getApproval(approvalId);
    return { claimed: false, existing };
  }

  public async listApprovals(sessionId: string): Promise<ApprovalAuditRecord[]> {
    const pool = this.ensurePool();
    const res = await pool.query<ApprovalRow>(
      'SELECT * FROM approvals WHERE session_id = $1 ORDER BY created_at ASC, approval_id ASC',
      [sessionId]
    );
    return res.rows.map(mapApprovalRow);
  }

  public async listPendingApprovals(sessionId: string): Promise<ApprovalAuditRecord[]> {
    const pool = this.ensurePool();
    const res = await pool.query<ApprovalRow>(
      `SELECT * FROM approvals
       WHERE session_id = $1 AND status = 'PENDING'
       ORDER BY created_at ASC, approval_id ASC`,
      [sessionId]
    );
    return res.rows.map(mapApprovalRow);
  }

  public async saveWorkspaceSnapshot(
    sessionId: string,
    archiveBytes: Buffer,
    now?: number
  ): Promise<WorkspaceSnapshotRecord> {
    if (archiveBytes.length > MAX_WORKSPACE_SNAPSHOT_BYTES) {
      throw new Error(
        `Workspace snapshot size (${archiveBytes.length} bytes) exceeds limit of ${MAX_WORKSPACE_SNAPSHOT_BYTES} bytes.`
      );
    }

    const pool = this.ensurePool();
    const ts = now ?? Date.now();

    const res = await pool.query<SnapshotRow>(
      `INSERT INTO workspace_snapshots (session_id, archive_bytes, size_bytes, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id) DO UPDATE
       SET archive_bytes = EXCLUDED.archive_bytes,
           size_bytes = EXCLUDED.size_bytes,
           updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [sessionId, archiveBytes, archiveBytes.length, ts, ts]
    );

    return res.rows[0]
      ? mapSnapshotRow(res.rows[0])
      : {
          sessionId,
          archiveBytes,
          sizeBytes: archiveBytes.length,
          createdAt: ts,
          updatedAt: ts,
        };
  }

  public async getWorkspaceSnapshot(sessionId: string): Promise<WorkspaceSnapshotRecord | null> {
    const pool = this.ensurePool();
    const res = await pool.query<SnapshotRow>(
      'SELECT * FROM workspace_snapshots WHERE session_id = $1',
      [sessionId]
    );
    return res.rows[0] ? mapSnapshotRow(res.rows[0]) : null;
  }

  public async deleteWorkspaceSnapshot(sessionId: string): Promise<void> {
    const pool = this.ensurePool();
    await pool.query('DELETE FROM workspace_snapshots WHERE session_id = $1', [sessionId]);
  }

  public async close(): Promise<void> {
    const target = this.pool;
    const owns = this.ownsPool;
    this.pool = null;
    this.ownsPool = false;

    if (target && owns) {
      await target.end();
    }
  }
}
