# Agent 状态存储架构调研：从多表 Workflow 状态机、Event Sourcing 到子 Turn 事务回滚（与 Pi SDK 集成分析）

本文档系统整理了 CodePilot 在引入细粒度工具状态持久化（`tool_calls`）后暴露出的**多表状态同步与多事实源问题**，深入调研了 **Event Sourcing（事件溯源）** 在 Agent 编排与工作流引擎中的应用思路，并结合 `@earendil-works/pi-coding-agent`（Pi SDK）的内部实现（`Promise.all` 批尾落盘、`entry.id` 与 `compaction.firstKeptEntryId`、`immediate` 路径跳过 `afterToolCall` 等），最终对比了 **5 种状态存储与崩溃一致性架构方案**，得出面向 CodePilot 离线沙箱模型的最优实践结论。

> 相关前置调研见：[docs/tool-crash-recovery-and-durable-research.md](./tool-crash-recovery-and-durable-research.md)

---

## 一、问题根源：多表 CRUD 状态机的“多事实源”陷阱

在传统 Workflow 引擎思维下，一个 Agent 会话的执行状态通常被拆散到多张可更新（`UPDATE`）的业务表中：

- `tasks`：任务状态（`RUNNING` / `WAITING` / `COMPLETED` / `FAILED` / `CANCELLED`）
- `task_nodes`：回合、审批（`APPROVAL`）、熔断（`CIRCUIT_BREAKER`）节点状态
- `session_context_entries`：Pi SDK 树状上下文条目（`assistant`、`toolResult`、`compaction` 等）
- `tool_calls`：单个工具细粒度状态（`pending` → `running` → `completed` / `error`）
- `messages`：前端展示消息

当业务分支越来越多（**正常完成、审批暂停、批准续跑、拒绝续跑、熔断取消、优雅中止、硬崩溃孤儿回收**），同一事实被同时写在多张表里，就会暴露典型的**同步漏收口**问题：

1. **审批工具被误覆写成 `interrupted`**：
   - 高危工具命中审批时，`tool_calls` 停在 `running`；
   - 用户批准并执行成功后，`recordApprovalOutcome()` 只更新了 `session_context_entries`（写入真实结果），没有同步收口 `tool_calls`；
   - 同一 `taskId` 后续结束触发按 `task_id` 清理未终态行（`markNonTerminalInterruptedByTask`）时，会把**已经批准并成功执行过的工具**覆写成 `status = 'error', interrupted = true`。
2. **取消路径遗留僵尸 `running`**：
   - `claimWaitingNode(mode = 'cancel')` 把任务标为 `CANCELLED` 后直接结束，若忘了同步清理 `tool_calls`，未终态行就会永久停留在 `running` / `pending`。

**本质原因**：多表 CRUD 要求每次状态流转都同时维护 `N` 份“当前结论”，复杂度是 **业务分支数 × 表数量**，只要有一条路径漏改其中一张表，数据就会互相打架。

---

## 二、Event Sourcing（事件溯源）的设计思路

### 1. 与传统 Workflow 多表思路的本质区别

- **传统 Workflow 多表（存“当前结论”）**：像记账只改账户余额，每发生一件事都要 `UPDATE` 多张表。
- **Event Sourcing（存“不可变事实流水”）**：像银行交易流水账本，**只追加（Append-Only `INSERT`），永远不 `UPDATE` 历史记录**；当前任务状态、待审批卡片、给 LLM 的消息全部由**纯函数折叠（Reducer / Projection）**从流水推导出来。

### 2. 用 CodePilot 审批场景直观对比

如果只有 **1 张不可变流水表 `session_events`**，整套“改代码 → 高危审批 → 批准执行 → 完成”流程在数据库里只是按顺序追加的 8 条事件：

```text
seq=1  user_message        { content: "改 app.ts 并 git push" }
seq=2  assistant_message   { toolCalls: [tc_edit, tc_push] }
seq=3  tool_finished       { toolCallId: tc_edit, ok: true, output: "Edited app.ts" }
seq=4  approval_requested  { approvalId: appr_1, toolCallId: tc_push, toolArgs: ... }
  ---（进程任意重启，流水表原封不动）---
seq=5  approval_decided    { approvalId: appr_1, toolCallId: tc_push, decision: "APPROVE" }
seq=6  tool_finished       { toolCallId: tc_push, ok: true, output: "pushed main" }
seq=7  assistant_message   { text: "已完成修改并推送。" }
seq=8  turn_completed      {}
```

