use std::collections::HashSet;
use std::fs;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::client::{default_user_agent, Client};
use crate::config::{
    clear_config_identity, clear_state, load_state, upsert_config_identity, Config,
    DEFAULT_VERSION,
};
use crate::exec::execute_command;
use crate::metrics::{detect_platform, MetricsCollector, PlatformInfo};
use crate::protocol::{
    CommandTask, HeartbeatRequest, PollCommandsRequest, RegisterRequest, ResultRequest,
};
use crate::service::{
    clean_current_exe, is_service_managed, launch_self_uninstall, run_self_uninstall,
};
use crate::upgrader::{
    exec_replace_self, execute_self_upgrade, load_upgrade_request, upgrade_file_path,
    UPGRADE_HEALTH_WINDOW_SEC,
};

const MAX_WORKERS: usize = 4;
const FAST_POLL_INTERVAL_SEC: u64 = 1;
const FAST_POLL_BURST_SEC: u64 = 120;
const DEFAULT_LONG_POLL_MS: u64 = 20_000;
const LONG_POLL_RECONNECT_DELAY_MS: u64 = 150;

static STOP_FLAG: AtomicBool = AtomicBool::new(false);
static SELF_UNINSTALL_FLAG: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_sig(_sig: libc::c_int) {
    STOP_FLAG.store(true, Ordering::SeqCst);
}

pub fn install_signal_handlers() {
    #[cfg(unix)]
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_sig as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = 0;
        libc::sigaction(libc::SIGINT, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
    }
}

pub fn should_stop() -> bool {
    STOP_FLAG.load(Ordering::SeqCst)
}

pub fn reset_stop_flag() {
    STOP_FLAG.store(false, Ordering::SeqCst);
}

pub fn request_stop() {
    STOP_FLAG.store(true, Ordering::SeqCst);
}

pub fn request_self_uninstall() {
    SELF_UNINSTALL_FLAG.store(true, Ordering::SeqCst);
}

pub fn should_self_uninstall() -> bool {
    SELF_UNINSTALL_FLAG.load(Ordering::SeqCst)
}

pub fn reset_self_uninstall_flag() {
    SELF_UNINSTALL_FLAG.store(false, Ordering::SeqCst);
}

pub fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    #[cfg(unix)]
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        let t = secs as _;
        libc::gmtime_r(&t, &mut tm);
        return format!(
            "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        );
    }
    #[cfg(not(unix))]
    {
        format!("{secs}")
    }
}

pub fn unix_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

struct SharedState {
    agent_id: String,
    device_id: String,
    poll_interval: u64,
    heartbeat_interval: u64,
    long_poll_probed: bool,
    long_poll_ms: u64,
    in_flight: HashSet<String>,
    fast_poll_until: Option<Instant>,
}

pub struct AgentRuntime {
    cfg: Config,
    client: Client,
    platform: PlatformInfo,
    version: String,
    shared: Mutex<SharedState>,
    reg_lock: Mutex<()>,
    metrics_lock: Mutex<()>,
    collector: Mutex<MetricsCollector>,
    last_metrics_sync_sec: AtomicU64,
}

impl AgentRuntime {
    pub fn new(cfg: Config, version: &str) -> Result<Arc<Self>, String> {
        let ver = if version.trim().is_empty() {
            DEFAULT_VERSION
        } else {
            version.trim()
        };
        let ua = if cfg.user_agent.trim().is_empty() {
            default_user_agent(ver)
        } else {
            cfg.user_agent.clone()
        };
        let client = Client::new(&cfg.server, &cfg.api_key, &ua, &cfg.referer)?;
        let poll_interval = cfg.poll_interval.max(1);
        let heartbeat_interval = cfg.heartbeat_interval.max(1);
        let platform = detect_platform();
        Ok(Arc::new(Self {
            cfg,
            client,
            platform,
            version: ver.to_string(),
            shared: Mutex::new(SharedState {
                agent_id: String::new(),
                device_id: String::new(),
                poll_interval,
                heartbeat_interval,
                long_poll_probed: false,
                long_poll_ms: 0,
                in_flight: HashSet::new(),
                fast_poll_until: None,
            }),
            reg_lock: Mutex::new(()),
            metrics_lock: Mutex::new(()),
            collector: Mutex::new(MetricsCollector::new()),
            last_metrics_sync_sec: AtomicU64::new(0),
        }))
    }

