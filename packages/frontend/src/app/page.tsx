'use client';

import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Check,
  ChevronDown,
  Copy,
  FileDiff,
  History,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { ChatStream, SessionCreatorForm } from '@/components/ChatStream';
import { CodeDiffViewer } from '@/components/CodeDiffViewer';
import { TerminalPanel } from '@/components/TerminalPanel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useAgentStream } from '@/hooks/useAgentStream';
import { ApiError, apiClient } from '@/lib/api';
import type {
  ApprovalDecision,
  CircuitBreakerAction,
  CreateSessionRequest,
  DonePayload,
  SessionFileContent,
  SessionRecord,
  SessionStatus,
} from '@/lib/types';
import { cn } from '@/lib/utils';

const ACTIVE_SESSION_STORAGE_KEY = 'codepilot:activeSessionId';

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function readInitialSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('session')?.trim();
    if (fromUrl) return fromUrl;
    const fromStorage = window.localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY)?.trim();
    return fromStorage || null;
  } catch {
    return null;
  }
}

function persistActiveSessionId(sessionId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    if (sessionId) {
      window.localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
      url.searchParams.set('session', sessionId);
    } else {
      window.localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
      url.searchParams.delete('session');
    }
    window.history.replaceState({}, '', url.toString());
  } catch {
    // Ignore storage/history failures in restricted environments
  }
}