- **写路径极简**：任何事件发生都只 `INSERT` 1 条记录，不可能出现“覆写历史”或“漏改另一张表”。
- **读路径统一派生**：
  - **查待审批**：存在 `approval_requested` 且后续无对应 `approval_decided` / `turn_cancelled`；
  - **构建 LLM 上下文**：遇到 `assistant_message` 中的 `toolCall` 后面没有 `tool_finished`，天然识别为中断并映射为 `"[Tool execution was interrupted]"`；
  - **前端消息列表**：直接过滤投影可见消息与 Diff/审批事件。

### 3. 工业界印证
Event Sourcing 并非与 Workflow 引擎对立——**工业界最稳的 Workflow 引擎底层普遍采用 Event Sourcing**：
- **Temporal / Cadence**：核心存储是不可变的 Workflow **Event History**，Worker 崩溃重启靠 Replay 事件流恢复状态；
- **OpenHands**：以 Append-Only 的 `EventLog`（`ActionEvent` / `ObservationEvent`）为唯一真相源；
- **Git**：不存目录最终状态表，只存不可变的 Commit / Tree 链。

### 4. 真实代价与标准配套解法
1. **跨会话列表查询**（如“分页查最近 50 个会话”或“查全库所有待审批会话”）：不能扫全表流水重放。标准做法是轻量 **CQRS**——在 `sessions` 主表保留 2~3 个热查询索引字段（`status`、`active_task_id`、`pending_approval_id`），在同事务中 `INSERT session_events + UPDATE sessions`（最多 2 张表）。
2. **长会话重放性能**：几百轮后从 `seq = 1` 重放会变慢，需结合 **Snapshot / Compaction**（从最近一次压缩点开始加载）。
3. **事件 Schema 向后兼容**：历史事件不可修改，增改字段时投影器必须兼容旧版本事件结构。

---

## 三、与 Pi SDK 深度集成的 4 个关键技术细节

### 1. 为什么原有的 `session_context_entries` 天然契合 Pi、零转换成本？

Pi SDK（`@earendil-works/pi-coding-agent`）定义的原生条目基类 `SessionEntryBase` 与子类型如下：

```ts
{
  type: "message" | "compaction" | "model_change" | "thinking_level_change" | "usage" | "custom" | "branch_summary" | "label" | "context_edit",
  id: string,
  parentId: string | null,
  timestamp: string,
  // + 各自专有字段（如 message / summary / firstKeptEntryId / ...）
}
```

而 CodePilot 现有的 `session_context_entries` 表直接将整条 Pi `SessionEntry` 对象原样塞入 `payload` JSONB：
- `entry_id` = `entry.id`
- `parent_entry_id` = `entry.parentId`
- `entry_type` = `entry.type`
- `payload` = **完整的 Pi `SessionEntry` JSON**

恢复上下文时只需 1 行透传：
```ts
const entries = activeRows.map((row) => structuredClone(row.payload) as unknown as FileEntry);
PiSessionManager.inMemory(normalizedCwd, { id: sessionId }, entries);
```

随后**构建发给 LLM 的最终上下文全部由 Pi SDK 内部流水线完成**（即使改用 `session_events`，只要把事件拼回 `FileEntry[]` 交给 `PiSessionManager.inMemory(...)`，下面 4 步依然 100% 复用 Pi 内置实现，无需重写上下文构建引擎、也无需修改 Pi 源码）：
1. **建树提取活跃分支**（`SessionManager._buildIndex()` / `getBranch()`）：按 `id` / `parentId` 索引，从叶节点向上回溯；
2. **应用压缩摘要与上下文编辑**（`SessionManager.buildSessionProjection()`）：按 `compaction.firstKeptEntryId` 裁剪老对话并拼入摘要；
3. **触发扩展 `context` 钩子**（`transformContext` → `pi.on('context')`）：每次发给 LLM 前的最后一道拦截器，可临时改写本次请求的 `messages` 而不修改持久化树（CodePilot 用来预写用户 prompt 及发请求前兜底修复悬空 `toolCall`）；
4. **厂商格式转换与协议兜底**（`convertToLlm()` → `pi-ai` 的 `transform-messages.js`）：过滤 `error`/`aborted` 残缺回复，翻译为 Anthropic / OpenAI 等 Provider 请求格式。

