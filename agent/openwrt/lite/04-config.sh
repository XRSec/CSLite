sanitize_config_field() {
	val="${1:-}"
	trimmed="$val"
	while :; do
		case "$trimmed" in
			' '*|'	'*) trimmed="${trimmed#?}" ;;
			*) break ;;
		esac
	done
	case "$trimmed" in
		\{*) printf '' ;;
		*) printf '%s' "$val" ;;
	esac
}

is_pos_int() {
	case "${1:-}" in
		''|0*|*[!0-9]*) return 1 ;;
		*) return 0 ;;
	esac
}

apply_server_intervals() {
	srv_hb="${1:-}"
	srv_poll="${2:-}"
	if [ "${HB_EXPLICIT:-0}" -eq 0 ] && is_pos_int "$srv_hb"; then
		HEARTBEAT_INTERVAL="$srv_hb"
	fi
	if [ "${POLL_EXPLICIT:-0}" -eq 0 ] && is_pos_int "$srv_poll"; then
		POLL_INTERVAL="$srv_poll"
	fi
}

trim_ws() {
	_s="${1:-}"
	while :; do
		case "$_s" in
			' '*|'	'*) _s="${_s#?}" ;;
			*) break ;;
		esac
	done
	while :; do
		case "$_s" in
			*' '|*'	') _s="${_s%?}" ;;
			*) break ;;
		esac
	done
	printf '%s' "$_s"
}

unquote_env() {
	_u="$(trim_ws "${1:-}")"
	case "$_u" in
		\"*\")
			_u="${_u#\"}"
			_u="${_u%\"}"
			printf '%s' "$_u" | sed 's/\\"/"/g; s/\\\\/\\/g'
			;;
		\'*\')
			_u="${_u#\'}"
			_u="${_u%\'}"
			printf '%s' "$_u"
			;;
		*)
			printf '%s' "$_u"
			;;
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

