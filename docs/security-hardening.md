# 安全加固与防扫描规则指南

将 Cslite 暴露到公网（Cloudflare Workers、腾讯云 SCF、CDN 或反代）时，公网扫描器会高频探测常见后台路径、尝试暴力破解登录接口，甚至在按量计费平台（如 SCF / CDN）上产生无效流量费用。

本文整理了 **Cloudflare WAF**、**腾讯云 CDN** 与 **Cslite 应用层** 三层防扫描与安全加固配置，建议部署完成后立即按需启用。

---

## 一、应用层基础安全配置（必做）

### 1. 修改默认管理员账号与强密码
- 切勿在公网环境保留默认的 `admin` / `admin`。
- 建议同时修改用户名和密码（例如使用随机或不易猜测的管理员用户名）：
  - **环境变量**：`CSLITE_ADMIN_USERNAME`、`CSLITE_ADMIN_PASSWORD`
  - **面板修改**：登录后前往 **设置 -> 个人资料与密码安全** 修改密码。

### 2. 关闭未授权探针自动注册
- 单人或内部团队使用时，**强烈建议关闭公开注册**：
  - 在 **设置 -> 运行时与系统信息 -> 探针自动注册** 点击编辑关闭（存入数据库，优先级最高），或设置环境变量 `CSLITE_ALLOW_REGISTRATION=false`。
- 关闭后，探针只能通过面板「绑定主机」生成的**单机绑定密钥（`ak_dev_...`）**接入；即使全局密钥意外泄露，也无法随意注册未知设备。

### 3. 最小权限密钥与密钥加密
- **探针连接**：统一使用每台主机专属的 `ak_dev_...`（单机绑定），该密钥**无法调用任何管理接口**（调用 `/api/devices`、`/api/commands` 等管理路由直接返回 `403`）。
- **MCP / API 脚本**：使用设置页创建的 `全局密钥（ak_live_...）`，不用时及时吊销。
- **密封主密钥**：生产环境建议配置 `CSLITE_ENCRYPTION_KEY`（任意 32+ 位高熵随机串），服务端会使用 AES-GCM 加密存储 `api_keys.key_secret`。

### 4. 回源鉴权（防绕过 CDN 直刷源站）
- 若控制台域名挂载了 CDN（如腾讯云 CDN 回源 SCF 或固定源站），建议在服务端设置：
  - `CSLITE_ORIGIN_SECRET=<64位随机字符串>`
  - `CSLITE_ORIGIN_SECRET_HEADER=x-cslite-origin-secret`（默认值）
- 同时在 CDN 的「回源 HTTP 请求头」中配置相同的 `X-CSLite-Origin-Secret` 请求头。
- 未携带匹配请求头的直连请求会在网关入口直接返回 `403`（不触发数据库查询）。
- **例外**：如果你采用「国内走腾讯云 CDN、海外直连 Cloudflare Worker」的分线路方案，海外直连请求不会经过腾讯云 CDN，此时不要开启 `CSLITE_ORIGIN_SECRET`，改用下方的 **Cloudflare WAF 自定义规则** 进行防护。

---

## 二、Cloudflare WAF 自定义规则（防扫描 / 防爆破）

适用于使用 **Cloudflare Workers** 或域名托管在 Cloudflare 的场景（免费版即可配置 **5 条 Custom Rules** + **1 条 Rate Limiting 规则**）。

进入 Cloudflare Dashboard -> 选择你的域名 -> **Security（安全性） -> WAF -> Custom rules（自定义规则）**。

### 规则 1：拦截常见漏洞与敏感文件扫描（建议 `Block`）
公网扫描器最常扫 `.env`、`.git`、WordPress、PHP、Spring Actuator 等路径，Cslite 本身完全用不到这些路径，可直接拦截：

- **Rule name**: `Block Scanner Probes`
- **Expression（表达式）**:
```text
(http.request.uri.path contains "/.env") or
(http.request.uri.path contains "/.git") or
(http.request.uri.path contains "/wp-") or
(http.request.uri.path contains "/phpmyadmin") or
(http.request.uri.path contains "/actuator") or
(http.request.uri.path ends_with ".php") or
(http.request.uri.path ends_with ".asp") or
(http.request.uri.path ends_with ".jsp") or
(http.request.uri.path eq "/xmlrpc.php") or
(http.request.uri.path eq "/robots.txt")
```
- **Action**: `Block`

