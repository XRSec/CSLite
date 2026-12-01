# 路线图与版本状态

> **当前发布版本**: `v1.3.1`

---

## 已完成（截至 `v1.3.1`）

- **多运行时控制面**：`TypeScript + Hono` 统一核心，支持 Node.js（`node:sqlite`/MySQL/Turso）、Cloudflare Workers（D1/R2/Turso）与腾讯云 SCF（Web 函数 + 事件函数）。
- **认证、安全与分层路由**：
  - PBKDF2-SHA256 密码哈希、HttpOnly `cslite_session` Cookie + CSRF 校验、Bearer Token、`ak_live_*` 全局密钥、`ak_dev_*` 设备单机绑定密钥（AES-GCM 密封）。
  - 6 位 TOTP 授权码短链（`/t-XXXXXX`）。
  - 前后端 HTTPS 与 Agent 纯 HTTP 分层（`CSLITE_FORCE_WEB_HTTPS`）、CDN 回源鉴权（`CSLITE_ORIGIN_SECRET`）与资产下载双层限流。
- **单进程 Rust Agent 与资产分发**：
  - 废弃 `cslite-daemon`，全面切换至零外部依赖纯 HTTP 单二进制 `cslite-agent` + 单一 `config.env`。
  - 15 秒预检存活验证自升级 + `device_upgrade_skips` 防死循环。
  - Cloudflare R2 / 腾讯云 COS / GitHub Releases 资产分发与 Release 流水线自动同步。
- **Vue 3 前端与可观测性**：
  - 9 个核心视图全量迁移至 Vue 3 + Composables，支持每用户 SWR 本地缓存、`since`/`active_ids` 增量同步与哈希资源 1 年不可变缓存。
  - 60 格轮询健康脉搏条、`1h / 24h / 7d / 30d` 健康趋势、在线终端、批量执行 + Output Diff、日志中心与自动清理保留策略。
  - 中英双语界面（默认跟随浏览器首选语言，支持顶栏图标与设置页一键切换）。
- **AI 原生集成**：服务端无状态 Streamable HTTP `/mcp` + `/.well-known/mcp.json` 自动发现 + 本地 stdio MCP + `cslite-remote` Skill。

---

## 后续规划（Roadmap）

- **细粒度 RBAC 与只读审计员角色**：在现有 `USER / ADMIN` 两级角色基础上，扩展只读观测员与分组级授权。
- **告警与 Webhook 通知**：支持设备离线、连续心跳超时、定时任务失败的 Webhook / Telegram / 飞书 / 邮件推送。
- **灰度升级与批次编排**：支持按分组/比例分批推送 Agent 版本并基于健康回传自动暂停异常批次。
- **审计与日志外部归档**：支持将超期日志按日导出归档至 R2 / COS 对象存储。
