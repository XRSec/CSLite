use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::agent_core::should_stop;
use crate::client::{default_user_agent, download_file, fetch_text, Client};
use crate::config::{load_state, parse_kv_line, push_env_line, write_atomic_file, Config, DEFAULT_VERSION};
use crate::protocol::UpgradeStatusRequest;
use crate::sha256::sha256_file;

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub const UPGRADE_HEALTH_WINDOW_SEC: u64 = 15;
const MAX_FAILED_UPGRADE_RECORDS: usize = 20;

#[derive(Debug, Clone)]
pub struct UpgradeRequest {
    pub url: String,
    pub version: String,
    pub sha256: String,
    pub auto: bool,
}

#[derive(Debug, Clone)]
struct FailedUpgradeEntry {
    version: String,
    sha256: String,
    reason: String,
}

pub fn upgrade_file_path(cfg: &Config) -> PathBuf {
    if let Ok(p) = std::env::var("CSLITE_UPGRADE_FILE") {
        if !p.trim().is_empty() {
            return PathBuf::from(p.trim());
        }
    }
    let dir = cfg
        .config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .or_else(|| cfg.state_path.parent().filter(|p| !p.as_os_str().is_empty()))
        .unwrap_or_else(|| Path::new("/tmp"));
    dir.join("upgrade.env")
}

fn failed_upgrades_path(cfg: &Config) -> PathBuf {
    let dir = cfg
        .state_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("/tmp"));
    dir.join("failed-upgrades.env")
}

pub fn load_upgrade_request(path: &Path) -> Result<UpgradeRequest, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut req = UpgradeRequest {
        url: String::new(),
        version: String::new(),
        sha256: String::new(),
        auto: false,
    };
    for line in raw.lines() {
        let Some((k, v)) = parse_kv_line(line) else {
            continue;
        };
        match k {
            "URL" => req.url = v,
            "VERSION" => req.version = v,
            "SHA256" => req.sha256 = v,
            "AUTO" => {
                req.auto = matches!(v.to_ascii_lowercase().as_str(), "1" | "true" | "yes");
            }
            _ => {}
        }
    }
    if req.url.trim().is_empty() {
        return Err("upgrade request missing url".into());
    }
    Ok(req)
}

pub fn write_upgrade_request(path: &Path, req: &UpgradeRequest) -> Result<(), String> {
    let mut buf = String::new();
    push_env_line(&mut buf, "URL", req.url.trim());
    if !req.version.trim().is_empty() {
        push_env_line(&mut buf, "VERSION", req.version.trim());
    }
    if !req.sha256.trim().is_empty() {
        push_env_line(&mut buf, "SHA256", req.sha256.trim());
    }
    if req.auto {
        push_env_line(&mut buf, "AUTO", "true");
    }
    write_atomic_file(path, buf.as_bytes(), 0o600)
}

fn derive_checksums_url(asset_url: &str) -> Option<(String, String)> {
    let no_query = asset_url.split(['?', '#']).next()?;
    let slash = no_query.rfind('/')?;
    let base = &no_query[..=slash];
    let name = &no_query[slash + 1..];
    if name.is_empty() {
        return None;
    }
    Some((format!("{base}SHA256SUMS.txt"), name.to_string()))
}

pub fn parse_sha256sums_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let file = parts.next()?.trim_start_matches('*').trim_start_matches("./");
        if file == asset_name && is_valid_sha256_hex(hash) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn resolve_expected_sha256(req: &UpgradeRequest, ua: &str) -> Option<String> {
    if is_valid_sha256_hex(&req.sha256) {
        return Some(req.sha256.to_ascii_lowercase());
    }
    let (sums_url, asset_name) = derive_checksums_url(&req.url)?;
    let txt = fetch_text(&sums_url, ua, 64 * 1024).ok()?;
    parse_sha256sums_for_asset(&txt, &asset_name)
}

