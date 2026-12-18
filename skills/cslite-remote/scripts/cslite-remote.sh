#!/bin/sh
# Purpose: Self-contained POSIX shell client for CSLite Remote Control (no-MCP fallback).
# Context: Auto-delegates to sibling cslite-remote.mjs when Node >= 18 is available (keep-alive,
#          wall-clock deadlines, long-polling, retries, push/pull); includes full POSIX sh + curl fallback.
# Usage: cslite-remote.sh <check|devices|device|run|cmd|cancel|push|pull|logs|mcp-info> [options]
# Requires: Node >= 18 (fast path) OR POSIX sh + curl.

set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if [ "${CSLITE_FORCE_SH:-0}" != "1" ] && [ -f "$SCRIPT_DIR/cslite-remote.mjs" ] && command -v node >/dev/null 2>&1; then
	_node_major="$(node -p 'parseInt(process.versions.node.split(".")[0],10)' 2>/dev/null || echo 0)"
	if [ "${_node_major:-0}" -ge 18 ]; then
		exec node "$SCRIPT_DIR/cslite-remote.mjs" "$@"
	fi
fi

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
  run <dev_id[,dev_id2]> <cmd|-> [--timeout SEC] [--queue-timeout SEC] [--name NAME] [--shell SH]
                                     [--no-wait] [--wait-timeout SEC] [--allow-offline] [--output-only|-o]
  cmd <command_id> [--wait-ms MS]    Get command status and execution outputs
  cancel <command_id> [cancel|pause|resume]
  push <dev_id> <local_path> <remote_path> [--mode OCTAL] [--timeout SEC] [--allow-offline]
  pull <dev_id> <remote_path> <local_path> [--max-bytes N] [--timeout SEC] [--allow-offline]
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
				CSLITE_URL=*) [ -z "$CSLITE_URL_VAL" ] && CSLITE_URL_VAL="$(trim_quotes "${_line#CSLITE_URL=}")" ;;
				CSLITE_SERVER=*) [ -z "$CSLITE_URL_VAL" ] && CSLITE_URL_VAL="$(trim_quotes "${_line#CSLITE_SERVER=}")" ;;
				CSLITE_API_KEY=*) [ -z "$CSLITE_KEY_VAL" ] && CSLITE_KEY_VAL="$(trim_quotes "${_line#CSLITE_API_KEY=}")" ;;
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
		else
			command rm -f -- "$_p"
		fi
	done
}

need_val() {
	[ "$2" -ge 2 ] || { echo "Error: $1 requires a value" >&2; exit 2; }
}

api_request() {
	_method="$1"
	_path="$2"
	_body="${3:-}"
	_max_time="${4:-25}"
	_tmp_body="$(mktemp "${TMPDIR:-/tmp}/cslite-resp.XXXXXX")"
	_tmp_req=""
	trap 'rm_native "$_tmp_body" "$_tmp_req"' EXIT INT TERM

	_retry_args=""
	if [ "$_method" = "GET" ] || [ "$_method" = "PUT" ]; then
		_retry_args="--retry 2 --retry-delay 1"
	fi

	_http_code="000"
	if [ -n "$_body" ]; then
		_tmp_req="$(mktemp "${TMPDIR:-/tmp}/cslite-req.XXXXXX")"
		printf '%s' "$_body" >"$_tmp_req"
		# shellcheck disable=SC2086
		_http_code="$({
			printf 'header = "X-API-Key: %s"\n' "$CSLITE_KEY_VAL"
			printf 'header = "Accept: application/json"\n'
			printf 'header = "Content-Type: application/json"\n'
		} | curl -sS $_retry_args -m "$_max_time" -K - -X "$_method" --data-binary "@$_tmp_req" -o "$_tmp_body" -w '%{http_code}' "${CSLITE_URL_VAL}${_path}")" || _http_code="000"
	else
		# shellcheck disable=SC2086
		_http_code="$({
			printf 'header = "X-API-Key: %s"\n' "$CSLITE_KEY_VAL"
			printf 'header = "Accept: application/json"\n'
		} | curl -sS $_retry_args -m "$_max_time" -K - -X "$_method" -o "$_tmp_body" -w '%{http_code}' "${CSLITE_URL_VAL}${_path}")" || _http_code="000"
	fi

	_resp_text="$(cat "$_tmp_body" 2>/dev/null || true)"
	rm_native "$_tmp_body" "$_tmp_req"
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
	else
		printf '%s' "$1" | awk '
			BEGIN { ORS=""; print "\"" }
			{
				gsub(/\\/, "\\\\"); gsub(/"/, "\\\""); gsub(/\t/, "\\t"); gsub(/\r/, "\\r")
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
	else
		printf '%s' "$1"
	fi
}

