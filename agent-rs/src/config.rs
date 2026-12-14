use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const DEFAULT_POLL_INTERVAL: u64 = 5;
pub const DEFAULT_HEARTBEAT_INTERVAL: u64 = 60;
pub const DEFAULT_LOG_LEVEL: &str = "info";

#[derive(Debug, Clone)]
pub struct Paths {
    pub config_dir: PathBuf,
    pub config_file: PathBuf,
    pub state_dir: PathBuf,
    pub state_file: PathBuf,
    pub log_file: PathBuf,
}

#[derive(Debug, Clone)]
pub struct Config {
    pub server: String,
    pub api_key: String,
    pub name: String,
    pub device_id: String,
    pub user_agent: String,
    pub referer: String,
    pub poll_interval: u64,
    pub heartbeat_interval: u64,
    pub log_level: String,
    pub config_path: PathBuf,
    pub state_path: PathBuf,
    pub log_path: PathBuf,
    pub explicit_poll: bool,
    pub explicit_heartbeat: bool,
    pub user_mode: bool,
    pub no_self_uninstall: bool,
}

#[derive(Debug, Default, Clone)]
pub struct CliOverrides {
    pub server: String,
    pub api_key: String,
    pub name: String,
    pub device_id: String,
    pub user_agent: String,
    pub referer: String,
    pub config_file: String,
    pub poll_interval: u64,
    pub heartbeat_interval: u64,
    pub log_level: String,
    pub user_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentState {
    pub agent_id: String,
    pub device_id: String,
    pub server_url: String,
}

pub fn is_openwrt() -> bool {
    Path::new("/etc/openwrt_release").exists()
        || (Path::new("/sbin/procd").exists() && !Path::new("/run/systemd/system").exists())
}

pub fn is_root_user() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn user_config_dir() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        let t = xdg.trim();
        if !t.is_empty() {
            return PathBuf::from(t);
        }
    }
    if let Ok(home) = env::var("HOME") {
        let t = home.trim();
        if !t.is_empty() {
            #[cfg(target_os = "macos")]
            {
                return PathBuf::from(t).join("Library/Application Support");
            }
            #[cfg(not(target_os = "macos"))]
            {
                return PathBuf::from(t).join(".config");
            }
        }
    }
    PathBuf::from("/tmp")
}

pub fn default_paths(user_mode: bool) -> Paths {
    if cfg!(target_os = "linux") && is_openwrt() && (!user_mode || is_root_user()) {
        return Paths {
            config_dir: PathBuf::from("/etc/cslite-agent"),
            config_file: PathBuf::from("/etc/cslite-agent/config.env"),
            state_dir: PathBuf::from("/etc/cslite-agent"),
            state_file: PathBuf::from("/etc/cslite-agent/state.env"),
            log_file: PathBuf::from("/tmp/cslite-agent.log"),
        };
    }

    if !user_mode && is_root_user() {
        #[cfg(target_os = "macos")]
        return Paths {
            config_dir: PathBuf::from("/Library/Application Support/cslite-agent"),
            config_file: PathBuf::from("/Library/Application Support/cslite-agent/config.env"),
            state_dir: PathBuf::from("/Library/Application Support/cslite-agent"),
            state_file: PathBuf::from("/Library/Application Support/cslite-agent/state.env"),
            log_file: PathBuf::from("/Library/Logs/cslite-agent.log"),
        };
        #[cfg(not(target_os = "macos"))]
        return Paths {
            config_dir: PathBuf::from("/etc/cslite-agent"),
            config_file: PathBuf::from("/etc/cslite-agent/config.env"),
            state_dir: PathBuf::from("/var/lib/cslite-agent"),
            state_file: PathBuf::from("/var/lib/cslite-agent/state.env"),
            log_file: PathBuf::from("/var/log/cslite-agent.log"),
        };
    }

    let dir = user_config_dir().join("cslite-agent");
    Paths {
        config_file: dir.join("config.env"),
        state_file: dir.join("state.env"),
        log_file: dir.join("cslite-agent.log"),
        config_dir: dir.clone(),
        state_dir: dir,
    }
}

