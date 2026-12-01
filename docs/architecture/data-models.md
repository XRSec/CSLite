# 数据模型与数据库 Schema

> **权威源码**: [`server/src/db/schema.ts`](../../server/src/db/schema.ts)、[`server/migrations/0001_init.sql`](../../server/migrations/0001_init.sql)、[`server/migrations/0002_v1_3_schema.sql`](../../server/migrations/0002_v1_3_schema.sql)、[`shared/types.ts`](../../shared/types.ts)

服务端通过统一的 `SqlDriver` 抽象（[`server/src/db/driver.ts`](../../server/src/db/driver.ts)）同时兼容 **SQLite**（`node:sqlite` / Cloudflare D1 / Turso）与 **MySQL 8.x**（`mysql2`）。所有查询禁止使用方言专属语法（如 `JSON_CONTAINS`），多对多关联均通过规范化中间表实现。

---

## ER 关系图

```mermaid
erDiagram
    users ||--o{ sessions : has
    users ||--o{ api_keys : owns
    users ||--o{ groups : creates
    users ||--o{ devices : owns
    users ||--o{ commands : creates
    users ||--o{ audit_logs : triggers
    users ||--o{ auth_codes : issues
    devices ||--o{ device_groups : belongs_to
    groups ||--o{ device_groups : contains
    devices ||--o| agents : binds
    devices ||--o{ api_keys : scoped_key
    devices ||--o{ auth_codes : enrolls
    devices ||--o{ device_logs : emits
    devices ||--o{ device_upgrade_skips : skips
    commands ||--o{ command_targets : targets
    commands ||--o{ executions : schedules
    executions ||--o{ execution_results : produces
    devices ||--o{ execution_results : executes
```

---

## 核心表结构（共 16 张表）

### 1. `users`（用户表）
| 字段 | SQLite / MySQL 类型 | 说明 | 约束 |
| :--- | :--- | :--- | :--- |
| `id` | INTEGER / INT AUTO_INCREMENT | 用户唯一 ID | `PRIMARY KEY` |
| `username` | TEXT / VARCHAR(191) | 用户名 | `NOT NULL UNIQUE` |
| `password_hash` | TEXT / VARCHAR(255) | PBKDF2-SHA256（100,000 次迭代） | `NOT NULL` |
| `email` | TEXT / VARCHAR(255) | 邮箱 | `NOT NULL DEFAULT ''` |
| `role` | INTEGER / INT | `0` 普通用户，`1` 管理员 | `NOT NULL DEFAULT 0` |
| `created_at` / `updated_at` | TEXT / VARCHAR(32) | ISO-8601 UTC 时间 | `NOT NULL` |

### 2. `sessions`（会话表）
| 字段 | 类型 | 说明 | 约束 |
| :--- | :--- | :--- | :--- |
| `id` | TEXT / VARCHAR(64) | 会话 ID（`sess_...`） | `PRIMARY KEY` |
| `user_id` | INTEGER / INT | 归属用户 ID | `NOT NULL` + 索引 |
| `token_hash` | TEXT / VARCHAR(128) | Session Token SHA-256 摘要 | `NOT NULL UNIQUE` |
| `expires_at` | TEXT / VARCHAR(32) | 过期时间（ISO-8601 UTC） | `NOT NULL` + 索引 |
| `created_at` | TEXT / VARCHAR(32) | 创建时间 | `NOT NULL` |

### 3. `api_keys`（API 密钥表）
| 字段 | 类型 | 说明 | 约束 |
| :--- | :--- | :--- | :--- |
| `id` | TEXT / VARCHAR(64) | 密钥 ID（`key_...`） | `PRIMARY KEY` |
| `user_id` | INTEGER / INT | 归属用户 ID | `NOT NULL` + 索引 |
| `name` | TEXT / VARCHAR(191) | 备注名称 | `NOT NULL` |
| `key_hash` | TEXT / VARCHAR(128) | `ak_live_*` 或 `ak_dev_*` 的 SHA-256 摘要 | `NOT NULL UNIQUE` |
| `key_prefix` | TEXT / VARCHAR(32) | 脱敏展示前缀 | `NOT NULL` |
| `device_id` | TEXT / VARCHAR(64) | 绑定的设备 ID（非空表示单机绑定密钥 `ak_dev_*`，为空表示全局管理密钥 `ak_live_*`） | 可空 + 索引 |
| `key_secret` | TEXT / VARCHAR(512) | 经 `CSLITE_ENCRYPTION_KEY` AES-GCM 密封的单机密钥（用于重新生成安装命令） | 可空 |
| `last_used` | TEXT / VARCHAR(32) | 最近使用时间（5 分钟节流更新） | 可空 |
| `created_at` | TEXT / VARCHAR(32) | 创建时间 | `NOT NULL` |