extract_cmd_field() {
	_json="$1"
	_field="$2"
	if command -v python3 >/dev/null 2>&1; then
		printf '%s' "$_json" | python3 -c 'import json,sys; d=json.load(sys.stdin).get("data") or {}; print(d.get(sys.argv[1],""))' "$_field"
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
			--status) need_val "$1" $#; _qs="${_qs}${_qs:+&}status=$(url_encode "$2")"; shift 2 ;;
			--search) need_val "$1" $#; _qs="${_qs}${_qs:+&}search=$(url_encode "$2")"; shift 2 ;;
			--group) need_val "$1" $#; _qs="${_qs}${_qs:+&}group=$(url_encode "$2")"; shift 2 ;;
			--page) need_val "$1" $#; _qs="${_qs}${_qs:+&}page=$(url_encode "$2")"; shift 2 ;;
			--per-page) need_val "$1" $#; _qs="${_qs}${_qs:+&}per_page=$(url_encode "$2")"; shift 2 ;;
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
	[ $# -ge 2 ] || { echo "Usage: run <dev_id[,dev_id2]> <command|-> [options]" >&2; exit 2; }
	_targets_csv="$1"
	_content="$2"
	shift 2

	_timeout=60
	_queue_timeout=""
	_name=""
	_shell=""
	_wait=1
	_wait_sec=""
	_fail_if_offline="true"
	_read_stdin=0
	[ "$_content" = "-" ] && _read_stdin=1

	while [ $# -gt 0 ]; do
		case "$1" in
			--timeout) need_val "$1" $#; _timeout="$2"; shift 2 ;;
			--queue-timeout) need_val "$1" $#; _queue_timeout="$2"; shift 2 ;;
			--name) need_val "$1" $#; _name="$2"; shift 2 ;;
			--shell) need_val "$1" $#; _shell="$2"; shift 2 ;;
			--no-wait) _wait=0; shift ;;
			--wait-timeout) need_val "$1" $#; _wait_sec="$2"; shift 2 ;;
			--allow-offline) _fail_if_offline="false"; shift ;;
			--fail-if-offline) _fail_if_offline="true"; shift ;;
			--stdin) _read_stdin=1; shift ;;
			--output-only|-o) shift ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done

	if [ "$_read_stdin" -eq 1 ]; then
		_content="$(cat)"
	fi
	if [ -z "$_wait_sec" ]; then
		_wait_sec=$((_timeout + 10))
		[ "$_wait_sec" -gt 120 ] && _wait_sec=120
	fi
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

	_payload="{\"name\":$(json_escape "$_name"),\"type\":\"immediate\",\"target_type\":\"devices\",\"target_ids\":[${_targets_json}],\"content\":$(json_escape "$_content"),\"timeout\":${_timeout},\"fail_if_offline\":${_fail_if_offline}"
	[ -n "$_queue_timeout" ] && _payload="${_payload},\"queue_timeout\":${_queue_timeout}"
	[ -n "$_shell" ] && _payload="${_payload},\"shell\":$(json_escape "$_shell")"
	_payload="${_payload}}"

	_now_s="$(date +%s)"
	_deadline=$((_now_s + _wait_sec))
	_init_wait_ms=0
	if [ "$_wait" -eq 1 ]; then
		_init_wait_ms=$((_wait_sec * 1000))
		[ "$_init_wait_ms" -gt 15000 ] && _init_wait_ms=15000
	fi
	_post_path="/api/commands"
	[ "$_init_wait_ms" -gt 0 ] && _post_path="/api/commands?wait_ms=${_init_wait_ms}"

	_create_resp="$(api_request POST "$_post_path" "$_payload" 35)"
	_cmd_id="$(extract_cmd_field "$_create_resp" "id")"
	_status="$(extract_cmd_field "$_create_resp" "status")"
	if [ "$_wait" -eq 0 ] || [ -z "$_cmd_id" ]; then
		printf '%s\n' "$_create_resp"
		return 0
	fi
	case "$_status" in
		completed|failed|timeout|cancelled)
			printf '%s\n' "$_create_resp"
			return 0
			;;
	esac

	_detail="$_create_resp"
	while :; do
		_now_s="$(date +%s)"
		_rem=$((_deadline - _now_s))
		[ "$_rem" -gt 0 ] || break
		_slice_ms=$((_rem * 1000))
		[ "$_slice_ms" -gt 15000 ] && _slice_ms=15000
		_t0="$(date +%s)"
		_detail="$(api_request GET "/api/commands/$(url_encode "$_cmd_id")?wait_ms=${_slice_ms}" "" 35)"
		_status="$(extract_cmd_field "$_detail" "status")"
		case "$_status" in
			completed|failed|timeout|cancelled)
				printf '%s\n' "$_detail"
				return 0
				;;
		esac
		_t1="$(date +%s)"
		[ $((_t1 - _t0)) -lt 1 ] && sleep 1
	done

	printf '%s\n' "$_detail"
}

