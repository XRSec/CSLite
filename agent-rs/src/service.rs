#![allow(dead_code)]
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use crate::config::{resolve_paths, write_atomic_file};

#[derive(Debug, Clone, Default)]
pub struct InstallOptions {
    pub server: String,
    pub api_key: String,
    pub name: String,
    pub device_id: String,
    pub poll_interval: u64,
    pub heartbeat_interval: u64,
    pub log_level: String,
    pub config_file: String,
    pub user_mode: bool,
}

fn env_quote(v: &str) -> String {
    if v.is_empty()
        || v.chars()
            .any(|c| c.is_whitespace() || matches!(c, '#' | '"' | '\'' | '$' | '`'))
    {
        format!("'{}'", v.replace('\'', "'\\''"))
    } else {
        v.to_string()
    }
}

fn which(bin: &str) -> bool {
    if bin.contains('/') {
        return Path::new(bin).is_file();
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            if dir.join(bin).is_file() {
                return true;
            }
        }
    }
    false
}

fn is_openwrt() -> bool {
    if Path::new("/etc/openwrt_release").exists() {
        return true;
    }
    if let Ok(txt) = fs::read_to_string("/etc/init.d/cslite-agent") {
        return txt.contains("procd");
    }
    false
}

fn is_openrc() -> bool {
    Path::new("/sbin/openrc-run").exists() || which("rc-service")
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) {}

pub fn is_service_managed(user_mode: bool) -> bool {
    #[cfg(target_os = "macos")]
    {
        let label = "com.cslite.agent";
        if user_mode {
            let home = env::var("HOME").unwrap_or_default();
            if !home.is_empty()
                && PathBuf::from(home)
                    .join(format!("Library/LaunchAgents/{label}.plist"))
                    .exists()
            {
                return true;
            }
        } else if PathBuf::from(format!("/Library/LaunchDaemons/{label}.plist")).exists() {
            return true;
        }
        return false;
    }
    #[cfg(not(target_os = "macos"))]
    {
        if is_openwrt() && Path::new("/etc/init.d/cslite-agent").exists() {
            return true;
        }
        if Path::new("/run/systemd/system").is_dir() && which("systemctl") {
            let unit_exists = if user_mode {
                let home = env::var("HOME").unwrap_or_default();
                !home.is_empty()
                    && PathBuf::from(home)
                        .join(".config/systemd/user/cslite-agent.service")
                        .exists()
            } else {
                Path::new("/etc/systemd/system/cslite-agent.service").exists()
            };
            if unit_exists {
                return true;
            }
        }
        false
    }
}

fn write_config_env(cfg_path: &Path, opts: &InstallOptions) -> Result<(), String> {
    if let Some(parent) = cfg_path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("mkdir {}: {e}", parent.display()))?;
    }
    let poll = if opts.poll_interval > 0 {
        opts.poll_interval
    } else {
        5
    };
    let hb = if opts.heartbeat_interval > 0 {
        opts.heartbeat_interval
    } else {
        60
    };
    let lvl = if opts.log_level.trim().is_empty() {
        "info"
    } else {
        opts.log_level.trim()
    };

    let content = format!(
        "CSLITE_SERVER={}\nCSLITE_API_KEY={}\nCSLITE_NAME={}\nCSLITE_DEVICE_ID={}\nCSLITE_POLL_INTERVAL={poll}\nCSLITE_HEARTBEAT_INTERVAL={hb}\nCSLITE_LOG_LEVEL={}\n",
        env_quote(opts.server.trim()),
        env_quote(opts.api_key.trim()),
        env_quote(opts.name.trim()),
        env_quote(opts.device_id.trim()),
        env_quote(lvl),
    );
    write_atomic_file(cfg_path, content.as_bytes(), 0o600)
}

fn run_cmd_ok(cmd: &str, args: &[&str]) -> bool {
    Command::new(cmd)
        .args(args)
        .status()
        .is_ok_and(|s| s.success())
}

