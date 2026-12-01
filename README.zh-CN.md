<div align="center">

# CSLite

**轻量级多运行时节点控制与批量执行平台**

[English](./README.md) | 简体中文 | [文档总索引](./docs/README.md)

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.5-339933?logo=node.js&logoColor=white)](#环境准备)
[![Rust](https://img.shields.io/badge/Rust-stable-000000?logo=rust&logoColor=white)](#环境准备)
[![TypeScript](https://img.shields.io/badge/TypeScript-Hono%20%2B%20Vue%203-3178C6?logo=typescript&logoColor=white)](#核心特性)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

<img src="./docs/screenshots/01-devices.png" alt="CSLite 主机管理" width="100%" />

</div>

---

CSLite 面向资源受限设备与无服务器（Serverless）场景打造：零 Redis、零外部消息队列。服务端采用纯 Web Standards 架构（`TypeScript + Hono`），可无缝部署至 **Node.js / Docker**、**Cloudflare Workers + D1（+ R2）** 与 **腾讯云 SCF**；客户端探针提供零外部依赖的单进程 Rust 二进制（`cslite-agent`）以及 OpenWrt/PowerShell 极简脚本版，全面适配 **Linux**、**OpenWrt**、**Alpine**、**macOS**、**Windows** 与 **Android（Termux）**。

---

## 核心特性

- **多运行时服务端（`server/`）**
  - **Node.js / Docker**：Node `>= 22.5` 内置 `node:sqlite` 开箱即用，亦支持 MySQL 8.x 与 Turso HTTP。
  - **Cloudflare Workers**：原生绑定 D1 数据库与可选 R2 资产存储桶（`RELEASES_BUCKET`），零 Node 运行时依赖。
  - **腾讯云 SCF + CDN**：支持 Web 函数（`scf_bootstrap`）与 APIGW 事件函数（`scf.main_handler`），内置回源密钥保护。
  - **前后端 HTTPS / Agent 纯 HTTP 分层**：通过 `CSLITE_FORCE_WEB_HTTPS=true` 对浏览器和管理 API 强制 301 跳转 HTTPS，同时对 `/api/agent/*`、`/i`、`/u`、`/t-XXXXXX` 保留纯 HTTP 直连，彻底消除嵌入式设备的 TLS 体积与证书兼容负担。
- **零外部依赖 Vue 3 前端（`web/`）**
  - 内联 HTML 壳 + 哈希化 `/assets/*.js` 与 `/assets/*.css`（1 年 `immutable` 缓存 + 弱 ETag），无外部字体或 CDN 依赖。
  - **中英双语支持**：默认跟随浏览器首选语言（`navigator.languages`），支持在顶部栏图标一键切换及在设置页调整。
  - **运维与可观测性**：按用户隔离的 SWR 本地缓存、`since`/`active_ids` 增量同步、60 格轮询健康脉搏条、`1h / 24h / 7d / 30d` 健康时间轴、在线终端、批量执行与逐行 **Output Diff**、Cron 定时任务、日志中心与自动清理。
- **单进程跨平台探针（`agent-rs/` & `agent/`）**
  - **单二进制 + 单配置文件**：纯标准库 Rust `cslite-agent`（无 `cslite-daemon` 守护层、无第三方 HTTP/TLS 依赖），直接由 `systemd`、OpenWrt `procd` + UCI、OpenRC、`launchd` 或 Windows SCM 托管；所有连接与注册身份统一保存在单一 `config.env`。
  - **安全自升级与资产分发**：15 秒新版本预检存活验证后再原子替换，支持 Cloudflare R2 / 腾讯云 COS / GitHub Releases 分发。
  - **6 位 TOTP 授权码短链（`/t-XXXXXX`）**：免手动复制长密钥，扫码或输入短链快速接入新设备。
- **AI 与自动化原生支持（`mcp/` & `skills/`）**
  - 服务端原生暴露无状态 Streamable HTTP MCP 端点（`/mcp`）与 `/.well-known/mcp.json` 自动发现卡片，并配套本地 stdio MCP 与 `cslite-remote` Agent Skill。

---

## 快速开始

### 环境准备

- **Node.js `>= 22.5`**（内置 `node:sqlite`）
- **Rust 工具链（`cargo` / `rustc`）**（仅本地编译 `agent-rs` 时需要）

### 本地启动

```bash
make install   # 安装依赖
make dev       # 构建前端与内嵌脚本并启动本地开发服务（默认 ./data/cslite.db）
```

访问 `http://127.0.0.1:9000`，默认管理员账号 `admin` / `admin`（生产环境务必通过 `CSLITE_ADMIN_PASSWORD` 覆盖）。

### 常用 `Makefile` 命令

```bash
make build-web          # 拼装探针脚本并构建 Vue 3 前端 -> server/src/ui-bundle.ts
make typecheck          # TypeScript + vue-tsc 类型检查
make check-size         # 检查源码与脚本行数预算
make dev-worker         # 本地运行 Cloudflare Workers (wrangler dev)
make deploy-worker      # 构建前端并部署至 Cloudflare Workers
make build-scf          # 打包腾讯云 SCF 部署包 -> deploy/scf/dist/cslite-scf.zip
make build-agent        # 编译当前平台 Rust cslite-agent 二进制
make build-agent-all    # 交叉编译 Linux musl (amd64/arm64/armv7) -> dist/agent/
make build-openwrt-ipk  # 构建 OpenWrt .ipk 安装包 -> dist/openwrt/
make docker-build       # 构建多阶段 Node 22 Alpine 镜像
make test               # 全量验证（build-web + typecheck + vitest + cargo test）
```

---

## 文档导航

完整目录见 **[`docs/README.md`](./docs/README.md)**：

- **架构设计**：[系统总览](./docs/architecture/overview.md) · [数据模型（16 张表）](./docs/architecture/data-models.md) · [Agent 生命周期与自升级](./docs/architecture/agent-lifecycle.md) · [Web 前端架构](./docs/architecture/web-ui.md)
- **部署与安全**：[Node.js & Docker](./docs/deploy/node-docker.md) · [Cloudflare Workers + D1 + R2](./docs/deploy/cloudflare-workers.md) · [腾讯云 SCF + CDN](./docs/deploy/tencent-scf.md) · [跨平台 Agent 部署](./docs/deploy/agents.md) · [安全加固指南](./docs/deploy/security-hardening.md)
- **接口与契约参考**：[权限与认证](./docs/reference/api/permissions.md) · [认证 API](./docs/reference/api/auth.md) · [设备与分组 API](./docs/reference/api/devices.md) · [命令与日志 API](./docs/reference/api/commands.md) · [系统与存储 API](./docs/reference/api/system.md) · [Agent 协议](./docs/reference/agent-protocol.md) · [MCP 与 Skill](./docs/reference/mcp-and-skills.md) · [环境变量](./docs/reference/environment.md) · [错误码](./docs/reference/error-codes.md)
- **开发与演进**：[架构不变量与最佳实践](./docs/development/invariants.md) · [路线图与版本状态](./docs/development/roadmap.md)
