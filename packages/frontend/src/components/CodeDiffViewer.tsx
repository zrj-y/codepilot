'use client';

import dynamic from 'next/dynamic';
import { useEffect, useMemo, useState } from 'react';
import {
  Columns2,
  FileCode2,
  FileDiff,
  FolderTree,
  Loader2,
  RefreshCw,
  Rows2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import type { FileDiffItem } from '@/hooks/useAgentStream';
import type { SessionFileContent } from '@/lib/types';
import { cn } from '@/lib/utils';

const MonacoDiffEditor = dynamic(
  () => import('@monaco-editor/react').then((mod) => mod.DiffEditor),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin text-primary" />
        Loading Monaco Diff Editor...
      </div>
    ),
  }
);

const MonacoEditor = dynamic(() => import('@monaco-editor/react').then((mod) => mod.default), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin text-primary" />
      Loading Monaco Editor...
    </div>
  ),
});

export function detectLanguageFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() ?? lower;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile') return 'shell';

  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.')) : '';
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.py':
      return 'python';
    case '.json':
      return 'json';
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    case '.css':
      return 'css';
    case '.scss':
      return 'scss';
    case '.html':
    case '.htm':
      return 'html';
    case '.sql':
      return 'sql';
    case '.go':
      return 'go';
    case '.rs':
      return 'rust';
    case '.java':
      return 'java';
    case '.c':
    case '.h':
      return 'c';
    case '.cpp':
    case '.hpp':
    case '.cc':
      return 'cpp';
    case '.xml':
    case '.svg':
      return 'xml';
    case '.toml':
    case '.ini':
      return 'ini';
    default:
      return 'plaintext';
  }
}

interface WorkspaceFileRow {
  path: string;
  content: string;
  diff: FileDiffItem | null;
  changeKind: 'added' | 'modified' | null;
}

function summarizeLineDelta(original: string, modified: string): { added: number; removed: number } {
  const origLines = original === '' ? [] : original.split('\n');
  const modLines = modified === '' ? [] : modified.split('\n');
  const origCounts = new Map<string, number>();
  for (const line of origLines) {
    origCounts.set(line, (origCounts.get(line) ?? 0) + 1);
  }
  let shared = 0;
  for (const line of modLines) {
    const count = origCounts.get(line) ?? 0;
    if (count > 0) {
      shared += 1;
      origCounts.set(line, count - 1);
    }
  }
  return {
    added: Math.max(0, modLines.length - shared),
    removed: Math.max(0, origLines.length - shared),
  };
}

export interface CodeDiffViewerProps {
  files: SessionFileContent[];
  fileDiffs: Record<string, FileDiffItem>;
  latestDiffPath: string | null;
  isLoadingFiles?: boolean;
  onRefreshFiles?: () => void;
  className?: string;
}