export default function WorkbenchPage() {
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<SessionStatus | null>(null);
  const [sandboxId, setSandboxId] = useState<string | null>(null);
  const [repoUrl, setRepoUrl] = useState<string | null>(null);
  const [recentSessions, setRecentSessions] = useState<SessionRecord[]>([]);
  const [files, setFiles] = useState<SessionFileContent[]>([]);
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);
  const [isHydratingSession, setIsHydratingSession] = useState(false);
  const [streamEnabled, setStreamEnabled] = useState(false);

  const [isCreatingSession, setIsCreatingSession] = useState(false);
  const [createSessionError, setCreateSessionError] = useState<string | null>(null);
  const [showNewSessionModal, setShowNewSessionModal] = useState(false);
  const [showSessionMenu, setShowSessionMenu] = useState(false);
  const [isDestroying, setIsDestroying] = useState(false);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  // Split-pane proportions & mobile tab state
  const [leftPanePercent, setLeftPanePercent] = useState(42);
  const [codePanePercent, setCodePanePercent] = useState(64);
  const [mobileTab, setMobileTab] = useState<'chat' | 'code' | 'terminal'>('chat');

  const workspaceContainerRef = useRef<HTMLDivElement | null>(null);
  const rightPaneRef = useRef<HTMLDivElement | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const sessionMenuRef = useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const refreshRecentSessions = useCallback(async () => {
    try {
      const res = await apiClient.listSessions(20);
      setRecentSessions(res.sessions);
    } catch {
      // Non-fatal: backend may not be reachable yet
    }
  }, []);

  const refreshFiles = useCallback(async (targetSessionId: string) => {
    if (!targetSessionId) return;
    setIsLoadingFiles(true);
    try {
      const res = await apiClient.getSessionFiles(targetSessionId);
      if (activeSessionIdRef.current === targetSessionId) {
        setFiles(res.files);
      }
    } catch {
      // Ignore file refresh errors (e.g. while session is destroyed or transitioning)
    } finally {
      if (activeSessionIdRef.current === targetSessionId) {
        setIsLoadingFiles(false);
      }
    }
  }, []);

  const hydrateFromDetailRef = useRef<(detail: Awaited<ReturnType<typeof apiClient.getSession>>) => void>(
    () => {}
  );

  const syncSessionState = useCallback(
    async (targetSessionId: string, options: { fetchFiles?: boolean; clearIfMissing?: boolean } = {}) => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;

      setIsHydratingSession(true);
      try {
        const detail = await apiClient.getSession(targetSessionId, { signal: controller.signal });
        if (controller.signal.aborted || activeSessionIdRef.current !== targetSessionId) {
          return;
        }

        setSessionStatus(detail.session.status);
        setSandboxId(detail.session.sandboxId);
        setRepoUrl(detail.session.repoUrl);
        hydrateFromDetailRef.current(detail);

        const isLive = detail.session.status !== 'DESTROYED';
        setStreamEnabled(isLive);

        if ((options.fetchFiles ?? true) && detail.session.status === 'READY') {
          await refreshFiles(targetSessionId);
        } else if (!isLive) {
          setFiles([]);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.isNotFound && options.clearIfMissing) {
          persistActiveSessionId(null);
          setActiveSessionId(null);
          setSessionStatus(null);
          setSandboxId(null);
          setRepoUrl(null);
          setFiles([]);
          setStreamEnabled(false);
          return;
        }
        setBannerNotice(
          err instanceof Error ? `Failed to load session: ${err.message}` : 'Failed to load session.'
        );
      } finally {
        if (activeSessionIdRef.current === targetSessionId) {
          setIsHydratingSession(false);
        }
      }
    },
    [refreshFiles]
  );

  const handleStreamDone = useCallback(
    (payload: DonePayload) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;

      if (payload.status === 'DESTROYED') {
        setSessionStatus('DESTROYED');
        setSandboxId(null);
        setStreamEnabled(false);
        void refreshRecentSessions();
        return;
      }

      void syncSessionState(sid, { fetchFiles: true });
      void refreshRecentSessions();
    },
    [refreshRecentSessions, syncSessionState]
  );

  const handlePermanentStreamClose = useCallback(
    (statusCode: number, message: string) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      if (statusCode === 409) {
        setSessionStatus('DESTROYED');
        setStreamEnabled(false);
        void syncSessionState(sid, { fetchFiles: false });
      } else if (statusCode === 404) {
        setBannerNotice(`Session "${sid}" no longer exists (${message}).`);
        setStreamEnabled(false);
      }
    },
    [syncSessionState]
  );

  const stream = useAgentStream({
    sessionId: activeSessionId,
    enabled: streamEnabled,
    onDone: handleStreamDone,
    onPermanentClose: handlePermanentStreamClose,
  });

  useEffect(() => {
    hydrateFromDetailRef.current = stream.hydrateFromDetail;
  }, [stream.hydrateFromDetail]);

  // Initial mount: restore persisted sessionId from URL or localStorage and fetch session list
  useEffect(() => {
    void refreshRecentSessions();
    const initialId = readInitialSessionId();
    if (initialId) {
      activeSessionIdRef.current = initialId;
      setActiveSessionId(initialId);
    }
    return () => {
      loadAbortRef.current?.abort();
      dragCleanupRef.current?.();
    };
  }, [refreshRecentSessions]);

  // Runs strictly AFTER useAgentStream's [sessionId] reset effect so hydration never races with reset
  useEffect(() => {
    if (!activeSessionId) {
      setSessionStatus(null);
      setSandboxId(null);
      setRepoUrl(null);
      setFiles([]);
      setStreamEnabled(false);
      return;
    }
    setStreamEnabled(false);
    void syncSessionState(activeSessionId, { fetchFiles: true, clearIfMissing: true });
  }, [activeSessionId, syncSessionState]);

  // Close dropdowns / modals on Escape key
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (showSessionMenu) setShowSessionMenu(false);
      if (showNewSessionModal && !isCreatingSession) setShowNewSessionModal(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSessionMenu, showNewSessionModal, isCreatingSession]);

  // Close session dropdown when clicking outside
  useEffect(() => {
    if (!showSessionMenu) return;
    const onPointerDown = (event: MouseEvent) => {
      if (sessionMenuRef.current && !sessionMenuRef.current.contains(event.target as Node)) {
        setShowSessionMenu(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [showSessionMenu]);

  const selectSession = useCallback(
    (nextSessionId: string) => {
      setShowSessionMenu(false);
      setBannerNotice(null);
      if (nextSessionId === activeSessionIdRef.current) {
        void syncSessionState(nextSessionId, { fetchFiles: true });
        return;
      }
      activeSessionIdRef.current = nextSessionId;
      persistActiveSessionId(nextSessionId);
      setSessionStatus(null);
      setSandboxId(null);
      setRepoUrl(null);
      setFiles([]);
      setStreamEnabled(false);
      setActiveSessionId(nextSessionId);
    },
    [syncSessionState]
  );

  const handleCreateSession = useCallback(
    async (payload: CreateSessionRequest) => {
      setIsCreatingSession(true);
      setCreateSessionError(null);
      setBannerNotice(null);
      try {
        const created = await apiClient.createSession(payload);
        activeSessionIdRef.current = created.sessionId;
        persistActiveSessionId(created.sessionId);
        setSessionStatus(created.status);
        setSandboxId(created.sandboxId);
        setRepoUrl(payload.repoUrl?.trim() || null);
        setFiles([]);
        setShowNewSessionModal(false);
        setStreamEnabled(false);
        setActiveSessionId(created.sessionId);
        void refreshRecentSessions();
      } catch (err) {
        setCreateSessionError(
          err instanceof Error ? err.message : 'Failed to create sandbox session.'
        );
      } finally {
        setIsCreatingSession(false);
      }
    },
    [refreshRecentSessions]
  );

  const handleSendMessage = useCallback(
    async (content: string) => {
      if (!activeSessionId) return;
      setBannerNotice(null);
      stream.appendOptimisticUserMessage(content);
      try {
        await apiClient.sendMessage(activeSessionId, content);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to send message.';
        setBannerNotice(message);
        await syncSessionState(activeSessionId, { fetchFiles: false });
        throw err;
      }
    },
    [activeSessionId, stream, syncSessionState]
  );

  const handleResolveApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision, reason?: string) => {
      if (!activeSessionId) return;
      setBannerNotice(null);
      stream.markApprovalSubmitting(approvalId);
      try {
        await apiClient.resolveApproval(activeSessionId, approvalId, { decision, reason });
        stream.markApprovalResolved(approvalId, decision, reason);
      } catch (err) {
        if (err instanceof ApiError && err.isConflict) {
          setBannerNotice('Approval was already resolved in another tab or replica. Synced latest state.');
          await syncSessionState(activeSessionId, { fetchFiles: true });
          return;
        }
        const message = err instanceof Error ? err.message : 'Failed to submit approval decision.';
        stream.markApprovalError(approvalId, message);
      }
    },
    [activeSessionId, stream, syncSessionState]
  );

  const handleResolveCircuitBreaker = useCallback(
    async (nodeId: string, action: CircuitBreakerAction, reason?: string) => {
      if (!activeSessionId) return;
      setBannerNotice(null);
      stream.markCircuitBreakerSubmitting(nodeId);
      try {
        await apiClient.resolveCircuitBreaker(activeSessionId, nodeId, { action, reason });
        stream.markCircuitBreakerResolved(nodeId, action);
        if (action === 'ABORT') {
          await syncSessionState(activeSessionId, { fetchFiles: false });
        }
      } catch (err) {
        if (err instanceof ApiError && err.isConflict) {
          setBannerNotice('Circuit breaker state already changed. Synced latest session state.');
          await syncSessionState(activeSessionId, { fetchFiles: false });
          return;
        }
        const message = err instanceof Error ? err.message : 'Failed to resolve circuit breaker.';
        stream.markCircuitBreakerError(nodeId, message);
      }
    },
    [activeSessionId, stream, syncSessionState]
  );

  const handleDestroySession = useCallback(async () => {
    if (!activeSessionId || isDestroying) return;
    setIsDestroying(true);
    setBannerNotice(null);
    try {
      await apiClient.destroySession(activeSessionId, 'Destroyed by user from workbench');
      setSessionStatus('DESTROYED');
      setSandboxId(null);
      setStreamEnabled(false);
      await syncSessionState(activeSessionId, { fetchFiles: false });
      void refreshRecentSessions();
    } catch (err) {
      setBannerNotice(err instanceof Error ? err.message : 'Failed to destroy session.');
    } finally {
      setIsDestroying(false);
    }
  }, [activeSessionId, isDestroying, refreshRecentSessions, syncSessionState]);

  const handleCopySessionId = async () => {
    if (!activeSessionId) return;
    try {
      await navigator.clipboard.writeText(activeSessionId);
      setCopiedSessionId(true);
      setTimeout(() => setCopiedSessionId(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  // Resizable horizontal divider (Chat vs Code+Terminal)
  const startHorizontalDrag = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = workspaceContainerRef.current;
    if (!container) return;

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const pct = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      setLeftPanePercent(clamp(pct, 26, 65));
    };

    const cleanup = () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', cleanup);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', cleanup);
  };

  // Resizable vertical divider (CodeDiffViewer vs TerminalPanel)
  const startVerticalDrag = (e: ReactMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    const pane = rightPaneRef.current;
    if (!pane) return;

    const prevUserSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'row-resize';

    const onMouseMove = (moveEvent: MouseEvent) => {
      const rect = pane.getBoundingClientRect();
      if (rect.height <= 0) return;
      const pct = ((moveEvent.clientY - rect.top) / rect.height) * 100;
      setCodePanePercent(clamp(pct, 28, 82));
    };

    const cleanup = () => {
      document.body.style.userSelect = prevUserSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', cleanup);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current?.();
    dragCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', cleanup);
  };

  const pendingApprovalCount = useMemo(
    () =>
      stream.state.pendingApprovals.filter(
        (item) => item.status === 'PENDING' || item.status === 'SUBMITTING'
      ).length,
    [stream.state.pendingApprovals]
  );

  const changedFileCount = useMemo(
    () => Object.keys(stream.state.fileDiffs).length,
    [stream.state.fileDiffs]
  );

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-background text-foreground">
      {/* Top IDE Status Bar */}
      <header className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/15 text-primary ring-1 ring-primary/30">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight text-foreground">CodePilot</span>
          </div>

          <div className="h-4 w-px bg-border" />

          {/* Recent Sessions Switcher */}
          <div ref={sessionMenuRef} className="relative">
            <Button
              variant="outline"
              size="sm"
              className="h-7 max-w-[200px] gap-1.5 font-mono text-[11px]"
              onClick={() => {
                setShowSessionMenu((v) => !v);
                void refreshRecentSessions();
              }}
            >
              <History className="h-3 w-3 shrink-0 text-muted-foreground" />
              <span className="truncate">
                {activeSessionId ?? 'No active session'}
              </span>
              <ChevronDown className="h-3 w-3 shrink-0 text-muted-foreground" />
            </Button>

            {showSessionMenu && (
              <div className="absolute left-0 top-9 z-40 w-72 rounded-lg border border-border bg-popover p-1.5 shadow-xl">
                <div className="flex items-center justify-between px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <span>Recent Sessions</span>
                  <span>{recentSessions.length}</span>
                </div>
                <div className="max-h-64 space-y-0.5 overflow-y-auto">
                  {recentSessions.length === 0 ? (
                    <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                      No sessions found yet.
                    </p>
                  ) : (
                    recentSessions.map((sess) => {
                      const isCurrent = sess.id === activeSessionId;
                      return (
                        <button
                          key={sess.id}
                          type="button"
                          onClick={() => selectSession(sess.id)}
                          className={cn(
                            'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors',
                            isCurrent
                              ? 'bg-primary/15 text-foreground'
                              : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                          )}
                        >
                          <div className="min-w-0">
                            <div className="truncate font-mono text-[11px] font-medium">
                              {sess.id}
                            </div>
                            {sess.repoUrl && (
                              <div className="truncate text-[10px] text-muted-foreground">
                                {sess.repoUrl}
                              </div>
                            )}
                          </div>
                          <Badge
                            variant={sess.status === 'READY' ? 'success' : 'outline'}
                            className="shrink-0 text-[9px]"
                          >
                            {sess.status}
                          </Badge>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          {activeSessionId && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground"
              onClick={handleCopySessionId}
              title="Copy Session ID"
            >
              {copiedSessionId ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
            </Button>
          )}

          {/* Sandbox & SSE Connection Status Pills */}
          {activeSessionId && (
            <div className="hidden items-center gap-1.5 md:flex">
              <Badge
                variant={
                  sessionStatus === 'DESTROYED'
                    ? 'destructive'
                    : sandboxId
                      ? 'secondary'
                      : 'outline'
                }
                className="gap-1 py-0.5 text-[10px]"
                title={sandboxId ? `Active container: ${sandboxId}` : 'Container idle/snapshot backed'}
              >
                <Box className="h-3 w-3 text-primary" />
                {sessionStatus === 'DESTROYED'
                  ? 'Destroyed'
                  : sandboxId
                    ? `Sandbox ${sandboxId.slice(0, 12)}`
                    : 'Snapshot Warm'}
              </Badge>

              {repoUrl && (
                <Badge variant="outline" className="max-w-[180px] truncate py-0.5 text-[10px]">
                  {repoUrl.replace(/^https?:\/\/github\.com\//i, '')}
                </Badge>
              )}

              <Badge
                variant={
                  stream.state.connectionStatus === 'connected'
                    ? 'success'
                    : stream.state.connectionStatus === 'reconnecting'
                      ? 'warning'
                      : 'outline'
                }
                className="gap-1 py-0.5 text-[10px]"
              >
                {stream.state.connectionStatus === 'connected' ? (
                  <>
                    <Wifi className="h-3 w-3" />
                    SSE Live
                  </>
                ) : stream.state.connectionStatus === 'reconnecting' ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Reconnecting #{stream.state.reconnectAttempt}
                  </>
                ) : stream.state.connectionStatus === 'connecting' ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    Connecting
                  </>
                ) : (
                  <>
                    <WifiOff className="h-3 w-3" />
                    {stream.state.connectionStatus}
                  </>
                )}
              </Badge>

              {stream.state.connectionStatus === 'reconnecting' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[10px]"
                  onClick={stream.reconnectNow}
                >
                  <RefreshCw className="h-3 w-3" />
                  Retry
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {pendingApprovalCount > 0 && (
            <Badge variant="warning" className="animate-pulse gap-1 py-0.5 text-[10px]">
              <ShieldAlert className="h-3 w-3" />
              {pendingApprovalCount} Approval{pendingApprovalCount > 1 ? 's' : ''} Pending
            </Badge>
          )}

          {isHydratingSession && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          )}

          <Button
            variant="default"
            size="sm"
            className="h-7 px-2.5 text-xs"
            onClick={() => {
              setCreateSessionError(null);
              setShowNewSessionModal(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            New Session
          </Button>

          {activeSessionId && sessionStatus !== 'DESTROYED' && (
            <Button
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs text-rose-300 hover:border-rose-500/50 hover:bg-rose-500/10 hover:text-rose-200"
              onClick={() => void handleDestroySession()}
              disabled={isDestroying}
              title="Destroy session and reclaim sandbox container"
            >
              {isDestroying ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">Destroy</span>
            </Button>
          )}
        </div>
      </header>

      {/* Optional Transient Notice Banner */}
      {bannerNotice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-950/30 px-4 py-1.5 text-xs text-amber-200">
          <span className="truncate">{bannerNotice}</span>
          <div className="flex shrink-0 items-center gap-2">
            {activeSessionId && (
              <button
                type="button"
                onClick={() => {
                  setBannerNotice(null);
                  void syncSessionState(activeSessionId, { fetchFiles: true });
                }}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-amber-100 hover:bg-amber-500/20"
              >
                <RefreshCw className="h-3 w-3" />
                Sync
              </button>
            )}
            <button
              type="button"
              onClick={() => setBannerNotice(null)}
              className="text-amber-300/80 hover:text-amber-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Mobile Tab Bar (< lg) */}
      <div className="flex shrink-0 border-b border-border bg-card lg:hidden">
        <button
          type="button"
          onClick={() => setMobileTab('chat')}
          className={cn(
            'flex flex-1 items-center justify-center gap-1.5 py-2 text-xs font-medium',
            mobileTab === 'chat'
              ? 'border-b-2 border-primary text-foreground'
              : 'text-muted-foreground'
          )}
        >
          <MessageSquare className="h-3.5 w-3.5" />
          Agent Chat
          {pendingApprovalCount > 0 && (
            <Badge variant="warning" className="px-1.5 py-0 text-[9px]">
              {pendingApprovalCount}
            </Badge>
          )}
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('code')}
          className={cn(
            'flex flex-1 items-center justify-center gap-1.5 py-2 text-xs font-medium',
            mobileTab === 'code'
              ? 'border-b-2 border-primary text-foreground'
              : 'text-muted-foreground'
          )}
        >
          <FileDiff className="h-3.5 w-3.5" />
          Code Diff
          {changedFileCount > 0 && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[9px]">
              {changedFileCount}
            </Badge>
          )}
        </button>
        <button
          type="button"
          onClick={() => setMobileTab('terminal')}
          className={cn(
            'flex flex-1 items-center justify-center gap-1.5 py-2 text-xs font-medium',
            mobileTab === 'terminal'
              ? 'border-b-2 border-primary text-foreground'
              : 'text-muted-foreground'
          )}
        >
          <Terminal className="h-3.5 w-3.5" />
          Terminal
        </button>
      </div>

      {/* Main Split-Pane IDE Workbench */}
      <main
        ref={workspaceContainerRef}
        className="flex min-h-0 flex-1 overflow-hidden"
      >
        {/* Left Pane: ChatStream & Approvals */}
        <div
          style={{ '--left-pane': `${leftPanePercent}%` } as CSSProperties}
          className={cn(
            'h-full min-h-0 min-w-0 border-r border-border lg:block lg:shrink-0 lg:grow-0 lg:basis-[var(--left-pane)]',
            mobileTab === 'chat' ? 'block w-full flex-1 lg:w-auto' : 'hidden'
          )}
        >
          <ChatStream
            sessionId={activeSessionId}
            sessionStatus={sessionStatus}
            isCreatingSession={isCreatingSession}
            createSessionError={createSessionError}
            messages={stream.state.messages}
            liveThought={stream.state.liveThought}
            liveText={stream.state.liveText}
            toolCalls={stream.state.toolCalls}
            pendingApprovals={stream.state.pendingApprovals}
            circuitBreaker={stream.state.circuitBreaker}
            testRounds={stream.state.testRounds}
            isRunning={stream.state.isRunning}
            lastError={stream.state.lastError}
            onCreateSession={handleCreateSession}
            onSendMessage={handleSendMessage}
            onResolveApproval={handleResolveApproval}
            onResolveCircuitBreaker={handleResolveCircuitBreaker}
            onDismissError={stream.clearError}
          />
        </div>

        {/* Horizontal Resize Handle (Desktop) */}
        <div
          role="separator"
          aria-orientation="vertical"
          onMouseDown={startHorizontalDrag}
          className="hidden w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-primary/50 lg:block"
          title="Drag to resize chat and code panes"
        />

        {/* Right Pane: CodeDiffViewer (Top) + TerminalPanel (Bottom) */}
        <div
          ref={rightPaneRef}
          className={cn(
            'flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden',
            mobileTab === 'chat' ? 'hidden lg:flex' : 'flex'
          )}
        >
          <div
            style={{ '--code-pane': `${codePanePercent}%` } as CSSProperties}
            className={cn(
              'min-h-0 overflow-hidden border-b border-border lg:block lg:shrink-0 lg:grow-0 lg:basis-[var(--code-pane)]',
              mobileTab === 'code' ? 'block flex-1' : 'hidden'
            )}
          >
            <CodeDiffViewer
              files={files}
              fileDiffs={stream.state.fileDiffs}
              latestDiffPath={stream.state.latestDiffPath}
              isLoadingFiles={isLoadingFiles}
              onRefreshFiles={
                activeSessionId && sessionStatus === 'READY'
                  ? () => void refreshFiles(activeSessionId)
                  : undefined
              }
            />
          </div>

          {/* Vertical Resize Handle (Desktop) */}
          <div
            role="separator"
            aria-orientation="horizontal"
            onMouseDown={startVerticalDrag}
            className="hidden h-1 shrink-0 cursor-row-resize bg-transparent transition-colors hover:bg-primary/50 lg:block"
            title="Drag to resize diff viewer and terminal"
          />

          <div
            className={cn(
              'min-h-0 flex-1 overflow-hidden lg:block',
              mobileTab === 'terminal' ? 'block' : 'hidden'
            )}
          >
            <TerminalPanel
              chunks={stream.state.terminalChunks}
              isRunning={stream.state.isRunning}
              testRounds={stream.state.testRounds}
              onClear={stream.clearTerminal}
            />
          </div>
        </div>
      </main>

      {/* New Session Modal */}
      {showNewSessionModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isCreatingSession) {
              setShowNewSessionModal(false);
            }
          }}
        >
          <Card className="w-full max-w-lg border-border bg-card shadow-2xl">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 border-b border-border pb-3">
              <CardTitle className="text-sm font-semibold">Create New Coding Session</CardTitle>
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                disabled={isCreatingSession}
                onClick={() => setShowNewSessionModal(false)}
              >
                <X className="h-4 w-4" />
              </Button>
            </CardHeader>
            <CardContent className="pt-4">
              <SessionCreatorForm
                isSubmitting={isCreatingSession}
                error={createSessionError}
                onSubmit={handleCreateSession}
                onCancel={() => setShowNewSessionModal(false)}
              />
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