---

### 2. Pi 内部专有条目与“单表 vs 双表”的 `payload` 差异

在运行期间，**Pi SDK 内部代码**（`agent-session.js`）会自动往 `piSessionManager` 追加非消息类条目：`compaction`（带 `summary`、`firstKeptEntryId`）、`model_change`、`thinking_level_change`、`usage`、`custom`、`branch_summary`、`label`、`context_edit`。

- **若采用“单表方案（删掉 `session_context_entries`）”**：
  - `session_events` 是全库唯一载体，必须以 `pi_internal_entry` 完整保存 Pi 专有条目（否则重启会丢 `summary` / `firstKeptEntryId`），同时在 `tool_finished` 等事件里保存完整正文与工具输出。
- **若采用“双表方案（保留 `session_context_entries`）”**：
  - 可以做到**控制面与数据面彻底分离、零大文本冗余**：
    - `session_context_entries` 唯一存放所有大文本与参数（LLM 回复、`toolCall.arguments`、`toolResult` 输出、`compaction` 摘要等）；
    - `session_events` 极轻量，**不存 LLM 正文、不存工具返回值、不存参数、也不存完整 `compaction`**，只记流程事件与 `context_entry_id` 引用（如 `approval_requested { approvalId, assistantEntryId, toolCallId, ... }`，批准执行时直接 `findByEntryId(sessionId, assistantEntryId)` 精确查询不可变的 `assistant` 行取原始参数，避免被 `compaction` 活跃切片裁掉）。

#### 单表 `session_events` 表结构与 `payload` 示例（对比 `session_context_entries`）

```sql
CREATE TABLE session_events (
  seq              BIGSERIAL NOT NULL,   -- 会话内严格递增序号
  event_id         TEXT NOT NULL,        -- 唯一事件 ID（投影给 Pi 时复用为 entry.id）
  session_id       TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  task_id          TEXT,                 -- 归属任务 ID
  parent_entry_id  TEXT,                 -- 树状上下文父节点 ID（纯流程事件为 NULL）
  event_type       TEXT NOT NULL,        -- 事件类型
  payload          JSONB NOT NULL,       -- 多态业务载荷
  created_at       BIGINT NOT NULL,      -- 毫秒时间戳
  PRIMARY KEY (session_id, event_id)
);
CREATE INDEX idx_session_events_session_seq  ON session_events (session_id, seq);
CREATE INDEX idx_session_events_session_task ON session_events (session_id, task_id, seq);
```

```json
// session_context_entries.payload：强绑定 Pi 原生 SessionEntry 整包
{
  "type": "message",
  "id": "ent_abc123",
  "parentId": "ent_ast001",
  "timestamp": "2026-12-17T08:00:00.000Z",
  "message": {
    "role": "toolResult",
    "toolCallId": "tc_edit",
    "toolName": "edit",
    "content": [{ "type": "text", "text": "Successfully edited app.ts" }],
    "isError": false,
    "timestamp": 1797494400000
  }
}
```

```json
// 单表方案 session_events.payload (event_type = "tool_finished")
{
  "assistantEntryId": "ev_ast001",
  "toolCallId": "tc_edit",
  "toolName": "edit",
  "content": [{ "type": "text", "text": "Successfully edited app.ts" }],
  "details": null,
  "isError": false,
  "durationMs": 12
}
```

```json
// 单表方案 session_events.payload (event_type = "pi_internal_entry"，仅单表时需存整包；双表时仅存引用或不写)
{
  "entry": {
    "type": "compaction",
    "id": "ent_cmp01",
    "parentId": "ent_prev",
    "timestamp": "2026-12-17T08:05:00.000Z",
    "summary": "...",
    "firstKeptEntryId": "ent_keep1",
    "tokensBefore": 45000
  }
}
```

---

### 3. 树状恢复与 Pi `parallel` 模式的三大深水区边界

