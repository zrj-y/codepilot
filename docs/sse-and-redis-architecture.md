# CodePilot 多实例无状态架构：Redis 机制、SSE 推流选型与开源 Agent 调研

本文档系统整理了 CodePilot 从单机原型升级为**多实例无状态分布式架构**过程中，围绕 **Redis 底层机制**、**十万级并发 SSE 推流方案对比**、**工业界更优架构方案**、**主流开源 Agent 项目实践调研**以及**持久化人工审批状态机**的全部论证与参考资料。

---

## 一、Redis 核心机制速查（面向多实例与 SSE 场景）

如果之前对 Redis 的认识主要停留在“内存 KV 缓存”，在设计高并发 SSE 与分布式锁时，最容易踩坑的是下面 5 个底层行为：

### 1. 为什么 `ioredis` 不是“传统连接池”，以及一条连接是如何工作的？
- **RESP 协议与单连接串行（FIFO）**：在 Node.js 中，`ioredis` 默认每个实例只维护 **1 条长连接 TCP Socket**（而非 MySQL/PG 那种 10～50 条的传统连接池）。
- **为什么普通命令共用 1 条连接就够**：像 `GET`、`INCR`、`XADD`、不带 `BLOCK` 的 `XREAD` 这类非阻塞命令，耗时通常 `< 1ms`，命令按流水线（Pipeline）/ 先进先出顺序发出并立即返回，单条连接即可轻松支撑数万 QPS。

### 2. 为什么 `XREAD BLOCK` 会占连接、不能与普通命令混用？
- **Redis 官方明确说明 `XREAD BLOCK` 会让当前连接挂起等待新条目或超时**；而在使用单连接/多路复用的客户端中，**阻塞命令会卡住同一连接上的所有后续命令**，因此必须使用独立专用连接（大规模下每个 SSE 独占一条阻塞连接不可行）。
- 具体后果：
  1. 如果一个 `backend` 进程里只有 1 条共享 Redis 连接，某次调用执行了 `XREAD BLOCK 15000`，整条 TCP 连接会被服务端挂起 15 秒，期间同一进程里的其他普通命令（比如抢会话锁、发新事件）全部堵在队列后面一起干等。
  2. 即便你手动开一个“20 条连接的连接池”，只要同时有 20 个浏览器连着 SSE 调用 `XREAD BLOCK`，连接池瞬间被占满，第 21 个普通请求直接超时卡死。
  3. 因此若用 `XREAD BLOCK`，每个阻塞消费者本质上都要**独占一条独立 TCP 连接**（1000 个活跃 SSE = 1000 条 Redis 连接，10 万个活跃 SSE = 10 万条 Redis 连接）。