export function CodeDiffViewer({
  files,
  fileDiffs,
  latestDiffPath,
  isLoadingFiles = false,
  onRefreshFiles,
  className,
}: CodeDiffViewerProps) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [showChangedOnly, setShowChangedOnly] = useState(false);
  const [sideBySide, setSideBySide] = useState(true);
  const [showSidebar, setShowSidebar] = useState(true);

  const mergedFiles = useMemo<WorkspaceFileRow[]>(() => {
    const byPath = new Map<string, WorkspaceFileRow>();
    for (const file of files) {
      const diff = fileDiffs[file.path] ?? null;
      byPath.set(file.path, {
        path: file.path,
        content: diff ? diff.modifiedContent : file.content,
        diff,
        changeKind: diff ? (diff.originalContent === '' ? 'added' : 'modified') : null,
      });
    }
    for (const [diffPath, diff] of Object.entries(fileDiffs)) {
      if (!byPath.has(diffPath)) {
        byPath.set(diffPath, {
          path: diffPath,
          content: diff.modifiedContent,
          diff,
          changeKind: diff.originalContent === '' ? 'added' : 'modified',
        });
      }
    }
    return Array.from(byPath.values()).sort((a, b) => {
      if (Boolean(a.diff) !== Boolean(b.diff)) {
        return a.diff ? -1 : 1;
      }
      return a.path.localeCompare(b.path);
    });
  }, [files, fileDiffs]);

  const changedCount = useMemo(
    () => mergedFiles.filter((f) => f.diff !== null).length,
    [mergedFiles]
  );

  const visibleFiles = useMemo(
    () => (showChangedOnly ? mergedFiles.filter((f) => f.diff !== null) : mergedFiles),
    [mergedFiles, showChangedOnly]
  );

  // Reset "Changed Only" filter automatically when switching to a session with no diffs
  useEffect(() => {
    if (changedCount === 0 && showChangedOnly) {
      setShowChangedOnly(false);
    }
  }, [changedCount, showChangedOnly]);

  // Auto-focus newly modified file whenever a new diff arrives
  useEffect(() => {
    if (latestDiffPath) {
      setSelectedPath(latestDiffPath);
    }
  }, [latestDiffPath]);

  // Keep a valid selected file when files load or change
  useEffect(() => {
    if (selectedPath && mergedFiles.some((f) => f.path === selectedPath)) {
      return;
    }
    if (mergedFiles.length > 0) {
      setSelectedPath(mergedFiles[0].path);
    } else {
      setSelectedPath(null);
    }
  }, [mergedFiles, selectedPath]);

  const activeFile = useMemo(
    () => mergedFiles.find((f) => f.path === selectedPath) ?? null,
    [mergedFiles, selectedPath]
  );

  const activeLanguage = activeFile ? detectLanguageFromPath(activeFile.path) : 'plaintext';
  const activeDelta = activeFile?.diff
    ? summarizeLineDelta(activeFile.diff.originalContent, activeFile.diff.modifiedContent)
    : null;

  return (
    <section
      className={cn(
        'flex h-full min-h-0 flex-col overflow-hidden bg-card/60',
        className
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant={showSidebar ? 'secondary' : 'ghost'}
            size="sm"
            className="h-6 px-2 text-[11px]"
            onClick={() => setShowSidebar((v) => !v)}
            title="Toggle workspace file tree"
          >
            <FolderTree className="h-3.5 w-3.5" />
          </Button>
          <FileDiff className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="truncate font-mono text-xs font-medium text-foreground">
            {activeFile ? activeFile.path : 'Workspace & Code Diff'}
          </span>
          {activeFile?.diff && activeDelta && (
            <div className="hidden items-center gap-1 sm:flex">
              <Badge variant="success" className="py-0 text-[10px]">
                +{activeDelta.added}
              </Badge>
              <Badge variant="destructive" className="py-0 text-[10px]">
                -{activeDelta.removed}
              </Badge>
            </div>
          )}
          {activeFile && !activeFile.diff && (
            <Badge variant="outline" className="py-0 text-[10px]">
              Read-only
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {changedCount > 0 && (
            <Button
              variant={showChangedOnly ? 'secondary' : 'ghost'}
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => setShowChangedOnly((v) => !v)}
            >
              Changed ({changedCount})
            </Button>
          )}
          {activeFile?.diff && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={() => setSideBySide((v) => !v)}
              title="Switch between side-by-side and inline diff"
            >
              {sideBySide ? (
                <>
                  <Columns2 className="h-3 w-3" />
                  Split
                </>
              ) : (
                <>
                  <Rows2 className="h-3 w-3" />
                  Inline
                </>
              )}
            </Button>
          )}
          {onRefreshFiles && (
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-[11px]"
              onClick={onRefreshFiles}
              disabled={isLoadingFiles}
              title="Refresh sandbox workspace files"
            >
              <RefreshCw className={cn('h-3 w-3', isLoadingFiles && 'animate-spin')} />
              Sync
            </Button>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showSidebar && (
          <aside className="flex w-52 shrink-0 flex-col border-r border-border bg-[#0b101b]">
            <div className="flex items-center justify-between border-b border-border/70 px-2.5 py-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              <span>/workspace</span>
              <span className="font-mono text-[10px]">{visibleFiles.length}</span>
            </div>
            <div className="flex-1 overflow-y-auto p-1.5">
              {visibleFiles.length === 0 ? (
                <p className="px-2 py-4 text-center text-xs text-muted-foreground/70">
                  {showChangedOnly ? 'No file diffs yet.' : 'No workspace files.'}
                </p>
              ) : (
                <ul className="space-y-0.5">
                  {visibleFiles.map((file) => {
                    const isActive = file.path === activeFile?.path;
                    return (
                      <li key={file.path}>
                        <button
                          type="button"
                          onClick={() => setSelectedPath(file.path)}
                          className={cn(
                            'flex w-full items-center justify-between gap-1.5 rounded px-2 py-1.5 text-left font-mono text-[11px] transition-colors',
                            isActive
                              ? 'bg-primary/15 text-foreground ring-1 ring-primary/40'
                              : 'text-muted-foreground hover:bg-accent/70 hover:text-foreground'
                          )}
                          title={file.path}
                        >
                          <span className="flex min-w-0 items-center gap-1.5">
                            <FileCode2
                              className={cn(
                                'h-3.5 w-3.5 shrink-0',
                                file.diff ? 'text-amber-400' : 'text-muted-foreground/70'
                              )}
                            />
                            <span className="truncate">{file.path}</span>
                          </span>
                          {file.changeKind === 'added' && (
                            <span className="shrink-0 font-bold text-emerald-400">A</span>
                          )}
                          {file.changeKind === 'modified' && (
                            <span className="shrink-0 font-bold text-amber-400">M</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
        )}

        <div className="relative min-w-0 flex-1 bg-[#1e1e1e]">
          {!activeFile ? (
            <div className="flex h-full flex-col items-center justify-center gap-1.5 bg-[#090d16] p-6 text-center text-muted-foreground/75">
              <FileDiff className="h-6 w-6 opacity-50" />
              <p className="text-xs font-medium text-foreground/80">
                No file selected
              </p>
              <p className="max-w-xs text-xs text-muted-foreground">
                Start a session with starter files or a GitHub repository. Live sandbox edits will
                appear side-by-side here automatically.
              </p>
            </div>
          ) : activeFile.diff ? (
            <MonacoDiffEditor
              theme="vs-dark"
              language={activeLanguage}
              original={activeFile.diff.originalContent}
              modified={activeFile.diff.modifiedContent}
              originalModelPath={`inmemory://codepilot/original/${encodeURIComponent(activeFile.path)}`}
              modifiedModelPath={`inmemory://codepilot/modified/${encodeURIComponent(activeFile.path)}`}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              options={{
                readOnly: true,
                renderSideBySide: sideBySide,
                minimap: { enabled: false },
                fontSize: 12,
                lineHeight: 19,
                scrollBeyondLastLine: false,
                automaticLayout: true,
                wordWrap: 'on',
                diffWordWrap: 'on',
                renderOverviewRuler: true,
              }}
            />
          ) : (
            <MonacoEditor
              theme="vs-dark"
              language={activeLanguage}
              path={`inmemory://codepilot/view/${encodeURIComponent(activeFile.path)}`}
              value={activeFile.content}
              options={{
                readOnly: true,
                minimap: { enabled: false },
                fontSize: 12,
                lineHeight: 19,
                scrollBeyondLastLine: false,
                automaticLayout: true,
                wordWrap: 'on',
              }}
            />
          )}
        </div>
      </div>
    </section>
  );
}
