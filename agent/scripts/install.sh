#!/bin/sh
# Purpose: Auto-detecting POSIX/BusyBox installer for CSLite Agent (Linux, OpenWrt, macOS, Android).
# Context: Served at /i and /install.sh; assembled cleanly from agent/scripts/install/*.sh.
# Usage: curl -fsSL .../i | sh -s -- <api_key> [device_id] [name]
# Requires: POSIX sh and curl, wget, uclient-fetch, or openssl.

set -eu

DEFAULT_SERVER="__CSLITE_DEFAULT_SERVER__"

SERVER=""
API_KEY=""
DEVICE_NAME=""
DEVICE_ID=""
POLL_INTERVAL="${CSLITE_POLL_INTERVAL:-}"
HEARTBEAT_INTERVAL="${CSLITE_HEARTBEAT_INTERVAL:-}"
BIN_URL="${CSLITE_BIN_URL:-}"
INIT_URL="${CSLITE_INIT_URL:-}"
VERSION="${CSLITE_VERSION:-latest}"
LITE_MODE=0
[ "${CSLITE_LITE:-0}" = "1" ] && LITE_MODE=1
EXPLICIT_LITE="$LITE_MODE"
USER_MODE=0
[ "${CSLITE_USER:-0}" = "1" ] && USER_MODE=1

REPO_DEFAULT="XRSec/Cslite"

usage() {
	cat <<EOF
Usage: install.sh [--server <url>] [--key <api_key>] [options]
   or: install.sh <api_key> [device_id] [name]

Options:
  --server <url>       Cslite server URL (or CSLITE_SERVER)
  --key <api_key>      Agent API key (or CSLITE_API_KEY)
  --name <name>        Device display name (or CSLITE_NAME)
  --device-id <id>     Pre-created device ID (or CSLITE_DEVICE_ID)
  --poll <seconds>     Command poll interval (or CSLITE_POLL_INTERVAL)
  --heartbeat <sec>    Heartbeat interval (or CSLITE_HEARTBEAT_INTERVAL)
  --lite               Install lightweight POSIX/BusyBox shell agent
  --bin-url <url>      Custom download URL or local path for agent binary/script
  --init-url <url>     Custom download URL or local path for OpenWrt init script
  --version <tag>      Release version tag (default: latest)
  --user               Install into user-local path and user service
  -h, --help           Show this help
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
		--server) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; SERVER="$2"; shift 2 ;;
		--server=*) SERVER="${1#*=}"; shift ;;
		--key|--apikey|--api-key) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; API_KEY="$2"; shift 2 ;;
		--key=*|--apikey=*|--api-key=*) API_KEY="${1#*=}"; shift ;;
		--name) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; DEVICE_NAME="$2"; shift 2 ;;
		--name=*) DEVICE_NAME="${1#*=}"; shift ;;
		--device-id) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; DEVICE_ID="$2"; shift 2 ;;
		--device-id=*) DEVICE_ID="${1#*=}"; shift ;;
		--poll) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; POLL_INTERVAL="$2"; shift 2 ;;
		--poll=*) POLL_INTERVAL="${1#*=}"; shift ;;
		--heartbeat) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; HEARTBEAT_INTERVAL="$2"; shift 2 ;;
		--heartbeat=*) HEARTBEAT_INTERVAL="${1#*=}"; shift ;;
		--bin-url) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; BIN_URL="$2"; shift 2 ;;
		--bin-url=*) BIN_URL="${1#*=}"; shift ;;
		--init-url) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; INIT_URL="$2"; shift 2 ;;
		--init-url=*) INIT_URL="${1#*=}"; shift ;;
		--version) [ $# -ge 2 ] || { echo "Missing value for $1" >&2; exit 2; }; VERSION="$2"; shift 2 ;;
		--version=*) VERSION="${1#*=}"; shift ;;
		--lite) LITE_MODE=1; EXPLICIT_LITE=1; shift ;;
		--user) USER_MODE=1; shift ;;
		-h|--help) usage; exit 0 ;;
		--) shift ;;
		-*) echo "Unknown option: $1" >&2; usage; exit 2 ;;
		*)
			if [ -z "$API_KEY" ]; then
				API_KEY="$1"
			elif [ -z "$DEVICE_ID" ]; then
				DEVICE_ID="$1"
			elif [ -z "$DEVICE_NAME" ]; then
				DEVICE_NAME="$1"
			else
				echo "Unknown option: $1" >&2
				usage
				exit 2
			fi
			shift
			;;
	esac
done

if [ -z "$SERVER" ]; then
	SERVER="${CSLITE_SERVER:-}"
fi
if [ -z "$SERVER" ]; then
	case "$DEFAULT_SERVER" in
		__CSLITE_*) ;;
		http://*|https://*) SERVER="$DEFAULT_SERVER" ;;
	esac
fi
if [ -z "$API_KEY" ]; then
	API_KEY="${CSLITE_API_KEY:-}"
fi
if [ -z "$DEVICE_NAME" ]; then
	DEVICE_NAME="${CSLITE_NAME:-}"
fi
if [ -z "$DEVICE_ID" ]; then
	DEVICE_ID="${CSLITE_DEVICE_ID:-}"
fi

if [ -z "$SERVER" ]; then
	echo "Error: --server (or CSLITE_SERVER) is required." >&2
	usage
	exit 1
fi
if [ -z "$API_KEY" ]; then
	if [ "${CSLITE_NON_INTERACTIVE:-0}" = "1" ] || [ ! -r /dev/tty ]; then
		echo "Error: --key (or CSLITE_API_KEY) is required." >&2
		usage
		exit 1
	fi
fi

SERVER_BASE="$SERVER"
while [ "${SERVER_BASE%/}" != "$SERVER_BASE" ]; do
	SERVER_BASE="${SERVER_BASE%/}"
