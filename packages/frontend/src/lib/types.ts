export type SessionStatus = 'CREATING' | 'READY' | 'DESTROYED';
export type SandboxStatus = 'ACTIVE' | 'RECLAIMING' | 'DESTROYED';
export type MessageRole = 'user' | 'assistant' | 'system';
export type ApprovalDecision = 'APPROVE' | 'REJECT';
export type CircuitBreakerAction = 'RESUME' | 'ABORT';

export type TaskStatus = 'RUNNING' | 'WAITING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

export type TaskNodeType = 'AGENT_TURN' | 'APPROVAL' | 'CIRCUIT_BREAKER' | 'USER_INPUT' | (string & {});

export type TaskNodeStatus =
  | 'RUNNING'
  | 'WAITING'
  | 'SUCCEEDED'
  | 'REJECTED'
  | 'FAILED'
  | 'CANCELLED';

export interface SessionRecord {
  id: string;
  status: SessionStatus;
  activeTaskId: string | null;
  repoUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SessionWithSandbox extends SessionRecord {
  sandboxId: string | null;
}

export interface SandboxRecord {
  id: string;
  sessionId: string;
  status: SandboxStatus;
  lastActiveAt: number;
  createdAt: number;
  updatedAt: number;
  destroyedAt: number | null;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  parentId: string | null;
  role: MessageRole;
  content: string;
  createdAt: number;
}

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

export interface ApprovalNodeInput {
  toolCallId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  commandOrArgs: string;
  riskLevel: 'HIGH';
  ruleId: string;
  reason: string;
}

export interface CircuitBreakerNodeInput {
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  command: string;
  output: string;
}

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

export interface SessionFileContent {
  path: string;
  size: number;
  content: string;
}

// REST request / response contracts aligned with packages/backend/src/server.ts

export interface CreateSessionRequest {
  files?: Record<string, string>;
  repoUrl?: string;
}

export interface CreateSessionResponse {
  sessionId: string;
  sandboxId: string;
  status: 'READY';
}

export interface ListSessionsResponse {
  sessions: SessionRecord[];
}

export interface GetSessionDetailResponse {
  session: SessionWithSandbox;
  activeSandbox: SandboxRecord | null;
  activeTask: TaskRecord | null;
  waitingNodes: TaskNodeRecord[];
  pendingApprovals: TaskNodeRecord[];
  messages: MessageRecord[];
  tasks: TaskRecord[];
}

export interface DestroySessionResponse {
  success: true;
  status: 'DESTROYED';
  alreadyDestroyed: boolean;
}

export interface SendMessageResponse {
  messageId: string;
  taskId: string;
  accepted: true;
}

export interface ResolveApprovalRequest {
  decision: ApprovalDecision;
  reason?: string;
}

export interface ResolveApprovalResponse {
  success: true;
  status: 'RUNNING';
  taskId: string;
}

export interface ResolveCircuitBreakerRequest {
  action: CircuitBreakerAction;
  reason?: string;
}

export interface ResolveCircuitBreakerResponse {
  success: true;
  status: 'RUNNING' | 'CANCELLED';
  taskId: string;
}

export interface GetSessionFilesResponse {
  sessionId: string;
  files: SessionFileContent[];
}

export interface HealthResponse {
  status: 'ok' | 'degraded';
  timestamp: number;
  details?: Record<string, unknown>;
  message?: string;
}

// SSE multiplexed event envelope contracts aligned with SPEC.md 6.2 & backend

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

export interface ThoughtDeltaPayload {
  delta: string;
}

export interface TextDeltaPayload {
  delta: string;
}

export interface ToolStartPayload {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultPayload {
  toolCallId: string;
  toolName: string;
  isError: boolean;
  output: string;
  durationMs: number;
}

export interface TerminalChunkPayload {
  stream: 'stdout' | 'stderr';
  chunk: string;
}

export interface FileDiffPayload {
  filePath: string;
  originalContent: string;
  modifiedContent: string;
}

export interface ApprovalRequiredPayload {
  approvalId: string;
  toolName: string;
  commandOrArgs: string;
  riskLevel: 'HIGH';
  reason: string;
}

export interface SessionErrorPayload {
  message: string;
  code?: string;
  nodeId?: string;
  taskId?: string;
  consecutiveFailures?: number;
  maxConsecutiveFailures?: number;
  command?: string;
  output?: string;
}

export interface DonePayload {
  status?: string;
  taskId?: string;
  approvalId?: string;
  nodeId?: string;
}

export interface SsePayloadMap {
  thought_delta: ThoughtDeltaPayload;
  text_delta: TextDeltaPayload;
  tool_start: ToolStartPayload;
  tool_result: ToolResultPayload;
  terminal_chunk: TerminalChunkPayload;
  file_diff: FileDiffPayload;
  approval_required: ApprovalRequiredPayload;
  session_error: SessionErrorPayload;
  done: DonePayload;
}

export interface SseEventEnvelope<TType extends SseEventType = SseEventType> {
  eventId: number | null;
  sessionId: string;
  timestamp: number;
  type: TType;
  payload: SsePayloadMap[TType];
}
