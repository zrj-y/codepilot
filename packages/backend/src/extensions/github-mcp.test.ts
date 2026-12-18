import { describe, it, expect, vi } from 'vitest';
import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent';
import {
  GithubMcpClient,
  decodeGithubFileContent,
  loadAndCreateGithubMcpExtension,
  parseGithubRepoUrl,
  type McpClientLike,
} from './github-mcp.js';
import { assessToolCallRisk } from './security-ext.js';

describe('parseGithubRepoUrl', () => {
  it('parses HTTPS, .git, /tree/branch, subPath, SSH, and owner/repo shorthand', () => {
    expect(parseGithubRepoUrl('https://github.com/acme/codepilot')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
    });
    expect(parseGithubRepoUrl('https://github.com/acme/codepilot.git/')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
    });
    expect(parseGithubRepoUrl('https://github.com/acme/codepilot/tree/main')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
      branch: 'main',
    });
    expect(parseGithubRepoUrl('https://github.com/acme/codepilot/tree/dev/packages/app')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
      branch: 'dev',
      subPath: 'packages/app',
    });
    expect(parseGithubRepoUrl('git@github.com:acme/codepilot.git')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
    });
    expect(parseGithubRepoUrl('acme/codepilot')).toEqual({
      owner: 'acme',
      repo: 'codepilot',
    });
  });

  it('rejects non-GitHub hosts and malformed repository references', () => {
    expect(() => parseGithubRepoUrl('')).toThrow(/empty/);
    expect(() => parseGithubRepoUrl('https://gitlab.com/acme/repo')).toThrow(/github\.com/);
    expect(() => parseGithubRepoUrl('https://github.com/only-owner')).toThrow(/Invalid GitHub/);
    expect(() => parseGithubRepoUrl('invalid-string')).toThrow(/Invalid GitHub/);
  });
});

describe('decodeGithubFileContent', () => {
  it('preserves already-decoded UTF-8 source code when server-github keeps encoding="base64"', () => {
    const pySource = 'import pytest\n\nfrom src.coordinator import Coordinator\n\ndef test_basic():\n    assert True\n';
    expect(
      decodeGithubFileContent(pySource, 'base64', Buffer.byteLength(pySource, 'utf8'))
    ).toBe(pySource);
    expect(decodeGithubFileContent(pySource, 'base64')).toBe(pySource);

    const utf8Source = '# 中文注释\nprint("你好")\n';
    expect(
      decodeGithubFileContent(utf8Source, 'base64', Buffer.byteLength(utf8Source, 'utf8'))
    ).toBe(utf8Source);
    expect(decodeGithubFileContent(utf8Source, 'base64')).toBe(utf8Source);

    // Short 4-char ASCII words & literal base64 strings must not be corrupted
    expect(decodeGithubFileContent('TODO', 'base64')).toBe('TODO');
    expect(decodeGithubFileContent('AAAA', 'base64')).toBe('AAAA');
    expect(decodeGithubFileContent('SGVsbG8gd29ybGQh', 'base64', 16)).toBe('SGVsbG8gd29ybGQh');
  });

  it('decodes genuine base64 payloads with or without expectedSize and line wrapping', () => {
    const raw = 'def add(a, b):\n    return a + b\n';
    const b64 = Buffer.from(raw, 'utf8').toString('base64');
    const wrapped = `${b64.slice(0, 12)}\n${b64.slice(12)}\n`;

    expect(decodeGithubFileContent(wrapped, 'base64', Buffer.byteLength(raw, 'utf8'))).toBe(raw);
    expect(decodeGithubFileContent(wrapped, 'base64')).toBe(raw);
    expect(decodeGithubFileContent('Cg==\n', 'base64', 1)).toBe('\n');
    expect(decodeGithubFileContent('', 'base64', 0)).toBe('');
  });
});