fn load_failed_upgrades(path: &Path) -> Vec<FailedUpgradeEntry> {
    let Ok(raw) = fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(3, '|');
        let version = parts.next().unwrap_or("").trim().to_string();
        let sha256 = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let reason = parts.next().unwrap_or("").trim().to_string();
        if !version.is_empty() && is_valid_sha256_hex(&sha256) {
            out.push(FailedUpgradeEntry {
                version,
                sha256,
                reason,
            });
        }
    }
    out
}

fn save_failed_upgrades(path: &Path, entries: &[FailedUpgradeEntry]) {
    let mut buf = String::new();
    for e in entries {
        let clean_ver = e.version.replace(['\r', '\n', '|'], " ");
        let clean_sha = e.sha256.trim().to_ascii_lowercase();
        let clean_reason = e.reason.replace(['\r', '\n', '|'], " ");
        buf.push_str(&format!("{clean_ver}|{clean_sha}|{clean_reason}\n"));
    }
    let _ = write_atomic_file(path, buf.as_bytes(), 0o600);
}

fn is_failed_upgrade(path: &Path, version: &str, sha256: &str) -> bool {
    let norm_sha = sha256.trim().to_ascii_lowercase();
    load_failed_upgrades(path)
        .iter()
        .any(|e| e.version == version && e.sha256 == norm_sha)
}

fn record_failed_upgrade(path: &Path, version: &str, sha256: &str, reason: &str) {
    if version.is_empty() || !is_valid_sha256_hex(sha256) {
        return;
    }
    let norm_sha = sha256.to_ascii_lowercase();
    let mut entries = load_failed_upgrades(path);
    entries.retain(|e| !(e.version == version && e.sha256 == norm_sha));
    entries.push(FailedUpgradeEntry {
        version: version.to_string(),
        sha256: norm_sha,
        reason: reason.to_string(),
    });
    if entries.len() > MAX_FAILED_UPGRADE_RECORDS {
        let drop_n = entries.len() - MAX_FAILED_UPGRADE_RECORDS;
        entries.drain(0..drop_n);
    }
    save_failed_upgrades(path, &entries);
}

fn clear_failed_upgrade(path: &Path, version: &str) {
    let mut entries = load_failed_upgrades(path);
    let before = entries.len();
    entries.retain(|e| e.version != version);
    if entries.len() != before {
        save_failed_upgrades(path, &entries);
    }
}

fn report_upgrade_to_server(
    cfg: &Config,
    version: &str,
    sha256: &str,
    status: &str,
    hash_verified: bool,
    reason: &str,
) {
    if cfg.server.trim().is_empty() || cfg.api_key.trim().is_empty() {
        return;
    }
    let st = load_state(&cfg.config_path)
        .or_else(|_| load_state(&cfg.state_path))
        .ok();
    let agent_id = st.as_ref().map(|s| s.agent_id.clone()).unwrap_or_default();
    let device_id = st
        .as_ref()
        .map(|s| s.device_id.clone())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| cfg.device_id.clone());
    if agent_id.is_empty() && device_id.is_empty() {
        return;
    }
    let Ok(client) = Client::new(&cfg.server, &cfg.api_key, &cfg.user_agent, &cfg.referer) else {
        return;
    };
    let req = UpgradeStatusRequest {
        agent_id,
        device_id,
        version: version.to_string(),
        sha256: sha256.to_string(),
        status: status.to_string(),
        hash_verified,
        reason: reason.to_string(),
    };
    if let Err(e) = client.report_upgrade_status(&req) {
        eprintln!("[cslite-agent] failed to report upgrade status ({status}): {e}");
    }
}

fn verify_executable_payload(path: &Path) -> Result<(), String> {
    let data = fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if data.len() < 4096 {
        return Err(format!("binary too small ({} bytes)", data.len()));
    }
    let is_elf = data.starts_with(b"\x7fELF");
    let is_shebang = data.starts_with(b"#!");
    let is_macho = data.starts_with(&[0xCF, 0xFA, 0xED, 0xFE])
        || data.starts_with(&[0xFE, 0xED, 0xFA, 0xCF])
        || data.starts_with(&[0xCA, 0xFE, 0xBA, 0xBE]);
    if !is_elf && !is_shebang && !is_macho {
        return Err("downloaded file is not a valid ELF/Mach-O/script executable".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("chmod 755 {}: {e}", path.display()))?;
    }
    Ok(())
}