    fn identity(&self) -> (String, String) {
        let g = self.shared.lock().unwrap();
        (g.agent_id.clone(), g.device_id.clone())
    }

    fn set_identity(&self, agent_id: String, device_id: String) {
        let mut g = self.shared.lock().unwrap();
        g.agent_id = agent_id;
        g.device_id = device_id;
    }

    fn apply_server_intervals(&self, hb: u64, poll: u64) {
        let mut g = self.shared.lock().unwrap();
        if !self.cfg.explicit_heartbeat && hb > 0 {
            g.heartbeat_interval = hb;
        }
        if !self.cfg.explicit_poll && poll > 0 {
            g.poll_interval = poll;
        }
    }

    fn intervals(&self) -> (u64, u64) {
        let g = self.shared.lock().unwrap();
        (g.heartbeat_interval, g.poll_interval)
    }

    fn available_slots(&self) -> usize {
        let g = self.shared.lock().unwrap();
        MAX_WORKERS.saturating_sub(g.in_flight.len())
    }

    fn mark_in_flight(&self, key: &str) -> bool {
        if key.is_empty() {
            return true;
        }
        let mut g = self.shared.lock().unwrap();
        g.in_flight.insert(key.to_string())
    }

    fn clear_in_flight(&self, key: &str) {
        if key.is_empty() {
            return;
        }
        let mut g = self.shared.lock().unwrap();
        g.in_flight.remove(key);
    }

    fn trigger_fast_poll(&self) {
        let mut g = self.shared.lock().unwrap();
        g.fast_poll_until = Some(Instant::now() + Duration::from_secs(FAST_POLL_BURST_SEC));
    }

    fn set_long_poll_ms(&self, ms: u64) {
        let mut g = self.shared.lock().unwrap();
        g.long_poll_probed = true;
        g.long_poll_ms = ms.min(25_000);
    }

    fn desired_long_poll_ms(&self) -> u64 {
        let g = self.shared.lock().unwrap();
        if !g.long_poll_probed {
            DEFAULT_LONG_POLL_MS
        } else {
            g.long_poll_ms
        }
    }

    fn long_poll_ms(&self) -> u64 {
        self.shared.lock().unwrap().long_poll_ms
    }

    fn next_poll_delay(&self) -> Duration {
        let g = self.shared.lock().unwrap();
        if g.long_poll_ms > 0 {
            return Duration::from_millis(LONG_POLL_RECONNECT_DELAY_MS);
        }
        let base = g.poll_interval.max(1);
        let fast = g.fast_poll_until.is_some_and(|t| Instant::now() < t);
        if fast && base > FAST_POLL_INTERVAL_SEC {
            Duration::from_secs(FAST_POLL_INTERVAL_SEC)
        } else {
            Duration::from_secs(base)
        }
    }

    pub fn ensure_registered(&self) -> Result<(), String> {
        let _guard = self.reg_lock.lock().unwrap();
        let expected_api = self.client.base_url();
        let expected_srv = expected_api.strip_suffix("/api").unwrap_or(expected_api);

        let matches_server = |srv: &str| -> bool {
            let s = srv.trim().trim_end_matches('/');
            s == expected_api || s == expected_srv
        };

        if !self.cfg.config_path.as_os_str().is_empty() {
            if let Ok(st) = load_state(&self.cfg.config_path) {
                if matches_server(&st.server_url)
                    && (self.cfg.device_id.is_empty() || st.device_id == self.cfg.device_id)
                {
                    self.set_identity(st.agent_id.clone(), st.device_id.clone());
                    eprintln!(
                        "[cslite-agent] loaded persisted identity from config agent_id={} device_id={}",
                        st.agent_id, st.device_id
                    );
                    return Ok(());
                }
            }
        }
        if !self.cfg.state_path.as_os_str().is_empty() {
            if let Ok(st) = load_state(&self.cfg.state_path) {
                if matches_server(&st.server_url)
                    && (self.cfg.device_id.is_empty() || st.device_id == self.cfg.device_id)
                {
                    self.set_identity(st.agent_id.clone(), st.device_id.clone());
                    let _ = upsert_config_identity(
                        &self.cfg.config_path,
                        &st.agent_id,
                        &st.device_id,
                        expected_api,
                    );
                    let _ = clear_state(&self.cfg.state_path);
                    eprintln!(
                        "[cslite-agent] migrated identity from state.env to config.env agent_id={} device_id={}",
                        st.agent_id, st.device_id
                    );
                    return Ok(());
                }
            }
        }
        self.register_locked(&self.cfg.device_id)
    }

