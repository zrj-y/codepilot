'use client';

import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePlus2,
  GitBranch,
  Loader2,
  Play,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Square,
  Trash2,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type {
  CircuitBreakerItem,
  PendingApprovalItem,
  TestRoundProgress,
  ToolCallActivity,
} from '@/hooks/useAgentStream';
import type {
  ApprovalDecision,
  CircuitBreakerAction,
  CreateSessionRequest,
  MessageRecord,
  SessionStatus,
} from '@/lib/types';
import { cn } from '@/lib/utils';

export interface StarterFileDraft {
  id: string;
  path: string;
  content: string;
}

export const DEFAULT_STARTER_FILES: StarterFileDraft[] = [
  {
    id: 'demo_calc',
    path: 'src/calculator.py',
    content: [
      'def add(a: float, b: float) -> float:',
      '    return a + b',
      '',
      'def divide(a: float, b: float) -> float:',
      '    # BUG: missing zero-division guard and uses integer floor division',
      '    return a // b',
      '',
    ].join('\n'),
  },
  {
    id: 'demo_test',
    path: 'tests/test_calculator.py',
    content: [
      'import pytest',
      'from src.calculator import add, divide',
      '',
      'def test_add():',
      '    assert add(2, 3) == 5',
      '',
      'def test_divide_float():',
      '    assert divide(5, 2) == 2.5',
      '',
      'def test_divide_by_zero():',
      '    with pytest.raises(ValueError, match="Cannot divide by zero"):',
      '        divide(10, 0)',
      '',
    ].join('\n'),
  },
];

export interface SessionCreatorFormProps {
  isSubmitting: boolean;
  error?: string | null;
  onSubmit: (payload: CreateSessionRequest) => Promise<void> | void;
  onCancel?: () => void;
}

