# 错误码参考

> **契约来源**: [`shared/types.ts`](../../shared/types.ts)、[`server/src/lib/response.ts`](../../server/src/lib/response.ts)

---

## 统一响应信封 `ApiEnvelope<T>`

所有 `/api/*` 与 `/health` 响应均遵循统一 JSON 结构：

```json
{
  "code": 20000,
  "message": "OK",
  "data": {}
}
```

---

## 错误码一览

| 错误码 | 常量名 | HTTP 状态 | 触发场景与处理建议 |
| :--- | :--- | :--- | :--- |
| `20000` | `OK` | 200 / 201 | 请求成功 |
| `40001` | `INVALID_CREDENTIALS` | 401 | 登录凭据错误或修改密码时旧密码不匹配 |
| `40002` | `FORBIDDEN` | 403 | 非管理员访问管理员接口、操作他人资源、使用 `ak_dev_*` 调管理接口或 Cookie CSRF 校验失败 |
| `40003` | `UNAUTHORIZED` | 401 | 缺少凭据、Session 过期或 API Key 无效（前端自动清理状态并跳转 `#/login`） |
| `40004` | `VALIDATION_ERROR` | 400 / 413 | 参数缺失/越界、JSON 非法或请求体超过 `1 MiB` |
| `40005` | `NOT_FOUND` | 404 | 用户、API Key、分组或路由不存在 |
| `40006` | `CONFLICT` | 409 | 分组重名、删除自身账号或命令当前状态不允许该操作 |
| `40009` | `USER_EXISTS` | 409 | 创建用户时用户名已存在 |
| `40010` | `DEVICE_NOT_FOUND` | 404 | 设备或 Agent 不存在；Agent 收到 `40010` 时自动清除 `config.env` 中的注册身份并重新注册 |
| `40011` | `DEVICE_OFFLINE` | 409 | 契约预留：目标设备离线 |
| `40013` | `REGISTRATION_DISABLED` | 403 | 已关闭自动注册且未使用预绑定的 `ak_dev_*` 密钥 |
| `40020` | `EXECUTION_NOT_FOUND` | 404 | 命令、执行批次或单设备结果记录不存在 |
| `50001` | `INTERNAL_ERROR` | 500 | 未捕获服务端异常或数据库绑定缺失 |
| `60002` | `INVALID_CRON` | 400 | `cron` 命令缺少 `schedule` 或 5 字段表达式非法 |