    pub fn ensure_registered_with_retry(&self) -> Result<(), String> {
        let mut backoff = 1u64;
        loop {
            if should_stop() || should_self_uninstall() {
                return Err("stopped".into());
            }
            match self.ensure_registered() {
                Ok(()) => return Ok(()),
                Err(e) => {
                    if should_stop() || should_self_uninstall() {
                        return Err(e);
                    }
                    eprintln!("[cslite-agent] registration failed ({e}); retrying in {backoff}s");
                    sleep_interruptible(Duration::from_secs(backoff));
                    backoff = (backoff * 2).min(30);
                }
            }
        }
    }

    fn re_register(&self, failed_agent_id: &str) -> Result<(), String> {
        let _guard = self.reg_lock.lock().unwrap();
        let (cur_agent_id, _) = self.identity();
        if !cur_agent_id.is_empty() && cur_agent_id != failed_agent_id {
            return Ok(());
        }
        if !self.cfg.config_path.as_os_str().is_empty() {
            let _ = clear_config_identity(&self.cfg.config_path);
        }
        if !self.cfg.state_path.as_os_str().is_empty() {
            let _ = clear_state(&self.cfg.state_path);
        }
        eprintln!(
            "[cslite-agent] device not found on server (40010); re-registering old_agent_id={failed_agent_id}"
        );
        self.register_locked(&self.cfg.device_id)
    }

    fn register_locked(&self, prebound_device_id: &str) -> Result<(), String> {
        let name = if !self.cfg.name.is_empty() {
            self.cfg.name.clone()
        } else if !self.platform.hostname.is_empty() {
            self.platform.hostname.clone()
        } else {
            "cslite-device".to_string()
        };
        let req = RegisterRequest {
            name,
            platform: self.platform.platform.clone(),
            arch: self.platform.arch.clone(),
            os_version: self.platform.os_version.clone(),
            hostname: self.platform.hostname.clone(),
            version: self.version.clone(),
            device_id: prebound_device_id.to_string(),
        };
        let resp = match self.client.register(&req) {
            Ok(r) => r,
            Err(e) if e.is_device_deleted() => {
                eprintln!("[cslite-agent] device deleted on server (40014); triggering self-uninstall");
                request_self_uninstall();
                request_stop();
                return Err(e.to_string());
            }
            Err(e) => return Err(e.to_string()),
        };
        if resp.agent_id.is_empty() || resp.device_id.is_empty() {
            return Err("register response missing agent_id or device_id".into());
        }
        self.set_identity(resp.agent_id.clone(), resp.device_id.clone());
        self.last_metrics_sync_sec.store(0, Ordering::SeqCst);
        self.apply_server_intervals(resp.heartbeat_interval, resp.poll_interval);
        if !self.cfg.config_path.as_os_str().is_empty() {
            if let Err(e) = upsert_config_identity(
                &self.cfg.config_path,
                &resp.agent_id,
                &resp.device_id,
                self.client.base_url(),
            ) {
                eprintln!("[cslite-agent] failed to persist identity into config: {e}");
            }
        }
        if !self.cfg.state_path.as_os_str().is_empty() {
            let _ = clear_state(&self.cfg.state_path);
        }
        eprintln!(
            "[cslite-agent] registered agent_id={} device_id={} platform={}/{}",
            resp.agent_id, resp.device_id, self.platform.platform, self.platform.arch
        );
        Ok(())
    }

