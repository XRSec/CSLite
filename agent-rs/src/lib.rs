pub mod agent_core;
pub mod client;
pub mod config;
pub mod daemon_core;
pub mod exec;
pub mod json;
pub mod metrics;
pub mod protocol;
pub mod sha256;

#[cfg(test)]
mod tests {
    use crate::client::normalize_server_url;
    use crate::config::{load_config, load_state, save_state, AgentState, CliOverrides};
    use crate::daemon_core::{
        load_upgrade_request, parse_sha256sums_for_asset, resolve_agent_candidates,
        write_upgrade_request, UpgradeRequest,
    };
    use crate::sha256::sha256_bytes;
    use crate::exec::sanitize_and_truncate;
    use crate::json::{json_str, parse_json};
    use crate::metrics::{
        compute_cpu_usage, compute_net_rate, parse_proc_loadavg, parse_proc_meminfo,
        parse_proc_net_dev, parse_proc_stat, parse_proc_uptime, CpuSample, NetSample,
    };
    use crate::protocol::{
        decode_poll_commands, decode_register, HeartbeatRequest, RegisterRequest, ResultRequest,
    };

    #[test]
    fn json_roundtrip_and_unicode_escapes() {
        let raw = r#"{"code":20000,"message":"ok","data":{"commands":[{"result_id":"res_1","command_id":"cmd_1","execution_id":"exec_1","content":"echo \"hi\"\nprintf '\\u4e2d\\u6587'","timeout":30,"shell":"sh","env_vars":{"FOO":"bar\"baz"}}],"poll_interval":60,"next_heartbeat":300}}"#;
        let doc = parse_json(raw).expect("parse ok");
        assert_eq!(doc.get("code").and_then(|v| v.as_i64()), Some(20000));
        let poll = decode_poll_commands(doc.get("data").unwrap());
        assert_eq!(poll.poll_interval, 60);
        assert_eq!(poll.next_heartbeat, 300);
        assert_eq!(poll.commands.len(), 1);
        assert_eq!(poll.commands[0].env_vars[0].1, "bar\"baz");
        assert!(poll.commands[0].content.contains('\n'));
        assert_eq!(json_str("a\"b\nc\x01"), "\"a\\\"b\\nc\\u0001\"");

        let unicode_doc = parse_json(r#"{"s":"\u4e2d\u6587\uD83D\uDE00"}"#).unwrap();
        assert_eq!(unicode_doc.get("s").and_then(|v| v.as_str()), Some("中文😀"));
    }

    #[test]
    fn protocol_encoders_produce_valid_json() {
        let reg = RegisterRequest {
            name: "node-1".into(),
            platform: "openwrt".into(),
            arch: "arm64".into(),
            os_version: "OpenWrt 23.05".into(),
            hostname: "node-1".into(),
            version: "v1.2.3".into(),
            device_id: "dev_1".into(),
        };
        let parsed = parse_json(&reg.to_json()).unwrap();
        assert_eq!(parsed.get("platform").and_then(|v| v.as_str()), Some("openwrt"));

        let res = ResultRequest {
            result_id: "r1".into(),
            execution_id: "e1".into(),
            device_id: "d1".into(),
            status: "completed".into(),
            exit_code: 0,
            output: "line1\nline2".into(),
            completed_at: "2026-11-30T10:00:00Z".into(),
        };
        let parsed_res = parse_json(&res.to_json()).unwrap();
        assert_eq!(parsed_res.get("exit_code").and_then(|v| v.as_i64()), Some(0));

        let hb = HeartbeatRequest {
            agent_id: "ag_1".into(),
            device_id: "dev_1".into(),
            metrics: None,
            version: "v1.2.3".into(),
            os_version: "".into(),
            hostname: "".into(),
            timestamp: "2026-11-30T10:00:00Z".into(),
        };
        assert!(parse_json(&hb.to_json()).is_ok());
        let reg_resp = decode_register(
            &parse_json(r#"{"agent_id":"a1","device_id":"d1","poll_interval":60,"heartbeat_interval":300}"#).unwrap(),
        );
        assert_eq!(reg_resp.poll_interval, 60);
    }

    #[test]
    fn normalize_url_variants() {
        assert_eq!(
            normalize_server_url("http://127.0.0.1:3000/").unwrap(),
            "http://127.0.0.1:3000/api"
        );
        assert_eq!(
            normalize_server_url("http://10.0.0.1/sub/api/").unwrap(),
            "http://10.0.0.1/sub/api"
        );
        #[cfg(feature = "tls")]
        assert_eq!(
            normalize_server_url("https://cs.xrsec.fun").unwrap(),
            "https://cs.xrsec.fun/api"
        );
    }

    #[test]
    fn metrics_parsers_match_openwrt_and_linux() {
        let stat = "cpu  100 0 50 850 0 0 0 0\ncpu0 50 0 25 425 0 0 0 0\n";
        let s1 = parse_proc_stat(stat).unwrap();
        let s2 = CpuSample { total: s1.total + 200, idle: s1.idle + 100 };
        assert_eq!(compute_cpu_usage(s1, s2), 50.0);

        let old_mem = "MemTotal:       173056 kB\nMemFree:         20000 kB\nBuffers:         10000 kB\nCached:          20000 kB\n";
        let (used, total, pct) = parse_proc_meminfo(old_mem);
        assert_eq!(total, 169);
        assert_eq!(used, 120);
        assert!(pct > 70.0 && pct < 72.0);

        let net1 = parse_proc_net_dev("Inter-|\n face |\n lo: 1000 0 0 0 0 0 0 0 1000 0\neth0: 2048 0 0 0 0 0 0 0 4096 0\n");
        let net2 = NetSample { rx_bytes: net1.rx_bytes + 10240, tx_bytes: net1.tx_bytes + 20480 };
        assert_eq!(compute_net_rate(net1, net2, 2.0), (5, 10));
        assert_eq!(parse_proc_loadavg("0.12 0.34 0.56 1/90 123\n"), "0.12 0.34 0.56");
        assert_eq!(parse_proc_uptime("44934.12 1234.56\n"), 44934);
    }

    #[test]
    fn state_and_upgrade_roundtrip() {
        let dir = std::env::temp_dir().join(format!("cslite_rs_test_{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let st_path = dir.join("state.env");
        let st = AgentState {
            agent_id: "ag_123".into(),
            device_id: "dev_456".into(),
            server_url: "http://127.0.0.1/api".into(),
        };
        save_state(&st_path, &st).unwrap();
        assert_eq!(load_state(&st_path).unwrap(), st);

        let cfg_env_path = dir.join("config.env");
        std::fs::write(
            &cfg_env_path,
            "CSLITE_SERVER=\"https://cs.example.com\"\nCSLITE_API_KEY=k_test\npoll_interval: 12\n",
        )
        .unwrap();
        let loaded_cfg = load_config(&CliOverrides {
            config_file: cfg_env_path.to_string_lossy().into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(loaded_cfg.server, "https://cs.example.com");
        assert_eq!(loaded_cfg.api_key, "k_test");
        assert_eq!(loaded_cfg.poll_interval, 12);

        let upg_path = dir.join("upgrade.env");
        let req = UpgradeRequest {
            url: "http://127.0.0.1/bin".into(),
            version: "v1.2.4".into(),
            target: "agent".into(),
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".into(),
            auto: true,
        };
        write_upgrade_request(&upg_path, &req).unwrap();
        let loaded = load_upgrade_request(&upg_path).unwrap().unwrap();
        assert_eq!(loaded.url, req.url);
        assert_eq!(loaded.version, "v1.2.4");
        assert_eq!(loaded.sha256, req.sha256);
        assert!(loaded.auto);

        assert_eq!(
            sha256_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let sums = "1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd  cslite-agent-linux-armv7\n";
        assert_eq!(
            parse_sha256sums_for_asset(sums, "cslite-agent-linux-armv7").as_deref(),
            Some("1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd")
        );

        assert_eq!(sanitize_and_truncate("hello世界", 8), "hello世");
        assert_eq!(sanitize_and_truncate("hello世界", 7), "hello");

        let primary = dir.join("cslite-agent");
        let bak = dir.join("cslite-agent.bak");
        let lite = dir.join("cslite-agent-lite");
        std::fs::write(&primary, b"bin1").unwrap();
        std::fs::write(&bak, b"bin2").unwrap();
        std::fs::write(&lite, b"#!/bin/sh\n").unwrap();
        let cands = resolve_agent_candidates(&primary.to_string_lossy());
        assert_eq!(cands[0], primary);
        assert!(cands.contains(&bak));
        assert!(cands.contains(&lite));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn daemon_starts_new_agent_before_swap_and_keeps_old_on_failure() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::time::{Duration, Instant};
        use crate::agent_core::{request_stop, reset_stop_flag};
        use crate::daemon_core::{run_daemon_with_window, DaemonConfig};

        reset_stop_flag();
        let dir = std::env::temp_dir().join(format!("cslite_daemon_upg_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let agent_bin = dir.join("cslite-agent");
        let cfg_path = dir.join("config.env");
        let events_log = dir.join("events.log");
        std::fs::write(&cfg_path, "").unwrap();

        let make_mock = |tag: &str, mode: &str| -> Vec<u8> {
            let mut body = format!(
                "#!/bin/sh\nif [ \"$1\" = \"version\" ]; then echo \"mock-{tag}\"; exit 0; fi\n\
                 echo \"{tag}:start:$$\" >> \"{}\"\n",
                events_log.display()
            );
            if mode == "crash" {
                body.push_str("exit 1\n");
            } else {
                body.push_str(&format!(
                    "trap 'echo \"{tag}:stop:$$\" >> \"{}\"; exit 0' TERM INT\n\
                     while :; do sleep 1; done\n",
                    events_log.display()
                ));
            }
            while body.len() < 4200 {
                body.push_str("# padding_to_exceed_4096_bytes_verification_threshold_________\n");
            }
            body.into_bytes()
        };

        std::fs::write(&agent_bin, make_mock("OLD", "stay")).unwrap();
        std::fs::set_permissions(&agent_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let bad_new_src = dir.join("bad-new");
        let good_new_src = dir.join("good-new");
        std::fs::write(&bad_new_src, make_mock("BAD", "crash")).unwrap();
        std::fs::write(&good_new_src, make_mock("NEW", "stay")).unwrap();

        let dcfg = DaemonConfig {
            agent_bin: agent_bin.clone(),
            config_path: cfg_path,
            state_dir: dir.clone(),
            user_mode: true,
        };
        let upg_file = dcfg.upgrade_file();
        let status_file = dcfg.status_file();

        let handle = std::thread::spawn(move || {
            run_daemon_with_window(dcfg, Duration::from_millis(450))
        });

        let wait_for = |pred: &dyn Fn() -> bool, msg: &str| {
            let start = Instant::now();
            while start.elapsed() < Duration::from_secs(8) {
                if pred() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            panic!("timed out waiting for: {msg}");
        };

        wait_for(
            &|| std::fs::read_to_string(&events_log).unwrap_or_default().contains("OLD:start:"),
            "OLD agent start",
        );

        // 1. Corrupt download (sha256 mismatch) -> must NOT blacklist version; retryable
        let dl_dir = dir.join("dl");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let asset_file = dl_dir.join("cslite-agent-test");
        let sums_file = dl_dir.join("SHA256SUMS.txt");
        std::fs::copy(&bad_new_src, &asset_file).unwrap();
        let wrong_hash = "0000000000000000000000000000000000000000000000000000000000000000";
        std::fs::write(&sums_file, format!("{wrong_hash}  cslite-agent-test\n")).unwrap();
        write_upgrade_request(
            &upg_file,
            &UpgradeRequest {
                url: format!("file://{}", asset_file.display()),
                version: "v1.2.9".into(),
                target: "agent".into(),
                sha256: String::new(),
                auto: true,
            },
        )
        .unwrap();
        wait_for(
            &|| std::fs::read_to_string(&status_file).unwrap_or_default().contains("sha256 mismatch"),
            "sha256 mismatch status",
        );
        assert!(!dcfg_failed_exists(&dir), "download corruption must not blacklist version");

        // 2. Hash-verified bad build (sha256 matches SHA256SUMS.txt, exits early) -> records failed & skips next auto-upgrade
        let bad_hash = sha256_bytes(&std::fs::read(&asset_file).unwrap());
        std::fs::write(&sums_file, format!("{bad_hash}  cslite-agent-test\n")).unwrap();
        write_upgrade_request(
            &upg_file,
            &UpgradeRequest {
                url: format!("file://{}", asset_file.display()),
                version: "v1.2.9".into(),
                target: "agent".into(),
                sha256: String::new(),
                auto: true,
            },
        )
        .unwrap();
        wait_for(
            &|| std::fs::read_to_string(&status_file).unwrap_or_default().contains("upgrade_aborted_early_exit"),
            "aborted status on early exit",
        );
        let log_after_bad = std::fs::read_to_string(&events_log).unwrap();
        assert!(!log_after_bad.contains("OLD:stop:"), "OLD agent must stay alive on failed upgrade");
        assert!(std::fs::read_to_string(&agent_bin).unwrap().contains("mock-OLD"));
        assert!(!dir.join("cslite-agent.new").exists());
        assert!(dcfg_failed_exists(&dir), "hash-verified startup failure must be recorded");

        // Re-request same broken (v1.2.9, bad_hash) with auto=true -> must skip immediately without running BAD again
        let bad_count_before = log_after_bad.matches("BAD:start:").count();
        write_upgrade_request(
            &upg_file,
            &UpgradeRequest {
                url: format!("file://{}", asset_file.display()),
                version: "v1.2.9".into(),
                target: "agent".into(),
                sha256: String::new(),
                auto: true,
            },
        )
        .unwrap();
        wait_for(
            &|| std::fs::read_to_string(&status_file).unwrap_or_default().contains("upgrade_skipped_bad_version"),
            "skip status for repeated broken version",
        );
        let bad_count_after = std::fs::read_to_string(&events_log).unwrap().matches("BAD:start:").count();
        assert_eq!(bad_count_after, bad_count_before, "skipped build must not be executed again");

        // 3. Trigger healthy staged agent (v1.3.0) -> must start NEW first, swap agent_bin, THEN stop OLD
        std::fs::copy(&good_new_src, &asset_file).unwrap();
        let good_hash = sha256_bytes(&std::fs::read(&asset_file).unwrap());
        std::fs::write(&sums_file, format!("{good_hash}  cslite-agent-test\n")).unwrap();
        write_upgrade_request(
            &upg_file,
            &UpgradeRequest {
                url: format!("file://{}", asset_file.display()),
                version: "v1.3.0".into(),
                target: "agent".into(),
                sha256: String::new(),
                auto: true,
            },
        )
        .unwrap();
        wait_for(
            &|| {
                let s = std::fs::read_to_string(&status_file).unwrap_or_default();
                let ev = std::fs::read_to_string(&events_log).unwrap_or_default();
                s.contains("upgrade_verified") && ev.contains("OLD:stop:")
            },
            "upgrade_verified and OLD stopped",
        );

        let ev = std::fs::read_to_string(&events_log).unwrap();
        let new_start_pos = ev.find("NEW:start:").expect("NEW started");
        let old_stop_pos = ev.find("OLD:stop:").expect("OLD stopped");
        assert!(new_start_pos < old_stop_pos, "NEW must start before OLD stops:\n{ev}");
        assert!(std::fs::read_to_string(&agent_bin).unwrap().contains("mock-NEW"));
        assert!(dir.join("cslite-agent.bak").exists());

        request_stop();
        handle.join().unwrap().unwrap();
        reset_stop_flag();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    fn dcfg_failed_exists(dir: &std::path::Path) -> bool {
        let p = dir.join("failed-upgrades.env");
        std::fs::read_to_string(p).map(|s| s.contains("v1.2.9")).unwrap_or(false)
    }
}
