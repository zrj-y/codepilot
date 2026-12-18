<div align="center">

# CodePilot

**Production-Grade Autonomous Coding Agent & Hardened Sandbox Platform**

[简体中文](./README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/zrj-y/codepilot?style=social)](https://github.com/zrj-y/codepilot/stargazers)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Next.js](https://img.shields.io/badge/Next.js-15-000000?logo=next.js&logoColor=white)](https://nextjs.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![Docker + gVisor](https://img.shields.io/badge/Sandbox-Docker%20%2B%20gVisor-2496ED?logo=docker&logoColor=white)](https://gvisor.dev/)

<p>
  A <strong>stateless, multi-replica Coding Agent platform</strong> built on <strong><a href="https://github.com/earendil-works/pi">Pi Agent Harness</a></strong>.<br/>
  Closed-loop autonomous engineering: <strong>Task Analysis → Air-Gapped Sandbox Coding → Unit-Test Self-Healing → Monaco Live Diff → Durable Human Approval → GitHub PR Delivery</strong>.
</p>

[Quick Start](#-quick-start) · [Why CodePilot](#-why-codepilot) · [Architecture](#-system-architecture) · [Deep-Dive Docs](#-architecture--engineering-deep-dives) · [Community](#-community--contributing)

</div>

> ⭐ **If CodePilot helps you build production AI coding agents or study distributed agent architecture, please consider giving it a Star!**

---

## 🎬 Live Demo

https://github.com/user-attachments/assets/04037883-3521-4751-b9dc-948b105f83c5

---

## 🔥 Why CodePilot?

Most open-source coding agents are single-process scripts running commands directly on the host machine. CodePilot is engineered from day one as a **cloud-native, production-grade Coding Agent platform** (comparable in architecture to Devin / Codex Cloud):

| Dimension | Typical Agent Demos | CodePilot Production Architecture |
| :--- | :--- | :--- |
| **Execution Security** | Runs `exec()` directly on host; leaks secrets or corrupts files | **Docker DooD + gVisor (`runsc`) air-gapped sandboxes**, Cgroups resource caps, non-root execution, and **host-side GitHub MCP proxy** |
| **Scale & Streaming** | Stateful single process; loses live state on restart | **Stateless multi-replica backend** + PostgreSQL persistence + **Redis Streams / Exact Pub/Sub / Redlock** + SSE `Last-Event-ID` resumable streaming |
| **Human-in-the-Loop** | Blocks worker process waiting for input; dies on timeout/redeploy | **Durable Approvals**: intercepts dangerous commands & remote writes, persists approval + workspace snapshot, frees compute immediately, and resumes deterministically on any replica |
| **Crash Recovery** | Mid-turn crash leaves dangling `toolCall` without `toolResult` | **Per-tool persistence, abort cleanup, read-time repair, orphan task recovery**, plus a consecutive unit-test failure circuit breaker |
| **Context Governance** | Naive append-only prompt bloat with poor cache hit rate | **Pi Agent Harness** persistent tree-structured context, branching, automatic compaction, tool output truncation, and prompt-caching friendly prefixes |
| **Testing & Ops** | Minimal tests or brittle mocks | Fail-Fast dependency gates, `/health`, Prometheus `/metrics`, graceful shutdown draining, and **PGlite real-Postgres automated tests** (14 unit suites / 150+ cases + crash-recovery E2E) |

---

## ✨ Key Capabilities

* **Autonomous Coding & Unit-Test Loop**: Start sessions from initial files or a GitHub repository URL. The agent edits files, runs shell commands, and iterates on failing unit tests inside an isolated container, guarded by a consecutive-failure circuit breaker with human resume/abort controls.
* **Hardened Sandbox (DooD + gVisor)**: Zero external cloud sandbox SDK lock-in. Runs sibling containers via Docker Engine (`DOCKER_HOST` + mTLS ready) with production gVisor (`runsc`) enforcement, Cgroups CPU/RAM/PID limits, zero network access, in-memory Tar stream file transfer, workspace snapshot persistence, and idle container reaping with cold recovery.
* **Durable Human-in-the-Loop Approvals**: Automatically intercepts destructive operations (e.g., dangerous deletions, `.git` tampering, `git push`, GitHub PR creation/merge). Persists state and snapshots to PostgreSQL, releases resources while waiting, executes deterministically with stored arguments upon approval, or feeds rejection reasons back to the agent.
* **Host-Side GitHub MCP Integration**: Keeps code execution 100% offline inside the sandbox while delegating repository reads and PR creation to an approval-gated host-side GitHub MCP proxy.
* **Cloud Split-Pane IDE Workbench**: Built with Next.js 15 and React 19, featuring resizable panes, streaming chat with collapsible thinking chains, tool execution timeline with latencies, side-by-side Monaco Code Diff viewer, live terminal output, approval/circuit-breaker action cards, and full refresh recovery.
* **Multi-Provider LLM Support**: Native support for Anthropic, OpenAI, and custom OpenAI-compatible gateways.

---

## 🏛️ System Architecture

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

## 📚 Architecture & Engineering Deep-Dives

Alongside the full-stack codebase, this repository includes four in-depth engineering and architecture design documents *(currently in Chinese)*:

| Document | Topics Covered |
| :--- | :--- |
| **[SPEC.md](./SPEC.md)** | Full platform specification, state machine transitions, and module contracts |
| **[SSE & Redis Multi-Replica Architecture](./docs/sse-and-redis-architecture.md)** | Quantitative comparison for 100k concurrent SSE connections, `ioredis` single-socket & `XREAD BLOCK` pitfalls, exact `SUBSCRIBE` vs `PSUBSCRIBE *`, durable approval state machine |
| **[Mid-Turn Tool Crash Recovery & Durable Execution](./docs/tool-crash-recovery-and-durable-research.md)** | Graceful `SIGTERM` vs hard `SIGKILL` crash analysis across multi-tool turns, benchmarking **Pi Durable, OpenCode, OpenHands, Cline, Claude Code, LangGraph + Temporal, and Restate** |
| **[Event Sourcing & Agent State Storage](./docs/event-sourcing-and-state-architecture.md)** | Multi-table CRUD sync pitfalls, append-only Event Sourcing trade-offs, and Pi SDK internal persistence semantics |

---

## 🛠️ Tech Stack

| Layer | Technology | Notes |
| :--- | :--- | :--- |
| **Frontend Workbench** | Next.js 15 (App Router) + React 19 + Tailwind CSS + Lucide | Dark split-pane IDE with resizable layout and refresh recovery |
| **Code Diff Viewer** | `@monaco-editor/react` | Side-by-side / inline sandbox file diff & file tree |
| **Backend Gateway** | Node.js 22 + Fastify 5 + TypeScript | Stateless REST / SSE gateway, backpressure protection, `/metrics` |
| **Agent Engine** | `@earendil-works/pi-coding-agent` (Headless SDK) | Reasoning loop, tree-structured context, lifecycle hooks |
| **GitHub Integration** | `@modelcontextprotocol/sdk` | Host-side GitHub MCP client for repo reads & PR creation |
| **Isolated Sandbox** | `dockerode` + `tar-stream` + gVisor (`runsc`) | DooD sibling containers, Cgroups limits, in-memory Tar transfer |
| **Storage & Coordination** | PostgreSQL 16 (`pg` + Drizzle ORM) + Redis 7 (`ioredis` + `redlock-universal`) | Durable state machine + Redis Streams / Exact PubSub / Redlock |
| **Observability & Testing** | `prom-client` + Vitest + `@electric-sql/pglite` | Prometheus metrics + 14 unit suites (150+ tests) + crash-recovery E2E |

---

## 🚀 Quick Start

### Prerequisites

* **Node.js >= 20** (Node 22 recommended) and **pnpm >= 9**
* **Docker Engine** (Docker Desktop for local dev; gVisor `runsc` recommended for Linux production)
* An LLM API Key (Anthropic, OpenAI, or any OpenAI-compatible `LLM_BASE_URL`)

### Option 1: Docker Compose (Recommended)

```bash
# 1. Clone the repository and configure your LLM_API_KEY (and optional GITHUB_TOKEN)
git clone https://github.com/zrj-y/codepilot.git
cd codepilot
cp .env.example .env

# 2. Build the sandbox image and start PostgreSQL + Redis + Backend + Frontend
docker compose up --build
```

Once running:
* Frontend Workbench: `http://127.0.0.1:3000`
* Backend Health Check: `http://127.0.0.1:8000/health`
* Prometheus Metrics: `http://127.0.0.1:8000/metrics`

### Option 2: Local Development

```bash
# 1. Install monorepo dependencies
pnpm install

# 2. Build the offline sandbox image (codepilot-sandbox:latest)
pnpm sandbox:build

# 3. Start PostgreSQL 16 and Redis 7
docker compose up -d postgres redis

# 4. Configure .env and start backend + frontend in dev mode
cp .env.example .env
pnpm dev
```

### Tests & Type Checking

Backend tests execute real PostgreSQL semantics in-memory via **`@electric-sql/pglite`** — no external database required:

```bash
pnpm test       # Run all unit tests (Backend + Frontend)
pnpm test:e2e   # Run crash-recovery end-to-end tests
pnpm typecheck  # Strict TypeScript check across the monorepo
pnpm build      # Production build
```

---

## 📂 Monorepo Structure

<details>
<summary>Expand full directory tree</summary>

```text
codepilot/
├── README.md                                   # Chinese README
├── README.en.md                                # English README
├── LICENSE                                     # MIT License
├── SPEC.md                                     # Platform engineering specification
├── docs/
│   ├── sse-and-redis-architecture.md           # Redis internals & multi-replica SSE design
│   ├── tool-crash-recovery-and-durable-research.md  # Mid-turn crash recovery & durable execution research
│   └── event-sourcing-and-state-architecture.md     # Event Sourcing & agent state storage analysis
├── .env.example                                # Environment variable template
├── docker-compose.yml                          # Full-stack compose (sandbox-builder + postgres + redis + backend + frontend)
├── deploy/
│   └── Dockerfile.sandbox                      # Offline sandbox image (Node 20 + Python 3.11 + pytest + vitest + git + rg)
└── packages/
    ├── backend/                                # Stateless Node.js + Fastify + Pi SDK backend
    │   ├── Dockerfile
    │   ├── e2e/
    │   │   └── tool-crash-recovery.e2e.test.ts # Crash-recovery E2E test suite
    │   └── src/
    │       ├── index.ts                        # Boot entry, Fail-Fast checks, /health & graceful shutdown
    │       ├── server.ts                       # Fastify REST API, SSE gateway & /metrics
    │       ├── session-manager.ts              # Session lifecycle orchestration & lock facade
    │       ├── turn-executor.ts                # Agent turn execution & approval recovery
    │       ├── task-coordinator.ts             # Transactional PostgreSQL state coordinator
    │       ├── context-manager.ts              # Tree-structured context persistence & compaction
    │       ├── pi-agent-runner.ts              # Pi Headless SDK integration
    │       ├── session-errors.ts               # Domain errors & HTTP status mapping
    │       ├── sandbox/
    │       │   ├── docker-sandbox.ts           # HardenedDockerSandbox (DooD / gVisor / Tar stream / snapshots)
    │       │   ├── sandbox-manager.ts          # Stateless sandbox lifecycle & recovery
    │       │   └── sandbox-reaper.ts           # Background idle container reaper
    │       ├── extensions/
    │       │   ├── sandbox-ext.ts              # Sandbox tool routing, diff extraction & test circuit breaker
    │       │   ├── security-ext.ts             # Dangerous command scanner & approval interceptor
    │       │   └── github-mcp.ts               # Host-side GitHub MCP client extension
    │       └── storage/
    │           ├── db.ts / schema.ts           # Drizzle PostgreSQL schema & connection
    │           ├── redis.ts                    # Dual-connection Redis manager
    │           ├── event-cache.ts              # Redis Streams sliding cache & exact Pub/Sub
    │           ├── session-lock.ts             # Auto-renewing distributed session lock
    │           └── repositories/               # Drizzle table repositories
    └── frontend/                               # Next.js 15 + React 19 Cloud IDE Workbench
        ├── Dockerfile
        └── src/
            ├── app/page.tsx                    # Resizable split-pane workbench & refresh recovery
            ├── components/
            │   ├── ChatStream.tsx              # Streaming chat, thinking chain, tool timeline, approval & circuit-breaker cards
            │   ├── CodeDiffViewer.tsx          # Monaco Editor side-by-side Code Diff & file tree
            │   └── TerminalPanel.tsx           # Live scrolling sandbox terminal
            ├── hooks/
            │   └── useAgentStream.ts           # SSE reconnect, Last-Event-ID replay & state hook
            └── lib/
                ├── api.ts                      # Strongly typed REST / SSE client
                └── types.ts                    # Shared protocol types
```

</details>

---

## 🔌 API Reference & Configuration

<details>
<summary>Expand REST API & SSE Multiplexed Protocol</summary>

### REST API

| Method & Path | Description |
| :--- | :--- |
| `GET /health` | Concurrent PostgreSQL & Redis readiness probe (returns `503` during shutdown) |
| `GET /metrics` | Prometheus metrics (active SSE streams, cluster sandboxes, etc.) |
| `POST /api/sessions` | Create a session (initial files map or GitHub repo URL) and start a sandbox |
| `GET /api/sessions` | List recent sessions (`?limit=N`) |
| `GET /api/sessions/:id` | Get session details (sandbox state, messages, tasks, pending approvals/circuit breakers) |
| `DELETE /api/sessions/:id` | Destroy session, abort running tasks, clean up sandbox & event cache |
| `POST /api/sessions/:id/messages` | Dispatch a coding instruction (`202 Accepted`) asynchronously |
| `GET /api/sessions/:id/stream` | Open SSE stream with `Last-Event-ID` replay and heartbeat keepalive |
| `POST /api/sessions/:id/approvals/:approvalId` | Submit approval decision (`APPROVE` / `REJECT`) |
| `POST /api/sessions/:id/circuit-breakers/:nodeId` | Resolve unit-test circuit breaker (`RESUME` / `ABORT`) |
| `GET /api/sessions/:id/files` | Read workspace files from active container or persisted snapshot |

### SSE Event Envelope

Every SSE event uses a unified envelope (`id: <eventId>` / `event: <type>` / `data: <json>`):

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
<summary>Expand Environment Variables</summary>

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | Runtime mode; `production` enables `runsc` and enforces security gates |
| `HOST` / `PORT` | `0.0.0.0` / `8000` | Backend bind host and port |
| `DATABASE_URL` | `postgres://codepilot:codepilot@localhost:5432/codepilot` | PostgreSQL 16 connection string (required) |
| `REDIS_URL` | `redis://localhost:6379` | Redis 7 connection string (required) |
| `LLM_API_KEY` | - | LLM provider API key |
| `LLM_BASE_URL` | - | Optional custom OpenAI-compatible gateway URL |
| `LLM_MODEL` | - | Optional model identifier (e.g., `anthropic/claude-sonnet-4-20250514`, `gpt-4o`) |
| `GITHUB_TOKEN` | - | Optional GitHub PAT for host-side GitHub MCP repo reads & PR creation |
| `SANDBOX_IMAGE` | `codepilot-sandbox:latest` | Docker image name for sandboxes |
| `SANDBOX_RUNTIME` | `runc` (dev) / `runsc` (prod) | Docker runtime; gVisor (`runsc`) recommended in Linux production |
| `DOCKER_HOST` | Auto-detected local socket/pipe | Optional remote Docker daemon URL (with `DOCKER_CERT_PATH` & `DOCKER_TLS_VERIFY=1` for mTLS) |
| `CORS_ORIGIN` | `*` | Allowed frontend origins (comma-separated or `*`) |
| `SSE_HEARTBEAT_MS` | `15000` | SSE heartbeat interval (ms) |
| `SANDBOX_IDLE_TIMEOUT_MS` | `900000` (15m) | Idle sandbox reclamation timeout (ms) |
| `SANDBOX_REAPER_INTERVAL_MS` / `SANDBOX_REAPER_JITTER_MS` | `60000` / `5000` | Background reaper interval and jitter (ms) |
| `SHUTDOWN_TIMEOUT_MS` | `30000` | Graceful shutdown draining timeout on `SIGINT`/`SIGTERM` (ms) |
| `NEXT_PUBLIC_API_URL` | `http://localhost:8000` | Backend API base URL for the Next.js frontend |

</details>

---

## 🗺️ Roadmap

- [x] Stateless multi-replica backend (PostgreSQL + Redis Streams / Exact Pub/Sub / Redlock)
- [x] Docker DooD + gVisor air-gapped sandboxes, in-memory Tar streaming & cold snapshot recovery
- [x] Durable Human-in-the-Loop approvals & unit-test failure circuit breaker
- [x] Host-side GitHub MCP proxy & split-pane Monaco Diff IDE workbench
- [x] Per-tool persistence, abort cleanup, read-time repair & crash-recovery E2E tests
- [ ] Kubernetes / Firecracker sandbox backend adapters
- [ ] Multi-user authentication (OAuth / RBAC) & tenant quotas
- [ ] Multi-agent orchestration (Planner / Coder / Reviewer)

---

## 💬 Community & Contributing

Contributions, issues, and architecture discussions are warmly welcome!

* Found a bug or have a feature proposal? Open an [Issue](https://github.com/zrj-y/codepilot/issues).
* Want to contribute code or docs? Fork the repo and submit a Pull Request.
* Interested in in-depth architecture walkthroughs? **Star & Watch** this repository to follow upcoming deep-dive posts and releases.

---

## 📈 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=zrj-y/codepilot&type=Date)](https://star-history.com/#zrj-y/codepilot&Date)

---

## 📄 License

Distributed under the [MIT License](./LICENSE).
