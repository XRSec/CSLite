#!/bin/sh
# Purpose: Upgrade an installed CSLite agent binary or POSIX lite script in place.
# Context: Served at /u and /upgrade.sh; assembled from upgrade/01, install/02-detect, install/03-http, upgrade/02.
# Usage: upgrade.sh [--server <url>] [--version <tag>] [--bin-url <url>] [--config <path>] [--lite] [--dry-run]
# Requires: POSIX sh, existing CSLite config.env (or --server), and curl/wget/uclient-fetch/openssl.

set -eu

DEFAULT_SERVER="__CSLITE_DEFAULT_SERVER__"
REPO_DEFAULT="XRSec/Cslite"

SERVER="${CSLITE_SERVER:-}"
VERSION="${CSLITE_VERSION:-latest}"
BIN_URL="${CSLITE_BIN_URL:-}"
CFG_FILE="${CSLITE_CONFIG:-}"
EXPECTED_SHA256="${CSLITE_UPGRADE_SHA256:-}"
SHA256_MAP="${CSLITE_UPGRADE_SHA256_MAP:-}"
FORCE_LITE=0
[ "${CSLITE_LITE:-0}" = "1" ] && FORCE_LITE=1
AUTO_UPGRADE=0
[ "${CSLITE_UPGRADE_AUTO:-0}" = "1" ] && AUTO_UPGRADE=1
DRY_RUN=0

usage() {
	cat <<EOF
Usage: upgrade.sh [--server <url>] [--version <tag>] [--bin-url <url>] [--config <path>] [--sha256 <hex>] [--sha256-map <k=v,...>] [--lite] [--auto] [--dry-run]
EOF
}

while [ $# -gt 0 ]; do
	case "$1" in
		--server) [ $# -ge 2 ] || { echo "Missing --server value" >&2; exit 2; }; SERVER="$2"; shift 2 ;;
		--server=*) SERVER="${1#*=}"; shift ;;
		--version) [ $# -ge 2 ] || { echo "Missing --version value" >&2; exit 2; }; VERSION="$2"; shift 2 ;;
		--version=*) VERSION="${1#*=}"; shift ;;
		--bin-url) [ $# -ge 2 ] || { echo "Missing --bin-url value" >&2; exit 2; }; BIN_URL="$2"; shift 2 ;;
		--bin-url=*) BIN_URL="${1#*=}"; shift ;;
		--config) [ $# -ge 2 ] || { echo "Missing --config value" >&2; exit 2; }; CFG_FILE="$2"; shift 2 ;;
		--config=*) CFG_FILE="${1#*=}"; shift ;;
		--sha256) [ $# -ge 2 ] || { echo "Missing --sha256 value" >&2; exit 2; }; EXPECTED_SHA256="$2"; shift 2 ;;
		--sha256=*) EXPECTED_SHA256="${1#*=}"; shift ;;
		--sha256-map) [ $# -ge 2 ] || { echo "Missing --sha256-map value" >&2; exit 2; }; SHA256_MAP="$2"; shift 2 ;;
		--sha256-map=*) SHA256_MAP="${1#*=}"; shift ;;
		--lite) FORCE_LITE=1; shift ;;
		--auto) AUTO_UPGRADE=1; shift ;;
		--dry-run) DRY_RUN=1; shift ;;
		-h|--help) usage; exit 0 ;;
		--) shift ;;
		*) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
	esac
done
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

find_config() {
	if [ -n "$CFG_FILE" ] && [ -f "$CFG_FILE" ]; then printf '%s' "$CFG_FILE"; return 0; fi
	for d in "${CSLITE_CONFIG_DIR:-}" "/etc/cslite-agent" "/data/cslite-agent" "/data/adb/cslite-agent" \
		"/Library/Application Support/cslite-agent" "${HOME:-}/Library/Application Support/cslite-agent" \
		"${HOME:-}/.config/cslite-agent"; do
		[ -n "$d" ] && [ -f "${d%/}/config.env" ] && { printf '%s' "${d%/}/config.env"; return 0; }
		[ -n "$d" ] && [ -f "${d%/}/config.json" ] && { printf '%s' "${d%/}/config.json"; return 0; }
	done
	return 1
}