    pub fn send_heartbeat(&self) -> Result<(), String> {
        let _guard = self.metrics_lock.lock().unwrap();
        let (mut agent_id, mut device_id) = self.identity();
        let m = self.collector.lock().unwrap().collect();
        let mut req = HeartbeatRequest {
            agent_id: agent_id.clone(),
            device_id: device_id.clone(),
            metrics: Some(m),
            version: self.version.clone(),
            os_version: self.platform.os_version.clone(),
            hostname: self.platform.hostname.clone(),
            timestamp: now_rfc3339(),
        };
        let resp = match self.client.heartbeat(&req) {
            Ok(r) => r,
            Err(e) if e.is_device_deleted() => {
                eprintln!("[cslite-agent] device deleted on server (40014); triggering self-uninstall");
                request_self_uninstall();
                request_stop();
                return Err(e.to_string());
            }
            Err(e) if e.is_device_not_found() => {
                self.re_register(&agent_id)?;
                (agent_id, device_id) = self.identity();
                req.agent_id = agent_id;
                req.device_id = device_id;
                match self.client.heartbeat(&req) {
                    Ok(r) => r,
                    Err(e2) if e2.is_device_deleted() => {
                        eprintln!("[cslite-agent] device deleted on server (40014); triggering self-uninstall");
                        request_self_uninstall();
                        request_stop();
                        return Err(e2.to_string());
                    }
                    Err(e2) => return Err(e2.to_string()),
                }
            }
            Err(e) => return Err(e.to_string()),
        };
        self.last_metrics_sync_sec
            .store(unix_epoch_secs(), Ordering::SeqCst);
        self.apply_server_intervals(resp.next_heartbeat, resp.poll_interval);
        Ok(())
    }

    fn poll_with_recovery(&self, limit: usize, allow_long_poll: bool) -> Result<Vec<CommandTask>, String> {
        let (hb_sec, _) = self.intervals();
        let now_sec = unix_epoch_secs();
        let last_sync = self.last_metrics_sync_sec.load(Ordering::SeqCst);
        let mut include_metrics = last_sync == 0 || now_sec.saturating_sub(last_sync) >= hb_sec;

        let _mguard = if include_metrics {
            let g = self.metrics_lock.lock().unwrap();
            let last = self.last_metrics_sync_sec.load(Ordering::SeqCst);
            include_metrics = last == 0 || unix_epoch_secs().saturating_sub(last) >= hb_sec;
            Some(g)
        } else {
            None
        };

        let wait_ms = if allow_long_poll && !include_metrics {
            let max_lp = self.desired_long_poll_ms();
            if max_lp > 0 {
                let remain_hb_ms = hb_sec
                    .saturating_sub(unix_epoch_secs().saturating_sub(last_sync))
                    .max(1)
                    .saturating_mul(1000);
                max_lp.min(remain_hb_ms)
            } else {
                0
            }
        } else {
            0
        };

        let (mut agent_id, _) = self.identity();
        let mut req = PollCommandsRequest {
            agent_id: agent_id.clone(),
            limit,
            wait_ms,
            metrics: if include_metrics {
                Some(self.collector.lock().unwrap().collect())
            } else {
                None
            },
            version: if include_metrics {
                self.version.clone()
            } else {
                String::new()
            },
            os_version: if include_metrics {
                self.platform.os_version.clone()
            } else {
                String::new()
            },
            hostname: if include_metrics {
                self.platform.hostname.clone()
            } else {
                String::new()
            },
            timestamp: if include_metrics {
                now_rfc3339()
            } else {
                String::new()
            },
        };

        let resp = match self.client.poll_commands_with_status(&req) {
            Ok(r) => r,
            Err(e) if e.is_device_deleted() => {
                eprintln!("[cslite-agent] device deleted on server (40014); triggering self-uninstall");
                request_self_uninstall();
                request_stop();
                return Err(e.to_string());
            }
            Err(e) if e.is_device_not_found() => {
                self.re_register(&agent_id)?;
                (agent_id, _) = self.identity();
                req.agent_id = agent_id;
                if include_metrics {
                    req.timestamp = now_rfc3339();
                }
                match self.client.poll_commands_with_status(&req) {
                    Ok(r) => r,
                    Err(e2) if e2.is_device_deleted() => {
                        eprintln!("[cslite-agent] device deleted on server (40014); triggering self-uninstall");
                        request_self_uninstall();
                        request_stop();
                        return Err(e2.to_string());
                    }
                    Err(e2) => return Err(e2.to_string()),
                }
            }
            Err(e) => return Err(e.to_string()),
        };

        if include_metrics {
            self.last_metrics_sync_sec
                .store(unix_epoch_secs(), Ordering::SeqCst);
        }
        self.apply_server_intervals(resp.next_heartbeat, resp.poll_interval);
        self.set_long_poll_ms(resp.long_poll_ms);
        Ok(resp.commands)
    }

