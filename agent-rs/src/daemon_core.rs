use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::agent_core::{now_rfc3339, should_stop};
use crate::client::{default_user_agent, download_file, fetch_text, Client};
use crate::config::{
    load_config, load_state, parse_kv_line, push_env_line, write_atomic_file, CliOverrides,
    DEFAULT_VERSION,
};
use crate::protocol::UpgradeStatusRequest;
use crate::sha256::sha256_file;

const UPGRADE_HEALTH_WINDOW_SEC: u64 = 15;
const BACKOFF_RESET_UPTIME_SEC: u64 = 60;
const FALLBACK_SWITCH_FAILURES: u32 = 2;
const MAX_FAILED_UPGRADE_RECORDS: usize = 20;

#[derive(Debug, Clone)]
pub struct UpgradeRequest {
    pub url: String,
    pub version: String,
    pub target: String, // "agent" (default) or "daemon"
    pub sha256: String,
    pub auto: bool,
}

#[derive(Debug, Clone)]
struct FailedUpgradeEntry {
    version: String,
    sha256: String,
    reason: String,
}

#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub agent_bin: PathBuf,
    pub config_path: PathBuf,
    pub state_dir: PathBuf,
    pub user_mode: bool,
}

impl DaemonConfig {
    pub fn upgrade_file(&self) -> PathBuf {
        self.state_dir.join("upgrade.env")
    }

    pub fn failed_upgrades_file(&self) -> PathBuf {
        self.state_dir.join("failed-upgrades.env")
    }

    pub fn pid_file(&self) -> PathBuf {
        self.state_dir.join("daemon.pid")
    }

    pub fn status_file(&self) -> PathBuf {
        self.state_dir.join("daemon-status.env")
    }
}

fn push_unique_existing(out: &mut Vec<PathBuf>, p: PathBuf) {
    if p.is_file() && !out.contains(&p) {
        out.push(p);
    }
}

/// Resolves primary agent binary plus ordered fallbacks (`.bak`, `.go.bak`, `cslite-agent-lite`)
/// so the daemon can dynamically switch to keep the client online.
pub fn resolve_agent_candidates(explicit: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut dirs: Vec<PathBuf> = Vec::new();

    if !explicit.trim().is_empty() {
        let p = PathBuf::from(explicit.trim());
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() {
                dirs.push(parent.to_path_buf());
            }
        }
        push_unique_existing(&mut out, p.clone());
        push_unique_existing(&mut out, PathBuf::from(format!("{}.bak", p.display())));
        push_unique_existing(&mut out, PathBuf::from(format!("{}.go.bak", p.display())));
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let d = dir.to_path_buf();
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
    }
    for d in ["/etc/cslite-agent", "/usr/local/bin", "/usr/bin"] {
        let pb = PathBuf::from(d);
        if !dirs.contains(&pb) {
            dirs.push(pb);
        }
    }

    for name in [
        "cslite-agent",
        "cslite-agent.bak",
        "cslite-agent.go.bak",
        "cslite-agent-lite",
    ] {
        for dir in &dirs {
            push_unique_existing(&mut out, dir.join(name));
        }
    }
    out
}

pub fn resolve_agent_binary(explicit: &str) -> Result<PathBuf, String> {
    resolve_agent_candidates(explicit)
        .into_iter()
        .next()
        .ok_or_else(|| "could not locate cslite-agent or fallback cslite-agent-lite".to_string())
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn load_upgrade_request(path: &Path) -> Result<Option<UpgradeRequest>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut url = String::new();
    let mut version = String::new();
    let mut target = String::from("agent");
    let mut sha256 = String::new();
    let mut auto = false;
    for line in raw.lines() {
        if let Some((k, v)) = parse_kv_line(line) {
            match k {
                "URL" | "CSLITE_UPGRADE_URL" | "url" => url = v.trim().to_string(),
                "VERSION" | "CSLITE_UPGRADE_VERSION" | "version" => version = v.trim().to_string(),
                "TARGET" | "CSLITE_UPGRADE_TARGET" | "target" => {
                    let t = v.trim().to_ascii_lowercase();
                    if !t.is_empty() {
                        target = t;
                    }
                }
                "SHA256" | "CSLITE_UPGRADE_SHA256" | "sha256" => {
                    let s = v.trim().to_ascii_lowercase();
                    if is_valid_sha256_hex(&s) {
                        sha256 = s;
                    }
                }
                "AUTO" | "CSLITE_UPGRADE_AUTO" | "auto" => {
                    let low = v.trim().to_ascii_lowercase();
                    auto = matches!(low.as_str(), "1" | "true" | "yes");
                }
                _ => {}
            }
        }
    }
    if url.is_empty() {
        return Err("upgrade.env missing non-empty URL".into());
    }
    Ok(Some(UpgradeRequest {
        url,
        version,
        target,
        sha256,
        auto,
    }))
}

