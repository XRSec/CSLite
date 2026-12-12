#!/bin/sh
# Purpose: Self-contained POSIX shell client for CSLite Remote Control (no-MCP fallback).
# Context: Bundled with skills/cslite-remote so agents can operate CSLite without cloning the repo or installing MCP.
# Usage: cslite-remote.sh <check|devices|device|run|cmd|cancel|logs|mcp-info> [options]
# Requires: POSIX sh, curl (python3/node optional for pretty JSON; awk fallback included).

set -eu

DEFAULT_CFG="${CSLITE_REMOTE_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/cslite/remote.env}"
CSLITE_URL_VAL="${CSLITE_URL:-${CSLITE_SERVER:-}}"
CSLITE_KEY_VAL="${CSLITE_API_KEY:-}"

usage() {
	cat <<'EOF'
Usage: cslite-remote.sh <subcommand> [args]

Subcommands:
  check                              Verify credentials and API connectivity
  devices [--status online|offline] [--search kw] [--group grp] [--page N] [--per-page N]
  device <device_id>                 Get device details and latest metrics
  run <dev_id[,dev_id2]> <cmd> [--timeout SEC] [--name NAME] [--shell SH] [--no-wait] [--wait-timeout SEC]
  cmd <command_id>                   Get command status and execution outputs
  cancel <command_id> [cancel|pause|resume]
  logs [device|command|user] [device_id] [--level info|warn|error] [--page N] [--per-page N]
  mcp-info                           Probe /.well-known/mcp.json on CSLITE_URL

Credential resolution order:
  1. Env vars: CSLITE_URL (or CSLITE_SERVER) + CSLITE_API_KEY
  2. Config file: $CSLITE_REMOTE_CONFIG or ~/.config/cslite/remote.env
EOF
}

trim_quotes() {
	_v="$1"
	case "$_v" in
		\"*\") _v="${_v#\"}"; _v="${_v%\"}" ;;
		\'*\') _v="${_v#\'}"; _v="${_v%\'}" ;;
	esac
	printf '%s' "$_v"
}

load_credentials() {
	if [ -f "$DEFAULT_CFG" ]; then
		while IFS= read -r _line || [ -n "$_line" ]; do
			_line="$(printf '%s' "$_line" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
			case "$_line" in
				""|\#*) continue ;;
				export\ *) _line="${_line#export }" ;;
			esac
			case "$_line" in
				CSLITE_URL=*)
					[ -z "$CSLITE_URL_VAL" ] && CSLITE_URL_VAL="$(trim_quotes "${_line#CSLITE_URL=}")"
					;;
				CSLITE_SERVER=*)
					[ -z "$CSLITE_URL_VAL" ] && CSLITE_URL_VAL="$(trim_quotes "${_line#CSLITE_SERVER=}")"
					;;
				CSLITE_API_KEY=*)
					[ -z "$CSLITE_KEY_VAL" ] && CSLITE_KEY_VAL="$(trim_quotes "${_line#CSLITE_API_KEY=}")"
					;;
			esac
		done <"$DEFAULT_CFG"
	fi

	CSLITE_URL_VAL="${CSLITE_URL_VAL%/}"
	if [ -z "$CSLITE_URL_VAL" ] || [ -z "$CSLITE_KEY_VAL" ]; then
		cat >&2 <<EOF
Error: CSLite credentials not found.
Configure env vars CSLITE_URL + CSLITE_API_KEY, or create $DEFAULT_CFG (chmod 600):
  CSLITE_URL=https://your-cslite-domain
  CSLITE_API_KEY=ak_live_your_unbound_management_key
EOF
		exit 1
	fi
}

rm_native() {
	for _p in "$@"; do
		[ -n "$_p" ] || continue
		if [ -x /bin/rm ]; then
			/bin/rm -f -- "$_p"
		elif [ -x /usr/bin/rm ]; then
			/usr/bin/rm -f -- "$_p"
		elif [ -x /usr/bin/unlink ]; then
			/usr/bin/unlink "$_p" 2>/dev/null || true
		elif [ -x /bin/unlink ]; then
			/bin/unlink "$_p" 2>/dev/null || true
		else
			command rm -f -- "$_p"
		fi
	done
}

