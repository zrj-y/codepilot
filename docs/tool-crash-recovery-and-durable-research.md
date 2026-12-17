# 多工具调用中断与崩溃恢复：CodePilot 现状分析与主流开源方案调研

本文档系统整理了针对**“单轮多工具调用中途进程重启（例如 LLM 返回 `[edit, WebSearch]`，刚执行完 `edit` 就重启）”**这一典型故障场景的深度分析，涵盖 CodePilot 当前实现机制、跨存储双写一致性本质、**Pi Durable / OpenCode / OpenHands / Cline / Claude Code / LangGraph + Temporal / Restate** 等开源方案的核心实现与代码定位，以及面向 CodePilot 的分阶段演进建议。

---

## 一、CodePilot 当前实现分析

### 1. 运行时前提与落盘时机

> 注：CodePilot 通过 `noTools: 'builtin'` 屏蔽了宿主内置工具，当前实际注册的工具为沙盒工具（`bash`、`read`、`write`、`edit`）和可选的 GitHub MCP 工具（`mcp__github__*`），并未注册 `WebSearch`（见 `packages/backend/src/pi-agent-runner.ts`）。下文以 `WebSearch` 代表**同一轮 LLM 返回的第二个工具**来分析通用行为。

在刚执行完 `edit` 时，各层状态如下：

1. **Pi 会话上下文仅在内存中，按 `turn_end` 原子刷入 PostgreSQL**：
   - `ContextManager.hydratePiSession()` 创建的是纯内存实例 `PiSessionManager.inMemory(...)`（见 `packages/backend/src/context-manager.ts`）。
   - LLM 吐完带多个 `toolCall` 的 `assistant` 消息时，Pi SDK 虽然会在 `message_end` 阶段把它追加到内存 `piSessionManager`，但**向 PostgreSQL `session_context_entries` 持久化（`syncDelta()`）仅有两个钩子**：
     - 首次请求 LLM 前的 `pi.on('context')`（`eagerPromptSyncExtension`，仅预写本轮 `user prompt`，见 `packages/backend/src/pi-agent-runner.ts`）；
     - 本轮全部工具执行结束后的 `pi.on('turn_end')` / `pi.on('session_compact')`（见 `packages/backend/src/context-manager.ts`）；以及整个 turn 最终提交（`commitTurnCompleted` / `commitTurnWaiting` / `commitTurnFailed`）。
   - **单个工具执行完成不会单独写 PostgreSQL checkpoint，也不会导出 `workspace_snapshots`**。
2. **批量工具默认并行执行**：
   - `@earendil-works/pi-agent-core` 默认 `toolExecution = "parallel"`，且内置 `edit` 未声明 `executionMode: "sequential"`。同一条 `assistant` 中的多个 `toolCall` 会先依次执行 `prepareToolCall`，再通过 `Promise.all` 并行执行，等全部 settle 后才统一把每个 `toolResult` 追加进内存并触发 `turn_end`。
3. **外部副作用已即时发生**：
   - `edit` 通过 `sandbox.writeFile()` 直接写入运行中的 Docker 沙箱容器 `/workspace`（见 `packages/backend/src/extensions/sandbox-ext.ts`）；Docker 容器独立于 Node 后端进程，重启不会导致文件修改回滚。
   - 流式增量（`thought_delta`、`text_delta`、`tool_start`、`file_diff`、`tool_result`）已实时写入 Redis Streams（窗口 500 条、TTL 24h）并推送给前端 SSE，但仅用于前端展示，不作为 LLM 上下文回放源。

---

### 2. 情况一：优雅重启（`SIGINT` / `SIGTERM`，30 秒内完成退出）

1. **信号捕获与排空**：`packages/backend/src/index.ts` 收到退出信号后先 `app.close()` 断开 SSE，再调用 `sessionManager.shutdown()`（`packages/backend/src/session-manager.ts`），触发活跃会话的 `AbortController.abort()` 并等待后台任务退出（超时上限 `SHUTDOWN_TIMEOUT_MS = 30s`）。
2. **第二个工具中止并补齐配对 `toolResult`**：
   - `ctx.signal` 触发 `session.abort()`。
   - 在 Pi `agent-loop` 中：若 `WebSearch` 尚未开始，`signal.aborted` 会跳过执行并合成一条 `isError: true`、内容为 `"Operation aborted"` 的 `toolResult`；若正在执行，则收到已中止的 `AbortSignal` 并在抛错后转为错误 `toolResult`。因此 `assistant` 的两个 `toolCall` 均保留了完整配对的 `toolResult`。
   - 中间 `turn_end` checkpoint 因 `ctx.signal.aborted` 被跳过，下一轮模型请求立刻以 `aborted` 结束，`pi-agent-runner` 返回 `{ outcome: 'failed', errorMessage: 'Agent run was aborted.', piDelta }`。
