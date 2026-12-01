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
