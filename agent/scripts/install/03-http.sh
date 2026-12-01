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
