# CSLite MCP Server (`cslite-mcp`)

> Full documentation (Chinese & architecture context): [`docs/reference/mcp-and-skills.md`](../docs/reference/mcp-and-skills.md)

Control remote nodes (Colab containers, VPS, OpenWrt routers, macOS/Windows hosts) through a CSLite control plane using an unbound management API key.

## 1. Prerequisites

1. **Create an unbound management API Key in CSLite**:
   - Sign in to your CSLite web UI -> **Settings -> API Keys** (or `POST /api/auth/key`).
   - Create a key **without binding it to a specific device** (`device_id: null`).
   - Note: Device-scoped keys (`ak_...` bound to a device) are restricted to agent polling/reporting and will return `403` on management APIs.

## 2. Option A: Remote HTTP MCP (Recommended, Zero Local Build)

CSLite servers expose a stateless Streamable HTTP MCP endpoint and well-known discovery metadata directly:

- Discovery card: `GET https://your-cslite-domain/.well-known/mcp.json` (also `/.well-known/mcp`)
- MCP endpoint: `POST https://your-cslite-domain/mcp`

Configure your MCP client with the remote URL and `Authorization: Bearer <CSLITE_API_KEY>` (or `X-API-Key: <CSLITE_API_KEY>`), e.g.:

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

Or with Codex CLI:

```sh
export CSLITE_API_KEY="ak_live_your_unbound_management_key"
codex mcp add cslite --url https://your-cslite-domain/mcp --bearer-token-env-var CSLITE_API_KEY
```

## 3. Option B: Local Stdio MCP (`cslite-mcp.mjs`)

For clients that only support local stdio MCP servers:

1. Build the standalone bundle:
   ```sh
   npm run build:mcp
   ```
   This outputs `mcp/dist/cslite-mcp.mjs`.
2. Credentials are read from env vars (`CSLITE_URL`, `CSLITE_API_KEY`) or automatically from `~/.config/cslite/remote.env` (`chmod 600`):
   ```dotenv
   CSLITE_URL=https://your-cslite-domain
   CSLITE_API_KEY=ak_live_your_unbound_management_key
   ```
3. Client configuration:
   ```json
   {
     "mcpServers": {
       "cslite": {
         "command": "node",
         "args": ["/abs/path/to/Cslite/mcp/dist/cslite-mcp.mjs"]
       }
     }
   }
   ```

## 4. Exposed MCP Tools

| Tool | Description |
| :--- | :--- |
| `cslite_list_devices` | List devices with optional `status`, `search`, `group`, `page`, `per_page` filters |
| `cslite_get_device` | Fetch device metadata, interface IPs, and latest hardware metrics |
| `cslite_run_command` | Dispatch an immediate shell command to target `devices` or `groups` and optionally poll until completion |
| `cslite_get_command` | Fetch command status, execution history, exit codes, and full output |
| `cslite_cancel_command` | Cancel, pause, or resume a command |
| `cslite_list_logs` | Query `command`, `device`, or `user` audit logs |
