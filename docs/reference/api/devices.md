# 设备与分组 API

> **路由前缀**: `/api/devices`、`/api/groups`（源码：[`server/src/routes/devices.ts`](../../../server/src/routes/devices.ts)、[`server/src/routes/groups.ts`](../../../server/src/routes/groups.ts)）

---

## 1. 设备管理（`/api/devices`）

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/devices` | 登录用户 | 列表查询，支持 `status`、`search`、`group`、`page`、`per_page`、`since`、`active_ids` 增量同步 |
| `POST` | `/api/devices` | 登录用户 | 预创建设备槽位，自动生成单机绑定密钥（`ak_dev_*`）与多平台安装命令 |
| `GET` | `/api/devices/:id` | 登录用户 | 获取设备详情、接口 IP、最新遥测指标与分组归属 |
| `PUT` / `PATCH` | `/api/devices/:id` | 登录用户 | 更新设备名称、分组绑定等元数据 |
| `DELETE` | `/api/devices/:id` | 登录用户 | 删除单个设备及其绑定凭据 |
| `POST` | `/api/devices/batch-delete` | 登录用户 | 批量删除设备 |
| `GET` | `/api/devices/:id/health-history` | 登录用户 | 查询单机健康时间轴（支持 `1h` / `24h` / `7d` / `30d` 窗口） |
| `GET` | `/api/devices/health-history` | 登录用户 | 批量查询集群/设备列表健康趋势 |
| `POST` | `/api/devices/:id/upgrade` | 登录用户 | 向指定设备下发自升级指令 |
| `POST` | `/api/devices/:id/auth-code` | 登录用户 | 为设备生成 6 位 TOTP 授权码短链（`/t-XXXXXX`） |

### 增量同步机制
前端 `useFleet` 在轮询设备列表时可携带 `since=<ISO8601>` 与 `active_ids=<comma-separated>`，服务端仅返回变更设备与已移除设备 ID，显著降低 D1 读行数与响应体积。

---

## 2. 分组管理（`/api/groups`）

设备与分组支持多对多关联（存储于 `device_groups` 表，同时兼容主分组字段 `devices.group_id`）。

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/groups` | 登录用户 | 列出分组及成员计数 |
| `POST` | `/api/groups` | 登录用户 | 创建分组（`name`、`description`） |
| `PUT` | `/api/groups/:id` | 登录用户 | 更新分组名称或描述 |
| `PUT` | `/api/groups/:id/devices` | 登录用户 | 批量将设备加入分组（`{ "device_ids": [...] }`） |
| `DELETE` | `/api/groups/:id/devices` | 登录用户 | 批量从分组移除设备（`{ "device_ids": [...] }`） |
| `DELETE` | `/api/groups/:id` | 登录用户 | 删除分组并解除成员关联 |
