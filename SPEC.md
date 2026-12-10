# CodePilot · 自主编码与代码安全沙盒全栈平台开发规格书 (`SPEC.md`)

## 1. 项目定位与开发原则
* **项目名称**：CodePilot
* **核心定位**：基于 **Pi Agent Harness** 定制的云端自主 Coding Agent 全栈平台。聚焦**「需求解析 → 隔离沙盒编码 → 单测自动 Debug 循环 → 实时 Diff 审查 → 人工审批提交 GitHub PR」**极简高壁垒研发闭环。
* **AI 编码约束（强制执行）**：
  1. **聚焦纯粹 Coding 闭环**：已砍掉多余的运维/数据库 MCP 及重型本地监控栈，所有开发精力集中在沙盒安全隔离、自动单测修复循环、Monaco 代码 Diff 对比与 GitHub 提交审批。
  2. **零外部沙盒 SDK 依赖**：沙盒层完全基于自建 Docker Engine + gVisor (`runsc`) 实现，采用 DooD（兄弟容器）架构，严禁引入 E2B 等云端依赖。
  3. **本地与生产双环境兼容**：Windows/macOS 本地开发使用原生 Docker Desktop（自动识别 Windows 命名管道 `//./pipe/docker_engine`）；Linux 生产环境强制开启 gVisor (`Runtime: 'runsc'`) 并执行 Fail-Closed 门禁校验。
  4. **SDK 真实类型对齐**：编写 Pi 相关代码前，必须先读取 `node_modules/@earendil-works/pi-coding-agent` 下的 `.d.ts` 类型声明文件，严禁编造不存在的 API。

---

## 2. 技术选型矩阵

| 架构领域 | 核心选型 | 说明 |
| :--- | :--- | :--- |
| **前端工作台** | Next.js 15 (App Router) + React 19 + Tailwind CSS + Shadcn UI | 左右分栏专业研发工作台布局 |
| **代码对比视图** | `@monaco-editor/react` | 展示沙盒文件修改前后的左右并排 Code Diff |
| **后端接入与编排** | Node.js 22 + Fastify + TypeScript | 异步非阻塞网关与 SSE 多路事件流推送 |
| **Agent 核心引擎** | `@earendil-works/pi-coding-agent` (Headless SDK 模式) | 底层推理循环、上下文摘要压缩与会话持久化 |
| **代码托管集成** | `@modelcontextprotocol/sdk` (`@modelcontextprotocol/server-github`) | 标准 MCP 接入，支持读取仓库代码与创建修复 PR |
| **隔离执行沙盒** | `dockerode` + `tar-stream` + gVisor (`runsc`) | DooD 兄弟容器隔离 + Cgroups 封顶 + 内存 Tar 流文件传输 |
| **存储与状态管理** | SQLite (`better-sqlite3`, 默认) + Redis (可选/内存降级) | 会话树持久化与 SSE 断线重连事件缓存 |
| **可观测性埋点** | `prom-client` (`/metrics`) + Langfuse 云端 SDK (可选) | 轻量暴露活跃沙盒数、单测修复轮次与审批拦截指标 |

---

## 3. 精简 Monorepo 目录结构规范

```text
codepilot/
├── SPEC.md                             # 本架构开发规格文档
├── .env.example                        # 环境变量模板 (LLM_API_KEY, GITHUB_TOKEN, SANDBOX_RUNTIME)
├── .gitattributes                      # 强制 LF 换行符 (* text=auto eol=lf)
├── docker-compose.yml                  # 一键编排 (Frontend + Backend + Redis + Sandbox镜像构建)
├── deploy/
│   └── Dockerfile.sandbox              # 沙盒基础镜像 (Python 3.11 + Node 20 + pytest + vitest + git)
└── packages/
    ├── backend/                        # Node.js + Fastify + Pi SDK 服务
    │   ├── package.json
    │   ├── Dockerfile
    │   └── src/
    │       ├── index.ts                # 服务入口与优雅退出
    │       ├── server.ts               # Fastify 路由、SSE 网关与 /metrics 暴露
    │       ├── session-manager.ts      # 会话状态机、事件信封队列与断线重连补发
    │       ├── metrics.ts              # prom-client 轻量指标封装
    │       ├── sandbox/
    │       │   └── docker-sandbox.ts   # HardenedDockerSandbox 核心实现 (跨平台管道/Tar流/GC)
    │       └── extensions/
    │           ├── sandbox-ext.ts      # Pi 扩展：重写 bash/read/write/edit 路由到沙盒
    │           └── security-ext.ts     # Pi 扩展：高危操作(rm/git push/PR)拦截与 Promise 挂起审批
    └── frontend/                       # Next.js 15 全栈前端工作台
        ├── package.json
        ├── Dockerfile
        └── src/
            ├── app/page.tsx            # 左右双栏工作台主界面
            ├── components/
            │   ├── ChatStream.tsx      # 左侧对话流、思考链折叠、测试修复进度、审批卡片
            │   ├── CodeDiffViewer.tsx  # 右侧 Monaco Editor 左右并排代码对比器
            │   └── TerminalPanel.tsx   # 右侧实时滚动沙盒终端与单测输出日志
            └── hooks/
                └── useAgentStream.ts   # SSE 长连接与基于 last_event_id 的自动重连 Hook
```