fn spawn_background_agent(service_bin: &Path, cfg_dir: &Path, cfg_path: &Path, user_mode: bool) -> Result<(), String> {
    let tmp_dir = env::var("TMPDIR").unwrap_or_else(|_| "/tmp".to_string());
    let log_path = if fs::create_dir_all(cfg_dir).is_ok() {
        cfg_dir.join("cslite-agent.log")
    } else {
        PathBuf::from(&tmp_dir).join("cslite-agent.log")
    };
    let log_file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("open log {}: {e}", log_path.display()))?;
    let log_err = log_file.try_clone().map_err(|e| format!("clone log: {e}"))?;

    let mut cmd = Command::new(service_bin);
    cmd.arg("run").arg("--config").arg(cfg_path);
    if user_mode {
        cmd.arg("--user");
    }
    cmd.env("CSLITE_CONFIG_DIR", cfg_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));

    let child = cmd
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", service_bin.display()))?;
    let pid_path = PathBuf::from(&tmp_dir).join("cslite-agent.pid");
    let _ = fs::write(&pid_path, format!("{}\n", child.id()));
    println!(
        "Started cslite-agent in background (pid={}, log={})",
        child.id(),
        log_path.display()
    );
    Ok(())
}

const OPENWRT_INIT_SCRIPT: &str = r#"#!/bin/sh /etc/rc.common
START=99
STOP=10
USE_PROCD=1

NAME="cslite-agent"
DEFAULT_CONF="/etc/cslite-agent/config.env"

select_prog() {
	for candidate in \
		"/usr/bin/cslite-agent" \
		"/etc/cslite-agent/cslite-agent" \
		"/data/cslite-agent/cslite-agent"; do
		if [ -x "$candidate" ]; then
			printf '%s' "$candidate"
			return 0
		fi
	done
	return 1
}

start_service() {
	local prog
	prog="$(select_prog)" || return 1
	procd_open_instance
	procd_set_param command "$prog" run --config "$DEFAULT_CONF"
	procd_set_param respawn 3600 5 5
	procd_set_param stdout 1
	procd_set_param stderr 1
	procd_close_instance
}
"#;

fn install_openwrt(service_bin: &Path, cfg_dir: &Path, cfg_path: &Path) -> Result<(), String> {
    let init_dst = Path::new("/etc/init.d/cslite-agent");
    if !init_dst.exists() {
        if let Some(parent) = init_dst.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let body = OPENWRT_INIT_SCRIPT.replace("/etc/cslite-agent/config.env", &cfg_path.display().to_string());
        if write_atomic_file(init_dst, body.as_bytes(), 0o755).is_err() {
            return spawn_background_agent(service_bin, cfg_dir, cfg_path, false);
        }
    }
    set_mode(init_dst, 0o755);
    let _ = run_cmd_ok("/etc/init.d/cslite-agent", &["enable"]);
    if !run_cmd_ok("/etc/init.d/cslite-agent", &["restart"]) {
        if !run_cmd_ok("/etc/init.d/cslite-agent", &["start"]) {
            return spawn_background_agent(service_bin, cfg_dir, cfg_path, false);
        }
    }
    println!(
        "Installed and started OpenWrt service cslite-agent ({})",
        service_bin.display()
    );
    Ok(())
}

fn install_systemd(service_bin: &Path, cfg_dir: &Path, cfg_path: &Path, user_mode: bool) -> Result<(), String> {
    let unit_path = if user_mode {
        let base = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
                PathBuf::from(home).join(".config")
            });
        base.join("systemd/user/cslite-agent.service")
    } else {
        PathBuf::from("/etc/systemd/system/cslite-agent.service")
    };

    let (after_line, wants_line, wanted_by, user_flag) = if user_mode {
        ("default.target", "", "default.target", " --user")
    } else {
        ("network-online.target", "Wants=network-online.target\n", "multi-user.target", "")
    };

    let unit = format!(
        "[Unit]\nDescription=Cslite Lightweight Agent\nAfter={after_line}\n{wants_line}\n[Service]\nType=simple\nEnvironment=CSLITE_CONFIG_DIR={}\nExecStart={} run --config {}{user_flag}\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy={wanted_by}\n",
        cfg_dir.display(),
        service_bin.display(),
        cfg_path.display()
    );

    if write_atomic_file(&unit_path, unit.as_bytes(), 0o644).is_err() {
        return spawn_background_agent(service_bin, cfg_dir, cfg_path, user_mode);
    }

    if user_mode {
        if run_cmd_ok("systemctl", &["--user", "daemon-reload"])
            && run_cmd_ok("systemctl", &["--user", "enable", "cslite-agent"])
            && run_cmd_ok("systemctl", &["--user", "restart", "cslite-agent"])
        {
            println!(
                "Installed and started user systemd service cslite-agent ({})",
                service_bin.display()
            );
            return Ok(());
        }
        return spawn_background_agent(service_bin, cfg_dir, cfg_path, true);
    }

    if run_cmd_ok("systemctl", &["daemon-reload"])
        && run_cmd_ok("systemctl", &["enable", "cslite-agent"])
        && run_cmd_ok("systemctl", &["restart", "cslite-agent"])
    {
        println!(
            "Installed and started systemd service cslite-agent ({})",
            service_bin.display()
        );
        return Ok(());
    }
    spawn_background_agent(service_bin, cfg_dir, cfg_path, false)
}