export function SessionCreatorForm({
  isSubmitting,
  error,
  onSubmit,
  onCancel,
}: SessionCreatorFormProps) {
  const [mode, setMode] = useState<'files' | 'repo'>('files');
  const [repoUrl, setRepoUrl] = useState('');
  const [drafts, setDrafts] = useState<StarterFileDraft[]>(() =>
    DEFAULT_STARTER_FILES.map((item) => ({ ...item }))
  );
  const [localError, setLocalError] = useState<string | null>(null);

  const handleAddFile = () => {
    setDrafts((prev) => [
      ...prev,
      { id: `draft_${Date.now()}_${prev.length}`, path: '', content: '' },
    ]);
  };

  const handleRemoveFile = (id: string) => {
    setDrafts((prev) => prev.filter((item) => item.id !== id));
  };

  const handleUpdateDraft = (id: string, field: 'path' | 'content', value: string) => {
    setDrafts((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item))
    );
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    if (mode === 'repo') {
      const trimmed = repoUrl.trim();
      if (!trimmed) {
        setLocalError('Please enter a GitHub repository URL or owner/repo shorthand.');
        return;
      }
      await onSubmit({ repoUrl: trimmed });
      return;
    }

    const files: Record<string, string> = {};
    for (const draft of drafts) {
      const p = draft.path.trim();
      if (!p) continue;
      files[p] = draft.content;
    }
    await onSubmit(Object.keys(files).length > 0 ? { files } : {});
  };

  const displayError = localError || error;

  return (
    <form onSubmit={handleSubmit} className="space-y-3">
      <div className="flex items-center gap-1.5 rounded-md border border-border bg-background/70 p-1">
        <button
          type="button"
          onClick={() => {
            setMode('files');
            setLocalError(null);
          }}
          className={cn(
            'flex flex-1 items-center justify-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors',
            mode === 'files'
              ? 'bg-primary text-primary-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <FilePlus2 className="h-3.5 w-3.5" />
          Starter Files
        </button>
        <button
          type="button"
          onClick={() => {
            setMode('repo');
            setLocalError(null);
          }}
          className={cn(
            'flex flex-1 items-center justify-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition-colors',
            mode === 'repo'
              ? 'bg-primary text-primary-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          )}
        >
          <GitBranch className="h-3.5 w-3.5" />
          GitHub Repository
        </button>
      </div>

      {mode === 'repo' ? (
        <div className="space-y-1.5">
          <label className="text-xs font-medium text-foreground">
            GitHub Repository URL
          </label>
          <Input
            value={repoUrl}
            onChange={(e) => setRepoUrl(e.target.value)}
            placeholder="https://github.com/owner/repo or owner/repo"
            className="font-mono"
            disabled={isSubmitting}
          />
          <p className="text-[11px] text-muted-foreground">
            Imports repository files via GitHub MCP into an offline gVisor/Docker sandbox.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-foreground">
              Initial Workspace Files ({drafts.length})
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={handleAddFile}
              disabled={isSubmitting}
            >
              <FilePlus2 className="h-3 w-3" />
              Add File
            </Button>
          </div>
          <div className="max-h-64 space-y-2 overflow-y-auto pr-1">
            {drafts.map((draft) => (
              <div
                key={draft.id}
                className="space-y-1.5 rounded-md border border-border bg-background/60 p-2"
              >
                <div className="flex items-center gap-1.5">
                  <Input
                    value={draft.path}
                    onChange={(e) => handleUpdateDraft(draft.id, 'path', e.target.value)}
                    placeholder="src/app.py"
                    className="h-7 font-mono text-[11px]"
                    disabled={isSubmitting}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
                    onClick={() => handleRemoveFile(draft.id)}
                    disabled={isSubmitting}
                    title="Remove file"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
                <Textarea
                  value={draft.content}
                  onChange={(e) => handleUpdateDraft(draft.id, 'content', e.target.value)}
                  placeholder="File contents..."
                  rows={4}
                  className="min-h-[68px] font-mono text-[11px]"
                  disabled={isSubmitting}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {displayError && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-rose-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{displayError}</span>
        </div>
      )}

      <div className="flex items-center justify-end gap-2 pt-1">
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={isSubmitting}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? (
            <>
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Provisioning Sandbox...
            </>
          ) : (
            <>
              <Play className="h-3.5 w-3.5" />
              Start Isolated Sandbox
            </>
          )}
        </Button>
      </div>
    </form>
  );
}

function ApprovalCard({
  item,
  onResolve,
}: {
  item: PendingApprovalItem;
  onResolve: (approvalId: string, decision: ApprovalDecision, reason?: string) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  const isPending = item.status === 'PENDING';
  const isSubmitting = item.status === 'SUBMITTING';

  const handleDecision = async (decision: ApprovalDecision) => {
    const trimmed = note.trim();
    await onResolve(item.approvalId, decision, trimmed.length > 0 ? trimmed : undefined);
  };

  return (
    <Card
      className={cn(
        'border-amber-500/50 bg-amber-950/20 shadow-md',
        item.status === 'APPROVE' && 'border-emerald-500/40 bg-emerald-950/20',
        item.status === 'REJECT' && 'border-rose-500/40 bg-rose-950/20'
      )}
    >
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {item.status === 'APPROVE' ? (
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
            ) : item.status === 'REJECT' ? (
              <ShieldX className="h-4 w-4 text-rose-400" />
            ) : (
              <ShieldAlert className="h-4 w-4 text-amber-400" />
            )}
            <CardTitle className="text-xs font-semibold text-foreground">
              High-Risk Action Requires Approval
            </CardTitle>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge variant="warning" className="text-[10px]">
              {item.riskLevel}
            </Badge>
            <Badge variant="secondary" className="text-[10px]">
              {item.toolName}
            </Badge>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{item.reason}</p>
      </CardHeader>

      <CardContent className="space-y-2.5">
        <pre className="max-h-32 overflow-auto rounded border border-border/80 bg-[#070b13] p-2 font-mono text-[11px] text-amber-200 whitespace-pre-wrap break-all">
          {item.commandOrArgs || '(no arguments)'}
        </pre>

        {isPending || isSubmitting ? (
          <>
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Optional reviewer note or rejection reason..."
              disabled={isSubmitting}
              className="h-7 text-[11px]"
            />
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[10px] text-muted-foreground">
                ID: {item.approvalId}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={isSubmitting}
                  onClick={() => void handleDecision('REJECT')}
                >
                  {isSubmitting ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ShieldX className="h-3 w-3" />
                  )}
                  Reject
                </Button>
                <Button
                  variant="success"
                  size="sm"
                  disabled={isSubmitting}
                  onClick={() => void handleDecision('APPROVE')}
                >
                  {isSubmitting ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3 w-3" />
                  )}
                  Approve &amp; Run
                </Button>
              </div>
            </div>
          </>
        ) : (
          <div className="flex items-center justify-between text-[11px]">
            <Badge variant={item.status === 'APPROVE' ? 'success' : 'destructive'}>
              {item.status === 'APPROVE' ? 'Approved — Resuming Execution' : 'Rejected'}
            </Badge>
            {item.decisionReason && (
              <span className="truncate text-muted-foreground">Note: {item.decisionReason}</span>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function CircuitBreakerCard({
  item,
  onResolve,
}: {
  item: CircuitBreakerItem;
  onResolve: (nodeId: string, action: CircuitBreakerAction, reason?: string) => Promise<void>;
}) {
  const [guidance, setGuidance] = useState('');
  const isSubmitting = item.status === 'SUBMITTING';

  const handleAction = async (action: CircuitBreakerAction) => {
    const trimmed = guidance.trim();
    await onResolve(item.nodeId, action, trimmed.length > 0 ? trimmed : undefined);
  };

  return (
    <Card className="border-rose-500/50 bg-rose-950/20 shadow-md">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-rose-400" />
            <CardTitle className="text-xs font-semibold text-foreground">
              Unit-Test Circuit Breaker Tripped
            </CardTitle>
          </div>
          <Badge variant="destructive" className="text-[10px]">
            {item.consecutiveFailures}/{item.maxConsecutiveFailures} Failed
          </Badge>
        </div>
        <p className="text-[11px] text-rose-200/80">{item.message}</p>
      </CardHeader>
      <CardContent className="space-y-2.5">
        {item.command && (
          <div className="rounded border border-border/80 bg-[#070b13] px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
            Last command: <span className="text-foreground">{item.command}</span>
          </div>
        )}
        <Input
          value={guidance}
          onChange={(e) => setGuidance(e.target.value)}
          placeholder="Optional hint for the agent if resuming (e.g. check edge cases in divide)..."
          disabled={isSubmitting}
          className="h-7 text-[11px]"
        />
        <div className="flex items-center justify-end gap-1.5">
          <Button
            variant="outline"
            size="sm"
            disabled={isSubmitting}
            onClick={() => void handleAction('ABORT')}
          >
            <Square className="h-3 w-3" />
            Abort Task
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={isSubmitting}
            onClick={() => void handleAction('RESUME')}
          >
            {isSubmitting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Play className="h-3 w-3" />
            )}
            Resume Agent
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function ToolCallRow({ call }: { call: ToolCallActivity }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-md border border-border/70 bg-background/50 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left hover:bg-accent/50"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          )}
          {call.status === 'running' ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
          ) : call.status === 'success' ? (
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
          )}
          <Wrench className="h-3 w-3 shrink-0 text-muted-foreground" />
          <span className="truncate font-mono text-[11px] font-medium text-foreground">
            {call.toolName}
          </span>
        </span>
        {call.durationMs !== null && (
          <span className="flex shrink-0 items-center gap-0.5 font-mono text-[10px] text-muted-foreground">
            <Clock className="h-2.5 w-2.5" />
            {call.durationMs}ms
          </span>
        )}
      </button>

      {expanded && (
        <div className="space-y-1.5 border-t border-border/60 bg-[#070b13] p-2 font-mono text-[11px]">
          <div>
            <div className="mb-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
              Args
            </div>
            <pre className="max-h-28 overflow-auto whitespace-pre-wrap break-all text-slate-300">
              {JSON.stringify(call.args, null, 2)}
            </pre>
          </div>
          {call.output && (
            <div>
              <div className="mb-0.5 text-[10px] uppercase tracking-wider text-muted-foreground">
                Output
              </div>
              <pre
                className={cn(
                  'max-h-36 overflow-auto whitespace-pre-wrap break-words',
                  call.status === 'error' ? 'text-rose-300' : 'text-emerald-200/90'
                )}
              >
                {call.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SystemLogCard({ message }: { message: MessageRecord }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-lg border border-border/60 bg-secondary/40 text-xs text-muted-foreground">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:text-foreground"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-400" />
          <span className="shrink-0">System / Approval Log</span>
        </span>
        <span className="shrink-0 font-mono text-[10px]">{formatTime(message.createdAt)}</span>
      </button>
      {expanded && (
        <div className="max-h-56 overflow-y-auto border-t border-border/60 px-3 py-2 whitespace-pre-wrap break-words leading-relaxed">
          {message.content}
        </div>
      )}
    </div>
  );
}

function SystemLogGroup({ messages }: { messages: MessageRecord[] }) {
  const [expanded, setExpanded] = useState(false);

  if (messages.length === 1) {
    return <SystemLogCard message={messages[0]} />;
  }

  return (
    <div className="rounded-lg border border-border/80 bg-background/60 text-xs text-muted-foreground">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:text-foreground"
      >
        <span className="flex min-w-0 items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0" />
          )}
          <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-400" />
          <span className="shrink-0">System / Approval Logs</span>
        </span>
        <span className="shrink-0 font-mono text-[10px]">{messages.length} logs</span>
      </button>
      {expanded && (
        <div className="max-h-72 space-y-1.5 overflow-y-auto border-t border-border/60 p-2">
          {messages.map((msg) => (
            <SystemLogCard key={msg.id} message={msg} />
          ))}
        </div>
      )}
    </div>
  );
}

type MessageBlock =
  | { kind: 'message'; message: MessageRecord }
  | { kind: 'system_group'; id: string; messages: MessageRecord[] };

function groupMessages(messages: MessageRecord[]): MessageBlock[] {
  const blocks: MessageBlock[] = [];
  let systemRun: MessageRecord[] = [];

  const flush = () => {
    if (systemRun.length > 0) {
      blocks.push({ kind: 'system_group', id: `sys_${systemRun[0].id}`, messages: systemRun });
      systemRun = [];
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemRun.push(msg);
    } else {
      flush();
      blocks.push({ kind: 'message', message: msg });
    }
  }
  flush();
  return blocks;
}

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '';
  }
}

export interface ChatStreamProps {
  sessionId: string | null;
  sessionStatus: SessionStatus | null;
  isCreatingSession: boolean;
  createSessionError?: string | null;
  messages: MessageRecord[];
  liveThought: string;
  liveText: string;
  toolCalls: ToolCallActivity[];
  pendingApprovals: PendingApprovalItem[];
  circuitBreaker: CircuitBreakerItem | null;
  testRounds: TestRoundProgress;
  isRunning: boolean;
  lastError: string | null;
  onCreateSession: (payload: CreateSessionRequest) => Promise<void>;
  onSendMessage: (content: string) => Promise<void>;
  onResolveApproval: (
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string
  ) => Promise<void>;
  onResolveCircuitBreaker: (
    nodeId: string,
    action: CircuitBreakerAction,
    reason?: string
  ) => Promise<void>;
  onDismissError?: () => void;
  className?: string;
}

export function ChatStream({
  sessionId,
  sessionStatus,
  isCreatingSession,
  createSessionError,
  messages,
  liveThought,
  liveText,
  toolCalls,
  pendingApprovals,
  circuitBreaker,
  testRounds,
  isRunning,
  lastError,
  onCreateSession,
  onSendMessage,
  onResolveApproval,
  onResolveCircuitBreaker,
  onDismissError,
  className,
}: ChatStreamProps) {
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [thoughtExpanded, setThoughtExpanded] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const stickyBottomRef = useRef(true);

  const hasPendingApproval = pendingApprovals.some(
    (item) => item.status === 'PENDING' || item.status === 'SUBMITTING'
  );
  const hasWaitingCircuitBreaker =
    circuitBreaker !== null && circuitBreaker.status !== 'RESOLVED';
  const isDestroyed = sessionStatus === 'DESTROYED';
  const composerDisabled =
    !sessionId ||
    isDestroyed ||
    isRunning ||
    sending ||
    hasPendingApproval ||
    hasWaitingCircuitBreaker;

  useEffect(() => {
    if (!stickyBottomRef.current) return;
    const el = feedRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, liveText, toolCalls.length, pendingApprovals.length, circuitBreaker]);

  const handleFeedScroll = () => {
    const el = feedRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickyBottomRef.current = distanceFromBottom <= 40;
  };

  const submitPrompt = async () => {
    const trimmed = prompt.trim();
    if (!trimmed || composerDisabled) return;
    setSending(true);
    setPrompt('');
    try {
      await onSendMessage(trimmed);
    } catch {
      // Restore draft on send failure so the user does not lose their instruction
      setPrompt(trimmed);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submitPrompt();
    }
  };

  if (!sessionId) {
    return (
      <section className={cn('flex h-full min-h-0 flex-col bg-card/40 p-4', className)}>
        <div className="my-auto mx-auto w-full max-w-lg space-y-4">
          <div className="space-y-1">
            <Badge variant="default" className="text-[10px]">
              Pi Agent + Hardened Docker Sandbox
            </Badge>
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Launch an Autonomous Coding Session
            </h2>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Provision an offline isolated sandbox container with starter files or a GitHub repo.
              CodePilot edits code, iterates on unit tests, streams live diffs, and pauses for your
              approval before destructive or remote actions.
            </p>
          </div>
          <Card>
            <CardContent className="pt-4">
              <SessionCreatorForm
                isSubmitting={isCreatingSession}
                error={createSessionError}
                onSubmit={onCreateSession}
              />
            </CardContent>
          </Card>
        </div>
      </section>
    );
  }

  return (
    <section className={cn('flex h-full min-h-0 flex-col overflow-hidden bg-card/40', className)}>
      {testRounds.totalRuns > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card/90 px-3 py-1.5 text-[11px]">
          <div className="flex items-center gap-2">
            <span className="font-medium text-muted-foreground">Unit-Test Loop</span>
            <div className="flex items-center gap-1" aria-label="Test failure circuit breaker progress">
              {Array.from({ length: testRounds.maxFailures }).map((_, idx) => {
                const filledFailure = idx < testRounds.consecutiveFailures;
                return (
                  <span
                    key={idx}
                    className={cn(
                      'h-1.5 w-4 rounded-full transition-colors',
                      testRounds.lastPassed
                        ? 'bg-emerald-500/80'
                        : filledFailure
                          ? 'bg-amber-400'
                          : 'bg-secondary'
                    )}
                  />
                );
              })}
            </div>
          </div>
          <span className="truncate font-mono text-[10px] text-muted-foreground">
            {testRounds.lastPassed
              ? 'Passing'
              : `${testRounds.consecutiveFailures}/${testRounds.maxFailures} consecutive failures`}
          </span>
        </div>
      )}

      <div
        ref={feedRef}
        onScroll={handleFeedScroll}
        className="flex-1 space-y-3 overflow-y-auto p-3.5"
      >
        {messages.length === 0 && !liveThought && !liveText && toolCalls.length === 0 && (
          <div className="rounded-lg border border-dashed border-border bg-background/40 p-4 text-center">
            <Bot className="mx-auto mb-2 h-5 w-5 text-primary/80" />
            <p className="text-xs font-medium text-foreground">Sandbox is ready</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Describe a feature or bug to fix — e.g.{' '}
              <button
                type="button"
                className="font-mono text-primary underline-offset-2 hover:underline"
                onClick={() =>
                  setPrompt('Run pytest, diagnose all failing tests, fix src/calculator.py, and re-run pytest until green.')
                }
              >
                &ldquo;Run pytest and fix all failing tests&rdquo;
              </button>
              .
            </p>
          </div>
        )}

        {groupMessages(messages).map((block) => {
          if (block.kind === 'system_group') {
            return <SystemLogGroup key={block.id} messages={block.messages} />;
          }
          const msg = block.message;
          const isUser = msg.role === 'user';
          return (
            <div
              key={msg.id}
              className={cn(
                'flex flex-col gap-1 rounded-lg border p-3 text-xs leading-relaxed',
                isUser && 'ml-6 border-primary/30 bg-primary/10 text-foreground',
                !isUser && 'mr-4 border-border bg-card text-foreground'
              )}
            >
              <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                <span className="flex items-center gap-1 font-semibold uppercase tracking-wider">
                  {isUser ? (
                    <>
                      <User className="h-3 w-3 text-primary" />
                      You
                    </>
                  ) : (
                    <>
                      <Bot className="h-3 w-3 text-primary" />
                      CodePilot
                    </>
                  )}
                </span>
                <span className="font-mono">{formatTime(msg.createdAt)}</span>
              </div>
              <div className="whitespace-pre-wrap break-words">{msg.content}</div>
            </div>
          );
        })}

        {liveThought && (
          <div className="rounded-lg border border-border/80 bg-background/60">
            <button
              type="button"
              onClick={() => setThoughtExpanded((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5 font-medium">
                {thoughtExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <Brain className="h-3.5 w-3.5 text-primary" />
                Thinking Process
                {isRunning && <Loader2 className="h-3 w-3 animate-spin text-primary" />}
              </span>
              <span className="font-mono text-[10px]">{liveThought.length} chars</span>
            </button>
            {thoughtExpanded && (
              <div className="max-h-56 overflow-y-auto border-t border-border/60 px-3 py-2 font-mono text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words">
                {liveThought}
              </div>
            )}
          </div>
        )}

        {toolCalls.length > 0 && (
          <div className="rounded-lg border border-border/80 bg-background/60">
            <button
              type="button"
              onClick={() => setToolsExpanded((v) => !v)}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5 font-medium">
                {toolsExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <Wrench className="h-3.5 w-3.5 text-primary" />
                Tool Calls
                {toolCalls.some((call) => call.status === 'running') && (
                  <Loader2 className="h-3 w-3 animate-spin text-primary" />
                )}
              </span>
              <span className="font-mono text-[10px]">
                {toolCalls.length} {toolCalls.length === 1 ? 'call' : 'calls'}
              </span>
            </button>
            {toolsExpanded && (
              <div className="max-h-72 space-y-1.5 overflow-y-auto border-t border-border/60 p-2">
                {toolCalls.map((call) => (
                  <ToolCallRow key={call.toolCallId} call={call} />
                ))}
              </div>
            )}
          </div>
        )}

        {(liveText || isRunning) && (
          <div className="mr-4 flex flex-col gap-1 rounded-lg border border-primary/30 bg-card p-3 text-xs leading-relaxed">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
              <Bot className="h-3 w-3" />
              CodePilot
              {isRunning && <Loader2 className="h-3 w-3 animate-spin" />}
            </div>
            <div className="whitespace-pre-wrap break-words text-foreground">
              {liveText || (
                <span className="text-muted-foreground">Analyzing workspace and planning steps...</span>
              )}
              {isRunning && (
                <span className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse bg-primary align-middle" />
              )}
            </div>
          </div>
        )}

        {pendingApprovals.map((item) => (
          <ApprovalCard
            key={item.approvalId}
            item={item}
            onResolve={onResolveApproval}
          />
        ))}

        {circuitBreaker && circuitBreaker.status !== 'RESOLVED' && (
          <CircuitBreakerCard item={circuitBreaker} onResolve={onResolveCircuitBreaker} />
        )}

        {lastError && (
          <div className="flex items-start justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-rose-300">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span className="break-words">{lastError}</span>
            </div>
            {onDismissError && (
              <button
                type="button"
                onClick={onDismissError}
                className="shrink-0 text-rose-300/80 hover:text-rose-100"
                title="Dismiss error"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submitPrompt();
        }}
        className="shrink-0 border-t border-border bg-card p-3"
      >
        <div className="space-y-2">
          <Textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={handleKeyDown}
            disabled={composerDisabled}
            rows={3}
            placeholder={
              isDestroyed
                ? 'Session has been destroyed. Start a new session to continue.'
                : hasPendingApproval
                  ? 'Resolve the pending high-risk approval card above to continue...'
                  : hasWaitingCircuitBreaker
                    ? 'Resume or abort the circuit breaker pause above to continue...'
                    : isRunning
                      ? 'Agent is running inside the sandbox...'
                      : 'Ask CodePilot to inspect files, fix bugs, run tests, or prepare a PR... (Enter to send)'
            }
            className="resize-none bg-background text-xs"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {hasPendingApproval
                ? 'Paused awaiting human approval'
                : hasWaitingCircuitBreaker
                  ? 'Paused by 5-round test circuit breaker'
                  : isRunning
                    ? 'Streaming live output from sandbox...'
                    : 'Enter to send · Shift+Enter for newline'}
            </span>
            <Button type="submit" size="sm" disabled={composerDisabled || !prompt.trim()}>
              {sending || isRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              Send
            </Button>
          </div>
        </div>
      </form>
    </section>
  );
}