done
case "$SERVER_BASE" in
	*/api) SERVER_BASE="${SERVER_BASE%/api}" ;;
esac

is_writable_dir() {
	[ -n "${1:-}" ] && [ -d "$1" ] || return 1
	probe="${1%/}/.cslite_wr_$$"
	if ( : > "$probe" ) 2>/dev/null; then
		rm -f "$probe" 2>/dev/null || true
		return 0
	fi
	return 1
}

path_dir() {
	case "${1:-}" in
		*/*)
			_pd="${1%/*}"
			[ -n "$_pd" ] && printf '%s' "$_pd" || printf '/'
			;;
		*) printf '.' ;;
	esac
}

current_uid() {
	if command -v id >/dev/null 2>&1; then
		_uid="$(id -u 2>/dev/null || true)"
		case "$_uid" in
			''|*[!0-9]*) ;;
			*) printf '%s' "$_uid"; return 0 ;;
		esac
	fi
	if [ -n "${EUID:-}" ]; then
		printf '%s' "$EUID"
		return 0
	fi
	printf '0'
}

is_termux() {
	[ -n "${TERMUX_VERSION:-}" ] || [ -d /data/data/com.termux/files/usr ] || [ -d /data/data/com.termux ]
}

detect_os() {
	if is_termux || command -v getprop >/dev/null 2>&1 || [ -x /system/bin/getprop ]; then
		printf 'android'
		return 0
	fi
	if [ -f /etc/openwrt_release ] || { [ -x /sbin/procd ] && [ ! -d /run/systemd/system ]; }; then
		printf 'openwrt'
		return 0
	fi
	_uname_s="$(uname -s 2>/dev/null || /usr/bin/uname -s 2>/dev/null || sysctl -n kern.ostype 2>/dev/null || /usr/sbin/sysctl -n kern.ostype 2>/dev/null || true)"
	if [ -z "$_uname_s" ]; then
		if [ -d /System/Library/CoreServices ] || [ -f /System/Library/CoreServices/SystemVersion.plist ] || [ -x /usr/bin/sw_vers ]; then
			_uname_s="Darwin"
		elif [ -d /proc ] || [ -f /etc/os-release ]; then
			_uname_s="Linux"
		fi
	fi
	case "$_uname_s" in
		Darwin*) printf 'macos' ;;
		Linux*) printf 'linux' ;;
		*) echo "Unsupported OS: ${_uname_s:-unknown}" >&2; exit 1 ;;
	esac
}

detect_arch() {
	m="$(uname -m 2>/dev/null || /usr/bin/uname -m 2>/dev/null || sysctl -n hw.machine 2>/dev/null || /usr/sbin/sysctl -n hw.machine 2>/dev/null || arch 2>/dev/null || /usr/bin/arch 2>/dev/null || true)"
	if [ -z "$m" ]; then
		_arm64="$(sysctl -n hw.optional.arm64 2>/dev/null || /usr/sbin/sysctl -n hw.optional.arm64 2>/dev/null || echo 0)"
		if [ "$_arm64" = "1" ]; then
			m="arm64"
		elif [ -r /proc/cpuinfo ]; then
			m="$(LC_ALL=C sed -n 's/^Architecture[[:space:]]*:[[:space:]]*//p; s/^machine[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo 2>/dev/null | head -n 1 || true)"
		fi
	fi
	[ -z "$m" ] && m="amd64"
	case "$m" in
		x86_64|amd64) printf 'amd64' ;;
		aarch64|arm64|armv8*) printf 'arm64' ;;
		armv7*|armhf|armv6*|arm*) printf 'armv7' ;;
		mipsel*|mips*el|mips64el*) printf 'mipsle' ;;
		mips*)
			if [ -f /etc/openwrt_release ] && grep -qi 'mipsel' /etc/openwrt_release 2>/dev/null; then
				printf 'mipsle'
			else
				printf 'mips'
			fi
			;;
		*) printf '%s' "$m" ;;
	esac
}

probe_downloader() {
	if [ -n "${CSLITE_DOWNLOADER:-}" ]; then
		printf '%s' "$CSLITE_DOWNLOADER"
		return 0
	fi
	for tool in curl /system/bin/curl; do
		if command -v "$tool" >/dev/null 2>&1 || [ -x "$tool" ]; then
			printf '%s' "$tool"
			return 0
		fi
	done
	for tool in wget /system/bin/wget; do
		if command -v "$tool" >/dev/null 2>&1 || [ -x "$tool" ]; then
			printf '%s' "$tool"
			return 0
		fi
	done
	if command -v uclient-fetch >/dev/null 2>&1; then
		printf 'uclient-fetch'
		return 0
	fi
	for bb in /data/adb/magisk/busybox /data/adb/ksu/bin/busybox /data/adb/ap/bin/busybox; do
		if [ -x "$bb" ]; then
			printf 'busybox:%s' "$bb"
			return 0
		fi
	done
	echo "Error: curl, wget, or uclient-fetch is required." >&2
	exit 1
}