#### 边界 A：线性 `session_events` 如何恢复树状上下文？
树状结构在物理存储上本来就是线性 Append-Only + `(id, parent_id)`（包括 Pi 原生 `.jsonl` 和 Git）：
- 保持稳定的 `event_id` 和 `parent_entry_id` 即可无损重建树；配合 `branch_switched { leafEntryId }` 事件还能持久化“只切分支不发新消息”的叶指针移动；
- 在纯单表模型下，`approval_requested` 本身不是假 `toolResult`，审批恢复不再需要用 `branch()` 绕开 `WAITING_APPROVAL:` 占位符。

#### 边界 B：Pi `parallel` 模式下 `entry.id` 推迟分配引发的 `compaction` 断链坑
在 Pi SDK `parallel` 模式下（`agent-loop.js`），单工具完成会立刻触发 `tool_execution_end`，但 Pi 自己要等 `Promise.all` 全部结束才调 `piSessionManager.appendMessage(toolResult)` 并随机生成 `entry.id`（例如 `"pi_99"`）：
- **隐蔽的 ID 断链问题（单表、双表“跳过 `turn_end` 同步消息”都会遇到）**：
  - 若第 1 秒 `edit` 刚结束你就用自己生成的 `id = "my_01"` 提前写入数据库；
  - 第 15 秒 `Promise.all` 结束，Pi 在内存给 `toolResult(edit)` 分配了 `"pi_99"`；
  - 如果同一次运行内紧接着触发自动 `compaction`，Pi 写出来的 `compaction.firstKeptEntryId`（以及 `label`/`context_edit` 的 `targetId`）指向的会是 **`"pi_99"`**，而不是数据库里的 `"my_01"`！
  - **解法**：必须在内存维护一张运行期映射 `piIdMap.set("pi_99", "my_01")`（在 `message_end(toolResult)` 按 `toolCallId` 关联），存 `compaction` 等引用条目时改写其中的 ID；或者干脆切 **`sequential` 串行**（`edit` 结束瞬间 Pi 立刻分配 `"pi_99"`，直接用 `"pi_99"` 落库，彻底免除 ID 映射）。

#### 边界 C：双表模型下的“三选二”权衡（并发 vs 即时保住返回值 vs 零冗余）
当同时保留 `session_events` 与 `session_context_entries` 时，两张表同在 PostgreSQL 内，可用 `db.transaction(tx)` 保证严格原子一致，但受限于 Pi `parallel` 批尾才生成 `SessionEntry`，存在明确的三选二权衡：

| 双表落地方式 | 保留 `parallel` 并发 | `edit` 完立刻保住返回值 | 零冗余（事件表不存工具输出） | 核心特点 |
| :--- | :---: | :---: | :---: | :--- |
| **A. 改 `sequential` 串行** | ❌ | ✅ | ✅ | `edit` 完 Pi 立刻产出 `resultEntryId`，同事务原子写两张表，无 ID 映射、零冗余 |
| **B. `parallel` + 全部跑完一起写两表** | ✅ | ❌（退回整批漂移窗口） | ✅ | 简单但丧失“单工具完立刻防丢”能力 |
| **C. `parallel` + `tool_finished` 暂存输出** | ✅ | ✅ | ❌（工具输出存两份） | 避开 Pi `entry.id` 映射；需注意 4 点：手动截断 `immediate` 结果、过滤 `WAITING_APPROVAL:`、崩溃缺口跨表补齐（含中段）、审批同事务双写 |

#### 边界 D：`immediate` 结果跳过 `afterToolCall` 截断钩子（与表数量、串并行均无关）
在 Pi `agent-loop.js` 中，无论是 `executeToolCallsParallel` 还是 `executeToolCallsSequential`，被 `prepareToolCall` 直接拦下返回 `preparation.kind === "immediate"` 的结果（参数校验错、未知工具、安全拦截、`Operation aborted`）都会**直接跳过 `afterToolCall`（即跳过 `contextExt` 的 `tool_result` 截断钩子）**。因此只要监听 `tool_execution_end` 落库，无论单表还是双表都必须手动过一遍截断逻辑并过滤 `WAITING_APPROVAL:`。

---

## 四、面向 CodePilot 的 5 种状态架构方案全景对比

