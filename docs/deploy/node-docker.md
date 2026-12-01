# Node.js 与 Docker 部署指南

适用于个人服务器、内网主机或自托管 VPS 场景，零外部中间件依赖。

---

## 1. 本地 Node.js（内置 `node:sqlite`）

**前置要求**：Node.js `>= 22.5`（直接调用内置 `node:sqlite`，无需编译 C++ 插件）。

```bash
# 1. 安装依赖
npm install

# 2. 构建前端与内嵌探针脚本
npm run build:web

# 3. 启动服务（默认数据库 ./data/cslite.db，默认端口 9000）
./node_modules/.bin/tsx server/src/entry-node.ts
```

开发热重载模式：

```bash
make dev
```

### 使用 MySQL 8.x 或 Turso

```bash
# MySQL 示例
export CSLITE_DB_DRIVER=mysql
export CSLITE_DB_DSN="mysql://user:pass@127.0.0.1:3306/cslite"
export CSLITE_ADMIN_PASSWORD="ChangeMeStrong!"
./node_modules/.bin/tsx server/src/entry-node.ts

# Turso / libSQL 示例
export CSLITE_DB_DRIVER=turso
export TURSO_DATABASE_URL="libsql://your-db-org.turso.io"
export TURSO_AUTH_TOKEN="your-turso-token"
./node_modules/.bin/tsx server/src/entry-node.ts
```

> 首次访问 `/api/*` 时 `ensureMigrated` 会自动完成建表与默认管理员初始化（`admin / admin`，可通过 `CSLITE_ADMIN_USERNAME` / `CSLITE_ADMIN_PASSWORD` 覆盖）。`GET /health` 零数据库开销。

---

## 2. Docker 部署

Dockerfile 位于 [`deploy/docker/Dockerfile`](../../deploy/docker/Dockerfile)，采用 `node:22-alpine` 多阶段构建并内置健康检查（端口 `9000`，持久化目录 `/app/data`）：

```bash
# 构建镜像
make docker-build

# 启动容器（SQLite 持久化到卷 cslite_data）
docker run -d \
  --name cslite \
  -p 9000:9000 \
  -v cslite_data:/app/data \
  -e CSLITE_ADMIN_USERNAME=admin \
  -e CSLITE_ADMIN_PASSWORD='ChangeMeStrong!' \
  -e CSLITE_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  -e PUBLIC_BASE_URL='https://cs.example.com' \
  -e CSLITE_FORCE_WEB_HTTPS=true \
  -e CSLITE_COOKIE_SECURE=true \
  cslite:latest

# 验证健康状态
curl http://127.0.0.1:9000/health
```

若使用外部 MySQL 或 Turso，追加 `-e CSLITE_DB_DRIVER=mysql -e CSLITE_DB_DSN=...` 或 `-e TURSO_DATABASE_URL=... -e TURSO_AUTH_TOKEN=...`。

---

## 3. 反向代理建议（Nginx / Caddy）

- 生产环境建议前置 Nginx 或 Caddy 终止 HTTPS，并透传 `X-Forwarded-Proto`、`X-Forwarded-Host`、`X-Forwarded-For`。
- 若需要支持嵌入式 Agent 纯 HTTP 接入，请在反代层同时监听 `80` 和 `443` 并转发到后端 `9000`，**不要在反代层配置全站 80 -> 443 强制跳转**，交由服务端 `CSLITE_FORCE_WEB_HTTPS=true` 自动对浏览器 301 跳转 HTTPS、对 Agent 路由保持 HTTP 直连。
