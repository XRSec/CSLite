use std::fmt;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::json::{parse_json, JsonValue};
use crate::protocol::{
    decode_heartbeat, decode_poll_commands, decode_register, HeartbeatRequest, HeartbeatResponse,
    PollCommandsRequest, PollCommandsResponse, RegisterRequest, RegisterResponse, ResultRequest,
    UpgradeStatusRequest, CODE_DEVICE_DELETED, CODE_DEVICE_NOT_FOUND, CODE_INTERNAL_ERROR, CODE_OK,
};

const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES: usize = 64 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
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

    pub fn is_device_deleted(&self) -> bool {
        self.code == CODE_DEVICE_DELETED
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
    let rest = if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else if trimmed.starts_with("https://") {
        return Err("https:// is not supported (no-tls client); use http://".into());
    } else {
        return Err(format!("unsupported server URL scheme in {trimmed:?}: expected http://"));
    };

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
    Ok(format!("http://{host}{api_path}"))
}

#[derive(Debug, Clone)]
struct ParsedHttpUrl {
    host: String,
    port: u16,
    host_header: String,
    path_and_query: String,
}

fn parse_http_url(raw: &str) -> Result<ParsedHttpUrl, String> {
    let trimmed = raw.trim();
    let rest = if let Some(r) = trimmed.strip_prefix("http://") {
        r
    } else if trimmed.starts_with("https://") {
        return Err("https:// is not supported (no-tls client); use http://".into());
    } else {
        return Err(format!("unsupported URL scheme in {trimmed:?}"));
    };

    let rest = rest.split('#').next().unwrap_or(rest);
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => match rest.find('?') {
            Some(qidx) => (&rest[..qidx], rest),
            None => (rest, "/"),
        },
    };
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    if authority.is_empty() {
        return Err("URL missing host".into());
    }

    let (host, port) = if let Some(after_open) = authority.strip_prefix('[') {
        let close = after_open
            .find(']')
            .ok_or_else(|| "invalid IPv6 host in URL".to_string())?;
        let h = &after_open[..close];
        let rem = &after_open[close + 1..];
        let p = if let Some(port_s) = rem.strip_prefix(':') {
            port_s.parse::<u16>().map_err(|_| "invalid URL port".to_string())?
        } else {
            80
        };
        (h.to_string(), p)
    } else if let Some((h, port_s)) = authority.rsplit_once(':') {
        let p = port_s.parse::<u16>().map_err(|_| "invalid URL port".to_string())?;
        (h.to_string(), p)
    } else {
        (authority.to_string(), 80)
    };

    let host_hdr_base = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.clone()
    };
    let host_header = if port == 80 {
        host_hdr_base
    } else {
        format!("{host_hdr_base}:{port}")
    };
    let path_q = if path_and_query.starts_with('/') {
        path_and_query.to_string()
    } else {
        format!("/{path_and_query}")
    };

    Ok(ParsedHttpUrl {
        host,
        port,
        host_header,
        path_and_query: path_q,
    })
}

fn resolve_redirect_url(base: &ParsedHttpUrl, location: &str) -> Result<String, String> {
    let loc = location.trim();
    if loc.starts_with("http://") {
        return Ok(loc.to_string());
    }
    if loc.starts_with("https://") {
        return Err("redirected to https:// which is not supported (no-tls client)".into());
    }
    if let Some(after_slashes) = loc.strip_prefix("//") {
        return Ok(format!("http://{after_slashes}"));
    }
    let origin = format!("http://{}", base.host_header);
    if loc.starts_with('/') {
        Ok(format!("{origin}{loc}"))
    } else {
        let base_path = base.path_and_query.split('?').next().unwrap_or("/");
        let dir = match base_path.rfind('/') {
            Some(idx) => &base_path[..=idx],
            None => "/",
        };
        Ok(format!("{origin}{dir}{loc}"))
    }
}

fn connect_http(
    parsed: &ParsedHttpUrl,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<TcpStream, String> {
    let addr_str = if parsed.host.contains(':') {
        format!("[{}]:{}", parsed.host, parsed.port)
    } else {
        format!("{}:{}", parsed.host, parsed.port)
    };
    let addrs: Vec<_> = addr_str
        .to_socket_addrs()
        .map_err(|e| format!("resolve {addr_str}: {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("resolve {addr_str}: no addresses"));
    }
    let mut last_err = String::new();
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, connect_timeout) {
            Ok(stream) => {
                let _ = stream.set_read_timeout(Some(io_timeout));
                let _ = stream.set_write_timeout(Some(io_timeout));
                return Ok(stream);
            }
            Err(e) => {
                last_err = e.to_string();
            }
        }
    }
    Err(format!("connect {addr_str}: {last_err}"))
}

