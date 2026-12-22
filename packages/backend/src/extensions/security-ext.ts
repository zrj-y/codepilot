import { randomUUID } from 'node:crypto';
import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolCallEvent,
  type ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';

export type RiskLevel = 'HIGH';
export type ApprovalDecision = 'APPROVE' | 'REJECT';

export interface ApprovalRequiredEvent {
  approvalId: string;
  toolName: string;
  commandOrArgs: string;
  riskLevel: RiskLevel;
  reason: string;
}

export interface PendingApprovalPayload extends ApprovalRequiredEvent {
  toolCallId: string;
  toolArgs: Record<string, unknown>;
  ruleId: string;
}

export interface RiskAssessment {
  requiresApproval: true;
  riskLevel: RiskLevel;
  ruleId: string;
  reason: string;
  commandOrArgs: string;
}

export interface SecurityRule {
  id: string;
  evaluate(event: ToolCallEvent): Omit<RiskAssessment, 'requiresApproval' | 'ruleId'> | null;
}

export interface SecurityExtensionOptions {
  onHighRiskIntercept?: (pending: PendingApprovalPayload) => void | Promise<void>;
  customRules?: SecurityRule[];
  generateApprovalId?: () => string;
}

function formatArgsForDisplay(input: unknown, maxLen = 1000): string {
  try {
    const serialized = JSON.stringify(input ?? {});
    if (serialized.length <= maxLen) {
      return serialized;
    }
    return `${serialized.slice(0, maxLen)}...(truncated)`;
  } catch {
    return String(input);
  }
}

function extractShellCommand(event: ToolCallEvent): string | null {
  if (isToolCallEventType('bash', event) || isToolCallEventType('powershell', event)) {
    return event.input.command;
  }
  return null;
}

const SAFE_TMP_SUBPATH_RE = /^\/tmp\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/;
const RM_FLAG_RE = /^-[a-zA-Z]+$|^--(?:recursive|force|dir|verbose)$/;
const DESTRUCTIVE_RM_SEGMENT_RE =
  /\brm\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*[rRfF][a-zA-Z]*|--(?:recursive|force))\b|\brm\s+[^\n;&|]*\*/;

function isSafeTmpRmSegment(segment: string): boolean {
  const tokens = segment.trim().split(/\s+/);
  if (tokens[0] !== 'rm') return false;

  const targets: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!endOfFlags && tok === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && RM_FLAG_RE.test(tok)) {
      continue;
    }
    targets.push(tok);
  }

  if (targets.length === 0) return false;
  return targets.every((target) => {
    if (!SAFE_TMP_SUBPATH_RE.test(target)) return false;
    const parts = target.split('/');
    return !parts.includes('..') && !parts.includes('.');
  });
}