load_config() {
	cli_server="$SERVER"
	cli_key="$API_KEY"
	cli_name="$DEVICE_NAME"
	cli_dev="$DEVICE_ID"
	cli_ua="$USER_AGENT"
	cli_ref="$REFERER"
	cli_poll="$POLL_INTERVAL"
	cli_hb="$HEARTBEAT_INTERVAL"
	cli_log="$LOG_LEVEL"

	SERVER=""
	API_KEY=""
	DEVICE_NAME=""
	DEVICE_ID=""
	USER_AGENT=""
	REFERER=""
	POLL_INTERVAL=""
	HEARTBEAT_INTERVAL=""
	POLL_EXPLICIT=0
	HB_EXPLICIT=0
	LOG_LEVEL=""

	if [ "${IGNORE_EXISTING_CONFIG:-0}" -ne 1 ] && [ -f "$CONFIG_FILE" ]; then
		while IFS= read -r cfg_line || [ -n "$cfg_line" ]; do
			cfg_line="$(trim_ws "$(printf '%s' "$cfg_line" | tr -d '\r')")"
			case "$cfg_line" in
				''|\#*|---) continue ;;
				export\ *) cfg_line="$(trim_ws "${cfg_line#export }")" ;;
			esac
			case "$cfg_line" in
				*=*)
					cfg_k="$(trim_ws "${cfg_line%%=*}")"
					cfg_v="$(unquote_env "${cfg_line#*=}")"
					;;
				*:*)
					cfg_k="$(trim_ws "${cfg_line%%:*}")"
					cfg_v="$(unquote_env "${cfg_line#*:}")"
					;;
				*) continue ;;
			esac
			case "$cfg_k" in
				CSLITE_SERVER|server) SERVER="$cfg_v" ;;
				CSLITE_API_KEY|CSLITE_KEY|api_key|key) API_KEY="$cfg_v" ;;
				CSLITE_NAME|name) DEVICE_NAME="$cfg_v" ;;
				CSLITE_DEVICE_ID|device_id) DEVICE_ID="$cfg_v" ;;
				CSLITE_USER_AGENT|user_agent) USER_AGENT="$cfg_v" ;;
				CSLITE_REFERER|referer) REFERER="$cfg_v" ;;
				CSLITE_POLL_INTERVAL|poll_interval)
					POLL_INTERVAL="$cfg_v"
					is_pos_int "$POLL_INTERVAL" && [ "$POLL_INTERVAL" != "5" ] && POLL_EXPLICIT=1
					;;
				CSLITE_HEARTBEAT_INTERVAL|heartbeat_interval)
					HEARTBEAT_INTERVAL="$cfg_v"
					is_pos_int "$HEARTBEAT_INTERVAL" && [ "$HEARTBEAT_INTERVAL" != "60" ] && HB_EXPLICIT=1
					;;
				CSLITE_LOG_LEVEL|log_level) LOG_LEVEL="$cfg_v" ;;
			esac
		done < "$CONFIG_FILE"
	fi

	# Env vars override config.env
	[ -n "${CSLITE_SERVER:-}" ] && SERVER="$CSLITE_SERVER"
	[ -z "$SERVER" ] && [ -n "${AGENT_SERVER:-}" ] && SERVER="$AGENT_SERVER"

	[ -n "${CSLITE_API_KEY:-}" ] && API_KEY="$CSLITE_API_KEY"
	[ -z "$API_KEY" ] && [ -n "${AGENT_API_KEY:-}" ] && API_KEY="$AGENT_API_KEY"
	[ -z "$API_KEY" ] && [ -n "${AGENT_KEY:-}" ] && API_KEY="$AGENT_KEY"

	[ -n "${CSLITE_NAME:-}" ] && DEVICE_NAME="$CSLITE_NAME"
	[ -z "$DEVICE_NAME" ] && [ -n "${AGENT_NAME:-}" ] && DEVICE_NAME="$AGENT_NAME"

	[ -n "${CSLITE_DEVICE_ID:-}" ] && DEVICE_ID="$CSLITE_DEVICE_ID"
	[ -z "$DEVICE_ID" ] && [ -n "${AGENT_DEVICE_ID:-}" ] && DEVICE_ID="$AGENT_DEVICE_ID"

	[ -n "${CSLITE_USER_AGENT:-}" ] && USER_AGENT="$CSLITE_USER_AGENT"
	[ -n "${CSLITE_REFERER:-}" ] && REFERER="$CSLITE_REFERER"

	if [ -n "${CSLITE_POLL_INTERVAL:-}" ]; then
		POLL_INTERVAL="$CSLITE_POLL_INTERVAL"
		is_pos_int "$POLL_INTERVAL" && POLL_EXPLICIT=1
	fi
	if [ -n "${CSLITE_HEARTBEAT_INTERVAL:-}" ]; then
		HEARTBEAT_INTERVAL="$CSLITE_HEARTBEAT_INTERVAL"
		is_pos_int "$HEARTBEAT_INTERVAL" && HB_EXPLICIT=1
	elif [ -z "$HEARTBEAT_INTERVAL" ] && [ -n "${AGENT_INTERVAL:-}" ]; then
		HEARTBEAT_INTERVAL="$AGENT_INTERVAL"
		is_pos_int "$HEARTBEAT_INTERVAL" && HB_EXPLICIT=1
	fi
	[ -n "${CSLITE_LOG_LEVEL:-}" ] && LOG_LEVEL="$CSLITE_LOG_LEVEL"

	# CLI flags take highest precedence
	[ -n "$cli_server" ] && SERVER="$cli_server"
	[ -n "$cli_key" ] && API_KEY="$cli_key"
	[ -n "$cli_name" ] && DEVICE_NAME="$cli_name"
	[ -n "$cli_dev" ] && DEVICE_ID="$cli_dev"
	[ -n "$cli_ua" ] && USER_AGENT="$cli_ua"
	[ -n "$cli_ref" ] && REFERER="$cli_ref"
	if [ -n "$cli_poll" ]; then
		POLL_INTERVAL="$cli_poll"
		is_pos_int "$POLL_INTERVAL" && POLL_EXPLICIT=1
	fi
	if [ -n "$cli_hb" ]; then
		HEARTBEAT_INTERVAL="$cli_hb"
		is_pos_int "$HEARTBEAT_INTERVAL" && HB_EXPLICIT=1
	fi
	[ -n "$cli_log" ] && LOG_LEVEL="$cli_log"

	if ! is_pos_int "$POLL_INTERVAL"; then
		POLL_INTERVAL=5
		POLL_EXPLICIT=0
	fi
	if ! is_pos_int "$HEARTBEAT_INTERVAL"; then
		HEARTBEAT_INTERVAL=60
		HB_EXPLICIT=0
	fi
	LOG_LEVEL="${LOG_LEVEL:-info}"
}

save_config() {
	mkdir -p "$(path_dir "$CONFIG_FILE")"
	tmp_cfg="${CONFIG_FILE}.tmp.$$"
	case "$POLL_INTERVAL" in
		''|0*|*[!0-9]*) POLL_INTERVAL=5 ;;
	esac
	case "$HEARTBEAT_INTERVAL" in
		''|0*|*[!0-9]*) HEARTBEAT_INTERVAL=60 ;;
	esac
	extra_hdrs=""
	[ -n "$USER_AGENT" ] && extra_hdrs="${extra_hdrs}CSLITE_USER_AGENT=$(env_quote "$USER_AGENT")
"
	[ -n "$REFERER" ] && extra_hdrs="${extra_hdrs}CSLITE_REFERER=$(env_quote "$REFERER")
"
	cat > "$tmp_cfg" <<EOF
