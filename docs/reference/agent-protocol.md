# Agent 通信协议

> **路由前缀**: `/api/agent`（服务端：[`server/src/routes/agent.ts`](../../server/src/routes/agent.ts)、Rust 客户端：[`agent-rs/src/client.rs`](../../agent-rs/src/client.rs)）

---

## 接口概览

| 方法 | 路径 | 认证 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/agent/register` | API Key | 首次启动注册或绑定预创建设备槽位 |
| `POST` | `/api/agent/heartbeat` | API Key | 上报存活状态、主机元数据、接口 IP 与系统遥测指标 |
| `GET` / `POST` | `/api/agent/commands` | API Key | 轮询并原子认领待执行任务（同时兼容 `uclient-fetch` POST Body） |
| `POST` | `/api/agent/result` | API Key | 上报命令执行状态、退出码与输出日志 |
| `POST` | `/api/agent/upgrade-status` | API Key | 上报自升级预检结果（失败时写入 `device_upgrade_skips` 防死循环） |
| `GET` | `/api/agent/releases/sync` | 管理 API Key | 从 GitHub Releases 同步最新二进制资产到 R2 / COS 存储 |
| `GET` | `/api/agent/download/:version/:asset` | API Key | 下载指定版本的 Agent 二进制资产（受每 Key 小时限额与全局日限额保护） |

> **认证方式**：优先读取 `X-API-Key: ak_dev_...`（或 `ak_live_...`），兼容 `Authorization: Bearer ...`、JSON 请求体 `api_key` 字段与查询参数 `?api_key=...`。所有 `/api/agent/*` 路径均允许纯 HTTP 直连（不受 `CSLITE_FORCE_WEB_HTTPS` 跳转影响）。

---

## 1. Agent 注册：`POST /api/agent/register`

当 `allow_registration=true` 或使用绑定了 `device_id` 的 `ak_dev_*` 密钥时允许注册。注册成功后 Agent 将 `CSLITE_DEVICE_ID`、`CSLITE_AGENT_ID`、`CSLITE_REGISTERED_SERVER` 原子写回单一 `config.env`。

- **必填字段**：`name`、`platform`（`linux`/`openwrt`/`macos`/`windows`/`android`）、`version`
- **可选字段**：`arch`、`os_version`、`hostname`、`device_id`、`api_key`
- **响应**：`{ agent_id, device_id, heartbeat_interval, poll_interval }`

---

## 2. 心跳上报：`POST /api/agent/heartbeat`

定期上报主机遥测指标（`cpu_usage`、`memory_used`/`memory_total`/`memory_percent`、`disk_usage`/`disk_total`、`network_in`/`network_out`、`load_avg`、`uptime`、接口 IP 列表）。

- **响应**：`{ status: "ok", next_heartbeat, poll_interval }`
- **`40010` 自愈**：若设备已在控制台删除并返回 `40010`（`DEVICE_NOT_FOUND`），Agent 自动清除 `config.env` 中的注册身份并重新发起注册。

---

## 3. 拉取命令：`GET` / `POST /api/agent/commands`

参数：`agent_id`（必填）、`limit`（可选，`1`~`20`，默认 `5`）。

服务端原子拉取流程：
1. 惰性回收全局超时执行记录（`reapTimedOutExecutions`）；
2. 惰性实例化该设备及其所属分组到期的 `once` / `cron` 定时命令；
3. 使用 `UPDATE execution_results SET status = 'running' ... WHERE id = ? AND status = 'queued'` 原子认领；
4. 对 `devices.last_seen` 进行 30 秒节流刷新。

---

## 4. 上报结果：`POST /api/agent/result`

参数：`execution_id`、`device_id`、`status`（`completed`/`failed`/`timeout`/`cancelled`），可选 `result_id`、`exit_code`、`output`（服务端上限 `256 KiB`）、`log`（Base64 编码完整日志）、`completed_at`。

若任务在上报前已被取消或超时回收，返回 `{ status: "received", logged: false }`，保证状态机幂等不回退。

---

## 5. 自愈与退避特性

- **快轮询突发（Fast-Poll Burst）**：执行完命令后进入 15 秒的 `1s` 短轮询窗口，提升交互终端连续输入响应速度。
- **指数退避重试**：遇网络抖动或 `5xx`/`429` 时自动指数退避（Rust 端 `0.5s -> 1s -> 2s -> 4s`，Lite 端 `1s -> 2s -> 4s`），对 `4xx` 确定性错误快速失败。
