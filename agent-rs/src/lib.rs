pub mod agent_core;
pub mod client;
pub mod config;
pub mod daemon_core;
pub mod exec;
pub mod json;
pub mod metrics;
pub mod protocol;

#[cfg(test)]
mod tests {
    use crate::client::normalize_server_url;
    use crate::config::{load_state, save_state, AgentState};
    use crate::daemon_core::{
        load_upgrade_request, resolve_agent_candidates, write_upgrade_request, UpgradeRequest,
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
        let st_path = dir.join("state.json");
        let st = AgentState {
            agent_id: "ag_123".into(),
            device_id: "dev_456".into(),
            server_url: "http://127.0.0.1/api".into(),
        };
        save_state(&st_path, &st).unwrap();
        assert_eq!(load_state(&st_path).unwrap(), st);

        let upg_path = dir.join("upgrade.json");
        let req = UpgradeRequest {
            url: "http://127.0.0.1/bin".into(),
            version: "v1.2.4".into(),
            target: "agent".into(),
        };
        write_upgrade_request(&upg_path, &req).unwrap();
        let loaded = load_upgrade_request(&upg_path).unwrap().unwrap();
        assert_eq!(loaded.url, req.url);
        assert_eq!(loaded.version, "v1.2.4");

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
}
