use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::agent_core::{now_rfc3339, should_stop, unix_epoch_secs};
use crate::client::{default_user_agent, download_file};
use crate::config::{write_atomic_file, DEFAULT_VERSION};
use crate::json::{parse_json, push_json_str};

const UPGRADE_HEALTH_WINDOW_SEC: u64 = 15;
const BACKOFF_RESET_UPTIME_SEC: u64 = 60;
const FALLBACK_SWITCH_FAILURES: u32 = 2;

#[derive(Debug, Clone)]
pub struct UpgradeRequest {
    pub url: String,
    pub version: String,
    pub target: String, // "agent" (default) or "daemon"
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
        self.state_dir.join("upgrade.json")
    }

    pub fn pid_file(&self) -> PathBuf {
        self.state_dir.join("daemon.pid")
    }

    pub fn status_file(&self) -> PathBuf {
        self.state_dir.join("daemon-status.json")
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

pub fn load_upgrade_request(path: &Path) -> Result<Option<UpgradeRequest>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let doc = parse_json(raw.trim()).map_err(|e| format!("parse {}: {e}", path.display()))?;
    let url = doc.get("url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if url.is_empty() {
        return Err("upgrade.json missing non-empty \"url\"".into());
    }
    let version = doc.get("version").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    let target = doc
        .get("target")
        .and_then(|v| v.as_str())
        .unwrap_or("agent")
        .trim()
        .to_ascii_lowercase();
    Ok(Some(UpgradeRequest {
        url,
        version,
        target: if target.is_empty() { "agent".into() } else { target },
    }))
}

pub fn write_upgrade_request(path: &Path, req: &UpgradeRequest) -> Result<(), String> {
    let mut buf = String::from("{\n  \"url\": ");
    push_json_str(&mut buf, &req.url);
    buf.push_str(",\n  \"version\": ");
    push_json_str(&mut buf, &req.version);
    buf.push_str(",\n  \"target\": ");
    push_json_str(&mut buf, &req.target);
    buf.push_str("\n}\n");
    write_atomic_file(path, buf.as_bytes(), 0o600)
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
    let mut buf = String::from("{\n  \"daemon_pid\": ");
    buf.push_str(&std::process::id().to_string());
    buf.push_str(",\n  \"version\": ");
    push_json_str(&mut buf, DEFAULT_VERSION);
    buf.push_str(",\n  \"agent_bin\": ");
    push_json_str(&mut buf, &active_bin.to_string_lossy());
    if let Some(pid) = child_pid {
        buf.push_str(",\n  \"agent_pid\": ");
        buf.push_str(&pid.to_string());
    }
    buf.push_str(",\n  \"restarts\": ");
    buf.push_str(&restarts.to_string());
    buf.push_str(",\n  \"updated_at\": ");
    push_json_str(&mut buf, &now_rfc3339());
    if !note.is_empty() {
        buf.push_str(",\n  \"note\": ");
        push_json_str(&mut buf, note);
    }
    buf.push_str("\n}\n");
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
    let mut pending_rollback: Option<(PathBuf, Instant)> = None;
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
        if let Some((ref _bak, started)) = pending_rollback {
            if started.elapsed() >= Duration::from_secs(UPGRADE_HEALTH_WINDOW_SEC) {
                eprintln!("[cslite-daemon] upgraded agent passed {UPGRADE_HEALTH_WINDOW_SEC}s health window");
                write_daemon_status(
                    &cfg,
                    &candidates[active_idx],
                    Some(child.id()),
                    restarts,
                    "upgrade_verified",
                );
                pending_rollback = None;
            }
        }

        let upg_path = cfg.upgrade_file();
        if upg_path.exists() {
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
                        eprintln!(
                            "[cslite-daemon] agent upgrade downloading {} (version={})",
                            req.url,
                            if req.version.is_empty() { "latest" } else { &req.version }
                        );
                        match download_file(&req.url, &staged, &ua)
                            .and_then(|bytes| verify_executable_payload(&staged).map(|()| bytes))
                        {
                            Ok(bytes) => {
                                eprintln!("[cslite-daemon] downloaded {bytes} bytes; stopping agent for atomic swap");
                                stop_child(&mut child, Duration::from_secs(5));
                                match swap_binary_with_backup(&cfg.agent_bin, &staged) {
                                    Ok(bak) => {
                                        candidates = resolve_agent_candidates(&explicit_str);
                                        match spawn_with_fallback(&candidates, 0, &cfg) {
                                            Ok((idx, new_child)) => {
                                                active_idx = idx;
                                                child = new_child;
                                                child_started_at = Instant::now();
                                                quick_failures = 0;
                                                pending_rollback = Some((bak, Instant::now()));
                                                write_daemon_status(
                                                    &cfg,
                                                    &candidates[active_idx],
                                                    Some(child.id()),
                                                    restarts,
                                                    "upgrading_verifying",
                                                );
                                                eprintln!(
                                                    "[cslite-daemon] spawned upgraded agent pid={} bin={}",
                                                    child.id(),
                                                    candidates[active_idx].display()
                                                );
                                            }
                                            Err(se) => {
                                                eprintln!("[cslite-daemon] spawn upgraded agent failed ({se}); rolling back");
                                                let _ = rollback_binary(&cfg.agent_bin, &bak);
                                                candidates = resolve_agent_candidates(&explicit_str);
                                                let (idx, c) = spawn_with_fallback(&candidates, 0, &cfg)?;
                                                active_idx = idx;
                                                child = c;
                                                child_started_at = Instant::now();
                                                write_daemon_status(
                                                    &cfg,
                                                    &candidates[active_idx],
                                                    Some(child.id()),
                                                    restarts,
                                                    "rolled_back",
                                                );
                                            }
                                        }
                                    }
                                    Err(sw_err) => {
                                        let _ = fs::remove_file(&staged);
                                        eprintln!("[cslite-daemon] swap failed ({sw_err}); restarting fallback agent");
                                        let (idx, c) = spawn_with_fallback(&candidates, active_idx, &cfg)?;
                                        active_idx = idx;
                                        child = c;
                                        child_started_at = Instant::now();
                                    }
                                }
                            }
                            Err(dl_err) => {
                                let _ = fs::remove_file(&staged);
                                eprintln!("[cslite-daemon] upgrade download/verify failed: {dl_err}");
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
                    eprintln!("[cslite-daemon] invalid upgrade.json removed: {e}");
                }
            }
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                if should_stop() {
                    break;
                }
                let ran_secs = child_started_at.elapsed().as_secs();
                if let Some((bak, started)) = pending_rollback.take() {
                    if started.elapsed() < Duration::from_secs(UPGRADE_HEALTH_WINDOW_SEC) {
                        eprintln!(
                            "[cslite-daemon] upgraded agent exited early ({status}) at {}s; rolling back!",
                            unix_epoch_secs()
                        );
                        if let Err(rb_err) = rollback_binary(&cfg.agent_bin, &bak) {
                            eprintln!("[cslite-daemon] rollback failed: {rb_err}");
                        } else {
                            write_daemon_status(
                                &cfg,
                                &candidates[active_idx],
                                None,
                                restarts,
                                "rolled_back_after_crash",
                            );
                        }
                    }
                }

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

    eprintln!("[cslite-daemon] shutting down; stopping agent pid={}", child.id());
    stop_child(&mut child, Duration::from_secs(5));
    let _ = fs::remove_file(cfg.pid_file());
    write_daemon_status(&cfg, &candidates[active_idx], None, restarts, "stopped");
    Ok(())
}