fn install_openrc(service_bin: &Path, cfg_dir: &Path, cfg_path: &Path) -> Result<(), String> {
    let init_path = Path::new("/etc/init.d/cslite-agent");
    let script = format!(
        "#!/sbin/openrc-run\nname=\"cslite-agent\"\ndescription=\"Cslite Lightweight Agent\"\ncommand=\"{}\"\ncommand_args=\"run --config {}\"\ncommand_background=true\npidfile=\"/run/cslite-agent.pid\"\noutput_log=\"{}/cslite-agent.log\"\nerror_log=\"{}/cslite-agent.log\"\n\ndepend() {{\n\tneed net\n\tafter firewall\n}}\n",
        service_bin.display(),
        cfg_path.display(),
        cfg_dir.display(),
        cfg_dir.display()
    );
    write_atomic_file(init_path, script.as_bytes(), 0o755)?;
    let _ = run_cmd_ok("rc-update", &["add", "cslite-agent", "default"]);
    if !run_cmd_ok("rc-service", &["cslite-agent", "restart"]) {
        let _ = run_cmd_ok("rc-service", &["cslite-agent", "start"]);
    }
    println!(
        "Installed and started OpenRC service cslite-agent ({})",
        service_bin.display()
    );
    Ok(())
}

#[cfg(target_os = "macos")]
fn xml_escape(v: &str) -> String {
    v.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(target_os = "macos")]
fn install_macos(service_bin: &Path, cfg_dir: &Path, cfg_path: &Path, user_mode: bool) -> Result<(), String> {
    let label = "com.cslite.agent";
    let (plist_path, log_path, domain) = if user_mode {
        let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
        let uid = unsafe { libc::getuid() };
        (
            PathBuf::from(&home).join(format!("Library/LaunchAgents/{label}.plist")),
            PathBuf::from(&home).join("Library/Logs/cslite-agent.log"),
            format!("gui/{uid}"),
        )
    } else {
        (
            PathBuf::from(format!("/Library/LaunchDaemons/{label}.plist")),
            PathBuf::from("/Library/Logs/cslite-agent.log"),
            "system".to_string(),
        )
    };

    if !which("launchctl") {
        return spawn_background_agent(service_bin, cfg_dir, cfg_path, user_mode);
    }
    if let Some(p) = log_path.parent() {
        let _ = fs::create_dir_all(p);
    }
    let user_xml = if user_mode {
        "\t\t<string>--user</string>\n"
    } else {
        ""
    };
    let plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n\t<key>Label</key>\n\t<string>{label}</string>\n\t<key>EnvironmentVariables</key>\n\t<dict>\n\t\t<key>CSLITE_CONFIG_DIR</key>\n\t\t<string>{}</string>\n\t\t<key>PATH</key>\n\t\t<string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>\n\t</dict>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t\t<string>run</string>\n\t\t<string>--config</string>\n\t\t<string>{}</string>\n{user_xml}\t</array>\n\t<key>RunAtLoad</key>\n\t<true/>\n\t<key>KeepAlive</key>\n\t<true/>\n\t<key>StandardOutPath</key>\n\t<string>{}</string>\n\t<key>StandardErrorPath</key>\n\t<string>{}</string>\n</dict>\n</plist>\n",
        xml_escape(&cfg_dir.display().to_string()),
        xml_escape(&service_bin.display().to_string()),
        xml_escape(&cfg_path.display().to_string()),
        xml_escape(&log_path.display().to_string()),
        xml_escape(&log_path.display().to_string()),
    );

    if write_atomic_file(&plist_path, plist.as_bytes(), 0o644).is_err() {
        return spawn_background_agent(service_bin, cfg_dir, cfg_path, user_mode);
    }
    let target_label = format!("{domain}/{label}");
    let _ = run_cmd_ok("launchctl", &["bootout", &target_label]);
    let plist_s = plist_path.display().to_string();
    if run_cmd_ok("launchctl", &["bootstrap", &domain, &plist_s])
        || run_cmd_ok("launchctl", &["load", "-w", &plist_s])
    {
        let _ = run_cmd_ok("launchctl", &["kickstart", "-k", &target_label]);
        println!(
            "Installed and started launchd service {label} ({})",
            service_bin.display()
        );
        return Ok(());
    }
    let _ = fs::remove_file(&plist_path);
    spawn_background_agent(service_bin, cfg_dir, cfg_path, user_mode)
}