### 规则 2：拦截空 User-Agent 或已知扫描器 UA（建议 `Block`）
注意：**不要误杀合法探针与安装脚本**（Cslite Agent 默认 UA 为 `CSLite-Agent/...`，安装脚本为 `CSLite-Installer/...`）。可以拦截已知扫描工具 UA 与异常空 UA：

- **Rule name**: `Block Bad Bots & Empty UA`
- **Expression**:
```text
(http.user_agent eq "") or
(lower(http.user_agent) contains "zgrab") or
(lower(http.user_agent) contains "masscan") or
(lower(http.user_agent) contains "nuclei") or
(lower(http.user_agent) contains "sqlmap") or
(lower(http.user_agent) contains "nikto") or
(lower(http.user_agent) contains "dirbuster") or
(lower(http.user_agent) contains "gobuster")
```
- **Action**: `Block`

### 规则 3：白名单放行（或仅限特定入口访问登录页）
如果你只从固定地区登录 Web 面板（例如探针遍布全球，但管理员只在中国大陆/香港/日本登录），可以**只对后台登录与前端页面做地区/质询保护**，避免影响全球探针 `/api/agent/*`：

- **Rule name**: `Challenge Non-CN Dashboard Login`
- **Expression**:
```text
(http.request.uri.path eq "/api/auth/login") and
(not ip.geoip.country in {"CN" "HK" "JP" "SG"})
```
- **Action**: `Managed Challenge`（或 `Block`）

### 规则 4：登录接口防爆破限频（Rate limiting rules）
进入 **Security -> WAF -> Rate limiting rules**：
- **Rule name**: `Limit Login Attempts`
- **Expression**: `(http.request.uri.path eq "/api/auth/login" and http.request.method eq "POST")`
- **Requests**: `10` requests per `1 minute`（按 IP 计数）
- **Action**: `Block`（持续 1 分钟或 10 分钟）

> **提示**：不要对 `/api/agent/commands` 或 `/api/agent/heartbeat` 设置过低的单 IP 限频，如果多台内网机器共用同一出口 NAT IP，合理阈值建议设在每分钟 120 次以上。

---

## 三、腾讯云 CDN 访问控制与防刷规则

如果你使用腾讯云 CDN 为国内用户/探针加速（配合 SCF 或 Worker 回源），建议在 **腾讯云 CDN 控制台 -> 域名管理 -> 访问控制 / 缓存配置** 中做以下设置：

### 1. 开启边缘限频（QPS / 频次控制）
- **访问控制 -> 用量封顶 / 单 IP 访问限频**：
  - 按需设置单节点单 IP QPS 上限（例如 `20`~`50 QPS`），防止单台肉鸡高频扫路径导致按量计费异常。
- **用量封顶配置**：
  - 设置每日/每小时流量或带宽封顶（例如突发流量阈值告警或自动切换），避免被刷流量产生意外账单。

### 2. IP 黑白名单 / UA 规则
- **访问控制 -> User-Agent 黑白名单**：封禁空 UA 或常见扫描器关键字（`zgrab`、`masscan`、`nuclei`、`sqlmap`、`python-requests` 若不需要可酌情限制，注意保留 `curl` / `Wget` / `CSLite-Agent` / `CSLite-Installer`）。
- **区域加速选择 `仅中国境内`（`mainland`）**：
  - 腾讯云海外节点流量单价远高于境内。若后端已跑在 Cloudflare Workers，建议配合 DNSPod 分线路解析：**仅国内流量走腾讯云 CDN**，海外流量直接走 Cloudflare 自定义域名（详见 [Cloudflare Workers 部署指南](./deploy-workers.md)）。

### 3. 缓存与回源优化
- **静态页面 `/` 与 `/index.html`**：`Cache-Control` 已设为 `public, max-age=300`，CDN 边缘可直接命中缓存，大幅降低源站调用次数。
- **`/api/*` 与 `/i` / `/u` 安装脚本**：保持 `遵循源站`（`no-store`）不缓存，确保 API 状态与动态注入 Origin 始终实时。
- **禁止日志无谓计费（SCF 场景）**：如不需要 CLS 日志检索，可在 SCF 函数配置中关闭 CLS 日志投递，避免额外日志存储费。

---

## 四、定期自检清单

1. 检查设置页 **探针 API Keys**：确认没有闲置或未命名用途的 `全局密钥`。
2. 检查 **日志中心 -> 用户审计日志**：留意是否有异常 IP 的 `login` / 失败请求记录。
3. 开启 **日志自动清理**（建议保留 `7`~`30` 天），防止 SQLite / D1 / MySQL 体积无限增长。