fetch_file() {
	src="$1"
	dest="$2"
	tool="$3"
	timeout_sec="${4:-}"
	req_api_key="${5:-}"

	case "$src" in
		file://*)
			cp "${src#file://}" "$dest"
			return $?
			;;
	esac
	if [ -f "$src" ]; then
		cp "$src" "$dest"
		return $?
	fi

	case "$src" in
		https://*)
			case "$tool" in
				wget|/system/bin/wget|uclient-fetch|busybox:*)
					echo "Warning: ${tool} may not support HTTPS for ${src}; please use an http:// server URL." >&2
					;;
			esac
			;;
	esac

	ref_hdr=""
	key_hdr=""
	if [ -n "${SERVER_BASE:-}" ]; then
		case "$src" in
			"${SERVER_BASE}/"*)
				ref_hdr="${SERVER_BASE}/install"
				key_hdr="$req_api_key"
				;;
		esac
	fi

	wget_timeout=""
	if [ -n "$timeout_sec" ]; then
		wget_timeout="$timeout_sec"
		[ "$wget_timeout" -gt 10 ] 2>/dev/null && wget_timeout=10
	fi

	rc=0
	case "$tool" in
		curl|/system/bin/curl)
			set -- -fsSL -A "CSLite-Installer/1.0"
			[ -n "$ref_hdr" ] && set -- "$@" -H "Referer: $ref_hdr"
			[ -n "$key_hdr" ] && set -- "$@" -H "X-API-Key: $key_hdr"
			[ -n "$timeout_sec" ] && set -- "$@" --connect-timeout 6 -m "$timeout_sec"
			"$tool" "$@" -o "$dest" "$src" || rc=$?
			return "$rc"
			;;
		wget|/system/bin/wget|uclient-fetch)
			set -- -q
			if [ -n "$wget_timeout" ]; then
				help_out="$("$tool" --help </dev/null 2>&1 || true)"
				case " $(printf '%s' "$help_out" | tr '\t\r\n' '   ') " in
					*--timeout*|*' -T '*) set -- "$@" -T "$wget_timeout" ;;
				esac
				case " $(printf '%s' "$help_out" | tr '\t\r\n' '   ') " in
					*--tries*|*' -t '*) set -- "$@" -t 1 ;;
				esac
			else
				help_out="$("$tool" --help </dev/null 2>&1 || true)"
			fi
			case "$help_out" in
				*--header*)
					set -- "$@" --header="User-Agent: CSLite-Installer/1.0"
					[ -n "$ref_hdr" ] && set -- "$@" --header="Referer: $ref_hdr"
					[ -n "$key_hdr" ] && set -- "$@" --header="X-API-Key: $key_hdr"
					;;
			esac
			"$tool" "$@" -O "$dest" "$src" || rc=$?
			return "$rc"
			;;
		busybox:*)
			bb="${tool#busybox:}"
			set -- wget -q
			help_out="$("$bb" wget --help </dev/null 2>&1 || true)"
			if [ -n "$wget_timeout" ]; then
				case " $(printf '%s' "$help_out" | tr '\t\r\n' '   ') " in
					*--timeout*|*' -T '*) set -- "$@" -T "$wget_timeout" ;;
				esac
				case " $(printf '%s' "$help_out" | tr '\t\r\n' '   ') " in
					*--tries*|*' -t '*) set -- "$@" -t 1 ;;
				esac
			fi
			case "$help_out" in
				*--header*)
					set -- "$@" --header="User-Agent: CSLite-Installer/1.0"
					[ -n "$ref_hdr" ] && set -- "$@" --header="Referer: $ref_hdr"
					[ -n "$key_hdr" ] && set -- "$@" --header="X-API-Key: $key_hdr"
					;;
			esac
			"$bb" "$@" -O "$dest" "$src" || rc=$?
			return "$rc"
			;;
		*) return 1 ;;
	esac
}
pick_tmp_dir() {
	td="${TMPDIR:-}"
	while [ "${td%/}" != "$td" ] && [ "$td" != "/" ]; do
		td="${td%/}"
	done
	if is_writable_dir "$td"; then
		printf '%s' "$td"
		return 0
	fi
	if is_writable_dir "/tmp"; then
		printf '/tmp'
		return 0
	fi
	if [ -n "${PREFIX:-}" ] && is_writable_dir "${PREFIX%/}/tmp"; then
		printf '%s/tmp' "${PREFIX%/}"
		return 0
	fi
	if is_writable_dir "/data/local/tmp"; then
		printf '/data/local/tmp'
		return 0
	fi
	if [ -n "${HOME:-}" ] && is_writable_dir "$HOME"; then
		printf '%s' "${HOME%/}"
		return 0
	fi
	printf '.'
}

read_magic_hex() {
	f="$1"
	if command -v od >/dev/null 2>&1; then
		hex="$(dd if="$f" bs=1 count=4 2>/dev/null | od -A n -t x1 2>/dev/null | LC_ALL=C tr -d ' \t\r\n' || true)"
		if [ -n "$hex" ]; then
			printf '%s' "$hex"
			return 0
		fi
	fi
	if command -v hexdump >/dev/null 2>&1; then
		hex="$(dd if="$f" bs=1 count=4 2>/dev/null | hexdump -v -e '1/1 "%02x"' 2>/dev/null || true)"
		if [ -n "$hex" ]; then
			printf '%s' "$hex"
			return 0
		fi
	fi
	return 1
}

verify_binary_magic() {
	f="$1"
	os_kind="$2"
	[ -s "$f" ] || return 1
	sz="$(wc -c < "$f" 2>/dev/null | LC_ALL=C tr -d ' \t\r\n' || echo 0)"
	case "$sz" in
		''|*[!0-9]*) sz=0 ;;
	esac
	[ "$sz" -ge 1024 ] || return 1

	if magic="$(read_magic_hex "$f")"; then
		case "$os_kind" in
			macos|darwin)
				case "$magic" in
					cffaedfe|cefaedfe|cafebabe|feedfacf|feedface) return 0 ;;
					*) return 1 ;;
				esac
				;;
			*)
				[ "$magic" = "7f454c46" ]
				return $?
				;;
		esac
	fi

	# Fallback sanity check when neither od nor hexdump exists.
	head_txt="$(dd if="$f" bs=1 count=32 2>/dev/null | LC_ALL=C tr -d '\0' || true)"
	case "$head_txt" in
		""|'<'*|'#'*|'{'*) return 1 ;;
	esac
	return 0
}