pub fn resolve_paths(explicit_config: &str, user_mode: bool) -> Paths {
    let mut p = default_paths(user_mode);

    if let Ok(dir) = env::var("CSLITE_CONFIG_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            let d = PathBuf::from(dir);
            p.config_dir = d.clone();
            p.config_file = d.join("config.env");
            p.state_dir = d.clone();
            p.state_file = d.join("state.env");
            p.log_file = d.join("cslite-agent.log");
        }
    }

    if let Ok(sf) = env::var("CSLITE_STATE_FILE") {
        let sf = sf.trim();
        if !sf.is_empty() {
            let sp = PathBuf::from(sf);
            if let Some(parent) = sp.parent() {
                p.state_dir = parent.to_path_buf();
            }
            p.state_file = sp;
        }
    }

    let cfg_override = if !explicit_config.trim().is_empty() {
        explicit_config.trim().to_string()
    } else {
        env::var("CSLITE_CONFIG").unwrap_or_default().trim().to_string()
    };
    if !cfg_override.is_empty() {
        let cp = PathBuf::from(cfg_override);
        if let Some(parent) = cp.parent() {
            if !parent.as_os_str().is_empty() {
                p.config_dir = parent.to_path_buf();
            }
        }
        p.config_file = cp;
    }

    p
}

pub fn load_config(ov: &CliOverrides) -> Result<Config, String> {
    let paths = resolve_paths(&ov.config_file, ov.user_mode);
    let mut cfg = Config {
        server: String::new(),
        api_key: String::new(),
        name: String::new(),
        device_id: String::new(),
        user_agent: String::new(),
        referer: String::new(),
        poll_interval: DEFAULT_POLL_INTERVAL,
        heartbeat_interval: DEFAULT_HEARTBEAT_INTERVAL,
        log_level: DEFAULT_LOG_LEVEL.to_string(),
        config_path: paths.config_file.clone(),
        state_path: paths.state_file.clone(),
        log_path: paths.log_file.clone(),
        explicit_poll: false,
        explicit_heartbeat: false,
        user_mode: ov.user_mode,
        no_self_uninstall: false,
    };

    if paths.config_file.exists() {
        load_config_file(&paths.config_file, &mut cfg)?;
    } else if ov.config_file.trim().is_empty()
        && env::var("CSLITE_CONFIG").unwrap_or_default().trim().is_empty()
        && Path::new(".env").exists()
    {
        load_config_file(Path::new(".env"), &mut cfg)?;
    }

    apply_env(&mut cfg);

    if !ov.server.trim().is_empty() {
        cfg.server = ov.server.trim().to_string();
    }
    if !ov.api_key.trim().is_empty() {
        cfg.api_key = ov.api_key.trim().to_string();
    }
    if !ov.name.trim().is_empty() {
        cfg.name = ov.name.trim().to_string();
    }
    if !ov.device_id.trim().is_empty() {
        cfg.device_id = ov.device_id.trim().to_string();
    }
    if !ov.user_agent.trim().is_empty() {
        cfg.user_agent = ov.user_agent.trim().to_string();
    }
    if !ov.referer.trim().is_empty() {
        cfg.referer = ov.referer.trim().to_string();
    }
    if ov.poll_interval > 0 {
        cfg.poll_interval = ov.poll_interval;
        cfg.explicit_poll = true;
    }
    if ov.heartbeat_interval > 0 {
        cfg.heartbeat_interval = ov.heartbeat_interval;
        cfg.explicit_heartbeat = true;
    }
    if !ov.log_level.trim().is_empty() {
        cfg.log_level = normalize_log_level(&ov.log_level);
    }

    if cfg.poll_interval == 0 {
        cfg.poll_interval = DEFAULT_POLL_INTERVAL;
    }
    if cfg.heartbeat_interval == 0 {
        cfg.heartbeat_interval = DEFAULT_HEARTBEAT_INTERVAL;
    }

    Ok(cfg)
}

fn is_ident_key(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn unquote_kv(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return s[1..s.len() - 1].to_string();
    }
    s.to_string()
}