cmd_get_command() {
	[ $# -ge 1 ] || { echo "Usage: cmd <command_id> [--wait-ms MS]" >&2; exit 2; }
	_cid="$1"; shift
	_qs=""
	while [ $# -gt 0 ]; do
		case "$1" in
			--wait-ms) need_val "$1" $#; _qs="?wait_ms=$(url_encode "$2")"; shift 2 ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done
	api_request GET "/api/commands/$(url_encode "$_cid")${_qs}" "" 35
}

cmd_cancel() {
	[ $# -ge 1 ] || { echo "Usage: cancel <command_id> [cancel|pause|resume]" >&2; exit 2; }
	api_request PUT "/api/commands/$(url_encode "$1")" "{\"action\":$(json_escape "${2:-cancel}")}"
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
			--level) need_val "$1" $#; _qs="${_qs}${_qs:+&}level=$(url_encode "$2")"; shift 2 ;;
			--page) need_val "$1" $#; _qs="${_qs}${_qs:+&}page=$(url_encode "$2")"; shift 2 ;;
			--per-page) need_val "$1" $#; _qs="${_qs}${_qs:+&}per_page=$(url_encode "$2")"; shift 2 ;;
			*) echo "Unknown flag: $1" >&2; exit 2 ;;
		esac
	done
	api_request GET "/api/logs/$(url_encode "$_type")${_qs:+?$_qs}"
}

cmd_mcp_info() {
	curl -fsS --retry 2 --retry-delay 1 -m 15 "${CSLITE_URL_VAL}/.well-known/mcp.json"
	printf '\n'
}

SUBCMD="${1:-help}"
[ $# -gt 0 ] && shift
case "$SUBCMD" in
	-h|--help|help) usage; exit 0 ;;
	check) load_credentials; cmd_check ;;
	devices) load_credentials; cmd_devices "$@" ;;
	device) load_credentials; cmd_device "$@" ;;
	run) load_credentials; cmd_run "$@" ;;
	cmd) load_credentials; cmd_get_command "$@" ;;
	cancel) load_credentials; cmd_cancel "$@" ;;
	logs) load_credentials; cmd_logs "$@" ;;
	mcp-info) load_credentials; cmd_mcp_info ;;
	push|pull)
		echo "Error: '$SUBCMD' requires Node.js >= 18 (not found in PATH)." >&2
		exit 1
		;;
	*)
		echo "Unknown subcommand: $SUBCMD" >&2
		usage >&2
		exit 2
		;;
esac
