use std::fmt::Write as _;

use crate::json::{push_json_str, JsonValue};

pub const CODE_OK: i64 = 20000;
pub const CODE_DEVICE_NOT_FOUND: i64 = 40010;
pub const CODE_DEVICE_DELETED: i64 = 40014;
pub const CODE_INTERNAL_ERROR: i64 = 50001;

pub const STATUS_COMPLETED: &str = "completed";
pub const STATUS_FAILED: &str = "failed";
pub const STATUS_TIMEOUT: &str = "timeout";
pub const STATUS_CANCELLED: &str = "cancelled";

#[derive(Debug, Clone, Default)]
pub struct DeviceMetrics {
    pub cpu_usage: f64,
    pub memory_used: u64,
    pub memory_total: u64,
    pub memory_percent: f64,
    pub disk_usage: f64,
    pub disk_total: u64,
    pub network_in: u64,
    pub network_out: u64,
    pub load_avg: String,
    pub uptime: u64,
}

#[derive(Debug, Clone)]
pub struct RegisterRequest {
    pub name: String,
    pub platform: String,
    pub arch: String,
    pub os_version: String,
    pub hostname: String,
    pub version: String,
    pub device_id: String,
}

#[derive(Debug, Clone)]
pub struct RegisterResponse {
    pub agent_id: String,
    pub device_id: String,
    pub heartbeat_interval: u64,
    pub poll_interval: u64,
}

#[derive(Debug, Clone)]
pub struct HeartbeatRequest {
    pub agent_id: String,
    pub device_id: String,
    pub metrics: Option<DeviceMetrics>,
    pub version: String,
    pub os_version: String,
    pub hostname: String,
    pub timestamp: String,
}

#[derive(Debug, Clone)]
pub struct HeartbeatResponse {
    pub next_heartbeat: u64,
    pub poll_interval: u64,
}

#[derive(Debug, Clone)]
pub struct PollCommandsRequest {
    pub agent_id: String,
    pub limit: usize,
    pub wait_ms: u64,
    pub metrics: Option<DeviceMetrics>,
    pub version: String,
    pub os_version: String,
    pub hostname: String,
    pub timestamp: String,
}

#[derive(Debug, Clone)]
pub struct CommandTask {
    pub result_id: String,
    pub command_id: String,
    pub execution_id: String,
    pub content: String,
    pub timeout: u64,
    pub shell: String,
    pub env_vars: Vec<(String, String)>,
}

#[derive(Debug, Clone)]
pub struct PollCommandsResponse {
    pub commands: Vec<CommandTask>,
    pub poll_interval: u64,
    pub next_heartbeat: u64,
    pub long_poll_ms: u64,
}

#[derive(Debug, Clone)]
pub struct ResultRequest {
    pub result_id: String,
    pub execution_id: String,
    pub device_id: String,
    pub status: String,
    pub exit_code: i32,
    pub output: String,
    pub completed_at: String,
}

#[derive(Debug, Clone)]
pub struct UpgradeStatusRequest {
    pub agent_id: String,
    pub device_id: String,
    pub version: String,
    pub sha256: String,
    pub status: String,
    pub hash_verified: bool,
    pub reason: String,
}

fn push_kv_str(out: &mut String, first: &mut bool, key: &str, val: &str) {
    if !*first {
        out.push(',');
    }
    *first = false;
    push_json_str(out, key);
    out.push(':');
    push_json_str(out, val);
}

fn push_kv_opt_str(out: &mut String, first: &mut bool, key: &str, val: &str) {
    if !val.is_empty() {
        push_kv_str(out, first, key, val);
    }
}

fn push_kv_u64(out: &mut String, first: &mut bool, key: &str, val: u64) {
    if !*first {
        out.push(',');
    }
    *first = false;
    push_json_str(out, key);
    let _ = write!(out, ":{val}");
}

fn push_kv_i32(out: &mut String, first: &mut bool, key: &str, val: i32) {
    if !*first {
        out.push(',');
    }
    *first = false;
    push_json_str(out, key);
    let _ = write!(out, ":{val}");
}

