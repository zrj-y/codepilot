'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  Check,
  Copy,
  Loader2,
  Terminal,
  Trash2,
  WrapText,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { TerminalChunkItem, TestRoundProgress } from '@/hooks/useAgentStream';
import { cn } from '@/lib/utils';

export interface TerminalPanelProps {
  chunks: TerminalChunkItem[];
  isRunning: boolean;
  testRounds: TestRoundProgress;
  onClear: () => void;
  className?: string;
}

export function TerminalPanel({
  chunks,
  isRunning,
  testRounds,
  onClear,
  className,
}: TerminalPanelProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [autoScroll, setAutoScroll] = useState(true);
  const [wordWrap, setWordWrap] = useState(true);
  const [copied, setCopied] = useState(false);

  const plainText = useMemo(() => chunks.map((c) => c.chunk).join(''), [chunks]);

  useEffect(() => {
    if (!autoScroll) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [chunks, autoScroll]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom <= 24;
    if (isNearBottom !== autoScroll) {
      setAutoScroll(isNearBottom);
    }
  };

  const handleJumpToBottom = () => {
    setAutoScroll(true);
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  };

  const handleCopy = async () => {
    if (!plainText) return;
    try {
      await navigator.clipboard.writeText(plainText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable in non-HTTPS contexts
    }
  };

  return (
    <section
      className={cn(
        'flex h-full min-h-0 flex-col overflow-hidden bg-card/60',
        className
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="text-xs font-semibold tracking-tight text-foreground">
            Sandbox Terminal
          </span>
          {isRunning && (
            <Badge variant="default" className="gap-1 py-0 text-[10px]">
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              Running
            </Badge>
          )}
          {testRounds.totalRuns > 0 && (
            <Badge
              variant={testRounds.lastPassed ? 'success' : 'warning'}
              className="py-0 text-[10px]"
            >
              {testRounds.lastPassed
                ? `Tests Passing (${testRounds.totalRuns} run${testRounds.totalRuns > 1 ? 's' : ''})`
                : `Test Failures ${testRounds.consecutiveFailures}/${testRounds.maxFailures}`}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            variant={wordWrap ? 'secondary' : 'ghost'}
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setWordWrap((v) => !v)}
            title="Toggle line wrap"
          >
            <WrapText className="h-3 w-3" />
            Wrap
          </Button>
          <Button
            variant={autoScroll ? 'secondary' : 'ghost'}
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={handleJumpToBottom}
            title="Follow live output"
          >
            <ArrowDownToLine className="h-3 w-3" />
            Follow
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={handleCopy}
            disabled={chunks.length === 0}
            title="Copy terminal output"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground"
            onClick={onClear}
            disabled={chunks.length === 0}
            title="Clear terminal buffer"
          >
            <Trash2 className="h-3 w-3" />
            Clear
          </Button>
        </div>
      </header>

      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="relative flex-1 overflow-auto bg-[#070b13] p-3 font-mono text-xs leading-relaxed"
      >
        {chunks.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-center text-muted-foreground/70">
            <Terminal className="h-5 w-5 opacity-50" />
            <p className="text-xs">
              Waiting for sandbox command output (pytest, vitest, shell tools)...
            </p>
          </div>
        ) : (
          <pre
            className={cn(
              'm-0 font-mono text-xs leading-5',
              wordWrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
            )}
          >
            {chunks.map((item) => (
              <span
                key={item.id}
                className={item.stream === 'stderr' ? 'text-rose-400' : 'text-slate-200'}
              >
                {item.chunk}
              </span>
            ))}
          </pre>
        )}
      </div>
    </section>
  );
}