read_server_from_config() {
	[ -f "$1" ] || return 0
	while IFS= read -r _line || [ -n "$_line" ]; do
		_line="$(printf '%s' "$_line" | tr -d '\r')"
		case "$_line" in
			''|\#*) continue ;;
			export\ *) _line="${_line#export }" ;;
		esac
		case "$_line" in
			*=*)
				_k="${_line%%=*}"
				_v="${_line#*=}"
				;;
			*:*)
				_k="${_line%%:*}"
				_v="${_line#*:}"
				;;
			*) continue ;;
		esac
		_k="$(printf '%s' "$_k" | tr -d ' \t')"
		case "$_k" in
			CSLITE_SERVER|server)
				_v="$(printf '%s' "$_v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")"
				[ -n "$_v" ] && { printf '%s' "$_v"; return 0; }
				;;
		esac
	done < "$1"
	return 0
}

find_target_bin() {
	wanted="$1"
	for d in "${CSLITE_INSTALL_DIR:-}" "/usr/local/bin" "/usr/bin" "/etc/cslite-agent" \
		"/data/cslite-agent" "${HOME:-}/.local/bin" "/data/adb/cslite-agent" \
		"/data/data/com.termux/files/usr/bin" "/tmp"; do
		[ -n "$d" ] && [ -x "${d%/}/${wanted}" ] && { printf '%s' "${d%/}/${wanted}"; return 0; }
	done
	return 1
}

verify_upgrade_payload() {
	file="$1"; mode="$2"; os_kind="$3"
	[ -s "$file" ] || return 1
	if [ "$mode" = "lite" ]; then
		first="$(sed -n '1p' "$file" 2>/dev/null | LC_ALL=C tr -d '\r' || true)"
		case "$first" in "#!"*) return 0 ;; *) return 1 ;; esac
	fi
	sz="$(wc -c < "$file" 2>/dev/null | LC_ALL=C tr -d ' \t\r\n' || echo 0)"
	case "$sz" in ''|*[!0-9]*) sz=0 ;; esac
	[ "$sz" -ge 1024 ] || return 1
	magic=""
	if command -v od >/dev/null 2>&1; then
		magic="$(dd if="$file" bs=1 count=4 2>/dev/null | od -A n -t x1 2>/dev/null | LC_ALL=C tr -d ' \t\r\n' || true)"
	elif command -v hexdump >/dev/null 2>&1; then
		magic="$(dd if="$file" bs=1 count=4 2>/dev/null | hexdump -v -e '1/1 "%02x"' 2>/dev/null || true)"
	fi
	if [ -n "$magic" ]; then
		case "$os_kind" in
			macos|darwin)
				case "$magic" in cffaedfe|cefaedfe|cafebabe|feedfacf|feedface) return 0 ;; *) return 1 ;; esac ;;
			*) [ "$magic" = "7f454c46" ] && return 0 || return 1 ;;
		esac
	fi
	head_txt="$(dd if="$file" bs=1 count=32 2>/dev/null | LC_ALL=C tr -d '\0' || true)"
	case "$head_txt" in ""|'<'*|'#'*|'{'*) return 1 ;; esac
	return 0
}

detect_restart_kind() {
	if [ -x /etc/init.d/cslite-agent ] && [ ! -d /run/systemd/system ]; then
		if [ -f /etc/openwrt_release ] || grep -q 'procd' /etc/init.d/cslite-agent 2>/dev/null; then
			printf 'openwrt'; return 0
		fi
	fi
	if command -v rc-service >/dev/null 2>&1 && { [ -x /etc/init.d/cslite-agent ] || [ -f "${CSLITE_OPENRC_ROOT:-}/etc/init.d/cslite-agent" ]; }; then
		printf 'openrc'; return 0
	fi
	if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
		if [ "$(current_uid)" -ne 0 ] && systemctl --user status cslite-agent >/dev/null 2>&1; then
			printf 'systemd-user'; return 0
		fi
		printf 'systemd'; return 0
	fi
	if [ "$OS" = "macos" ] && command -v launchctl >/dev/null 2>&1; then
		if [ "$(current_uid)" -eq 0 ]; then printf 'launchd-system'; else printf 'launchd-user'; fi
		return 0
	fi
	printf 'nohup'
}

