import { describe, it, expect, vi } from 'vitest';
import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolCallEventResult,
} from '@earendil-works/pi-coding-agent';
import {
  assessToolCallRisk,
  createSecurityExtension,
  type PendingApprovalPayload,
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

function makeCustomEvent(
  toolName: string,
  input: Record<string, unknown>,
  toolCallId = `tc_${toolName}`
): ToolCallEvent {
  return {
    type: 'tool_call',
    toolCallId,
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
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp'))?.ruleId).toBe('bash_destructive_rm');
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp/*'))?.ruleId).toBe('bash_destructive_rm');
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp/../workspace'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp/ok /workspace/src'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp/$DIR'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
    expect(assessToolCallRisk(makeBashEvent('git clean -fd'))?.ruleId).toBe('bash_destructive_rm');
    expect(assessToolCallRisk(makeBashEvent('find . -name "*.tmp" -delete'))?.ruleId).toBe(
      'bash_destructive_rm'
    );
  });

  it('allows cleanup of concrete /tmp subpaths without traversal or wildcards', () => {
    expect(assessToolCallRisk(makeBashEvent('rm -rf /tmp/inibuild'))).toBeNull();
    expect(
      assessToolCallRisk(
        makeBashEvent('cd /workspace && rm -rf /tmp/inibuild && tsc --outDir /tmp/inibuild')
      )
    ).toBeNull();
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
      assessToolCallRisk(
        makeBashEvent('git add . && git commit -m "fix" && git -C /workspace push --force')
      )?.ruleId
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

describe('createSecurityExtension (stateless durable suspension)', () => {
  function mountExtension(options: Parameters<typeof createSecurityExtension>[0] = {}) {
    const built = createSecurityExtension(options);
    let handler:
      | ((event: ToolCallEvent) => Promise<ToolCallEventResult | undefined>)
      | undefined;
    let onAgentStart: (() => void) | undefined;

    const mockPi = {
      on: vi.fn((eventName: string, fn: any) => {
        if (eventName === 'tool_call') handler = fn;
        if (eventName === 'agent_start') onAgentStart = fn;
        return () => {};
      }),
    } as unknown as ExtensionAPI;

    built.extension(mockPi);
    if (!handler) throw new Error('tool_call handler was not registered');
    return { handler, onAgentStart };
  }

  it('persists high-risk metadata via onHighRiskIntercept and immediately returns block + terminate', async () => {
    const intercepted: PendingApprovalPayload[] = [];
    const { handler } = mountExtension({
      onHighRiskIntercept: async (pending) => {
        intercepted.push(pending);
      },
    });

    const result = await handler(
      makeCustomEvent(
        'mcp__github__create_pull_request',
        { owner: 'acme', repo: 'app', title: 'Fix bug', head: 'fix', base: 'main' },
        'tc_pr_42'
      )
    );

    expect(intercepted).toHaveLength(1);
    expect(intercepted[0]).toMatchObject({
      toolCallId: 'tc_pr_42',
      toolName: 'mcp__github__create_pull_request',
      toolArgs: { owner: 'acme', repo: 'app', title: 'Fix bug', head: 'fix', base: 'main' },
      riskLevel: 'HIGH',
      ruleId: 'github_mcp_write',
    });
    expect(intercepted[0].approvalId).toMatch(/^appr_/);

    expect(result).toEqual({
      block: true,
      terminate: true,
      reason: expect.stringMatching(new RegExp(`^WAITING_APPROVAL:${intercepted[0].approvalId}:`)),
    });
  });

  it('blocks concurrent or subsequent safe tool calls after high-risk pause and resets on agent_start', async () => {
    let resolveIntercept!: () => void;
    const interceptGate = new Promise<void>((resolve) => {
      resolveIntercept = resolve;
    });
    const intercepted: PendingApprovalPayload[] = [];
    const { handler, onAgentStart } = mountExtension({
      generateApprovalId: () => 'appr_fixed_123',
      onHighRiskIntercept: async (pending) => {
        intercepted.push(pending);
        await interceptGate;
      },
    });

    // Trigger high-risk tool call whose async persistence is still pending
    const highRiskPromise = handler(makeBashEvent('git push origin main', 'tc_push'));
    // Concurrent safe tool call waits for in-flight intercept, then sees persisted pause and blocks without calling intercept again
    const concurrentSafePromise = handler(makeBashEvent('pytest -q', 'tc_test'));

    await Promise.resolve();
    expect(intercepted).toHaveLength(1);

    resolveIntercept();
    const [highRiskRes, concurrentSafeRes] = await Promise.all([
      highRiskPromise,
      concurrentSafePromise,
    ]);
    expect(highRiskRes).toEqual({
      block: true,
      terminate: true,
      reason:
        'WAITING_APPROVAL:appr_fixed_123:Pushing commits to a remote repository (git push) requires human approval.',
    });
    expect(concurrentSafeRes).toEqual({
      block: true,
      terminate: true,
      reason: 'WAITING_APPROVAL:appr_fixed_123:Session paused awaiting human approval.',
    });
    expect(intercepted).toHaveLength(1);

    // Subsequent tool call in the same paused run stays blocked
    const followUp = await handler(makeWriteEvent('src/a.ts', 'hello'));
    expect(followUp).toEqual({
      block: true,
      terminate: true,
      reason: 'WAITING_APPROVAL:appr_fixed_123:Session paused awaiting human approval.',
    });

    // New agent run clears the pause guard
    onAgentStart?.();
    const nextRunSafe = await handler(makeBashEvent('pytest -q', 'tc_test_2'));
    expect(nextRunSafe).toBeUndefined();
  });

  it('serializes concurrent calls on in-flight intercept and never leaks phantom approvalId if intercept rejects', async () => {
    let rejectIntercept!: (err: Error) => void;
    const { handler } = mountExtension({
      generateApprovalId: () => 'appr_fail_999',
      onHighRiskIntercept: () =>
        new Promise<void>((_resolve, reject) => {
          rejectIntercept = reject;
        }),
    });

    const failingCall = handler(makeBashEvent('rm -rf /workspace/src', 'tc_rm'));
    let concurrentSettled = false;
    const concurrentSafePromise = handler(makeBashEvent('ls -la', 'tc_ls')).then((res) => {
      concurrentSettled = true;
      return res;
    });

    await Promise.resolve();
    expect(concurrentSettled).toBe(false);

    rejectIntercept(new Error('DB write failed'));
    await expect(failingCall).rejects.toThrow('DB write failed');
    // Concurrent safe call wakes up after failed intercept and proceeds without phantom WAITING_APPROVAL
    await expect(concurrentSafePromise).resolves.toBeUndefined();
    expect(await handler(makeBashEvent('pytest -q', 'tc_safe_after_fail'))).toBeUndefined();
  });

  it('allows safe tool calls immediately without calling onHighRiskIntercept', async () => {
    const onHighRiskIntercept = vi.fn();
    const { handler } = mountExtension({ onHighRiskIntercept });

    const res = await handler(makeBashEvent('pytest -q'));
    expect(res).toBeUndefined();
    expect(onHighRiskIntercept).not.toHaveBeenCalled();
  });
});
