# Cloudflare Workers + D1 + R2 部署指南

Cloudflare Workers + D1（+ 可选 R2）是 CSLite 最省心、零服务器运维且成本最低的推荐部署方案。

> 部署完成后，请务必阅读 [安全加固与防扫描规则指南](./security-hardening.md)。

---

## 1. 部署方式选择

| 方式 | 适用场景 | 说明 |
| :--- | :--- | :--- |
| **方式 A：Fork + GitHub 自动部署** | 希望 `git push` 自动构建上线 | 在 Cloudflare Workers Builds 导入仓库，构建命令 `npm install && npm run build:web`，部署命令 `npx wrangler deploy --config server/wrangler.toml` |
| **方式 B：本地 Clone + Wrangler CLI（推荐）** | 希望一键建库、建 R2 桶、写入 Secret 并联调 | 本机需 Node.js `>= 22.5` 与 `wrangler` |

---

## 2. 本地 Wrangler CLI 部署步骤

### 2.1 准备与建库

```bash
git clone https://github.com/XRSec/CSLite.git
cd CSLite
npm install
npx wrangler login

# 创建 D1 数据库
npx wrangler d1 create cslite-db

# 可选：创建 R2 桶用于自托管 Agent 二进制资产分发
npx wrangler r2 bucket create cslite-releases
```

### 2.2 配置 `server/wrangler.toml`

参考完整模板 [`server/wrangler.example.toml`](../../server/wrangler.example.toml)：

```toml
name = "cslite"
main = "src/entry-worker.ts"
compatibility_date = "2026-01-01"

[vars]
PUBLIC_BASE_URL = "https://cs.example.com"
CSLITE_FORCE_WEB_HTTPS = "true"
CSLITE_COOKIE_SECURE = "true"
CSLITE_ALLOW_REGISTRATION = "false"
CSLITE_HEARTBEAT_INTERVAL = "300"
CSLITE_POLL_INTERVAL = "60"
TZ = "Asia/Shanghai"

[triggers]
crons = ["0 */6 * * *"]

[[d1_databases]]
binding = "DB"
database_name = "cslite-db"
database_id = "<你的_D1_DATABASE_ID>"
migrations_dir = "migrations"

[[r2_buckets]]
binding = "RELEASES_BUCKET"
bucket_name = "cslite-releases"
```

### 2.3 写入机密变量并部署

```bash
npx wrangler secret put CSLITE_ADMIN_USERNAME --config server/wrangler.toml
npx wrangler secret put CSLITE_ADMIN_PASSWORD --config server/wrangler.toml
npx wrangler secret put CSLITE_ENCRYPTION_KEY --config server/wrangler.toml

# 可选：执行 D1 迁移（首次访问 /api/* 也会自动补全）
npx wrangler d1 migrations apply cslite-db --remote --config server/wrangler.toml

# 构建前端并部署
npm run build:web
npx wrangler deploy --config server/wrangler.toml
```

> **提示**：国内网络访问 `*.workers.dev` 通常受限，生产环境请务必绑定自定义域名。

---

## 3. 进阶：国内腾讯云 CDN + 海外直连 Cloudflare 分线路架构

若同时管理国内节点（路由器、国内 VPS）与海外节点，可采用 **仅国内走腾讯云 CDN（`mainland`）、海外直连 Cloudflare** 的零浪费方案：

1. **Cloudflare 侧绑定双入口**：
   ```toml
   routes = [
     { pattern = "cs-origin.example.com", custom_domain = true },
     { pattern = "cs.example.com/*", zone_name = "example.com" }
   ]
   ```
2. **腾讯云 CDN 侧（仅中国境内加速）**：
   - 加速域名 `cs.example.com`，加速区域选择 **`仅中国境内`（`mainland`）**。
   - 源站填 `cs-origin.example.com`，回源协议 `HTTPS`，**开启回源 SNI** 为 `cs-origin.example.com`。
   - **关键**：**关闭腾讯云 CDN 的全站强制 HTTPS 跳转**！否则会拦截 Agent 的纯 HTTP 请求。由 Worker 的 `CSLITE_FORCE_WEB_HTTPS = "true"` 自动完成“浏览器 301 跳转 HTTPS + Agent 路径保留 HTTP”的分层。
   - **缓存规则**：`/assets/*` 遵循源站（1 年不可变缓存）；`/`、`/index.html` 遵循源站；`/api/*`、`/health`、`/i`、`/u`、`/t-*` 不缓存（0 秒）。
3. **DNS 分线路解析（DNSPod）**：
   - `境内` 线路 → `CNAME` 指向腾讯云 CDN 分配域名
   - `默认`（境外）线路 → `CNAME` 指向 `cs-origin.example.com.`

> 分线路模式下海外直连不经过腾讯云 CDN，因此**不要**设置 `CSLITE_ORIGIN_SECRET`，改用 [Cloudflare WAF 规则](./security-hardening.md#二cloudflare-waf-自定义规则防扫描--防爆破) 防护。

---

## 4. 自动同步 Release 资产到 R2

在 GitHub 仓库配置以下 Actions Secrets 后，每次发布 tag（[`.github/workflows/release.yml`](../../.github/workflows/release.yml)）会自动触发资产同步：
- `CSLITE_SYNC_URL`：你的控制台地址（如 `https://cs.example.com`）
- `CSLITE_API_KEY`：未绑定设备的全局管理密钥（`ak_live_*`）