pub fn push_env_line(buf: &mut String, key: &str, val: &str) {
    buf.push_str(key);
    buf.push('=');
    let needs_quote = val.is_empty()
        || val.bytes().any(|b| {
            b.is_ascii_whitespace()
                || matches!(b, b'#' | b'"' | b'\'' | b'\\' | b'$' | b'`')
        });
    if !needs_quote {
        buf.push_str(val);
    } else {
        buf.push('"');
        for ch in val.chars() {
            match ch {
                '\\' => buf.push_str("\\\\"),
                '"' => buf.push_str("\\\""),
                '\n' => buf.push_str("\\n"),
                '\r' => buf.push_str("\\r"),
                _ => buf.push(ch),
            }
        }
        buf.push('"');
    }
    buf.push('\n');
}

/// Parses one `.env` (`KEY=VALUE`) or simple YAML (`key: value`) line.
pub fn parse_kv_line(raw_line: &str) -> Option<(&str, String)> {
    let line = raw_line.trim().strip_prefix('\u{feff}').unwrap_or(raw_line.trim());
    if line.is_empty() || line.starts_with('#') || line == "---" {
        return None;
    }
    let line = line.strip_prefix("export ").unwrap_or(line).trim();
    if let Some((k, v)) = line.split_once('=') {
        let key = k.trim();
        if is_ident_key(key) {
            return Some((key, unquote_kv(v)));
        }
    }
    if let Some((k, v)) = line.split_once(':') {
        let key = k.trim();
        if is_ident_key(key) {
            return Some((key, unquote_kv(v)));
        }
    }
    None
}

fn load_config_file(path: &Path, cfg: &mut Config) -> Result<(), String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    for line in raw.lines() {
        if let Some((key, val)) = parse_kv_line(line) {
            apply_kv(cfg, key, &val);
        }
    }
    Ok(())
}

fn apply_env(cfg: &mut Config) {
    for key in [
        "CSLITE_SERVER",
        "CSLITE_API_KEY",
        "CSLITE_KEY",
        "CSLITE_NAME",
        "CSLITE_DEVICE_ID",
        "CSLITE_USER_AGENT",
        "CSLITE_REFERER",
        "CSLITE_POLL_INTERVAL",
        "CSLITE_HEARTBEAT_INTERVAL",
        "CSLITE_LOG_LEVEL",
        "CSLITE_NO_SELF_UNINSTALL",
    ] {
        if let Ok(val) = env::var(key) {
            let val = val.trim();
            if !val.is_empty() {
                apply_kv(cfg, key, val);
            }
        }
    }
}

fn apply_kv(cfg: &mut Config, key: &str, val: &str) {
    match key {
        "CSLITE_SERVER" | "server" => cfg.server = val.to_string(),
        "CSLITE_API_KEY" | "CSLITE_KEY" | "api_key" | "key" => cfg.api_key = val.to_string(),
        "CSLITE_NAME" | "name" => cfg.name = val.to_string(),
        "CSLITE_DEVICE_ID" | "device_id" => cfg.device_id = val.to_string(),
        "CSLITE_USER_AGENT" | "user_agent" => cfg.user_agent = val.to_string(),
        "CSLITE_REFERER" | "referer" => cfg.referer = val.to_string(),
        "CSLITE_POLL_INTERVAL" | "poll_interval" => {
            if let Ok(n) = val.parse::<u64>() {
                if n > 0 {
                    cfg.poll_interval = n;
                    cfg.explicit_poll = true;
                }
            }
        }
        "CSLITE_HEARTBEAT_INTERVAL" | "heartbeat_interval" => {
            if let Ok(n) = val.parse::<u64>() {
                if n > 0 {
                    cfg.heartbeat_interval = n;
                    cfg.explicit_heartbeat = true;
                }
            }
        }
        "CSLITE_LOG_LEVEL" | "log_level" => cfg.log_level = normalize_log_level(val),
        "CSLITE_NO_SELF_UNINSTALL" | "no_self_uninstall" => {
            cfg.no_self_uninstall = matches!(
                val.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            );
        }
        _ => {}
    }
}

pub fn normalize_log_level(s: &str) -> String {
    match s.trim().to_ascii_lowercase().as_str() {
        "debug" | "info" | "warn" | "error" => s.trim().to_ascii_lowercase(),
        _ => DEFAULT_LOG_LEVEL.to_string(),
    }
}

