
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
