import path from 'node:path';
import {
  SessionManager as PiSessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type FileEntry,
  type SessionEntry,
  type ToolResultEvent,
  type ToolResultEventResult,
} from '@earendil-works/pi-coding-agent';
import { WORKSPACE_ROOT } from './sandbox/docker-sandbox.js';
import {
  ToolCallRepository,
  type ApprovalDecision,
  type ContextEntryRepository,
  type Database,
  type DrizzleDb,
  type SessionContextEntryRecord,
  type ToolCallRecord,
} from './storage/index.js';

export const DEFAULT_SYSTEM_PROMPT =
  'You are CodePilot, an autonomous coding agent operating strictly inside an isolated /workspace sandbox. Write minimal, well-tested code, run unit tests after changes, and fix any failures.';

export const DEFAULT_MAX_TOOL_OUTPUT_CHARS = 12_000;
export const DEFAULT_MAX_TOOL_DETAILS_CHARS = 4_000;
export const DEFAULT_MAX_APPROVAL_META_CHARS = 1_000;

export const PAUSED_SIBLING_TOOL_RESULT_TEXT =
  'Tool call was not executed because the turn paused for human approval on another tool call. Re-invoke this tool if it is still needed.';

export const INTERRUPTED_TOOL_RESULT_TEXT = '[Tool execution was interrupted]';

/**
 * Pi built-in tool names whose structured `details` payloads (e.g. edit diffs,
 * bash truncation metadata) must retain their native shape and are exempt from
 * `truncateToolDetails` replacement.
 */
export const BUILTIN_PI_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read',
  'bash',
  'powershell',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
]);

const APPROVAL_PLACEHOLDER_PREFIX = 'WAITING_APPROVAL:';
const PAUSED_SIBLING_PLACEHOLDER_RE =
  /^WAITING_APPROVAL:[^:\s]+:Session paused awaiting human approval\.?$/;

type AppendableMessage = Parameters<PiSessionManager['appendMessage']>[0];
type ToolResultMessagePayload = Extract<AppendableMessage, { role: 'toolResult' }>;

export type ContextEntryRepoLike = Pick<
  ContextEntryRepository,
  'insertIgnoreConflict' | 'findByEntryId' | 'listBySession'
>;

export type ToolCallRepoLike = Pick<
  ToolCallRepository,
  | 'insertPendingIgnoreConflict'
  | 'markRunning'
  | 'completeToolCall'
  | 'markNonTerminalInterruptedBySession'
  | 'listByAssistantEntry'
  | 'listBySession'
>;

export interface ContextManagerOptions {
  contextEntryRepo: ContextEntryRepoLike;
  toolCallRepo?: ToolCallRepoLike;
  db?: Database;
  systemPrompt?: string;
  maxToolOutputChars?: number;
  maxToolDetailsChars?: number;
}

export interface ContextExtensionOptions {
  onCheckpoint?: () => Promise<void>;
  onCheckpointError?: (
    error: unknown,
    eventType: 'turn_end' | 'session_compact'
  ) => void | Promise<void>;
}

export interface HydratePiSessionOptions {
  /**
   * When true (default), inspects the hydrated active branch for unfinished assistant
   * tool calls lacking persisted `toolResult` entries and repairs them using durable
   * `tool_calls` rows (restoring completed results and mapping `pending`/`running`/interrupted
   * calls to `"[Tool execution was interrupted]"` without re-executing them).
   */
  repairIncompleteTools?: boolean;
}

export interface HydratedPiSession {
  sessionManager: PiSessionManager;
  loadedEntryCount: number;
  loadedEntryIds: string[];
  repairedToolCallIds: string[];
}

export interface ApprovalToolTarget {
  toolCallId: string;
  toolName: string;
  commandOrArgs: string;
}

export interface ApprovalExecOutcome {
  isError: boolean;
  output: string;
}

export interface ApprovalContinuation {
  messageRole: 'system' | 'user';
  displayContent: string;
  promptText: string;
}

export interface ApplyApprovalOutcomeInput {
  sessionId: string;
  approval: ApprovalToolTarget;
  decision: ApprovalDecision;
  reason?: string;
  execOutcome?: ApprovalExecOutcome;
  cwd?: string;
  tx?: DrizzleDb;
}

export interface ApplyApprovalOutcomeResult extends ApprovalContinuation {
  patchedEntryId: string;
  persistedEntryIds: string[];
}

export interface CheckpointSyncer {
  syncCheckpoint(options?: { tx?: DrizzleDb }): Promise<SessionContextEntryRecord[]>;
  getCommittedEntryIds(): string[];
}

/**
 * Thrown when persisting a context entry encounters an existing `(sessionId, entryId)`
 * whose stored type, parent, or payload differs from the incoming entry.
 */
export class ContextEntryConflictError extends Error {
  public readonly sessionId: string;
  public readonly entryId: string;

  constructor(sessionId: string, entryId: string, message?: string) {
    super(
      message ??
        `Conflicting context entry "${entryId}" already exists for session "${sessionId}".`
    );
    this.name = 'ContextEntryConflictError';
    this.sessionId = sessionId;
    this.entryId = entryId;
  }
}

/**
 * Thrown when an approval outcome cannot be paired cleanly with an active,
 * unresolved `toolCall` on the session's current branch.
 */
export class ApprovalToolCallPairingError extends Error {
  public readonly sessionId: string;
  public readonly toolCallId: string;
  public readonly toolName: string;

  constructor(sessionId: string, toolCallId: string, toolName: string, message?: string) {
    super(
      message ??
        `Cannot pair approval outcome for tool "${toolName}" (toolCallId="${toolCallId}"): no matching toolCall found on active branch of session "${sessionId}".`
    );
    this.name = 'ApprovalToolCallPairingError';
    this.sessionId = sessionId;
    this.toolCallId = toolCallId;
    this.toolName = toolName;
  }
}

function stripNullChars(value: string): string {
  return value.includes('\u0000') ? value.replace(/\u0000/g, '') : value;
}

function sanitizeJsonbValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return stripNullChars(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : sanitizeJsonbValue(item)));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};
    for (const rawKey of Object.keys(obj)) {
      const prop = obj[rawKey];
      if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        sanitized[stripNullChars(rawKey)] = sanitizeJsonbValue(prop);
      }
    }
    return sanitized;
  }
  return null;
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return stripNullChars(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeJsonValue(item)));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    const sanitizedEntries: Array<[string, unknown]> = [];
    for (const rawKey of Object.keys(obj)) {
      const prop = obj[rawKey];
      if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
        sanitizedEntries.push([stripNullChars(rawKey), prop]);
      }
    }
    sanitizedEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, prop] of sanitizedEntries) {
      normalized[key] = normalizeJsonValue(prop);
    }
    return normalized;
  }
  return null;
}

/**
 * Produces a deterministic JSON string with lexicographically sorted object keys
 * (and PostgreSQL-incompatible `\u0000` characters stripped) so JSONB rows read back
 * from PostgreSQL compare cleanly for idempotency checks.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeJsonValue(value));
}

/**
 * Selects the active, compaction-trimmed slice of stored `session_context_entries` rows.
 * Only considers compaction entries along the active leaf path so compactions on abandoned
 * branches cannot trim ancestors needed by the active branch.
 *
 * Leaf invariant: assumes `rows` is ordered by ascending `seq` and that the last appended
 * row (`rows[rows.length - 1]`) is the active branch leaf, matching `PiSessionManager._buildIndex()`.
 * Calling `branch()` in memory without appending at least one new entry does not persist a leaf move.
 */
export function selectActiveContextRows(
  rows: readonly SessionContextEntryRecord[]
): SessionContextEntryRecord[] {
  if (rows.length === 0) {
    return [];
  }

  const byEntryId = new Map<string, SessionContextEntryRecord>();
  for (const row of rows) {
    byEntryId.set(row.entryId, row);
  }

  const activePath: SessionContextEntryRecord[] = [];
  const visited = new Set<string>();
  // Invariant: highest-seq row is the persisted leaf pointer (mirrors PiSessionManager._buildIndex).
  let current: SessionContextEntryRecord | undefined = rows[rows.length - 1];

  while (current && !visited.has(current.entryId)) {
    visited.add(current.entryId);
    activePath.push(current);
    current = current.parentEntryId ? byEntryId.get(current.parentEntryId) : undefined;
  }
  activePath.reverse();

  let latestCompaction: SessionContextEntryRecord | null = null;
  for (let i = activePath.length - 1; i >= 0; i -= 1) {
    if (activePath[i].entryType === 'compaction') {
      latestCompaction = activePath[i];
      break;
    }
  }

  if (!latestCompaction) {
    return [...rows];
  }

  const rawFirstKept = latestCompaction.payload?.firstKeptEntryId;
  const firstKeptEntryId =
    typeof rawFirstKept === 'string' && rawFirstKept.length > 0 ? rawFirstKept : null;
  const keptRow = firstKeptEntryId ? byEntryId.get(firstKeptEntryId) : undefined;

  const minSeq = keptRow
    ? Math.min(latestCompaction.seq, keptRow.seq)
    : latestCompaction.seq;

  return rows.filter((row) => row.seq >= minSeq);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeSliceHead(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) {
    return '';
  }
  if (maxUnits >= str.length) {
    return str;
  }
  const end = maxUnits;
  return isHighSurrogate(str.charCodeAt(end - 1)) && isLowSurrogate(str.charCodeAt(end))
    ? str.slice(0, end - 1)
    : str.slice(0, end);
}

function safeSliceTail(str: string, maxUnits: number): string {
  if (maxUnits <= 0 || str.length === 0) {
    return '';
  }
  if (maxUnits >= str.length) {
    return str;
  }
  const start = str.length - maxUnits;
  return isLowSurrogate(str.charCodeAt(start)) && isHighSurrogate(str.charCodeAt(start - 1))
    ? str.slice(start + 1)
    : str.slice(start);
}

const DIAGNOSTIC_LINE_RE =
  /(?:\[ERROR\]|\b(?:ERROR|FAILED|FAIL|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|ImportError|ModuleNotFoundError|Exception)\b|\bTS\d{4}\b)/;

function extractDiagnosticExcerpt(middle: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  const kept: string[] = [];
  let used = 0;

  for (const line of middle.split('\n')) {
    if (!DIAGNOSTIC_LINE_RE.test(line)) {
      continue;
    }
    const sep = kept.length > 0 ? 1 : 0;
    const remaining = maxChars - used - sep;
    if (remaining <= 0) {
      break;
    }
    const clipped = line.length > remaining ? safeSliceHead(line, remaining) : line;
    kept.push(clipped);
    used += sep + clipped.length;
  }

  return kept.join('\n');
}

/**
 * Truncates oversized string output preserving head and tail — plus any diagnostic/error
 * lines from the omitted middle section — while guaranteeing the returned string length
 * never exceeds `Math.max(0, maxChars)`.
 */
export function truncateToolOutput(
  output: string,
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): string {
  if (maxChars <= 0) {
    return '';
  }
  if (output.length <= maxChars) {
    return output;
  }

  const maxMarker = `\n...[truncated ${output.length} chars]...\n`;
  if (maxChars <= maxMarker.length + 2) {
    return safeSliceHead(output, maxChars);
  }

  const diagHeader = '\n...[truncated; preserved error lines]...\n';
  const diagTotalBudget = maxChars - diagHeader.length - maxMarker.length;
  if (diagTotalBudget >= 20) {
    const diagBudget = Math.floor(diagTotalBudget * 0.4);
    const headBudget = Math.floor((diagTotalBudget - diagBudget) * 0.5);
    const tailBudget = diagTotalBudget - diagBudget - headBudget;

    const head = safeSliceHead(output, headBudget);
    const tail = safeSliceTail(output, tailBudget);
    const middle = output.slice(head.length, output.length - tail.length);
    const excerpt = extractDiagnosticExcerpt(middle, diagBudget);

    if (excerpt.length > 0) {
      const omitted = Math.max(0, output.length - head.length - tail.length - excerpt.length);
      return `${head}${diagHeader}${excerpt}\n...[truncated ${omitted} chars]...\n${tail}`;
    }
  }

  const bodyBudget = maxChars - maxMarker.length;
  const headBudget = Math.floor(bodyBudget * 0.6);
  const tailBudget = bodyBudget - headBudget;

  const head = safeSliceHead(output, headBudget);
  const tail = safeSliceTail(output, tailBudget);
  const omitted = output.length - head.length - tail.length;
  return `${head}\n...[truncated ${omitted} chars]...\n${tail}`;
}

