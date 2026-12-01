# 系统信息、动态配置与存储 API

> **路由前缀**: `/api/system`（源码：[`server/src/routes/system.ts`](../../../server/src/routes/system.ts)、[`server/src/lib/runtime-settings.ts`](../../../server/src/lib/runtime-settings.ts)）

---

## 接口总览

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/system/info` | 公开 | 获取运行时类型、服务端/Agent 版本、数据库方言、当前有效轮询/心跳/时区/保留期配置与 R2 绑定状态 |
| `PUT` / `PATCH` | `/api/system/settings` | 管理员 | 更新运行时配置覆盖项（写入 `system_settings` 表，优先级高于环境变量） |
| `GET` | `/api/system/release-storage` | 管理员 | 查看当前 Agent Release 资产存储配置（R2 / 腾讯云 COS / GitHub） |
| `POST` | `/api/system/cleanup` | 管理员 | 立即执行日志保留策略清理（按 `log_retention_days` 清理过期 `device_logs`、`audit_logs`、`execution_results`） |

---

## 运行时配置优先级

所有可动态调整的系统设置遵循统一优先级：

**数据库 `system_settings`（面板设置页修改） > 环境变量（`wrangler.toml` / `.env`） > 内置默认值**

支持在线调整的核心配置项包括：
- `timezone`（默认展示与 Cron 计算时区，IANA 名称如 `Asia/Shanghai`）
- `heartbeat_interval` / `poll_interval`（下发给 Agent 的默认心跳与轮询周期）
- `allow_registration`（是否允许未预绑定设备自动注册）
- `auto_upgrade`（是否允许下发/启用自动升级策略）
- `log_retention_days`（日志保留天数，`0` 表示禁用自动清理）
- `github_token`（用于访问 GitHub Releases API 避免匿名速率限制）
- `release_storage`（R2 / 腾讯云 COS 资产分发配置）