CSLITE_SERVER=$(env_quote "$SERVER")
CSLITE_API_KEY=$(env_quote "$API_KEY")
CSLITE_NAME=$(env_quote "$DEVICE_NAME")
CSLITE_DEVICE_ID=$(env_quote "$DEVICE_ID")
${extra_hdrs}CSLITE_POLL_INTERVAL=${POLL_INTERVAL}
CSLITE_HEARTBEAT_INTERVAL=${HEARTBEAT_INTERVAL}
CSLITE_LOG_LEVEL=$(env_quote "${LOG_LEVEL:-info}")
EOF
	chmod 600 "$tmp_cfg" 2>/dev/null || true
	mv "$tmp_cfg" "$CONFIG_FILE"
}

save_state() {
	mkdir -p "$(path_dir "$STATE_FILE")"
	tmp_st="${STATE_FILE}.tmp.$$"
	cat > "$tmp_st" <<EOF
CSLITE_AGENT_ID=$(env_quote "$AGENT_ID")
CSLITE_DEVICE_ID=$(env_quote "$BOUND_DEVICE_ID")
CSLITE_SERVER_URL=$(env_quote "$BASE_URL")
EOF
	chmod 600 "$tmp_st" 2>/dev/null || true
	mv "$tmp_st" "$STATE_FILE"
}

parse_state_file() {
	st_agent=""
	st_dev=""
	st_url=""
	[ -f "$1" ] || return 1
	while IFS= read -r st_line || [ -n "$st_line" ]; do
		st_line="$(trim_ws "$(printf '%s' "$st_line" | tr -d '\r')")"
		case "$st_line" in
			''|\#*|---) continue ;;
			export\ *) st_line="$(trim_ws "${st_line#export }")" ;;
		esac
		case "$st_line" in
			*=*)
				st_k="$(trim_ws "${st_line%%=*}")"
				st_v="$(unquote_env "${st_line#*=}")"
				;;
			*:*)
				st_k="$(trim_ws "${st_line%%:*}")"
				st_v="$(unquote_env "${st_line#*:}")"
				;;
			*) continue ;;
		esac
		case "$st_k" in
			CSLITE_AGENT_ID|AGENT_ID|agent_id) st_agent="$st_v" ;;
			CSLITE_DEVICE_ID|DEVICE_ID|device_id) st_dev="$st_v" ;;
			CSLITE_SERVER_URL|SERVER_URL|server_url) st_url="$st_v" ;;
		esac
	done < "$1"
	[ -n "$st_agent" ] && [ -n "$st_dev" ] && [ -n "$st_url" ]
}

is_valid_state_file() {
	parse_state_file "$1"
}

load_state() {
	parse_state_file "$STATE_FILE" || return 1
	if [ "$st_url" != "$BASE_URL" ]; then
		return 1
	fi
	if [ -n "$DEVICE_ID" ] && [ "$st_dev" != "$DEVICE_ID" ]; then
		return 1
	fi
	AGENT_ID="$st_agent"
	BOUND_DEVICE_ID="$st_dev"
	return 0
}

register_agent() {
	host="$(hostname 2>/dev/null || uname -n 2>/dev/null || echo openwrt)"
	dname="${DEVICE_NAME:-$host}"
	plat="$(detect_platform)"
	arch="$(detect_arch)"
	osver="$(detect_os_version)"

	extra_dev=""
	[ -n "$DEVICE_ID" ] && extra_dev=",\"device_id\":$(json_quote "$DEVICE_ID")"

	payload="{\"name\":$(json_quote "$dname"),\"platform\":$(json_quote "$plat"),\"arch\":$(json_quote "$arch"),\"os_version\":$(json_quote "$osver"),\"hostname\":$(json_quote "$host"),\"version\":$(json_quote "$VERSION"),\"api_key\":$(json_quote "$API_KEY")${extra_dev}}"

	resp="$(http_request POST "/agent/register" "$payload")" || return 1
	code="$(json_get "$resp" "code")"
	if [ "$code" != "20000" ]; then
		msg="$(json_get "$resp" "message")"
		log_msg ERROR "register failed (code=${code:-unknown}): ${msg:-$resp}"
		return 1
	fi

	AGENT_ID="$(json_get "$resp" "data.agent_id")"
	BOUND_DEVICE_ID="$(json_get "$resp" "data.device_id")"
	if [ -z "$AGENT_ID" ] || [ -z "$BOUND_DEVICE_ID" ]; then
		log_msg ERROR "register response missing agent_id or device_id"
		return 1
	fi
	apply_server_intervals "$(json_get "$resp" "data.heartbeat_interval")" "$(json_get "$resp" "data.poll_interval")"
	save_state
	log_msg INFO "registered agent_id=$AGENT_ID device_id=$BOUND_DEVICE_ID"
	return 0
}

ensure_registered() {
	if load_state; then
		log_msg DEBUG "loaded state agent_id=$AGENT_ID device_id=$BOUND_DEVICE_ID"
		return 0
	fi
	register_agent
}