/**
 * Proportionally truncates text blocks inside a Pi `tool_result` `content` array
 * while leaving non-text blocks (such as images) untouched.
 * Guarantees total text length across all blocks is `<= Math.max(0, maxChars)`.
 */
export function truncateToolResultContent(
  content: ToolResultEvent['content'],
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): { content: ToolResultEvent['content']; modified: boolean } {
  if (content.length === 0) {
    return { content, modified: false };
  }

  if (maxChars <= 0) {
    let modified = false;
    const cleared = content.map((block) => {
      if (block.type !== 'text' || block.text.length === 0) {
        return block;
      }
      modified = true;
      return { ...block, text: '' };
    });
    return { content: modified ? cleared : content, modified };
  }

  let totalTextChars = 0;
  for (const block of content) {
    if (block.type === 'text') {
      totalTextChars += block.text.length;
    }
  }

  if (totalTextChars <= maxChars) {
    return { content, modified: false };
  }

  const shares = content.map((block) =>
    block.type === 'text'
      ? Math.min(block.text.length, Math.floor((maxChars * block.text.length) / totalTextChars))
      : 0
  );

  let allocated = shares.reduce((sum, s) => sum + s, 0);
  let remainder = maxChars - allocated;

  for (let i = 0; i < content.length && remainder > 0; i += 1) {
    const block = content[i];
    if (block.type === 'text' && shares[i] < block.text.length) {
      shares[i] += 1;
      allocated += 1;
      remainder -= 1;
    }
  }

  let modified = false;
  const nextContent = content.map((block, idx) => {
    if (block.type !== 'text') {
      return block;
    }
    const budget = shares[idx];
    if (budget <= 0) {
      if (block.text.length === 0) {
        return block;
      }
      modified = true;
      return { ...block, text: '' };
    }
    if (block.text.length <= budget) {
      return block;
    }
    modified = true;
    return {
      ...block,
      text: truncateToolOutput(block.text, budget),
    };
  });

  return { content: nextContent, modified };
}

/**
 * Lightweight fallback guard for non-built-in `tool_result` `details` objects.
 * Replaces non-JSON-serializable (e.g. circular) or oversized `details` with a
 * safe bounded summary object so downstream JSONB persistence cannot fail or bloat.
 */
export function truncateToolDetails(
  details: unknown,
  maxChars = DEFAULT_MAX_TOOL_DETAILS_CHARS
): { details: unknown; modified: boolean } {
  if (details === undefined || details === null) {
    return { details, modified: false };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(details) ?? '';
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      details: {
        truncated: true,
        unserializable: true,
        error: truncateToolOutput(reason, Math.max(0, maxChars)),
      },
      modified: true,
    };
  }

  if (maxChars <= 0) {
    return {
      details: {
        truncated: true,
        originalChars: serialized.length,
        preview: '',
      },
      modified: true,
    };
  }

  if (serialized.length <= maxChars) {
    return { details, modified: false };
  }

  return {
    details: {
      truncated: true,
      originalChars: serialized.length,
      preview: truncateToolOutput(serialized, maxChars),
    },
    modified: true,
  };
}

/**
 * Extracts bounded text from tool result content blocks for downstream SSE events.
 */
export function extractToolResultText(
  content: ToolResultEvent['content'],
  maxChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): string {
  const joined = content
    .filter(
      (block): block is Extract<(typeof content)[number], { type: 'text' }> => block.type === 'text'
    )
    .map((block) => block.text)
    .join('\n');

  return truncateToolOutput(joined, maxChars);
}

function boundApprovalMetaField(value: string, maxOutputChars: number): string {
  const metaBudget = Math.min(
    DEFAULT_MAX_APPROVAL_META_CHARS,
    Math.max(32, Math.floor(Math.max(1, maxOutputChars) / 3))
  );
  return truncateToolOutput(stripNullChars(value), metaBudget);
}

function assertExecOutcomeForApprove(
  decision: ApprovalDecision,
  approval: ApprovalToolTarget,
  execOutcome?: ApprovalExecOutcome
): asserts execOutcome is ApprovalExecOutcome {
  if (decision === 'APPROVE' && !execOutcome) {
    throw new Error(
      `execOutcome is required when decision is "APPROVE" for tool "${approval.toolName}" (toolCallId="${approval.toolCallId}").`
    );
  }
}

function formatApprovalToolResultText(
  input: {
    approval: ApprovalToolTarget;
    decision: ApprovalDecision;
    reason?: string;
    execOutcome?: ApprovalExecOutcome;
  },
  maxOutputChars: number
): string {
  if (input.decision === 'APPROVE') {
    assertExecOutcomeForApprove(input.decision, input.approval, input.execOutcome);
    const rawOutput = stripNullChars(input.execOutcome.output);
    const effectiveOutput = rawOutput.length > 0 ? rawOutput : '(no output)';
    return truncateToolOutput(effectiveOutput, maxOutputChars);
  }

  const boundedCommand = boundApprovalMetaField(input.approval.commandOrArgs, maxOutputChars);
  const boundedReason = boundApprovalMetaField(
    input.reason?.trim() || 'No reason provided.',
    maxOutputChars
  );
  const rawRejection = `Human reviewer REJECTED tool call "${stripNullChars(input.approval.toolName)}" (${boundedCommand}). Reason: ${boundedReason}`;
  return truncateToolOutput(rawRejection, maxOutputChars);
}

/**
 * Formats bounded continuation messages and prompts after human approval resolution.
 * On `APPROVE`, `promptText` intentionally avoids duplicating the tool execution output
 * because the full bounded output is already placed into the paired `toolResult` entry.
 */