    fn execute_and_report(&self, task: CommandTask) {
        let res = execute_command(
            &task.content,
            task.timeout,
            &task.shell,
            &task.env_vars,
            &should_stop,
        );
        let (_, device_id) = self.identity();
        let req = ResultRequest {
            result_id: task.result_id.clone(),
            execution_id: task.execution_id.clone(),
            device_id,
            status: res.status.clone(),
            exit_code: res.exit_code,
            output: res.output,
            completed_at: now_rfc3339(),
        };
        if let Err(e) = self.client.report_result(&req) {
            eprintln!(
                "[cslite-agent] report result failed execution_id={}: {e}",
                task.execution_id
            );
        } else {
            eprintln!(
                "[cslite-agent] reported result execution_id={} status={} exit_code={}",
                task.execution_id, res.status, res.exit_code
            );
        }
    }

    pub fn run_once(self: &Arc<Self>) -> Result<(), String> {
        self.ensure_registered()?;
        self.send_heartbeat()?;
        let tasks = self.poll_with_recovery(MAX_WORKERS, false)?;
        let mut handles = Vec::new();
        let mut seen = HashSet::new();
        for task in tasks {
            let key = if !task.result_id.is_empty() {
                task.result_id.clone()
            } else {
                task.execution_id.clone()
            };
            if !key.is_empty() && !seen.insert(key.clone()) {
                continue;
            }
            if !self.mark_in_flight(&key) {
                continue;
            }
            let rt = Arc::clone(self);
            handles.push(thread::spawn(move || {
                rt.execute_and_report(task);
                rt.clear_in_flight(&key);
            }));
        }
        for h in handles {
            let _ = h.join();
        }
        Ok(())
    }

    fn handle_self_uninstall(&self) {
        if self.cfg.no_self_uninstall {
            eprintln!(
                "[cslite-agent] device deleted on server (40014), but self-uninstall is disabled by CSLITE_NO_SELF_UNINSTALL"
            );
            return;
        }
        eprintln!("[cslite-agent] launching detached self-uninstall helper");
        match launch_self_uninstall(&self.cfg) {
            Ok(()) => {
                reset_stop_flag();
                sleep_interruptible(Duration::from_secs(15));
            }
            Err(e) => {
                eprintln!(
                    "[cslite-agent] failed to launch /tmp self-uninstall helper ({e}); running in-process fallback"
                );
                let origin_exe = clean_current_exe().ok();
                if let Err(err) = run_self_uninstall(origin_exe.as_deref(), None, &self.cfg) {
                    eprintln!("[cslite-agent] in-process self-uninstall failed: {err}");
                }
            }
        }
    }

