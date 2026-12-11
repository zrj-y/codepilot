export type SseEventType =
  | 'thought_delta'
  | 'text_delta'
  | 'tool_start'
  | 'tool_result'
  | 'terminal_chunk'
  | 'file_diff'
  | 'approval_required'
  | 'session_error'
  | 'done';

export interface SseEventEnvelope<TPayload = Record<string, unknown>> {
  eventId: number;
  sessionId: string;
  timestamp: number;
  type: SseEventType;
  payload: TPayload;
}

export type SessionStatus =
  | 'CREATING'
  | 'READY'
  | 'RUNNING'
  | 'WAITING_APPROVAL'
  | 'ERROR'
  | 'DESTROYED';

export interface SessionRecord {
  id: string;
  sandboxId: string | null;
  status: SessionStatus;
  repoUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export type MessageRole = 'user' | 'assistant' | 'system';

export interface MessageRecord {
  id: string;
  sessionId: string;
  parentId: string | null;
  role: MessageRole;
  content: string;
  createdAt: number;
}

export type ApprovalStatus = 'PENDING' | 'APPROVE' | 'REJECT';

export interface ApprovalAuditRecord {
  approvalId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  commandOrArgs: string;
  riskLevel: 'HIGH';
  reason: string;
  status: ApprovalStatus;
  decisionReason: string | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface WorkspaceSnapshotRecord {
  sessionId: string;
  archiveBytes: Buffer;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
}