3. **原子提交失败与资源保留**：
   - `TurnExecutor.failTurn()` 调用 `taskCoordinator.commitTurnFailed()`（`packages/backend/src/turn-executor.ts`、`packages/backend/src/task-coordinator.ts`）：原子将 `AGENT_TURN` 与 `task` 标为 `FAILED`、释放 `sessions.active_task_id`，并**将 `piDelta`（含 `assistant`、`edit` 结果、`WebSearch` 中止结果）写入 PG `session_context_entries`**。
   - 向 Redis Stream 发送 `session_error` 与 `done(status: 'FAILED')`，释放 Redis 分布式锁；Docker 容器保持 `ACTIVE` 不销毁（`SandboxManager.shutdown()` 不清理运行中容器）。
   - 注意：`failTurn` 不会导出 `workspace_snapshots`；只要容器存活文件仍在，但若容器后续意外彻底丢失，PG 快照不含此次 `edit`。
4. **重启后效果**：上下文与容器磁盘状态**一致**，下一轮 LLM 能清楚看到“`edit` 已成功、`WebSearch` 因 abort 未执行”。

*(若第二个工具不响应 `AbortSignal` 导致停机超时 30 秒，进程会强制 `process.exit(1)`，退化为下文的“硬崩溃”。)*

---

### 3. 情况二：硬崩溃 / 强杀重启（`SIGKILL` / OOM / 断电）

1. **崩溃瞬间的割裂状态**：
   - 进程直接死亡，内存 `piSessionManager` 中的本轮 `assistant(edit + WebSearch)` 与 `toolResult(edit)` **全部丢失**。
   - **PostgreSQL `session_context_entries`**：仅保留请求 LLM 前预写的本轮 `user prompt`（以及更早已经完成 `turn_end` 的历史子轮次），**没有本轮 `assistant` 与 `edit` 记录**。
   - **PostgreSQL `messages`**：仅在 `agentRunner()` 完全返回后的 `commitTurnCompleted` / `commitTurnWaiting` 中写入 `assistant` 展示消息，因此同样**没有本轮 `assistant`**。
   - **PostgreSQL `sessions` / `tasks` / `task_nodes`**：卡在 `RUNNING`（成为**孤儿 `RUNNING` 任务**，`sessions.active_task_id` 仍被占用）。
   - **Docker 容器**：保持 `ACTIVE`，**`edit` 改过的文件已真实留在 `/workspace` 中**（即使容器退出变成 `stopped`，下次 `SandboxManager.ensureForSession()` 也会先 `exportWorkspaceSnapshotById()` 抢救 `/workspace` 再替换容器，见 `packages/backend/src/sandbox/sandbox-manager.ts`）。
   - **Redis**：会话分布式锁停止续租，将在 `DEFAULT_LOCK_TTL_MS = 30s` 后自动过期（`packages/backend/src/storage/session-lock.ts`）；Redis Stream 留有崩溃前已发事件，但无 `done`。
2. **重启后的恢复方式（惰性清理，不自动续跑）**：
   - 后端启动流程（`packages/backend/src/index.ts`）**不会**主动扫描并续跑孤儿 `RUNNING` 任务。
   - 锁过期前的 30 秒内，用户发新消息会因抢锁失败收到 `409 SessionBusyError`。
   - 锁过期后，用户再调用 `sendMessage()`（`packages/backend/src/session-manager.ts`）抢到独占 Redis 锁并检测到 `active_task_id` 占用时，自动触发 `taskCoordinator.recoverOrphanedRunningTask()`（`packages/backend/src/task-coordinator.ts`）：将孤儿 `RUNNING` task/node 标为 `FAILED` 并释放 `active_task_id`（绝不触碰 `WAITING` 审批/熔断任务），随后立即开启新一轮。
3. **优缺点权衡**：
   - **优点**：避免在 PG 中留下“有 `toolCall` 缺 `toolResult`”的悬空记录，**不会触发 Anthropic/OpenAI 400 校验死锁**。
   - **缺点**：产生**上下文与磁盘状态漂移**——容器磁盘已包含 `edit` 改动，但 LLM 上下文对此一无所知，且不会自动继续执行 `WebSearch`。