pub fn write_upgrade_request(path: &Path, req: &UpgradeRequest) -> Result<(), String> {
    let mut buf = String::new();
    push_env_line(&mut buf, "URL", &req.url);
    push_env_line(&mut buf, "VERSION", &req.version);
    push_env_line(&mut buf, "TARGET", &req.target);
    if !req.sha256.is_empty() {
        push_env_line(&mut buf, "SHA256", &req.sha256);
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
            out.push(FailedUpgradeEntry { version, sha256, reason });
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
    cfg: &DaemonConfig,
    version: &str,
    sha256: &str,
    status: &str,
    hash_verified: bool,
    reason: &str,
) {
    let ov = CliOverrides {
        config_file: cfg.config_path.to_string_lossy().to_string(),
        user_mode: cfg.user_mode,
        ..Default::default()
    };
    let Ok(agent_cfg) = load_config(&ov) else {
        return;
    };
    if agent_cfg.server.trim().is_empty() || agent_cfg.api_key.trim().is_empty() {
        return;
    }
    let st = load_state(&agent_cfg.state_path).ok();
    let agent_id = st.as_ref().map(|s| s.agent_id.clone()).unwrap_or_default();
    let device_id = st
        .as_ref()
        .map(|s| s.device_id.clone())
        .filter(|d| !d.is_empty())
        .unwrap_or_else(|| agent_cfg.device_id.clone());
    if agent_id.is_empty() && device_id.is_empty() {
        return;
    }
    let Ok(client) = Client::new(
        &agent_cfg.server,
        &agent_cfg.api_key,
        &agent_cfg.user_agent,
        &agent_cfg.referer,
    ) else {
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
        eprintln!("[cslite-daemon] failed to report upgrade status ({status}) to server: {e}");
    } else {
        eprintln!(
            "[cslite-daemon] reported upgrade status={status} version={version} hash_verified={hash_verified} to server"
        );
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

/// Atomically swaps `target_bin` with `staged_bin`, keeping `<target_bin>.bak`.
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

pub fn rollback_binary(target_bin: &Path, backup_bin: &Path) -> Result<(), String> {
    if !backup_bin.exists() {
        return Err(format!("backup missing: {}", backup_bin.display()));
    }
    fs::rename(backup_bin, target_bin)
        .or_else(|_| fs::copy(backup_bin, target_bin).map(|_| ()))
        .map_err(|e| format!("rollback {} -> {}: {e}", backup_bin.display(), target_bin.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = fs::set_permissions(target_bin, fs::Permissions::from_mode(0o755));
    }
    Ok(())
}

fn spawn_agent_bin(bin: &Path, cfg: &DaemonConfig) -> Result<Child, String> {
    let mut cmd = Command::new(bin);
    cmd.arg("run")
        .arg("--config")
        .arg(&cfg.config_path)
        .env("CSLITE_MANAGED_BY_DAEMON", "1")
        .env("CSLITE_UPGRADE_FILE", cfg.upgrade_file())
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if cfg.user_mode {
        cmd.arg("--user");
    }
    cmd.spawn()
        .map_err(|e| format!("spawn {}: {e}", bin.display()))
}

fn spawn_with_fallback(
    candidates: &[PathBuf],
    start_idx: usize,
    cfg: &DaemonConfig,
) -> Result<(usize, Child), String> {
    let mut last_err = String::new();
    for offset in 0..candidates.len() {
        let idx = (start_idx + offset) % candidates.len();
        let bin = &candidates[idx];
        if !bin.is_file() {
            continue;
        }
        match spawn_agent_bin(bin, cfg) {
            Ok(child) => return Ok((idx, child)),
            Err(e) => {
                eprintln!("[cslite-daemon] failed to spawn {} ({e}); trying fallback", bin.display());
                last_err = e;
            }
        }
    }
    Err(if last_err.is_empty() {
        "no runnable agent candidate found".into()
    } else {
        last_err
    })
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

fn write_daemon_status(
    cfg: &DaemonConfig,
    active_bin: &Path,
    child_pid: Option<u32>,
    restarts: u64,
    note: &str,
) {
    let mut buf = String::new();
    push_env_line(&mut buf, "DAEMON_PID", &std::process::id().to_string());
    push_env_line(&mut buf, "VERSION", DEFAULT_VERSION);
    push_env_line(&mut buf, "AGENT_BIN", &active_bin.to_string_lossy());
    if let Some(pid) = child_pid {
        push_env_line(&mut buf, "AGENT_PID", &pid.to_string());
    }
    push_env_line(&mut buf, "RESTARTS", &restarts.to_string());
    push_env_line(&mut buf, "UPDATED_AT", &now_rfc3339());
    if !note.is_empty() {
        push_env_line(&mut buf, "NOTE", note);
    }
    let _ = write_atomic_file(&cfg.status_file(), buf.as_bytes(), 0o644);
}

#[cfg(unix)]
fn exec_replace_self() -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt as _;
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let c_exe = CString::new(exe.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
    let mut c_args: Vec<CString> = Vec::new();
    for a in std::env::args_os() {
        c_args.push(CString::new(a.as_bytes()).map_err(|e| e.to_string())?);
    }
    let mut ptrs: Vec<*const libc::c_char> = c_args.iter().map(|s| s.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    unsafe {
        libc::execv(c_exe.as_ptr(), ptrs.as_ptr());
    }
    Err(format!("execv failed: {}", std::io::Error::last_os_error()))
}

pub fn run_daemon(cfg: DaemonConfig) -> Result<(), String> {
    run_daemon_with_window(cfg, Duration::from_secs(UPGRADE_HEALTH_WINDOW_SEC))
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

struct PendingUpgrade {
    staged_bin: PathBuf,
    new_child: Child,
    started_at: Instant,
    version: String,
    sha256: String,
    hash_verified: bool,
}

/// Supervises the agent and executes zero-downtime upgrades:
/// download to `.new` -> start & verify new agent while old keeps running -> swap into place -> stop old agent.
pub fn run_daemon_with_window(cfg: DaemonConfig, health_window: Duration) -> Result<(), String> {
    let _ = fs::create_dir_all(&cfg.state_dir);
    let _ = write_atomic_file(
        &cfg.pid_file(),
        format!("{}\n", std::process::id()).as_bytes(),
        0o644,
    );

    let explicit_str = cfg.agent_bin.to_string_lossy().to_string();
    let mut candidates = resolve_agent_candidates(&explicit_str);
    if candidates.is_empty() {
        return Err("no runnable agent binary or fallback script found".into());
    }

    let mut restarts = 0u64;
    let mut backoff_sec = 1u64;
    let mut quick_failures = 0u32;
    let mut pending_upgrade: Option<PendingUpgrade> = None;
    let (mut active_idx, mut child) = spawn_with_fallback(&candidates, 0, &cfg)?;
    let mut child_started_at = Instant::now();
    write_daemon_status(&cfg, &candidates[active_idx], Some(child.id()), restarts, "running");
    eprintln!(
        "[cslite-daemon] started agent pid={} bin={} (fallbacks={})",
        child.id(),
        candidates[active_idx].display(),
        candidates.len().saturating_sub(1)
    );

    while !should_stop() {
        let failed_path = cfg.failed_upgrades_file();
        if let Some(mut upg) = pending_upgrade.take() {
            match upg.new_child.try_wait() {
                Ok(Some(status)) => {
                    let reason = format!("early_exit: {status}");
                    if upg.hash_verified {
                        eprintln!(
                            "[cslite-daemon] staged agent exited early ({status}) with hash-verified binary; recording {} ({}) to skip future auto-upgrades (old agent pid={} stays online)",
                            upg.version,
                            &upg.sha256[..12.min(upg.sha256.len())],
                            child.id()
                        );
                        record_failed_upgrade(&failed_path, &upg.version, &upg.sha256, &reason);
                    } else {
                        eprintln!(
                            "[cslite-daemon] staged agent exited early ({status}); aborting upgrade (old agent pid={} stays online)",
                            child.id()
                        );
                    }
                    report_upgrade_to_server(
                        &cfg,
                        &upg.version,
                        &upg.sha256,
                        "startup_failed",
                        upg.hash_verified,
                        &reason,
                    );
                    let _ = fs::remove_file(&upg.staged_bin);
                    write_daemon_status(
                        &cfg,
                        &candidates[active_idx],
                        Some(child.id()),
                        restarts,
                        &format!("upgrade_aborted_early_exit: {status}"),
                    );
                }
                Ok(None) if upg.started_at.elapsed() >= health_window => {
                    eprintln!(
                        "[cslite-daemon] staged agent pid={} passed {:?} health window; swapping {} -> {}",
                        upg.new_child.id(),
                        health_window,
                        upg.staged_bin.display(),
                        cfg.agent_bin.display()
                    );
                    match swap_binary_with_backup(&cfg.agent_bin, &upg.staged_bin) {
                        Ok(_bak) => {
                            let old_pid = child.id();
                            stop_child(&mut child, Duration::from_secs(5));
                            clear_failed_upgrade(&failed_path, &upg.version);
                            report_upgrade_to_server(
                                &cfg,
                                &upg.version,
                                &upg.sha256,
                                "verified",
                                upg.hash_verified,
                                "upgrade_verified",
                            );
                            eprintln!(
                                "[cslite-daemon] stopped old agent pid={old_pid}; promoted upgraded agent pid={} (version={})",
                                upg.new_child.id(),
                                upg.version
                            );
                            child = upg.new_child;
                            child_started_at = upg.started_at;
                            quick_failures = 0;
                            backoff_sec = 1;
                            candidates = resolve_agent_candidates(&explicit_str);
                            active_idx = candidates
                                .iter()
                                .position(|p| p == &cfg.agent_bin)
                                .unwrap_or(0);
                            write_daemon_status(
                                &cfg,
                                &candidates[active_idx],
                                Some(child.id()),
                                restarts,
                                "upgrade_verified",
                            );
                        }
                        Err(sw_err) => {
                            eprintln!(
                                "[cslite-daemon] swap failed ({sw_err}); stopping staged agent and keeping old agent pid={}",
                                child.id()
                            );
                            stop_child(&mut upg.new_child, Duration::from_secs(3));
                            let _ = fs::remove_file(&upg.staged_bin);
                            write_daemon_status(
                                &cfg,
                                &candidates[active_idx],
                                Some(child.id()),
                                restarts,
                                &format!("upgrade_swap_failed: {sw_err}"),
                            );
                        }
                    }
                }
                Ok(None) => {
                    pending_upgrade = Some(upg);
                }
                Err(e) => {
                    eprintln!("[cslite-daemon] staged agent wait error ({e}); aborting upgrade");
                    stop_child(&mut upg.new_child, Duration::from_secs(3));
                    let _ = fs::remove_file(&upg.staged_bin);
                }
            }
        }

        let upg_path = cfg.upgrade_file();
        if pending_upgrade.is_none() && upg_path.exists() {
            match load_upgrade_request(&upg_path) {
                Ok(Some(req)) => {
                    let _ = fs::remove_file(&upg_path);
                    let ua = default_user_agent(DEFAULT_VERSION);
                    if req.target == "daemon" {
                        if let Ok(self_bin) = std::env::current_exe() {
                            let staged = PathBuf::from(format!("{}.new", self_bin.display()));
                            eprintln!("[cslite-daemon] self-upgrade downloading {}", req.url);
                            match download_file(&req.url, &staged, &ua)
                                .and_then(|_| verify_executable_payload(&staged))
                                .and_then(|_| swap_binary_with_backup(&self_bin, &staged))
                            {
                                Ok(_) => {
                                    eprintln!("[cslite-daemon] self-upgrade staged; restarting child & execv");
                                    stop_child(&mut child, Duration::from_secs(5));
                                    #[cfg(unix)]
                                    {
                                        if let Err(e) = exec_replace_self() {
                                            eprintln!("[cslite-daemon] execv failed ({e}); exiting for service manager restart");
                                        }
                                    }
                                    return Ok(());
                                }
                                Err(e) => {
                                    let _ = fs::remove_file(&staged);
                                    eprintln!("[cslite-daemon] daemon self-upgrade failed: {e}");
                                    write_daemon_status(
                                        &cfg,
                                        &candidates[active_idx],
                                        Some(child.id()),
                                        restarts,
                                        &format!("daemon_upgrade_failed: {e}"),
                                    );
                                }
                            }
                        }
                    } else {
                        let staged = PathBuf::from(format!("{}.new", cfg.agent_bin.display()));
                        let ver_label = if req.version.is_empty() {
                            "latest".to_string()
                        } else {
                            req.version.clone()
                        };
                        let expected_sha256 = resolve_expected_sha256(&req, &ua);
                        if req.auto
                            && expected_sha256
                                .as_ref()
                                .is_some_and(|exp| is_failed_upgrade(&failed_path, &ver_label, exp))
                        {
                            let exp_hex = expected_sha256.as_deref().unwrap_or("");
                            eprintln!(
                                "[cslite-daemon] skipping auto-upgrade to {ver_label} (sha256={} previously failed startup)",
                                &exp_hex[..12.min(exp_hex.len())]
                            );
                            write_daemon_status(
                                &cfg,
                                &candidates[active_idx],
                                Some(child.id()),
                                restarts,
                                &format!("upgrade_skipped_bad_version: {ver_label}"),
                            );
                            continue;
                        }
                        eprintln!(
                            "[cslite-daemon] agent upgrade downloading {} (version={ver_label}, auto={})",
                            req.url, req.auto
                        );
                        let dl_and_hash = download_file(&req.url, &staged, &ua)
                            .and_then(|bytes| verify_executable_payload(&staged).map(|()| bytes))
                            .and_then(|bytes| {
                                let actual_sha256 = sha256_file(&staged)?;
                                if let Some(ref exp) = expected_sha256 {
                                    if &actual_sha256 != exp {
                                        return Err(format!(
                                            "sha256 mismatch (expected {exp}, got {actual_sha256})"
                                        ));
                                    }
                                }
                                let hash_verified = expected_sha256
                                    .as_ref()
                                    .is_some_and(|exp| exp == &actual_sha256);
                                Ok((bytes, actual_sha256, hash_verified))
                            });
                        match dl_and_hash {
                            Ok((bytes, actual_sha256, hash_verified)) => {
                                if req.auto
                                    && hash_verified
                                    && is_failed_upgrade(&failed_path, &ver_label, &actual_sha256)
                                {
                                    let _ = fs::remove_file(&staged);
                                    eprintln!(
                                        "[cslite-daemon] skipping auto-upgrade to {ver_label} (sha256={} previously failed startup)",
                                        &actual_sha256[..12.min(actual_sha256.len())]
                                    );
                                    write_daemon_status(
                                        &cfg,
                                        &candidates[active_idx],
                                        Some(child.id()),
                                        restarts,
                                        &format!("upgrade_skipped_bad_version: {ver_label}"),
                                    );
                                    continue;
                                }
                                if let Err(preflight_err) = probe_staged_agent(&staged) {
                                    let _ = fs::remove_file(&staged);
                                    if hash_verified {
                                        record_failed_upgrade(
                                            &failed_path,
                                            &ver_label,
                                            &actual_sha256,
                                            &preflight_err,
                                        );
                                    }
                                    report_upgrade_to_server(
                                        &cfg,
                                        &ver_label,
                                        &actual_sha256,
                                        "startup_failed",
                                        hash_verified,
                                        &preflight_err,
                                    );
                                    eprintln!(
                                        "[cslite-daemon] staged preflight failed ({preflight_err}); hash_verified={hash_verified}; keeping old agent pid={}",
                                        child.id()
                                    );
                                    write_daemon_status(
                                        &cfg,
                                        &candidates[active_idx],
                                        Some(child.id()),
                                        restarts,
                                        &format!("upgrade_startup_failed: {preflight_err}"),
                                    );
                                    continue;
                                }
                                eprintln!(
                                    "[cslite-daemon] downloaded & preflight-verified {bytes} bytes (hash_verified={hash_verified}) at {}; starting new agent before replacing old pid={}",
                                    staged.display(),
                                    child.id()
                                );
                                match spawn_agent_bin(&staged, &cfg) {
                                    Ok(new_child) => {
                                        eprintln!(
                                            "[cslite-daemon] spawned staged agent pid={} while old pid={} remains online",
                                            new_child.id(),
                                            child.id()
                                        );
                                        write_daemon_status(
                                            &cfg,
                                            &candidates[active_idx],
                                            Some(child.id()),
                                            restarts,
                                            "upgrading_verifying",
                                        );
                                        pending_upgrade = Some(PendingUpgrade {
                                            staged_bin: staged,
                                            new_child,
                                            started_at: Instant::now(),
                                            version: ver_label,
                                            sha256: actual_sha256,
                                            hash_verified,
                                        });
                                    }
                                    Err(se) => {
                                        let _ = fs::remove_file(&staged);
                                        let reason = format!("spawn: {se}");
                                        if hash_verified {
                                            record_failed_upgrade(
                                                &failed_path,
                                                &ver_label,
                                                &actual_sha256,
                                                &reason,
                                            );
                                        }
                                        report_upgrade_to_server(
                                            &cfg,
                                            &ver_label,
                                            &actual_sha256,
                                            "startup_failed",
                                            hash_verified,
                                            &reason,
                                        );
                                        eprintln!(
                                            "[cslite-daemon] spawn staged agent failed ({se}); keeping old agent pid={}",
                                            child.id()
                                        );
                                        write_daemon_status(
                                            &cfg,
                                            &candidates[active_idx],
                                            Some(child.id()),
                                            restarts,
                                            &format!("upgrade_spawn_failed: {se}"),
                                        );
                                    }
                                }
                            }
                            Err(dl_err) => {
                                let _ = fs::remove_file(&staged);
                                report_upgrade_to_server(
                                    &cfg,
                                    &ver_label,
                                    "",
                                    "download_failed",
                                    false,
                                    &dl_err,
                                );
                                eprintln!("[cslite-daemon] upgrade download/verify failed (will allow retry): {dl_err}");
                                write_daemon_status(
                                    &cfg,
                                    &candidates[active_idx],
                                    Some(child.id()),
                                    restarts,
                                    &format!("upgrade_failed: {dl_err}"),
                                );
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    let _ = fs::remove_file(&upg_path);
                    eprintln!("[cslite-daemon] invalid upgrade.env removed: {e}");
                }
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                if should_stop() {
                    break;
                }
                let ran_secs = child_started_at.elapsed().as_secs();

                if ran_secs >= BACKOFF_RESET_UPTIME_SEC {
                    backoff_sec = 1;
                    quick_failures = 0;
                } else if ran_secs < UPGRADE_HEALTH_WINDOW_SEC {
                    quick_failures += 1;
                }

                // Dynamic fallback: if current candidate keeps crashing quickly, rotate to next available client
                candidates = resolve_agent_candidates(&explicit_str);
                if quick_failures >= FALLBACK_SWITCH_FAILURES && candidates.len() > 1 {
                    let next_idx = (active_idx + 1) % candidates.len();
                    eprintln!(
                        "[cslite-daemon] {} failed quickly {quick_failures}x; switching client -> {}",
                        candidates.get(active_idx).map(|p| p.display().to_string()).unwrap_or_default(),
                        candidates[next_idx].display()
                    );
                    active_idx = next_idx;
                    quick_failures = 0;
                    backoff_sec = 1;
                }

                restarts += 1;
                eprintln!(
                    "[cslite-daemon] agent exited ({status}) after {ran_secs}s; restarting in {backoff_sec}s"
                );
                write_daemon_status(
                    &cfg,
                    &candidates[active_idx],
                    None,
                    restarts,
                    &format!("restarting_in_{backoff_sec}s"),
                );
                let wait_start = Instant::now();
                while !should_stop() && wait_start.elapsed() < Duration::from_secs(backoff_sec) {
                    thread::sleep(Duration::from_millis(200));
                }
                if should_stop() {
                    break;
                }
                backoff_sec = (backoff_sec * 2).min(30);
                let (idx, new_child) = spawn_with_fallback(&candidates, active_idx, &cfg)?;
                active_idx = idx;
                child = new_child;
                child_started_at = Instant::now();
                write_daemon_status(&cfg, &candidates[active_idx], Some(child.id()), restarts, "running");
                eprintln!(
                    "[cslite-daemon] restarted agent pid={} bin={}",
                    child.id(),
                    candidates[active_idx].display()
                );
            }
            Ok(None) => {
                thread::sleep(Duration::from_millis(300));
            }
            Err(e) => {
                eprintln!("[cslite-daemon] wait error: {e}");
                thread::sleep(Duration::from_secs(1));
            }
        }
    }

    if let Some(mut upg) = pending_upgrade.take() {
        stop_child(&mut upg.new_child, Duration::from_secs(3));
        let _ = fs::remove_file(&upg.staged_bin);
    }
    eprintln!("[cslite-daemon] shutting down; stopping agent pid={}", child.id());
    stop_child(&mut child, Duration::from_secs(5));
    let _ = fs::remove_file(cfg.pid_file());
    write_daemon_status(&cfg, &candidates[active_idx], None, restarts, "stopped");
    Ok(())
}
