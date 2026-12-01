# 命令调度与日志 API

> **路由前缀**: `/api/commands`、`/api/logs`（源码：[`server/src/routes/commands.ts`](../../../server/src/routes/commands.ts)、[`server/src/routes/logs.ts`](../../../server/src/routes/logs.ts)）

---

## 1. 命令与定时任务（`/api/commands`）

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/commands` | 登录用户 | 创建命令：`immediate`（立即执行）、`once`（定时单次）或 `cron`（5 字段时区感知周期任务） |
| `GET` | `/api/commands` | 登录用户 | 分页查询命令列表（支持 `type`、`status`、`search` 筛选） |
| `GET` | `/api/commands/:id` | 登录用户 | 获取命令详情、执行批次历史与各设备执行结果 |
| `PUT` | `/api/commands/:id` | 登录用户 | 更新定时/周期命令配置（重新计算 `next_run_at`） |
| `GET` | `/api/commands/:id/results` | 登录用户 | 分页查询指定命令的单设备执行结果明细 |
| `POST` | `/api/commands/:id/cancel` | 登录用户 | 取消排队/运行中的命令 |
| `POST` | `/api/commands/:id/pause` | 登录用户 | 暂停 `cron`/`once` 定时任务 |
| `POST` | `/api/commands/:id/resume` | 登录用户 | 恢复已暂停的定时任务 |
| `DELETE` | `/api/commands/:id` | 登录用户 | 删除命令及其历史执行记录 |

### 创建命令示例：`POST /api/commands`
```json
{
  "name": "Disk Check",
  "type": "immediate",
  "content": "df -h",
  "target_type": "devices",
  "target_ids": ["dev_0123456789abcdef"],
  "timeout": 60,
  "shell": "sh",
  "env_vars": { "LC_ALL": "C" }
}
```
- `type = "cron"` 时必填 5 字段 `schedule`（如 `0 */6 * * *`），按服务端有效时区计算 `next_run_at`。
- `type = "once"` 时可传 ISO-8601 `schedule`，若早于当前时间则立即实例化执行。

---

## 2. 日志中心（`/api/logs`）

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/logs/command` | 登录用户 | 查询命令执行日志（支持 `device_id`、`status`、`page`、`per_page`） |
| `GET` | `/api/logs/device` | 登录用户 | 查询设备事件日志（`register`、`heartbeat`、`command_result`、`upgrade` 等） |
| `GET` | `/api/logs/user` | 管理员 | 查询用户操作审计日志（登录、建机、改密、设置变更等） |
| `GET` | `/api/logs/download/:result_id` | 登录用户 | 下载单次执行结果的纯文本完整输出日志（上限 `256 KiB`） |