verify_shell_script() {
	f="$1"
	[ -s "$f" ] || return 1
	first_line="$(sed -n '1p' "$f" 2>/dev/null | LC_ALL=C tr -d '\r' || true)"
	case "$first_line" in
		"#!"*) return 0 ;;
		*) return 1 ;;
	esac
}

env_quote() {
	_v="${1:-}"
	case "$_v" in
		''|*[[:space:]\"\'\\\#\$]*)
			_e="$(printf '%s' "$_v" | sed 's/\\/\\\\/g; s/"/\\"/g')"
			printf '"%s"' "$_e"
			;;
		*)
			printf '%s' "$_v"
			;;
	esac
}

write_config_env() {
	cfg_file="$1"
	p_int="${POLL_INTERVAL:-5}"
	h_int="${HEARTBEAT_INTERVAL:-60}"
	case "$p_int" in ''|*[!0-9]*|0) p_int=5 ;; esac
	case "$h_int" in ''|*[!0-9]*|0) h_int=60 ;; esac
	mkdir -p "$(path_dir "$cfg_file")"
	tmp_cfg="${cfg_file}.tmp.$$"
	cat > "$tmp_cfg" <<EOF
CSLITE_SERVER=$(env_quote "$SERVER")
CSLITE_API_KEY=$(env_quote "$API_KEY")
CSLITE_NAME=$(env_quote "$DEVICE_NAME")
CSLITE_DEVICE_ID=$(env_quote "$DEVICE_ID")
CSLITE_POLL_INTERVAL=${p_int}
CSLITE_HEARTBEAT_INTERVAL=${h_int}
CSLITE_LOG_LEVEL=info
EOF
	chmod 600 "$tmp_cfg" 2>/dev/null || true
	mv "$tmp_cfg" "$cfg_file"
}

stop_pid_file() {
	pf="$1"
	[ -f "$pf" ] || return 0
	old_pid="$(cat "$pf" 2>/dev/null | tr -d ' \t\r\n' || true)"
	case "$old_pid" in
		''|*[!0-9]*)
			rm -f "$pf"
			return 0
			;;
	esac
	if kill -0 "$old_pid" 2>/dev/null; then
		kill -TERM "$old_pid" 2>/dev/null || true
		sleep 1
		if kill -0 "$old_pid" 2>/dev/null; then
			kill -KILL "$old_pid" 2>/dev/null || true
		fi
	fi
	rm -f "$pf"
}

resolve_shell_bin() {
	if [ -x /bin/sh ]; then
		printf '/bin/sh'
	elif [ -n "${PREFIX:-}" ] && [ -x "${PREFIX%/}/bin/sh" ]; then
		printf '%s/bin/sh' "${PREFIX%/}"
	elif [ -x /system/bin/sh ]; then
		printf '/system/bin/sh'
	elif command -v sh >/dev/null 2>&1; then
		command -v sh
	else
		printf '/bin/sh'
	fi
}

LOCAL_DIR=""
if [ -n "${0:-}" ] && [ -f "$0" ]; then
	LOCAL_DIR="$(CDPATH= cd -- "$(path_dir "$0")/.." 2>/dev/null && pwd || true)"
fi

fetch_lite_script() {
	dest="$1"
	if [ "$EXPLICIT_LITE" -eq 1 ] && [ -n "$BIN_URL" ]; then
		if fetch_file "$BIN_URL" "$dest" "$DL_TOOL" 2>/dev/null && verify_shell_script "$dest"; then
			return 0
		fi
		rm -f "$dest"
	fi

	server_lite="${SERVER_BASE}/agent-lite.sh"
	echo "Downloading lightweight agent from ${server_lite}..."
	if fetch_file "$server_lite" "$dest" "$DL_TOOL" 2>/dev/null && verify_shell_script "$dest"; then
		return 0
	fi
	rm -f "$dest"

	if [ -n "$LOCAL_DIR" ] && [ -f "${LOCAL_DIR}/openwrt/cslite-agent-lite.sh" ]; then
		cp "${LOCAL_DIR}/openwrt/cslite-agent-lite.sh" "$dest"
		verify_shell_script "$dest" && return 0
		rm -f "$dest"
	fi

	echo "Error: failed to download valid cslite-agent-lite.sh from ${server_lite}." >&2
	exit 1
}

fetch_openwrt_init() {
	dest="$1"
	if [ -n "$INIT_URL" ]; then
		if fetch_file "$INIT_URL" "$dest" "$DL_TOOL" 2>/dev/null && verify_shell_script "$dest"; then
			return 0
		fi
		rm -f "$dest"
	fi

	server_init="${SERVER_BASE}/openwrt/cslite-agent.init"
	if fetch_file "$server_init" "$dest" "$DL_TOOL" 2>/dev/null && verify_shell_script "$dest"; then
		return 0
	fi
	rm -f "$dest"

	if [ -n "$LOCAL_DIR" ] && [ -f "${LOCAL_DIR}/openwrt/cslite-agent.init" ]; then
		cp "${LOCAL_DIR}/openwrt/cslite-agent.init" "$dest"
		verify_shell_script "$dest" && return 0
		rm -f "$dest"
	fi

	return 1
}

run_lite_save_config() {
	lite_bin="$1"
	cfg_dir="$2"
	sh_bin="$3"

	set -- install --server "$SERVER" --key "$API_KEY"
	[ -n "$DEVICE_NAME" ] && set -- "$@" --name "$DEVICE_NAME"
	[ -n "$DEVICE_ID" ] && set -- "$@" --device-id "$DEVICE_ID"
	[ -n "$POLL_INTERVAL" ] && set -- "$@" --poll "$POLL_INTERVAL"
	[ -n "$HEARTBEAT_INTERVAL" ] && set -- "$@" --heartbeat "$HEARTBEAT_INTERVAL"
	[ "$USER_MODE" -eq 1 ] && set -- "$@" --user

	CSLITE_CONFIG_DIR="$cfg_dir" CSLITE_SKIP_SERVICE_EXEC=1 "$sh_bin" "$lite_bin" "$@"
}

