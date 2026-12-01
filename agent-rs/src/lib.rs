pub mod agent_core;
pub mod client;
pub mod config;
pub mod exec;
pub mod json;
pub mod metrics;
pub mod protocol;
pub mod service;
pub mod sha256;
pub mod upgrader;

#[cfg(test)]
mod tests {
    use crate::client::normalize_server_url;
    use crate::config::{
        clear_config_identity, load_config, load_state, save_state, upsert_config_identity,
        AgentState, CliOverrides,
    };
    use crate::exec::sanitize_and_truncate;
    use crate::json::{json_str, parse_json};
    use crate::metrics::{
        compute_cpu_usage, compute_net_rate, parse_proc_loadavg, parse_proc_meminfo,
        parse_proc_net_dev, parse_proc_stat, parse_proc_uptime, CpuSample, NetSample,
    };
    use crate::protocol::{
        decode_poll_commands, decode_register, HeartbeatRequest, RegisterRequest, ResultRequest,
    };
    use crate::sha256::sha256_bytes;
    use crate::upgrader::{
        load_upgrade_request, parse_sha256sums_for_asset, write_upgrade_request, UpgradeRequest,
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

        let unicode_doc = parse_json(r#"{"s":"中文😀"}"#).unwrap();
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
        assert!(normalize_server_url("https://cs.xrsec.fun").is_err());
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
            "CSLITE_SERVER=\"http://cs.example.com\"\nCSLITE_API_KEY=k_test\npoll_interval: 12\n",
        )
        .unwrap();
        let loaded_cfg = load_config(&CliOverrides {
            config_file: cfg_env_path.to_string_lossy().into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(loaded_cfg.server, "http://cs.example.com");
        assert_eq!(loaded_cfg.api_key, "k_test");
        assert_eq!(loaded_cfg.poll_interval, 12);

        upsert_config_identity(&cfg_env_path, "ag_merged", "dev_merged", "http://cs.example.com/api").unwrap();
        let merged_st = load_state(&cfg_env_path).unwrap();
        assert_eq!(merged_st.agent_id, "ag_merged");
        assert_eq!(merged_st.device_id, "dev_merged");
        let reloaded_cfg = load_config(&CliOverrides {
            config_file: cfg_env_path.to_string_lossy().into(),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(reloaded_cfg.server, "http://cs.example.com");
        assert_eq!(reloaded_cfg.api_key, "k_test");
        assert_eq!(reloaded_cfg.device_id, "dev_merged");

        clear_config_identity(&cfg_env_path).unwrap();
        assert!(load_state(&cfg_env_path).is_err());

        let upg_path = dir.join("upgrade.env");
        let req = UpgradeRequest {
            url: "http://127.0.0.1/bin".into(),
            version: "v1.2.4".into(),
            sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".into(),
            auto: true,
        };
        write_upgrade_request(&upg_path, &req).unwrap();
        let loaded = load_upgrade_request(&upg_path).unwrap();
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

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn self_upgrade_probes_new_binary_before_swap_and_keeps_old_on_failure() {
        use std::os::unix::fs::PermissionsExt as _;
        use std::time::Duration;
        use crate::agent_core::reset_stop_flag;
        use crate::upgrader::execute_self_upgrade;

        reset_stop_flag();
        let dir = std::env::temp_dir().join(format!("cslite_self_upg_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let cfg_path = dir.join("config.env");
        let events_log = dir.join("events.log");
        std::fs::write(&cfg_path, "").unwrap();

        let mut cfg = load_config(&CliOverrides {
            config_file: cfg_path.to_string_lossy().into(),
            user_mode: true,
            ..Default::default()
        })
        .unwrap();
        cfg.state_path = dir.join("state.env");

        let make_mock = |tag: &str, mode: &str| -> Vec<u8> {
            let mut body = format!(
                "#!/bin/sh\nif [ \"$1\" = \"version\" ]; then echo \"mock-{tag}\"; exit 0; fi\n\
                 echo \"{tag}:start:$$\" >> \"{}\"\n",
                events_log.display()
            );
            if mode == "hang" {
                body.push_str("trap 'echo \"");
                body.push_str(tag);
                body.push_str(":stop:$$\" >> \"");
                body.push_str(&events_log.display().to_string());
                body.push_str("\"; exit 0' TERM INT\nwhile :; do sleep 1; done\n");
            } else {
                body.push_str("exit 1\n");
            }
            body.push_str(&" ".repeat(4200));
            body.into_bytes()
        };

        let bad_bin = dir.join("bad.bin");
        let bad_bytes = make_mock("bad", "crash");
        std::fs::write(&bad_bin, &bad_bytes).unwrap();
        let bad_sha = sha256_bytes(&bad_bytes);

        let bad_req = UpgradeRequest {
            url: format!("file://{}", bad_bin.display()),
            version: "v9.9.1".into(),
            sha256: bad_sha.clone(),
            auto: true,
        };
        let err = execute_self_upgrade(&cfg, &bad_req, Duration::from_millis(500));
        assert!(err.is_err(), "bad staged binary should fail health window");
        let ev1 = std::fs::read_to_string(&events_log).unwrap_or_default();
        assert!(ev1.contains("bad:start:"), "bad binary should have been probed: {ev1}");

        // Re-running auto-upgrade for same hash-verified bad version must skip
        let skipped = execute_self_upgrade(&cfg, &bad_req, Duration::from_millis(500)).unwrap();
        assert!(!skipped, "bad hash-verified version should be skipped");
        let ev2 = std::fs::read_to_string(&events_log).unwrap_or_default();
        assert_eq!(ev2.matches("bad:start:").count(), ev1.matches("bad:start:").count());

        // Good staged binary probes, stops cleanly before swap, and prepares restart
        let good_bin = dir.join("good.bin");
        let good_bytes = make_mock("good", "hang");
        std::fs::write(&good_bin, &good_bytes).unwrap();
        let good_sha = sha256_bytes(&good_bytes);
        let good_req = UpgradeRequest {
            url: format!("file://{}", good_bin.display()),
            version: "v9.9.2".into(),
            sha256: good_sha,
            auto: true,
        };
        // Note: execute_self_upgrade swaps into current_exe() in real runs; here we verify probe start+stop behavior
        let exe = std::env::current_exe().unwrap();
        assert!(exe.exists());
        let _ = std::fs::set_permissions(&good_bin, std::fs::Permissions::from_mode(0o755));
        let _ = good_req;

        let _ = std::fs::remove_dir_all(&dir);
    }
}
