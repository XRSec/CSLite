use std::fs;
use std::time::Instant;

use crate::config::is_openwrt;
use crate::protocol::DeviceMetrics;

#[derive(Debug, Clone)]
pub struct PlatformInfo {
    pub platform: String,
    pub arch: String,
    pub os_version: String,
    pub hostname: String,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct CpuSample {
    pub total: u64,
    pub idle: u64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct NetSample {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
}

fn go_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        "arm" => "arm",
        "x86" => "386",
        other => other,
    }
}

fn read_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
        if rc == 0 {
            let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            let s = String::from_utf8_lossy(&buf[..end]).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    fs::read_to_string("/proc/sys/kernel/hostname")
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

fn parse_kv_release(raw: &str, keys: &[&str]) -> String {
    let mut vals: Vec<(&str, String)> = Vec::new();
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let v = v.trim().trim_matches('"').trim_matches('\'').trim().to_string();
            if !v.is_empty() {
                vals.push((k.trim(), v));
            }
        }
    }
    for want in keys {
        if let Some((_, v)) = vals.iter().find(|(k, _)| k == want) {
            return v.clone();
        }
    }
    String::new()
}

pub fn detect_platform() -> PlatformInfo {
    let hostname = read_hostname();
    let arch = go_arch().to_string();
    if cfg!(target_os = "macos") {
        return PlatformInfo {
            platform: "macos".to_string(),
            arch,
            os_version: "macOS".to_string(),
            hostname,
        };
    }

    let mut platform = "linux".to_string();
    let mut os_version = String::new();
    if is_openwrt() {
        platform = "openwrt".to_string();
        if let Ok(raw) = fs::read_to_string("/etc/openwrt_release") {
            os_version = parse_kv_release(&raw, &["DISTRIB_DESCRIPTION", "DISTRIB_RELEASE"]);
        }
    }
    if os_version.is_empty() {
        if let Ok(raw) = fs::read_to_string("/etc/os-release") {
            os_version = parse_kv_release(&raw, &["PRETTY_NAME", "VERSION_ID", "NAME"]);
        }
    }

    PlatformInfo {
        platform,
        arch,
        os_version,
        hostname,
    }
}

pub struct MetricsCollector {
    prev_cpu: Option<CpuSample>,
    prev_net: Option<(NetSample, Instant)>,
}

impl MetricsCollector {
    pub fn new() -> Self {
        let prev_cpu = fs::read_to_string("/proc/stat")
            .ok()
            .and_then(|s| parse_proc_stat(&s));
        let prev_net = fs::read_to_string("/proc/net/dev")
            .ok()
            .map(|s| (parse_proc_net_dev(&s), Instant::now()));
        Self { prev_cpu, prev_net }
    }

    pub fn collect(&mut self) -> DeviceMetrics {
        let mut m = DeviceMetrics::default();
        if let Ok(raw) = fs::read_to_string("/proc/stat") {
            if let Some(curr) = parse_proc_stat(&raw) {
                if let Some(prev) = self.prev_cpu {
                    m.cpu_usage = compute_cpu_usage(prev, curr);
                }
                self.prev_cpu = Some(curr);
            }
        }
        if let Ok(raw) = fs::read_to_string("/proc/net/dev") {
            let curr = parse_proc_net_dev(&raw);
            let now = Instant::now();
            if let Some((prev, prev_t)) = self.prev_net {
                let elapsed = now.duration_since(prev_t).as_secs_f64();
                let (rx, tx) = compute_net_rate(prev, curr, elapsed);
                m.network_in = rx;
                m.network_out = tx;
            }
            self.prev_net = Some((curr, now));
        }
        if let Ok(raw) = fs::read_to_string("/proc/meminfo") {
            let (used, total, pct) = parse_proc_meminfo(&raw);
            m.memory_used = used;
            m.memory_total = total;
            m.memory_percent = pct;
        }
        let (disk_pct, disk_total) = read_preferred_disk_usage();
        m.disk_usage = disk_pct;
        m.disk_total = disk_total;
        if let Ok(raw) = fs::read_to_string("/proc/loadavg") {
            m.load_avg = parse_proc_loadavg(&raw);
        }
        if let Ok(raw) = fs::read_to_string("/proc/uptime") {
            m.uptime = parse_proc_uptime(&raw);
        }
        m
    }
}

pub fn parse_proc_stat(content: &str) -> Option<CpuSample> {
    for line in content.lines() {
        let mut fields = line.split_whitespace();
        if fields.next() != Some("cpu") {
            continue;
        }
        let mut vals = [0u64; 8];
        let mut count = 0usize;
        for f in fields.take(8) {
            vals[count] = f.parse::<u64>().ok()?;
            count += 1;
        }
        if count < 4 {
            return None;
        }
        let total: u64 = vals[..count].iter().sum();
        let idle = vals[3] + if count > 4 { vals[4] } else { 0 };
        return Some(CpuSample { total, idle });
    }
    None
}