api_request() {
	_method="$1"
	_path="$2"
	_body="${3:-}"
	_tmp_body="$(mktemp "${TMPDIR:-/tmp}/cslite-resp.XXXXXX")"
	trap 'rm_native "$_tmp_body"' EXIT INT TERM

	# Pass X-API-Key via curl config stdin (-K -) so secrets never hit disk or `ps` args.
	if [ -n "$_body" ]; then
		_http_code="$({
			printf 'header = "X-API-Key: %s"\n' "$CSLITE_KEY_VAL"
			printf 'header = "Accept: application/json"\n'
			printf 'header = "Content-Type: application/json"\n'
		} | curl -sS -m 20 -K - -X "$_method" -d "$_body" -o "$_tmp_body" -w '%{http_code}' "${CSLITE_URL_VAL}${_path}")"
	else
		_http_code="$({
			printf 'header = "X-API-Key: %s"\n' "$CSLITE_KEY_VAL"
			printf 'header = "Accept: application/json"\n'
		} | curl -sS -m 20 -K - -X "$_method" -o "$_tmp_body" -w '%{http_code}' "${CSLITE_URL_VAL}${_path}")"
	fi

	_resp_text="$(cat "$_tmp_body")"
	rm_native "$_tmp_body"
	trap - EXIT INT TERM

	if [ "$_http_code" -lt 200 ] || [ "$_http_code" -ge 300 ]; then
		printf 'HTTP %s: %s\n' "$_http_code" "$_resp_text" >&2
		exit 1
	fi
	printf '%s\n' "$_resp_text"
}

json_escape() {
	if command -v python3 >/dev/null 2>&1; then
		python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"
	elif command -v node >/dev/null 2>&1; then
		node -e 'console.log(JSON.stringify(process.argv[1]))' "$1"
	else
		printf '%s' "$1" | awk '
			BEGIN { ORS=""; print "\"" }
			{
				gsub(/\\/, "\\\\")
				gsub(/"/, "\\\"")
				gsub(/\t/, "\\t")
				gsub(/\r/, "\\r")
				if (NR > 1) printf "\\n"
				printf "%s", $0
			}
			END { print "\"" }
		'
	fi
}

url_encode() {
	if command -v python3 >/dev/null 2>&1; then
		python3 -c 'import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"
	elif command -v node >/dev/null 2>&1; then
		node -e 'console.log(encodeURIComponent(process.argv[1]))' "$1"
	else
		printf '%s' "$1"
	fi
}

extract_cmd_field() {
	_json="$1"
	_field="$2"
	if command -v python3 >/dev/null 2>&1; then
		printf '%s' "$_json" | python3 -c 'import json,sys; d=json.load(sys.stdin).get("data") or {}; print(d.get(sys.argv[1],""))' "$_field"
	elif command -v node >/dev/null 2>&1; then
		printf '%s' "$_json" | node -e 'const fs=require("fs"); const d=JSON.parse(fs.readFileSync(0,"utf8")).data||{}; console.log(d[process.argv[1]]??"")' "$_field"
	else
		printf '%s' "$_json" | sed -n "s/.*\"${_field}\":\"\\([^\"]*\\)\".*/\\1/p" | head -n 1
	fi
}

cmd_check() {
	_res="$(api_request GET "/api/devices?per_page=1")"
	printf 'OK: authenticated against %s (config: %s)\n' "$CSLITE_URL_VAL" "$DEFAULT_CFG"
	printf '%s\n' "$_res"
}

cmd_devices() {
	_qs=""
	while [ $# -gt 0 ]; do
		case "$1" in
			--status) _qs="${_qs}${_qs:+&}status=$(url_encode "$2")"; shift 2 ;;
			--search) _qs="${_qs}${_qs:+&}search=$(url_encode "$2")"; shift 2 ;;
			--group) _qs="${_qs}${_qs:+&}group=$(url_encode "$2")"; shift 2 ;;
			--page) _qs="${_qs}${_qs:+&}page=$(url_encode "$2")"; shift 2 ;;
			--per-page) _qs="${_qs}${_qs:+&}per_page=$(url_encode "$2")"; shift 2 ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done
	api_request GET "/api/devices${_qs:+?$_qs}"
}