pub fn install_service(opts: &InstallOptions) -> Result<(), String> {
    if opts.server.trim().is_empty() || opts.api_key.trim().is_empty() {
        return Err("--server and --key are required".into());
    }
    let paths = resolve_paths(&opts.config_file, opts.user_mode);
    write_config_env(&paths.config_file, opts)?;

    let exe = env::current_exe().map_err(|e| format!("resolve current_exe: {e}"))?;
    let service_bin = exe.clone();

    if env::var("CSLITE_SKIP_SERVICE_EXEC").as_deref() == Ok("1") {
        println!(
            "Installed agent to {} (config: {}); skipped service exec.",
            exe.display(),
            paths.config_file.display()
        );
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        return install_macos(&service_bin, &paths.config_dir, &paths.config_file, opts.user_mode);
    }

    #[cfg(not(target_os = "macos"))]
    {
        if is_openwrt() {
            return install_openwrt(&service_bin, &paths.config_dir, &paths.config_file);
        }
        if Path::new("/run/systemd/system").is_dir() && which("systemctl") {
            return install_systemd(&service_bin, &paths.config_dir, &paths.config_file, opts.user_mode);
        }
        if is_openrc() && !opts.user_mode {
            return install_openrc(&service_bin, &paths.config_dir, &paths.config_file);
        }
        spawn_background_agent(&service_bin, &paths.config_dir, &paths.config_file, opts.user_mode)
    }
}

pub fn uninstall_service(config_file: &str, user_mode: bool, purge: bool) -> Result<(), String> {
    let paths = resolve_paths(config_file, user_mode);

    #[cfg(target_os = "macos")]
    {
        let label = "com.cslite.agent";
        let (plist_path, domain) = if user_mode {
            let home = env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            let uid = unsafe { libc::getuid() };
            (
                PathBuf::from(&home).join(format!("Library/LaunchAgents/{label}.plist")),
                format!("gui/{uid}"),
            )
        } else {
            (
                PathBuf::from(format!("/Library/LaunchDaemons/{label}.plist")),
                "system".to_string(),
            )
        };
        let _ = run_cmd_ok("launchctl", &["bootout", &format!("{domain}/{label}")]);
        let _ = fs::remove_file(&plist_path);
    }

    #[cfg(not(target_os = "macos"))]
    {
        if is_openwrt() && Path::new("/etc/init.d/cslite-agent").exists() {
            let _ = run_cmd_ok("/etc/init.d/cslite-agent", &["stop"]);
            let _ = run_cmd_ok("/etc/init.d/cslite-agent", &["disable"]);
        } else if Path::new("/run/systemd/system").is_dir() && which("systemctl") {
            if user_mode {
                let _ = run_cmd_ok("systemctl", &["--user", "stop", "cslite-agent"]);
                let _ = run_cmd_ok("systemctl", &["--user", "disable", "cslite-agent"]);
            } else {
                let _ = run_cmd_ok("systemctl", &["stop", "cslite-agent"]);
                let _ = run_cmd_ok("systemctl", &["disable", "cslite-agent"]);
            }
        } else if is_openrc() {
            let _ = run_cmd_ok("rc-service", &["cslite-agent", "stop"]);
            let _ = run_cmd_ok("rc-update", &["del", "cslite-agent", "default"]);
        }
    }

    if purge {
        for name in ["config.env", "state.env", "upgrade.env", "daemon-status.json", "failed-upgrades.env"] {
            let _ = fs::remove_file(paths.state_dir.join(name));
            let _ = fs::remove_file(paths.config_dir.join(name));
        }
    }
    println!("Uninstalled cslite-agent");
    Ok(())
}