struct HttpRawResponse {
    status: u16,
    location: Option<String>,
    content_length: Option<usize>,
    chunked: bool,
    reader: BufReader<TcpStream>,
}

fn send_http_request(
    url: &str,
    method: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<HttpRawResponse, String> {
    let mut cur_url = url.to_string();
    let initial_host = parse_http_url(&cur_url)?.host_header;

    for hop in 0..=MAX_REDIRECTS {
        let parsed = parse_http_url(&cur_url)?;
        let same_host = parsed.host_header.eq_ignore_ascii_case(&initial_host);
        let mut stream = connect_http(&parsed, connect_timeout, io_timeout)?;

        let mut req_buf = String::with_capacity(512);
        req_buf.push_str(&format!(
            "{method} {} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
            parsed.path_and_query, parsed.host_header
        ));
        for &(k, v) in headers {
            if v.is_empty() {
                continue;
            }
            if !same_host && k.eq_ignore_ascii_case("x-api-key") {
                continue;
            }
            req_buf.push_str(&format!("{k}: {v}\r\n"));
        }
        if let Some(b) = body {
            req_buf.push_str(&format!("Content-Length: {}\r\n", b.len()));
        }
        req_buf.push_str("\r\n");

        stream
            .write_all(req_buf.as_bytes())
            .map_err(|e| format!("write headers: {e}"))?;
        if let Some(b) = body {
            stream.write_all(b).map_err(|e| format!("write body: {e}"))?;
        }
        let _ = stream.flush();

        let mut reader = BufReader::new(stream);
        let mut status_line = String::new();
        let n = reader
            .read_line(&mut status_line)
            .map_err(|e| format!("read status: {e}"))?;
        if n == 0 {
            return Err("empty HTTP response".into());
        }
        let status = status_line
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u16>().ok())
            .ok_or_else(|| format!("invalid HTTP status line: {}", status_line.trim()))?;

        let mut location = None;
        let mut content_length = None;
        let mut chunked = false;
        loop {
            let mut line = String::new();
            let rn = reader
                .read_line(&mut line)
                .map_err(|e| format!("read header: {e}"))?;
            if rn == 0 {
                break;
            }
            let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                let kl = k.trim().to_ascii_lowercase();
                let vt = v.trim();
                match kl.as_str() {
                    "location" => location = Some(vt.to_string()),
                    "content-length" => content_length = vt.parse::<usize>().ok(),
                    "transfer-encoding" => {
                        if vt.to_ascii_lowercase().contains("chunked") {
                            chunked = true;
                        }
                    }
                    _ => {}
                }
            }
        }

        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            if let Some(loc) = location {
                if hop >= MAX_REDIRECTS {
                    return Err("too many HTTP redirects".into());
                }
                cur_url = resolve_redirect_url(&parsed, &loc)?;
                continue;
            }
        }

        return Ok(HttpRawResponse {
            status,
            location,
            content_length,
            chunked,
            reader,
        });
    }

    Err("too many HTTP redirects".into())
}

fn copy_http_body<W: Write>(resp: &mut HttpRawResponse, out: &mut W, limit: usize) -> Result<usize, String> {
    let mut total = 0usize;
    if resp.chunked {
        loop {
            let mut sz_line = String::new();
            let n = resp
                .reader
                .read_line(&mut sz_line)
                .map_err(|e| format!("read chunk size: {e}"))?;
            if n == 0 {
                break;
            }
            let hex_part = sz_line.trim().split(';').next().unwrap_or("").trim();
            if hex_part.is_empty() {
                continue;
            }
            let chunk_len = usize::from_str_radix(hex_part, 16)
                .map_err(|_| format!("invalid chunk size: {hex_part:?}"))?;
            if chunk_len == 0 {
                break;
            }
            let mut rem = chunk_len;
            let mut buf = [0u8; 8192];
            while rem > 0 {
                let to_read = rem.min(buf.len());
                resp.reader
                    .read_exact(&mut buf[..to_read])
                    .map_err(|e| format!("read chunk data: {e}"))?;
                let allowed = to_read.min(limit.saturating_sub(total));
                if allowed > 0 {
                    out.write_all(&buf[..allowed])
                        .map_err(|e| format!("write body: {e}"))?;
                    total += allowed;
                }
                rem -= to_read;
            }
            let mut crlf = [0u8; 2];
            let _ = resp.reader.read_exact(&mut crlf);
        }
        return Ok(total);
    }

    if let Some(cl) = resp.content_length {
        let mut rem = cl.min(limit);
        let mut buf = [0u8; 8192];
        while rem > 0 {
            let to_read = rem.min(buf.len());
            let n = resp
                .reader
                .read(&mut buf[..to_read])
                .map_err(|e| format!("read body: {e}"))?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n])
                .map_err(|e| format!("write body: {e}"))?;
            total += n;
            rem -= n;
        }
        return Ok(total);
    }

    let mut buf = [0u8; 8192];
    loop {
        let n = resp
            .reader
            .read(&mut buf)
            .map_err(|e| format!("read body: {e}"))?;
        if n == 0 {
            break;
        }
        let allowed = n.min(limit.saturating_sub(total));
        if allowed > 0 {
            out.write_all(&buf[..allowed])
                .map_err(|e| format!("write body: {e}"))?;
            total += allowed;
        }
        if total >= limit {
            break;
        }
    }
    Ok(total)
}