export function buildApprovalContinuation(
  input: {
    approval: ApprovalToolTarget;
    decision: ApprovalDecision;
    reason?: string;
    execOutcome?: ApprovalExecOutcome;
  },
  maxOutputChars = DEFAULT_MAX_TOOL_OUTPUT_CHARS
): ApprovalContinuation {
  const { approval, decision, reason, execOutcome } = input;
  const safeToolName = stripNullChars(approval.toolName);
  const boundedCommand = boundApprovalMetaField(approval.commandOrArgs, maxOutputChars);
  const trimmedReason = reason?.trim();
  const boundedReason = trimmedReason
    ? boundApprovalMetaField(trimmedReason, maxOutputChars)
    : null;

  if (decision === 'APPROVE') {
    assertExecOutcomeForApprove(decision, approval, execOutcome);
    const boundedOutput = truncateToolOutput(
      stripNullChars(execOutcome.output) || '(no output)',
      maxOutputChars
    );
    const displayContent = truncateToolOutput(
      [
        `Human reviewer APPROVED tool "${safeToolName}" (${boundedCommand}).`,
        boundedReason ? `Reviewer note: ${boundedReason}` : null,
        `Deterministic execution result (isError=${Boolean(execOutcome.isError)}):`,
        boundedOutput,
      ]
        .filter(Boolean)
        .join('\n'),
      maxOutputChars
    );

    const promptText = truncateToolOutput(
      [
        `Human reviewer APPROVED tool "${safeToolName}" (${boundedCommand}).`,
        boundedReason ? `Reviewer note: ${boundedReason}` : null,
        `The paired tool result in context has been updated with the execution output (isError=${Boolean(execOutcome.isError)}). Continue from that tool result and finish or summarize the task.`,
      ]
        .filter(Boolean)
        .join('\n'),
      maxOutputChars
    );

    return {
      messageRole: 'system',
      displayContent,
      promptText,
    };
  }

  const rejectionNote = truncateToolOutput(
    [
      `Human reviewer REJECTED tool "${safeToolName}" (${boundedCommand}).`,
      `Rejection reason: ${boundedReason ?? 'No reason provided.'}`,
      'Do not repeat the rejected action; revise your approach or explain next steps safely.',
    ].join('\n'),
    maxOutputChars
  );

  return {
    messageRole: 'user',
    displayContent: rejectionNote,
    promptText: rejectionNote,
  };
}

function serializeEntryPayload(entry: SessionEntry): Record<string, unknown> {
  const jsonClone = JSON.parse(JSON.stringify(entry)) as unknown;
  return sanitizeJsonbValue(jsonClone) as Record<string, unknown>;
}

function extractRawToolResultText(content: ToolResultMessagePayload['content']): string {
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

export function isApprovalPlaceholderToolResult(message: ToolResultMessagePayload): boolean {
  if (!Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) => block.type === 'text' && block.text.startsWith(APPROVAL_PLACEHOLDER_PREFIX)
  );
}

export function isPausedSiblingPlaceholder(message: ToolResultMessagePayload): boolean {
  if (!message.isError || !Array.isArray(message.content)) {
    return false;
  }
  const text = extractRawToolResultText(message.content).trim();
  return PAUSED_SIBLING_PLACEHOLDER_RE.test(text);
}

interface AssistantToolCallRef {
  id: string;
  name: string;
}

function extractAssistantToolCallRefs(content: unknown): AssistantToolCallRef[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const refs: AssistantToolCallRef[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'toolCall' &&
      typeof (block as { id?: unknown }).id === 'string' &&
      typeof (block as { name?: unknown }).name === 'string'
    ) {
      refs.push({
        id: (block as { id: string }).id,
        name: (block as { name: string }).name,
      });
    }
  }
  return refs;
}

/**
 * Builds a `toolResult` message for an unfinished/dangling `toolCall` discovered on read:
 * - Restores the persisted result if `tool_calls` recorded a non-interrupted terminal outcome.
 * - Maps `pending`, `running`, `interrupted`, or missing rows to a synthetic error result
 *   with `INTERRUPTED_TOOL_RESULT_TEXT` so the model is informed and never blindly re-runs tools.
 */
export function buildRepairedToolResultMessage(
  toolCall: AssistantToolCallRef,
  record?: ToolCallRecord | null
): ToolResultMessagePayload {
  if (
    record &&
    (record.status === 'completed' || (record.status === 'error' && !record.interrupted))
  ) {
    const restoredContent =
      Array.isArray(record.resultContent) && record.resultContent.length > 0
        ? (structuredClone(record.resultContent) as unknown as ToolResultMessagePayload['content'])
        : [
            {
              type: 'text' as const,
              text:
                record.status === 'error'
                  ? (record.errorMessage ?? 'Tool execution failed.')
                  : '',
            },
          ];

    return {
      role: 'toolResult',
      toolCallId: toolCall.id,
      toolName: stripNullChars(toolCall.name),
      content: restoredContent,
      ...(record.resultDetails !== null && record.resultDetails !== undefined
        ? {
            details: structuredClone(
              record.resultDetails
            ) as ToolResultMessagePayload['details'],
          }
        : {}),
      isError: record.status === 'error' ? true : Boolean(record.isError),
      ...(typeof record.durationMs === 'number' ? { durationMs: record.durationMs } : {}),
      timestamp: record.completedAt ?? record.updatedAt,
    };
  }

  return {
    role: 'toolResult',
    toolCallId: toolCall.id,
    toolName: stripNullChars(toolCall.name),
    content: [{ type: 'text', text: INTERRUPTED_TOOL_RESULT_TEXT }],
    isError: true,
    timestamp: record?.updatedAt ?? Date.now(),
  };
}

/**
 * Pre-flight read-time repair over a message array (mirroring OpenCode's `toModelMessages`
 * defensive fallback): guarantees that every non-error/non-aborted `assistant` `toolCall`
 * is immediately followed by a paired `toolResult`, injecting `"[Tool execution was interrupted]"`
 * (or a restored terminal `ToolCallRecord` when supplied) for any unmatched calls.
 */
