# Agent 生命周期、配置与自升级

> **源码位置**: [`agent-rs/`](../../agent-rs/Cargo.toml)、[`agent/VERSION`](../../agent/VERSION)、[`agent/openwrt/`](../../agent/openwrt/)、[`agent/scripts/`](../../agent/scripts/)

---

## 1. 单进程架构（已废弃 `cslite-daemon`）

自 `v1.3.1` 起，CSLite 彻底移除了旧版“父进程 `cslite-daemon` + 子进程 `cslite-agent`”的双进程架构，回归 **单二进制 + 原生系统服务托管**：

- **零外部 HTTP/TLS 依赖**：[`agent-rs/Cargo.toml`](../../agent-rs/Cargo.toml) 仅依赖 Rust 标准库（Unix 下附加 `libc`），使用纯 HTTP 通信，编译体积小、无 OpenSSL/CA 证书兼容问题。
- **直接由操作系统守护**：开机自启与崩溃拉起交由 `systemd`（Linux）、`procd`（OpenWrt）、`OpenRC`（Alpine）、`launchd`（macOS）或 Windows Service SCM 负责，不再额外常驻一层守护进程。
- **双形态兼容**：
  - **Rust 原生单二进制（`cslite-agent`）**：推荐用于 Linux / OpenWrt (ARM/x86) / macOS / Windows。
  - **极简脚本版（`cslite-agent-lite.sh` / `cslite-agent-lite.ps1`）**：纯 POSIX `/bin/sh` 或 PowerShell，适配 4MB/8MB Flash 路由器或受限环境。

---

## 2. 单一配置文件模型（`config.env`）

自 `v1.3.1` 起，不再拆分 `config.json` / `state.json` 或 `config.env` / `state.env`，所有静态连接参数与运行时注册身份统一保存在单一 **`config.env`** 中：

```dotenv
CSLITE_SERVER=http://cs.example.com
CSLITE_API_KEY=ak_dev_xxxxxxxx
CSLITE_NAME=openwrt-gw
CSLITE_POLL_INTERVAL=60
CSLITE_HEARTBEAT_INTERVAL=300
# 首次注册成功后由 Agent 自动原子写回：
CSLITE_DEVICE_ID=dev_0123456789abcdef
CSLITE_AGENT_ID=agent_0123456789abcdef
CSLITE_REGISTERED_SERVER=http://cs.example.com
```

- **解析优先级**：CLI 参数 > 环境变量 > `config.env`。
- **40010 自愈**：当心跳或拉取命令收到 `40010`（`DEVICE_NOT_FOUND`，设备在控制台被删除）时，Agent 自动调用 `clear_config_identity()` 清除 `CSLITE_DEVICE_ID` / `CSLITE_AGENT_ID` / `CSLITE_REGISTERED_SERVER` 并重新发起注册。

默认持久化目录：
- **Linux（root）** / **OpenWrt**：`/etc/cslite-agent/config.env`（OpenWrt `/var` 为内存 tmpfs，严禁放持久化配置）
- **Linux（非 root / `--user`）**：`~/.config/cslite-agent/config.env`
- **macOS**：`/Library/Application Support/cslite-agent/config.env`（用户态为 `~/Library/Application Support/cslite-agent/config.env`）
- **Windows**：`C:\ProgramData\cslite-agent\config.env`（用户态为 `%APPDATA%\cslite-agent\config.env`）

---

## 3. 安全自升级与 Release 资产分发

### 资产分发链路
1. GitHub Actions 发布新版本（[`.github/workflows/release.yml`](../../.github/workflows/release.yml)）后，自动触发 `GET /api/agent/releases/sync` 将二进制资产同步至服务端配置的存储后端（优先 **Cloudflare R2** `RELEASES_BUCKET`，或 **腾讯云 COS** 302 跳转，或回源 GitHub Releases）。
2. Agent 通过纯 HTTP 向 `${SERVER_BASE}/api/agent/download/${VERSION}/${ASSET}` 拉取二进制，携带 `X-API-Key` 鉴权并受每 Key 小时限额与全局日限额保护。

### 15 秒预检自升级流程（[`agent-rs/src/upgrader.rs`](../../agent-rs/src/upgrader.rs)）
1. 老版本 `cslite-agent` 下载新二进制至临时 `.new` 文件并校验 SHA-256。
2. 独立拉起新二进制进行 **15 秒健康观察**（确认可正常启动、解析配置并连通服务端）。
3. 预检通过后停掉预检子进程，将当前二进制备份并原子 `rename` 替换，随后老进程退出由系统服务管理器自动拉起新版（或原地 `exec`）。
4. 若预检失败，清理 `.new` 并通过 `POST /api/agent/upgrade-status` 上报失败原因，服务端写入 `device_upgrade_skips` 防止重复死循环升级。

---

## 4. 6 位 TOTP 快速授权（`/t-XXXXXX`）

在控制台创建设备安装凭据时，可生成短时效、限次使用的 6 位授权码短链（`http://<host>/t-123456`）：
- 访问短链可查看当前设备的一次性/限次安装指令，避免在远程终端手动抄写长 `ak_dev_*` 密钥。
- 支持使用次数上限（默认 `5` 次）与错误尝试计数防爆破，过期自动失效。