install_android() {
	sh_bin="$(resolve_shell_bin)"
	if is_termux; then
		android_env="termux"
		prefix_dir="${PREFIX:-/data/data/com.termux/files/usr}"
		home_dir="${HOME:-/data/data/com.termux/files/home}"
		install_dir="${CSLITE_INSTALL_DIR:-${prefix_dir}/bin}"
		cfg_dir="${CSLITE_CONFIG_DIR:-${home_dir}/.config/cslite-agent}"
		boot_hook="${home_dir}/.termux/boot/cslite-agent.sh"
	elif [ -d /data/adb ] && [ -w /data/adb ]; then
		android_env="root-magisk"
		install_dir="${CSLITE_INSTALL_DIR:-/data/adb/cslite-agent}"
		cfg_dir="${CSLITE_CONFIG_DIR:-/data/adb/cslite-agent}"
		boot_hook="/data/adb/service.d/99-cslite-agent.sh"
	else
		android_env="adb-tmp"
		install_dir="${CSLITE_INSTALL_DIR:-/data/local/tmp/cslite-agent}"
		cfg_dir="${CSLITE_CONFIG_DIR:-/data/local/tmp/cslite-agent}"
		boot_hook=""
	fi

	mkdir -p "$install_dir" "$cfg_dir"
	tmp_dl="${TMP_DIR}/cslite-dl.$$"
	trap 'rm -f "$tmp_dl"' EXIT INT TERM

	mode=""
	install_bin=""
	if [ "$LITE_MODE" -eq 0 ]; then
		try_url="$BIN_URL"
		if [ -z "$try_url" ]; then
			[ -n "${SERVER_BASE:-}" ] && [ -n "${API_KEY:-}" ] || {
				echo "Error: --server and --key are required to download cslite-agent." >&2
				exit 1
			}
			try_url="${SERVER_BASE}/api/agent/download/${VERSION}/cslite-agent-linux-${ARCH}"
		fi
		echo "Downloading cslite-agent (android/${ARCH}, env=${android_env}) from ${try_url}..."
		if fetch_file "$try_url" "$tmp_dl" "$DL_TOOL" 20 "$API_KEY" && verify_binary_magic "$tmp_dl" "android"; then
			install_bin="${install_dir}/cslite-agent"
			chmod 0755 "$tmp_dl"
			mv "$tmp_dl" "$install_bin"
			mode="full"
		else
			echo "Error: failed to download cslite-agent from ${try_url}; pass --lite to install lite agent." >&2
			rm -f "$tmp_dl"
			exit 1
		fi
	fi

	if [ "$LITE_MODE" -eq 1 ]; then
		fetch_lite_script "$tmp_dl"
		if [ ! -x /bin/sh ] && [ -n "$sh_bin" ]; then
			sed "1s|^#!/bin/sh|#!${sh_bin}|" "$tmp_dl" > "${tmp_dl}.shebang"
			mv "${tmp_dl}.shebang" "$tmp_dl"
		fi
		install_bin="${install_dir}/cslite-agent-lite"
		chmod 0755 "$tmp_dl"
		mv "$tmp_dl" "$install_bin"
		mode="lite"
	fi

	cfg_file="${cfg_dir}/config.env"
	log_file="${cfg_dir}/cslite-agent.log"
	pid_file="${TMP_DIR}/cslite-agent.pid"
	lite_pid_file="${TMP_DIR}/cslite-agent-lite.pid"
	write_config_env "$cfg_file"

	if [ "${CSLITE_SKIP_SERVICE_EXEC:-0}" = "1" ]; then
		echo "Installed ${mode} agent to ${install_bin} (config: ${cfg_file}); skipped service start (CSLITE_SKIP_SERVICE_EXEC=1)."
		return 0
	fi

	if [ -n "$boot_hook" ]; then
		mkdir -p "$(path_dir "$boot_hook")"
		if [ "$android_env" = "termux" ]; then
			cat > "$boot_hook" <<EOF
#!${sh_bin}
termux-wake-lock >/dev/null 2>&1 || true
export CSLITE_CONFIG_DIR="${cfg_dir}"
if [ -f "${pid_file}" ] && kill -0 "\$(cat "${pid_file}" 2>/dev/null)" 2>/dev/null; then
	exit 0
fi
EOF
			if [ "$mode" = "lite" ]; then
				printf 'nohup "%s" "%s" run --config "%s" >"%s" 2>&1 </dev/null &\n' "$sh_bin" "$install_bin" "$cfg_file" "$log_file" >> "$boot_hook"
			else
				printf 'nohup "%s" run --config "%s" >"%s" 2>&1 </dev/null &\n' "$install_bin" "$cfg_file" "$log_file" >> "$boot_hook"
			fi
			printf 'echo $! > "%s"\n' "$pid_file" >> "$boot_hook"
		else
			cat > "$boot_hook" <<EOF
#!${sh_bin}
(
	i=0
	while [ "\$i" -lt 30 ]; do
		[ "\$(getprop sys.boot_completed 2>/dev/null)" = "1" ] && break
		sleep 2
		i=\$((i + 1))
	done
	export CSLITE_CONFIG_DIR="${cfg_dir}"
	if [ -f "${pid_file}" ] && kill -0 "\$(cat "${pid_file}" 2>/dev/null)" 2>/dev/null; then
		exit 0
	fi
EOF
			if [ "$mode" = "lite" ]; then
				printf '\t"%s" "%s" run --config "%s" >"%s" 2>&1 </dev/null &\n' "$sh_bin" "$install_bin" "$cfg_file" "$log_file" >> "$boot_hook"
			else
				printf '\t"%s" run --config "%s" >"%s" 2>&1 </dev/null &\n' "$install_bin" "$cfg_file" "$log_file" >> "$boot_hook"
			fi
			cat >> "$boot_hook" <<EOF
	echo \$! > "${pid_file}"
) &
EOF
		fi
		chmod 0755 "$boot_hook"
	fi

	stop_pid_file "$pid_file"
	stop_pid_file "$lite_pid_file"

	export CSLITE_CONFIG_DIR="$cfg_dir"
	if [ "$mode" = "lite" ]; then
		if command -v nohup >/dev/null 2>&1; then
			nohup "$sh_bin" "$install_bin" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		else
			"$sh_bin" "$install_bin" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		fi
	else
		if command -v nohup >/dev/null 2>&1; then
			nohup "$install_bin" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		else
			"$install_bin" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		fi
	fi
	ag_pid=$!
	printf '%s\n' "$ag_pid" > "$pid_file"

	sleep 1
	if kill -0 "$ag_pid" 2>/dev/null; then
		echo "cslite-agent (${mode}, android/${ARCH}) started (pid=${ag_pid})"
	else
		echo "Warning: agent process exited early; check log at ${log_file}" >&2
	fi
	echo "  Binary: ${install_bin}"
	echo "  Config: ${cfg_file}"
	echo "  Log:    ${log_file}"
	[ -n "$boot_hook" ] && echo "  Boot:   ${boot_hook}" || true
}

