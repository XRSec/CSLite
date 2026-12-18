---
name: cslite-remote
description: Control and inspect remote VPS/hosts/Colab nodes managed in CSLite—list nodes, read hardware metrics, execute shell commands, transfer files (push/pull), and fetch logs. Use whenever targeting a CSLite-managed node, even if SSH is unavailable.
---

# cslite-remote

## Mode Router
1. If `cslite_*` MCP tools are available (directly or via MCP/codemode), invoke them first — persistent connection pool, zero shell overhead, zero sandbox friction.
2. Otherwise, run `sh <skill-dir>/scripts/cslite-remote.sh <subcommand>`, resolving `<skill-dir>` to the directory containing this `SKILL.md`.
   - The wrapper auto-delegates to sibling `cslite-remote.mjs` when Node >= 18 is available (single-process HTTP keep-alive, wall-clock deadlines, long-polling, transient retries, `push`/`pull`).
   - In sandboxed runners, shell fallback reads `~/.config/cslite/remote.env` and makes outbound HTTPS calls; enable unsandboxed/network execution (`BypassSandbox: true`) on the first call rather than failing with `Operation not permitted`.

## Hard Redlines
- NEVER guess a `device_id`; resolve exact `dev_...` IDs via `cslite_list_devices` or `devices` first.
- NEVER print, echo, or `cat` `CSLITE_API_KEY` or `~/.config/cslite/remote.env` into stdout, logs, or responses.
- NEVER read or reuse `~/.config/cslite-agent/` (device-scoped key; returns `403` on management APIs).
- `CSLITE_API_KEY` MUST be an unbound management key (`device_id: null`).

## Efficiency & Reliability Rules
- **Batch diagnostics**: Combine related checks (`ps`, `nvidia-smi`, `df -h`, `tail -n 40 /tmp/job.log`) into ONE compound `run` call instead of sequential micro-calls.
- **No local `sleep` polling loops**: NEVER run repeated `sleep 45 && cslite-remote.sh` / `sleep 180 && cslite-remote.sh` loops. For long jobs (>60s), launch detached in a single short `run` (`nohup ... > /tmp/job.log 2>&1 & echo $!`) or dispatch with `--no-wait` (`wait=false`) and check progress cleanly.
- **Avoid shell quoting bugs**: For multiline or quote-heavy commands, pipe via stdin heredoc: `sh <skill-dir>/scripts/cslite-remote.sh run <dev_id> - <<'EOF'`.
- **Native file transfer**: Use `cslite_push_file` / `cslite_pull_file` or `push` / `pull` instead of hand-rolled `gzip|base64` chunk scripts. Single command stdout is capped at `256KB`; use `pull` or write large outputs to a remote file.
- **Dead-node fast-fail**: `run` enables `fail_if_offline=true` by default and couples `--wait-timeout` to `--timeout`. On `409 / 40011 DEVICE_OFFLINE` or `timeout` while `queued`, inspect `device <id>` (`status`, `last_seen`) and stop retrying — do NOT keep polling `cmd`.

## Credentials (No-MCP Mode)
`scripts/cslite-remote.sh` resolves `CSLITE_URL` (fallback `CSLITE_SERVER`) and `CSLITE_API_KEY` in priority order:
1. Environment variables.
2. `${CSLITE_REMOTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/cslite/remote.env}` (`KEY=VALUE`, mode `0600`).

If credentials are missing or return `401`/`403`, read `shards/setup.md` before responding.

## Command Contract (`MCP` | `cslite-remote.sh`)
- Verify auth: `cslite_list_devices(per_page=1)` | `check`
- List nodes: `cslite_list_devices(status?, search?, group?, page?, per_page?)` | `devices [--status online|offline] [--search <kw>] [--group <grp>] [--page <n>] [--per-page <n>]`
- Node details: `cslite_get_device(device_id)` | `device <device_id>`
- Short command: `cslite_run_command(target_ids, content, timeout?, queue_timeout?, fail_if_offline?, wait=true, wait_timeout_sec?)` | `run <dev_id[,dev_id2]> "<cmd>"|'-' [--timeout <sec>] [--queue-timeout <sec>] [--wait-timeout <sec>] [--shell <sh>] [--allow-offline] [-o|--output-only]`
- Long job (>60s): detach via `nohup ... & echo $!` OR `cslite_run_command(..., wait=false, timeout=<sec>)` then `cslite_get_command(command_id)` | `run <dev_id> "<cmd>" --timeout <sec> --no-wait` then `cmd <command_id> [--wait-ms <ms>]`
- Push file: `cslite_push_file(device_id, remote_path, local_path?|content?|content_base64?, mode?, timeout?)` | `push <dev_id> <local_path> <remote_path> [--mode <octal>] [--timeout <sec>] [--allow-offline]`
- Pull file: `cslite_pull_file(device_id, remote_path, local_path?, encoding?, max_bytes?, timeout?)` | `pull <dev_id> <remote_path> <local_path> [--max-bytes <n>] [--timeout <sec>] [--allow-offline]`
- Control command: `cslite_cancel_command(command_id, action)` | `cancel <command_id> [cancel|pause|resume]`
- Fetch logs: `cslite_list_logs(type, device_id?, level?)` | `logs [device|command|user] [device_id] [--level <lvl>]`

## Shards
- `shards/setup.md` — Credential setup, local/remote MCP endpoints, and HTTP/timeout error recovery.
