# 安全加固与防扫描规则指南

将 CSLite 暴露到公网（Cloudflare Workers、腾讯云 SCF、CDN 或反代）时，建议同时启用 **应用层安全**、**Cloudflare WAF / 限流** 与 **CDN 防刷规则**。

---

## 一、应用层基础安全配置（必做）

1. **修改默认管理员账号与强密码**
   - 严禁在公网保留 `admin` / `admin`，通过 `CSLITE_ADMIN_USERNAME`、`CSLITE_ADMIN_PASSWORD` 或登录后在 **设置 → 个人资料与密码安全** 修改。
2. **关闭未授权探针自动注册**
   - 设置 `CSLITE_ALLOW_REGISTRATION=false`（或在面板 **设置 → 运行时与系统信息** 关闭，写入数据库优先级更高）。
   - 关闭后仅允许通过单机绑定密钥（`ak_dev_*`）接入。
3. **最小权限密钥与 AES-GCM 密封**
   - **探针连接**：统一使用设备专属 `ak_dev_*`（调用管理接口返回 `403`）。
   - **MCP / 自动化脚本**：使用未绑定设备的管理密钥 `ak_live_*`，不用时及时吊销。
   - **主密钥**：生产环境务必设置 32+ 位高熵 `CSLITE_ENCRYPTION_KEY`，用于 AES-GCM 密封数据库中的 `api_keys.key_secret`。
4. **前后端 HTTPS / Agent 纯 HTTP 分层**
   - 设置 `CSLITE_FORCE_WEB_HTTPS=true` 与 `CSLITE_COOKIE_SECURE=true`，确保 Web 面板与管理 API 强制走 HTTPS 且 Cookie 携带 `Secure; HttpOnly; SameSite=Lax`，同时不影响 Agent 纯 HTTP 通信。
5. **回源鉴权（单 CDN 回源场景）**
   - 设置 `CSLITE_ORIGIN_SECRET` 并在 CDN 回源头配置 `X-CSLite-Origin-Secret`，未携带匹配请求头的直连请求在入口直接返回 `403`（零数据库开销）。
   - **例外**：国内走腾讯云 CDN + 海外直连 Cloudflare Worker 的分线路架构请勿开启 `CSLITE_ORIGIN_SECRET`。
6. **资产下载限流**
   - 服务端内置下载限流（`CSLITE_DOWNLOAD_KEY_HOURLY_LIMIT` 默认 `10`/时、`CSLITE_DOWNLOAD_GLOBAL_DAILY_LIMIT` 默认 `500`/日），Cloudflare Workers 可额外配置原生 Rate Limiting Binding。

---

## 二、Cloudflare WAF 自定义规则（防扫描 / 防爆破）

在 Cloudflare Dashboard → **Security → WAF → Custom rules** 配置：

### 规则 1：拦截常见漏洞扫描（`Block`）
```text
(http.request.uri.path contains "/.env") or
(http.request.uri.path contains "/.git") or
(http.request.uri.path contains "/wp-") or
(http.request.uri.path contains "/phpmyadmin") or
(http.request.uri.path contains "/actuator") or
(http.request.uri.path ends_with ".php") or
(http.request.uri.path ends_with ".asp") or
(http.request.uri.path ends_with ".jsp") or
(http.request.uri.path eq "/xmlrpc.php")
```

### 规则 2：拦截空 UA 或扫描器 UA（`Block`）
> 注意保留合法探针 UA（`CSLite-Agent/*`、`CSLite-Installer/*`、`curl`、`Wget`）。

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

### 规则 3：登录接口防爆破限频（Rate limiting rules）
- 表达式：`(http.request.uri.path eq "/api/auth/login" and http.request.method eq "POST")`
- 阈值：每 IP 每分钟 `10` 次 → `Block`
- 提示：切勿对 `/api/agent/*` 设置过低单 IP 限频，多台内网机器共享 NAT 出口时建议 `>= 120/min`。

---

## 三、腾讯云 CDN 访问控制

- **加速区域**：优先选择 **`仅中国境内`（`mainland`）**，避免海外高额流量费。
- **HTTPS 策略**：关闭 CDN 全站强制 HTTPS，把分流交给服务端 `CSLITE_FORCE_WEB_HTTPS=true`。
- **防刷配置**：开启单 IP QPS 限频（如 `20~50 QPS`）与每日流量/带宽封顶，禁止空 UA 及已知扫描器 UA。
- **SCF 成本防护**：关闭 CLS 日志投递。

---

## 四、定期自检清单

1. 检查 **设置 → API 密钥**：清理闲置或未命名用途的全局 `ak_live_*` 密钥。
2. 检查 **日志中心 → 用户审计日志**：核查异常 IP 登录或失败尝试。
3. 确认已开启 **日志保留策略**（建议 `7~30` 天），避免 D1 / SQLite / MySQL 体积无限增长。