fn push_kv_f64(out: &mut String, first: &mut bool, key: &str, val: f64) {
    if !*first {
        out.push(',');
    }
    *first = false;
    push_json_str(out, key);
    let clean = if val.is_finite() { val } else { 0.0 };
    let _ = write!(out, ":{clean:.2}");
}

fn push_metrics(out: &mut String, first: &mut bool, m: &DeviceMetrics) {
    if !*first {
        out.push(',');
    }
    *first = false;
    out.push_str("\"metrics\":{");
    let mut mf = true;
    push_kv_f64(out, &mut mf, "cpu_usage", m.cpu_usage);
    push_kv_u64(out, &mut mf, "memory_used", m.memory_used);
    if m.memory_total > 0 {
        push_kv_u64(out, &mut mf, "memory_total", m.memory_total);
    }
    if m.memory_percent > 0.0 {
        push_kv_f64(out, &mut mf, "memory_percent", m.memory_percent);
    }
    push_kv_f64(out, &mut mf, "disk_usage", m.disk_usage);
    if m.disk_total > 0 {
        push_kv_u64(out, &mut mf, "disk_total", m.disk_total);
    }
    push_kv_u64(out, &mut mf, "network_in", m.network_in);
    push_kv_u64(out, &mut mf, "network_out", m.network_out);
    if !m.load_avg.is_empty() {
        push_kv_str(out, &mut mf, "load_avg", &m.load_avg);
    }
    if m.uptime > 0 {
        push_kv_u64(out, &mut mf, "uptime", m.uptime);
    }
    out.push('}');
}

impl RegisterRequest {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(256);
        out.push('{');
        let mut f = true;
        push_kv_str(&mut out, &mut f, "name", &self.name);
        push_kv_str(&mut out, &mut f, "platform", &self.platform);
        push_kv_opt_str(&mut out, &mut f, "arch", &self.arch);
        push_kv_opt_str(&mut out, &mut f, "os_version", &self.os_version);
        push_kv_opt_str(&mut out, &mut f, "hostname", &self.hostname);
        push_kv_str(&mut out, &mut f, "version", &self.version);
        push_kv_opt_str(&mut out, &mut f, "device_id", &self.device_id);
        out.push('}');
        out
    }
}

impl HeartbeatRequest {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(384);
        out.push('{');
        let mut f = true;
        push_kv_str(&mut out, &mut f, "agent_id", &self.agent_id);
        push_kv_opt_str(&mut out, &mut f, "device_id", &self.device_id);
        if let Some(m) = &self.metrics {
            push_metrics(&mut out, &mut f, m);
        }
        push_kv_opt_str(&mut out, &mut f, "version", &self.version);
        push_kv_opt_str(&mut out, &mut f, "os_version", &self.os_version);
        push_kv_opt_str(&mut out, &mut f, "hostname", &self.hostname);
        push_kv_opt_str(&mut out, &mut f, "timestamp", &self.timestamp);
        out.push('}');
        out
    }
}

impl PollCommandsRequest {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(256);
        out.push('{');
        let mut f = true;
        push_kv_str(&mut out, &mut f, "agent_id", &self.agent_id);
        if self.limit > 0 {
            push_kv_u64(&mut out, &mut f, "limit", self.limit as u64);
        }
        if self.wait_ms > 0 {
            push_kv_u64(&mut out, &mut f, "wait_ms", self.wait_ms);
        }
        if let Some(m) = &self.metrics {
            push_metrics(&mut out, &mut f, m);
        }
        push_kv_opt_str(&mut out, &mut f, "version", &self.version);
        push_kv_opt_str(&mut out, &mut f, "os_version", &self.os_version);
        push_kv_opt_str(&mut out, &mut f, "hostname", &self.hostname);
        push_kv_opt_str(&mut out, &mut f, "timestamp", &self.timestamp);
        out.push('}');
        out
    }
}

