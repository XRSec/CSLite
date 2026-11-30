# cslite-remote Setup & Recovery Shard

Load this shard only when credentials are missing, authentication fails, or the user asks how to attach remote MCP.

## Credential Onboarding
When `CSLITE_URL` or `CSLITE_API_KEY` is missing:
1. Instruct the user to create an unbound management key (`device_id: null`) in CSLite Web UI: Settings -> API Keys.
2. Instruct the user to write `~/.config/cslite/remote.env` with directory mode `0700` and file mode `0600`, containing `CSLITE_URL=<origin>` and `CSLITE_API_KEY=<key>`.
3. Re-run `sh <skill-dir>/scripts/cslite-remote.sh check` after the user confirms setup.

## Remote MCP Endpoints
CSLite control planes expose stateless Streamable HTTP MCP directly:
- Discovery card: `GET <origin>/.well-known/mcp.json` (aliases: `/.well-known/mcp`, `/.well-known/mcp/server-card.json`)
- JSON-RPC endpoint: `POST <origin>/mcp` with header `Authorization: Bearer <CSLITE_API_KEY>` or `X-API-Key: <CSLITE_API_KEY>`

## Error Recovery
- `401 Unauthorized`: missing or invalid `CSLITE_API_KEY`; ask the user to verify or regenerate the key.
- `403 Device-scoped API key cannot access management APIs`: configured key is bound to a device; ask the user to replace it with an unbound management key (`device_id: null`).
- `timed_out_waiting: true` (or non-terminal status after `run`): poll `cslite_get_command(command_id)` or `sh <skill-dir>/scripts/cslite-remote.sh cmd <command_id>`.
