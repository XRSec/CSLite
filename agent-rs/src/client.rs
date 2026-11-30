use std::fmt;
use std::fs;
use std::io::Read as _;
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::json::{parse_json, JsonValue};
use crate::protocol::{
    decode_heartbeat, decode_poll_commands, decode_register, HeartbeatRequest, HeartbeatResponse,
    PollCommandsRequest, PollCommandsResponse, RegisterRequest, RegisterResponse, ResultRequest,
    UpgradeStatusRequest, CODE_DEVICE_NOT_FOUND, CODE_INTERNAL_ERROR, CODE_OK,
};

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const RESULT_BACKOFFS_MS: [u64; 4] = [500, 1000, 2000, 4000];

#[derive(Debug, Clone)]
pub struct ApiError {
    pub http_status: u16,
    pub code: i64,
    pub message: String,
}

impl ApiError {
    pub fn is_device_not_found(&self) -> bool {
        self.code == CODE_DEVICE_NOT_FOUND
    }

    pub fn is_retryable(&self) -> bool {
        if self.http_status == 429 || self.http_status >= 500 || self.http_status == 0 {
            return self.code == 0 || self.code == CODE_INTERNAL_ERROR;
        }
        false
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.code != 0 {
            write!(f, "api error (http={} code={}): {}", self.http_status, self.code, self.message)
        } else {
            write!(f, "http error ({}): {}", self.http_status, self.message)
        }
    }
}

#[derive(Clone)]
pub struct Client {
    base_url: String,
    api_key: String,
    user_agent: String,
    referer: String,
    agent: ureq::Agent,
}

pub fn default_user_agent(version: &str) -> String {
    let v = version.trim();
    if v.is_empty() {
        "CSLite-Agent/1.0".to_string()
    } else {
        format!("CSLite-Agent/{v}")
    }
}

pub fn default_referer(normalized_base: &str) -> String {
    let base = normalized_base.trim().trim_end_matches('/');
    let base = base.strip_suffix("/api").unwrap_or(base);
    if base.is_empty() {
        String::new()
    } else {
        format!("{base}/agent/telemetry")
    }
}

pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("server URL is empty".into());
    }
    let (scheme, rest) = if let Some(r) = trimmed.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = trimmed.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err(format!("unsupported server URL scheme in {trimmed:?}: expected http:// or https://"));
    };

    #[cfg(not(feature = "tls"))]
    if scheme == "https" {
        return Err("this binary was built without TLS (no-tls); use http:// or the TLS build".into());
    }

    let without_frag = rest.split('#').next().unwrap_or(rest);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let (host, raw_path) = match without_query.find('/') {
        Some(idx) => (&without_query[..idx], &without_query[idx..]),
        None => (without_query, ""),
    };
    if host.is_empty() {
        return Err("server URL missing host".into());
    }
    let p = raw_path.trim_end_matches('/');
    let api_path = if p == "/api" || p.ends_with("/api") {
        p.to_string()
    } else {
        format!("{p}/api")
    };
    Ok(format!("{scheme}://{host}{api_path}"))
}

