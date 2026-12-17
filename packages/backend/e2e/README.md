# CodePilot Backend E2E 测试说明

本目录包含面向**真实运行环境**的后端黑盒端到端（E2E）测试，用来验证进程强杀（`SIGKILL`）、优雅停机（`SIGTERM`）、跨重启恢复等进程内 Mock 无法真实覆盖的关键场景。

与日常 `pnpm test`（基于 PGlite 和内存沙盒的无依赖快速测试）不同，这里的测试会：
- 用 `child_process.spawn` 启动真实编译后的后端进程（`node dist/index.js`）；
- 连接**真实 PostgreSQL**、**真实 Redis** 和**真实 Docker Engine**（拉起真实 `codepilot-sandbox:latest` 容器）；
- 仅在本地启动一个轻量标准 OpenAI `/v1/chat/completions` HTTP Mock Server，用于确定性地构造多工具并发与重启恢复场景（不消耗真实 LLM Token）。

---

## 测试覆盖范围

### `tool-crash-recovery.e2e.test.ts`
1. **`SIGKILL` 强杀恢复**：同轮并行执行 `[edit, bash(sleep 20)]`，在 PG `tool_calls` 确认 `edit = completed` 且 `bash = running` 时强杀后端进程并重启，验证容器文件保留、`edit` 恢复原结果、`bash` 转 `[Tool execution was interrupted]` 且 **0 重跑**。
2. **双写窗口崩溃恢复**：模拟 `edit` 已改完真实容器文件、但 PG `tool_calls` 尚未更新为 `completed`（仍停在 `running`）就崩溃，重启后验证绝不重复执行 `edit`，模型收到中断提示并通过 `read` 核对到真实磁盘内容。
3. **`SIGTERM` 优雅重启**（Linux / macOS / Docker 容器内运行）：停机瞬间由后端自动完成未终态工具与任务收尾，无需等待 Redis 锁 30s TTL 过期。

---

## 前置条件

1. **Docker Engine 已启动**，并已构建离线沙盒镜像：
   ```bash
   pnpm sandbox:build
   ```
2. **后端代码已编译**（E2E 直接执行 `packages/backend/dist/index.js`）：
   ```bash
   pnpm --filter @codepilot/backend build
   ```
3. **PostgreSQL 16 与 Redis 7 正在运行**。

---

## 执行方式

### 方式一：宿主机直接运行（本地开发推荐）

`docker-compose.yml` 已默认将 `postgres` 和 `redis` 映射至本机回环地址 `127.0.0.1:5432` 和 `127.0.0.1:6379`：

```powershell
# 1. 启动（或重建）PG 与 Redis
docker compose up -d postgres redis

# 2. 构建最新后端产物
pnpm --filter @codepilot/backend build

# 3. 执行 E2E 测试
pnpm test:e2e
```

如果使用了自定义数据库/Redis 地址或端口，执行前覆盖环境变量即可（PowerShell 示例）：

```powershell
$env:DATABASE_URL     = "postgres://codepilot:codepilot@127.0.0.1:5432/codepilot"
$env:REDIS_URL        = "redis://127.0.0.1:6379"
$env:E2E_BACKEND_PORT = "18100"
pnpm test:e2e
```

---

### 方式二：在 Docker 容器内运行（CI / Linux 全量推荐）

直接复用 Compose 内网（`postgres:5432`、`redis:6379` 与 `/var/run/docker.sock`），**不依赖宿主机端口映射**，且因为运行在 Linux 容器中，**会完整执行包含 `SIGTERM` 在内的全部 3 个用例**。

**PowerShell（Windows）：**
```powershell
docker compose up -d postgres redis
pnpm --filter @codepilot/backend build

docker compose run --rm --no-deps `
  -v "${PWD}/packages/backend/dist:/app/packages/backend/dist:ro" `
  -v "${PWD}/packages/backend/e2e:/app/packages/backend/e2e:ro" `
  -v "${PWD}/packages/backend/vitest.e2e.config.ts:/app/packages/backend/vitest.e2e.config.ts:ro" `
  backend pnpm exec vitest run -c vitest.e2e.config.ts
```

**Bash（Linux / macOS / CI 流水线）：**
```bash
docker compose up -d postgres redis
pnpm --filter @codepilot/backend build

docker compose run --rm --no-deps \
  -v "$(pwd)/packages/backend/dist:/app/packages/backend/dist:ro" \
  -v "$(pwd)/packages/backend/e2e:/app/packages/backend/e2e:ro" \
  -v "$(pwd)/packages/backend/vitest.e2e.config.ts:/app/packages/backend/vitest.e2e.config.ts:ro" \
  backend pnpm exec vitest run -c vitest.e2e.config.ts
```

---

## 支持的环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgres://codepilot:codepilot@127.0.0.1:5432/codepilot` | 测试连接的 PostgreSQL 地址 |
| `REDIS_URL` | `redis://127.0.0.1:6379` | 测试连接的 Redis 地址 |
| `E2E_BACKEND_PORT` | `18100` | 测试临时拉起的后端监听端口（避开默认 `8000` 端口） |
| `SANDBOX_IMAGE` | `codepilot-sandbox:latest` | 沙盒容器镜像名 |
| `SANDBOX_RUNTIME` | `runc` | Docker 运行时（本地开发用 `runc`） |

---

## 注意事项与常见问题

1. **改完 `src/` 必须重新 `build`**
   - E2E 启动的是编译后的 `packages/backend/dist/index.js`，不会直接运行 TypeScript 源码；修改后端逻辑后务必先执行 `pnpm --filter @codepilot/backend build`。
2. **Windows 下 `SIGTERM` 用例会自动跳过（skipped）**
   - Windows 平台不支持 POSIX `SIGTERM` 优雅信号捕获（`ChildProcess.kill()` 等价于强制终止），因此第 3 个优雅停机用例在 `win32` 下会标记 `skipped`。如需验证该用例，请使用上文**方式二（Docker 容器内运行）**或在 Linux/macOS 环境执行。
3. **不与运行中的开发环境 `backend`（8000 端口）冲突**
   - E2E 默认在 `18100` 端口拉起独立后端进程，并在结束后自动清理自己创建的沙盒容器。
4. **测试数据隔离与清理**
   - E2E 不会自动 `TRUNCATE` 数据库，跑完后目标 PG 中会保留测试创建的 session/task 记录（沙盒容器会在 `afterAll` 中自动调用 `DELETE /api/sessions/:id` 回收）。
   - 如需彻底清空本地 Compose 数据重新开始：
     ```powershell
     docker compose down -v
     docker ps -aq --filter "label=codepilot.managed=true" | ForEach-Object { docker rm -f $_ }
     docker compose up -d
     ```
5. **常见报错排查**
   - `connect ECONNREFUSED 127.0.0.1:5432` / `6379`：确认 `postgres` / `redis` 已用 `docker compose up -d`（而非仅 `restart`）启动且端口已映射到宿主机，或改用**方式二**在容器内执行。
   - `Backend exited prematurely`：通常是未先执行 `pnpm --filter @codepilot/backend build`、Docker Engine 未启动，或 `DATABASE_URL` / `REDIS_URL` 鉴权失败，直接查看报错附带的后端 stdout/stderr 日志即可定位。
   - 沙盒启动失败（`No such image: codepilot-sandbox:latest`）：先执行 `pnpm sandbox:build` 构建沙盒镜像。