export function repairUnmatchedToolCallsInMessages<TMessage extends { role: string }>(
  messages: readonly TMessage[],
  toolCallById?: ReadonlyMap<string, ToolCallRecord>
): { messages: TMessage[]; modified: boolean; repairedToolCallIds: string[] } {
  const repaired: TMessage[] = [];
  const repairedToolCallIds: string[] = [];
  let pendingToolCalls: AssistantToolCallRef[] = [];
  let answeredIds = new Set<string>();
  const heldSystemMessages: TMessage[] = [];
  let modified = false;

  const flushPending = () => {
    if (pendingToolCalls.length > 0) {
      for (const tc of pendingToolCalls) {
        if (!answeredIds.has(tc.id)) {
          repaired.push(
            buildRepairedToolResultMessage(tc, toolCallById?.get(tc.id)) as unknown as TMessage
          );
          repairedToolCallIds.push(tc.id);
          modified = true;
        }
      }
      pendingToolCalls = [];
      answeredIds = new Set<string>();
    }
    if (heldSystemMessages.length > 0) {
      repaired.push(...heldSystemMessages);
      heldSystemMessages.length = 0;
    }
  };

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      flushPending();
      const assistantMsg = msg as unknown as {
        stopReason?: string;
        content?: unknown;
      };
      if (assistantMsg.stopReason !== 'error' && assistantMsg.stopReason !== 'aborted') {
        const calls = extractAssistantToolCallRefs(assistantMsg.content);
        if (calls.length > 0) {
          pendingToolCalls = calls;
          answeredIds = new Set<string>();
        }
      }
      repaired.push(msg);
    } else if (msg.role === 'toolResult') {
      const trMsg = msg as unknown as { toolCallId?: unknown };
      if (typeof trMsg.toolCallId === 'string') {
        answeredIds.add(trMsg.toolCallId);
      }
      repaired.push(msg);
    } else if (msg.role === 'system') {
      if (pendingToolCalls.length > 0) {
        heldSystemMessages.push(msg);
      } else {
        repaired.push(msg);
      }
    } else {
      flushPending();
      repaired.push(msg);
    }
  }

  flushPending();

  return {
    messages: modified ? repaired : (messages as TMessage[]),
    modified,
    repairedToolCallIds,
  };
}

function isSubsequentTurnBoundary(
  entry: SessionEntry,
  assistantToolCallIds: ReadonlySet<string>
): boolean {
  if (entry.type === 'compaction' || entry.type === 'branch_summary') {
    return true;
  }
  if (entry.type === 'message') {
    if (entry.message.role !== 'toolResult') {
      return true;
    }
    return !assistantToolCallIds.has(entry.message.toolCallId);
  }
  return false;
}

function replaySameTurnEntry(
  piSessionManager: PiSessionManager,
  entry: SessionEntry,
  idRemap: Map<string, string>
): void {
  switch (entry.type) {
    case 'message': {
      if (entry.message.role !== 'toolResult') {
        return;
      }
      const cloned = structuredClone(entry.message) as ToolResultMessagePayload;
      const messageToAppend: ToolResultMessagePayload = isPausedSiblingPlaceholder(cloned)
        ? {
            ...cloned,
            content: [{ type: 'text', text: PAUSED_SIBLING_TOOL_RESULT_TEXT }],
            isError: true,
          }
        : cloned;
      const newId = piSessionManager.appendMessage(messageToAppend);
      idRemap.set(entry.id, newId);
      return;
    }
    case 'custom_message': {
      const newId = piSessionManager.appendCustomMessageEntry(
        entry.customType,
        structuredClone(entry.content),
        entry.display,
        entry.details !== undefined ? structuredClone(entry.details) : undefined
      );
      idRemap.set(entry.id, newId);
      return;
    }
    case 'custom': {
      const newId = piSessionManager.appendCustomEntry(
        entry.customType,
        entry.data !== undefined ? structuredClone(entry.data) : undefined
      );
      idRemap.set(entry.id, newId);
      return;
    }
    case 'usage': {
      const created = piSessionManager.appendUsage(
        entry.kind,
        entry.provider,
        entry.model,
        structuredClone(entry.usage),
        entry.note
      );
      idRemap.set(entry.id, created.id);
      return;
    }
    case 'label': {
      const targetId = idRemap.get(entry.targetId) ?? entry.targetId;
      if (piSessionManager.getEntry(targetId)) {
        const newId = piSessionManager.appendLabelChange(targetId, entry.label);
        idRemap.set(entry.id, newId);
      }
      return;
    }
    case 'thinking_level_change': {
      const newId = piSessionManager.appendThinkingLevelChange(entry.thinkingLevel);
      idRemap.set(entry.id, newId);
      return;
    }
    case 'model_change': {
      const newId = piSessionManager.appendModelChange(entry.provider, entry.modelId);
      idRemap.set(entry.id, newId);
      return;
    }
    case 'session_info': {
      if (entry.name !== undefined) {
        const newId = piSessionManager.appendSessionInfo(entry.name);
        idRemap.set(entry.id, newId);
      }
      return;
    }
    case 'context_edit': {
      const targetId = idRemap.get(entry.targetId) ?? entry.targetId;
      if (piSessionManager.getEntry(targetId)) {
        const newId = piSessionManager.appendContextEdit(
          targetId,
          entry.replacement ? structuredClone(entry.replacement) : null
        );
        idRemap.set(entry.id, newId);
      }
      return;
    }
    case 'compaction':
    case 'branch_summary':
      return;
  }
}

/**
 * Bridges Pi's in-memory SessionManager with PostgreSQL (`session_context_entries`),
 * provides lightweight global `tool_result` truncation, and handles strict
 * `toolCall -> toolResult` pairing when resuming after human approval.
 */
export class ContextManager {
  private readonly contextEntryRepo: ContextEntryRepoLike;
  private readonly toolCallRepo?: ToolCallRepoLike;
  private readonly db?: Database;
  private readonly systemPrompt: string;
  private readonly maxToolOutputChars: number;
  private readonly maxToolDetailsChars: number;