impl Client {
    pub fn new(server_url: &str, api_key: &str, user_agent: &str, referer: &str) -> Result<Self, String> {
        let base_url = normalize_server_url(server_url)?;
        let key = api_key.trim();
        if key.is_empty() {
            return Err("api_key is required".into());
        }
        let ua = if user_agent.trim().is_empty() {
            default_user_agent(crate::config::DEFAULT_VERSION)
        } else {
            user_agent.trim().to_string()
        };
        let ref_hdr = if referer.trim().is_empty() {
            default_referer(&base_url)
        } else {
            referer.trim().to_string()
        };
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(10))
            .timeout_read(Duration::from_secs(30))
            .timeout_write(Duration::from_secs(30))
            .build();
        Ok(Self {
            base_url,
            api_key: key.to_string(),
            user_agent: ua,
            referer: ref_hdr,
            agent,
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn register(&self, req: &RegisterRequest) -> Result<RegisterResponse, ApiError> {
        let data = self.do_json("POST", "/agent/register", Some(&req.to_json()))?;
        Ok(decode_register(&data))
    }

    pub fn heartbeat(&self, req: &HeartbeatRequest) -> Result<HeartbeatResponse, ApiError> {
        let data = self.do_json("POST", "/agent/heartbeat", Some(&req.to_json()))?;
        Ok(decode_heartbeat(&data))
    }

    pub fn poll_commands_with_status(
        &self,
        req: &PollCommandsRequest,
    ) -> Result<PollCommandsResponse, ApiError> {
        let data = self.do_json("POST", "/agent/commands", Some(&req.to_json()))?;
        Ok(decode_poll_commands(&data))
    }

    pub fn report_result(&self, req: &ResultRequest) -> Result<(), ApiError> {
        let payload = req.to_json();
        let mut last_err = None;
        for attempt in 0..=RESULT_BACKOFFS_MS.len() {
            match self.do_json("POST", "/agent/result", Some(&payload)) {
                Ok(_) => return Ok(()),
                Err(e) => {
                    let retryable = e.is_retryable();
                    last_err = Some(e);
                    if !retryable || attempt >= RESULT_BACKOFFS_MS.len() {
                        break;
                    }
                    thread::sleep(Duration::from_millis(RESULT_BACKOFFS_MS[attempt]));
                }
            }
        }
        Err(last_err.unwrap_or(ApiError {
            http_status: 0,
            code: 0,
            message: "report result failed".into(),
        }))
    }

    pub fn report_upgrade_status(&self, req: &UpgradeStatusRequest) -> Result<(), ApiError> {
        let payload = req.to_json();
        self.do_json("POST", "/agent/upgrade-status", Some(&payload))?;
        Ok(())
    }

    fn do_json(&self, method: &str, path: &str, body: Option<&str>) -> Result<JsonValue, ApiError> {
        let url = format!("{}{}", self.base_url, path);
        let mut req = self
            .agent
            .request(method, &url)
            .set("X-API-Key", &self.api_key)
            .set("User-Agent", &self.user_agent)
            .set("Accept", "application/json");
        if !self.referer.is_empty() {
            req = req.set("Referer", &self.referer);
        }
        if body.is_some() {
            req = req.set("Content-Type", "application/json");
        }

        let resp_res = match body {
            Some(b) => req.send_string(b),
            None => req.call(),
        };

        let (status, raw) = match resp_res {
            Ok(r) => {
                let s = r.status();
                let txt = read_bounded(r, MAX_RESPONSE_BYTES).map_err(|msg| ApiError {
                    http_status: s,
                    code: 0,
                    message: msg,
                })?;
                (s, txt)
            }
            Err(ureq::Error::Status(s, r)) => {
                let txt = read_bounded(r, MAX_RESPONSE_BYTES).unwrap_or_default();
                (s, txt)
            }
            Err(ureq::Error::Transport(t)) => {
                return Err(ApiError {
                    http_status: 0,
                    code: 0,
                    message: t.to_string(),
                });
            }
        };

        if let Ok(env) = parse_json(&raw) {
            let code = env.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
            let msg = env.get("message").and_then(|v| v.as_str()).unwrap_or("");
            if code != 0 || !msg.is_empty() {
                if code != CODE_OK {
                    return Err(ApiError {
                        http_status: status,
                        code,
                        message: msg.to_string(),
                    });
                }
                if let Some(data) = env.get("data") {
                    if !data.is_null() {
                        return Ok(data.clone());
                    }
                }
                return Ok(JsonValue::Null);
            }
        }

        if !(200..300).contains(&status) {
            let msg = if raw.trim().is_empty() {
                format!("HTTP {status}")
            } else {
                raw.trim().to_string()
            };
            return Err(ApiError {
                http_status: status,
                code: 0,
                message: msg,
            });
        }

        Err(ApiError {
            http_status: status,
            code: 0,
            message: format!("unexpected response from {path}"),
        })
    }
}

fn read_bounded(resp: ureq::Response, limit: usize) -> Result<String, String> {
    let mut buf = Vec::new();
    let mut reader = resp.into_reader().take((limit + 1) as u64);
    reader.read_to_end(&mut buf).map_err(|e| format!("read response: {e}"))?;
    if buf.len() > limit {
        buf.truncate(limit);
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Downloads a binary URL directly to `dest` atomically (used by cslite-daemon upgrades).
pub fn download_file(url: &str, dest: &Path, user_agent: &str) -> Result<u64, String> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    let tmp = dest.with_extension(format!("dl.{}", std::process::id()));
    if let Some(local_src) = url.strip_prefix("file://") {
        let bytes = fs::copy(local_src, &tmp).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("copy {local_src}: {e}")
        })?;
        if bytes == 0 {
            let _ = fs::remove_file(&tmp);
            return Err("downloaded file is empty".into());
        }
        fs::rename(&tmp, dest).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("rename {}: {e}", dest.display())
        })?;
        return Ok(bytes);
    }
    #[cfg(not(feature = "tls"))]
    if url.starts_with("https://") {
        return Err("cannot download https:// URL with no-tls build".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(120))
        .build();
    let mut last_err = String::new();
    let mut resp_opt = None;
    for attempt in 0..2 {
        match agent.get(url).set("User-Agent", user_agent).call() {
            Ok(r) => {
                resp_opt = Some(r);
                break;
            }
            Err(e) => {
                last_err = format!("download {url}: {e}");
                if attempt == 0 {
                    thread::sleep(Duration::from_secs(1));
                }
            }
        }
    }
    let resp = resp_opt.ok_or(last_err)?;
    let status = resp.status();
    if !(200..300).contains(&status) {
        return Err(format!("download {url}: HTTP {status}"));
    }
    let mut reader = resp.into_reader().take(64 * 1024 * 1024);
    let mut out = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("create {}: {e}", tmp.display()))?;
    let bytes = std::io::copy(&mut reader, &mut out)
        .and_then(|n| out.sync_all().map(|()| n))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!("write {}: {e}", tmp.display())
        })?;
    drop(out);
    if bytes == 0 {
        let _ = fs::remove_file(&tmp);
        return Err("downloaded file is empty".into());
    }
    fs::rename(&tmp, dest).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {}: {e}", dest.display())
    })?;
    Ok(bytes)
}

/// Fetches a small UTF-8 text resource (such as `SHA256SUMS.txt`).
pub fn fetch_text(url: &str, user_agent: &str, max_bytes: usize) -> Result<String, String> {
    if let Some(local_src) = url.strip_prefix("file://") {
        let raw = fs::read(local_src).map_err(|e| format!("read {local_src}: {e}"))?;
        let slice = if raw.len() > max_bytes {
            &raw[..max_bytes]
        } else {
            &raw
        };
        return Ok(String::from_utf8_lossy(slice).into_owned());
    }
    #[cfg(not(feature = "tls"))]
    if url.starts_with("https://") {
        return Err("cannot fetch https:// URL with no-tls build".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(6))
        .timeout_read(Duration::from_secs(15))
        .build();
    let resp = agent
        .get(url)
        .set("User-Agent", user_agent)
        .call()
        .map_err(|e| format!("fetch {url}: {e}"))?;
    let status = resp.status();
    if !(200..300).contains(&status) {
        return Err(format!("fetch {url}: HTTP {status}"));
    }
    read_bounded(resp, max_bytes)
}
