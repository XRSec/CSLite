# 跨平台 Agent 部署指南

CSLite Agent 采用 **单进程 `cslite-agent` + 单一配置文件 `config.env` + 系统服务托管** 架构（同时提供 OpenWrt/PowerShell 极简 Lite 脚本版）。

> 在 Web 控制台点击 **绑定主机**，可直接获取设备专属绑定密钥（`ak_dev_...`）、一键安装命令以及 6 位短链授权码（`/t-XXXXXX`）。

---

## 1. 一键在线安装（推荐）

服务端自动生成纯 HTTP 安装入口，免去嵌入式设备 TLS 证书兼容问题：

```bash
# Linux / OpenWrt / Alpine / macOS（自动识别架构，优先安装 Rust 单二进制，失败时可选 Lite 脚本）
curl -fsSL http://your-cslite-host/i | sh -s -- <ak_dev_key> [device_id] [name]

# Android (Termux / Root)
curl -fsSL http://your-cslite-host/ia | sh -s -- <ak_dev_key> [device_id] [name]
```

```powershell
# Windows (管理员 PowerShell)
irm http://your-cslite-host/i.ps1 | iex
```

---

## 2. 本地构建与交叉编译

```bash
# 编译当前平台 Rust 单二进制 -> agent-rs/target/release/cslite-agent
make build-agent

# 交叉编译 Linux musl (amd64 / arm64 / armv7) -> dist/agent/
make build-agent-all

# 构建 OpenWrt .ipk 安装包 -> dist/openwrt/
make build-openwrt-ipk
```

---

## 3. 分平台安装与路径说明

### Linux（`systemd` / Alpine `OpenRC`）
```bash
# 系统级安装（root）
sudo ./cslite-agent install --server "http://your-cslite-host" --key "ak_dev_xxx" --name "linux-node-01"

# 用户级安装（无需 root）
./cslite-agent install --user --server "http://your-cslite-host" --key "ak_dev_xxx"
```
- 系统级配置：`/etc/cslite-agent/config.env`，服务：`/etc/systemd/system/cslite-agent.service`
- 用户级配置：`~/.config/cslite-agent/config.env`，服务：`~/.config/systemd/user/cslite-agent.service`

### OpenWrt（Rust 单二进制 / BusyBox Lite / `.ipk`）
OpenWrt `/var` 为内存 tmpfs，所有配置与注册身份统一持久化在 `/etc/cslite-agent/config.env`。

- **Rust 单二进制（`procd` 托管）**：
  ```sh
  chmod +x /usr/bin/cslite-agent
  cslite-agent install --server "http://your-cslite-host" --key "ak_dev_xxx" --name "openwrt-gw"
  ```
- **极简 BusyBox Lite 版（适配 4MB/8MB Flash）**：
  ```sh
  curl -fsSL http://your-cslite-host/i | sh -s -- --lite <ak_dev_key> [device_id] [name]
  ```
- **UCI 配置管理**（[`agent/openwrt/cslite-agent.uci`](../../agent/openwrt/cslite-agent.uci) + [`agent/openwrt/cslite-agent.init`](../../agent/openwrt/cslite-agent.init)）：
  ```sh
  uci set cslite-agent.main.enabled='1'
  uci set cslite-agent.main.server='http://your-cslite-host'
  uci set cslite-agent.main.api_key='ak_dev_xxx'
  uci set cslite-agent.main.name='openwrt-gw'
  uci commit cslite-agent
  /etc/init.d/cslite-agent enable && /etc/init.d/cslite-agent restart
  ```
- **`.ipk` 安装**：
  ```sh
  opkg install /tmp/cslite-agent-lite_1.3.1_all.ipk
  ```

### macOS（`launchd`）
```bash
# 系统级 LaunchDaemon（/Library/LaunchDaemons/com.cslite.agent.plist）
sudo ./cslite-agent install --server "http://your-cslite-host" --key "ak_dev_xxx"

# 用户级 LaunchAgent（~/Library/LaunchAgents/com.cslite.agent.plist）
./cslite-agent install --user --server "http://your-cslite-host" --key "ak_dev_xxx"
```
- 配置路径：`/Library/Application Support/cslite-agent/config.env`（用户态为 `~/Library/Application Support/cslite-agent/config.env`）。

### Windows（Windows Service SCM）
使用管理员权限 PowerShell：
```powershell
.\cslite-agent.exe install --server "http://your-cslite-host" --key "ak_dev_xxx" --name "win-node-01"
```
- 系统服务配置：`C:\ProgramData\cslite-agent\config.env`；用户态运行配置：`%APPDATA%\cslite-agent\config.env`。

---

## 4. 升级与日常 CLI 速查

```bash
# 通过控制台按钮触发，或手动执行升级脚本
curl -fsSL http://your-cslite-host/u | sh -s -- --version latest

# Agent 本地运维命令
cslite-agent status                        # 查看服务状态、Init 系统、平台架构与 config.env 路径
cslite-agent start | stop | restart        # 控制后台服务启停
cslite-agent config show                   # 查看当前生效配置（默认脱敏，加 --reveal 显示明文）
cslite-agent config set poll_interval 30   # 修改配置项
cslite-agent run --once                    # 执行单次心跳 + 拉取 + 执行后退出（调试用）
cslite-agent exec "uname -a" --timeout 30  # 本地诊断命令执行
cslite-agent uninstall --purge             # 卸载服务并清理配置与日志文件
```
