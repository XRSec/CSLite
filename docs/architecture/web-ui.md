# Web 前端架构（Vue 3 SPA）

> **源码位置**: [`web/src/`](../../web/src/main.ts)、[`web/build.mjs`](../../web/build.mjs)

---

## 1. 构建与零外部依赖交付

前端基于 **Vue 3 + TypeScript + Vite/esbuild** 构建，由 [`web/build.mjs`](../../web/build.mjs) 输出到 [`server/src/ui-bundle.ts`](../../server/src/ui-bundle.ts)，无需独立静态托管或任何外部 CDN：

- **HTML 壳**（`/` 与 `/index.html`）：体积极小，响应头为 `Cache-Control: public, max-age=60, must-revalidate, no-transform` 与弱 `ETag`（保留 Cloudflare 边缘 ETag 协商能力）。
- **内容哈希静态资源**（`/assets/app.<hash>.js` 与 `/assets/app.<hash>.css`）：响应头为 `Cache-Control: public, max-age=31536000, immutable, no-transform`，浏览器与 CDN 可长效缓存。
- **脚本同步**：`web/build.mjs` 同时将 `agent/scripts/` 与 `agent/openwrt/lite/` 拼装为单文件脚本并写入 [`server/src/scripts-bundle.ts`](../../server/src/scripts-bundle.ts)。

---

## 2. 状态层与性能优化

- **统一 Composables**（`web/src/composables/`）：
  - `useSession.ts`：会话生命周期、用户切换隔离（`sessionEpoch`）与 401 自动重定向。
  - `useCachedQuery.ts`：按用户隔离的 SWR 本地缓存，消除页面切换时的白屏与串行等待。
  - `useFleet.ts`：设备与分组状态管理，配合服务端 `since` / `active_ids` 参数实现增量同步。
  - `useHealthHistory.ts`：集群总览与单机详情的 `1h / 24h / 7d / 30d` 健康时间轴查询。
  - `useDeviceTerminal.ts` / `useCommandPoller.ts`：在线终端与命令执行结果实时轮询。
  - `useKeepAliveView.ts`：配合 `<KeepAlive>` 保留视图滚动与筛选状态，并在切离路由时自动暂停轮询。
- **视图清单（`web/src/views/`）**：
  - `LoginView.vue`、`DashboardView.vue`、`DevicesView.vue`、`DeviceDetailView.vue`、`ConsoleView.vue`、`GroupsView.vue`、`CommandsView.vue`、`LogsView.vue`、`SettingsView.vue`。

---

## 3. 主题与双语国际化（i18n）

- **主题系统**：支持 `dark` / `light` / `system` 三态切换，持久化于 `localStorage`（`cslite_theme`），自动响应 `prefers-color-scheme`。
- **中英双语（`zh-CN` / `en-US`）**：
  - 实现位于 `web/src/i18n.ts`，持久化于 `localStorage`（`cslite_locale`）。
  - **默认语言检测**：未手动设置时自动读取 `navigator.languages` / `navigator.language`（中文前缀解析为 `zh-CN`，其余回退 `en-US`）。
  - **切换入口**：顶部栏右上角提供单图标语言切换按钮（移动端抽屉同步支持），设置页亦提供语言偏好切换，切换后立即响应式生效并同步 `<html lang>`。
