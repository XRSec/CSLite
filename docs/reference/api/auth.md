# 认证与用户 API

> **路由前缀**: `/api/auth`（源码：[`server/src/routes/auth.ts`](../../../server/src/routes/auth.ts)、短链：[`server/src/lib/auth-codes.ts`](../../../server/src/lib/auth-codes.ts)）

---

## 接口总览

| 方法 | 路径 | 权限 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | 公开 | 用户名密码登录，签发 `cslite_session` Cookie 与 `session_token` |
| `POST` | `/api/auth/logout` | 登录用户 | 销毁当前会话并清除 Cookie |
| `GET` | `/api/auth/me` | 登录用户 | 获取当前登录用户信息 |
| `POST` | `/api/auth/password` | 登录用户 | 修改当前用户密码并吊销其他会话 |
| `GET` | `/api/auth/key` | 登录用户 | 列出 API Key（含单机绑定信息与脱敏前缀） |
| `POST` | `/api/auth/key` | 登录用户 | 创建未绑定设备的全局管理密钥（`ak_live_*`，明文仅返回一次） |
| `DELETE` | `/api/auth/key/:id` | 登录用户 | 删除指定 API Key（普通用户仅限本人） |
| `GET` | `/api/auth/user` | 管理员 | 分页获取用户列表 |
| `POST` | `/api/auth/user` | 管理员 | 创建新用户（`role`: `0` 普通用户 / `1` 管理员） |
| `DELETE` | `/api/auth/user/:id` | 管理员 | 删除用户（禁止删除自身） |
| `GET` | `/t-:code` | 公开（限次/短效） | 6 位 TOTP 授权码短链兑换页（返回对应设备的安装指令） |

---

## 关键请求示例

### 登录：`POST /api/auth/login`
```json
{ "username": "admin", "password": "your-strong-password" }
```
成功响应（`200`）返回 `{ "user": UserDTO, "session_token": "..." }` 并写入 `Set-Cookie: cslite_session=...`。

### 修改密码：`POST /api/auth/password`
```json
{ "old_password": "old", "new_password": "new-strong-password" }
```

### 创建全局管理密钥：`POST /api/auth/key`
```json
{ "name": "mcp-automation" }
```
响应体中的 `data.api_key`（`ak_live_...`）仅在创建时返回一次，后续仅展示 `key_prefix`。单机绑定密钥（`ak_dev_...`）由设备绑定流程在 `/api/devices/*` 中自动生成。