start_nohup_fallback() {
	bin_path="$1"
	cfg_dir="$2"
	cfg_file="$3"
	is_lite="$4"
	sh_bin="$5"
	log_file="${cfg_dir}/cslite-agent.log"
	mkdir -p "$cfg_dir" 2>/dev/null || true
	is_writable_dir "$cfg_dir" || log_file="${TMP_DIR}/cslite-agent.log"
	pid_file="${TMP_DIR}/cslite-agent.pid"
	lite_pid_file="${TMP_DIR}/cslite-agent-lite.pid"

	stop_pid_file "$pid_file"
	stop_pid_file "$lite_pid_file"

	export CSLITE_CONFIG_DIR="$cfg_dir"
	if command -v nohup >/dev/null 2>&1; then
		if [ "$is_lite" -eq 1 ]; then
			nohup "$sh_bin" "$bin_path" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		else
			nohup "$bin_path" run --config "$cfg_file" >"$log_file" 2>&1 </dev/null &
		fi
	else
		if [ "$is_lite" -eq 1 ]; then
			( trap '' HUP; exec "$sh_bin" "$bin_path" run --config "$cfg_file" ) >"$log_file" 2>&1 </dev/null &
		else
			( trap '' HUP; exec "$bin_path" run --config "$cfg_file" ) >"$log_file" 2>&1 </dev/null &
		fi
	fi
	ag_pid=$!
	printf '%s\n' "$ag_pid" > "$pid_file"
	echo "Started cslite-agent in background (pid=${ag_pid}, log=${log_file})"
}

OS="$(detect_os)"
ARCH="$(detect_arch)"
DL_TOOL="$(probe_downloader)"
TMP_DIR="$(pick_tmp_dir)"

is_auth_code_token() {
	case "$1" in
		[0-9][0-9][0-9][0-9][0-9][0-9]|[tT]-[0-9][0-9][0-9][0-9][0-9][0-9]) return 0 ;;
		*) return 1 ;;
	esac
}

if [ -z "$API_KEY" ]; then
	if [ -r /dev/tty ] && [ "${CSLITE_NON_INTERACTIVE:-0}" != "1" ]; then
		printf 'Enter 6-digit auth code (or API key): ' >/dev/tty
		IFS= read -r _cslite_input </dev/tty || _cslite_input=""
		API_KEY="$(printf '%s' "$_cslite_input" | tr -d ' \t\r\n')"
	fi
	if [ -z "$API_KEY" ]; then
		echo "Error: 6-digit auth code or API key is required." >&2
		exit 1
	fi
fi

if is_auth_code_token "$API_KEY"; then
	_code_norm="${API_KEY#[tT]-}"
	_code_env="${TMP_DIR}/cslite-code.$$"
	_tried_post=0
	case "$DL_TOOL" in
		curl|/system/bin/curl)
			_tried_post=1
			"$DL_TOOL" -fsSL -A "CSLite-Installer/1.0" \
				--connect-timeout 6 -m 15 \
				-X POST -H "Content-Type: application/json" \
				-d "{\"code\":\"${_code_norm}\"}" -o "$_code_env" \
				"${SERVER_BASE}/api/auth/redeem-code?format=env" 2>/dev/null || true
			;;
		wget|/system/bin/wget|uclient-fetch)
			if "$DL_TOOL" --help 2>&1 | grep -q -- '--post-data'; then
				_tried_post=1
				"$DL_TOOL" -q --header="Content-Type: application/json" \
					--post-data="{\"code\":\"${_code_norm}\"}" -O "$_code_env" \
					"${SERVER_BASE}/api/auth/redeem-code?format=env" 2>/dev/null || true
			fi
			;;
	esac
	if [ "$_tried_post" -eq 0 ]; then
		if ! fetch_file "${SERVER_BASE}/t-${_code_norm}?format=env" "$_code_env" "$DL_TOOL" 15 2>/dev/null; then
			rm -f "$_code_env"
			echo "Error: failed to redeem auth code ${_code_norm} (disabled, expired, or invalid)." >&2
			exit 1
		fi
	fi
	[ -f "$_code_env" ] || : > "$_code_env"
	_resolved_key="$(sed -n 's/^CSLITE_API_KEY=//p' "$_code_env" | head -n 1 | tr -d '\r')"
	_resolved_dev="$(sed -n 's/^CSLITE_DEVICE_ID=//p' "$_code_env" | head -n 1 | tr -d '\r')"
	rm -f "$_code_env"
	if [ -z "$_resolved_key" ]; then
		echo "Error: auth code ${_code_norm} is invalid, expired, or burned." >&2
		exit 1
	fi
	API_KEY="$_resolved_key"
	[ -z "$DEVICE_ID" ] && [ -n "$_resolved_dev" ] && DEVICE_ID="$_resolved_dev"