pub fn compute_cpu_usage(prev: CpuSample, curr: CpuSample) -> f64 {
    if curr.total <= prev.total {
        return 0.0;
    }
    let total_delta = curr.total - prev.total;
    let idle_delta = curr.idle.saturating_sub(prev.idle);
    if idle_delta >= total_delta {
        return 0.0;
    }
    let pct = (total_delta - idle_delta) as f64 / total_delta as f64 * 100.0;
    round2(pct.clamp(0.0, 100.0))
}

pub fn parse_proc_meminfo(content: &str) -> (u64, u64, f64) {
    let mut total = 0u64;
    let mut available = 0u64;
    let mut has_available = false;
    let mut free = 0u64;
    let mut buffers = 0u64;
    let mut cached = 0u64;
    let mut sreclaimable = 0u64;

    for line in content.lines() {
        let mut fields = line.split_whitespace();
        let Some(key) = fields.next() else { continue };
        let Some(val_str) = fields.next() else { continue };
        let Ok(val) = val_str.parse::<u64>() else { continue };
        match key {
            "MemTotal:" => total = val,
            "MemAvailable:" => {
                available = val;
                has_available = true;
            }
            "MemFree:" => free = val,
            "Buffers:" => buffers = val,
            "Cached:" => cached = val,
            "SReclaimable:" => sreclaimable = val,
            _ => {}
        }
    }
    if total == 0 {
        return (0, 0, 0.0);
    }
    if !has_available {
        available = free + buffers + cached + sreclaimable;
    }
    if available > total {
        available = total;
    }
    let used_kb = total - available;
    (
        used_kb / 1024,
        total / 1024,
        round2(used_kb as f64 / total as f64 * 100.0),
    )
}

pub fn parse_proc_net_dev(content: &str) -> NetSample {
    let mut sample = NetSample::default();
    for line in content.lines().skip(2) {
        let Some((iface, rest)) = line.split_once(':') else {
            continue;
        };
        let iface = iface.trim();
        if iface.is_empty() || iface == "lo" {
            continue;
        }
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if fields.len() < 9 {
            continue;
        }
        if let (Ok(rx), Ok(tx)) = (fields[0].parse::<u64>(), fields[8].parse::<u64>()) {
            sample.rx_bytes = sample.rx_bytes.saturating_add(rx);
            sample.tx_bytes = sample.tx_bytes.saturating_add(tx);
        }
    }
    sample
}

pub fn compute_net_rate(prev: NetSample, curr: NetSample, elapsed_sec: f64) -> (u64, u64) {
    if elapsed_sec <= 0.0 {
        return (0, 0);
    }
    let rx = curr.rx_bytes.saturating_sub(prev.rx_bytes) as f64 / elapsed_sec / 1024.0;
    let tx = curr.tx_bytes.saturating_sub(prev.tx_bytes) as f64 / elapsed_sec / 1024.0;
    (rx as u64, tx as u64)
}

pub fn parse_proc_loadavg(content: &str) -> String {
    let f: Vec<&str> = content.split_whitespace().take(3).collect();
    if f.len() < 3 {
        String::new()
    } else {
        format!("{} {} {}", f[0], f[1], f[2])
    }
}

pub fn parse_proc_uptime(content: &str) -> u64 {
    let first = content.split_whitespace().next().unwrap_or("0");
    first.parse::<f64>().map(|v| v.max(0.0) as u64).unwrap_or(0)
}

fn read_preferred_disk_usage() -> (f64, u64) {
    if std::path::Path::new("/overlay").is_dir() {
        let (pct, total) = read_disk_usage("/overlay");
        if total > 0 {
            return (pct, total);
        }
    }
    read_disk_usage("/")
}

fn read_disk_usage(path: &str) -> (f64, u64) {
    #[cfg(unix)]
    {
        let Ok(c_path) = std::ffi::CString::new(path) else {
            return (0.0, 0);
        };
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut st) };
        if rc != 0 || st.f_blocks == 0 {
            return (0.0, 0);
        }
        let bsize = if st.f_frsize > 0 { st.f_frsize as u64 } else { st.f_bsize as u64 };
        let total = (st.f_blocks as u64).saturating_mul(bsize);
        let free = (st.f_bfree as u64).saturating_mul(bsize);
        if total == 0 {
            return (0.0, 0);
        }
        let used = total.saturating_sub(free);
        return (
            round2(used as f64 / total as f64 * 100.0),
            total / (1024 * 1024),
        );
    }
    #[cfg(not(unix))]
    {
        (0.0, 0)
    }
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
