# 权限与认证机制

> **实现源码**: [`server/src/middleware/auth.ts`](../../../server/src/middleware/auth.ts)、[`server/src/lib/crypto.ts`](../../../server/src/lib/crypto.ts)

---

## 1. 认证方式

除公开探针与引导路径（`/health`、`/api/system/info`、`/api/auth/login`、`/.well-known/mcp*`、`/`、`/assets/*`、`/i*`、`/u*`、`/agent-lite*`、`/openwrt/*`、`/t-XXXXXX`）外，所有 `/api/*` 与 `/mcp` 接口均需通过以下凭据之一认证：

1. **Session Cookie（Web UI）**
   - 登录 `POST /api/auth/login` 下发 `cslite_session=<token>; Path=/; HttpOnly; SameSite=Lax; Max-Age=<ttl>`（HTTPS 或 `CSLITE_COOKIE_SECURE=true` 时附带 `Secure`）。
   - **CSRF 校验**：Cookie 鉴权的非 `GET`/`HEAD`/`OPTIONS` 请求由 `verifyCsrf` 校验 `Origin`/`Referer` 与 `Host`/`X-Forwarded-Host` 一致，或要求 `Content-Type: application/json`。
2. **Bearer Session Token（CLI / 第三方）**
   - `Authorization: Bearer <session_token>`，不受 Cookie CSRF 限制。
3. **全局管理 API Key（`ak_live_*`）**
   - 请求头 `X-API-Key: ak_live_...` 或 `Authorization: Bearer ak_live_...`，`device_id` 为 `null`，可访问所属用户权限范围内的管理 API 与 `/mcp`。
4. **单机绑定 API Key（`ak_dev_*`）**
   - 绑定特定 `device_id`，**仅允许调用 `/api/agent/*`**；调用任何管理接口（`/api/devices`、`/api/commands`、`/mcp` 等）直接返回 `403`。

> 数据库仅存储 Session Token 与 API Key 的 **SHA-256 十六进制摘要**；密码采用 **PBKDF2-SHA256（100,000 次迭代 + 16 字节随机盐）**；单机密钥明文仅在配置 `CSLITE_ENCRYPTION_KEY` 时以 AES-GCM 密文存入 `api_keys.key_secret`。

---

## 2. 角色与权限矩阵

| 路由前缀 / 接口 | 认证要求 | 普通用户 (`role=0`) | 管理员 (`role=1`) |
| :--- | :--- | :--- | :--- |
| `GET /health`、`GET /api/system/info` | 公开 | ✓ | ✓ |
| `POST /api/auth/login`、`GET /t-XXXXXX` | 公开 | ✓ | ✓ |
| `POST /api/auth/logout`、`GET /api/auth/me`、`POST /api/auth/password` | `requireAuth` | ✓ | ✓ |
| `GET/POST /api/auth/key`、`DELETE /api/auth/key/:id` | `requireAuth` | 本人密钥 | 全部密钥 |
| `GET/POST /api/auth/user`、`DELETE /api/auth/user/:id` | `requireAuth` + `requireAdmin` | ✗ | ✓ |
| `/api/devices/*`、`/api/groups/*`、`/api/commands/*` | `requireAuth` | 本人资源 | 全部资源 |
| `GET /api/logs/command`、`device`、`download/:result_id` | `requireAuth` | 本人相关 | 全部日志 |
| `GET /api/logs/user` | `requireAuth` + `requireAdmin` | ✗ | ✓ |
| `GET /api/system/release-storage`、`PUT/PATCH /api/system/settings`、`POST /api/system/cleanup` | `requireAuth` + `requireAdmin` | ✗ | ✓ |
| `/api/agent/*` | `authenticateApiKey`（`ak_dev_*` 或 `ak_live_*`） | 绑定/本人设备 | 全部设备 |
| `/mcp` | `ak_live_*`（未绑定设备管理密钥） | 本人资源 | 全部资源 |