fi

if [ "$OS" = "android" ]; then
	install_android
	exit 0
fi

# On OpenWrt, automatically choose lite mode if flash space < 800 KB.
if [ "$OS" = "openwrt" ] && [ "$LITE_MODE" -eq 0 ]; then
	if df_out="$(df -k /overlay 2>/dev/null)" && [ -n "$df_out" ]; then
		:
	else
		df_out="$(df -k / 2>/dev/null || true)"
	fi
	avail_kb="$(printf '%s\n' "$df_out" | awk 'NR>1 { if (NF>=6 && $4~/^[0-9]+$/) { print $4; exit } else if (NF==5 && $3~/^[0-9]+$/) { print $3; exit } }' 2>/dev/null || true)"
	case "$avail_kb" in
		''|*[!0-9]*) ;;
		*)
			if [ "$avail_kb" -lt 800 ]; then
				echo "OpenWrt free flash ${avail_kb} KB < 800 KB; automatically selecting lite agent."
				LITE_MODE=1
			fi
			;;
	esac
fi

if [ -n "${CSLITE_INSTALL_DIR:-}" ]; then
	INSTALL_DIR="$CSLITE_INSTALL_DIR"
elif [ "$OS" = "openwrt" ]; then
	if is_writable_dir "/usr/bin"; then
		INSTALL_DIR="/usr/bin"
	elif is_writable_dir "/etc" || is_writable_dir "/etc/cslite-agent"; then
		INSTALL_DIR="/etc/cslite-agent"
		echo "OpenWrt /usr/bin is read-only; installing into ${INSTALL_DIR}"
	elif is_writable_dir "/data" || is_writable_dir "/data/cslite-agent"; then
		INSTALL_DIR="/data/cslite-agent"
		echo "OpenWrt /usr/bin is read-only; installing into ${INSTALL_DIR}"
	else
		INSTALL_DIR="$TMP_DIR"
		echo "OpenWrt flash directories are read-only; installing into ${INSTALL_DIR}"
	fi
elif [ "$USER_MODE" -eq 1 ] || [ "$(current_uid)" -ne 0 ]; then
	if [ -n "${HOME:-}" ] && { mkdir -p "${HOME}/.local/bin" 2>/dev/null && is_writable_dir "${HOME}/.local/bin"; }; then
		INSTALL_DIR="${HOME}/.local/bin"
	else
		INSTALL_DIR="${TMP_DIR}/cslite-agent"
	fi
	USER_MODE=1
else
	if mkdir -p "/usr/local/bin" 2>/dev/null && is_writable_dir "/usr/local/bin"; then
		INSTALL_DIR="/usr/local/bin"
	elif [ -n "${HOME:-}" ] && { mkdir -p "${HOME}/.local/bin" 2>/dev/null && is_writable_dir "${HOME}/.local/bin"; }; then
		INSTALL_DIR="${HOME}/.local/bin"
	else
		INSTALL_DIR="${TMP_DIR}/cslite-agent"
		echo "System bin directory is read-only; installing into ${INSTALL_DIR}"
	fi
fi

mkdir -p "$INSTALL_DIR"

TMP_DL="${TMP_DIR}/cslite-dl.$$"
trap 'rm -f "$TMP_DL"' EXIT INT TERM

INSTALLED_MODE=""
INSTALL_BIN=""
SERVICE_BIN=""

if [ "$LITE_MODE" -eq 0 ]; then
	BIN_OS="$OS"
	[ "$BIN_OS" = "openwrt" ] && BIN_OS="linux"
	[ "$BIN_OS" = "macos" ] && BIN_OS="darwin"

	TRY_URL="$BIN_URL"
	AGENT_ASSET="cslite-agent-${BIN_OS}-${ARCH}"
	if [ -z "$TRY_URL" ] && [ -n "${SERVER_BASE:-}" ] && [ -n "${API_KEY:-}" ]; then
		case "$SERVER_BASE" in
			https://*)
				echo "Warning: SERVER_BASE uses https:// (${SERVER_BASE}); agent installs prefer http:// for low-memory devices without TLS." >&2
				;;
		esac
		TRY_URL="${SERVER_BASE}/api/agent/download/${VERSION}/${AGENT_ASSET}"
	fi

	echo "Downloading cslite-agent (${OS}/${ARCH}) from ${TRY_URL}..."
	rm -f "$TMP_DL"
	if [ -n "$TRY_URL" ] && fetch_file "$TRY_URL" "$TMP_DL" "$DL_TOOL" 20 "$API_KEY" && verify_binary_magic "$TMP_DL" "$OS"; then
		_bin_runnable=1
		if [ "$OS" = "macos" ] && [ "${CSLITE_SKIP_SERVICE_EXEC:-0}" != "1" ]; then
			chmod 0755 "$TMP_DL" 2>/dev/null || true
			"$TMP_DL" version >/dev/null 2>&1 || _bin_runnable=0
		fi
		if [ "$_bin_runnable" -eq 1 ]; then
			INSTALL_BIN="${INSTALL_DIR}/cslite-agent"
			chmod 0755 "$TMP_DL"
			mv "$TMP_DL" "$INSTALL_BIN"
			ln -sf cslite-agent "${INSTALL_DIR}/cslite-daemon"
			SERVICE_BIN="${INSTALL_DIR}/cslite-daemon"
			INSTALLED_MODE="full"
		else
			echo "Error: downloaded macOS binary cannot execute here (Recovery/arch mismatch); pass --lite to install lite agent." >&2
			rm -f "$TMP_DL"
			exit 1
		fi
	else
		echo "Error: failed to download cslite-agent binary from server; pass --lite to install lite agent." >&2
		rm -f "$TMP_DL"
		exit 1
	fi