---

### 4. 两种重启方式对比与时序

| 维度 | 优雅重启（`SIGTERM`/`SIGINT` 且 30s 内退出） | 硬崩溃 / 强杀（`SIGKILL`/OOM/超时强退） |
| :--- | :--- | :--- |
| `WebSearch` 是否继续执行 | 否，中止并记为 `Operation aborted` | 否，随进程消失 |
| `edit` 的文件改动 | 保留在 Docker 容器中（不回滚） | 保留在 Docker 容器中（不回滚） |
| PG 任务状态 | 立即 `FAILED`，释放 `active_task_id` | 卡在孤儿 `RUNNING`，等锁过期（≤30s）后下次发消息惰性标为 `FAILED` |
| PG 上下文记录 | 完整记录 `assistant` + `edit` 结果 + `WebSearch` 中止结果 | 仅有请求前的 `user prompt`，丢失本轮 `assistant` 与 `edit` 记录 |
| 上下文与磁盘一致性 | **一致** | **漂移**（磁盘已改，模型上下文不知情），但不触发 `toolCall`/`toolResult` 缺失 400 报错 |

```mermaid
sequenceDiagram
    participant LLM as "LLM Provider"
    participant Runner as "CodePilot Backend (Pi inMemory)"
    participant Docker as "Docker Sandbox (/workspace)"
    participant PG as "PostgreSQL"

    Runner->>PG: context 钩子：预写 user prompt
    Runner->>LLM: 发送上下文
    LLM-->>Runner: 返回 assistant [toolCall(edit), toolCall(WebSearch)]
    Note over Runner: assistant 仅写入内存 piSessionManager
    Runner->>Docker: 执行 edit（修改文件）
    Docker-->>Runner: edit 成功落盘

    alt 优雅重启 (SIGTERM/SIGINT)
        Runner->>Runner: session.abort() 中止 WebSearch 并补 Operation aborted
        Runner->>PG: commitTurnFailed() 原子写入 piDelta + 标 FAILED
    else 硬崩溃 (SIGKILL/OOM)
        Note over Runner: 进程瞬间死亡，内存 assistant & edit 结果全部丢失
        Note over Docker: /workspace 保留 edit 修改（未回滚）
        Note over PG: 停留在孤儿 RUNNING，仅含 user prompt（无 assistant）
    end
```

---

## 二、本质剖析：跨存储双写问题（Dual-Write Problem）

即便把持久化粒度从 `turn_end` 细化到**“每个工具执行完立刻落库”**，依然无法把“改容器磁盘 / 调外部 API”和“写数据库 `toolResult`”放进同一个 ACID 事务：

```text
Step 1: 写意图（WAL: edit pending）       ──► 数据库提交
Step 2: 执行 edit（修改容器文件系统）     ──► Docker 磁盘已生效
   ⚡  <── 进程在此处 SIGKILL 或写库失败
Step 3: 写 toolResult（edit completed）  ──► 数据库未提交
```

针对这个理论上无法用单事务消灭的 ⚡ 窗口，分布式系统与 Agent 工程主要有 **4 条闭环路径**：

1. **写前记快照 + 崩溃后确定性对账（Reconcile）或回滚（Undo）**（最适合 `edit` / `write`）
   - **内容 Hash 对账**：Step 1 落盘意图时同时记录写入前 `beforeHash` 和预期写后 `afterHash`（CodePilot 的 `writeWithDiff` 本就先读了 `originalContent`）。重启发现 `edit` 停在 `pending`，只需读取容器文件计算 `currentHash`：等于 `afterHash` 则确认 Step 2 已成功并补写 `toolResult`；等于 `beforeHash` 则确认未生效，可安全重试或标错。
   - **Pre-image / Shadow Git 回滚**：类似数据库 Undo Log，重启遇到未提交的 `pending` 工具时，按写入前快照把文件树回滚到一致点。
2. **确定性幂等键重放（Idempotency Key）**（适合外部写 API，如 GitHub PR、支付、发消息）
   - 将 `sessionId + turnId + toolCallId` 作为幂等键先写 WAL，崩溃恢复后携带同一幂等键重放，由下游服务端去重并返回上次结果（Temporal / Restate 标准做法）。
