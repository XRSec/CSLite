use std::env;
use std::process;

use cslite_core::agent_core::{install_signal_handlers, should_stop, AgentRuntime};
use cslite_core::config::{load_config, mask_secret, CliOverrides, DEFAULT_VERSION};
use cslite_core::exec::execute_command;
use cslite_core::metrics::detect_platform;

fn print_usage() {
    println!(
        "cslite-agent {DEFAULT_VERSION} (Rust) — Lightweight Cslite command agent

Usage:
  cslite-agent <command> [options]

Commands:
  run       Run agent loop in foreground
  status    Show resolved config/state paths and platform
  config    Show loaded configuration (config show [--reveal])
  exec      Execute a local command (--cmd \"...\" or positional)
  version   Print version, platform, and TLS mode"
    );
}

fn parse_common_flags(args: &[String]) -> Result<(CliOverrides, bool, String), String> {
    let mut ov = CliOverrides::default();
    let mut once = false;
    let mut cmd_str = String::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let next_val = |idx: &mut usize, flag: &str| -> Result<String, String> {
            *idx += 1;
            args.get(*idx)
                .cloned()
                .ok_or_else(|| format!("missing value for {flag}"))
        };
        if let Some((k, v)) = a.split_once('=') {
            match k {
                "--server" | "-server" => ov.server = v.to_string(),
                "--key" | "--apikey" | "--api-key" | "-key" => ov.api_key = v.to_string(),
                "--name" | "-name" => ov.name = v.to_string(),
                "--device-id" | "-device-id" => ov.device_id = v.to_string(),
                "--user-agent" => ov.user_agent = v.to_string(),
                "--referer" => ov.referer = v.to_string(),
                "--config" | "-config" => ov.config_file = v.to_string(),
                "--poll" => ov.poll_interval = v.parse().unwrap_or(0),
                "--heartbeat" => ov.heartbeat_interval = v.parse().unwrap_or(0),
                "--log-level" => ov.log_level = v.to_string(),
                "--cmd" => cmd_str = v.to_string(),
                other => return Err(format!("unknown option {other}")),
            }
            i += 1;
            continue;
        }
        match a {
            "--server" | "-server" => ov.server = next_val(&mut i, a)?,
            "--key" | "--apikey" | "--api-key" | "-key" => ov.api_key = next_val(&mut i, a)?,
            "--name" | "-name" => ov.name = next_val(&mut i, a)?,
            "--device-id" | "-device-id" => ov.device_id = next_val(&mut i, a)?,
            "--user-agent" => ov.user_agent = next_val(&mut i, a)?,
            "--referer" => ov.referer = next_val(&mut i, a)?,
            "--config" | "-config" => ov.config_file = next_val(&mut i, a)?,
            "--poll" => ov.poll_interval = next_val(&mut i, a)?.parse().unwrap_or(0),
            "--heartbeat" => ov.heartbeat_interval = next_val(&mut i, a)?.parse().unwrap_or(0),
            "--log-level" => ov.log_level = next_val(&mut i, a)?,
            "--user" => ov.user_mode = true,
            "--once" => once = true,
            "--cmd" => cmd_str = next_val(&mut i, a)?,
            "-h" | "--help" => {
                print_usage();
                process::exit(0);
            }
            other if !other.starts_with('-') && cmd_str.is_empty() => {
                cmd_str = other.to_string();
            }
            other => return Err(format!("unknown option {other}")),
        }
        i += 1;
    }
    Ok((ov, once, cmd_str))
}

fn run() -> Result<(), String> {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        print_usage();
        process::exit(1);
    }

    let (subcmd, rest) = if args[1].starts_with('-') {
        match args[1].as_str() {
            "-h" | "--help" | "help" => {
                print_usage();
                return Ok(());
            }
            "-v" | "--version" => ("version", &args[2..]),
            _ => ("run", &args[1..]),
        }
    } else {
        (args[1].as_str(), &args[2..])
    };

    match subcmd {
        "version" => {
            let p = detect_platform();
            let tls_mode = if cfg!(feature = "tls") { "tls" } else { "no-tls" };
            println!("cslite-agent v{DEFAULT_VERSION} (rust, {}/{}, {tls_mode})", p.platform, p.arch);
            Ok(())
        }
        "help" => {
            print_usage();
            Ok(())
        }
        "status" => {
            let (ov, _, _) = parse_common_flags(rest)?;
            let cfg = load_config(&ov)?;
            let p = detect_platform();
            println!("Platform:    {}/{}", p.platform, p.arch);
            println!("Config Path: {}", cfg.config_path.display());
            println!("State Path:  {}", cfg.state_path.display());
            println!("Server:      {}", cfg.server);
            println!("Managed By:  {}", env::var("CSLITE_MANAGED_BY_DAEMON").unwrap_or_else(|_| "standalone".into()));
            Ok(())
        }
        "config" => {
            let reveal = rest.iter().any(|a| a == "--reveal");
            let filtered: Vec<String> = rest.iter().filter(|a| *a != "show" && *a != "--reveal").cloned().collect();
            let (ov, _, _) = parse_common_flags(&filtered)?;
            let cfg = load_config(&ov)?;
            println!("config_path: {}", cfg.config_path.display());
            println!("state_path:  {}", cfg.state_path.display());
            println!("server:      {}", cfg.server);
            println!("api_key:     {}", if reveal { cfg.api_key } else { mask_secret(&cfg.api_key) });
            println!("poll:        {}s", cfg.poll_interval);
            println!("heartbeat:   {}s", cfg.heartbeat_interval);
            Ok(())
        }
        "exec" => {
            let (_, _, cmd_str) = parse_common_flags(rest)?;
            let res = execute_command(&cmd_str, 60, "", &[], &should_stop);
            println!("{}", res.output);
            if res.exit_code != 0 {
                process::exit(res.exit_code.max(1));
            }
            Ok(())
        }
        "run" => {
            let (ov, once, _) = parse_common_flags(rest)?;
            let cfg = load_config(&ov)?;
            if cfg.server.is_empty() || cfg.api_key.is_empty() {
                return Err("server URL and API key are required".into());
            }
            install_signal_handlers();
            let rt = AgentRuntime::new(cfg.clone(), &format!("v{DEFAULT_VERSION}"))?;
            if once {
                return rt.run_once();
            }
            eprintln!(
                "[cslite-agent] starting v{DEFAULT_VERSION} (rust, {}) server={} poll={}s heartbeat={}s",
                if cfg!(feature = "tls") { "tls" } else { "no-tls" },
                cfg.server,
                cfg.poll_interval,
                cfg.heartbeat_interval
            );
            rt.run()
        }
        other => Err(format!("unknown subcommand {other:?}")),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("error: {e}");
        process::exit(1);
    }
}