fi

if [ "$LITE_MODE" -eq 1 ]; then
	fetch_lite_script "$TMP_DL"
	INSTALL_BIN="${INSTALL_DIR}/cslite-agent-lite"
	chmod 0755 "$TMP_DL"
	mv "$TMP_DL" "$INSTALL_BIN"
	SERVICE_BIN="$INSTALL_BIN"
	INSTALLED_MODE="lite"
fi

SH_BIN="$(resolve_shell_bin)"

if [ -n "${CSLITE_CONFIG_DIR:-}" ]; then
	CFG_DIR="$CSLITE_CONFIG_DIR"
elif [ "$OS" = "openwrt" ]; then
	if is_writable_dir "/etc" || is_writable_dir "/etc/cslite-agent"; then
		CFG_DIR="/etc/cslite-agent"
	elif is_writable_dir "/data" || is_writable_dir "/data/cslite-agent"; then
		CFG_DIR="/data/cslite-agent"
	else
		CFG_DIR="${TMP_DIR}/cslite-agent"
	fi
elif [ "$USER_MODE" -eq 1 ] || [ "$(current_uid)" -ne 0 ]; then
	if [ "$OS" = "macos" ] && [ "$INSTALLED_MODE" = "full" ]; then
		CFG_DIR="${HOME:-$TMP_DIR}/Library/Application Support/cslite-agent"
	else
		CFG_DIR="${HOME:-$TMP_DIR}/.config/cslite-agent"
	fi
else
	if [ "$OS" = "macos" ]; then
		CFG_DIR="/Library/Application Support/cslite-agent"
	else
		CFG_DIR="/etc/cslite-agent"
	fi
fi
if [ -z "${CSLITE_CONFIG_DIR:-}" ]; then
	mkdir -p "$CFG_DIR" 2>/dev/null || true
	if ! is_writable_dir "$CFG_DIR"; then
		CFG_DIR="${TMP_DIR}/cslite-agent"
		mkdir -p "$CFG_DIR" 2>/dev/null || true
	fi
fi
CFG_FILE="${CFG_DIR}/config.env"

if [ "$INSTALLED_MODE" = "full" ]; then
	set -- install --server "$SERVER" --key "$API_KEY" --config "$CFG_FILE"
	[ -n "$DEVICE_NAME" ] && set -- "$@" --name "$DEVICE_NAME"
	[ -n "$DEVICE_ID" ] && set -- "$@" --device-id "$DEVICE_ID"
	[ -n "$POLL_INTERVAL" ] && set -- "$@" --poll "$POLL_INTERVAL"
	[ -n "$HEARTBEAT_INTERVAL" ] && set -- "$@" --heartbeat "$HEARTBEAT_INTERVAL"
	[ "$USER_MODE" -eq 1 ] && set -- "$@" --user
	CSLITE_CONFIG_DIR="$CFG_DIR" exec "$INSTALL_BIN" "$@"
fi

if [ "${CSLITE_SKIP_SERVICE_EXEC:-0}" = "1" ]; then
	run_lite_save_config "$INSTALL_BIN" "$CFG_DIR" "$SH_BIN"
	echo "Installed lite agent to ${INSTALL_BIN} (config: ${CFG_FILE}); skipped service exec."
	exit 0
fi

# Lite shell fallback service setup
case "$OS" in
	openwrt)
		mkdir -p "$CFG_DIR" 2>/dev/null || true
		INIT_DST="/etc/init.d/cslite-agent"
		if is_writable_dir "/etc/init.d" || is_writable_dir "/etc"; then
			mkdir -p /etc/init.d 2>/dev/null || true
			if fetch_openwrt_init "${TMP_DIR}/cslite-init.$$"; then
				chmod 0755 "${TMP_DIR}/cslite-init.$$"
				mv "${TMP_DIR}/cslite-init.$$" "$INIT_DST"
			fi
		fi
		if [ -x "$INIT_DST" ]; then
			set -- install --server "$SERVER" --key "$API_KEY"
			[ -n "$DEVICE_NAME" ] && set -- "$@" --name "$DEVICE_NAME"
			[ -n "$DEVICE_ID" ] && set -- "$@" --device-id "$DEVICE_ID"
			[ -n "$POLL_INTERVAL" ] && set -- "$@" --poll "$POLL_INTERVAL"
			[ -n "$HEARTBEAT_INTERVAL" ] && set -- "$@" --heartbeat "$HEARTBEAT_INTERVAL"
			CSLITE_CONFIG_DIR="$CFG_DIR" "$SH_BIN" "$INSTALL_BIN" "$@"
		else
			run_lite_save_config "$INSTALL_BIN" "$CFG_DIR" "$SH_BIN"
			start_nohup_fallback "$SERVICE_BIN" "$CFG_DIR" "$CFG_FILE" 1 "$SH_BIN"
		fi
		;;
	*)
		run_lite_save_config "$INSTALL_BIN" "$CFG_DIR" "$SH_BIN"
		start_nohup_fallback "$SERVICE_BIN" "$CFG_DIR" "$CFG_FILE" 1 "$SH_BIN"
		;;
esac