综合前面所有推演，特别结合 CodePilot 自身的架构特点，整理出 5 套完整方案：

### 方案 1（当前最契合 Pi + 最强一致性推荐）：按 `turn_end` 原子落盘 + 容器内 Shadow Git 子 Turn 回滚
> **为什么在 CodePilot 上这反而是综合最优解？**
> CodePilot 拥有两个绝大多数通用 Agent 没有的天然红利：
> 1. **Docker 沙箱彻底断网（`NetworkMode: 'none'`）**：容器内 `edit`、`write`、`bash` 的一切副作用 100% 关在 `/workspace` 文件系统内；
> 2. **宿主侧外部写操作全走人工审批门禁**：GitHub MCP 的写操作（PR、合并、推送等）本就被 `securityExt` 拦截，自动运行的普通子 turn 中只有只读 MCP + 离线本地文件修改。

- **核心做法（0 新表、不推翻 `tasks`/`task_nodes`，直接去掉 `tool_calls` 表）**：
  1. 在 `sessions`（或 `sandboxes`）增加 **1 个字段** `last_committed_tree_hash TEXT`；
  2. **粒度严格对齐单个 LLM 子 turn（`turn_end`）**，而不是整条用户消息（避免第 8 轮崩了白干前 7 轮）：
     - 每次 `turn_end`（以及 `commitTurnCompleted` / `commitTurnWaiting` / `recordApprovalOutcome`）将本子轮 `session_context_entries` 原子落库时，在容器内执行毫秒级 Shadow Git `git write-tree` 获取 40 字节 `treeHash`，在**同一个 PG 事务**里更新 `last_committed_tree_hash`；
  3. **硬崩溃 / 孤儿回收（`recoverOrphanedRunningTask`）或异常中止**：
     - 直接在容器内用 `git read-tree` + `git checkout-index` 把 `/workspace` 精确回滚到 `last_committed_tree_hash`；
     - 未落库的最后一个子 turn 连同磁盘修改一起回退，之前已完成的子 turn 全部保留。
- **优点**：
  - **真正的磁盘与上下文强一致（零漂移）**；
  - **0 张新表**，删掉 `tool_calls` 后彻底消灭审批覆写、取消漏收口等所有多表同步 Bug；
  - **100% 顺着 Pi SDK 原生设计走**：保留 `parallel` 并发、0 `entry.id` 映射、0 悬空 `toolCall` 400 报错、无需重构现有 `tasks` / `task_nodes`。
- **边界**：若未来引入**无审批的外部写工具**（如直接调外部写 API/写远端 DB），外部副作用无法靠 `/workspace` 快照回滚，需配合幂等键或继续走审批门禁。

---

### 方案 2：`sequential` 串行 + 砍掉 `tool_calls`（仅保留 `session_context_entries`）
- **核心做法**：将写工具或整条会话设为 Pi `sequential` 执行模式，每完成 1 个工具 Pi 立即写入 `piSessionManager`，在 `message_end` 调用现有 `syncDelta()` 刷入 `session_context_entries`；硬崩溃后 `hydratePiSession` 缺哪个 `toolResult` 直接补 `"[Tool execution was interrupted]"`。
- **优点**：0 张新表、0 多表同步、单容器串行改文件避免竞态、零 `entry.id` 映射。
- **缺点**：放弃同轮多工具并行；磁盘仍保留“写盘后落库前几毫秒”的极窄双写窗口。

---

### 方案 3：`tool_calls` 降级为“用完即删的运行期临时 WAL”（保留并发）
- **核心做法**：`tool_calls` 不再作为长期历史表，只暂存当前 `RUNNING` 回合中尚未刷入 `session_context_entries` 的工具结果；一旦 `turn_end`、`commitTurnWaiting`、`commitTurnCompleted`、`commitTurnFailed`、`claimWaitingNode(cancel)` 或孤儿恢复完成，一律按 `turn_node_id` / `task_id` **`DELETE`** 清理；权威历史只认 `session_context_entries`。
- **优点**：保留并行执行，改动小，消灭历史表被覆写成 `interrupted` 的矛盾。
- **缺点**：仍需维护临时表及跨表读时修复逻辑。

---