describe('GithubMcpClient', () => {
  it('throws clearly when connecting without GITHUB_TOKEN and without injected client', async () => {
    const client = new GithubMcpClient({ token: '' });
    expect(client.isConfigured).toBe(false);
    await expect(client.connect()).rejects.toThrow(/GITHUB_TOKEN is not configured/);
  });

  it('recursively fetches repo files, decodes base64, and skips ignored dirs, binaries, and oversized files', async () => {
    const tree: Record<string, unknown> = {
      '': [
        { type: 'dir', name: 'src', path: 'src' },
        { type: 'dir', name: 'node_modules', path: 'node_modules' },
        { type: 'dir', name: '.git', path: '.git' },
        { type: 'file', name: 'logo.png', path: 'logo.png', size: 100 },
        { type: 'file', name: 'huge.txt', path: 'huge.txt', size: 999999 },
        { type: 'file', name: 'README.md', path: 'README.md', size: 12 },
      ],
      src: [{ type: 'file', name: 'app.py', path: 'src/app.py', size: 20 }],
      'README.md': {
        type: 'file',
        name: 'README.md',
        path: 'README.md',
        encoding: 'base64',
        content: Buffer.from('# Hello\n', 'utf8').toString('base64'),
      },
      'src/app.py': {
        type: 'file',
        name: 'app.py',
        path: 'src/app.py',
        encoding: 'base64',
        content: `${Buffer.from('def add(a, b):\n    return a + b\n', 'utf8').toString('base64')}\n`,
      },
    };

    const callTool = vi.fn(async ({ name, arguments: args }: { name: string; arguments?: any }) => {
      expect(name).toBe('get_file_contents');
      const key = String(args?.path ?? '');
      const payload = tree[key];
      if (!payload) {
        return { isError: true, content: [{ type: 'text', text: `Not found: ${key}` }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify(payload) }] };
    });

    const mockMcp: McpClientLike = {
      listTools: vi.fn(async () => ({ tools: [] })),
      callTool,
      close: vi.fn(async () => {}),
    };

    const client = new GithubMcpClient({ client: mockMcp });
    const res = await client.fetchRepositoryFiles('https://github.com/acme/demo/tree/main', {
      maxFileBytes: 1024,
    });

    expect(res.truncated).toBe(false);
    expect(res.repo).toEqual({ owner: 'acme', repo: 'demo', branch: 'main' });
    expect(res.files).toEqual({
      'README.md': '# Hello\n',
      'src/app.py': 'def add(a, b):\n    return a + b\n',
    });
    // node_modules, .git, logo.png, huge.txt should never be fetched
    const fetchedPaths = callTool.mock.calls.map((c) => c[0].arguments.path);
    expect(fetchedPaths).not.toContain('node_modules');
    expect(fetchedPaths).not.toContain('.git');
    expect(fetchedPaths).not.toContain('logo.png');
    expect(fetchedPaths).not.toContain('huge.txt');
  });

  it('does not double-decode files already decoded by @modelcontextprotocol/server-github', async () => {
    const pyCode = 'import pytest\n\ndef test_tcc_basic():\n    assert 1 + 1 == 2\n';
    const tree: Record<string, unknown> = {
      '': [{ type: 'dir', name: 'tests', path: 'tests' }],
      tests: [
        {
          type: 'file',
          name: 'test_tcc_basic.py',
          path: 'tests/test_tcc_basic.py',
          size: Buffer.byteLength(pyCode, 'utf8'),
        },
      ],
      'tests/test_tcc_basic.py': {
        type: 'file',
        name: 'test_tcc_basic.py',
        path: 'tests/test_tcc_basic.py',
        size: Buffer.byteLength(pyCode, 'utf8'),
        encoding: 'base64',
        content: pyCode,
      },
    };

    const mockMcp: McpClientLike = {
      listTools: vi.fn(async () => ({ tools: [] })),
      callTool: vi.fn(async ({ arguments: args }: any) => ({
        content: [{ type: 'text', text: JSON.stringify(tree[String(args?.path ?? '')]) }],
      })),
      close: vi.fn(async () => {}),
    };

    const client = new GithubMcpClient({ client: mockMcp });
    const res = await client.fetchRepositoryFiles('zrj-y/mini-tcc-demo');
    expect(res.files).toEqual({
      'tests/test_tcc_basic.py': pyCode,
    });
  });

  it('enforces maxFiles cap and marks truncated = true', async () => {
    const mockMcp: McpClientLike = {
      listTools: vi.fn(async () => ({ tools: [] })),
      callTool: vi.fn(async ({ arguments: args }: any) => {
        if (args.path === '') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify([
                  { type: 'file', name: 'a.txt', path: 'a.txt', content: 'A', size: 1 },
                  { type: 'file', name: 'b.txt', path: 'b.txt', content: 'B', size: 1 },
                  { type: 'file', name: 'c.txt', path: 'c.txt', content: 'C', size: 1 },
                ]),
              },
            ],
          };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      }),
      close: vi.fn(async () => {}),
    };

    const client = new GithubMcpClient({ client: mockMcp });
    const res = await client.fetchRepositoryFiles('acme/demo', { maxFiles: 2 });
    expect(res.truncated).toBe(true);
    expect(Object.keys(res.files)).toEqual(['a.txt', 'b.txt']);
  });

  it('throws descriptive error when MCP tool returns isError', async () => {
    const mockMcp: McpClientLike = {
      listTools: vi.fn(async () => ({ tools: [] })),
      callTool: vi.fn(async () => ({
        isError: true,
        content: [{ type: 'text', text: 'API rate limit exceeded' }],
      })),
      close: vi.fn(async () => {}),
    };

    const client = new GithubMcpClient({ client: mockMcp });
    await expect(client.fetchRepositoryFiles('acme/demo')).rejects.toThrow(
      /API rate limit exceeded/
    );
  });
});