impl ResultRequest {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(256 + self.output.len());
        out.push('{');
        let mut f = true;
        push_kv_opt_str(&mut out, &mut f, "result_id", &self.result_id);
        push_kv_str(&mut out, &mut f, "execution_id", &self.execution_id);
        push_kv_str(&mut out, &mut f, "device_id", &self.device_id);
        push_kv_str(&mut out, &mut f, "status", &self.status);
        push_kv_i32(&mut out, &mut f, "exit_code", self.exit_code);
        push_kv_opt_str(&mut out, &mut f, "output", &self.output);
        push_kv_opt_str(&mut out, &mut f, "completed_at", &self.completed_at);
        out.push('}');
        out
    }
}

impl UpgradeStatusRequest {
    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(256 + self.reason.len());
        out.push('{');
        let mut f = true;
        push_kv_opt_str(&mut out, &mut f, "agent_id", &self.agent_id);
        push_kv_opt_str(&mut out, &mut f, "device_id", &self.device_id);
        push_kv_str(&mut out, &mut f, "version", &self.version);
        push_kv_opt_str(&mut out, &mut f, "sha256", &self.sha256);
        push_kv_str(&mut out, &mut f, "status", &self.status);
        if !f {
            out.push(',');
        }
        out.push_str(if self.hash_verified {
            "\"hash_verified\":true"
        } else {
            "\"hash_verified\":false"
        });
        push_kv_opt_str(&mut out, &mut f, "reason", &self.reason);
        out.push('}');
        out
    }
}

pub fn decode_register(data: &JsonValue) -> RegisterResponse {
    RegisterResponse {
        agent_id: data.get("agent_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        device_id: data.get("device_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        heartbeat_interval: data.get("heartbeat_interval").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
        poll_interval: data.get("poll_interval").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
    }
}

pub fn decode_heartbeat(data: &JsonValue) -> HeartbeatResponse {
    HeartbeatResponse {
        next_heartbeat: data.get("next_heartbeat").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
        poll_interval: data.get("poll_interval").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
    }
}

pub fn decode_poll_commands(data: &JsonValue) -> PollCommandsResponse {
    let mut commands = Vec::new();
    if let Some(arr) = data.get("commands").and_then(|v| v.as_arr()) {
        for item in arr {
            let mut env_vars = Vec::new();
            if let Some(entries) = item.get("env_vars").and_then(|v| v.as_obj()) {
                for (k, v) in entries {
                    if let Some(vs) = v.as_str() {
                        env_vars.push((k.clone(), vs.to_string()));
                    }
                }
            }
            commands.push(CommandTask {
                result_id: item.get("result_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                command_id: item.get("command_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                execution_id: item.get("execution_id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                content: item.get("content").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                timeout: item.get("timeout").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
                shell: item.get("shell").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                env_vars,
            });
        }
    }
    PollCommandsResponse {
        commands,
        poll_interval: data.get("poll_interval").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
        next_heartbeat: data.get("next_heartbeat").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
        long_poll_ms: data.get("long_poll_ms").and_then(|v| v.as_i64()).unwrap_or(0).max(0) as u64,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json::parse_json;

    #[test]
    fn poll_request_serializes_wait_ms_only_when_nonzero() {
        let mut req = PollCommandsRequest {
            agent_id: "agent_1".into(),
            limit: 4,
            wait_ms: 0,
            metrics: None,
            version: String::new(),
            os_version: String::new(),
            hostname: String::new(),
            timestamp: String::new(),
        };
        assert!(!req.to_json().contains("wait_ms"));
        req.wait_ms = 20_000;
        assert!(req.to_json().contains("\"wait_ms\":20000"));
    }

    #[test]
    fn decode_poll_commands_reads_long_poll_ms() {
        let val = parse_json(r#"{"commands":[],"poll_interval":5,"next_heartbeat":60,"long_poll_ms":20000}"#).unwrap();
        let resp = decode_poll_commands(&val);
        assert_eq!(resp.poll_interval, 5);
        assert_eq!(resp.next_heartbeat, 60);
        assert_eq!(resp.long_poll_ms, 20_000);
    }
}
