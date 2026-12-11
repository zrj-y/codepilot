import { randomUUID } from 'node:crypto';
import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionFactory,
  type ToolCallEvent,
  type ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

export type RiskLevel = 'HIGH';
export type ApprovalDecision = 'APPROVE' | 'REJECT';

export interface ApprovalRequiredEvent {
  approvalId: string;
  toolName: string;
  commandOrArgs: string;
  riskLevel: RiskLevel;
  reason: string;
}

export interface ApprovalResolution {
  approvalId: string;
  decision: ApprovalDecision;
  reason?: string;
}

export interface PendingApproval extends ApprovalRequiredEvent {
  createdAt: number;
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
  approvalGate?: ApprovalGate;
  approvalTimeoutMs?: number;
  onApprovalRequired?: (event: ApprovalRequiredEvent) => void;
  onApprovalResolved?: (
    resolution: ApprovalResolution & { toolName: string; ruleId: string }
  ) => void;
  customRules?: SecurityRule[];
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

export const DEFAULT_SECURITY_RULES: SecurityRule[] = [
  {
    id: 'bash_destructive_rm',
    evaluate(event) {
      const cmd = extractShellCommand(event);
      if (!cmd) return null;

      const isDestructive =
        /\brm\s+(?:[^\n;&|]*\s)?(?:-[a-zA-Z]*[rRfF][a-zA-Z]*|--(?:recursive|force))\b/.test(cmd) ||
        /\brm\s+[^\n;&|]*\*/.test(cmd) ||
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

interface PendingEntry {
  entry: PendingApproval;
  resolve: (resolution: ApprovalResolution) => void;
  timer: NodeJS.Timeout | null;
}

/**
 * Coordinates suspended tool execution Promises awaiting human APPROVE / REJECT decisions.
 */
export class ApprovalGate {
  private readonly pending = new Map<string, PendingEntry>();

  public requestApproval(
    request: Omit<ApprovalRequiredEvent, 'approvalId'> & { approvalId?: string },
    options: { timeoutMs?: number } = {}
  ): {
    approvalId: string;
    event: ApprovalRequiredEvent;
    promise: Promise<ApprovalResolution>;
  } {
    const approvalId =
      request.approvalId ?? `appr_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const event: ApprovalRequiredEvent = {
      approvalId,
      toolName: request.toolName,
      commandOrArgs: request.commandOrArgs,
      riskLevel: request.riskLevel,
      reason: request.reason,
    };

    const timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    let resolveFn!: (resolution: ApprovalResolution) => void;
    const promise = new Promise<ApprovalResolution>((resolve) => {
      resolveFn = resolve;
    });

    let timer: NodeJS.Timeout | null = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        this.resolveApproval(approvalId, 'REJECT', `Approval timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      timer.unref?.();
    }

    this.pending.set(approvalId, {
      entry: { ...event, createdAt: Date.now() },
      resolve: resolveFn,
      timer,
    });

    return { approvalId, event, promise };
  }

  public resolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string
  ): boolean {
    const item = this.pending.get(approvalId);
    if (!item) {
      return false;
    }

    if (item.timer) {
      clearTimeout(item.timer);
    }
    this.pending.delete(approvalId);
    item.resolve({ approvalId, decision, reason });
    return true;
  }

  public hasPending(approvalId: string): boolean {
    return this.pending.has(approvalId);
  }

  public getPending(): PendingApproval[] {
    return Array.from(this.pending.values(), (item) => item.entry);
  }

  public rejectAll(reason = 'Session closed while awaiting approval'): number {
    const ids = Array.from(this.pending.keys());
    let count = 0;
    for (const id of ids) {
      if (this.resolveApproval(id, 'REJECT', reason)) {
        count += 1;
      }
    }
    return count;
  }
}

/**
 * Creates a Pi extension that intercepts high-risk tool calls before execution,
 * emits approval_required events, and suspends execution until human resolution.
 */
export function createSecurityExtension(options: SecurityExtensionOptions = {}) {
  const approvalGate = options.approvalGate ?? new ApprovalGate();
  const approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;

  const extension: ExtensionFactory = (pi: ExtensionAPI) => {
    pi.on('tool_call', async (event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => {
      const assessment = assessToolCallRisk(event, options.customRules);
      if (!assessment) {
        return undefined;
      }

      const { event: approvalEvent, promise } = approvalGate.requestApproval(
        {
          toolName: event.toolName,
          commandOrArgs: assessment.commandOrArgs,
          riskLevel: assessment.riskLevel,
          reason: assessment.reason,
        },
        { timeoutMs: approvalTimeoutMs }
      );

      options.onApprovalRequired?.(approvalEvent);

      const resolution = await promise;
      options.onApprovalResolved?.({
        ...resolution,
        toolName: event.toolName,
        ruleId: assessment.ruleId,
      });

      if (resolution.decision === 'APPROVE') {
        return undefined;
      }

      return {
        block: true,
        reason: resolution.reason
          ? `Action rejected by reviewer: ${resolution.reason}`
          : `Action rejected by reviewer: ${assessment.reason}`,
      };
    });
  };

  return {
    extension,
    approvalGate,
  };
}