describe('loadAndCreateGithubMcpExtension', () => {
  it('gracefully returns no-op extension when unconfigured', async () => {
    const client = new GithubMcpClient({ token: '' });
    const result = await loadAndCreateGithubMcpExtension({ client });
    expect(result.registeredTools).toEqual([]);

    const mockPi = { registerTool: vi.fn() } as unknown as ExtensionAPI;
    result.extension(mockPi);
    expect(mockPi.registerTool).not.toHaveBeenCalled();
  });

  it('registers filtered mcp__github__ tools that integrate with security-ext rules', async () => {
    const callTool = vi.fn(async ({ name, arguments: args }: any) => ({
      content: [{ type: 'text', text: `called:${name}:${args.path ?? ''}` }],
    }));

    const mockMcp: McpClientLike = {
      listTools: vi.fn(async () => ({
        tools: [
          {
            name: 'get_file_contents',
            description: 'Read file from GitHub',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
          },
          {
            name: 'create_pull_request',
            description: 'Open a PR',
            inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          },
          {
            name: 'unlisted_internal_tool',
            description: 'Should be filtered out by default allowlist',
          },
        ],
      })),
      callTool,
      close: vi.fn(async () => {}),
    };

    const client = new GithubMcpClient({ client: mockMcp });
    const { extension, registeredTools } = await loadAndCreateGithubMcpExtension({
      client,
      defaultRepo: { owner: 'acme', repo: 'demo', branch: 'main' },
    });

    expect(registeredTools).toEqual([
      'mcp__github__get_file_contents',
      'mcp__github__create_pull_request',
    ]);

    const toolsMap = new Map<string, any>();
    const mockPi = {
      registerTool: vi.fn((tool: any) => {
        toolsMap.set(tool.name, tool);
      }),
    } as unknown as ExtensionAPI;

    extension(mockPi);
    expect(toolsMap.has('mcp__github__get_file_contents')).toBe(true);
    expect(toolsMap.has('mcp__github__create_pull_request')).toBe(true);
    expect(toolsMap.has('mcp__github__unlisted_internal_tool')).toBe(false);

    // Execute read-only tool
    const readTool = toolsMap.get('mcp__github__get_file_contents');
    const res = await readTool.execute(
      'tc_gh_1',
      { path: 'README.md' },
      undefined,
      undefined,
      {} as ExtensionToolContext
    );
    expect(res.content[0].text).toBe('called:get_file_contents:README.md');

    // Verify security-ext integration: read-only passes, create_pull_request triggers HIGH approval
    expect(
      assessToolCallRisk({
        type: 'tool_call',
        toolCallId: 'tc_1',
        toolName: 'mcp__github__get_file_contents',
        input: { path: 'README.md' },
      })
    ).toBeNull();

    expect(
      assessToolCallRisk({
        type: 'tool_call',
        toolCallId: 'tc_2',
        toolName: 'mcp__github__create_pull_request',
        input: { title: 'Fix bug', head: 'fix', base: 'main' },
      })?.ruleId
    ).toBe('github_mcp_write');
  });
});
