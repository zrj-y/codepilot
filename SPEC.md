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
| **存储与状态管理** | PostgreSQL 16 (`pg`) + Redis 7 (`ioredis`，全环境强依赖) | PG 持久化会话树、审批状态机与 `/workspace` tar 快照（`BYTEA`）；Redis Streams (`XADD MAXLEN ~ 500`) 事件滑窗、按需精准 `SUBSCRIBE`（集群用 `SSUBSCRIBE`）跨副本实时推流与 Lua 并发锁，连不上即告警并 Fail-Fast 启动失败 |
| **可观测性埋点** | `prom-client` (`/metrics`) + Langfuse 云端 SDK (可选) | 轻量暴露活跃沙盒数、单测修复轮次与审批拦截指标 |

---

## 3. 精简 Monorepo 目录结构规范

```text
codepilot/
├── SPEC.md                             # 本架构开发规格文档
├── docs/
│   └── sse-and-redis-architecture.md   # SSE、Redis 与多实例无状态架构调研及选型文档
├── .env.example                        # 环境变量模板 (LLM_API_KEY, GITHUB_TOKEN, DATABASE_URL, REDIS_URL, SANDBOX_RUNTIME)
├── .gitattributes                      # 强制 LF 换行符 (* text=auto eol=lf)
├── docker-compose.yml                  # 一键编排 (Frontend + Backend + PostgreSQL + Redis + Sandbox镜像构建)
├── deploy/
│   └── Dockerfile.sandbox              # 沙盒基础镜像 (Python 3.11 + Node 20 + pytest + vitest + git)
└── packages/
    ├── backend/                        # Node.js + Fastify + Pi SDK 服务
    │   ├── package.json
    │   ├── Dockerfile
    │   └── src/
    │       ├── index.ts                # 服务入口与优雅退出
    │       ├── server.ts               # Fastify 路由、SSE 网关与 /metrics 暴露
    │       ├── session-manager.ts      # 无状态会话调度、审批断点恢复与跨副本 SSE 推流
    │       ├── metrics.ts              # prom-client 轻量指标封装
    │       ├── storage/
    │       │   ├── types.ts            # 共享存储与 SSE 事件信封类型定义
    │       │   ├── postgres-store.ts   # PostgreSQL 会话树、审批状态机与工作区快照存储
    │       │   └── event-cache.ts      # Redis Streams (XADD MAXLEN ~ 500) + 精准 Pub/Sub + Lua 锁
    │       ├── sandbox/
    │       │   └── docker-sandbox.ts   # HardenedDockerSandbox 核心实现 (跨平台管道/Tar流/快照/GC)
    │       └── extensions/
    │           ├── sandbox-ext.ts      # Pi 扩展：重写 bash/read/write/edit 路由到沙盒
    │           ├── security-ext.ts     # Pi 扩展：高危操作(rm/git push/PR)拦截、触发工作区快照与 DB 持久化审批挂起（terminate 立即结束 Run）
    │           └── github-mcp.ts       # GitHub MCP 客户端与 Pi 工具扩展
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
2. **`postgres` (`postgres:16-alpine`)**：
   * 端口：`5432`（内网通信），挂载 `./data/postgres:/var/lib/postgresql/data`，配置 `pg_isready` 健康检查。负责持久化多实例共享的会话树、审批状态机与工作区 tar 快照（`BYTEA`）。
3. **`redis` (`redis:7-alpine`)**：
   * 端口：`6379`（内网通信），全环境强依赖（无内存降级，启动不可达直接报警并 Fail-Fast 退出）。负责存储 Redis Streams（`XADD MAXLEN ~ 500`）最近 500 条事件滑窗、按需精准 `SUBSCRIBE` 跨副本实时推流与 Lua 会话并发锁。
4. **`backend` (基于 `packages/backend/Dockerfile`)**：
   * 端口：`8000:8000`（支持无状态多实例水平扩展，配合共享 `DOCKER_HOST` 调度独立沙盒执行机）。
   * 关键挂载：`/var/run/docker.sock:/var/run/docker.sock`；`depends_on` 强依赖 `sandbox-builder`、`postgres`（`service_healthy`）与 `redis`（`service_healthy`）。
   * 环境变量：`NODE_ENV`、`LLM_API_KEY`、`LLM_BASE_URL`、`GITHUB_TOKEN`、`DATABASE_URL`、`REDIS_URL`、`SANDBOX_IMAGE=codepilot-sandbox:latest`、`SANDBOX_RUNTIME`（开发默认 `runc`，Linux 生产强制 `runsc`）。
5. **`frontend` (基于 `packages/frontend/Dockerfile`)**：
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
* **`GET /api/sessions/:id/stream`**：建立 SSE 长连接，支持 Query 或 Header 传入 `Last-Event-ID` 通过 Redis Streams 实现断线增量补发，并由服务端每 `10–15s` 发送 `:ping` 心跳注释防止沙盒静默执行期间反向代理/ALB 超时断连。
* **`POST /api/sessions/:id/approvals/:approvalId`**：人工审批回调接口（支持多副本无状态路由）。在 PostgreSQL 中原子抢占 `PENDING -> APPROVE | REJECT`（重复提交返回 `409 Conflict`）；若原沙盒已因闲置销毁，自动拉起新沙盒并从 PG `BYTEA` 快照还原 `/workspace`；`APPROVE` 按数据库存证的精确 `toolName + toolArgs` 确定性执行该高危工具并续跑 Pi Agent；`REJECT` 将拒绝原因写入上下文并自动唤醒 Pi Agent 进入修正轮次。
  * Body: `{ decision: "APPROVE" | "REJECT", reason?: string }`
  * Response: `{ success: true, status: "RUNNING" }`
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
4. **内存级文件读写、Diff 提取与工作区快照**：全部路径使用 `path.posix` 规范化；通过 `tar-stream` 封装 `putArchive`（写入文件）和 `getArchive`（读取文件与导出工作区 tar 快照，限制 ≤ 20MB 存入 PostgreSQL `BYTEA`，用于跨 15 分钟容器销毁窗口恢复 `/workspace`）。每次 `write` 或 `edit` 工具执行前先读取旧文件内容，执行后读取新文件内容，自动发射 `file_diff` 事件。
5. **三级超时与死循环熔断**：单条命令 `30s` 强制超时；闲置超过 `15min` 自动销毁；Agent 单次任务连续单测失败超过 `5` 轮自动触发熔断挂起，防止死循环烧 Token。

### 7.2 Pi Extensions 定制规范
1. **`sandbox-ext.ts`**：覆盖注册内置 `bash`、`read`、`write`、`edit` 工具，将所有代码修改与单测执行路由至当前会话绑定的 `HardenedDockerSandbox` 实例。
2. **`security-ext.ts`**：在工具执行前进行规则扫描。命中高危特征（如 `rm -rf`、修改 `.git` 目录、`git push`、或调用 GitHub MCP 发起创建 PR / 合并分支操作）时，**绝不在进程内存 `await Promise`**，而是导出 `/workspace` tar 快照存入 PostgreSQL `BYTEA`、将 `approvals (status = 'PENDING', tool_call_id, tool_args)` 与 `sessions (status = 'WAITING_APPROVAL')` 落库，向 Redis Stream 发射 `approval_required` 与 `done` 事件，并通过 Pi SDK `ToolCallEventResult` 返回 `{ block: true, terminate: true }` 立即结束当前 Run、释放会话锁与进程内存；待用户任意时刻审批后再由任意后端副本恢复续跑。

### 7.3 多实例存储与 SSE 推流规范
1. **双库启动 Fail-Fast 门禁**：PostgreSQL（`pg`）与 Redis（`ioredis`）在全环境均为强依赖；启动阶段连通性或健康检查失败时必须立即输出告警并抛出致命错误中止进程，严禁静默降级至本地内存。
2. **每实例固定 2 条 Redis 连接的 SSE 推流模型**（详见 [docs/sse-and-redis-architecture.md](file:///d:/Projects/codepilot/docs/sse-and-redis-architecture.md)）：
   * **连接 1（共享非阻塞命令连接）**：负责 `XADD codepilot:session:<id>:stream MAXLEN ~ 500 * ...`、非阻塞 `XREAD`、`SET ... PX ... NX` 与 Lua 原子锁释放，绝不执行阻塞命令（`XREAD BLOCK`）。
   * **连接 2（共享精准订阅连接）**：按活跃 SSE 连接动态执行精确频道 `SUBSCRIBE codepilot:live:<sessionId>`（Redis Cluster 下切换为 `SSUBSCRIBE`），SSE 断开立即 `UNSUBSCRIBE`；严禁使用 `PSUBSCRIBE *` 通配符避免多副本广播风暴。
   * **无回查实时分发 + Stream 补漏**：99.9% 正常路径下订阅端校验 `eventId === lastSentEventId + 1` 后直接推送，零 Redis 回查；仅当客户端带 `Last-Event-ID` 建连或检测到序号跳号时，通过非阻塞 `XREAD` 从 Redis Stream 补齐缺口。