---

## 4. 沙盒隔离拓扑与 DooD（兄弟容器）架构设计

本项目采用 **DooD（Docker-out-of-Docker，兄弟容器）** 架构，而非传统的 DinD（Docker-in-Docker 嵌套结构）：

* **平级拓扑关系**：`backend` 容器和所有的沙盒容器**是平级兄弟关系**，它们都直接运行在宿主机（或独立沙盒执行机）的同一个 Docker Daemon 之下，避免开启 `--privileged` 特权模式及嵌套虚拟化损耗。
* **单机与生产多机平滑切换**：
  * **单机部署模式**：在 `docker-compose.yml` 中，将宿主机的 `/var/run/docker.sock` 映射给 `backend` 容器，直接在宿主机层面拉起平级的 gVisor 沙盒容器。
  * **生产多机模式**：配置环境变量 `DOCKER_HOST=tcp://sandbox-worker-ip:2376`（mTLS 双向加密），即可远程调度独立隔离的沙盒执行机上的 `runsc` 容器，实现控制面与执行面的物理隔离。

```text
[宿主机 / 独立沙盒执行机 (安装 Docker Engine + gVisor runsc)]
  │
  ├──► [Backend 容器]  ──(通过挂载的 docker.sock 或 mTLS 远程发送指令)──┐
  │                                                                   │
  ├──► [沙盒容器 1] (平级兄弟容器，运行在 gVisor runsc 隔离层) ◄────────┤
  └──► [沙盒容器 2] (平级兄弟容器，运行在 gVisor runsc 隔离层) ◄────────┘
```

---

## 5. Docker Compose 部署编排清单 (`docker-compose.yml`)

仅保留核心业务与沙盒构建，确保 **3 分钟内一键启动**，不占用多余本地内存：

1. **`sandbox-builder` (Profile: `build` 或启动前置构建)**：
   * 基于 `deploy/Dockerfile.sandbox` 构建本地沙盒镜像 `codepilot-sandbox:latest`（预装 Python 3.11、Node 20、pytest、vitest、git），构建完自动退出。
2. **`redis` (`redis:7-alpine`)**：
   * 端口：`6379`（内网通信）。用于存储 SSE 最近 500 条事件滑窗缓存（支持断线重连补发）及会话并发锁（本地开发亦支持内存 Map 降级运行）。
3. **`backend` (基于 `packages/backend/Dockerfile`)**：
   * 端口：`8000:8000`。
   * 关键挂载：`/var/run/docker.sock:/var/run/docker.sock` 及 `./data:/app/data`（持久化 SQLite 会话记录）。
   * 环境变量：`NODE_ENV`、`LLM_API_KEY`、`LLM_BASE_URL`、`GITHUB_TOKEN`、`SANDBOX_IMAGE=codepilot-sandbox:latest`、`SANDBOX_RUNTIME`（开发默认 `runc`，Linux 生产强制 `runsc`）。
4. **`frontend` (基于 `packages/frontend/Dockerfile`)**：
   * 端口：`3000:3000`。
   * 配置 `NEXT_PUBLIC_API_URL=http://localhost:8000`。

---

## 6. 前后端核心接口与 SSE 协议契约

### 6.1 REST API 接口定义
* **`POST /api/sessions`**：创建新研发会话并初始化隔离沙盒容器（支持传入初始代码文件字典 `files: Record<string, string>` 或 GitHub 仓库地址 `repoUrl`）。
  * Response: `{ sessionId: string, sandboxId: string, status: "READY" }`