cmd_device() {
	[ $# -ge 1 ] || { echo "Usage: device <device_id>" >&2; exit 2; }
	api_request GET "/api/devices/$(url_encode "$1")"
}

cmd_run() {
	[ $# -ge 2 ] || { echo "Usage: run <dev_id[,dev_id2]> <command> [options]" >&2; exit 2; }
	_targets_csv="$1"
	_content="$2"
	shift 2

	_timeout=60
	_name=""
	_shell=""
	_wait=1
	_wait_sec=60
	while [ $# -gt 0 ]; do
		case "$1" in
			--timeout) _timeout="$2"; shift 2 ;;
			--name) _name="$2"; shift 2 ;;
			--shell) _shell="$2"; shift 2 ;;
			--no-wait) _wait=0; shift ;;
			--wait-timeout) _wait_sec="$2"; shift 2 ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done

	if [ -z "$_name" ]; then
		_short="$(printf '%s' "$_content" | tr '\n\r\t' '   ' | cut -c 1-48)"
		_name="skill: $_short"
	fi

	_targets_json=""
	_old_ifs="$IFS"
	IFS=','
	for _t in $_targets_csv; do
		_t_trimmed="$(printf '%s' "$_t" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
		[ -n "$_t_trimmed" ] || continue
		_escaped_t="$(json_escape "$_t_trimmed")"
		_targets_json="${_targets_json}${_targets_json:+,}$_escaped_t"
	done
	IFS="$_old_ifs"

	[ -n "$_targets_json" ] || { echo "Error: target device IDs cannot be empty" >&2; exit 2; }

	_payload="{\"name\":$(json_escape "$_name"),\"type\":\"immediate\",\"target_type\":\"devices\",\"target_ids\":[${_targets_json}],\"content\":$(json_escape "$_content"),\"timeout\":${_timeout}"
	[ -n "$_shell" ] && _payload="${_payload},\"shell\":$(json_escape "$_shell")"
	_payload="${_payload}}"

	_create_resp="$(api_request POST "/api/commands" "$_payload")"
	_cmd_id="$(extract_cmd_field "$_create_resp" "id")"
	if [ "$_wait" -eq 0 ] || [ -z "$_cmd_id" ]; then
		printf '%s\n' "$_create_resp"
		return 0
	fi

	_elapsed=0
	while [ "$_elapsed" -lt "$_wait_sec" ]; do
		_detail="$(api_request GET "/api/commands/$(url_encode "$_cmd_id")")"
		_status="$(extract_cmd_field "$_detail" "status")"
		case "$_status" in
			completed|failed|timeout|cancelled)
				printf '%s\n' "$_detail"
				return 0
				;;
		esac
		sleep 1
		_elapsed=$((_elapsed + 1))
	done

	api_request GET "/api/commands/$(url_encode "$_cmd_id")"
}

cmd_get_command() {
	[ $# -ge 1 ] || { echo "Usage: cmd <command_id>" >&2; exit 2; }
	api_request GET "/api/commands/$(url_encode "$1")"
}

cmd_cancel() {
	[ $# -ge 1 ] || { echo "Usage: cancel <command_id> [cancel|pause|resume]" >&2; exit 2; }
	_cmd_id="$1"
	_action="${2:-cancel}"
	api_request PUT "/api/commands/$(url_encode "$_cmd_id")" "{\"action\":$(json_escape "$_action")}"
}

cmd_logs() {
	_type="${1:-device}"
	[ $# -ge 1 ] && shift
	_qs=""
	if [ $# -ge 1 ]; then
		case "$1" in
			--*) ;;
			*) _qs="device_id=$(url_encode "$1")"; shift ;;
		esac
	fi
	while [ $# -gt 0 ]; do
		case "$1" in
			--level) _qs="${_qs}${_qs:+&}level=$(url_encode "$2")"; shift 2 ;;
			--page) _qs="${_qs}${_qs:+&}page=$(url_encode "$2")"; shift 2 ;;
			--per-page) _qs="${_qs}${_qs:+&}per_page=$(url_encode "$2")"; shift 2 ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done
	api_request GET "/api/logs/$(url_encode "$_type")${_qs:+?$_qs}"
}

cmd_mcp_info() {
	curl -fsS -m 15 "${CSLITE_URL_VAL}/.well-known/mcp.json"
	printf '\n'
}

SUBCMD="${1:-help}"
[ $# -gt 0 ] && shift
case "$SUBCMD" in
	-h|--help|help)
		usage
		exit 0
		;;
	check) load_credentials; cmd_check ;;
	devices) load_credentials; cmd_devices "$@" ;;
	device) load_credentials; cmd_device "$@" ;;
	run) load_credentials; cmd_run "$@" ;;
	cmd) load_credentials; cmd_get_command "$@" ;;
	cancel) load_credentials; cmd_cancel "$@" ;;
	logs) load_credentials; cmd_logs "$@" ;;
	mcp-info) load_credentials; cmd_mcp_info ;;
	*)
		echo "Unknown subcommand: $SUBCMD" >&2
		usage >&2
		exit 2
		;;
esac
