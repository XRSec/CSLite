# CSLite 文档总索引

> **适用版本**: `v1.3.1`（服务端契约 `v1` / Agent `v1.3.1`）  
> **仓库入口**: [English README](../README.md) · [简体中文 README](../README.zh-CN.md)

本文档目录按 **单一事实源（SSOT）** 原则组织：架构、部署、接口参考、开发规范各归其位，避免多处重复维护导致的文档漂移。

---

## 1. 架构设计（`architecture/`）

| 文档 | 内容摘要 |
| :--- | :--- |
| [系统架构总览](./architecture/overview.md) | 多运行时 Hono 控制面、HTTPS/HTTP 分层路由、无 Redis 惰性调度与状态收敛 |
| [数据模型与 Schema](./architecture/data-models.md) | 16 张核心表完整字段定义、ER 图与 SQLite/MySQL 方言兼容规则 |
| [Agent 生命周期与自升级](./architecture/agent-lifecycle.md) | 单进程 `cslite-agent`、统一 `config.env`、15 秒预检自升级、R2/COS 资产分发与 `/t-XXXXXX` 授权码 |
| [Web 前端架构](./architecture/web-ui.md) | Vue 3 + Composables、SWR 本地缓存、增量同步、中英双语 i18n 与哈希静态资源缓存 |

## 2. 部署与安全（`deploy/`）

| 文档 | 内容摘要 |
| :--- | :--- |
| [Node.js 与 Docker 部署](./deploy/node-docker.md) | 本地 `node:sqlite`、Docker 多阶段镜像、MySQL 8.x 与 Turso 配置 |
| [Cloudflare Workers + D1 + R2](./deploy/cloudflare-workers.md) | Fork 导入 / Wrangler CLI 部署、R2 资产桶、国内腾讯云 CDN + 海外直连分线路与 HTTP/HTTPS 分层 |
| [腾讯云 SCF + CDN 部署](./deploy/tencent-scf.md) | Web 函数 / 事件函数打包上传、MySQL/Turso、回源鉴权与零 CLS 计费避坑 |
| [跨平台 Agent 部署](./deploy/agents.md) | Linux (`systemd`/`OpenRC`)、OpenWrt (`procd`/UCI/Lite/`.ipk`)、macOS (`launchd`)、Windows (SCM)、Android 与 CLI 速查 |
| [安全加固与防扫描规则](./deploy/security-hardening.md) | 应用层零 DB 前置拦截、最小权限密钥、Cloudflare WAF / Rate Limiting 与腾讯云 CDN 防刷配置 |

## 3. 协议与契约参考（`reference/`）

| 文档 | 内容摘要 |
| :--- | :--- |
| [权限与认证机制](./reference/api/permissions.md) | Session Cookie + CSRF、Bearer、`ak_live_*`、`ak_dev_*` 权限矩阵 |
| [认证与用户 API](./reference/api/auth.md) | `/api/auth/*`（登录、改密、API Key、用户管理）与 `/t-XXXXXX` 授权码 |
| [设备与分组 API](./reference/api/devices.md) | `/api/devices/*`（含 `since`/`active_ids` 增量同步、健康历史、升级触发）与 `/api/groups/*` |
| [命令与日志 API](./reference/api/commands.md) | `/api/commands/*`（`immediate`/`once`/`cron`）与 `/api/logs/*` |
| [系统设置与存储 API](./reference/api/system.md) | `/api/system/info`、运行时设置覆盖、R2/COS 资产存储配置与日志清理 |
| [Agent 通信协议](./reference/agent-protocol.md) | `/api/agent/*`（注册、心跳、拉取、上报、升级状态、Release 同步与下载） |
| [MCP 与 Agent Skill](./reference/mcp-and-skills.md) | 远程 Streamable HTTP `/mcp`、`/.well-known/mcp.json`、本地 stdio MCP 与 `cslite-remote` Skill |
| [环境变量参考](./reference/environment.md) | 全量 Server & Agent 环境变量（对齐 `server/src/config.ts` 与 `agent-rs/src/config.rs`） |
| [错误码参考](./reference/error-codes.md) | 统一信封 `ApiEnvelope<T>` 与 `ErrorCode` 枚举（对齐 `shared/types.ts`） |

## 4. 开发规范与演进（`development/`）

| 文档 | 内容摘要 |
| :--- | :--- |
| [架构不变量与最佳实践](./development/invariants.md) | 跨运行时约束、SQL 方言红线、脚本单文件原则与代码阅读坐标（给人与 AI 共同使用） |
| [路线图与版本状态](./development/roadmap.md) | `v1.3.1` 已落地能力清单与后续规划 |
