import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type {
  ExtensionAPI,
  ExtensionFactory,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';

export const GITHUB_MCP_SERVER_PACKAGE = '@modelcontextprotocol/server-github';
export const DEFAULT_MAX_REPO_FILES = 100;
export const DEFAULT_MAX_FILE_BYTES = 256 * 1024;

export const DEFAULT_ALLOWED_GITHUB_TOOLS = [
  'get_file_contents',
  'list_commits',
  'get_issue',
  'list_issues',
  'search_code',
  'create_branch',
  'push_files',
  'create_or_update_file',
  'create_pull_request',
  'get_pull_request',
  'list_pull_requests',
  'merge_pull_request',
] as const;

const DEFAULT_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'vendor',
  'coverage',
]);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pyc',
  '.db',
  '.sqlite',
]);

export interface ParsedGithubRepo {
  owner: string;
  repo: string;
  branch?: string;
  subPath?: string;
}

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface McpCallToolResult {
  content?: McpContentBlock[];
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpClientLike {
  listTools(): Promise<{ tools: McpToolDescriptor[] }>;
  callTool(params: {
    name: string;
    arguments?: Record<string, unknown>;
  }): Promise<McpCallToolResult>;
  close(): Promise<void>;
}

export interface GithubMcpClientOptions {
  token?: string;
  command?: string;
  args?: string[];
  client?: McpClientLike;
}

export interface FetchRepoFilesOptions {
  branch?: string;
  subPath?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  ignoreDirs?: string[];
}

export interface GithubMcpExtensionOptions {
  client: GithubMcpClient;
  allowedTools?: string[];
  defaultRepo?: ParsedGithubRepo;
}

function stripGitSuffix(name: string): string {
  return name.endsWith('.git') ? name.slice(0, -4) : name;
}

/**
 * Parses GitHub repository references from HTTPS URLs (including /tree/<branch>/<subPath>),
 * SSH URLs (`git@github.com:owner/repo.git`), or `owner/repo` shorthand.
 */
export function parseGithubRepoUrl(repoUrl: string): ParsedGithubRepo {
  const trimmed = repoUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('GitHub repository URL cannot be empty');
  }

  // SSH format: git@github.com:owner/repo(.git)
  const sshMatch = /^git@github\.com:([^/]+)\/([^/]+)$/i.exec(trimmed);
  if (sshMatch) {
    return {
      owner: sshMatch[1],
      repo: stripGitSuffix(sshMatch[2]),
    };
  }

  // Shorthand: owner/repo
  const shortMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (shortMatch) {
    return {
      owner: shortMatch[1],
      repo: stripGitSuffix(shortMatch[2]),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid GitHub repository URL: ${repoUrl}`);
  }

  if (parsed.hostname.toLowerCase() !== 'github.com') {
    throw new Error(`Unsupported repository host "${parsed.hostname}"; only github.com is supported`);
  }

  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 2) {
    throw new Error(`Invalid GitHub repository path: ${repoUrl}`);
  }

  const owner = parts[0];
  const repo = stripGitSuffix(parts[1]);
  if (!owner || !repo) {
    throw new Error(`Invalid GitHub repository owner/name: ${repoUrl}`);
  }

  if (parts.length >= 4 && parts[2] === 'tree') {
    const branch = parts[3];
    const subPath = parts.length > 4 ? parts.slice(4).join('/') : undefined;
    return { owner, repo, branch, ...(subPath ? { subPath } : {}) };
  }

  return { owner, repo };
}

function extractTextFromMcpResult(result: McpCallToolResult): string {
  if (!Array.isArray(result.content) || result.content.length === 0) {
    return JSON.stringify(result);
  }
  const texts = result.content
    .filter((block) => block && typeof block.text === 'string')
    .map((block) => block.text as string);

  if (texts.length > 0) {
    return texts.join('\n');
  }
  return JSON.stringify(result.content);
}

function buildProcessEnv(token: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') {
      env[k] = v;
    }
  }
  env.GITHUB_PERSONAL_ACCESS_TOKEN = token;
  return env;
}

function isBinaryFile(filePath: string): boolean {
  const ext = path.posix.extname(filePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DISALLOWED_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/**
 * Decodes GitHub file content safely.
 *
 * `@modelcontextprotocol/server-github`'s `get_file_contents` decodes `content`
 * from base64 to UTF-8 in place while keeping `encoding: "base64"` in the JSON
 * payload. Decoding blindly would treat plain source code as base64 and corrupt
 * every file into binary gibberish. Only base64-decode when the payload is
 * genuinely base64-encoded.
 */
export function decodeGithubFileContent(
  content: string,
  encoding?: string,
  expectedSize?: number
): string {
  if (encoding !== 'base64' || content.length === 0) {
    return content;
  }

  const hasExpectedSize =
    typeof expectedSize === 'number' && Number.isFinite(expectedSize) && expectedSize >= 0;

  // For any non-empty file, base64 is always strictly longer than the raw byte length,
  // so an exact byte-length match proves `content` is already decoded UTF-8 text.
  if (hasExpectedSize && Buffer.byteLength(content, 'utf8') === expectedSize) {
    return content;
  }

  const cleaned = content.replace(/[\r\n]+/g, '');
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    return content;
  }

  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.toString('base64') !== cleaned) {
    return content;
  }

  if (hasExpectedSize) {
    return decoded.length === expectedSize ? decoded.toString('utf8') : content;
  }

  try {
    const decodedText = STRICT_UTF8_DECODER.decode(decoded);
    if (DISALLOWED_CONTROL_CHARS_RE.test(decodedText)) {
      return content;
    }
    return decodedText;
  } catch {
    return content;
  }
}

function toWorkspaceRelative(repoPath: string, startPath: string): string {
  const normRepo = path.posix.normalize(repoPath.replace(/^\/+/, ''));
  if (!startPath) {
    return normRepo;
  }
  const normStart = path.posix.normalize(startPath.replace(/^\/+|\/+$/g, ''));
  if (normRepo === normStart) {
    return path.posix.basename(normRepo);
  }
  if (normRepo.startsWith(`${normStart}/`)) {
    return normRepo.slice(normStart.length + 1);
  }
  return normRepo;
}

/**
 * MCP Client wrapper for @modelcontextprotocol/server-github over stdio.
 * Supports dependency-injected McpClientLike instances for deterministic testing.
 */
export class GithubMcpClient {
  private readonly token: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly injectedClient?: McpClientLike;

  private activeClient: McpClientLike | null = null;
  private transport: StdioClientTransport | null = null;
  private connected = false;

  constructor(options: GithubMcpClientOptions = {}) {
    this.token = (options.token ?? process.env.GITHUB_TOKEN ?? '').trim();
    this.command = options.command ?? (process.platform === 'win32' ? 'npx.cmd' : 'npx');
    this.args = options.args ?? ['-y', GITHUB_MCP_SERVER_PACKAGE];
    this.injectedClient = options.client;
  }

  public get isConfigured(): boolean {
    return Boolean(this.injectedClient) || this.token.length > 0;
  }

  public get isConnected(): boolean {
    return this.connected;
  }

  public async connect(): Promise<void> {
    if (this.connected && this.activeClient) {
      return;
    }

    if (this.injectedClient) {
      this.activeClient = this.injectedClient;
      this.connected = true;
      return;
    }

    if (!this.token) {
      throw new Error(
        'GITHUB_TOKEN is not configured; cannot start @modelcontextprotocol/server-github.'
      );
    }

    const transport = new StdioClientTransport({
      command: this.command,
      args: this.args,
      env: buildProcessEnv(this.token),
      stderr: 'pipe',
    });

    const sdkClient = new Client(
      { name: 'codepilot-backend', version: '0.1.0' },
      { capabilities: {} }
    );

    await sdkClient.connect(transport);
    this.transport = transport;
    this.activeClient = sdkClient as unknown as McpClientLike;
    this.connected = true;
  }

  public async listTools(): Promise<McpToolDescriptor[]> {
    await this.connect();
    const res = await this.activeClient!.listTools();
    return res.tools ?? [];
  }

  public async callTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<McpCallToolResult> {
    await this.connect();
    return this.activeClient!.callTool({ name, arguments: args });
  }

  /**
   * Fetches text files from a GitHub repository via MCP `get_file_contents`
   * so they can be written into an offline HardenedDockerSandbox.
   */
  public async fetchRepositoryFiles(
    repoUrlOrSpec: string | ParsedGithubRepo,
    options: FetchRepoFilesOptions = {}
  ): Promise<{
    repo: ParsedGithubRepo;
    files: Record<string, string>;
    truncated: boolean;
  }> {
    const parsed =
      typeof repoUrlOrSpec === 'string' ? parseGithubRepoUrl(repoUrlOrSpec) : repoUrlOrSpec;
    const branch = options.branch ?? parsed.branch;
    const startPath = (options.subPath ?? parsed.subPath ?? '').replace(/^\/+|\/+$/g, '');
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_REPO_FILES;
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const ignoreDirs = options.ignoreDirs ? new Set(options.ignoreDirs) : DEFAULT_IGNORE_DIRS;

    const files: Record<string, string> = {};
    let truncated = false;

    const visit = async (targetPath: string): Promise<void> => {
      if (Object.keys(files).length >= maxFiles) {
        truncated = true;
        return;
      }

      const args: Record<string, unknown> = {
        owner: parsed.owner,
        repo: parsed.repo,
        path: targetPath,
      };
      if (branch) {
        args.branch = branch;
      }

      const result = await this.callTool('get_file_contents', args);
      const rawText = extractTextFromMcpResult(result);
      if (result.isError) {
        throw new Error(`GitHub MCP get_file_contents failed for "${targetPath}": ${rawText}`);
      }

      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        // Non-JSON raw file response
        if (targetPath && !isBinaryFile(targetPath) && Buffer.byteLength(rawText, 'utf8') <= maxFileBytes) {
          files[toWorkspaceRelative(targetPath, startPath)] = rawText;
        }
        return;
      }

      if (Array.isArray(decoded)) {
        for (const entry of decoded as Array<Record<string, unknown>>) {
          if (Object.keys(files).length >= maxFiles) {
            truncated = true;
            return;
          }

          const entryType = typeof entry.type === 'string' ? entry.type : '';
          const entryName = typeof entry.name === 'string' ? entry.name : '';
          const entryPath =
            typeof entry.path === 'string'
              ? entry.path
              : targetPath
                ? `${targetPath}/${entryName}`
                : entryName;

          if (!entryPath) continue;

          if (entryType === 'dir') {
            if (!ignoreDirs.has(entryName)) {
              await visit(entryPath);
            }
            continue;
          }

          if (entryType === 'file') {
            const size = typeof entry.size === 'number' ? entry.size : 0;
            if (size > maxFileBytes || isBinaryFile(entryPath)) {
              continue;
            }
            if (typeof entry.content === 'string') {
              const text = decodeGithubFileContent(
                entry.content,
                typeof entry.encoding === 'string' ? entry.encoding : undefined,
                typeof entry.size === 'number' ? entry.size : undefined
              );
              if (Buffer.byteLength(text, 'utf8') <= maxFileBytes) {
                files[toWorkspaceRelative(entryPath, startPath)] = text;
              }
            } else {
              await visit(entryPath);
            }
          }
        }
        return;
      }

      if (decoded && typeof decoded === 'object') {
        const obj = decoded as Record<string, unknown>;
        if (typeof obj.content === 'string') {
          const objPath = typeof obj.path === 'string' ? obj.path : targetPath;
          if (!objPath || isBinaryFile(objPath)) return;
          const text = decodeGithubFileContent(
            obj.content,
            typeof obj.encoding === 'string' ? obj.encoding : undefined,
            typeof obj.size === 'number' ? obj.size : undefined
          );
          if (Buffer.byteLength(text, 'utf8') <= maxFileBytes) {
            files[toWorkspaceRelative(objPath, startPath)] = text;
          }
        }
      }
    };

    await visit(startPath);

    return {
      repo: { ...parsed, ...(branch ? { branch } : {}) },
      files,
      truncated,
    };
  }

  public async close(): Promise<void> {
    if (!this.connected) {
      return;
    }
    this.connected = false;
    const client = this.activeClient;
    const transport = this.transport;
    this.activeClient = null;
    this.transport = null;

    if (client) {
      try {
        await client.close();
      } catch {
        // Ignore close errors during teardown
      }
    }
    if (transport) {
      try {
        await transport.close();
      } catch {
        // Ignore transport close errors during teardown
      }
    }
  }
}

/**
 * Converts discovered GitHub MCP tool descriptors into Pi ToolDefinitions named `mcp__github__<tool>`.
 * High-risk write tools (create_pull_request, merge_pull_request, push_files, etc.) are
 * automatically intercepted by security-ext.ts before execution.
 */
export function createGithubMcpToolDefinitions(
  client: GithubMcpClient,
  descriptors: McpToolDescriptor[],
  options: Omit<GithubMcpExtensionOptions, 'client'> = {}
): ToolDefinition<any, any, any>[] {
  const allowed = options.allowedTools ?? [...DEFAULT_ALLOWED_GITHUB_TOOLS];
  const allowAll = allowed.includes('*');
  const allowedSet = new Set(allowed);

  const repoNote = options.defaultRepo
    ? ` (Default repository: ${options.defaultRepo.owner}/${options.defaultRepo.repo}${options.defaultRepo.branch ? `@${options.defaultRepo.branch}` : ''})`
    : '';

  return descriptors
    .filter((tool) => allowAll || allowedSet.has(tool.name))
    .map((tool): ToolDefinition<any, any, any> => {
      const schema =
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} };

      return {
        name: `mcp__github__${tool.name}`,
        label: `github/${tool.name}`,
        description: `${tool.description?.trim() || `GitHub MCP tool: ${tool.name}`}${repoNote}`,
        parameters: schema as any,
        async execute(_toolCallId, params, signal) {
          if (signal?.aborted) {
            throw new Error('Operation aborted');
          }
          const res = await client.callTool(
            tool.name,
            (params ?? {}) as Record<string, unknown>
          );
          const text = extractTextFromMcpResult(res);
          return {
            content: [{ type: 'text', text }],
            details: { mcpTool: tool.name, isError: Boolean(res.isError) },
            ...(res.isError ? { isError: true } : {}),
          } as any;
        },
      };
    });
}

/**
 * Connects to GitHub MCP (when configured), builds Pi tool definitions, and returns
 * an ExtensionFactory ready to attach to a Pi AgentSession.
 * Gracefully degrades to a no-op extension if GITHUB_TOKEN is not configured.
 */
export async function loadAndCreateGithubMcpExtension(
  options: GithubMcpExtensionOptions
): Promise<{ extension: ExtensionFactory; registeredTools: string[] }> {
  if (!options.client.isConfigured) {
    return {
      extension: () => {},
      registeredTools: [],
    };
  }

  const descriptors = await options.client.listTools();
  const defs = createGithubMcpToolDefinitions(options.client, descriptors, {
    allowedTools: options.allowedTools,
    defaultRepo: options.defaultRepo,
  });

  const extension: ExtensionFactory = (pi: ExtensionAPI) => {
    for (const def of defs) {
      pi.registerTool(def);
    }
  };

  return {
    extension,
    registeredTools: defs.map((d) => d.name),
  };
}