- **官方参考**：
  - [Redis `XREAD` Command](https://redis.io/docs/latest/commands/xread/)
  - [Redis Streams Overview](https://redis.io/docs/latest/develop/data-types/streams/)

### 3. 为什么滑窗裁剪在 `XADD` 而不是 `XREAD`？
- **`MAXLEN ~ 500` 是 `XADD` 的内置近似裁剪参数**，`XREAD` 命令本身并不带 `MAXLEN` 参数。
- 写入事件时直接执行：
  ```redis
  XADD codepilot:session:<sessionId>:stream MAXLEN ~ 500 * eventId 1042 payload "{...}"
  ```
  使用 `~`（近似裁剪）会让 Redis 在宏节点（listpack/radix tree node）边界低开销回收旧条目，写入时即可自动把每个会话的 Stream 固定在约 500 条，天然作为断线补发的热缓存，不需要额外的定时清理任务。
- **官方参考**：
  - [Redis `XADD` Command](https://redis.io/docs/latest/commands/xadd/)

### 4. `SUBSCRIBE`、`PSUBSCRIBE *` 与 Redis 7.0 `SSUBSCRIBE`（分片订阅）的区别
- **订阅态连接必须独立**：在 RESP2 协议下，一旦某条连接执行了 `SUBSCRIBE` / `PSUBSCRIBE` / `SSUBSCRIBE`，它就进入“订阅态”，只能接收推送和执行订阅管理命令（`UNSUBSCRIBE`、`PING` 等），不能再拿来发 `SET` / `XADD` / `XREAD`。因此每台 `backend` 需要 **2 条共享连接**：1 条普通命令连接 + 1 条订阅连接。
- **`PSUBSCRIBE *`（通配符订阅）的致命问题**：若每台后端都 `PSUBSCRIBE codepilot:notify:*`，任意会话每吐一个 token，Redis 都会向所有后端实例广播，10 台机器就是 10 倍全员广播风暴（90% 为无效唤醒和带宽浪费）。
- **精确频道 `SUBSCRIBE`**：Redis 内部用哈希表以 `O(1)` 维护 `channel -> subscribers` 映射。`PUBLISH codepilot:live:s1` 只投递给真正订阅了 `s1` 的那台后端实例，其余 9 台 **0 流量、0 唤醒**。
- **Redis Cluster 下的 `SSUBSCRIBE` / `SPUBLISH`**：在传统 Redis Pub/Sub 中，集群节点收到 `PUBLISH` 后仍会通过 Cluster Bus 向集群内**所有 Redis 节点**广播。Redis 7.0 引入了 **Sharded Pub/Sub**：频道按哈希槽（Hash Slot）映射到固定分片节点，消息只在该分片内传播，彻底消除集群内总线广播。
- **官方参考**：
  - [Redis Pub/Sub & Sharded Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)
  - [Redis `SSUBSCRIBE` Command](https://redis.io/docs/latest/commands/ssubscribe/)

### 5. 为什么 CodePilot 全环境强依赖 Redis、不保留“内存降级”？
在早期的单机思路中曾考虑过“本地没启动 Redis 时自动降级到进程内存 `Map`”，但仔细推演运行期故障与多实例场景后，发现静默内存降级存在严重隐患：
1. **运行期 `eventId` 回退与丢事件**：如果某会话已经在 Redis 推到了 `eventId = 100`，运行中 Redis 闪断触发降级，进程内存里没有该会话的序号记录，就会从 `eventId = 1` 重新开始；前端重连带着 `Last-Event-ID: 100` 请求补发时，`1..N` 全部被判定为旧事件而丢失。
2. **互斥锁失效**：Redis 里持有的会话并发锁在内存 `Map` 中不存在，降级瞬间新请求会绕过并发互斥锁，导致同一个会话并发启动两个 Agent 循环。
3. **多副本“双模式脑裂”**：只要副本 A 连着 Redis、副本 B 降级为内存，两个副本的事件流与锁彻底分裂。

因此 CodePilot 决定：**全环境（开发 + 生产）强依赖 Redis，连不上直接触发 `[ALERT][Redis]` 报警并 Fail-Fast 启动失败**。

---

## 二、多实例 SSE 推流三大方案深度对比与选型结论

按 **10 万并发 SSE 连接、10 台后端机器（每台 1 万条长连接）** 的规模做定量算账：

| 对比维度 | 方案 1：`PSUBSCRIBE *` 通知 + 回查 Stream | 方案 2：每台机器定时批量轮询 `XREAD` | 方案 3（CodePilot 选型）：精准 `SUBSCRIBE` 传正文 + Stream 补漏 |
| :--- | :--- | :--- | :--- |
| **每台机器 Redis 连接数** | 2 条（1 命令 + 1 订阅） | 1 条（普通命令连接） | **2 条（1 命令 + 1 订阅）** |
| **跨副本无效广播** | **10 倍全员广播**（每条消息发给 10 台机器） | 无广播 | **0（按需精准单播，仅发给持有该连接的实例）** |
| **空闲期 Redis 压力** | 0 | **极高**：100ms 轮询 = 每秒扫描 **100 万 Key**；若改为 1s 轮询则流式输出明显卡顿 | **0（纯事件驱动，无空转轮询）** |
| **Redis Cluster 兼容性** | Cluster Bus 全节点广播 | 多 Key `XREAD` 跨槽直接报 `CROSSSLOT` 错误，只能退化成单 Key 轮询导致 QPS 爆炸 | **支持无缝切到 Redis 7 `SSUBSCRIBE` / `SPUBLISH`** |
| **端到端推送延迟** | ~2ms（通知 + 一次回查） | 100ms ～ 1s | **~1ms** |
| **99.9% 正常路径 Redis 读次数** | 每次推送回查 1 次 Stream | 持续高频轮询 | **0 次回查（直接推消息正文，仅建连/跳号时读 Stream）** |

### 最合适的结论与 4 条官方文档依据

在不引入额外独立网关的前提下，**方案 3（按需精准 `SUBSCRIBE` / 集群用 `SSUBSCRIBE` 直接传正文 + Redis Streams `XADD MAXLEN ~ 500` 仅在重连/跳号时补漏）** 是最合适的方案。核心依据如下：

1. **为什么 `XREAD BLOCK` 会占连接、不能与普通命令混用**
   - Redis 官方明确说明 `XREAD BLOCK` 会让当前连接挂起等待新条目或超时；而在使用单连接/多路复用的客户端中，阻塞命令会卡住同一连接上的所有后续命令，因此必须使用独立专用连接（大规模下每个 SSE 独占一条阻塞连接不可行）。
   - 参考：[Redis `XREAD` Command](https://redis.io/docs/latest/commands/xread/)、[Redis Streams Overview](https://redis.io/docs/latest/develop/data-types/streams/)
2. **为什么滑窗裁剪在 `XADD` 而不是 `XREAD`**
   - `MAXLEN ~ 500` 是 `XADD` 的内置近似裁剪参数，写入时即可低开销将每个会话的 Stream 固定在约 500 条，天然作为断线补发的热缓存。
   - 参考：[Redis `XADD` Command](https://redis.io/docs/latest/commands/xadd/)
3. **为什么不能用 `PSUBSCRIBE *`，以及 Redis 7+ 集群如何避免广播风暴**
   - 官方文档指出：传统 Redis Pub/Sub 在 Redis Cluster 下会把每次 `PUBLISH` 通过集群总线广播给所有节点；Redis 7.0 引入 **Sharded Pub/Sub（`SSUBSCRIBE` / `SPUBLISH`）**，将频道映射到具体 hash slot，只投递给对应分片与订阅了该精确频道的客户端。同时，进入订阅态的连接只能执行订阅管理命令（RESP2 下），因此每台 `backend` 实例需要“1 条普通命令连接 + 1 条共享订阅连接”。
   - 参考：[Redis Pub/Sub & Sharded Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)、[Redis `SSUBSCRIBE` Command](https://redis.io/docs/latest/commands/ssubscribe/)
4. **“精准 Pub/Sub 实时推送 + Redis Streams 滑窗恢复”是工业界成熟范式**
   - 百万级并发开源实时推送网关 **Centrifugo** 的 Redis Engine 底层正是采用这一组合：实时通道走精准 Pub/Sub / Sharded Pub/Sub，短期历史滑窗存 Redis Streams，仅在客户端断线重连或出现序号缺口时回查 Stream 恢复。
   - 参考：[Centrifugo Engines](https://centrifugal.dev/docs/server/engines)、[Centrifugo History and Recovery](https://centrifugal.dev/docs/server/history_and_recovery)

### 方案 3 跨副本实时推送与断线补漏时序

```mermaid
sequenceDiagram
    participant Browser as "Browser (SSE Client)"
    participant NodeB as "Backend 副本 B (持有 SSE 连接)"
    participant Redis as "Redis (Stream + Pub/Sub)"
    participant NodeA as "Backend 副本 A (执行 Agent)"

    Browser->>NodeB: "GET /api/sessions/s1/stream (Last-Event-ID: 100)"
    NodeB->>Redis: "SUBSCRIBE codepilot:live:s1 (共享订阅连接)"
    NodeB->>Redis: "XREAD STREAMS codepilot:session:s1:stream <cursor>"
    Redis-->>NodeB: "返回 101..103 历史缺口事件"
    NodeB-->>Browser: "补发 eventId 101..103"

    Note over NodeA,Redis: "Agent 产生新事件 eventId = 104"
    NodeA->>Redis: "Pipeline: XADD MAXLEN ~ 500 + PUBLISH codepilot:live:s1 (含完整信封)"
    Redis-->>NodeB: "定向投递到订阅了 s1 的副本 B (其余副本 0 唤醒)"
    alt "104 === lastSentEventId + 1 (99.9% 正常路径)"
        NodeB-->>Browser: "直接 res.write 推给前端 (0 次回查 Redis)"
    else "检测到跳号 (eventId > lastSentEventId + 1)"
        NodeB->>Redis: "非阻塞 XREAD 补齐缺口后再继续推"
    end

    Browser--xNodeB: "SSE 连接关闭"
    NodeB->>Redis: "UNSUBSCRIBE codepilot:live:s1"
```

---

## 三、有没有比“自己在 Node.js 里手写”更好的方案？2 个更优工业级方案

如果你的目标真正走到 **10 万并发 SSE + 频繁发版不停服**，在 Node.js（Fastify）进程里自己维护海量 HTTP 长连接会遇到三个绕不开的工程深坑：
1. **V8 内存与 GC 抖动**：10 万条长连接对象与事件缓冲区驻留堆内存，GC 停顿明显。
2. **慢客户端背压导致 OOM**：移动端弱网或暂停标签页读取变慢时，`res.write()` 缓冲区不断积压，处理不好会把 Node 进程内存打爆。
3. **发版重启断流风暴**：滚动发版时旧 `backend` 下线，挂在它上面的 1 万条 SSE 瞬间全断、同时涌向新实例重连并触发补发查询高峰。

行业里比手写更优的 2 个方案：

### 更优方案 A：引入 **Centrifugo** 作为独立 SSE 网关层（Go 编写，底层仍复用 Redis）
- **架构**：`Browser <--SSE--> Centrifugo (Go 集群) <--Redis--> Backend (Node.js/Fastify)`
- **为什么比手写更好**：
  1. **发版不断流**：重启或滚动发布 `backend` 时，10 万条浏览器 SSE 连接挂在 Centrifugo 上**完全不断开**，无重连风暴。
  2. **开箱即用解决工程脏活**：原生支持 Unidirectional SSE、自动心跳保活、慢客户端背压断连、JWT 鉴权、按偏移量自动历史恢复（内置支持 Redis Streams + Sharded Pub/Sub）。
  3. **极低资源开销**：Go 协程模型单节点即可稳定承载 10 万+ 长连接，`backend` 彻底退化为纯无状态短请求服务（只管写 PostgreSQL + 调 Centrifugo Publish API）。
- **代价**：`docker-compose.yml` 中增加一个轻量服务 `centrifugo/centrifugo`，前端需适配其 SSE 接入协议。
- **参考**：
  - [Centrifugo Unidirectional SSE Transport](https://centrifugal.dev/docs/transports/uni_sse)
  - [Centrifugo Engines](https://centrifugal.dev/docs/server/engines)
  - [Centrifugo History and Recovery](https://centrifugal.dev/docs/server/history_and_recovery)

### 更优方案 B：用 **NATS JetStream** 替代 Redis 做事件流总线
- **架构**：每个会话对应一个 JetStream Subject（例如 `codepilot.events.<sessionId>`），配置 `MaxMsgsPerSubject: 500` 与 TTL。
- **为什么比 Redis 拼装更好**：
  - Redis 必须把 **Pub/Sub（实时推送）+ Streams（历史滑窗）** 组合起来并自行处理跳号补漏；而 **NATS JetStream 原生把两件事合二为一**——消费者按 `StartSequence`（对应 `Last-Event-ID`）订阅后，会自动先把缺失的历史消息顺序吐完，再无缝切入实时推送，且天然按 Subject 路由、无 Redis Cluster `CROSSSLOT` 限制、无全员广播。
- **代价**：相比 Redis 需要多引入一套 NATS 运维组件，且 HTTP SSE 终止层仍需自行维护（或配合 Go/Rust 网关）。
- **参考**：
  - [NATS JetStream Documentation](https://docs.nats.io/nats-concepts/jetstream)

### 演进对比

| 阶段 / 方案 | 当前 CodePilot 选择（方案 3：PG + Redis 精准订阅/Streams） | 未来大规模演进（方案 A：PG + Redis + Centrifugo） |
| :--- | :--- | :--- |
| **适用规模** | 单机 ～ 万级并发 SSE，保持极简基础设施（仅 PG + Redis） | 10 万+ 并发 SSE，要求 `backend` 频繁发版前端零断流 |
| **协议兼容** | 直接匹配标准 `EventSource` 与 `Last-Event-ID` | 底层同样依赖 Redis Streams + Sharded Pub/Sub，仅把 SSE 终止层外置给 Centrifugo |

---

## 四、主流开源 AI Agent / 实时流项目的 SSE 与审批工程实践调研

以下 5 个主流开源 AI Agent 与实时流项目的公开资料与工程实践，几乎全部收敛到了同一套架构共识上：

### 1. Vercel AI SDK — `vercel/resumable-stream`
- **参考**：[github.com/vercel/resumable-stream](https://github.com/vercel/resumable-stream)、[AI SDK Resume Streams 文档](https://ai-sdk.dev/docs/ai-sdk-ui/chatbot-resume-streams)
- **核心实践**：
  - 专为多实例 / Serverless 无状态环境设计，使用 **Redis（精准 `streamId` 的 Pub/Sub + 缓存）** 将“AI 生产者”与“浏览器 SSE 消费者”彻底解耦为两个端点（`POST` 发起、`GET` 按 `resumeAt` 续传）。
  - 页面刷新或网络闪断不会杀掉后台生成；客户端重连先从 Redis 回放缺失 chunk，再无缝切回实时订阅。
  - **显式停止接口原则**：严禁把 SSE 断开等同于“取消生成”；“停止生成”必须做成独立的 Stop 接口去中止后台任务。

### 2. LangGraph Platform（LangChain 官方生产 Agent 服务）
- **参考**：[LangChain / LangGraph 文档](https://docs.langchain.com/)（`langgraph-checkpoint-redis` / Human-in-the-Loop）
- **核心实践**：
  - **持久化断点审批（而非内存 `await Promise`）**：遇到需要人工审批的节点时调用 `interrupt()`，将当前状态与待审批载荷序列化写入持久化 Checkpointer（PostgreSQL / Redis），往 SSE 推一条 `interrupt` 事件后 **直接结束本次 Run 释放 Worker 内存与连接**。
  - 用户几小时或几天后点击批准，前端发起带 `Command(resume=...)` 的请求，**任意一台 Worker** 拉取持久化 Checkpoint 即可从中断点无缝恢复并继续推 SSE 流。

### 3. ElectricSQL — `durable-streams`（定位：“The data primitive for the agent loop”）
- **参考**：[github.com/durable-streams/durable-streams](https://github.com/durable-streams/durable-streams)
- **核心实践**：
  - 针对 Coding Agent 跑测试期间长时间静默、Nginx/ALB 代理超时掐断 SSE、以及多端同看同一会话等痛点，把每个 Agent 会话流抽象为 **HTTP 可寻址的只追加日志（Append-only Log）**。
  - 每条事件带单调递增 offset，客户端重连只管 `GET ?offset=X`，服务端先 catch-up 吐历史，再无缝 live-tail 实时流，后端进程零内存会话态。

### 4. Upstash 工程博客的两套实现对比（Redis Streams vs Pub/Sub + Streams）
- **参考**：[Upstash Blog](https://upstash.com/blog)（*How to Build LLM Streams That Survive Reconnects, Refreshes, and Crashes* / *Resumable AI SDK Streams* / `@upstash/realtime`）
- **核心实践（区分部署形态）**：
  1. **常驻服务 + `resumable-stream` 形态**：**同时使用 Redis Streams + Pub/Sub**——生产者每次吐出 chunk 同时执行 `XADD`（留存可重放历史）和 `PUBLISH`（实时唤醒在线消费者），解决合盖休眠、切后台和多设备同步。
  2. **Serverless / Edge 函数形态（`@upstash/realtime`）**：**只用 Redis Streams（`XADD`）不用 TCP Pub/Sub**——原因不是 Pub/Sub 不好，而是 Vercel Edge / Cloudflare Workers 等短生命周期 Serverless 函数无法保活长连接 Redis TCP Socket，只能通过 HTTP REST 读写 Redis Streams 并轮询消费。
  - *CodePilot 是常驻 Node.js 容器（`ioredis` 原生 TCP 长连接），因此采用“精准 Pub/Sub + Streams”组合最优。*

### 5. Trigger.dev Realtime & Dify
- **参考**：[Trigger.dev](https://trigger.dev/)、[Dify](https://dify.ai/)
- **核心实践**：
  - **Trigger.dev Realtime**：使用 Redis（Pub/Sub + Lua 滑窗脚本）把后台异步 Worker 的长任务日志/进度实时推向前端，彻底解耦后台执行与 HTTP 请求生命周期。
  - **Dify**：在多 Pod 容器化部署下使用 Redis 维护状态并通过 Pub/Sub 跨实例传递流式控制与中断信号。

### 行业共同验证的 4 条核心工程结论
1. **触发与消费彻底解耦 + SSE 心跳**：`POST /messages` 只管落库、抢锁、启动后台任务；`GET /stream` 只管推 SSE，并每 **10–15s 发送 `:ping\n\n` 心跳注释**，防止 Agent 在沙盒跑单测静默期间被 Nginx/ALB 超时断开。
2. **Redis 正确用法是“精准频道 Pub/Sub + Stream 补漏”**（或独立实时网关如 Centrifugo），生产级项目极少由业务节点定时轮询上万个 Stream Key。
3. **人工审批必须是 DB 持久化状态机**：拦截即落库并结束当前 Run，审批后按数据库记录的精确参数确定性执行并恢复续跑，不依赖任何进程内挂起的 `Promise`。
4. **注意多实例并发与状态边界**：事件缓存、并发锁、会话表、审批表与工作区快照全部外置到共享的 Redis + PostgreSQL，才能让任意副本无缝接管重连与审批回调。

---

## 五、CodePilot 最终落地的无状态多实例架构蓝图

基于以上论证，CodePilot 采用 **PostgreSQL 16 + 强依赖 Redis 7（精准 `SUBSCRIBE` + Streams `XADD MAXLEN ~ 500`）+ DB 持久化审批状态机 + PG `BYTEA` 工作区快照** 作为正式落地架构：

```mermaid
flowchart TD
    UI["Frontend Workbench (React + Monaco + SSE)"] --> LB["Load Balancer / Nginx"]
    LB -->|"POST /messages, /approvals, GET /stream"| B1["Backend Replica 1 (Fastify + Pi SDK)"]
    LB -->|"任意副本无状态路由"| B2["Backend Replica 2 (Fastify + Pi SDK)"]

    B1 <-->|"XADD MAXLEN~500 / SUBSCRIBE / Lua Lock"| Redis["Redis 7 (全环境强依赖 Fail-Fast)"]
    B2 <-->|"XADD MAXLEN~500 / SUBSCRIBE / Lua Lock"| Redis

    B1 <-->|"sessions / messages / approvals / workspace_snapshots (BYTEA)"| PG["PostgreSQL 16"]
    B2 <-->|"sessions / messages / approvals / workspace_snapshots (BYTEA)"| PG

    B1 -->|"DOCKER_HOST (mTLS / sock)"| Sandbox["Docker Engine + gVisor (runsc) 兄弟沙盒"]
    B2 -->|"DOCKER_HOST (mTLS / sock)"| Sandbox
```

### 1. 持久化审批闭环（替代内存 `Promise` 挂起）
1. **高危拦截与断点保存（任意副本 A）**：
   - `security-ext.ts` 的 `tool_call` hook 命中 `rm -rf`、`.git` 变更、`git push` 或 GitHub MCP 写/PR 操作。
   - 导出沙盒 `/workspace` tar 快照（限制 `≤ 20MB`）存入 PostgreSQL `workspace_snapshots (BYTEA)`。
   - 写入 `approvals` 表（`status = 'PENDING'`，记录 `tool_call_id`、`tool_name`、`tool_args JSONB`、`reason`），并将 `sessions.status` 置为 `'WAITING_APPROVAL'`。
   - 向 Redis 发射 `approval_required` 与 `done` 事件。
   - 利用 Pi SDK 原生 `ToolCallEventResult` 返回 `{ block: true, terminate: true, reason: 'WAITING_APPROVAL' }`，**立即结束本次 Agent Run 并释放 Redis 会话锁**（此后用户哪怕 10 天后或经历多次发版再审批，后端零内存占用、零状态丢失）。
2. **人工审批与无缝恢复（任意副本 B）**：
   - 收到 `POST /api/sessions/:id/approvals/:approvalId` 后，通过 SQL 原子抢占：`UPDATE approvals SET status = $1, decision_reason = $2, resolved_at = $3 WHERE approval_id = $4 AND status = 'PENDING'`（若已处理则返回 `409 Conflict`）。
   - 抢占 Redis 会话锁并更新 `sessions.status = 'RUNNING'`；若原沙盒容器已超过 15 分钟闲置被销毁，则自动启动新容器并从 PG `BYTEA` 快照还原 `/workspace`。
   - **`APPROVE`**：后端按 DB 中存证的精确 `tool_name` + `tool_args` 确定性执行一次该高危工具（防止 LLM 重新生成时篡改参数），将 `tool_result` 写入消息历史后继续唤醒 Pi Agent 完成后续总结/检查。
   - **`REJECT`**：将拒绝原因写入上下文，自动唤醒 Pi Agent 进入新一轮推理以按用户要求修正方案。

### 2. PostgreSQL + Redis 双库边界分工
- **PostgreSQL 16（唯一真相源 / 持久化）**：`sessions`、`messages`（树状 `parent_id`）、`approvals`（含完整工具调用参数与审计信息）、`workspace_snapshots`（`/workspace` tar `BYTEA`）。
- **Redis 7（热事件与分布式协同，全环境强依赖）**：
  - `codepilot:session:<id>:seq`（单调递增 `eventId`）
  - `codepilot:session:<id>:stream`（`XADD MAXLEN ~ 500` 滑窗热缓存，供 `Last-Event-ID` 补漏）
  - `codepilot:live:<id>`（按需精确 `SUBSCRIBE` / 集群 `SSUBSCRIBE` 实时推流频道）
  - `codepilot:session:<id>:lock`（`SET ... PX ... NX` + Lua 校验删除的并发互斥锁）
