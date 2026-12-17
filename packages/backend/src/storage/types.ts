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

export type SessionStatus = 'CREATING' | 'READY' | 'DESTROYED';

export interface SessionRecord {
  id: string;
  status: SessionStatus;
  activeTaskId: string | null;
  repoUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export type SandboxStatus = 'ACTIVE' | 'RECLAIMING' | 'DESTROYED';

export interface SandboxRecord {
  id: string;
  sessionId: string;
  status: SandboxStatus;
  lastActiveAt: number;
  createdAt: number;
  updatedAt: number;
  destroyedAt: number | null;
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

export type ApprovalDecision = 'APPROVE' | 'REJECT';

export type TaskStatus = 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface TaskRecord {
  seq: number;
  id: string;
  sessionId: string;
  triggerMessageId: string | null;
  status: TaskStatus;
  currentNodeId: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}

export type BuiltinTaskNodeType =
  | 'AGENT_TURN'
  | 'APPROVAL'
  | 'CIRCUIT_BREAKER'
  | 'USER_INPUT';

export type TaskNodeType = BuiltinTaskNodeType | (string & {});

export type TaskNodeStatus =
  | 'RUNNING'
  | 'WAITING'
  | 'SUCCEEDED'
  | 'REJECTED'
  | 'FAILED'
  | 'CANCELLED';

export interface TaskNodeRecord {
  seq: number;
  id: string;
  taskId: string;
  sessionId: string;
  parentNodeId: string | null;
  type: TaskNodeType;
  status: TaskNodeStatus;
  input: Record<string, unknown>;
  output: Record<string, unknown> | null;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
}

export interface ApprovalNodeInput {
  toolCallId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  commandOrArgs: string;
  riskLevel: 'HIGH';
  ruleId: string;
  reason: string;
}

export interface ApprovalNodeOutput {
  decision: ApprovalDecision;
  decisionReason?: string | null;
}

export interface CircuitBreakerNodeInput {
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  command: string;
  output: string;
}

export interface CircuitBreakerNodeOutput {
  action: 'RESUME' | 'ABORT';
  reason?: string | null;
}

export interface WorkspaceSnapshotRecord {
  sessionId: string;
  archiveBytes: Buffer;
  sizeBytes: number;
  createdAt: number;
  updatedAt: number;
}

export interface SessionContextEntryRecord {
  seq: number;
  sessionId: string;
  entryId: string;
  parentEntryId: string | null;
  entryType: string;
  payload: Record<string, unknown>;
  createdAt: number;
}

export type ToolCallStatus = 'pending' | 'running' | 'completed' | 'error';

export interface ToolCallRecord {
  seq: number;
  sessionId: string;
  taskId: string | null;
  turnNodeId: string | null;
  assistantEntryId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: ToolCallStatus;
  resultContent: Array<Record<string, unknown>> | null;
  resultDetails: unknown | null;
  isError: boolean;
  interrupted: boolean;
  errorMessage: string | null;
  durationMs: number | null;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
}