fn read_body_string(resp: &mut HttpRawResponse, limit: usize) -> Result<String, String> {
    let mut buf = Vec::new();
    copy_http_body(resp, &mut buf, limit)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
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
        Ok(Self {
            base_url,
            api_key: key.to_string(),
            user_agent: ua,
            referer: ref_hdr,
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
        let read_timeout = Duration::from_millis(req.wait_ms.saturating_add(15_000))
            .max(Duration::from_secs(30));
        let data = self.do_json_with_timeout(
            "POST",
            "/agent/commands",
            Some(&req.to_json()),
            read_timeout,
        )?;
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
        self.do_json_with_timeout(method, path, body, Duration::from_secs(30))
    }

    fn do_json_with_timeout(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        read_timeout: Duration,
    ) -> Result<JsonValue, ApiError> {
        let url = format!("{}{}", self.base_url, path);
        let mut hdrs = vec![
            ("X-API-Key", self.api_key.as_str()),
            ("User-Agent", self.user_agent.as_str()),
            ("Accept", "application/json"),
        ];
        if !self.referer.is_empty() {
            hdrs.push(("Referer", self.referer.as_str()));
        }
        if body.is_some() {
            hdrs.push(("Content-Type", "application/json"));
        }

        let mut resp = send_http_request(
            &url,
            method,
            &hdrs,
            body.map(|b| b.as_bytes()),
            Duration::from_secs(10),
            read_timeout,
        )
        .map_err(|msg| ApiError {
            http_status: 0,
            code: 0,
            message: msg,
        })?;
        let status = resp.status;
        let _ = &resp.location;
        let raw = read_body_string(&mut resp, MAX_RESPONSE_BYTES).map_err(|msg| ApiError {
            http_status: status,
            code: 0,
            message: msg,
        })?;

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

/// Downloads a binary URL directly to `dest` atomically (used by cslite-daemon upgrades).
pub fn download_file(
    url: &str,
    dest: &Path,
    user_agent: &str,
    api_key: Option<&str>,
) -> Result<u64, String> {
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

    let mut hdrs = vec![("User-Agent", user_agent), ("Accept", "*/*")];
    if let Some(k) = api_key {
        if !k.trim().is_empty() {
            hdrs.push(("X-API-Key", k.trim()));
        }
    }

    let mut last_err = String::new();
    let mut resp_opt = None;
    for attempt in 0..2 {
        match send_http_request(
            url,
            "GET",
            &hdrs,
            None,
            Duration::from_secs(20),
            Duration::from_secs(120),
        ) {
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
    let mut resp = resp_opt.ok_or(last_err)?;
    let status = resp.status;
    if !(200..300).contains(&status) {
        return Err(format!("download {url}: HTTP {status}"));
    }

    let mut out = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| format!("create {}: {e}", tmp.display()))?;

    let bytes = copy_http_body(&mut resp, &mut out, MAX_DOWNLOAD_BYTES)
        .and_then(|n| out.sync_all().map(|()| n as u64).map_err(|e| format!("sync {}: {e}", tmp.display())))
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
    let mut resp = send_http_request(
        url,
        "GET",
        &[("User-Agent", user_agent), ("Accept", "*/*")],
        None,
        Duration::from_secs(6),
        Duration::from_secs(15),
    )
    .map_err(|e| format!("fetch {url}: {e}"))?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("fetch {url}: HTTP {}", resp.status));
    }
    read_body_string(&mut resp, max_bytes)
}