### 方案 4（双表分工）：`session_events`（流程控制面）+ `session_context_entries`（Pi 上下文记忆面）
- **核心做法**：`session_events`（Append-Only）替代 `tasks`、`task_nodes`、`tool_calls`；`session_context_entries` 专职 Pi 原生上下文（0 转换透传）。
- **分支选择**：
  - 配合 **`sequential` 串行**：`session_events` 极轻量只存引用 ID，与 `session_context_entries` 同 PG 事务提交，零冗余、零 ID 映射；
  - 配合 **`parallel` 并发**：`tool_finished` 事件暂存一份截断后的工具输出，避开 Pi `entry.id` 映射，仅在审批双写与崩溃缺口修复时跨两表协调。
- **优点**：将 5 张业务表收敛为 2 张，彻底消灭 `UPDATE` 漏收口和覆写历史 Bug，同时避免重写 Pi 投影层。

---

### 方案 5（单表统一）：单表混合 Event Sourcing（`session_events` 替代全部 5 张业务表）
- **核心做法**：PostgreSQL 仅保留 4 张正交表——`session_events`（唯一事实源，含业务事件 + `pi_internal_entry` 透传）、`sessions`（含少量热查询索引字段）、`sandboxes`、`workspace_snapshots`。
- **优点**：绝对单一事实源、保留 `parallel` 且单工具返回值严格只写 1 次、审批无需树分叉打补丁。
- **缺点**：需重构现有 `TaskCoordinator` / Repository / 测试套件，维护 `projectEventsToPiEntries()` 投影层，且在 `parallel` 模式下需维护运行期 `piId → eventId` 映射以保证 `compaction.firstKeptEntryId` 不断链。

---

### 五方案全景横向对比

| 方案 | 业务状态表数量 | 并发工具 | 磁盘 vs 上下文漂移 | 多表漏同步风险 | Pi `entry.id` 映射 | 改造成本 | 推荐定位 |
| :--- | :--- | :---: | :--- | :--- | :---: | :---: | :--- |
| **现状（`tool_calls` 历史表）** | 5 张 | 支持 | 毫秒级双写窗口 | 高（审批/取消/完成均需收口） | 无需 | 已实现（需补多处收口） | — |
| **方案 1（`turn_end` + Shadow Git 子 turn 回滚）** | **4 张（删 `tool_calls`，+1 字段）** | **支持** | **零漂移（离线沙箱真事务回滚）** | **极低（无 `tool_calls` 同步）** | **无需** | **低** | **CodePilot 当前阶段最优解** |
| **方案 2（`sequential` + 删 `tool_calls`）** | 4 张 | 串行 | 毫秒级双写窗口 | 低 | 无需 | **最低** | 不需要并发时的最简方案 |
| **方案 3（`tool_calls` 仅作临时 WAL）** | 4 张 + 1 临时表 | 支持 | 毫秒级双写窗口 | 低（终态一律 `DELETE`） | 无需 | 低 | 保留现有并发与单工具防丢 |
| **方案 4（`session_events` + `session_context_entries` 双表）** | **2 张** | 串行零冗余 / 并行需暂存 | 毫秒级双写窗口 | 极低（流程表只追加） | 无需（串行/暂存） | 中 | 中期 Workflow 瘦身首选 |
| **方案 5（单表混合 `session_events`）** | **1 张**（+ `sessions` 热索引） | 支持 | 毫秒级双写窗口 | **无（绝对单一事实源）** | 并行时需映射 `compaction` | 高 | 新项目 / 长期大重构 |

> **核心结论（两个正交决策不要混为一谈）**：
> 1. **解决“多工具崩溃的磁盘与上下文漂移”**：对于离线沙箱 + 外部写必经审批的 CodePilot，**方案 1（`turn_end` 原子落盘 + Shadow Git 按子 turn 回滚）** 无需新增 `session_events`、无需推翻 `tasks`/`task_nodes`、还可直接删掉 `tool_calls` 表，是与 Pi SDK 契合度最高、一致性最强的闭环解法；
> 2. **解决“长期 Workflow 节点类型膨胀导致多表维护沉重”**：属于独立的架构重构维度，未来需要时再考虑平滑演进到 **方案 4（双表分工）** 或 **方案 5（单表混合 Event Sourcing）**，不必为了做崩溃回滚而强行捆绑重写。
