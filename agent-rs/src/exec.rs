use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{STATUS_CANCELLED, STATUS_COMPLETED, STATUS_FAILED, STATUS_TIMEOUT};

pub const DEFAULT_TIMEOUT_SEC: u64 = 600;
pub const MAX_OUTPUT_BYTES: usize = 200 * 1024;
const BUFFER_CAP_BYTES: usize = 256 * 1024;
const TRUNC_SUFFIX: &str = "\n... (truncated)";

#[derive(Debug, Clone)]
pub struct ExecResult {
    pub status: String,
    pub exit_code: i32,
    pub output: String,
}

fn command_exists(name: &str) -> bool {
    if name.contains('/') {
        return Path::new(name).is_file();
    }
    if let Ok(path) = std::env::var("PATH") {
        for dir in path.split(':') {
            if dir.is_empty() {
                continue;
            }
            if Path::new(dir).join(name).is_file() {
                return true;
            }
        }
    }
    false
}

pub fn resolve_unix_shell(shell: &str) -> Result<&'static str, String> {
    match shell.trim() {
        "" | "sh" | "/bin/sh" => {
            if command_exists("/bin/sh") {
                Ok("/bin/sh")
            } else if command_exists("sh") {
                Ok("sh")
            } else {
                Err("sh not found".into())
            }
        }
        "ash" | "/bin/ash" => {
            if command_exists("/bin/ash") {
                Ok("/bin/ash")
            } else if command_exists("/bin/sh") {
                Ok("/bin/sh")
            } else {
                Err("ash/sh not found".into())
            }
        }
        "bash" | "/bin/bash" | "/usr/bin/bash" => {
            if command_exists("/bin/bash") {
                Ok("/bin/bash")
            } else if command_exists("/usr/bin/bash") {
                Ok("/usr/bin/bash")
            } else if command_exists("bash") {
                Ok("bash")
            } else {
                Err("bash not found".into())
            }
        }
        "zsh" | "/bin/zsh" | "/usr/bin/zsh" => {
            if command_exists("/bin/zsh") {
                Ok("/bin/zsh")
            } else if command_exists("zsh") {
                Ok("zsh")
            } else {
                Err("zsh not found".into())
            }
        }
        other => Err(format!("unsupported shell {other:?}")),
    }
}

struct CappedBuf {
    data: Vec<u8>,
    limit: usize,
    overflowed: bool,
}

impl CappedBuf {
    fn new(limit: usize) -> Self {
        Self {
            data: Vec::new(),
            limit,
            overflowed: false,
        }
    }

    fn push_slice(&mut self, bytes: &[u8]) {
        if self.data.len() >= self.limit {
            self.overflowed = true;
            return;
        }
        let remain = self.limit - self.data.len();
        if bytes.len() > remain {
            self.data.extend_from_slice(&bytes[..remain]);
            self.overflowed = true;
        } else {
            self.data.extend_from_slice(bytes);
        }
    }
}

pub fn sanitize_and_truncate(raw: &str, max_bytes: usize) -> String {
    let trimmed = raw.trim_end_matches([' ', '\t', '\r', '\n']);
    if max_bytes == 0 || trimmed.len() <= max_bytes {
        return trimmed.to_string();
    }
    if max_bytes <= TRUNC_SUFFIX.len() {
        let mut cut = max_bytes;
        while cut > 0 && !trimmed.is_char_boundary(cut) {
            cut -= 1;
        }
        return trimmed[..cut].to_string();
    }
    let mut cut = max_bytes - TRUNC_SUFFIX.len();
    while cut > 0 && !trimmed.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}{}", &trimmed[..cut], TRUNC_SUFFIX)
}

fn drain_pipe(mut reader: impl std::io::Read + Send + 'static, buf: Arc<Mutex<CappedBuf>>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Ok(mut guard) = buf.lock() {
                        guard.push_slice(&chunk[..n]);
                    }
                }
            }
        }
    })
}

pub fn execute_command(
    content: &str,
    timeout_sec: u64,
    shell: &str,
    env_vars: &[(String, String)],
    should_stop: &dyn Fn() -> bool,
) -> ExecResult {
    if content.trim().is_empty() {
        return ExecResult {
            status: STATUS_FAILED.into(),
            exit_code: -1,
            output: "empty command content".into(),
        };
    }

    let shell_bin = match resolve_unix_shell(shell) {
        Ok(s) => s,
        Err(e) => {
            return ExecResult {
                status: STATUS_FAILED.into(),
                exit_code: -1,
                output: e,
            };
        }
    };

    let mut cmd = Command::new(shell_bin);
    cmd.arg("-c")
        .arg(content)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    for (k, v) in env_vars {
        if !k.is_empty() && !k.contains('=') && !k.contains('\0') {
            cmd.env(k, v);
        }
    }

    #[cfg(unix)]
    unsafe {
        use std::os::unix::process::CommandExt as _;
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ExecResult {
                status: STATUS_FAILED.into(),
                exit_code: -1,
                output: format!("failed to start command: {e}"),
            };
        }
    };

    let pid = child.id() as libc::pid_t;
    let out_buf = Arc::new(Mutex::new(CappedBuf::new(BUFFER_CAP_BYTES)));
    let h_out = child.stdout.take().map(|r| drain_pipe(r, Arc::clone(&out_buf)));
    let h_err = child.stderr.take().map(|r| drain_pipe(r, Arc::clone(&out_buf)));

    let timeout = Duration::from_secs(if timeout_sec > 0 { timeout_sec } else { DEFAULT_TIMEOUT_SEC });
    let started = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let mut exit_status = None;

    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                exit_status = Some(st);
                break;
            }
            Ok(None) => {
                if should_stop() {
                    cancelled = true;
                    break;
                }
                if started.elapsed() >= timeout {
                    timed_out = true;
                    break;
                }
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => break,
        }
    }

    if timed_out || cancelled {
        #[cfg(unix)]
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    if let Some(h) = h_out {
        let _ = h.join();
    }
    if let Some(h) = h_err {
        let _ = h.join();
    }

    let (raw_bytes, overflowed) = out_buf
        .lock()
        .map(|g| (g.data.clone(), g.overflowed))
        .unwrap_or_default();
    let raw_str = String::from_utf8_lossy(&raw_bytes);
    let mut output = sanitize_and_truncate(&raw_str, MAX_OUTPUT_BYTES);
    if overflowed && !output.ends_with(TRUNC_SUFFIX) {
        output = sanitize_and_truncate(&format!("{output}{TRUNC_SUFFIX}"), MAX_OUTPUT_BYTES);
    }

    if timed_out {
        return ExecResult {
            status: STATUS_TIMEOUT.into(),
            exit_code: -1,
            output,
        };
    }
    if cancelled {
        return ExecResult {
            status: STATUS_CANCELLED.into(),
            exit_code: -1,
            output,
        };
    }

    match exit_status {
        Some(st) if st.success() => ExecResult {
            status: STATUS_COMPLETED.into(),
            exit_code: 0,
            output,
        },
        Some(st) => ExecResult {
            status: STATUS_FAILED.into(),
            exit_code: st.code().unwrap_or(-1),
            output,
        },
        None => ExecResult {
            status: STATUS_FAILED.into(),
            exit_code: -1,
            output,
        },
    }
}
