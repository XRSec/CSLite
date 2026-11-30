---
name: cslite-remote
description: Control and inspect remote VPS/hosts managed in CSLite—list nodes, read hardware metrics, execute shell commands, and fetch command/device logs. Use whenever targeting a CSLite-managed node, even if SSH is unavailable.
---

# cslite-remote

## Mode Router
1. If `cslite_*` MCP tools are available in context, invoke them directly.
2. Otherwise, execute `sh <skill-dir>/scripts/cslite-remote.sh <subcommand>`, resolving `<skill-dir>` to the directory containing this `SKILL.md`.

## Hard Redlines
- NEVER guess a `device_id`; resolve exact `dev_...` IDs via `cslite_list_devices` or `devices` first.
- NEVER print, echo, or `cat` `CSLITE_API_KEY` or `~/.config/cslite/remote.env` into stdout, logs, or responses.
- NEVER read or reuse `~/.config/cslite-agent/` (device-scoped key; returns `403` on management APIs).
- `CSLITE_API_KEY` MUST be an unbound management key (`device_id: null`).

## Credentials (No-MCP Mode)
`scripts/cslite-remote.sh` resolves `CSLITE_URL` (fallback `CSLITE_SERVER`) and `CSLITE_API_KEY` in priority order:
1. Environment variables.
2. `${CSLITE_REMOTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/cslite/remote.env}` (`KEY=VALUE`, mode `0600`).

If credentials are missing or return `401`/`403`, read `shards/setup.md` before responding.

## Command Contract (`MCP` | `cslite-remote.sh`)
- Verify auth: `cslite_list_devices(per_page=1)` | `check`
- List nodes: `cslite_list_devices(status?, search?, group?, page?, per_page?)` | `devices [--status online|offline] [--search <kw>] [--group <grp>] [--page <n>] [--per-page <n>]`
- Node details: `cslite_get_device(device_id)` | `device <device_id>`
- Short command: `cslite_run_command(target_ids, content, wait=true)` | `run <dev_id[,dev_id2]> "<cmd>" [--timeout <sec>] [--shell <sh>]`
- Long job (>60s): `cslite_run_command(..., wait=false, timeout=<sec>)` then `cslite_get_command(command_id)` | `run <dev_id> "<cmd>" --timeout <sec> --no-wait` then `cmd <command_id>`
- Control command: `cslite_cancel_command(command_id, action)` | `cancel <command_id> [cancel|pause|resume]`
- Fetch logs: `cslite_list_logs(type, device_id?, level?)` | `logs [device|command|user] [device_id] [--level <lvl>]`

## Shards
- `shards/setup.md` — Credential setup guidance, remote `/mcp` endpoints, and HTTP error recovery.
