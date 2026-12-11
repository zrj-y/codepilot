import { describe, it, expect, vi, afterEach } from 'vitest';
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';
import {
  ApprovalGate,
  assessToolCallRisk,
  createSecurityExtension,
  type ApprovalRequiredEvent,
} from './security-ext.js';

function makeBashEvent(command: string, toolCallId = 'tc_bash'): ToolCallEvent {
  return {
    type: 'tool_call',
    toolCallId,
    toolName: 'bash',
    input: { command },
  };
}

function makeWriteEvent(path: string, content = 'x'): ToolCallEvent {
  return {
    type: 'tool_call',
    toolCallId: 'tc_write',
    toolName: 'write',
    input: { path, content },
  };
}

function makeEditEvent(path: string): ToolCallEvent {
  return {
    type: 'tool_call',
    toolCallId: 'tc_edit',
    toolName: 'edit',
    input: { path, edits: [{ oldText: 'a', newText: 'b' }] },
  };
}

function makeCustomEvent(toolName: string, input: Record<string, unknown>): ToolCallEvent {
  return {
    type: 'tool_call',
    toolCallId: `tc_${toolName}`,
    toolName,
    input,
  };
}

describe('assessToolCallRisk', () => {
  it('flags destructive deletion commands', () => {
    expect(assessToolCallRisk(makeBashEvent('rm -rf /workspace/src'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('rm -f important.ts'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('git clean -fd'))?.ruleId).toBe('bash_destructive_rm');
    expect(assessToolCallRisk(makeBashEvent('find . -name "*.tmp" -delete'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
  });

  it('flags .git directory mutations and git reset/config commands', () => {
    expect(assessToolCallRisk(makeWriteEvent('.git/config', '[core]'))?.ruleId).toBe(
      'git_internal_mutation'
    );
    expect(assessToolCallRisk(makeEditEvent('/workspace/.git/HEAD'))?.ruleId).toBe(
      'git_internal_mutation'
    );
    expect(assessToolCallRisk(makeBashEvent('rm -r .git/hooks'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('echo "ref: refs/heads/x" > .git/HEAD'))?.ruleId).toBe(
      'git_internal_mutation'
    );
    expect(assessToolCallRisk(makeBashEvent('git reset --hard HEAD~1'))?.ruleId).toBe(
      'git_internal_mutation'
    );
  });

  it('flags git push commands including compound and flagged variants', () => {
    expect(assessToolCallRisk(makeBashEvent('git push origin main'))?.ruleId).toBe(
      'bash_git_push'
    );
    expect(
      assessToolCallRisk(makeBashEvent('git add . && git commit -m "fix" && git -C /workspace push --force'))
        ?.ruleId
    ).toBe('bash_git_push');
  });

  it('flags GitHub MCP PR creation, merge, and remote write tools', () => {
    expect(
      assessToolCallRisk(
        makeCustomEvent('mcp__github__create_pull_request', {
          owner: 'acme',
          repo: 'app',
          title: 'Fix bug',
          head: 'fix/bug',
          base: 'main',
        })
      )?.ruleId
    ).toBe('github_mcp_write');

    expect(
      assessToolCallRisk(makeCustomEvent('mcp__github__merge_pull_request', { pull_number: 12 }))
        ?.ruleId
    ).toBe('github_mcp_write');

    expect(assessToolCallRisk(makeCustomEvent('create_pull_request', { title: 'PR' }))?.ruleId).toBe(
      'github_mcp_write'
    );
    expect(assessToolCallRisk(makeCustomEvent('mcp__github__push_files', { files: [] }))?.ruleId).toBe(
      'github_mcp_write'
    );
  });

  it('allows safe coding, testing, and read-only operations without false positives', () => {
    expect(assessToolCallRisk(makeBashEvent('pytest -q'))).toBeNull();
    expect(assessToolCallRisk(makeBashEvent('git status && git diff'))).toBeNull();
    expect(assessToolCallRisk(makeBashEvent('git commit -m "fix bug"'))).toBeNull();
    expect(assessToolCallRisk(makeWriteEvent('.gitignore', 'node_modules/\n'))).toBeNull();
    expect(assessToolCallRisk(makeEditEvent('.github/workflows/ci.yml'))).toBeNull();
    expect(assessToolCallRisk(makeWriteEvent('src/app.ts', 'export const ok = true;\n'))).toBeNull();
    expect(
      assessToolCallRisk(makeCustomEvent('mcp__github__get_file_contents', { path: 'README.md' }))
    ).toBeNull();
  });
});

describe('createSecurityExtension & ApprovalGate', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function mountExtension(options: Parameters<typeof createSecurityExtension>[0] = {}) {
    const built = createSecurityExtension(options);
    let handler:
      | ((event: ToolCallEvent) => Promise<ToolCallEventResult | undefined>)
      | undefined;

    const mockPi = {
      on: vi.fn((eventName: string, fn: any) => {
        if (eventName === 'tool_call') handler = fn;
        return () => {};
      }),
    } as unknown as ExtensionAPI;

    built.extension(mockPi);
    if (!handler) throw new Error('tool_call handler was not registered');
    return { ...built, handler };
  }

  it('suspends high-risk tool call until APPROVE resolves it', async () => {
    const emitted: ApprovalRequiredEvent[] = [];
    const resolved = vi.fn();

    const { handler, approvalGate } = mountExtension({
      approvalTimeoutMs: 0,
      onApprovalRequired: (ev) => emitted.push(ev),
      onApprovalResolved: resolved,
    });

    let settled = false;
    const pendingCall = handler(makeBashEvent('git push origin fix/123')).then((res) => {
      settled = true;
      return res;
    });

    // Wait microtask tick for handler to register approval
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      toolName: 'bash',
      commandOrArgs: 'git push origin fix/123',
      riskLevel: 'HIGH',
    });
    expect(approvalGate.hasPending(emitted[0].approvalId)).toBe(true);

    expect(approvalGate.resolveApproval(emitted[0].approvalId, 'APPROVE', 'LGTM')).toBe(true);
    expect(approvalGate.resolveApproval(emitted[0].approvalId, 'REJECT')).toBe(false);

    const result = await pendingCall;
    expect(settled).toBe(true);
    expect(result).toBeUndefined();
    expect(resolved).toHaveBeenCalledWith({
      approvalId: emitted[0].approvalId,
      decision: 'APPROVE',
      reason: 'LGTM',
      toolName: 'bash',
      ruleId: 'bash_git_push',
    });
  });

  it('blocks high-risk GitHub MCP PR call when REJECTed with reason', async () => {
    const emitted: ApprovalRequiredEvent[] = [];
    const { handler, approvalGate } = mountExtension({
      approvalTimeoutMs: 0,
      onApprovalRequired: (ev) => emitted.push(ev),
    });

    const pendingCall = handler(
      makeCustomEvent('mcp__github__create_pull_request', { title: 'Unsafe PR' })
    );
    await Promise.resolve();

    expect(emitted).toHaveLength(1);
    approvalGate.resolveApproval(emitted[0].approvalId, 'REJECT', 'Need more tests first');

    const result = await pendingCall;
    expect(result).toEqual({
      block: true,
      reason: 'Action rejected by reviewer: Need more tests first',
    });
  });

  it('auto-rejects when approval timeout expires', async () => {
    vi.useFakeTimers();
    const emitted: ApprovalRequiredEvent[] = [];
    const { handler } = mountExtension({
      approvalTimeoutMs: 5000,
      onApprovalRequired: (ev) => emitted.push(ev),
    });

    const pendingCall = handler(makeBashEvent('rm -rf dist'));
    await Promise.resolve();
    expect(emitted).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    const result = await pendingCall;
    expect(result?.block).toBe(true);
    expect(result?.reason).toContain('timed out after 5000ms');
  });

  it('rejectAll wakes up all pending approvals cleanly', async () => {
    const gate = new ApprovalGate();
    const { handler } = mountExtension({
      approvalGate: gate,
      approvalTimeoutMs: 0,
    });

    const p1 = handler(makeBashEvent('git push'));
    const p2 = handler(makeBashEvent('rm -rf build'));
    await Promise.resolve();

    expect(gate.getPending()).toHaveLength(2);
    expect(gate.rejectAll('Server shutting down')).toBe(2);
    expect(gate.getPending()).toHaveLength(0);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ block: true, reason: 'Action rejected by reviewer: Server shutting down' });
    expect(r2).toEqual({ block: true, reason: 'Action rejected by reviewer: Server shutting down' });
  });

  it('passes safe tool calls immediately without emitting approval_required', async () => {
    const onApprovalRequired = vi.fn();
    const { handler } = mountExtension({ onApprovalRequired });

    const res = await handler(makeBashEvent('pytest -q'));
    expect(res).toBeUndefined();
    expect(onApprovalRequired).not.toHaveBeenCalled();
  });
});
