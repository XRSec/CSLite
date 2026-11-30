# Cloudflare Workers + D1 部署指南

将 Cslite 部署到 **Cloudflare Workers + D1** 是最省心、零服务器运维且成本最低的方案（Free Plan 每日包含 10 万次 Worker 请求与 D1 免费读写额度，非常适合个人或小团队长期运行）。

> **安全提示**：部署完成后，请务必阅读 [**安全加固与防扫描规则指南**](./security-hardening.md)，配置 WAF 防扫描规则、关闭公开注册并修改默认管理员密码。

---

## 如何选择：Fork 导入 vs 本地 Clone

| 部署方式 | 适用场景 | 优点 | 注意事项 |
| :--- | :--- | :--- | :--- |
| **方式 A：Fork 仓库 + GitHub 自动部署** | 不想在本机配环境、希望每次 `git push` 自动上线 | Cloudflare Workers Builds 自动拉取仓库并执行构建与发布 | 仍需先创建一次 D1 数据库并在 Cloudflare 控制台绑定 `DB` 与机密变量 |
| **方式 B：Clone 到本地 + Wrangler CLI 部署（推荐）** | 希望一键建库、导入旧数据、快速调试或配合腾讯云 CDN 分流 | 本地一条命令完成前端构建、D1 迁移、Secret 写入与上线 | 本机需安装 Node.js `>= 22.5` 与 `wrangler` |

---

## 方式 A：Fork 仓库并在 Cloudflare 控制台导入部署

1. **Fork 本仓库**到你自己的 GitHub 账号。
2. **创建 D1 数据库**：
   - 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) -> **Storage & Databases -> D1 SQL Database -> Create**。
   - 名称填 `cslite-db`，区域按主要节点位置选择（如 `APAC`）。
3. **导入仓库创建 Worker**：
   - 进入 **Workers & Pages -> Create -> Import a repository**，授权并选择你 Fork 的 `Cslite` 仓库。
   - 配置构建选项：
     - **Build command**：`npm install && npm run build:web`
     - **Deploy command**：`npx wrangler deploy --config server/wrangler.toml`
   - 确保 Fork 仓库里的 [`server/wrangler.toml`](../server/wrangler.toml) 中 `database_id` 已替换为第 2 步新建的 D1 `UUID`。
4. **配置环境变量与机密（Variables & Secrets）**：
   - 进入 Worker 的 **Settings -> Variables and Secrets**，添加：
     - `CSLITE_ADMIN_USERNAME`（加密 Secret，建议勿用 `admin`）
     - `CSLITE_ADMIN_PASSWORD`（加密 Secret，强密码）
     - `CSLITE_COOKIE_SECURE` = `"true"`
     - `CSLITE_ALLOW_REGISTRATION` = `"false"`（推荐，仅允许通过单机绑定密钥接入）
     - `CSLITE_HEARTBEAT_INTERVAL` = `"300"`
     - `CSLITE_POLL_INTERVAL` = `"60"`
     - `PUBLIC_BASE_URL` = `"https://你的访问域名"`
     - `TZ` = `"Asia/Shanghai"`
   - 在 **Settings -> Bindings** 确认变量名 `DB` 已绑定到 `cslite-db`。
5. **绑定自定义域名**：
   - 在 **Settings -> Domains & Routes -> Add -> Custom Domain** 绑定你在 Cloudflare 托管的域名（例如 `cs.example.com`）。
   - 注意：国内网络直接访问 `*.workers.dev` 通常会被阻断，**生产环境务必绑定自定义域名**。

---

## 方式 B：Clone 到本地通过 Wrangler CLI 部署（推荐）

### 1. 环境准备与登录

```bash
git clone https://github.com/XRSec/CSLite.git
cd CSLite
npm install
npx wrangler login
```

### 2. 创建 D1 数据库并更新 `server/wrangler.toml`

```bash
npx wrangler d1 create cslite-db
```

将输出的 `database_id` 填入 [`server/wrangler.toml`](../server/wrangler.toml)（完整参考模板见 [`server/wrangler.example.toml`](../server/wrangler.example.toml)）：

```toml
name = "cslite"
main = "src/entry-worker.ts"
compatibility_date = "2026-01-01"

[vars]
PUBLIC_BASE_URL = "https://cs.example.com"
CSLITE_COOKIE_SECURE = "true"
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
```

### 3. 写入敏感环境变量（Secrets）

```bash
npx wrangler secret put CSLITE_ADMIN_USERNAME --config server/wrangler.toml
npx wrangler secret put CSLITE_ADMIN_PASSWORD --config server/wrangler.toml
npx wrangler secret put CSLITE_ENCRYPTION_KEY --config server/wrangler.toml
```

### 4. 构建前端并部署 Worker

```bash
npm run build:web
npx wrangler deploy --config server/wrangler.toml
```

首次访问 `https://<你的域名>/api/system/info` 或打开首页登录时，服务端会自动通过 `ensureMigrated` 完成建表与管理员初始化，无需手工跑 SQL。

---

## 进阶：国内走腾讯云 CDN + 海外直连 Cloudflare（分线路加速）

如果你既有国内机器（路由器、国内 VPS）又有海外节点，可以采用「**国内走腾讯云 CDN（`Area: mainland`）、海外直连 Cloudflare**」的零浪费架构：

1. **Cloudflare 侧绑定两个入口**：
   - 在 `server/wrangler.toml` 中为 Worker 绑定一个独立回源域名（Custom Domain）以及主域名路由：
     ```toml
     routes = [
       { pattern = "cs-origin.example.com", custom_domain = true },
       { pattern = "cs.example.com/*", zone_name = "example.com" }
     ]
     ```
2. **腾讯云 CDN 侧（仅境内加速）**：
   - 添加加速域名 `cs.example.com`，**加速区域选择 `中国境内`（`mainland`）**，避免产生高昂的海外 CDN 流量费。
   - **源站配置**：`源站类型 = 域名`，填 `cs-origin.example.com`，回源协议 `HTTPS`，**开启回源 SNI** 并填写 `cs-origin.example.com`。
3. **DNS 分线路解析（如 DNSPod）**：
   - 将子域名 `cs.example.com` 的 NS 委托给 DNSPod（或在 DNSPod 管理主域名）：
     - **`境内` 线路** → `CNAME` 指向腾讯云 CDN 分配的 `cs.example.com.cdn.dnsv1.com.`
     - **`默认`（境外）线路** → `CNAME` 指向 `cs-origin.example.com.`

---

## 下一步：安全与防扫描设置

部署成功后，请立即按 [**安全加固与防扫描规则指南**](./security-hardening.md) 配置 Cloudflare WAF 扫描拦截规则、登录限频以及关闭未授权自动注册。
