use std::env;
use std::process;

use cslite_core::agent_core::install_signal_handlers;
use cslite_core::config::{resolve_paths, DEFAULT_VERSION};
use cslite_core::daemon_core::{
    resolve_agent_binary, resolve_agent_candidates, run_daemon, write_upgrade_request,
    DaemonConfig, UpgradeRequest,
};

fn print_usage() {
    println!(
        "cslite-daemon {DEFAULT_VERSION} (Rust) — Supervisor & atomic upgrader for cslite-agent

Usage:
  cslite-daemon <command> [options]

Commands:
  run       Supervise cslite-agent, auto-restart on crash, and execute atomic upgrades
  upgrade   Queue an upgrade request (--url <binary_url> [--version vX.Y.Z] [--target agent|daemon])
  status    Print resolved daemon and agent paths
  version   Print version and TLS mode

Options:
  --config <path>     Path to config.env
  --agent-bin <path>  Path to cslite-agent binary
  --user              Use user-scoped paths"
    );
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 {
        print_usage();
        process::exit(1);
    }

    let (subcmd, rest) = if args[1].starts_with('-') {
        match args[1].as_str() {
            "-h" | "--help" => {
                print_usage();
                return;
            }
            "-v" | "--version" => ("version", &args[2..]),
            _ => ("run", &args[1..]),
        }
    } else {
        (args[1].as_str(), &args[2..])
    };

    let mut config_file = String::new();
    let mut agent_bin_arg = String::new();
    let mut user_mode = false;
    let mut upg_url = String::new();
    let mut upg_ver = String::new();
    let mut upg_target = "agent".to_string();

    let mut i = 0;
    while i < rest.len() {
        let a = rest[i].as_str();
        let next = |idx: &mut usize, flag: &str| -> String {
            *idx += 1;
            rest.get(*idx).cloned().unwrap_or_else(|| {
                eprintln!("error: missing value for {flag}");
                process::exit(2);
            })
        };
        match a {
            "--config" | "-config" => config_file = next(&mut i, a),
            "--agent-bin" => agent_bin_arg = next(&mut i, a),
            "--user" => user_mode = true,
            "--url" => upg_url = next(&mut i, a),
            "--version" => upg_ver = next(&mut i, a),
            "--target" => upg_target = next(&mut i, a),
            "-h" | "--help" => {
                print_usage();
                return;
            }
            other => {
                eprintln!("error: unknown option {other}");
                process::exit(2);
            }
        }
        i += 1;
    }

    let paths = resolve_paths(&config_file, user_mode);

    match subcmd {
        "version" => {
            let tls_mode = if cfg!(feature = "tls") { "tls" } else { "no-tls" };
            println!("cslite-daemon v{DEFAULT_VERSION} (rust, {tls_mode})");
        }
        "status" => {
            let candidates = resolve_agent_candidates(&agent_bin_arg);
            let resolved_agent = candidates
                .first()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "not found".to_string());
            println!("Config Path:  {}", paths.config_file.display());
            println!("State Dir:    {}", paths.state_dir.display());
            println!("Upgrade File: {}", paths.state_dir.join("upgrade.env").display());
            println!("Agent Binary: {resolved_agent}");
            if candidates.len() > 1 {
                let fallbacks: Vec<String> = candidates[1..].iter().map(|p| p.display().to_string()).collect();
                println!("Fallbacks:    {}", fallbacks.join(", "));
            }
        }
        "upgrade" => {
            if upg_url.trim().is_empty() {
                eprintln!("error: --url is required for upgrade");
                process::exit(2);
            }
            let upg_path = paths.state_dir.join("upgrade.env");
            if let Err(e) = write_upgrade_request(
                &upg_path,
                &UpgradeRequest {
                    url: upg_url,
                    version: upg_ver,
                    target: upg_target,
                    sha256: String::new(),
                    auto: false,
                },
            ) {
                eprintln!("error: {e}");
                process::exit(1);
            }
            println!("Queued upgrade request at {}", upg_path.display());
        }
        "run" => {
            let agent_bin = match resolve_agent_binary(&agent_bin_arg) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("error: {e}");
                    process::exit(1);
                }
            };
            install_signal_handlers();
            let cfg = DaemonConfig {
                agent_bin,
                config_path: paths.config_file,
                state_dir: paths.state_dir,
                user_mode,
            };
            if let Err(e) = run_daemon(cfg) {
                eprintln!("error: {e}");
                process::exit(1);
            }
        }
        other => {
            eprintln!("error: unknown subcommand {other:?}");
            process::exit(2);
        }
    }
}
