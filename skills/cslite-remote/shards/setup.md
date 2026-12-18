# cslite-remote Setup & Recovery Shard

Load this shard only when credentials are missing, authentication/dispatch fails, or the user asks how to attach MCP.

## Credential Onboarding
When `CSLITE_URL` or `CSLITE_API_KEY` is missing:
1. Instruct the user to create an unbound management key (`device_id: null`) in CSLite Web UI: Settings -> API Keys.
2. Instruct the user to write `~/.config/cslite/remote.env` with directory mode `0700` and file mode `0600`, containing `CSLITE_URL=<origin>` and `CSLITE_API_KEY=<key>`.
3. Re-run `sh <skill-dir>/scripts/cslite-remote.sh check` after the user confirms setup.

## MCP Attachment (Preferred Over Shell Fallback)
1. **Remote Streamable HTTP MCP** (built into every CSLite control plane):
   - Discovery card: `GET <origin>/.well-known/mcp.json` (aliases: `/.well-known/mcp`, `/.well-known/mcp/server-card.json`)
   - JSON-RPC endpoint: `POST <origin>/mcp` with header `Authorization: Bearer <CSLITE_API_KEY>` or `X-API-Key: <CSLITE_API_KEY>`
2. **Local Stdio MCP** (adds `local_path` direct disk support to `cslite_push_file` / `cslite_pull_file`):
   - Command: `node <cslite-repo>/mcp/dist/cslite-mcp.mjs` (reads env vars or `~/.config/cslite/remote.env`).

## Error Recovery
- `401 Unauthorized`: missing or invalid `CSLITE_API_KEY`; ask the user to verify or regenerate the key.
- `403 Device-scoped API key cannot access management APIs`: configured key is bound to a device; ask the user to replace it with an unbound management key (`device_id: null`).
- `409 / 40011 DEVICE_OFFLINE`: target device `last_seen` exceeded liveness threshold (offline or Colab runtime reclaimed). Inspect `device <device_id>` and report to the user; only pass `--allow-offline` (`fail_if_offline: false`) when intentionally queuing for a rebooting host.
- `status: "timeout"` while `queued` (`Command timed out while queued...`): agent never claimed the task before `queue_timeout`. Treat the node as unreachable/dead; do NOT re-poll.
- `timed_out_waiting: true` while `running`: command is still actively executing on the host; inspect once with `cslite_get_command(command_id)` or `cmd <command_id> --wait-ms 15000`, or cancel with `cancel <command_id> cancel`.