  constructor(options: ContextManagerOptions) {
    this.contextEntryRepo = options.contextEntryRepo;
    this.toolCallRepo =
      options.toolCallRepo ?? (options.db ? new ToolCallRepository(options.db) : undefined);
    this.db = options.db;
    this.systemPrompt = options.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.maxToolOutputChars = options.maxToolOutputChars ?? DEFAULT_MAX_TOOL_OUTPUT_CHARS;
    this.maxToolDetailsChars =
      options.maxToolDetailsChars ??
      Math.min(DEFAULT_MAX_TOOL_DETAILS_CHARS, this.maxToolOutputChars);
  }

  public getToolCallRepo(): ToolCallRepoLike | undefined {
    return this.toolCallRepo;
  }

  public getMaxToolOutputChars(): number {
    return this.maxToolOutputChars;
  }

  public getMaxToolDetailsChars(): number {
    return this.maxToolDetailsChars;
  }

  /**
   * Returns an immutable system prompt prefix so provider-side prompt caching remains intact.
   */
  public getStaticSystemPrompt(): string {
    return this.systemPrompt;
  }

  /**
   * Hydrates an in-memory Pi `SessionManager` from active (compaction-trimmed)
   * PostgreSQL context entries, and repairs any dangling/interrupted tail tool calls
   * on read using durable `tool_calls` state (restoring completed tool results and
   * mapping `pending`/`running`/interrupted calls to `"[Tool execution was interrupted]"`).
   *
   * Note: assumes the highest-`seq` persisted entry is the active branch leaf (see
   * `selectActiveContextRows`). Preserves POSIX sandbox `cwd` values (such as `/workspace`)
   * verbatim even when the backend host runs on Windows.
   */
  public async hydratePiSession(
    sessionId: string,
    cwd = WORKSPACE_ROOT,
    tx?: DrizzleDb,
    options: HydratePiSessionOptions = {}
  ): Promise<HydratedPiSession> {
    const normalizedCwd = cwd.startsWith('/') ? path.posix.normalize(cwd) : cwd;
    const rows = await this.contextEntryRepo.listBySession(sessionId, tx);
    const activeRows = selectActiveContextRows(rows);
    const entries = activeRows.map(
      (row) => structuredClone(row.payload) as unknown as FileEntry
    );
    const loadedEntryIds = activeRows.map((row) => row.entryId);

    const sessionManager =
      entries.length > 0
        ? PiSessionManager.inMemory(normalizedCwd, { id: sessionId }, entries)
        : PiSessionManager.inMemory(normalizedCwd, { id: sessionId });

    if (normalizedCwd.startsWith('/') && sessionManager.getCwd() !== normalizedCwd) {
      (sessionManager as unknown as { cwd: string }).cwd = normalizedCwd;
      const header = sessionManager.getHeader();
      if (header) {
        header.cwd = normalizedCwd;
      }
    }

    const repairedToolCallIds: string[] = [];
    if (options.repairIncompleteTools !== false) {
      const branchEntries = sessionManager.getBranch();
      let tailAssistantIdx = -1;

      for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
        const entry = branchEntries[i];
        if (entry.type === 'compaction' || entry.type === 'branch_summary') {
          break;
        }
        if (entry.type === 'message') {
          if (entry.message.role === 'assistant') {
            tailAssistantIdx = i;
            break;
          }
          if (entry.message.role !== 'toolResult') {
            break;
          }
        }
      }

      if (tailAssistantIdx !== -1) {
        const astEntry = branchEntries[tailAssistantIdx];
        if (astEntry.type === 'message' && astEntry.message.role === 'assistant') {
          const stopReason = (astEntry.message as { stopReason?: string }).stopReason;
          if (stopReason !== 'error' && stopReason !== 'aborted') {
            const toolCalls = extractAssistantToolCallRefs(astEntry.message.content);
            if (toolCalls.length > 0) {
              const answeredIds = new Set<string>();
              for (let i = tailAssistantIdx + 1; i < branchEntries.length; i += 1) {
                const entry = branchEntries[i];
                if (entry.type === 'message' && entry.message.role === 'toolResult') {
                  answeredIds.add(entry.message.toolCallId);
                }
              }

              const missingCalls = toolCalls.filter((tc) => !answeredIds.has(tc.id));
              if (missingCalls.length > 0) {
                const storedToolCalls = this.toolCallRepo
                  ? await this.toolCallRepo.listByAssistantEntry(sessionId, astEntry.id, tx)
                  : [];
                const byToolCallId = new Map<string, ToolCallRecord>(
                  storedToolCalls.map((rec) => [rec.toolCallId, rec])
                );

                for (const tc of missingCalls) {
                  const repairedMsg = buildRepairedToolResultMessage(
                    tc,
                    byToolCallId.get(tc.id)
                  );
                  sessionManager.appendMessage(repairedMsg);
                  repairedToolCallIds.push(tc.id);
                }
              }
            }
          }
        }
      }
    }

