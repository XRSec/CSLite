# MCP 服务端与 Agent Skill 指南

> **源码位置**: [`server/src/routes/mcp.ts`](../../server/src/routes/mcp.ts)、[`mcp/src/server.ts`](../../mcp/src/server.ts)、[`skills/cslite-remote/SKILL.md`](../../skills/cslite-remote/SKILL.md)

CSLite 原生支持通过 **MCP（Model Context Protocol）** 与 **Agent Skill** 让 AI 助手直接查看节点状态、读取硬件指标、执行远程命令与检索日志（即使目标主机没有 SSH 端口）。

---

## 1. 前置准备：创建全局管理密钥

在 Web 控制台 **设置 → API 密钥** 创建一个 **未绑定设备（`device_id: null`）** 的全局管理密钥（`ak_live_...`）。

> 注意：单机绑定密钥（`ak_dev_...`）仅限 Agent 通信，调用 `/mcp` 或管理 API 会返回 `403`。

---

## 2. 方式 A：远程 Streamable HTTP MCP（推荐，零本地构建）

服务端内置无状态 Streamable HTTP MCP 端点（兼容 Cloudflare Workers / Node / SCF）：

- **自动发现卡片**：`GET https://your-cslite-domain/.well-known/mcp.json`（兼容 `/.well-known/mcp`）
- **MCP 端点**：`POST https://your-cslite-domain/mcp`
- **认证头**：`Authorization: Bearer ak_live_...` 或 `X-API-Key: ak_live_...`

客户端配置示例：

```json
{
  "mcpServers": {
    "cslite": {
      "url": "https://your-cslite-domain/mcp",
      "headers": {
        "Authorization": "Bearer ak_live_your_unbound_management_key"
      }
    }
  }
}
```

---

## 3. 方式 B：本地 Stdio MCP 与 `cslite-remote` Skill

### 本地凭证文件（固定路径）
为避免在客户端 JSON 中明文保存密钥，同时支持无 MCP 环境下的脚本降级，统一读取 **`~/.config/cslite/remote.env`**（目录 `0700`，文件 `0600`）：

```dotenv
CSLITE_URL=https://your-cslite-domain
CSLITE_API_KEY=ak_live_your_unbound_management_key
```

读取优先级：环境变量（`CSLITE_URL` / `CSLITE_API_KEY`） > `~/.config/cslite/remote.env`。

### 构建本地 Stdio MCP
```bash
npm run build:mcp   # 输出 mcp/dist/cslite-mcp.mjs
```

### `cslite-remote` Skill
位于 [`skills/cslite-remote/`](../../skills/cslite-remote/SKILL.md)：有 MCP 工具时优先调用 `cslite_*`；无 MCP 时自动降级调用自包含脚本 [`skills/cslite-remote/scripts/cslite-remote.sh`](../../skills/cslite-remote/scripts/cslite-remote.sh)。

---

## 4. 暴露的 MCP 工具清单

| 工具名 | 说明 |
| :--- | :--- |
| `cslite_list_devices` | 列出设备（支持 `status`、`search`、`group`、`page`、`per_page`） |
| `cslite_get_device` | 获取单机元数据、接口 IP 与最新硬件遥测指标 |
| `cslite_run_command` | 向指定 `devices` 或 `groups` 下发立即命令，支持可选阻塞轮询等待完成 |
| `cslite_get_command` | 查询命令状态、执行历史、退出码与完整输出 |
| `cslite_cancel_command` | 取消、暂停或恢复命令 |
| `cslite_list_logs` | 查询 `command`、`device` 或 `user` 审计日志 |