* **`POST /api/sessions/:id/messages`**：发送编码/修 Bug 任务指令，触发 Pi Agent Loop。
  * Body: `{ content: string }`
  * Response: `{ messageId: string, accepted: true }`
* **`GET /api/sessions/:id/stream`**：建立 SSE 长连接，支持 Query 或 Header 传入 `Last-Event-ID` 实现断线增量补发。
* **`POST /api/sessions/:id/approvals/:approvalId`**：人工审批回调接口，唤醒后端挂起的 Tool 执行 Promise（用于审批 `git push` / 创建 PR / 删除文件）。
  * Body: `{ decision: "APPROVE" | "REJECT", reason?: string }`
  * Response: `{ success: true }`
* **`GET /api/sessions/:id/files`**：获取沙盒工作区目录树及最新文件内容。
* **`GET /metrics`**：Prometheus 格式轻量化运行指标。

### 6.2 SSE 多路复用事件信封格式
```json
{
  "eventId": 1042,
  "sessionId": "sess_abc123",
  "timestamp": 1796870000000,
  "type": "thought_delta | text_delta | tool_start | tool_result | terminal_chunk | file_diff | approval_required | session_error | done",
  "payload": {}
}
```
* **`thought_delta` / `text_delta`**：`{ delta: string }`
* **`tool_start`**：`{ toolCallId: string, toolName: string, args: Record<string, unknown> }`
* **`tool_result`**：`{ toolCallId: string, toolName: string, isError: boolean, output: string, durationMs: number }`
* **`terminal_chunk`**：`{ stream: "stdout" | "stderr", chunk: string }`（容器运行 `pytest` / `npm test` 的实时输出流）
* **`file_diff`**：`{ filePath: string, originalContent: string, modifiedContent: string }`（驱动前端 Monaco Diff 视图）
* **`approval_required`**：`{ approvalId: string, toolName: string, commandOrArgs: string, riskLevel: "HIGH", reason: string }`

---

## 7. 核心模块工程实现规范

### 7.1 隔离沙盒 (`HardenedDockerSandbox`)
1. **跨平台连接自适应**：优先读取 `process.env.DOCKER_HOST`；若 `process.platform === 'win32'` 则连接 `//./pipe/docker_engine`；否则连接 `/var/run/docker.sock`。
2. **Fail-Closed 安全门禁**：当 `NODE_ENV === 'production'` 且 `SANDBOX_RUNTIME === 'runsc'` 时，启动阶段必须调用 `docker.info()` 校验 `Runtimes` 是否包含 `runsc`，缺失则直接抛出致命错误退出进程。
3. **Cgroups 与防逃逸硬配置**：
   * `Memory: 512 * 1024 * 1024`、`MemorySwap: 512 * 1024 * 1024`（禁用 Swap）
   * `NanoCpus: 1_000_000_000`（限制 1 核）
   * `PidsLimit: 64`（免疫 Fork 炸弹）
   * `NetworkMode: 'none'`（彻底断网，杜绝代码外泄与 SSRF）
   * `CapDrop: ['ALL']`、`SecurityOpt: ['no-new-privileges:true']`
4. **内存级文件读写与 Diff 提取**：全部路径使用 `path.posix` 规范化；通过 `tar-stream` 封装 `putArchive`（写入文件）和 `getArchive`（读取文件）。每次 `write` 或 `edit` 工具执行前先读取旧文件内容，执行后读取新文件内容，自动发射 `file_diff` 事件。
5. **三级超时与死循环熔断**：单条命令 `30s` 强制超时；闲置超过 `15min` 自动销毁；Agent 单次任务连续单测失败超过 `5` 轮自动触发熔断挂起，防止死循环烧 Token。

### 7.2 Pi Extensions 定制规范
1. **`sandbox-ext.ts`**：覆盖注册内置 `bash`、`read`、`write`、`edit` 工具，将所有代码修改与单测执行路由至当前会话绑定的 `HardenedDockerSandbox` 实例。
2. **`security-ext.ts`**：在工具执行前进行规则扫描。命中高危特征（如 `rm -rf`、修改 `.git` 目录、`git push`、或调用 GitHub MCP 发起创建 PR / 合并分支操作）时，发射 `approval_required` 事件并 `await` 挂起 Promise，等待前端审批放行或拒绝。