fn probe_staged_agent(bin: &Path) -> Result<(), String> {
    let out = Command::new(bin)
        .arg("version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("preflight exec {}: {e}", bin.display()))?;
    if !out.status.success() {
        let err_txt = String::from_utf8_lossy(&out.stderr);
        return Err(format!(
            "preflight `version` exited {} ({})",
            out.status,
            err_txt.trim()
        ));
    }
    Ok(())
}

fn stop_child(child: &mut Child, grace: Duration) {
    #[cfg(unix)]
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(Duration::from_millis(100)),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub fn swap_binary_with_backup(target_bin: &Path, staged_bin: &Path) -> Result<PathBuf, String> {
    let bak = PathBuf::from(format!("{}.bak", target_bin.display()));
    if target_bin.exists() {
        let _ = fs::remove_file(&bak);
        fs::copy(target_bin, &bak)
            .map_err(|e| format!("backup {} -> {}: {e}", target_bin.display(), bak.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let _ = fs::set_permissions(&bak, fs::Permissions::from_mode(0o755));
        }
    }
    if let Err(e) = fs::rename(staged_bin, target_bin) {
        fs::copy(staged_bin, target_bin)
            .map_err(|ce| format!("install {} (rename: {e}, copy: {ce})", target_bin.display()))?;
        let _ = fs::remove_file(staged_bin);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(target_bin, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("chmod 755 {}: {e}", target_bin.display()))?;
    }
    Ok(bak)
}

fn api_key_for_url(cfg: &Config, url: &str) -> Option<String> {
    if cfg.api_key.trim().is_empty() || cfg.server.trim().is_empty() {
        return None;
    }
    let srv_base = cfg.server.trim().trim_end_matches('/');
    let srv_base = srv_base.strip_suffix("/api").unwrap_or(srv_base);
    if url.starts_with(srv_base) {
        Some(cfg.api_key.clone())
    } else {
        None
    }
}

#[cfg(unix)]
pub fn exec_replace_self(exe_path: Option<&Path>) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;
    let resolved = match exe_path {
        Some(p) => p.to_path_buf(),
        None => std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?,
    };
    let s = resolved.to_string_lossy();
    let clean = s.strip_suffix(" (deleted)").unwrap_or(&s);
    let c_exe = CString::new(clean.as_bytes()).map_err(|e| e.to_string())?;
    let mut c_args: Vec<CString> = Vec::new();
    for (idx, a) in std::env::args_os().enumerate() {
        if idx == 0 {
            c_args.push(c_exe.clone());
        } else {
            c_args.push(CString::new(a.as_bytes()).map_err(|e| e.to_string())?);
        }
    }
    let mut ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    unsafe {
        libc::execv(c_exe.as_ptr(), ptrs.as_ptr());
    }
    Err(format!("execv({clean}) failed: {}", std::io::Error::last_os_error()))
}

#[cfg(not(unix))]
pub fn exec_replace_self(_exe_path: Option<&Path>) -> Result<(), String> {
    Err("exec_replace_self is only supported on Unix".into())
}

/// Self-upgrade state machine executed by the running agent:
/// 1. Download to `<exe>.new` and verify executable + SHA-256
/// 2. Start `<exe>.new run --config ...` with `CSLITE_UPGRADE_PROBE=1` and observe for `health_window`
/// 3. Stop probe child -> `rename(<exe>.new, <exe>)` -> return `Ok(true)` so caller exits/re-execs
pub fn execute_self_upgrade(
    cfg: &Config,
    req: &UpgradeRequest,
    health_window: Duration,
) -> Result<bool, String> {
    let raw_exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let exe_str = raw_exe.to_string_lossy();
    let exe = PathBuf::from(exe_str.strip_suffix(" (deleted)").unwrap_or(&exe_str));
    let staged = PathBuf::from(format!("{}.new", exe.display()));
    let ua = default_user_agent(DEFAULT_VERSION);
    let ver_label = if req.version.trim().is_empty() {
        "latest".to_string()
    } else {
        req.version.trim().to_string()
    };
    let failed_path = failed_upgrades_path(cfg);
    let expected_sha256 = resolve_expected_sha256(req, &ua);

    if req.auto
        && expected_sha256
            .as_ref()
            .is_some_and(|exp| is_failed_upgrade(&failed_path, &ver_label, exp))
    {
        eprintln!("[cslite-agent] skipping auto-upgrade to {ver_label} (previously failed startup)");
        return Ok(false);
    }

    eprintln!("[cslite-agent] downloading upgrade {} -> {}", req.url, staged.display());
    let dl_key = api_key_for_url(cfg, &req.url);
    let dl_res = download_file(&req.url, &staged, &ua, dl_key.as_deref())
        .and_then(|_| verify_executable_payload(&staged))
        .and_then(|_| {
            let actual = sha256_file(&staged)?;
            if let Some(ref exp) = expected_sha256 {
                if &actual != exp {
                    return Err(format!("sha256 mismatch (expected {exp}, got {actual})"));
                }
            }
            Ok((actual, expected_sha256.is_some()))
        });

    let (actual_sha256, hash_verified) = match dl_res {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_file(&staged);
            report_upgrade_to_server(cfg, &ver_label, "", "download_failed", false, &e);
            return Err(e);
        }
    };

    if let Err(e) = probe_staged_agent(&staged) {
        let _ = fs::remove_file(&staged);
        if hash_verified {
            record_failed_upgrade(&failed_path, &ver_label, &actual_sha256, &e);
        }
        report_upgrade_to_server(cfg, &ver_label, &actual_sha256, "startup_failed", hash_verified, &e);
        return Err(e);
    }

    let mut cmd = Command::new(&staged);
    cmd.arg("run")
        .arg("--config")
        .arg(&cfg.config_path)
        .env("CSLITE_UPGRADE_PROBE", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());
    if cfg.user_mode {
        cmd.arg("--user");
    }

    let mut probe_child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let reason = format!("spawn staged: {e}");
            let _ = fs::remove_file(&staged);
            if hash_verified {
                record_failed_upgrade(&failed_path, &ver_label, &actual_sha256, &reason);
            }
            report_upgrade_to_server(cfg, &ver_label, &actual_sha256, "startup_failed", hash_verified, &reason);
            return Err(reason);
        }
    };

    eprintln!(
        "[cslite-agent] probing staged binary pid={} for {}s (current agent stays online)",
        probe_child.id(),
        health_window.as_secs()
    );
    let started = Instant::now();
    while started.elapsed() < health_window {
        if should_stop() {
            stop_child(&mut probe_child, Duration::from_secs(3));
            let _ = fs::remove_file(&staged);
            return Ok(false);
        }
        match probe_child.try_wait() {
            Ok(Some(status)) => {
                let reason = format!("early_exit: {status}");
                let _ = fs::remove_file(&staged);
                if hash_verified {
                    record_failed_upgrade(&failed_path, &ver_label, &actual_sha256, &reason);
                }
                report_upgrade_to_server(
                    cfg,
                    &ver_label,
                    &actual_sha256,
                    "startup_failed",
                    hash_verified,
                    &reason,
                );
                return Err(format!("staged agent exited early ({status})"));
            }
            Ok(None) => thread::sleep(Duration::from_millis(250)),
            Err(e) => {
                stop_child(&mut probe_child, Duration::from_secs(3));
                let _ = fs::remove_file(&staged);
                return Err(format!("probe wait error: {e}"));
            }
        }
    }

    // Health window passed: stop probe child BEFORE renaming so init/cgroup never kills or duplicates
    stop_child(&mut probe_child, Duration::from_secs(5));
    swap_binary_with_backup(&exe, &staged)?;
    clear_failed_upgrade(&failed_path, &ver_label);
    report_upgrade_to_server(cfg, &ver_label, &actual_sha256, "verified", hash_verified, "ok");
    eprintln!("[cslite-agent] staged binary verified and swapped into {}", exe.display());
    Ok(true)
}