    return {
      sessionManager,
      loadedEntryCount: activeRows.length,
      loadedEntryIds,
      repairedToolCallIds,
    };
  }

  /**
   * Persists a single Pi `SessionEntry` idempotently, throwing `ContextEntryConflictError`
   * if the same `(sessionId, entryId)` already exists with differing metadata or payload.
   */
  public async persistEntry(
    sessionId: string,
    entry: SessionEntry,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord> {
    const payload = serializeEntryPayload(entry);
    const parentEntryId = entry.parentId ?? null;

    const inserted = await this.contextEntryRepo.insertIgnoreConflict(
      {
        sessionId,
        entryId: entry.id,
        parentEntryId,
        entryType: entry.type,
        payload,
      },
      tx
    );

    if (inserted) {
      return inserted;
    }

    const existing = await this.contextEntryRepo.findByEntryId(sessionId, entry.id, tx);
    if (!existing) {
      throw new ContextEntryConflictError(
        sessionId,
        entry.id,
        `Insert conflict occurred for entry "${entry.id}" in session "${sessionId}", but existing row could not be loaded.`
      );
    }

    const sameType = existing.entryType === entry.type;
    const sameParent = (existing.parentEntryId ?? null) === parentEntryId;
    const samePayload =
      canonicalJsonStringify(existing.payload) === canonicalJsonStringify(payload);

    if (sameType && sameParent && samePayload) {
      return existing;
    }

    throw new ContextEntryConflictError(sessionId, entry.id);
  }

  /**
   * Persists all uncommitted Pi entries in order, using an external `tx` if provided
   * or wrapping the batch in `db.transaction(...)` when `db` is configured.
   */
  public async persistDeltaEntries(
    sessionId: string,
    piSessionManager: PiSessionManager,
    committedEntryIds: Iterable<string>,
    tx?: DrizzleDb
  ): Promise<SessionContextEntryRecord[]> {
    const committedSet = new Set<string>(committedEntryIds);
    const delta = piSessionManager.getEntries().filter((entry) => !committedSet.has(entry.id));

    if (delta.length === 0) {
      return [];
    }

    const writeBatch = async (activeTx?: DrizzleDb): Promise<SessionContextEntryRecord[]> => {
      const records: SessionContextEntryRecord[] = [];
      for (const entry of delta) {
        records.push(await this.persistEntry(sessionId, entry, activeTx));
      }
      return records;
    };

    if (tx) {
      return writeBatch(tx);
    }
    if (this.db) {
      return this.db.transaction((innerTx) => writeBatch(innerTx));
    }
    return writeBatch(undefined);
  }

  /**
   * Creates a serialized checkpoint syncer that commits delta Pi `SessionEntry` rows
   * and advances `committedEntryIds` only after persistence succeeds.
   */
  public createCheckpointSyncer(
    sessionId: string,
    piSessionManager: PiSessionManager,
    initialCommittedIds: Iterable<string> = []
  ): CheckpointSyncer {
    const committedEntryIds = new Set<string>(initialCommittedIds);
    let mutex: Promise<void> = Promise.resolve();

    const syncCheckpoint: CheckpointSyncer['syncCheckpoint'] = (options = {}) => {
      const run = mutex.then(async () => {
        const persisted = await this.persistDeltaEntries(
          sessionId,
          piSessionManager,
          committedEntryIds,
          options.tx
        );
        for (const record of persisted) {
          committedEntryIds.add(record.entryId);
        }
        return persisted;
      });

      mutex = run.then(
        () => {},
        () => {}
      );

      return run;
    };

    return {
      syncCheckpoint,
      getCommittedEntryIds: () => Array.from(committedEntryIds),
    };
  }

  /**
   * Builds a Pi Extension that:
   * 1. Truncates oversized `tool_result` `content` globally, and truncates `details` only
   *    for non-built-in tools so Pi's built-in tool `details` structures remain intact.
   * 2. Runs optional `onCheckpoint` on `turn_end` / `session_compact`. A persistence failure
   *    aborts the active run (`ctx.abort()`, not awaited) and reports `onCheckpointError`.
   *    The handler still rethrows so Pi can emit `extension_error`; the runner swallows that
   *    throw, so abort is what ends the agent loop. Entries are left uncommitted for a later
   *    successful checkpoint. Manual `compact()` runs while idle, so its caller must treat
   *    `onCheckpointError` as a failed compaction.
   */
  public createContextExtension(options: ContextExtensionOptions = {}): ExtensionFactory {
    const maxOutputChars = this.maxToolOutputChars;
    const maxDetailsChars = this.maxToolDetailsChars;

    return (pi: ExtensionAPI) => {
      pi.on('context', (event) => {
        const res = repairUnmatchedToolCallsInMessages(event.messages);
        if (!res.modified) {
          return undefined;
        }
        return { messages: res.messages };
      });

      pi.on('tool_result', (event: ToolResultEvent): ToolResultEventResult | undefined => {
        const contentRes = truncateToolResultContent(event.content, maxOutputChars);
        const detailsRes = BUILTIN_PI_TOOL_NAMES.has(event.toolName)
          ? { details: event.details, modified: false }
          : truncateToolDetails(event.details, maxDetailsChars);

        if (!contentRes.modified && !detailsRes.modified) {
          return undefined;
        }

        // Omitting `structuredContent` when `content` changes causes Pi's extension runner
        // to drop stale `structuredContent` automatically.
        return {
          ...(contentRes.modified ? { content: contentRes.content } : {}),
          ...(detailsRes.modified ? { details: detailsRes.details } : {}),
        };
      });

      if (options.onCheckpoint) {
        const checkpoint = options.onCheckpoint;

        const runCheckpointOrAbort = async (
          eventType: 'turn_end' | 'session_compact',
          ctx?: Pick<ExtensionContext, 'abort'>
        ): Promise<void> => {
          try {
            await checkpoint();
          } catch (err) {
            // Do not await: AgentSession.abort() waits until this handler returns.
            ctx?.abort?.();
            try {
              await options.onCheckpointError?.(err, eventType);
            } catch {
              // Do not mask the primary checkpoint persistence error
            }
            throw err;
          }
        };

        pi.on('turn_end', async (_event, ctx) => {
          await runCheckpointOrAbort('turn_end', ctx);
          return undefined;
        });
        pi.on('session_compact', async (_event, ctx) => {
          await runCheckpointOrAbort('session_compact', ctx);
        });
      }
    };
  }

  /**
   * Strictly pairs a human approval decision/outcome with the corresponding `toolCall`
   * on the active branch, replacing any `WAITING_APPROVAL:` placeholder `toolResult`
   * via append-only branching (fixing `isError`, rewriting paused sibling placeholders,
   * and replaying all same-turn sibling `toolResult` and non-message entries), or returning
   * idempotently if the identical approval outcome was already applied.
   */
  public async applyApprovalOutcome(
    input: ApplyApprovalOutcomeInput
  ): Promise<ApplyApprovalOutcomeResult> {
    if (input.decision === 'APPROVE') {
      assertExecOutcomeForApprove(input.decision, input.approval, input.execOutcome);
    }

    const continuation = this.buildApprovalContinuation({
      approval: input.approval,
      decision: input.decision,
      reason: input.reason,
      execOutcome: input.execOutcome,
    });

    const { sessionManager: piSessionManager, loadedEntryIds } = await this.hydratePiSession(
      input.sessionId,
      input.cwd ?? WORKSPACE_ROOT,
      input.tx,
      { repairIncompleteTools: false }
    );

    const branchEntries = piSessionManager.getBranch();
    let assistantIdx = -1;
    const assistantToolCallIds = new Set<string>();

    for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
      const entry = branchEntries[i];
      if (
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        Array.isArray(entry.message.content)
      ) {
        const hasTargetToolCall = entry.message.content.some(
          (block) => block.type === 'toolCall' && block.id === input.approval.toolCallId
        );
        if (hasTargetToolCall) {
          assistantIdx = i;
          for (const block of entry.message.content) {
            if (block.type === 'toolCall') {
              assistantToolCallIds.add(block.id);
            }
          }
          break;
        }
      }
    }

    if (assistantIdx === -1) {
      throw new ApprovalToolCallPairingError(
        input.sessionId,
        input.approval.toolCallId,
        input.approval.toolName
      );
    }

    const toolResultText = formatApprovalToolResultText(
      {
        approval: input.approval,
        decision: input.decision,
        reason: input.reason,
        execOutcome: input.execOutcome,
      },
      this.maxToolOutputChars
    );

    const resolvedIsError =
      input.decision === 'REJECT' ? true : Boolean(input.execOutcome?.isError);

    let targetToolResultIdx = -1;
    let firstPausedSiblingIdx = -1;
    let firstSubsequentTurnIdx = -1;

    for (let i = assistantIdx + 1; i < branchEntries.length; i += 1) {
      const entry = branchEntries[i];
      if (isSubsequentTurnBoundary(entry, assistantToolCallIds)) {
        firstSubsequentTurnIdx = i;
        break;
      }

      if (entry.type === 'message' && entry.message.role === 'toolResult') {
        if (targetToolResultIdx === -1 && entry.message.toolCallId === input.approval.toolCallId) {
          targetToolResultIdx = i;
        } else if (
          firstPausedSiblingIdx === -1 &&
          entry.message.toolCallId !== input.approval.toolCallId &&
          isPausedSiblingPlaceholder(entry.message)
        ) {
          firstPausedSiblingIdx = i;
        }
      }
    }

    if (targetToolResultIdx !== -1) {
      const existingEntry = branchEntries[targetToolResultIdx];
      if (existingEntry.type === 'message' && existingEntry.message.role === 'toolResult') {
        const existingMsg = existingEntry.message;
        if (!isApprovalPlaceholderToolResult(existingMsg)) {
          const existingText = extractRawToolResultText(existingMsg.content);
          if (
            existingMsg.isError === resolvedIsError &&
            existingText === toolResultText &&
            firstPausedSiblingIdx === -1
          ) {
            return {
              ...continuation,
              patchedEntryId: existingEntry.id,
              persistedEntryIds: [],
            };
          }

          throw new ApprovalToolCallPairingError(
            input.sessionId,
            input.approval.toolCallId,
            input.approval.toolName,
            `Cannot apply approval outcome for tool "${input.approval.toolName}" (toolCallId="${input.approval.toolCallId}"): tool call already has a non-placeholder toolResult in session "${input.sessionId}".`
          );
        }
      }
    }

    if (firstSubsequentTurnIdx !== -1) {
      throw new ApprovalToolCallPairingError(
        input.sessionId,
        input.approval.toolCallId,
        input.approval.toolName,
        `Cannot apply approval outcome for tool "${input.approval.toolName}" (toolCallId="${input.approval.toolCallId}"): subsequent conversation entries already exist after the paused turn in session "${input.sessionId}".`
      );
    }

    const newToolResultMessage: ToolResultMessagePayload = {
      role: 'toolResult',
      toolCallId: input.approval.toolCallId,
      toolName: stripNullChars(input.approval.toolName),
      content: [{ type: 'text', text: toolResultText }],
      isError: resolvedIsError,
      timestamp: Date.now(),
    };

    let patchedEntryId: string;

    const rewriteStartIdx =
      targetToolResultIdx !== -1 && firstPausedSiblingIdx !== -1
        ? Math.min(targetToolResultIdx, firstPausedSiblingIdx)
        : targetToolResultIdx !== -1
          ? targetToolResultIdx
          : firstPausedSiblingIdx;

    if (rewriteStartIdx !== -1) {
      const branchAnchor = branchEntries[rewriteStartIdx - 1];
      piSessionManager.branch(branchAnchor.id);

      const idRemap = new Map<string, string>();
      let replacedTarget = false;

      for (let i = rewriteStartIdx; i < branchEntries.length; i += 1) {
        const entry = branchEntries[i];
        if (i === targetToolResultIdx) {
          patchedEntryId = piSessionManager.appendMessage(newToolResultMessage);
          idRemap.set(entry.id, patchedEntryId);
          replacedTarget = true;
          continue;
        }
        if (
          entry.type === 'message' &&
          entry.message.role === 'toolResult' &&
          entry.message.toolCallId === input.approval.toolCallId
        ) {
          continue;
        }
        replaySameTurnEntry(piSessionManager, entry, idRemap);
      }

      if (!replacedTarget) {
        patchedEntryId = piSessionManager.appendMessage(newToolResultMessage);
      }
    } else {
      const anchorId = branchEntries[branchEntries.length - 1].id;
      if (piSessionManager.getLeafId() !== anchorId) {
        piSessionManager.branch(anchorId);
      }
      patchedEntryId = piSessionManager.appendMessage(newToolResultMessage);
    }

    const persisted = await this.persistDeltaEntries(
      input.sessionId,
      piSessionManager,
      loadedEntryIds,
      input.tx
    );

    return {
      ...continuation,
      patchedEntryId: patchedEntryId!,
      persistedEntryIds: persisted.map((record) => record.entryId),
    };
  }

  public buildApprovalContinuation(input: {
    approval: ApprovalToolTarget;
    decision: ApprovalDecision;
    reason?: string;
    execOutcome?: ApprovalExecOutcome;
  }): ApprovalContinuation {
    return buildApprovalContinuation(input, this.maxToolOutputChars);
  }
}
