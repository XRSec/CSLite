# 系统架构总览

CSLite 是一套面向资源受限设备与 Serverless 环境的轻量级节点控制平面，核心设计原则是 **零外部中间件（无 Redis / 无 MQ）**、**单代码多运行时**、**极简单进程探针**。

---

## 1. 整体拓扑

```mermaid
flowchart LR
    Browser["Web Browser (Vue 3 SPA)"] -->|HTTPS| Edge["CDN / Reverse Proxy / Worker Edge"]
    Agent["cslite-agent / Lite (Linux/OpenWrt/macOS/Win)"] -->|Plain HTTP| Edge
    MCP["AI Agent / MCP Client"] -->|HTTPS /mcp| Edge
    Edge --> Server["Hono Control Plane (Node / CF Workers / Tencent SCF)"]
    Server --> DB["SqlDriver (SQLite / D1 / MySQL / Turso)"]
    Server --> Store["ReleaseObjectStore (CF R2 / Tencent COS / GitHub)"]
```

---

## 2. 多运行时控制面（`server/`）

核心应用位于 [`server/src/app.ts`](../../server/src/app.ts)，严格遵循 Web Standards（`Request` / `Response` / `WebCrypto`），严禁在公共模块中引入 Node 专属 API 或 `mysql2`。

| 运行时 | 入口文件 | 支持数据库 | 资产存储 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **Node.js / Docker** | [`server/src/entry-node.ts`](../../server/src/entry-node.ts) | `node:sqlite`（默认）、MySQL、Turso | COS / GitHub | 要求 Node `>= 22.5`，默认端口 `9000` |
| **Cloudflare Workers** | [`server/src/entry-worker.ts`](../../server/src/entry-worker.ts) | Cloudflare D1（默认）、Turso | Cloudflare R2 / COS / GitHub | 零 Node 依赖，支持 `fetch` 与 `scheduled` 定时清理 |
| **腾讯云 SCF** | [`server/src/entry-scf.ts`](../../server/src/entry-scf.ts) / `entry-node.ts` | MySQL、Turso | COS / GitHub | 兼容 Web 函数（`scf_bootstrap`）与 APIGW 事件函数 |

### 路由总览

- **公开探针与静态资源（零 DB 开销）**：
  - `GET /health`：返回运行时与时间戳，不触发建表或查库
  - `GET /`、`GET /index.html`：返回内联 Vue 3 SPA HTML 壳（弱 ETag + `max-age=60, must-revalidate, no-transform`）
  - `GET /assets/:file`：返回带内容哈希的 JS/CSS（`max-age=31536000, immutable, no-transform`）
  - `GET /i`、`/install.sh`、`/u`、`/upgrade.sh`、`/i.ps1`、`/u.ps1`、`/ia`、`/agent-lite.sh`、`/agent-lite.ps1`、`/openwrt/cslite-agent.init`：服务端内嵌脚本，按需动态注入 Agent 基址
- **短链授权**：`GET /t-XXXXXX`（6 位 TOTP 一次性/限次设备接入页，见 [`server/src/lib/auth-codes.ts`](../../server/src/lib/auth-codes.ts)）
- **控制面业务 API（`/api/*`，首次请求幂等执行 `ensureMigrated`）**：
  - `/api/auth/*`：登录、会话、改密、API Key、用户管理
  - `/api/devices/*` & `/api/groups/*`：设备管理、增量同步、健康历史、分组多对多绑定
  - `/api/commands/*` & `/api/logs/*`：命令下发（`immediate`/`once`/`cron`）、执行明细、日志检索与下载
  - `/api/agent/*`：注册、心跳、任务拉取、结果上报、升级状态与 Release 资产下载
  - `/api/system/*`：系统信息、运行时配置覆盖、Release 存储配置与日志清理
- **MCP 协议入口**：`GET /.well-known/mcp.json`（及 `/.well-known/mcp`）与 `/mcp`（无状态 Streamable HTTP MCP）

---

## 3. HTTPS / HTTP 分层路由策略

为兼顾 **Web 控制台安全性** 与 **低配路由器/嵌入式设备零 TLS 体积**：

1. 当 `CSLITE_FORCE_WEB_HTTPS=true` 时，[`server/src/app.ts`](../../server/src/app.ts) 最外层中间件会拦截浏览器/管理 API 的纯 `http://` 请求并返回 `301` 跳转至 `https://`。
2. 对所有 Agent 专用路径（`/health`、`/api/agent/*`、`/i`、`/install.sh`、`/u`、`/upgrade.sh`、`/i.ps1`、`/u.ps1`、`/ia`、`/agent-lite.*`、`/openwrt/*`、`/t-XXXXXX`）**不做 HTTPS 跳转**，保持纯 HTTP 直连。
3. 服务端通过 `getAgentOrigin(c)` 统一生成 `http://` 协议的安装命令、升级地址与短链（可通过 `CSLITE_AGENT_BASE_URL` 显式覆盖）。
4. 若前端挂载 CDN（如腾讯云 CDN），需**关闭 CDN 全站强制 HTTPS**，将分流决策交给应用层 `CSLITE_FORCE_WEB_HTTPS`。

---

## 4. 无 Redis 惰性调度与状态收敛

1. **立即执行（`immediate`）与即时 `once`**：创建命令时直接在同一批次生成 `executions` 与各设备 `execution_results`（`status = 'queued'`）。
2. **定时与周期任务（future `once` / 5 字段 Cron）**：创建时按有效时区计算 `next_run_at`。目标 Agent 轮询 `/api/agent/commands` 时，服务端惰性触发到期槽位，并借助 `UNIQUE (command_id, scheduled_for)` 防止多设备并发重复实例化。
3. **原子抢占与超时回收**：
   - 认领任务使用条件更新 `UPDATE execution_results SET status = 'running' ... WHERE id = ? AND status = 'queued'` 保证单次认领。
   - 查询或轮询时调用 `reapTimedOutExecutions` 惰性标记超时任务，并实时收敛父 `executions` 与非周期 `commands` 状态（`cron` 永不置为 `completed`）。