export const DEFAULT_SECURITY_RULES: SecurityRule[] = [
  {
    id: 'bash_destructive_rm',
    evaluate(event) {
      const cmd = extractShellCommand(event);
      if (!cmd) return null;

      const hasDestructiveRm = cmd
        .split(/&&|\|\||[;\n|]/)
        .some((seg) => DESTRUCTIVE_RM_SEGMENT_RE.test(seg) && !isSafeTmpRmSegment(seg));

      const isDestructive =
        hasDestructiveRm ||
        /\bgit\b[^\n;&|]*\bclean\b[^\n;&|]*-[a-zA-Z]*f/.test(cmd) ||
        /\bfind\b[^\n;&|]*\s-delete\b/.test(cmd) ||
        /\bshred\b/.test(cmd) ||
        /\bRemove-Item\b[^\n;&|]*-Recurse/i.test(cmd);

      if (!isDestructive) return null;
      return {
        riskLevel: 'HIGH',
        reason: 'Destructive file deletion command requires human approval.',
        commandOrArgs: cmd,
      };
    },
  },
  {
    id: 'git_internal_mutation',
    evaluate(event) {
      if (isToolCallEventType('write', event) || isToolCallEventType('edit', event)) {
        const normPath = event.input.path.replace(/\\/g, '/');
        if (/(?:^|\/)\.git(?:\/|$)/.test(normPath)) {
          return {
            riskLevel: 'HIGH',
            reason: 'Modifying .git metadata or repository configuration requires human approval.',
            commandOrArgs: `${event.toolName} ${event.input.path}`,
          };
        }
        return null;
      }

      const cmd = extractShellCommand(event);
      if (!cmd) return null;

      const mutatesGitDir =
        /(?:^|[\s;&|])(?:rm|mv|cp|chmod|chown|sed|tee|touch|ln|dd|cat|echo|printf)\b[^\n;&|]*(?:^|[\s/'">])\.git(?:\/|[\s;&|'"]|$)/.test(
          cmd
        ) ||
        />{1,2}\s*['"]?[^\s;&|'"]*\.git(?:\/|$)/.test(cmd) ||
        /\bgit\b(?:\s+-\S+(?:\s+\S+)?)*\s+(?:reset\s+--hard|filter-branch|config\b)/.test(cmd);

      if (!mutatesGitDir) return null;
      return {
        riskLevel: 'HIGH',
        reason: 'Modifying .git metadata or repository configuration requires human approval.',
        commandOrArgs: cmd,
      };
    },
  },
  {
    id: 'bash_git_push',
    evaluate(event) {
      const cmd = extractShellCommand(event);
      if (!cmd) return null;

      const isGitPush =
        /(?:^|&&|\|\||[;\n|])\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*git(?:\s+-(?:C|c)\s+\S+|\s+--git-dir(?:=|\s+)\S+|\s+--work-tree(?:=|\s+)\S+)*\s+push(?:\s|$)/.test(
          cmd
        );

      if (!isGitPush) return null;
      return {
        riskLevel: 'HIGH',
        reason: 'Pushing commits to a remote repository (git push) requires human approval.',
        commandOrArgs: cmd,
      };
    },
  },
  {
    id: 'github_mcp_write',
    evaluate(event) {
      const isGithubWriteTool =
        /(?:^|__|_)(?:create_pull_request|merge_pull_request|update_pull_request_branch|push_files|create_or_update_file|delete_file|merge_branch|create_release)$/i.test(
          event.toolName
        );

      if (!isGithubWriteTool) return null;
      return {
        riskLevel: 'HIGH',
        reason:
          'GitHub remote write operation (PR creation, branch merge, or push) requires human approval.',
        commandOrArgs: formatArgsForDisplay(event.input),
      };
    },
  },
];

/**
 * Evaluates a Pi tool call against built-in and custom high-risk security rules.
 * Returns the first matched RiskAssessment or null if the call is safe to proceed.
 */
export function assessToolCallRisk(
  event: ToolCallEvent,
  customRules?: SecurityRule[]
): RiskAssessment | null {
  const rules = customRules ? [...DEFAULT_SECURITY_RULES, ...customRules] : DEFAULT_SECURITY_RULES;
  for (const rule of rules) {
    const match = rule.evaluate(event);
    if (match) {
      return {
        requiresApproval: true,
        ruleId: rule.id,
        ...match,
      };
    }
  }
  return null;
}

/**
 * Creates a stateless Pi security extension:
 * Instead of suspending on an in-memory Promise, high-risk tool calls are persisted
 * via onHighRiskIntercept and immediately terminate the current agent turn (`terminate: true`)
 * so any backend replica can resume the session deterministically after human approval.
 */
export function createSecurityExtension(options: SecurityExtensionOptions = {}): {
  extension: ExtensionFactory;
} {
  const nextApprovalId =
    options.generateApprovalId ?? (() => `appr_${randomUUID().replace(/-/g, '').slice(0, 12)}`);

  const extension: ExtensionFactory = (pi: ExtensionAPI) => {
    let pausedApprovalId: string | null = null;
    let pendingIntercept: Promise<void> | null = null;

    pi.on('agent_start', () => {
      pausedApprovalId = null;
      pendingIntercept = null;
    });

    pi.on('tool_call', async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
      while (pendingIntercept !== null) {
        await pendingIntercept.catch(() => undefined);
      }

      if (pausedApprovalId !== null) {
        return {
          block: true,
          terminate: true,
          reason: `WAITING_APPROVAL:${pausedApprovalId}:Session paused awaiting human approval.`,
        };
      }

      const assessment = assessToolCallRisk(event, options.customRules);
      if (!assessment) {
        return undefined;
      }

      const approvalId = nextApprovalId();
      const toolArgs =
        event.input && typeof event.input === 'object'
          ? ({ ...event.input } as Record<string, unknown>)
          : {};

      const pending: PendingApprovalPayload = {
        approvalId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        toolArgs,
        commandOrArgs: assessment.commandOrArgs,
        riskLevel: assessment.riskLevel,
        reason: assessment.reason,
        ruleId: assessment.ruleId,
      };

      const interceptPromise = (async () => {
        await options.onHighRiskIntercept?.(pending);
        pausedApprovalId = approvalId;
      })();
      pendingIntercept = interceptPromise;

      try {
        await interceptPromise;
      } finally {
        if (pendingIntercept === interceptPromise) {
          pendingIntercept = null;
        }
      }

      return {
        block: true,
        terminate: true,
        reason: `WAITING_APPROVAL:${approvalId}:${assessment.reason}`,
      };
    });
  };

  return { extension };
}
