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

    const mockPi = {
      on: vi.fn((eventName: string, fn: any) => {
        if (eventName === 'tool_call') handler = fn;
        return () => {};
      }),
    } as unknown as ExtensionAPI;

    built.extension(mockPi);
    if (!handler) throw new Error('tool_call handler was not registered');
    return { handler };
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

  it('allows safe tool calls immediately without calling onHighRiskIntercept', async () => {
    const onHighRiskIntercept = vi.fn();
    const { handler } = mountExtension({ onHighRiskIntercept });

    const res = await handler(makeBashEvent('pytest -q'));
    expect(res).toBeUndefined();
    expect(onHighRiskIntercept).not.toHaveBeenCalled();
  });
});