3. **单一事实来源（同库事务）**
   - 将工作区文件树托管在数据库/对象存储中，在同一 PG 事务内原子更新 `tree_version` 指针与 `toolResult`，容器仅同步已提交版本。对 `edit`/`write` 可行，但难以拦截任意 `bash` 命令写入。
4. **将“隐性漂移”转化为“显性未知”，交给 LLM 语义自愈**（通用副作用的工程天花板）
   - 对于任意 `bash` 命令或不可逆外部调用，既无法 Undo 也无法幂等重放。正确做法是**写前落盘意图 + 崩溃后绝不静默丢弃、也不盲目重跑**，而是显式告知模型“该工具在记录结果前中断，副作用可能已部分生效”，由模型在下一轮通过 `read` / `git diff` 自行核对现场。

---

## 三、主流开源项目与 Durable 框架调研

### 1. Pi Durable（`@earendil-works/pi-durable`）与 `@earendil-works/pi-ai` 内置兜底

与 CodePilot 使用的 `@earendil-works/pi-coding-agent` 同属 Earendil 生态，专为崩溃安全 Agent 设计：

- **任务级 WAL（Effect Sandwich）**：将单次 LLM 调用与单个工具调用拆成独立 Durable Task。在工具 `execute()` 执行**前**先把参数与 replay 策略写入存储（SQLite / JSONL / Cloudflare Durable Objects）；每个工具完成后立即落盘结果。
- **`replay` 策略控制重启行为**：
  - `replay: "safe"`（只读/幂等工具，如 `WebSearch`、`read`）：重启后自动重新执行并接续任务；
  - `replay: "never"`（默认，有副作用工具，如 `edit`、`bash`）：绝不自动重跑，而是向会话写入显式中断结果（如 `Tool <name> was interrupted and may have partially run`），让模型下一轮自主核对与收敛。
- **底层 `@earendil-works/pi-ai` 悬空 `toolCall` 自动补齐**：
  - CodePilot 已安装的依赖包 `@earendil-works/pi-ai` 在 `dist/api/transform-messages.js` 中已经实现了第二遍扫描兜底：发请求前若发现 `assistant` 中的 `toolCall` 缺少对应的 `toolResult`，会自动插入一条 `isError: true, content: "No result provided"` 的合成 `toolResult`，防止下游模型接口报 400。

---

### 2. OpenCode（`anomalyco/opencode`，原 `sst/opencode`）

#### 核心机制
1. **SQLite 逐 `ToolPart` 状态机落盘**：LLM 发起 `tool-call` 时创建 `pending`/`running` 状态的 `ToolPart`；每个工具结束收到 `tool-result`/`tool-error` 即调用 `Session.updatePart()` 单独更新为 `completed`/`error`。
2. **硬崩溃“读时修复”（不自动重跑）**：若硬崩溃导致某些 `ToolPart` 留在 SQLite 里处于 `pending` 或 `running`，下次组装模型请求时由序列化层动态映射为 `output-error`（`"[Tool execution was interrupted]"`），既保留前面已 `completed` 的 `edit`，又防止 400 校验报错。
3. **独立 Shadow Git 快照回滚**：在 `~/.local/share/opencode/snapshot/` 维护隐藏 Git 仓库，每步前后 `git add .` + `git write-tree` 生成快照并记录为 `PatchPart`，支持 `/undo` / `/redo` 按步回滚磁盘文件。

#### 核心代码位置

| 职责 | 仓库路径 | 核心逻辑 |
| :--- | :--- | :--- |
| **工具状态流转与逐个落库** | `packages/opencode/src/session/processor.ts` | 监听流式事件 `tool-call` / `tool-result` / `tool-error`，通过 `Session.updatePart()` 将 `toolcalls[toolCallId]` 更新为 `running` → `completed` / `error`；流中止时清理未终态工具。 |
| **硬崩溃兜底（合成中断结果）** | `packages/opencode/src/session/message-v2.ts` | `toModelMessages()`（约 740–790 行）：遇到 `part.state.status === "pending" \|\| part.state.status === "running"` 时动态转为 `state: "output-error"`、`errorText: "[Tool execution was interrupted]"`。 |
| **会话主循环** | `packages/opencode/src/session/prompt.ts` | 每轮迭代从数据库重新加载消息历史并驱动下一轮调用。 |
| **Shadow Git 快照引擎** | `packages/opencode/src/snapshot/index.ts` | `Snapshot.track()`、`PatchPart` 生成、`revert()` / `restore()`（`git read-tree` + `git checkout-index`）。 |