    pub fn run(self: &Arc<Self>) -> Result<(), String> {
        reset_self_uninstall_flag();
        if let Err(e) = self.ensure_registered_with_retry() {
            if should_self_uninstall() {
                self.handle_self_uninstall();
                return Ok(());
            }
            return Err(e);
        }
        if let Err(e) = self.send_heartbeat() {
            eprintln!("[cslite-agent] initial heartbeat failed: {e}");
        }

        let (tx, rx) = mpsc::sync_channel::<CommandTask>(MAX_WORKERS);
        let shared_rx = Arc::new(Mutex::new(rx));
        let mut workers = Vec::with_capacity(MAX_WORKERS);
        for _ in 0..MAX_WORKERS {
            let rt = Arc::clone(self);
            let rx_c = Arc::clone(&shared_rx);
            workers.push(thread::spawn(move || loop {
                if should_stop() {
                    break;
                }
                let task = {
                    let guard = rx_c.lock().unwrap();
                    guard.recv_timeout(Duration::from_millis(250))
                };
                match task {
                    Ok(t) => {
                        let key = if !t.result_id.is_empty() {
                            t.result_id.clone()
                        } else {
                            t.execution_id.clone()
                        };
                        rt.execute_and_report(t);
                        rt.clear_in_flight(&key);
                        rt.trigger_fast_poll();
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }));
        }

        // Fallback heartbeat watchdog thread
        let rt_hb = Arc::clone(self);
        let hb_handle = thread::spawn(move || {
            while !should_stop() {
                let (hb_sec, poll_sec) = rt_hb.intervals();
                let threshold = if poll_sec > 0 && poll_sec <= hb_sec {
                    hb_sec + poll_sec + (poll_sec / 2).clamp(1, 2)
                } else {
                    hb_sec
                };
                let last = rt_hb.last_metrics_sync_sec.load(Ordering::SeqCst);
                let elapsed = unix_epoch_secs().saturating_sub(last);
                if last == 0 || elapsed >= threshold {
                    if let Err(e) = rt_hb.send_heartbeat() {
                        if !should_stop() {
                            eprintln!("[cslite-agent] heartbeat failed: {e}");
                        }
                    }
                    sleep_interruptible(Duration::from_secs(1));
                } else {
                    let wait = (threshold - elapsed).min(5);
                    sleep_interruptible(Duration::from_secs(wait));
                }
            }
        });

        // Self-upgrade watcher thread (skipped during staged preflight probe)
        let is_probe = std::env::var("CSLITE_UPGRADE_PROBE").as_deref() == Ok("1");
        let rt_upg = Arc::clone(self);
        let upg_handle = thread::spawn(move || {
            if is_probe {
                return;
            }
            let upg_path = upgrade_file_path(&rt_upg.cfg);
            let exe_before_swap = std::env::current_exe().ok().map(|p| {
                let s = p.to_string_lossy().into_owned();
                std::path::PathBuf::from(s.strip_suffix(" (deleted)").unwrap_or(&s))
            });
            while !should_stop() {
                sleep_interruptible(Duration::from_secs(3));
                if should_stop() {
                    break;
                }
                if !upg_path.is_file() {
                    continue;
                }
                let req = load_upgrade_request(&upg_path);
                let _ = fs::remove_file(&upg_path);
                match req {
                    Ok(r) => {
                        match execute_self_upgrade(
                            &rt_upg.cfg,
                            &r,
                            Duration::from_secs(UPGRADE_HEALTH_WINDOW_SEC),
                        ) {
                            Ok(true) => {
                                if is_service_managed(rt_upg.cfg.user_mode) {
                                    eprintln!("[cslite-agent] upgrade applied; exiting for service manager restart");
                                    request_stop();
                                } else {
                                    eprintln!("[cslite-agent] upgrade applied; exec-replacing standalone process");
                                    if let Err(e) = exec_replace_self(exe_before_swap.as_deref()) {
                                        eprintln!("[cslite-agent] execv failed ({e}); exiting");
                                        request_stop();
                                    }
                                }
                                break;
                            }
                            Ok(false) => {}
                            Err(e) => {
                                eprintln!("[cslite-agent] self-upgrade failed: {e}");
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("[cslite-agent] invalid upgrade.env removed: {e}");
                    }
                }
            }
        });

        while !should_stop() {
            let delay = self.next_poll_delay();
            sleep_interruptible(delay);
            if should_stop() {
                break;
            }
            let slots = self.available_slots();
            if slots == 0 {
                continue;
            }
            match self.poll_with_recovery(slots, true) {
                Ok(tasks) => {
                    if !tasks.is_empty() {
                        self.trigger_fast_poll();
                    }
                    let mut seen = HashSet::new();
                    for task in tasks {
                        let key = if !task.result_id.is_empty() {
                            task.result_id.clone()
                        } else {
                            task.execution_id.clone()
                        };
                        if !key.is_empty() && !seen.insert(key.clone()) {
                            continue;
                        }
                        if !self.mark_in_flight(&key) {
                            continue;
                        }
                        if tx.try_send(task).is_err() {
                            self.clear_in_flight(&key);
                        }
                    }
                }
                Err(e) => {
                    if !should_stop() {
                        eprintln!("[cslite-agent] poll commands failed: {e}");
                        if self.long_poll_ms() > 0 {
                            sleep_interruptible(Duration::from_secs(2));
                        }
                    }
                }
            }
        }

        drop(tx);
        let _ = hb_handle.join();
        let _ = upg_handle.join();
        for w in workers {
            let _ = w.join();
        }
        if should_self_uninstall() {
            self.handle_self_uninstall();
        }
        Ok(())
    }
}

fn sleep_interruptible(dur: Duration) {
    let start = Instant::now();
    while !should_stop() && start.elapsed() < dur {
        let remain = dur.saturating_sub(start.elapsed());
        thread::sleep(remain.min(Duration::from_millis(200)));
    }
}