restart_agent() {
	kind="$1"; target="$2"; cfg="$3"
	case "$kind" in
		openwrt) /etc/init.d/cslite-agent restart ;;
		openrc) rc-service cslite-agent restart ;;
		systemd) systemctl restart cslite-agent ;;
		systemd-user) systemctl --user restart cslite-agent ;;
		launchd-system) launchctl kickstart -k system/com.cslite.agent ;;
		launchd-user) launchctl kickstart -k "gui/$(current_uid)/com.cslite.agent" ;;
		*)
			for pf in /var/run/cslite-agent.pid /tmp/cslite-agent.pid /tmp/cslite-agent-lite.pid; do
				if [ -f "$pf" ]; then
					old_pid="$(tr -d ' \r\n' < "$pf" 2>/dev/null || true)"
					[ -n "$old_pid" ] && kill "$old_pid" 2>/dev/null || true
					rm -f "$pf"
				fi
			done
			logf="${TMPDIR:-/tmp}/cslite-agent.log"
			if command -v nohup >/dev/null 2>&1; then
				nohup "$target" run --config "$cfg" >"$logf" 2>&1 </dev/null &
			else
				( trap '' HUP; exec "$target" run --config "$cfg" ) >"$logf" 2>&1 </dev/null &
			fi
			;;
	esac
}

OS="${CSLITE_UPGRADE_OS:-$(detect_os)}"
ARCH="${CSLITE_UPGRADE_ARCH:-$(detect_arch)}"
FOUND_CFG="$(find_config || true)"
if [ -z "$SERVER" ] && [ -n "$FOUND_CFG" ]; then SERVER="$(read_server_from_config "$FOUND_CFG")"; fi
if [ -z "$SERVER" ]; then
	case "$DEFAULT_SERVER" in __CSLITE_*) ;; http://*|https://*) SERVER="$DEFAULT_SERVER" ;; esac
fi
SERVER_BASE="${SERVER%/}"
case "$SERVER_BASE" in */api) SERVER_BASE="${SERVER_BASE%/api}" ;; esac

FULL_BIN="$(find_target_bin cslite-agent || true)"
LITE_BIN="$(find_target_bin cslite-agent-lite || true)"
if [ "$FORCE_LITE" -eq 1 ]; then
	MODE="lite"
	TARGET_BIN="${LITE_BIN:-/usr/local/bin/cslite-agent-lite}"
elif [ -n "$FULL_BIN" ]; then
	MODE="full"
	TARGET_BIN="$FULL_BIN"
elif [ -n "$LITE_BIN" ]; then
	MODE="lite"
	TARGET_BIN="$LITE_BIN"
else
	echo "Error: installed cslite-agent not found; pass --lite or install first." >&2
	exit 1
fi

read_api_key_from_config() {
	[ -n "${1:-}" ] && [ -f "$1" ] || return 0
	while IFS= read -r _line || [ -n "$_line" ]; do
		case "$_line" in
			""|\#*) continue ;;
			*=*) _k="${_line%%=*}"; _v="${_line#*=}" ;;
			*:*) _k="${_line%%:*}"; _v="${_line#*:}" ;;
			*) continue ;;
		esac
		_k="$(printf '%s' "$_k" | tr -d ' \t"')"
		case "$_k" in
			CSLITE_API_KEY|api_key)
				_v="$(printf '%s' "$_v" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")"
				[ -n "$_v" ] && { printf '%s' "$_v"; return 0; }
				;;
		esac
	done < "$1"
	return 0
}

CFG_API_KEY="${CSLITE_API_KEY:-}"
if [ -z "$CFG_API_KEY" ] && [ -n "${FOUND_CFG:-}" ]; then
	CFG_API_KEY="$(read_api_key_from_config "$FOUND_CFG")"
fi

DL_URL="$BIN_URL"
if [ -z "$DL_URL" ]; then
	if [ "$MODE" = "lite" ]; then
		[ -n "$SERVER_BASE" ] || { echo "Error: --server or config.env CSLITE_SERVER is required for lite upgrade." >&2; exit 1; }
		DL_URL="${SERVER_BASE}/agent-lite.sh"
	else
		[ -n "$SERVER_BASE" ] && [ -n "$CFG_API_KEY" ] || {
			echo "Error: --server/CSLITE_SERVER and CSLITE_API_KEY in config are required for server download." >&2
			exit 1
		}
		BIN_OS="$OS"
		[ "$BIN_OS" = "openwrt" ] && BIN_OS="linux"
		[ "$BIN_OS" = "macos" ] && BIN_OS="darwin"
		AGENT_ASSET="cslite-agent-${BIN_OS}-${ARCH}"
		case "$SERVER_BASE" in
			https://*)
				echo "Warning: SERVER_BASE uses https:// (${SERVER_BASE}); agent upgrades prefer http:// for devices without TLS." >&2
				;;
		esac
		DL_URL="${SERVER_BASE}/api/agent/download/${VERSION}/${AGENT_ASSET}"
	fi