#### 已知边界
- `edit` 改完文件与 `Session.updatePart(completed)` **不在同一事务内**。若在中间崩溃，DB 中该工具停在 `running`，虽然 `toModelMessages()` 能保证下次请求不报 400，但社区曾出现过重启后 UI 仍因残留 `running` 记录卡在 Thinking 的问题。

---

### 3. OpenHands（`OpenHands/software-agent-sdk` & 经典版 `OpenHands/OpenHands`）

#### 核心机制
1. **Append-Only EventLog 逐事件持久化**：每个工具调用（`ActionEvent`）和结果（`ObservationEvent`）都是独立不可变事件，通过 `FileStore` 加文件锁同步落盘为独立 JSON 文件（`event-{idx:05d}-{event_id}.json`），状态元数据自动保存在 `base_state.json`。
2. **重启扫描 `unmatched actions` 自动补跑**：在 V1 SDK 架构中，每次 `step()` / `_astep()` 开始前倒序扫描事件流，找出没有匹配 `ObservationEvent` / `UserRejectObservation` / `AgentErrorEvent` 的 `ActionEvent`，直接补执行这些 `pending_actions`（若 `edit` 已落盘 `ObservationEvent`，则只补跑 `WebSearch`）。
3. **LLM 消息组装严格配对**：通过 `tool_call_id` 映射表把线性事件流组装成合规的 `tool_call` / `tool_result` 消息对。

#### 核心代码位置

| 版本 | 职责 | 仓库路径 | 核心逻辑 |
| :--- | :--- | :--- | :--- |
| **V1 SDK** | 逐事件持久化 | `openhands-sdk/openhands/sdk/conversation/event_store.py` | `EventLog` 类，基于 `FileStore`（`openhands.sdk.io`）加锁追加写入 `event-{idx:05d}-{event_id}.json`。 |
| **V1 SDK** | 扫描未闭合动作 | `openhands-sdk/openhands/sdk/conversation/state.py` | `ConversationState.get_unmatched_actions(events)` 倒序扫描事件流，找出缺 `ObservationEvent` / `UserRejectObservation` / `AgentErrorEvent` 的悬空 `ActionEvent`。 |
| **V1 SDK** | 补执行未完成工具 | `openhands-sdk/openhands/sdk/agent/agent.py` | `step()` / `_astep()` 开头查 `pending_actions`，非空时直接调用 `self._aexecute_actions(...)` 补跑。 |
| **经典版** | 事件总线持久化 | `openhands/events/stream.py` | `EventStream.add_event()` 先同步写 `FileStore`，再异步派发给订阅者。 |
| **经典版** | 主循环控制 | `openhands/controller/agent_controller.py` | `AgentController` 驱动 OODA 循环与状态恢复。 |
| **经典版** | 消息配对转换 | `openhands/memory/conversation_memory.py` | `ConversationMemory.process_events()` 通过 `pending_tool_call_action_messages` 与 `tool_call_id_to_message` 维护严格配对。 |

#### 已知边界
- **写 `ActionEvent` → 执行 `edit` 改文件 → 写 `ObservationEvent` 是三次独立 I/O（非单事务）**。若在 `edit` 写盘后、写 `ObservationEvent` 前崩溃，重启后 `get_unmatched_actions()` 会重跑 `edit`：对于精确文本替换型 `edit` 通常会因旧文本不匹配而报错提醒模型；但对于追加写入或非幂等 `bash` 命令，存在**重复执行副作用**的风险。

---

### 4. 其他主流项目与框架横向对比

