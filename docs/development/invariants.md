# 架构不变量与开发最佳实践

本文档汇总 CSLite 不可违背的工程红线与阅读坐标（同时面向人类开发者与 AI 助手）。

---

## 1. 核心架构不变量（Hard Invariants）

1. **零外部中间件**：服务端基于 `TypeScript + Hono`，严禁引入 Redis、独立消息队列或常驻后台调度守护进程；调度必须保持无状态惰性触发与数据库原子抢占。
2. **多运行时隔离红线**：[`server/src/app.ts`](../../server/src/app.ts) 及 `server/src/routes/*`、`server/src/lib/*`、`server/src/middleware/*` **严禁**导入 Node 专属模块（如 `node:fs`、`node:crypto`）或 `mysql2`，确保 Cloudflare Workers 零依赖打包。
3. **跨数据库方言兼容**：所有 SQL 必须同时兼容 SQLite（`node:sqlite` / D1 / Turso）与 MySQL 8.x，严禁使用方言专属函数（如 `JSON_CONTAINS`）。Schema 变更必须同步更新 [`server/src/db/schema.ts`](../../server/src/db/schema.ts) 与 `server/migrations/*.sql`。
4. **单进程 Agent 与单文件脚本**：
   - 保持 `cslite-agent` 单进程 + 系统服务托管模型，不重新引入 `cslite-daemon` 双进程架构。
   - Agent 配置与注册状态统一保存在单一 `config.env`，不回退到 `config.json`/`state.json` 双文件。
   - **不随意拆分已交付的独立 Agent Shell / PowerShell 脚本**；所有模块化源脚本通过 `web/build.mjs` 拼装成自包含单文件再分发。
5. **前后端 HTTPS / Agent 纯 HTTP 分层**：浏览器与管理 API 强制 HTTPS（`CSLITE_FORCE_WEB_HTTPS=true`），Agent 路由（`/api/agent/*`、`/i`、`/u`、`/t-XXXXXX`）始终允许纯 HTTP 直连。
6. **单点版本源**：[`agent/VERSION`](../../agent/VERSION) 是唯一版本号基准，发布时必须与 [`agent-rs/Cargo.toml`](../../agent-rs/Cargo.toml)、[`agent/openwrt/lite/01-env.sh`](../../agent/openwrt/lite/01-env.sh)、[`agent/scripts/cslite-agent-lite.ps1`](../../agent/scripts/cslite-agent-lite.ps1) 保持严格一致。
7. **资源与载荷安全上限**：单次 HTTP 请求体上限 `1 MiB`；命令输出服务端上限 `256 KiB`（Rust Agent 截断 `200 KiB`，OpenWrt Lite 截断 `64 KiB`）。

---

## 2. 质量门禁与防漂移检查

提交前运行以下检查：

```bash
make test         # build-web + tsc + vue-tsc + vitest（含防漂移测试）+ cargo test
make check-size   # 检查源码与脚本行数预算（scripts/check-size.mjs）
```

---

## 3. 代码阅读坐标

| 模块 | 核心文件 |
| :--- | :--- |
| **共享冻结契约** | [`shared/types.ts`](../../shared/types.ts) |
| **服务端入口与路由** | [`server/src/app.ts`](../../server/src/app.ts)、`server/src/entry-{node,worker,scf}.ts`、`server/src/routes/*.ts` |
| **数据库与迁移** | [`server/src/db/schema.ts`](../../server/src/db/schema.ts)、[`server/src/db/migrate.ts`](../../server/src/db/migrate.ts)、`server/migrations/*.sql` |
| **Vue 3 前端** | [`web/src/main.ts`](../../web/src/main.ts)、[`web/src/App.vue`](../../web/src/App.vue)、`web/src/views/*.vue`、`web/src/composables/*.ts`、[`web/build.mjs`](../../web/build.mjs) |
| **Rust 单进程 Agent** | [`agent-rs/src/lib.rs`](../../agent-rs/src/lib.rs)、[`agent-rs/src/agent_core.rs`](../../agent-rs/src/agent_core.rs)、[`agent-rs/src/config.rs`](../../agent-rs/src/config.rs)、[`agent-rs/src/upgrader.rs`](../../agent-rs/src/upgrader.rs) |
| **OpenWrt & 安装脚本** | `agent/openwrt/*`、`agent/scripts/*` |
| **MCP & Agent Skill** | [`mcp/src/server.ts`](../../mcp/src/server.ts)、[`server/src/routes/mcp.ts`](../../server/src/routes/mcp.ts)、[`skills/cslite-remote/SKILL.md`](../../skills/cslite-remote/SKILL.md) |