pub fn load_state(path: &Path) -> Result<AgentState, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut agent_id = String::new();
    let mut device_id = String::new();
    let mut server_url = String::new();
    for line in raw.lines() {
        if let Some((k, v)) = parse_kv_line(line) {
            match k {
                "CSLITE_AGENT_ID" | "AGENT_ID" | "agent_id" => agent_id = v,
                "CSLITE_DEVICE_ID" | "DEVICE_ID" | "device_id" => device_id = v,
                "CSLITE_SERVER_URL" | "SERVER_URL" | "server_url" | "CSLITE_REGISTERED_SERVER" | "CSLITE_SERVER" | "server" => {
                    server_url = v;
                }
                _ => {}
            }
        }
    }
    if agent_id.is_empty() || device_id.is_empty() {
        return Err("state file incomplete: missing CSLITE_AGENT_ID or CSLITE_DEVICE_ID".into());
    }
    Ok(AgentState {
        agent_id,
        device_id,
        server_url,
    })
}

pub fn save_state(path: &Path, st: &AgentState) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    }
    let mut buf = String::new();
    push_env_line(&mut buf, "CSLITE_AGENT_ID", &st.agent_id);
    push_env_line(&mut buf, "CSLITE_DEVICE_ID", &st.device_id);
    push_env_line(&mut buf, "CSLITE_SERVER_URL", &st.server_url);
    write_atomic_file(path, buf.as_bytes(), 0o600)
}

pub fn clear_state(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove {}: {e}", path.display())),
    }
}

/// Upserts `CSLITE_AGENT_ID`, `CSLITE_DEVICE_ID`, and `CSLITE_REGISTERED_SERVER`
/// directly inside `config.env`, preserving all existing settings and comments.
pub fn upsert_config_identity(
    config_path: &Path,
    agent_id: &str,
    device_id: &str,
    registered_server: &str,
) -> Result<(), String> {
    if config_path.as_os_str().is_empty() {
        return Ok(());
    }
    let existing = fs::read_to_string(config_path).unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    for line in existing.lines() {
        if let Some((k, _)) = parse_kv_line(line) {
            if matches!(
                k,
                "CSLITE_AGENT_ID" | "AGENT_ID" | "agent_id" | "CSLITE_DEVICE_ID" | "DEVICE_ID" | "device_id" | "CSLITE_REGISTERED_SERVER"
            ) {
                continue;
            }
        }
        lines.push(line.to_string());
    }
    let mut buf = lines.join("\n");
    if !buf.is_empty() && !buf.ends_with('\n') {
        buf.push('\n');
    }
    push_env_line(&mut buf, "CSLITE_DEVICE_ID", device_id);
    push_env_line(&mut buf, "CSLITE_AGENT_ID", agent_id);
    push_env_line(&mut buf, "CSLITE_REGISTERED_SERVER", registered_server);
    write_atomic_file(config_path, buf.as_bytes(), 0o600)
}

/// Clears persisted registration identity from `config.env` prior to re-registration.
pub fn clear_config_identity(config_path: &Path) -> Result<(), String> {
    if config_path.as_os_str().is_empty() || !config_path.exists() {
        return Ok(());
    }
    let existing = fs::read_to_string(config_path).unwrap_or_default();
    let mut lines: Vec<String> = Vec::new();
    for line in existing.lines() {
        if let Some((k, _)) = parse_kv_line(line) {
            if matches!(k, "CSLITE_AGENT_ID" | "AGENT_ID" | "agent_id" | "CSLITE_REGISTERED_SERVER") {
                continue;
            }
        }
        lines.push(line.to_string());
    }
    let mut buf = lines.join("\n");
    if !buf.is_empty() && !buf.ends_with('\n') {
        buf.push('\n');
    }
    write_atomic_file(config_path, buf.as_bytes(), 0o600)
}

pub fn write_atomic_file(path: &Path, data: &[u8], mode: u32) -> Result<(), String> {
    use std::io::Write as _;
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    let pid = std::process::id();
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        pid
    ));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("create {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(mode));
    }
    if let Err(e) = f.write_all(data).and_then(|_| f.sync_all()) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write {}: {e}", tmp.display()));
    }
    drop(f);
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("rename {} -> {}: {e}", tmp.display(), path.display()));
    }
    Ok(())
}

pub fn mask_secret(s: &str) -> String {
    let t = s.trim();
    if t.len() <= 8 {
        return "****".to_string();
    }
    format!("{}...{}", &t[..4], &t[t.len() - 4..])
}