| 项目 / 框架 | 持久化粒度 | 崩溃后未完成工具处理 | 文件状态漂移应对 | 双写窗口是否单事务 |
| :--- | :--- | :--- | :--- | :--- |
| **CodePilot（现状）** | 整轮 `turn_end` 落 PG | 丢弃整轮内存态，锁过期后惰性标 `FAILED` | 无自动回滚，靠容器保留文件（存在漂移） | 否（窗口 = 整轮耗时） |
| **OpenCode** | 逐 `ToolPart` 写 SQLite | 不重跑，发请求前动态转为 `interrupted` | 内置 Shadow Git `/undo` 回滚 | 否（窗口 = 毫秒级） |
| **OpenHands (V1)** | 逐 `Action`/`Observation` 写文件 | 查 `get_unmatched_actions()` 自动补跑 | 依赖容器环境与 Git | 否（窗口 = 毫秒级，可能重跑） |
| **Cline** | 逐消息落本地存储 | 中断后可恢复任务 | 内置隐藏 Shadow Git，支持 `Restore Files & Task` 联合回滚 | 否（靠联合回滚对齐） |
| **Claude Code** | 逐消息追加 `.jsonl` | History Sanitizer 补合成错误 `tool_result` | 依赖用户 Git / 手动恢复 | 否 |
| **Pi Durable** | 逐工具 Task WAL | `replay: "safe"` 重跑；`replay: "never"` 告知模型“可能已部分生效” | 显式暴露不确定性，交给模型核对 | 否（显式建模不确定性） |
| **LangGraph + Temporal / Restate** | 拆细到单工具 `@task` / Activity Journal | Journal 命中复用结果，未完成节点按策略重试 | 外部 API 靠 Idempotency Key + Saga 补偿 | 否（靠幂等键实现 Effectively-Once） |

---

### 5. 为什么主流 Coding Agent 普遍不强解“毫秒级双写窗口”？

1. **容错成本与金融系统完全不同**：代码仓库是可读、可 `git diff`、可回滚的状态机，而不是会直接资损的账本；只要会话不因悬空 `tool_use` 报 400 废掉，模型下一轮 `read` / `git status` 或用户 `/undo` 即可低成本自愈。
2. **故障窗口差 3~4 个数量级**：从“整轮多个工具跑完才落库（几十秒）”优化到“单个工具完即落库（几毫秒）”，已经消除了 99.9% 的现实崩溃漂移。
3. **高优先级痛点排序不同**：业界优先投入的始终是 **① 绝不让悬空 `tool_use` 报 400 卡死会话**、**② 不重复执行高危/不可逆副作用**、**③ 提供便捷的磁盘回滚（Shadow Git）**。

---

## 四、面向 CodePilot 的演进建议（按改动成本分级）

结合 CodePilot 现有的无状态多副本 + PostgreSQL + Docker 沙箱架构，推荐按以下三档逐步演进：

### 档位 1：轻量级改进（消除“已跑完工具整轮丢上下文”）
- **细化落盘粒度**：在 `pi-agent-runner.ts` 中将 `syncDelta()` 从仅在 `turn_end` 触发，下沉到 **`message_end`（或单个 `tool_execution_end`）即触发**（仍复用现有 `persistRunningContextDelta` 的 PostgreSQL `(active_task_id, current_node_id)` fencing 保护）。
- **恢复孤儿任务时闭合悬空 `toolCall`**：在 `TaskCoordinator.recoverOrphanedRunningTask()` 中（或借助 `ContextManager`）检查最后一条 `assistant` 是否存在未配对的 `toolCall`，显式追加合成错误 `toolResult`（例如 `"Tool execution interrupted by worker restart; workspace may contain partial changes."`），既对齐 OpenCode/Pi Durable 的语义提示，又避免只依赖底层静默补 `"No result provided"`。

### 档位 2：中量级改进（收口毫秒级双写窗口的磁盘漂移）
- **针对 `edit` / `write` 做确定性 Hash 对账（成本低、100% 精确）**：
  - `sandbox-ext.ts` 的 `writeWithDiff()` 在写盘前已经读取了 `originalContent`。若在写盘前把 `(path, beforeHash, afterHash)` 记入 WAL，重启遇到未完成的 `edit` 时比对容器当前文件 Hash，即可 100% 确定性判断“是否已生效”，决定补认成功还是回滚。
- **或引入容器内 Shadow Git / 复用 `workspace_snapshots` 回滚**：
  - 每轮开始前打轻量快照，在 `recoverOrphanedRunningTask()` 时提供“回滚工作区到上一个一致快照”的选项，彻底对齐磁盘与上下文（类 Cline/OpenCode）。

### 档位 3：完整 Durable 化（支持崩溃重启后自动续跑 `WebSearch`）
- 接入同源的 **`@earendil-works/pi-durable`**（或 Temporal / Restate）：
  - 为每个工具显式声明 `replay: "safe"`（如 `read`、`WebSearch`、只读 GitHub MCP）或 `replay: "never"`（如 `edit`、`write`、`bash`、写操作 MCP）；
  - 在后端增加启动/后台孤儿任务认领机制（替代当前“等用户发下一条消息才惰性标 `FAILED`”），使可安全重放的工具在进程重启后自动续跑完成。
