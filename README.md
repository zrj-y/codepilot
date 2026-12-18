# CodePilot

**云端自主编码 Agent 与安全隔离沙盒全栈平台（Autonomous Coding Agent & Hardened Sandbox Platform）**

CodePilot 是一个基于 **[Pi Agent Harness](https://github.com/earendil-works/pi)** 定制的**无状态多副本 Coding Agent 全栈研发平台**，聚焦安全可控的自主编码闭环：

> **需求解析 → 隔离沙盒编码 → 单测自动 Debug 循环 → Monaco 实时 Diff 审查 → 持久化高危审批 → GitHub PR 交付**

https://github.com/user-attachments/assets/04037883-3521-4751-b9dc-948b105f83c5

---

## 核心功能与特性

* **自主编码与单测闭环**：支持基于初始文件或 GitHub 仓库创建研发会话，Agent 在隔离环境内完成代码读写、终端执行与单测迭代验证；内置连续单测失败熔断机制，防止死循环并支持人工指导后恢复或中止。
* **安全隔离沙盒（DooD + gVisor）**：零外部云沙盒 SDK 依赖，基于 Docker 兄弟容器隔离；兼容本地开发与生产独立执行机（`DOCKER_HOST` + mTLS），支持生产环境 gVisor (`runsc`) 强校验门禁、Cgroups 资源封顶（CPU/内存/PID）、非 root 彻底断网执行、纯内存 Tar 流文件传输、工作区快照持久化及闲置容器自动回收与冷恢复。
* **持久化人工审批（Human-in-the-Loop）**：自动拦截高危命令与远程写操作（如破坏性删除、`.git` 修改、`git push`、GitHub PR/合并等），将审批状态与工作区快照落库后立即释放运行资源；支持任意时间跨副本恢复，批准后按存证参数确定性执行，拒绝后携带理由驱动 Agent 修正。
* **树状上下文与多模型接入**：基于 Pi Agent Harness 维护持久化树状会话上下文，支持分支管理、自动摘要压缩（Compaction）、工具输出截断与 Prompt Caching 友好前缀；原生兼容 Anthropic、OpenAI 及自定义 OpenAI-compatible 模型网关。
* **GitHub MCP 代码托管集成**：代码执行严格限制在断网沙盒内，仓库读取与 PR 创建通过宿主侧 GitHub MCP 代理完成，实现执行环境与外网权限的清晰隔离。
* **无状态多副本与高可靠 SSE**：后端副本无状态水平扩展，PostgreSQL 负责会话、任务、沙盒与快照持久化，Redis 负责分布式锁、Streams 事件滑窗与精准频道 Pub/Sub 跨副本实时推流；支持 `Last-Event-ID` 断线重连补发、心跳保活与慢客户端背压保护（详见 [docs/sse-and-redis-architecture.md](docs/sse-and-redis-architecture.md)）。
* **云端双栏 IDE 工作台**：Next.js 15 + React 19 构建暗色研发工作台，提供可调分栏布局、流式对话与思考链折叠、工具调用时间线、Monaco 左右并排 Code Diff 对比、实时终端面板、审批/熔断交互卡片及页面刷新自动恢复。
* **运维可观测与测试保障**：内置启动阶段 Fail-Fast 依赖门禁、`/health` 并发健康探测、`/metrics` Prometheus 指标暴露、优雅停机排空，以及基于 PGlite 真实数据库语义的全栈自动化测试（14 个测试套件 / 150 个用例）。

---

## 系统架构

```mermaid
flowchart TD
    UI["Frontend Workbench<br/>(Next.js 15 · React 19 · Monaco Diff · SSE)"] --> LB["Load Balancer / Reverse Proxy"]
    LB -->|"REST API & SSE"| B1["Backend Replica 1<br/>(Fastify · Pi SDK · Stateless Runtime)"]
    LB -->|"Stateless Routing"| B2["Backend Replica 2<br/>(Fastify · Pi SDK · Stateless Runtime)"]

    B1 <-->|"Streams · Exact Pub/Sub · Distributed Lock"| Redis["Redis 7"]
    B2 <-->|"Streams · Exact Pub/Sub · Distributed Lock"| Redis

    B1 <-->|"Sessions · Tasks · Context Tree · Snapshots"| PG["PostgreSQL 16"]
    B2 <-->|"Sessions · Tasks · Context Tree · Snapshots"| PG

    B1 -->|"DOCKER_HOST (Sock / Pipe / mTLS)"| Docker["Docker Engine + gVisor (runsc)"]
    B2 -->|"DOCKER_HOST (Sock / Pipe / mTLS)"| Docker
    Docker --> S1["Sandbox Container 1<br/>(Offline · Resource Capped)"]
    Docker --> S2["Sandbox Container 2<br/>(Offline · Resource Capped)"]

    B1 -.->|"Host-side MCP (Approval-Gated)"| GitHub["GitHub MCP Server"]
    B2 -.->|"Host-side MCP (Approval-Gated)"| GitHub
```

---

## 技术栈

| 架构领域 | 核心选型 | 说明 |
| :--- | :--- | :--- |
| **前端工作台** | Next.js 15 (App Router) + React 19 + Tailwind CSS + Lucide | 暗色 IDE 双栏工作台，支持拖拽分栏与刷新恢复 |
| **代码 Diff 视图** | `@monaco-editor/react` | 沙盒文件修改前后左右并排 Diff 与源码浏览 |
| **后端网关与编排** | Node.js 22 + Fastify 5 + TypeScript | REST / SSE 网关、背压治理与 `/metrics` 指标暴露 |
| **Agent 核心引擎** | `@earendil-works/pi-coding-agent` (Headless SDK) | 推理循环、树状上下文管理与扩展生命周期钩子 |
| **代码托管集成** | `@modelcontextprotocol/sdk` | 宿主侧 GitHub MCP 客户端，支持读取仓库与创建 PR |
| **隔离执行沙盒** | `dockerode` + `tar-stream` + gVisor (`runsc`) | DooD 兄弟容器隔离、资源限额与内存 Tar 流文件传输 |
| **存储与分布式协同** | PostgreSQL 16 (`pg` + Drizzle ORM) + Redis 7 (`ioredis` + `redlock-universal`) | PG 持久化状态机 + Redis Streams / 精准 PubSub / 分布式锁 |
| **可观测性与测试** | `prom-client` + Vitest + `@electric-sql/pglite` | Prometheus 运行指标 + 全栈 14 个测试套件（150 个用例） |

---

## Monorepo 目录结构

```text
codepilot/
├── README.md
├── SPEC.md                                     # 平台开发规格书
├── docs/
│   ├── sse-and-redis-architecture.md           # Redis 机制与多实例 SSE 架构选型文档
│   ├── tool-crash-recovery-and-durable-research.md  # 多工具调用中断、崩溃恢复与开源 Durable 方案调研
│   └── event-sourcing-and-state-architecture.md     # Event Sourcing 与 Agent 状态存储架构调研（含 Pi SDK 集成分析）
├── .env.example                                # 环境变量配置模板
├── docker-compose.yml                          # 一键编排 (sandbox-builder + postgres + redis + backend + frontend)
├── deploy/
│   └── Dockerfile.sandbox                      # 离线沙盒镜像 (Node 20 + Python 3.11 + pytest + vitest + git + rg)
└── packages/
    ├── backend/                                # Node.js + Fastify + Pi SDK 无状态后端服务
    │   ├── Dockerfile
    │   └── src/
    │       ├── index.ts                        # 服务启动入口、Fail-Fast 门禁、健康探测与优雅停机
    │       ├── server.ts                       # Fastify REST API、SSE 网关与 /metrics
    │       ├── session-manager.ts              # 会话生命周期编排与锁调度门面
    │       ├── turn-executor.ts                # Agent Turn 执行与审批恢复编排
    │       ├── task-coordinator.ts             # PostgreSQL 跨表状态事务协调层
    │       ├── context-manager.ts              # 树状会话上下文持久化、裁剪与截断管理
    │       ├── pi-agent-runner.ts              # Pi Headless SDK 运行时集成
    │       ├── session-errors.ts               # 领域异常与 HTTP 状态码映射
    │       ├── sandbox/
    │       │   ├── docker-sandbox.ts           # HardenedDockerSandbox（DooD / gVisor / Tar 流 / 快照）
    │       │   ├── sandbox-manager.ts          # 无状态沙盒生命周期管理与回收
    │       │   └── sandbox-reaper.ts           # 后台闲置沙盒定期清理调度器
    │       ├── extensions/
    │       │   ├── sandbox-ext.ts              # Pi 扩展：沙盒工具路由、Diff 提取与单测熔断器
    │       │   ├── security-ext.ts             # Pi 扩展：高危操作规则扫描与审批拦截
    │       │   └── github-mcp.ts               # GitHub MCP 客户端与工具扩展
    │       └── storage/
    │           ├── db.ts / schema.ts           # Drizzle PG Schema 与数据库连接
    │           ├── redis.ts                    # 双连接 Redis 客户端管理
    │           ├── event-cache.ts              # Redis Streams 滑窗缓存与精准 Pub/Sub
    │           ├── session-lock.ts             # 自动续期分布式会话锁
    │           └── repositories/               # 7 个单表 Drizzle Repository
    └── frontend/                               # Next.js 15 + React 19 云端研发工作台
        ├── Dockerfile
        └── src/
            ├── app/page.tsx                    # 可调双栏工作台主界面与刷新恢复
            ├── components/
            │   ├── ChatStream.tsx              # 对话流、思考链折叠、工具时间线、审批与熔断卡片
            │   ├── CodeDiffViewer.tsx          # Monaco Editor 并排 Code Diff 与文件树
            │   └── TerminalPanel.tsx           # 实时滚动沙盒终端面板
            ├── hooks/
            │   └── useAgentStream.ts           # SSE 断线重连、Last-Event-ID 补发与事件状态 Hook
            └── lib/
                ├── api.ts                      # 强类型 REST / SSE 客户端
                └── types.ts                    # 前后端共享协议类型定义
```

---

## 快速开始

### 前置条件
* **Node.js >= 20**（推荐 Node 22）与 **pnpm >= 9**
* **Docker Engine**（本地开发使用 Docker Desktop；Linux 生产环境需安装 gVisor `runsc`）
* 可用的 LLM API Key（兼容 Anthropic / OpenAI 或自定义 OpenAI-compatible `LLM_BASE_URL`）

### 方式一：Docker Compose 一键启动（推荐）

```bash
# 1. 复制环境变量模板并填写 LLM_API_KEY（以及可选的 GITHUB_TOKEN）
cp .env.example .env

# 2. 构建沙盒镜像并一键拉起 PostgreSQL + Redis + Backend + Frontend
docker compose up --build
```

启动完成后访问：
* 前端研发工作台：`http://127.0.0.1:3000`
* 后端健康检查：`http://127.0.0.1:8000/health`
* Prometheus 指标：`http://127.0.0.1:8000/metrics`

### 方式二：本地开发与测试

```bash
# 1. 安装 Monorepo 依赖
pnpm install

# 2. 构建本地离线沙盒镜像 codepilot-sandbox:latest
pnpm sandbox:build

# 3. 启动依赖的 PostgreSQL 16 与 Redis 7
docker compose up -d postgres redis

# 4. 配置 .env 并并行启动前后端开发服务
cp .env.example .env
pnpm dev
```

### 测试与构建

后端测试基于 **`@electric-sql/pglite`** 在内存中运行真实 PostgreSQL 语义，无需预启外部数据库：

```bash
pnpm test       # 运行全仓单元测试（Backend + Frontend）
pnpm typecheck  # 全仓 TypeScript 严格类型检查
pnpm build      # 生产构建
```

---

## 核心 API 与 SSE 协议

### REST API

| 方法与路径 | 说明 |
| :--- | :--- |
| `GET /health` | 并发探活 PostgreSQL 与 Redis（停机期间返回 `503`） |
| `GET /metrics` | 暴露 Prometheus 指标（活跃 SSE 连接数、集群活跃沙盒数等） |
| `POST /api/sessions` | 创建会话（支持初始文件字典或 GitHub 仓库 URL）并启动隔离沙盒 |
| `GET /api/sessions` | 列出最近会话（支持 `?limit=N`） |
| `GET /api/sessions/:id` | 获取会话详情（沙盒状态、消息历史、任务与待处理审批/熔断节点） |
| `DELETE /api/sessions/:id` | 销毁会话、中止运行中任务并清理关联沙盒与事件缓存 |
| `POST /api/sessions/:id/messages` | 发送编码任务指令（`202 Accepted`），异步驱动 Agent 执行 |
| `GET /api/sessions/:id/stream` | 建立 SSE 长连接，支持 `Last-Event-ID` 断点续传与心跳保活 |
| `POST /api/sessions/:id/approvals/:approvalId` | 提交高危操作审批决策（`APPROVE` / `REJECT`） |
| `POST /api/sessions/:id/circuit-breakers/:nodeId` | 处理单测失败熔断节点（`RESUME` / `ABORT`） |
| `GET /api/sessions/:id/files` | 只读获取工作区文件（支持活跃容器与快照读取） |

### SSE 多路复用事件信封

每条 SSE 事件遵循统一信封格式（`id: <eventId>` / `event: <type>` / `data: <json>`）：

```json
{
  "eventId": 1042,
  "sessionId": "sess_abc123",
  "timestamp": 1796870000000,
  "type": "thought_delta | text_delta | tool_start | tool_result | terminal_chunk | file_diff | approval_required | session_error | done",
  "payload": {}
}
```

---

## 环境变量说明

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | 运行环境；设为 `production` 时默认启用 `runsc` 并激活安全门禁 |
| `HOST` / `PORT` | `0.0.0.0` / `8000` | 后端监听地址与端口 |
| `DATABASE_URL` | `postgres://codepilot:codepilot@localhost:5432/codepilot` | PostgreSQL 16 连接串（强依赖） |
| `REDIS_URL` | `redis://localhost:6379` | Redis 7 连接串（强依赖） |
| `LLM_API_KEY` | - | 大模型 API Key |
| `LLM_BASE_URL` | - | 可选：自定义 OpenAI-compatible 网关地址 |
| `LLM_MODEL` | - | 可选：指定模型（如 `anthropic/claude-sonnet-4-20250514`、`gpt-4o` 等） |
| `GITHUB_TOKEN` | - | 可选：GitHub PAT，供宿主侧 GitHub MCP 读取仓库与创建 PR |
| `SANDBOX_IMAGE` | `codepilot-sandbox:latest` | 沙盒容器镜像名 |
| `SANDBOX_RUNTIME` | 开发 `runc` / 生产 `runsc` | Docker 运行时；Linux 生产环境推荐使用 gVisor (`runsc`) |
| `DOCKER_HOST` | 自动探测本机管道/Socket | 可选：远程沙盒执行机地址（配合 `DOCKER_CERT_PATH` / `DOCKER_TLS_VERIFY=1` 开启 mTLS） |
| `CORS_ORIGIN` | `*` | 允许的前端 Origin（逗号分隔列表或 `*`） |
| `SSE_HEARTBEAT_MS` | `15000` | SSE 心跳帧发送间隔（ms） |
| `SANDBOX_IDLE_TIMEOUT_MS` | `900000` (15m) | 沙盒闲置回收阈值（ms） |
| `SANDBOX_REAPER_INTERVAL_MS` / `SANDBOX_REAPER_JITTER_MS` | `60000` / `5000` | 后台回收器周期与随机抖动（ms） |
| `SHUTDOWN_TIMEOUT_MS` | `30000` | 收到 `SIGINT`/`SIGTERM` 后的优雅停机超时（ms） |
| `NEXT_PUBLIC_API_URL` | `http://localhost:8000` | 前端访问后端的 API 基地址 |

---

## 设计文档

* **[SPEC.md](SPEC.md)**：平台开发规格书与模块工程规范
* **[docs/sse-and-redis-architecture.md](docs/sse-and-redis-architecture.md)**：Redis 底层机制、多实例 SSE 架构选型与开源 Agent 实践调研
