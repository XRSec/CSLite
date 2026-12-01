# 腾讯云云函数 SCF + 腾讯云 CDN 部署指南

适用于希望全部基础设施落在腾讯云体系内的场景，推荐搭配 **外部 MySQL 8.x / Turso** + **腾讯云 CDN**。

> **成本提示**：Agent 周期轮询在 SCF 按量计费下会产生持续调用与 GB·s 费用。若偏好零固定成本与免费额度，优先参考 [Cloudflare Workers + D1 + R2 部署指南](./cloudflare-workers.md)。

---

## 1. 前置条件

1. 外部持久化数据库（**严禁在生产使用 SCF 本地 `/tmp` SQLite**）：
   - **MySQL 8.0+**（TencentDB MySQL 或自建 MySQL）
   - 或 **Turso / libSQL**（HTTP 无连接池开销）
2. 本地打包环境：Node.js `>= 22.5`。

---

## 2. 构建 SCF 部署包

```bash
npm install
make build-scf
```

构建产物位于 `deploy/scf/dist/cslite-scf.zip`，同时包含：
- **Web 函数入口**：`scf_bootstrap` + `index.mjs`（默认监听 `SCF_SERVER_PORT` / `9000`，推荐）
- **事件函数入口**：`scf.mjs`（导出 `main_handler`）
- 精简后的运行时依赖 `node_modules/`（含 `mysql2`）

---

## 3. 创建与配置 SCF 函数

1. 在腾讯云 SCF 控制台新建 **Web 函数**（运行环境 `Nodejs 20` / `Nodejs 18.15`，内存 `256 MB`，超时 `30s`）。
2. 上传 `deploy/scf/dist/cslite-scf.zip`，**关闭 CLS 日志投递**（避免额外索引与存储账单）。
3. 开启 **函数 URL（公网访问，免鉴权）**，并配置环境变量（模板见 [`deploy/scf/serverless.yml`](../../deploy/scf/serverless.yml)）：

```env
CSLITE_DB_DRIVER=mysql
MYSQL_HOST=你的数据库地址
MYSQL_PORT=3306
MYSQL_USER=cslite
MYSQL_PASSWORD=你的数据库密码
MYSQL_DATABASE=cslite
MYSQL_SSL=false

CSLITE_ADMIN_USERNAME=自定义管理员名
CSLITE_ADMIN_PASSWORD=强密码
CSLITE_ENCRYPTION_KEY=32位以上随机密钥
CSLITE_ALLOW_REGISTRATION=false

# CDN 回源鉴权与前后端 HTTPS 分层
CSLITE_ORIGIN_SECRET=64位随机字符串
PUBLIC_BASE_URL=https://cs.example.com
CSLITE_FORCE_WEB_HTTPS=true
CSLITE_COOKIE_SECURE=true

# 调大轮询与心跳周期以降低 SCF 调用成本
CSLITE_HEARTBEAT_INTERVAL=300
CSLITE_POLL_INTERVAL=60
TZ=Asia/Shanghai
```

---

## 4. 配置腾讯云 CDN 回源与缓存

1. **源站配置**：自有源填写 SCF 函数 URL 域名（去掉 `https://`），回源协议 `HTTPS`，**回源 HOST 必须填 SCF 函数 URL 域名**。
2. **回源鉴权头**：新增回源 HTTP 请求头 `X-CSLite-Origin-Secret = <与 CSLITE_ORIGIN_SECRET 一致>`，防止绕过 CDN 直刷 SCF。
3. **HTTP/HTTPS 分层**：**关闭 CDN 全站强制 HTTPS**，保留 HTTP/HTTPS 双协议回源，由 `CSLITE_FORCE_WEB_HTTPS=true` 对浏览器 301 跳 HTTPS、对 Agent 保持 HTTP 直连。
4. **缓存规则**：
   - `/assets/*`：遵循源站（1 年 `immutable` 缓存）
   - `/`、`/index.html`：遵循源站（60 秒 + 弱 ETag 协商）
   - `/api/*`、`/health`、`/i`、`/u`、`/agent-lite*`、`/t-*`：不缓存（0 秒），保留全部 Query String 与 `Cookie`/`Authorization`/`X-API-Key` 请求头。

---

## 5. 日常更新与验收

```bash
# 重新打包并仅更新函数代码（避免覆盖已有环境变量或重建 CLS）
make build-scf
tccli scf UpdateFunctionCode \
  --FunctionName cslite \
  --Namespace default \
  --Region ap-nanjing \
  --ZipFile "$(base64 < deploy/scf/dist/cslite-scf.zip | tr -d '\n')"

# 若前端有改动，刷新首页缓存
tccli cdn PurgePathCache --Paths '["https://cs.example.com/"]' --FlushType flush
```

验收清单：
1. 直连 SCF 函数 URL `/health`（不带回源头）应返回 `403`。
2. 请求 `https://cs.example.com/health` 应返回 `200` 且 `"runtime":"scf"`。
3. 请求 `http://cs.example.com/i` 应返回 `200`（不跳转 HTTPS）且包含 `Cache-Control: no-store`。
4. 浏览器访问 `http://cs.example.com/` 应 `301` 跳转至 `https://cs.example.com/`。
