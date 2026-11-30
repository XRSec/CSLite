# 腾讯云云函数 SCF + 腾讯云 CDN 部署指南

本文介绍如何将 Cslite 服务端部署到 **腾讯云云函数（SCF）**（配合外部 MySQL 或 Turso），并前端接入 **腾讯云 CDN** 提供 HTTPS 与静态页面缓存加速。

> **计费与架构提醒**：Cslite 探针会按 `CSLITE_POLL_INTERVAL` 周期轮询指令，在 SCF 按量计费下会持续产生调用次数与 GB·s 资源时长费（6 台探针在 60s 轮询 / 300s 心跳下约 **¥0.25/天**）。如果更在意零费用运行，建议优先选择 [**Cloudflare Workers + D1 部署指南**](./deploy-workers.md)。  
> **安全提示**：上线后请务必阅读 [**安全加固与防扫描规则指南**](./security-hardening.md)，避免被公网扫描器刷爆函数调用量产生额外费用。

---

## 如何选择：Fork 仓库 vs 本地 Clone 打包

| 方式 | 适用场景 | 说明 |
| :--- | :--- | :--- |
| **方式 A：Fork 仓库 + GitHub Actions 自动构建** | 不想在本地配 Node/打包环境 | Fork 后可复用/扩展 `.github/workflows/` 自动产出 `cslite-scf.zip`，再上传 SCF 控制台 |
| **方式 B：Clone 到本地打包上传（推荐）** | 已有本地 Node 环境，需要最快验证与迭代 | 一条 `npm run build:scf` 产出 `1.4 MB` 单包 `deploy/scf/dist/cslite-scf.zip`，直接上传即可 |

---

## 前置条件

1. 一个外部持久化数据库（**不要使用 SCF 本地 `/tmp` SQLite**，函数实例回收会丢数据）：
   - **MySQL 8.0+**（如腾讯云 MySQL、SQLPub 或自建 MySQL）
   - 或 **Turso / libSQL**（HTTP 连接，适合无持久连接的 Serverless 环境）
2. 本地环境（方式 B）：Node.js `>= 22.5`。

---

## 第一步：构建 SCF 部署包

在项目根目录执行：

```bash
git clone https://github.com/XRSec/CSLite.git
cd CSLite
npm install
npm run build:scf
```

构建完成后会在 `deploy/scf/dist/` 生成精简后的单包产物：
- `deploy/scf/dist/cslite-scf.zip`（包含 `scf_bootstrap`、`index.mjs`、`scf.mjs` 与精简后的 `mysql2` 依赖）

---

## 第二步：在腾讯云控制台创建云函数（SCF）

1. 登录 **腾讯云 SCF 控制台**，地域建议选择离数据库和主要节点较近的地域（如 `华东地区（南京）`）。
2. **新建函数 -> 自定义创建**：
   - **函数类型**：`Web 函数`（或 `事件函数` 搭配 `scf.main_handler`，推荐 **Web 函数**，直接以 [`deploy/scf/scf_bootstrap`](../deploy/scf/scf_bootstrap) 监听 `9000` 端口）
   - **运行环境**：`Nodejs 18.15`（或 `Nodejs 20`）
   - **函数代码**：选择「本地上传 zip 包」，上传上一步生成的 `deploy/scf/dist/cslite-scf.zip`
   - **内存**：`256 MB`（足够日常数十台节点；无需开太大以节省 GB·s 费用）
   - **执行超时时间**：`30 秒`
   - **日志配置**：**建议关闭 CLS 日志投递**（避免 CLS 存储/索引产生额外账单）

3. **配置环境变量**（参考模板 [`deploy/scf/serverless.yml`](../deploy/scf/serverless.yml)）：

```env
# 数据库配置（MySQL 示例）
CSLITE_DB_DRIVER=mysql
MYSQL_HOST=你的数据库地址
MYSQL_PORT=3306
MYSQL_USER=cslite
MYSQL_PASSWORD=你的数据库密码
MYSQL_DATABASE=cslite
MYSQL_SSL=false

# 管理员与安全配置（务必修改默认密码）
CSLITE_ADMIN_USERNAME=自定义管理员名
CSLITE_ADMIN_PASSWORD=强密码
CSLITE_ENCRYPTION_KEY=32位以上随机密钥
CSLITE_ALLOW_REGISTRATION=false

# 建议配合 CDN 回源鉴权，防止绕过 CDN 直刷 SCF
CSLITE_ORIGIN_SECRET=64位随机字符串
PUBLIC_BASE_URL=https://你的加速域名
CSLITE_COOKIE_SECURE=true

# 轮询与心跳周期（适当调大可显著降低 SCF 调用次数与费用）
CSLITE_HEARTBEAT_INTERVAL=300
CSLITE_POLL_INTERVAL=60
TZ=Asia/Shanghai
```

4. 创建并启用 **函数 URL（公网访问）**，记下生成的 `https://<id>.ap-nanjing.tencentscf.com` 域名。

---

## 第三步：配置腾讯云 CDN 加速与回源鉴权

1. 登录 **腾讯云 CDN 控制台 -> 域名管理 -> 添加域名**：
   - **加速域名**：如 `cs.example.com`
   - **加速区域**：若主要面向国内设备，**强烈建议选 `仅中国境内`**（单价更低且避免被海外扫描器白刷海外流量）
   - **源站类型**：`自有源（域名）`，填写 SCF 函数 URL 域名（不带 `https://`）
   - **回源协议**：`HTTPS`
2. **配置回源鉴权请求头（强烈建议）**：
   - 在 CDN 域名 **回源配置 -> 回源 HTTP 请求头** 添加：
     - `X-CSLite-Origin-Secret` = `<与 SCF CSLITE_ORIGIN_SECRET 一致的值>`
   - 配置后，任何人绕过 CDN 直接访问 `.tencentscf.com` 函数 URL 都会在最外层返回 `403`（不消耗数据库也不走业务路由）。
3. **验证上线**：

```bash
curl -fsS https://你的加速域名/health
# 返回 {"code":20000,"message":"OK","data":{"status":"ok","runtime":"scf",...}}
```

---

## 日常更新流程

后续更新代码只需重新打包并上传覆盖代码包（无需改环境变量，也不会重置数据库）：

```bash
npm run build:scf
```

上传 `deploy/scf/dist/cslite-scf.zip` 后，在腾讯云 CDN 控制台刷新首页缓存（`https://你的加速域名/`）即可生效。

---

## 下一步：安全与防扫描设置

请务必继续阅读 [**安全加固与防扫描规则指南**](./security-hardening.md)，配置腾讯云 CDN 频次限制、异常 UA/路径封禁与用量封顶，防止恶意扫描产生意外扣费。
