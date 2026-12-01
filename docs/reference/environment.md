# 环境变量与配置参考

> **配置源码**: [`server/src/config.ts`](../../server/src/config.ts)、[`agent-rs/src/config.rs`](../../agent-rs/src/config.rs)

---

## 一、服务端环境变量

### 1. 数据库配置

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CSLITE_DB_DRIVER` | `sqlite` | 数据库驱动：`sqlite`、`mysql` 或 `turso`（Node / SCF） |
| `CSLITE_DB_PATH` | `./data/cslite.db` | SQLite 文件路径（SCF 无外部库时回退 `/tmp/cslite.db`） |
| `CSLITE_DB_DSN` | - | MySQL 连接串（如 `mysql://user:pass@127.0.0.1:3306/cslite`） |
| `MYSQL_HOST` / `MYSQL_PORT` | `3306` | 分项 MySQL 主机与端口 |
| `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE` | - | 分项 MySQL 凭据与库名 |
| `MYSQL_SSL` | `false` | 是否对 `mysql2` 启用 TLS |
| `CSLITE_MYSQL_POOL_SIZE` | `3` | MySQL 连接池最大连接数 |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | - | Turso / libSQL HTTP 地址与访问令牌（全运行时通用） |

> Cloudflare Workers 环境下通过 `server/wrangler.toml` 绑定 `DB`（D1）与可选 `RELEASES_BUCKET`（R2）。

### 2. 服务、域名与 HTTPS/HTTP 分层

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `SCF_SERVER_PORT` / `PORT` / `CSLITE_PORT` | `9000` | Node / Docker / SCF Web 函数监听端口（按此优先级） |
| `PUBLIC_BASE_URL`（别名 `CSLITE_PUBLIC_BASE_URL`） | - | 外部访问基址（如 `https://cs.example.com`），用于 CSRF 校验与外链生成 |
| `CSLITE_AGENT_BASE_URL` | 自动推导 `http://` | 显式覆盖下发给 Agent 的纯 HTTP 基址 |
| `CSLITE_FORCE_WEB_HTTPS` | `false` | 设为 `true` 时，浏览器/管理 API 的 `http://` 请求返回 `301` 跳转 `https://`，同时保持 `/api/agent/*`、`/i`、`/u`、`/t-XXXXXX` 纯 HTTP 直连 |
| `CSLITE_VERSION` | `4.0.0` | `/api/system/info` 展示的服务端版本号 |
| `CSLITE_AGENT_VERSION` | `agent/VERSION` | 默认目标 Agent 版本号 |
| `CSLITE_TIMEZONE` / `TZ` | - | 默认时区（IANA 名称，如 `Asia/Shanghai`；可在面板设置页动态覆盖） |
| `CSLITE_LOG_RETENTION_DAYS` | `30` | 日志保留天数（`0` 禁用自动清理；可在面板设置页动态覆盖） |

### 3. 认证、安全与限流

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CSLITE_ADMIN_USERNAME` / `CSLITE_ADMIN_PASSWORD` | `admin` / `admin` | 首次建表初始化的管理员账号密码（生产必改） |
| `CSLITE_ENCRYPTION_KEY`（别名 `CSLITE_SECRET`） | - | 32+ 位主密钥，用于 AES-GCM 密封 `api_keys.key_secret` |
| `CSLITE_ORIGIN_SECRET` | - | CDN 回源鉴权密钥；启用后未携带匹配请求头的请求直接返回 `403` |
| `CSLITE_ORIGIN_SECRET_HEADER` | `x-cslite-origin-secret` | 回源鉴权请求头名 |
| `CSLITE_SESSION_TTL` | `604800` | 会话有效期（秒，默认 7 天） |
| `CSLITE_COOKIE_SECURE` | 自动检测 | `true` / `false`，强制覆盖 `cslite_session` 的 `Secure` 属性 |
| `CSLITE_ALLOW_REGISTRATION` | `true` | 是否允许未预绑定设备注册（推荐生产设为 `false`；支持面板覆盖） |
| `CSLITE_DOWNLOAD_KEY_HOURLY_LIMIT` | `10` | 单个 API Key 每小时下载 Release 资产上限 |
| `CSLITE_DOWNLOAD_GLOBAL_DAILY_LIMIT` | `500` | 全局每日下载 Release 资产上限 |

### 4. Agent 调度与 Release 同步

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `CSLITE_HEARTBEAT_INTERVAL` | `60` | 默认下发心跳间隔（秒）；在线判定阈值为 `max(interval * 3, 90)` |
| `CSLITE_POLL_INTERVAL` | `10` | 默认下发轮询间隔（秒）；Serverless 建议设为 `60` |
| `CSLITE_DEFAULT_TIMEOUT` | `1800` | 命令未显式指定超时时的默认超时秒数 |
| `CSLITE_AUTO_UPGRADE` | `true` | 是否允许自动升级（支持面板覆盖） |
| `CSLITE_GITHUB_REPO` | `XRSec/Cslite` | Release 同步源 GitHub 仓库 |
| `CSLITE_GITHUB_TOKEN`（别名 `GITHUB_TOKEN`） | - | 访问 GitHub Releases API 的 PAT（支持面板覆盖） |

---

## 二、Agent 配置与环境变量

解析优先级：**CLI 参数 > 环境变量 > 单一配置文件 `config.env`**。

| 环境变量 | 兼容别名 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `CSLITE_SERVER` | `AGENT_SERVER` | - | 服务端 URL（推荐纯 HTTP，如 `http://cs.example.com`） |
| `CSLITE_API_KEY` | `AGENT_API_KEY`、`AGENT_KEY` | - | 设备绑定密钥（`ak_dev_...`）或全局密钥（`ak_live_...`） |
| `CSLITE_NAME` | `AGENT_NAME` | 主机名 | 设备显示名称 |
| `CSLITE_DEVICE_ID` | `AGENT_DEVICE_ID` | 自动写回 | 绑定的设备 ID |
| `CSLITE_AGENT_ID` | - | 自动写回 | 服务端分配的 Agent ID |
| `CSLITE_REGISTERED_SERVER` | - | 自动写回 | 上次成功注册的服务端基址 |
| `CSLITE_POLL_INTERVAL` | - | `5` | 本地轮询间隔（秒，未覆写时遵循服务端下发值） |
| `CSLITE_HEARTBEAT_INTERVAL` | `AGENT_INTERVAL` | `60` | 本地心跳间隔（秒） |
| `CSLITE_LOG_LEVEL` | `AGENT_LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |
| `CSLITE_CONFIG_DIR` / `CSLITE_CONFIG` | - | 按平台默认 | 自定义配置目录或 `config.env` 路径 |
| `CSLITE_HTTP_CLIENT` | - | 自动探测 | 仅 Lite 脚本生效：强制指定 `curl`/`wget`/`uclient-fetch` |