fi

lookup_sha256_from_map() {
	_map="$1"
	_asset="$2"
	[ -n "$_map" ] && [ -n "$_asset" ] || return 1
	_old_ifs="$IFS"
	IFS=','
	for _pair in $_map; do
		_k="${_pair%%=*}"
		_v="${_pair#*=}"
		if [ "$_k" = "$_asset" ] && [ "$_v" != "$_pair" ]; then
			IFS="$_old_ifs"
			printf '%s' "$_v" | tr 'A-F' 'a-f'
			return 0
		fi
	done
	IFS="$_old_ifs"
	return 1
}

compute_sha256_file() {
	_f="$1"
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$_f" 2>/dev/null | awk '{print tolower($1); exit}'
		return 0
	fi
	if command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$_f" 2>/dev/null | awk '{print tolower($1); exit}'
		return 0
	fi
	if command -v openssl >/dev/null 2>&1; then
		openssl dgst -sha256 "$_f" 2>/dev/null | awk '{print tolower($NF); exit}'
		return 0
	fi
	return 1
}

if [ "$MODE" = "full" ] && [ -z "$EXPECTED_SHA256" ] && [ -n "$SHA256_MAP" ]; then
	_asset_name="${DL_URL##*/}"
	_asset_name="${_asset_name%%\?*}"
	EXPECTED_SHA256="$(lookup_sha256_from_map "$SHA256_MAP" "$_asset_name" || true)"
fi
EXPECTED_SHA256="$(printf '%s' "$EXPECTED_SHA256" | tr 'A-F' 'a-f' | tr -d ' \t\r\n')"
case "$EXPECTED_SHA256" in
	[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
	*) EXPECTED_SHA256="" ;;
esac

RESTART_KIND="$(detect_restart_kind)"
if [ "$DRY_RUN" -eq 1 ]; then
	printf 'mode=%s\ntarget=%s\nurl=%s\nsha256=%s\nconfig=%s\nrestart=%s\n' \
		"$MODE" "$TARGET_BIN" "$DL_URL" "$EXPECTED_SHA256" "${FOUND_CFG:-}" "$RESTART_KIND"
	exit 0
fi

UPG_TARGET_FILE="${CSLITE_UPGRADE_FILE:-}"
if [ -z "$UPG_TARGET_FILE" ] && [ -n "${FOUND_CFG:-}" ]; then
	UPG_TARGET_FILE="$(path_dir "$FOUND_CFG")/upgrade.env"
fi

if [ "$MODE" = "full" ] && [ -n "$UPG_TARGET_FILE" ] && [ "${CSLITE_SKIP_SERVICE_EXEC:-0}" != "1" ]; then
	mkdir -p "$(path_dir "$UPG_TARGET_FILE")"
	AUTO_ENV="false"
	[ "$AUTO_UPGRADE" -eq 1 ] && AUTO_ENV="true"
	TMP_UPG="${UPG_TARGET_FILE}.tmp.$$"
	{
		printf 'URL=%s\n' "$DL_URL"
		printf 'VERSION=%s\n' "$VERSION"
		printf 'AUTO=%s\n' "$AUTO_ENV"
		[ -n "$EXPECTED_SHA256" ] && printf 'SHA256=%s\n' "$EXPECTED_SHA256"
	} > "$TMP_UPG"
	chmod 0600 "$TMP_UPG" 2>/dev/null || true
	mv "$TMP_UPG" "$UPG_TARGET_FILE"
	echo "Queued agent self-upgrade (${VERSION} -> ${DL_URL})."
	exit 0
fi

DL_TOOL="$(probe_downloader)"
TMP_FILE="${TARGET_BIN}.new.$$"
trap 'rm -f "$TMP_FILE" "${TMP_FILE}.raw."*' EXIT INT TERM
echo "Upgrading CSLite agent (${MODE}: ${TARGET_BIN}) via ${DL_TOOL} from ${DL_URL}..."
if ! fetch_file "$DL_URL" "$TMP_FILE" "$DL_TOOL" 30 "$CFG_API_KEY"; then
	echo "Error: failed to download ${DL_URL}; aborting without modifying ${TARGET_BIN}." >&2
	exit 1
