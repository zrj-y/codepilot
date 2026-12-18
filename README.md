<div align="center">

# CodePilot

**生产级云端自主编码 Agent 与安全隔离沙盒全栈平台**
*Production-Grade Autonomous Coding Agent & Hardened Sandbox Platform*

**简体中文** | [English](./README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/zrj-y/codepilot?style=social)](https://github.com/zrj-y/codepilot/stargazers)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-15-000000?logo=next.js&logoColor=white)](https://nextjs.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![Docker + gVisor](https://img.shields.io/badge/Sandbox-Docker%20%2B%20gVisor-2496ED?logo=docker&logoColor=white)](https://gvisor.dev/)

<p>
  基于 <strong><a href="https://github.com/earendil-works/pi">Pi Agent Harness</a></strong> 打造的<strong>无状态多副本 Coding Agent 全栈平台</strong><br/>
  覆盖从 <strong>需求解析 → 断网沙盒编码 → 单测自愈循环 → Monaco Diff 审查 → 持久化高危审批 → GitHub PR 交付</strong> 的完整工程闭环
</p>

[快速开始](#-快速开始) · [核心差异](#-为什么是-codepilot) · [系统架构](#-系统架构) · [深度架构文档](#-深度架构设计与调研文档) · [学习交流](#-学习交流与实战拆解)

</div>

> ⭐ **如果这个项目对你的 AI Agent 工程化实践、系统架构学习或技术面试有启发，欢迎点一颗免费的 Star 支持持续迭代！**

---

## 🎬 运行效果演示

https://github.com/user-attachments/assets/04037883-3521-4751-b9dc-948b105f83c5

---

## 🔥 为什么是 CodePilot？

市面上大多数开源 Agent 项目停留在“单进程脚本 + 宿主机直接执行命令”的 Demo 阶段，难以经受生产环境的安全、高并发与故障恢复考验。CodePilot 从第一天起就按**云端生产级 Coding Agent（对标 Devin / Codex Cloud 底层架构）**标准设计：

| 工程维度 | 常见开源 Agent Demo | CodePilot 生产级架构 |
| :--- | :--- | :--- |
| **执行安全隔离** | 宿主机直接 `exec()`，容易删库或泄露环境变量 | **Docker DooD + gVisor (`runsc`) 彻底断网沙盒** + Cgroups 资源封顶 + 宿主机 **GitHub MCP 代理**隔离外网权限 |
| **水平扩展与推流** | 单进程内存保存状态，重启即丢，无法多实例部署 | **无状态多副本后端** + PostgreSQL 状态持久化 + **Redis Streams 滑窗 / 精准 Pub/Sub / Redlock** + SSE `Last-Event-ID` 断点续传 |
| **高危人机协同** | 阻塞进程等待用户输入，超时或切实例直接中断 | **持久化 Human-in-the-Loop**：拦截高危命令与远程写操作，审批状态与工作区快照落库后立即释放计算资源，支持任意时间跨副本确定性恢复 |
| **崩溃与容错恢复** | 工具中途崩溃造成 `toolCall` / `toolResult` 悬空死锁 | **工具级细粒度持久化 + 读取自愈修复 + 孤儿任务回收** + 连续单测失败熔断器，杜绝死循环烧 Token |
| **上下文治理** | 历史消息无脑全量拼接，迅速爆窗且缓存命中率低 | 基于 **Pi Agent Harness** 维护持久化树状上下文，支持分支管理、自动摘要压缩（Compaction）与 Prompt Caching 友好前缀 |
| **测试与可观测性** | 缺少测试或纯手写 Mock | 启动期 Fail-Fast 门禁 + `/health` + Prometheus `/metrics` + **PGlite 真实 PG 语义全栈自动化测试**（14 个单元测试套件 / 150+ 用例 + 崩溃恢复 E2E） |

---

## ✨ 核心功能与特性

* **自主编码与单测自愈闭环**：支持基于初始文件或 GitHub 仓库 URL 创建研发会话，Agent 在隔离容器内自主读写代码、运行终端与执行单测迭代修复；内置连续单测失败熔断机制，支持人工介入指导后恢复或中止。
* **安全隔离沙盒（DooD + gVisor）**：零外部云沙盒 SDK 依赖，基于 Docker 兄弟容器隔离；兼容本地开发与生产独立执行机（`DOCKER_HOST` + mTLS），生产环境默认开启 gVisor (`runsc`) 强校验门禁、非 root 彻底断网执行、纯内存 Tar 流文件传输、工作区快照持久化与闲置容器自动回收/冷恢复。
* **持久化高危审批（Human-in-the-Loop）**：规则引擎自动拦截破坏性删除、`.git` 篡改、`git push`、GitHub PR 创建/合并等高危动作；落库挂起并释放资源，批准后按存证参数确定性执行，拒绝后携带人工理由驱动 Agent 自动修正。
* **宿主侧 GitHub MCP 集成**：执行环境保持 100% 断网，仓库读取与 PR 提交严格通过宿主机侧 GitHub MCP 代理并经过审批门禁，彻底隔离代码执行面与凭证外网面。
* **云端双栏 IDE 工作台**：Next.js 15 + React 19 构建暗色研发工作台，支持拖拽分栏、流式对话与思考链折叠、工具耗时时间线、Monaco 左右并排 Code Diff、实时终端面板、审批/熔断交互卡片以及页面刷新无缝恢复。
* **多模型网关兼容**：原生支持 Anthropic、OpenAI 以及任意自定义 OpenAI-compatible 模型网关。

---

## 🏛️ 系统架构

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

## 📚 深度架构设计与调研文档

除了完整可运行源码，仓库内沉淀了 4 份硬核架构设计与工业界方案对比文档，推荐配合代码一起精读：

| 文档 | 核心议题 |
| :--- | :--- |
| **[SPEC.md](./SPEC.md)** | 平台完整开发规格书、状态机流转与各模块工程规范 |
| **[多实例 SSE 与 Redis 架构选型](./docs/sse-and-redis-architecture.md)** | 十万级并发 SSE 三大方案定量算账、`ioredis` 单连接与 `XREAD BLOCK` 踩坑、精准 `SUBSCRIBE` vs `PSUBSCRIBE *`、持久审批状态机 |
| **[多工具调用中断与崩溃恢复调研](./docs/tool-crash-recovery-and-durable-research.md)** | 单轮多工具中途 `SIGTERM` / `SIGKILL` 故障分析，横向对比 **Pi Durable / OpenCode / OpenHands / Cline / Claude Code / LangGraph + Temporal / Restate** |
| **[Event Sourcing 与 Agent 状态存储架构](./docs/event-sourcing-and-state-architecture.md)** | 多表 CRUD 状态机的“多事实源”陷阱、Event Sourcing 事件溯源演进对比与 Pi SDK 内部落盘机制深度剖析 |

---

## 🛠️ 技术栈

| 架构领域 | 核心选型 | 说明 |
| :--- | :--- | :--- |
| **前端工作台** | Next.js 15 (App Router) + React 19 + Tailwind CSS + Lucide | 暗色 IDE 双栏工作台，支持拖拽分栏与刷新恢复 |
| **代码 Diff 视图** | `@monaco-editor/react` | 沙盒文件修改前后左右并排 Diff 与源码浏览 |
| **后端网关与编排** | Node.js 22 + Fastify 5 + TypeScript | REST / SSE 网关、背压治理与 `/metrics` 指标暴露 |
| **Agent 核心引擎** | `@earendil-works/pi-coding-agent` (Headless SDK) | 推理循环、树状上下文管理与扩展生命周期钩子 |
| **代码托管集成** | `@modelcontextprotocol/sdk` | 宿主侧 GitHub MCP 客户端，支持读取仓库与创建 PR |
| **隔离执行沙盒** | `dockerode` + `tar-stream` + gVisor (`runsc`) | DooD 兄弟容器隔离、资源限额与内存 Tar 流文件传输 |
| **存储与分布式协同** | PostgreSQL 16 (`pg` + Drizzle ORM) + Redis 7 (`ioredis` + `redlock-universal`) | PG 持久化状态机 + Redis Streams / 精准 PubSub / 分布式锁 |
| **可观测性与测试** | `prom-client` + Vitest + `@electric-sql/pglite` | Prometheus 指标 + 14 个单元测试套件（150+ 用例）+ 崩溃恢复 E2E |

---

## 🚀 快速开始

### 前置条件

* **Node.js >= 20**（推荐 Node 22）与 **pnpm >= 9**
* **Docker Engine**（本地开发使用 Docker Desktop；Linux 生产环境需安装 gVisor `runsc`）
* 可用的 LLM API Key（兼容 Anthropic / OpenAI 或自定义 OpenAI-compatible `LLM_BASE_URL`）

### 方式一：Docker Compose 一键启动（推荐）

```bash
# 1. 克隆仓库并复制环境变量模板，填写 LLM_API_KEY（以及可选的 GITHUB_TOKEN）
git clone https://github.com/zrj-y/codepilot.git
cd codepilot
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

### 运行全栈测试与构建

后端测试基于 **`@electric-sql/pglite`** 在内存中运行真实 PostgreSQL 语义，无需预启外部数据库：

```bash
pnpm test       # 运行全仓单元测试（Backend + Frontend）
pnpm test:e2e   # 运行崩溃恢复端到端测试
pnpm typecheck  # 全仓 TypeScript 严格类型检查
pnpm build      # 生产构建
```

---

## 📂 Monorepo 目录结构

<details>
<summary>点击展开完整目录树（Backend / Frontend / Sandbox / Extensions / Storage）</summary>

```text
codepilot/
├── README.md                                   # 中文文档
├── README.en.md                                # English Documentation
├── LICENSE                                     # MIT 开源协议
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
    │   ├── e2e/
    │   │   └── tool-crash-recovery.e2e.test.ts # 中途工具崩溃恢复 E2E 测试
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
    │           └── repositories/               # 单表 Drizzle Repositories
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

</details>

---

## 🔌 核心 API 与环境变量

<details>
<summary>点击展开 REST API 与 SSE 多路复用协议</summary>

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

</details>

<details>
<summary>点击展开完整环境变量说明</summary>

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

</details>

---

## 🗺️ Roadmap

- [x] 无状态多副本架构（PostgreSQL + Redis Streams / 精准 Pub/Sub / Redlock）
- [x] Docker DooD + gVisor 离线隔离沙盒、纯内存 Tar 流与闲置快照冷恢复
- [x] 持久化 Human-in-the-Loop 高危操作审批与单测连续失败熔断器
- [x] 宿主侧 GitHub MCP 集成与双栏 Monaco Diff IDE 工作台
- [x] 工具级持久化、中止清理、读取自愈修复与崩溃恢复 E2E 验证
- [ ] Kubernetes / Firecracker 沙盒执行后端适配
- [ ] 多用户认证（OAuth / RBAC）与租户级配额隔离
- [ ] 多 Agent 协同（Planner / Coder / Reviewer 分工编排）

---

## 💬 学习交流与实战拆解

CodePilot 的全部源码与架构调研文档均以 MIT 协议开源，欢迎直接 Fork、二次开发与提 PR。

如果你希望更系统地吃透这套架构背后的**设计取舍、踩坑复盘与实战落地细节**（例如：为什么放弃传统框架自建沙盒编排、十万级 SSE 推流如何防广播风暴、工具崩溃一致性如何处理，以及如何把这套工程能力用于求职面试与生产落地）：

* **问题反馈与架构讨论**：欢迎在 [GitHub Issues](https://github.com/zrj-y/codepilot/issues) 留言，点赞高的问题我会优先整理成深度图文 / 视频拆解。
* **系统化架构拆解专栏 & 技术交流群**：正在整理中（包含从 0 到 1 逐模块手敲教程、架构选型笔记与高频面试深挖解析）。**先点个 Star / Watch 占坑**，上线后会第一时间在此处更新入口！

<!--
后续上线小册/课程或交流群后，取消下方注释并替换为你的真实链接或二维码图片路径：
* **《从 0 到 1 打造生产级云端 Coding Agent》实战专栏**：[点击订阅](https://your-course-link)
* **开发者交流群**：扫描下方二维码备注 `CodePilot` 加入
-->

---

## 📈 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=zrj-y/codepilot&type=Date)](https://star-history.com/#zrj-y/codepilot&Date)

---

## 📄 License

本项目基于 [MIT License](./LICENSE) 开源。欢迎商用、学习与二次开发，保留原版权声明即可。