### 4. `groups`（设备分组表）
- `id` (`grp_...` PK), `name`, `description`, `created_by` (索引), `created_at`, `updated_at`。

### 5. `device_groups`（设备-分组多对多关联表）
- 复合主键 `(device_id, group_id)`，索引 `idx_device_groups_group_id (group_id)`，`created_at`。
- 迁移时自动从旧列 `devices.group_id` 幂等回填。

### 6. `devices`（设备表）
- `id` (`dev_...` PK), `name`, `platform`, `arch`, `os_version`, `hostname`, `status` (索引), `owner_id` (索引), `group_id` (兼容主分组, 索引), `ip_address`, `agent_id` (索引), `agent_version`, `metrics_json` (最新 `DeviceMetrics` JSON), `last_seen`, `expires_at`, `created_at`, `updated_at`。
- 输出给前端的在线状态由 `last_seen` 与 `max(heartbeat_interval * 3, 90)` 秒实时计算。

### 7. `agents`（Agent 实例表）
- `id` (`agent_...` PK), `device_id` (`UNIQUE`), `owner_id` (索引), `version`, `status` (`active`), `last_heartbeat`, `heartbeat_metrics`, `created_at`, `updated_at`。

### 8. `commands`（命令定义表）
- `id` (`cmd_...` PK), `name`, `type` (`immediate`/`once`/`cron`, 索引), `schedule`, `content` (TEXT/MEDIUMTEXT), `target_type` (`devices`/`groups`), `target_ids_json`, `timeout` (默认 `1800`), `shell`, `retry_policy_json`, `env_vars_json`, `status`, `next_run_at` (联合索引 `(status, next_run_at)`), `created_by` (索引), `created_at` (索引), `updated_at`。

### 9. `command_targets`（命令目标关联表）
- 复合主键 `(command_id, target_type, target_id)`，索引 `idx_command_targets_lookup (target_type, target_id)`。

### 10. `executions`（执行批次表）
- `id` (`exec_...` PK), `command_id` (索引), `status` (索引), `scheduled_for`, `started_at`, `completed_at`, `created_at`。
- 唯一约束 `UNIQUE (command_id, scheduled_for)` 保证惰性定时触发幂等防重。

### 11. `execution_results`（单设备执行结果表）
- `id` (`res_...` PK), `execution_id` (索引), `command_id` (索引), `device_id`, `status`, `exit_code`, `output`, `log_content` (上限 `256 KiB`), `timeout_at`, `started_at`, `completed_at`, `created_at` (索引), `updated_at`。
- 唯一约束 `UNIQUE (execution_id, device_id)`，索引 `(device_id, status)`、`(status, timeout_at)`。

### 12. `device_logs`（设备事件日志表）
- `id` (`dlog_...` PK), `device_id`, `type` (`register`/`heartbeat`/`command_result`/`command_timeout`/`upgrade` 等), `timestamp`, `message`, `metadata_json`。
- 索引：`(device_id, timestamp)`、`(timestamp)`、`(type, timestamp)`（支撑日志分页与健康时间轴查询）。

### 13. `audit_logs`（用户审计日志表）
- `id` (`alog_...` PK), `user_id`, `username`, `action`, `target_id`, `ip`, `detail`, `timestamp`。
- 索引：`(user_id, timestamp)`、`(timestamp)`。

### 14. `system_settings`（运行时动态配置表）
- `key_name` (`PRIMARY KEY`), `value`, `updated_at`。
- 持久化管理员在 Web 设置页修改的运行时覆盖项（优先级高于环境变量，含时区、轮询/心跳周期、自动注册开关、自动升级开关、日志保留天数、GitHub Token、Release 存储配置等）。

### 15. `auth_codes`（6 位 TOTP 授权码表）
- `id` (`PRIMARY KEY`), `device_id` (索引), `user_id`, `totp_secret`, `api_key_secret`, `remaining_uses` (默认 `5`), `max_uses` (默认 `5`), `failed_attempts` (默认 `0`), `expires_at` (索引), `created_at`。
- 支撑 `/t-XXXXXX` 短链快速授权安装。

### 16. `device_upgrade_skips`（设备升级跳过记录表）
- 复合主键 `(device_id, version, sha256)`，`reason`, `created_at`。
- 记录某设备升级失败或校验异常的版本，防止自动升级死循环反复尝试损坏/不兼容构建。