fi
verify_upgrade_payload "$TMP_FILE" "$MODE" "$OS" || {
	echo "Error: downloaded ${MODE} payload failed verification; aborting without modifying ${TARGET_BIN}." >&2
	exit 1
}
if [ "$MODE" = "full" ] && [ -n "$EXPECTED_SHA256" ]; then
	ACTUAL_SHA256="$(compute_sha256_file "$TMP_FILE" || true)"
	if [ -n "$ACTUAL_SHA256" ] && [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
		echo "Error: SHA-256 mismatch (expected ${EXPECTED_SHA256}, got ${ACTUAL_SHA256}); aborting without modifying ${TARGET_BIN}." >&2
		exit 1
	fi
fi
chmod 0755 "$TMP_FILE"
mv "$TMP_FILE" "$TARGET_BIN"
if [ "$MODE" = "full" ]; then
	TARGET_DIR="$(path_dir "$TARGET_BIN")"
	ln -sf "$(basename "$TARGET_BIN")" "${TARGET_DIR}/cslite-daemon" 2>/dev/null || true
fi
trap - EXIT INT TERM

migrate_dir_to_env() {
	_d="$1"
	[ -d "$_d" ] || return 0
	_jstr() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$2" 2>/dev/null | head -n 1; }
	_jnum() { sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p" "$2" 2>/dev/null | head -n 1; }
	if [ -f "$_d/config.json" ] && [ ! -f "$_d/config.env" ]; then
		_srv="$(_jstr server "$_d/config.json")"
		_key="$(_jstr api_key "$_d/config.json")"
		_nam="$(_jstr name "$_d/config.json")"
		_dev="$(_jstr device_id "$_d/config.json")"
		_poll="$(_jnum poll_interval "$_d/config.json")"
		_hb="$(_jnum heartbeat_interval "$_d/config.json")"
		_lvl="$(_jstr log_level "$_d/config.json")"
		cat > "$_d/config.env.tmp.$$" <<EOF
CSLITE_SERVER=${_srv}
CSLITE_API_KEY=${_key}
CSLITE_NAME=${_nam}
CSLITE_DEVICE_ID=${_dev}
CSLITE_POLL_INTERVAL=${_poll:-5}
CSLITE_HEARTBEAT_INTERVAL=${_hb:-60}
CSLITE_LOG_LEVEL=${_lvl:-info}
EOF
		chmod 0600 "$_d/config.env.tmp.$$" 2>/dev/null || true
		mv "$_d/config.env.tmp.$$" "$_d/config.env"
	fi
	if [ -f "$_d/state.json" ] && [ ! -f "$_d/state.env" ]; then
		_ag="$(_jstr agent_id "$_d/state.json")"
		_sdev="$(_jstr device_id "$_d/state.json")"
		_surl="$(_jstr server_url "$_d/state.json")"
		if [ -n "$_ag" ] && [ -n "$_sdev" ]; then
			cat > "$_d/state.env.tmp.$$" <<EOF
CSLITE_AGENT_ID=${_ag}
CSLITE_DEVICE_ID=${_sdev}
CSLITE_SERVER_URL=${_surl}
EOF
			chmod 0600 "$_d/state.env.tmp.$$" 2>/dev/null || true
			mv "$_d/state.env.tmp.$$" "$_d/state.env"
		fi
	fi
	rm -f "$_d/config.json" "$_d/state.json" "$_d/upgrade.json" "$_d/daemon-status.json" "$_d/failed-upgrades.json"
}

CFG_DIR_MIG="$(path_dir "${FOUND_CFG:-/etc/cslite-agent/config.env}")"
migrate_dir_to_env "$CFG_DIR_MIG"
case "${FOUND_CFG:-}" in
	*/config.json) FOUND_CFG="${CFG_DIR_MIG}/config.env" ;;
esac
if [ "$RESTART_KIND" = "openwrt" ] && [ -f /etc/init.d/cslite-agent ] && grep -q 'config\.json' /etc/init.d/cslite-agent 2>/dev/null; then
	sed 's|config\.json|config.env|g' /etc/init.d/cslite-agent > /etc/init.d/cslite-agent.tmp.$$ && \
		chmod 0755 /etc/init.d/cslite-agent.tmp.$$ && mv /etc/init.d/cslite-agent.tmp.$$ /etc/init.d/cslite-agent
fi

if [ "${CSLITE_SKIP_SERVICE_EXEC:-0}" != "1" ]; then
	trap '' HUP TERM
	restart_agent "$RESTART_KIND" "$TARGET_BIN" "${FOUND_CFG:-/etc/cslite-agent/config.env}"
fi
echo "CSLite agent upgraded successfully (${MODE} -> ${TARGET_BIN})."
