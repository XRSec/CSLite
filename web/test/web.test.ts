/// <reference types="node" />
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { commandSourceBadge, commandSourceMeta, healthTimelineHtml, osBadge, statusBadge, uptimeDotsHtml } from '../src/components/badges';
import { networkBarChartHtml, singleBarChartHtml } from '../src/components/charts';
import { paramsFromCreateResponse } from '../src/components/install-modal';
import { hTr, ipCopyHtml } from '../src/components/ui';
import {
  clearFleetCache,
  createRef,
  loadCachedHealthHistory,
  loadFleetSnapshot,
  loadViewCache,
  mergeFleetSnapshot,
  saveCachedHealthHistory,
  saveViewCache,
} from '../src/lib/fleet-cache';
import { derivePollHealth, derivePollHealthSlots } from '../src/lib/poll-health';
import {
  applyTheme,
  clearCachedDeployKey,
  clearHostTabs,
  closeHostTab,
  DEPLOY_KEY_STORE,
  getTelemetrySeries,
  loadCachedDeployKey,
  loadTimezonePref,
  openHostTab,
  pushTelemetrySample,
  resolveDisplayTimeZone,
  resolveTheme,
  saveCachedDeployKey,
  setTimezonePref,
  state,
  syncActiveTimeZone,
  TIMEZONE_PREF_KEY,
  toggleTheme,
} from '../src/state';
import {
  buildInstallCommands,
  buildNoCurlInstallCommands,
  clampPercent,
  computeDiffLines,
  cronLabel,
  deviceGroupIds,
  esc,
  formatBytes,
  formatDate,
  formatDuration,
  formatMemory,
  formatRelativeTime,
  formatRelativeZh,
  getActiveTimeZone,
  isValidTimeZone,
  platformMeta,
  setActiveTimeZone,
  stripAnsi,
  substituteInstallTokens,
  TIMEZONE_PRESETS,
} from '../src/utils';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..');

describe('web/src/utils', () => {
  it('esc escapes HTML special characters and handles nullish inputs', () => {
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
    expect(esc(42)).toBe('42');
    expect(esc('<script>alert("xss" & \'1\')</script>')).toBe(
      '&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;1&#39;)&lt;/script&gt;',
    );
    expect(esc('host "a" <b&c>')).toBe('host &quot;a&quot; &lt;b&amp;c&gt;');
  });

  it('stripAnsi strips CSI/OSC escapes and normalizes CRLF', () => {
    expect(stripAnsi('\x1b[32mOK\x1b[0m\r\nnext\rline')).toBe('OK\nnext\nline');
    expect(stripAnsi('\x1b]0;title\x07output')).toBe('output');
  });

  it('formatBytes and formatMemory format human-readable sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1048576)).toBe('1 MB');
    expect(formatBytes(-1)).toBe('--');
    expect(formatBytes(null)).toBe('--');

    expect(formatMemory(512)).toBe('512 MB');
    expect(formatMemory(2048)).toBe('2 GB');
    expect(formatMemory(null)).toBe('--');
  });

  it('formatDuration formats seconds into s/m/h/d', () => {
    expect(formatDuration(0)).toBe('0s');
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(192)).toBe('3m 12s');
    expect(formatDuration(8100)).toBe('2h 15m');
    expect(formatDuration(90000)).toBe('1d 1h');
    expect(formatDuration(undefined)).toBe('--');
  });

  it('formatDate, timezone helpers, deviceGroupIds, and formatRelativeTime handle valid and invalid inputs', () => {
    expect(formatDate(null)).toBe('--');
    expect(formatDate('not-a-date')).toBe('--');
    const formatted = formatDate('2026-06-15T10:20:30Z');
    expect(formatted).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    expect(TIMEZONE_PRESETS.some(([z]) => z === 'Asia/Shanghai')).toBe(true);
    expect(TIMEZONE_PRESETS.some(([z]) => z === 'UTC')).toBe(true);
    expect(isValidTimeZone('Asia/Shanghai')).toBe(true);
    expect(isValidTimeZone('UTC')).toBe(true);
    expect(isValidTimeZone('America/New_York')).toBe(true);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('browser')).toBe(false);
    expect(isValidTimeZone('Invalid/Nowhere')).toBe(false);

    expect(formatDate('2026-06-15T10:20:30Z', 'UTC')).toBe('2026-06-15 10:20:30');
    expect(formatDate('2026-06-15T10:20:30Z', 'Asia/Shanghai')).toBe('2026-06-15 18:20:30');
    expect(formatDate('2026-06-15T10:20:30Z', 'America/New_York')).toBe('2026-06-15 06:20:30');
    expect(formatDate('2026-01-15T10:20:30Z', 'America/New_York')).toBe('2026-01-15 05:20:30');
    expect(formatDate('2026-06-15T16:00:00Z', 'Asia/Shanghai')).toBe('2026-06-16 00:00:00');

    try {
      setActiveTimeZone('Asia/Shanghai');
      expect(getActiveTimeZone()).toBe('Asia/Shanghai');
      expect(formatDate('2026-06-15T10:20:30Z')).toBe('2026-06-15 18:20:30');
      expect(formatDate('2026-06-15T10:20:30Z', 'UTC')).toBe('2026-06-15 10:20:30');
      setActiveTimeZone('Invalid/Zone');
      expect(getActiveTimeZone()).toBeNull();
    } finally {
      setActiveTimeZone(null);
      expect(getActiveTimeZone()).toBeNull();
    }

    expect(deviceGroupIds({})).toEqual([]);
    expect(deviceGroupIds({ group_id: null })).toEqual([]);
    expect(deviceGroupIds({ group_id: 'g1' })).toEqual(['g1']);
    expect(deviceGroupIds({ group_id: 'g1', group_ids: ['g2', 'g1', 'g2', ''] })).toEqual(['g2', 'g1']);
    expect(deviceGroupIds({ group_ids: ['g3', 'g3'] })).toEqual(['g3']);

    const base = Date.parse('2026-06-15T12:00:00Z');
    expect(formatRelativeTime('2026-06-15T11:59:55Z', base)).toBe('just now');
    expect(formatRelativeTime('2026-06-15T11:59:30Z', base)).toBe('30s ago');
    expect(formatRelativeTime('2026-06-15T11:45:00Z', base)).toBe('15m ago');
    expect(formatRelativeTime('2026-06-15T09:00:00Z', base)).toBe('3h ago');
    expect(formatRelativeTime('2026-06-13T12:00:00Z', base)).toBe('2d ago');
    expect(formatRelativeTime('', base)).toBe('never');

    expect(formatRelativeZh('2026-06-15T11:59:55Z', base)).toBe('刚刚');
    expect(formatRelativeZh('2026-06-15T11:45:00Z', base)).toBe('15分钟前');
    expect(formatRelativeZh('', base)).toBe('从未');
  });

  it('cronLabel produces human-readable descriptions for cron expressions', () => {
    expect(cronLabel('* * * * *')).toBe('Every minute');
    expect(cronLabel('*/5 * * * *')).toBe('Every 5 minutes');
    expect(cronLabel('*/10 * * * *')).toBe('Every 10 minutes');
    expect(cronLabel('0 * * * *')).toBe('Hourly (at :00)');
    expect(cronLabel('0 3 * * *')).toBe('Daily at 03:00');
    expect(cronLabel('0 2 * * 0')).toBe('Weekly (Sun 02:00)');
    expect(cronLabel('30 */2 * * *')).toBe('Every 2h at :30');
    expect(cronLabel('15 4 * * 1')).toBe('Weekly (Mon 04:15)');
    expect(cronLabel(null)).toBe('--');
  });

  it('platformMeta, clampPercent, and computeDiffLines behave cleanly', () => {
    expect(platformMeta('linux/amd64').key).toBe('linux');
    expect(platformMeta('openwrt-23.05').key).toBe('openwrt');
    expect(platformMeta('darwin/arm64').key).toBe('macos');
    expect(platformMeta('windows').key).toBe('windows');
    expect(platformMeta('android').key).toBe('android');
    expect(platformMeta('android').label).toBe('Android');
    expect(platformMeta('linux/android').key).toBe('android');
    expect(platformMeta('unix').key).toBe('unix');
    expect(platformMeta('unix').label).toBe('UNIX');

    expect(clampPercent(-5)).toBe(0);
    expect(clampPercent(120)).toBe(100);
    expect(clampPercent(Number.NaN)).toBe(0);

    expect(computeDiffLines('a\nb', 'a\nb').identical).toBe(true);
    const diff = computeDiffLines('a\nb', 'a\nc');
    expect(diff.identical).toBe(false);
    expect(diff.lines.some((l) => l.kind === 'del' && l.text === 'b')).toBe(true);
    expect(diff.lines.some((l) => l.kind === 'add' && l.text === 'c')).toBe(true);
  });

  it('buildInstallCommands generates compact 3-family script commands, no-curl fallbacks, and substitutes API keys cleanly', () => {
    const origin = 'https://ctrl.example.com';
    const agentOrigin = 'http://ctrl.example.com';
    const hostOrigin = 'ctrl.example.com';
    const base = buildInstallCommands({
      deviceId: 'dev_123',
      name: "edge 'router' \"01\"",
      origin,
    });

    expect(Object.keys(base).sort()).toEqual(['android', 'unix', 'windows']);
    expect(base.unix).toBe(`curl ${hostOrigin}/i | sh -s -- YOUR_API_KEY dev_123`);
    expect(base.windows).toBe(`$k="YOUR_API_KEY";$d="dev_123";irm ${hostOrigin}/i.ps1|iex`);
    expect(base.android).toBe(`curl ${hostOrigin}/ia | sh -s -- YOUR_API_KEY dev_123`);
    for (const cmd of Object.values(base)) {
      expect(cmd).not.toContain('(');
      expect(cmd).not.toContain(')');
    }

    const keyed = buildInstallCommands({
      deviceId: 'dev_123',
      name: 'node-01',
      origin,
      apiKey: 'ak_live_$99abc',
    });
    expect(keyed.unix).toBe(`curl ${hostOrigin}/i | sh -s -- ak_live_$99abc dev_123`);
    expect(keyed.windows).toBe(`$k="ak_live_$99abc";$d="dev_123";irm ${hostOrigin}/i.ps1|iex`);
    expect(keyed.android).toBe(`curl ${hostOrigin}/ia | sh -s -- ak_live_$99abc dev_123`);

    const fromServer = buildInstallCommands({
      deviceId: 'dev_123',
      name: 'node-01',
      origin,
      apiKey: 'ak_live_srv',
      serverCommands: {
        unix: base.unix,
        windows: base.windows,
        android: base.android,
      },
    });
    expect(fromServer.unix).toBe(`curl ${hostOrigin}/i | sh -s -- ak_live_srv dev_123`);
    expect(fromServer.windows).toBe(`$k="ak_live_srv";$d="dev_123";irm ${hostOrigin}/i.ps1|iex`);
    expect(fromServer.android).toBe(`curl ${hostOrigin}/ia | sh -s -- ak_live_srv dev_123`);

    const unixAlts = buildNoCurlInstallCommands('unix', origin, 'dev_123', 'ak_live_$99abc');
    expect(unixAlts.map((x) => x.command)).toEqual([
      `wget -qO- ${hostOrigin}/i | sh -s -- ak_live_$99abc dev_123`,
      `uclient-fetch -qO- ${hostOrigin}/i | sh -s -- ak_live_$99abc dev_123`,
    ]);
    const androidAlts = buildNoCurlInstallCommands('android', origin, 'dev_123');
    expect(androidAlts.map((x) => x.command)).toEqual([
      `wget -qO- ${hostOrigin}/ia | sh -s -- YOUR_API_KEY dev_123`,
    ]);
    expect(buildNoCurlInstallCommands('windows', origin, 'dev_123')).toEqual([]);

    expect(
      substituteInstallTokens(
        'cslite-agent install --server "<SERVER_URL>" --key <YOUR_API_KEY>',
        origin,
        'ak_live_xyz',
      ),
    ).toBe(`cslite-agent install --server "${origin}" --key ak_live_xyz`);
  });

  it('Collie state helpers manage theme, max-6 host tabs, and 40-bar telemetry ring buffer', () => {
    expect(resolveTheme('dark')).toBe('dark');
    expect(resolveTheme('light')).toBe('light');
    expect(resolveTheme('system')).toBe('dark');

    applyTheme('dark');
    expect(state.theme).toBe('dark');
    expect(toggleTheme()).toBe('light');
    expect(toggleTheme()).toBe('system');
    expect(toggleTheme()).toBe('dark');

    clearHostTabs();
    for (let i = 1; i <= 7; i++) {
      openHostTab({ id: `dev_${i}`, name: `host-${i}`, platform: 'linux', status: 'online' });
    }
    expect(state.hostTabs.length).toBe(6);
    expect(state.hostTabs[0].id).toBe('dev_2');
    expect(state.hostTabs[5].id).toBe('dev_7');

    openHostTab({ id: 'dev_3', name: 'host-3-updated', platform: 'openwrt', status: 'offline' });
    expect(state.hostTabs.length).toBe(6);
    expect(state.hostTabs.find((t) => t.id === 'dev_3')?.name).toBe('host-3-updated');

    closeHostTab('dev_3');
    expect(state.hostTabs.length).toBe(5);
    expect(state.hostTabs.some((t) => t.id === 'dev_3')).toBe(false);
    clearHostTabs();

    const sampleMetrics = {
      cpu_usage: 42,
      memory_used: 512,
      memory_total: 2048,
      disk_usage: 35,
      network_in: 120,
      network_out: 45,
    };
    const initialSeries = getTelemetrySeries('dev_ring_test', sampleMetrics);
    expect(initialSeries.length).toBe(40);
    expect(initialSeries.filter((s) => !s.seeded).length).toBe(1);

    for (let i = 0; i < 45; i++) {
      pushTelemetrySample('dev_ring_test', { ...sampleMetrics, cpu_usage: i }, 1000 + i * 5000);
    }
    const fullSeries = getTelemetrySeries('dev_ring_test');
    expect(fullSeries.length).toBe(40);
    expect(fullSeries.every((s) => !s.seeded)).toBe(true);
    expect(fullSeries[0].cpu).toBe(5);
    expect(fullSeries[39].cpu).toBe(44);
  });

  it('Collie timezone preference resolves browser, server, and IANA overrides cleanly', () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const prevSys = state.systemInfo;
    const prevPref = state.timezonePref;
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    try {
      state.systemInfo = {
        version: '1.0.0',
        runtime: 'node',
        db_dialect: 'sqlite',
        allow_registration: false,
        heartbeat_interval: 300,
        poll_interval: 60,
        timezone: 'Asia/Shanghai',
        server_time: '2026-06-15T10:20:30Z',
      };
      setTimezonePref('server');
      expect(resolveDisplayTimeZone()).toBe('Asia/Shanghai');
      expect(syncActiveTimeZone()).toBe('Asia/Shanghai');
      expect(formatDate('2026-06-15T10:20:30Z')).toBe('2026-06-15 18:20:30');

      setTimezonePref('browser');
      expect(resolveDisplayTimeZone()).toBeNull();
      expect(getActiveTimeZone()).toBeNull();

      setTimezonePref('America/New_York');
      expect(loadTimezonePref()).toBe('America/New_York');
      expect(resolveDisplayTimeZone()).toBe('America/New_York');
      expect(formatDate('2026-06-15T10:20:30Z')).toBe('2026-06-15 06:20:30');

      store.set(TIMEZONE_PREF_KEY, 'Invalid/TZ');
      expect(loadTimezonePref()).toBe('server');
    } finally {
      state.systemInfo = prevSys;
      state.timezonePref = prevPref;
      setActiveTimeZone(null);
      if (prevDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevDesc);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it('deploy key cache persists per userId and clears cleanly', () => {
    const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    try {
      expect(loadCachedDeployKey(1)).toBeNull();

      saveCachedDeployKey('key_1', 'ak_live_abc123', 1);
      expect(loadCachedDeployKey(1)).toEqual({ id: 'key_1', key: 'ak_live_abc123' });
      expect(loadCachedDeployKey()).toEqual({ id: 'key_1', key: 'ak_live_abc123' });
      expect(loadCachedDeployKey(2)).toBeNull();

      globalThis.localStorage.setItem(DEPLOY_KEY_STORE, '{bad-json');
      expect(loadCachedDeployKey(1)).toBeNull();
      globalThis.localStorage.setItem(DEPLOY_KEY_STORE, JSON.stringify({ id: '', key: 'ak_x' }));
      expect(loadCachedDeployKey(1)).toBeNull();

      saveCachedDeployKey('key_2', 'ak_live_xyz789', 1);
      expect(loadCachedDeployKey(1)).toEqual({ id: 'key_2', key: 'ak_live_xyz789' });

      clearCachedDeployKey();
      expect(loadCachedDeployKey(1)).toBeNull();
    } finally {
      if (prevDesc) {
        Object.defineProperty(globalThis, 'localStorage', prevDesc);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });

  it('deploy key paramsFromCreateResponse forwards bound apiKey and apiKeyPrefix', () => {
    const params = paramsFromCreateResponse(
      {
        id: 'dev_bound_1',
        name: 'edge-01',
        platform: 'unix',
        api_key: 'ak_live_bound_secret',
        api_key_id: 'key_bound_1',
        api_key_prefix: 'ak_live_boun...',
        install_command: 'curl -fsSL https://ctrl.example.com/i | sh -s -- ak_live_bound_secret dev_bound_1',
        install_commands: {
          unix: 'curl -fsSL https://ctrl.example.com/i | sh -s -- ak_live_bound_secret dev_bound_1',
        },
        expires_at: '2026-12-01T00:00:00Z',
      },
      'edge-01',
      'unix',
    );
    expect(params).toEqual({
      deviceId: 'dev_bound_1',
      name: 'edge-01',
      platform: 'unix',
      apiKey: 'ak_live_bound_secret',
      apiKeyPrefix: 'ak_live_boun...',
      installCommand: 'curl -fsSL https://ctrl.example.com/i | sh -s -- ak_live_bound_secret dev_bound_1',
      installCommands: {
        unix: 'curl -fsSL https://ctrl.example.com/i | sh -s -- ak_live_bound_secret dev_bound_1',
      },
      expiresAt: '2026-12-01T00:00:00Z',
    });
  });

  it('Collie chart and badge renderers produce 40-bar SVG and escape XSS payloads', () => {
    const samples = getTelemetrySeries('dev_chart_test', {
      cpu_usage: 55,
      memory_used: 1024,
      memory_total: 4096,
      disk_usage: 20,
      network_in: 200,
      network_out: 80,
    });
    const cpuSvg = singleBarChartHtml({ samples, pick: (s) => s.cpu, label: '<CPU>' });
    expect((cpuSvg.match(/class="cbar-slot"/g) ?? []).length).toBe(40);
    expect(cpuSvg).toContain('&lt;CPU&gt;');

    const netBoth = networkBarChartHtml(samples, 'both');
    expect((netBoth.match(/class="cbar-slot"/g) ?? []).length).toBe(40);
    const netTx = networkBarChartHtml(samples, 'tx');
    expect((netTx.match(/class="cbar-slot"/g) ?? []).length).toBe(40);

    expect(osBadge('openwrt')).toContain('os-openwrt');
    expect(statusBadge('<script>')).toContain('&lt;script&gt;');

    expect(commandSourceMeta('cron', 'nightly')).toMatchObject({ label: 'Cron 周期' });
    expect(commandSourceMeta('once', 'oneoff')).toMatchObject({ label: '一次性预约' });
    expect(commandSourceMeta('immediate', 'quick: ls')).toMatchObject({ label: '在线终端' });
    expect(commandSourceMeta('immediate', 'fleet: df -h')).toMatchObject({ label: '批量执行' });
    expect(commandSourceMeta('immediate', 'health-probe: router')).toMatchObject({ label: '健康检测' });
    expect(commandSourceMeta('immediate', 'diag-net: router')).toMatchObject({ label: '系统诊断' });
    expect(commandSourceMeta('immediate', 'custom')).toMatchObject({ label: '即时指令' });
    expect(commandSourceBadge('cron', 'test')).toContain('Cron 周期');
  });

  it('derivePollHealth aligns passive polling activity thresholds cleanly', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    const active = derivePollHealth({ status: 'online', last_seen: '2026-06-15T11:58:35Z' }, now);
    expect(active).toMatchObject({ score: 100, label: '健康 · 轮询活跃', tone: 'ok' });

    const busyActive = derivePollHealth({ status: 'busy', last_seen: '2026-06-15T11:59:50Z' }, now);
    expect(busyActive).toMatchObject({ score: 100, label: '健康 · 轮询活跃', tone: 'ok' });

    const slow = derivePollHealth({ status: 'online', last_seen: '2026-06-15T11:57:00Z' }, now);
    expect(slow).toMatchObject({ score: 65, label: '延迟 · 轮询变慢', tone: 'warn' });

    const stale = derivePollHealth({ status: 'online', last_seen: '2026-06-15T11:50:00Z' }, now);
    expect(stale).toMatchObject({ score: 25, label: '超时 · 久未轮询', tone: 'err' });

    const offline = derivePollHealth({ status: 'offline', last_seen: '2026-06-15T11:59:59Z' }, now);
    expect(offline).toMatchObject({ score: 0, label: '离线 · 无轮询请求', tone: 'err' });
  });

  it('derivePollHealthSlots and uptimeDotsHtml render N-capsule Uptime-style strips', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');

    const fresh = derivePollHealthSlots(
      { status: 'online', last_seen: '2026-06-15T11:59:30Z', created_at: '2026-06-15T11:57:30Z' },
      12,
      now,
    );
    expect(fresh).toHaveLength(12);
    expect(fresh.slice(0, 9).every((s) => s === 'empty')).toBe(true);
    expect(fresh.slice(9).every((s) => s === 'ok')).toBe(true);

    const full24 = derivePollHealthSlots(
      { status: 'online', last_seen: '2026-06-15T11:59:45Z', created_at: '2026-06-15T10:00:00Z' },
      24,
      now,
    );
    expect(full24).toHaveLength(24);
    expect(full24.every((s) => s === 'ok')).toBe(true);

    const delayed = derivePollHealthSlots(
      { status: 'online', last_seen: '2026-06-15T11:57:00Z' },
      12,
      now,
    );
    expect(delayed.slice(0, 10).every((s) => s === 'ok')).toBe(true);
    expect(delayed.slice(10).every((s) => s === 'warn')).toBe(true);

    const offSeen = derivePollHealthSlots(
      { status: 'offline', last_seen: '2026-06-15T11:57:30Z' },
      12,
      now,
    );
    expect(offSeen.slice(0, 9).every((s) => s === 'ok')).toBe(true);
    expect(offSeen.slice(9).every((s) => s === 'err')).toBe(true);

    const offNever = derivePollHealthSlots({ status: 'offline', last_seen: '' }, 12, now);
    expect(offNever).toHaveLength(12);
    expect(offNever.every((s) => s === 'empty')).toBe(true);

    const strip12 = uptimeDotsHtml(delayed, { label: '状态 <script>' });
    expect((strip12.match(/class="up-dot /g) ?? []).length).toBe(12);
    expect(strip12).toContain('role="img"');
    expect(strip12).toContain('aria-label="状态 &lt;script&gt;"');

    const strip24 = uptimeDotsHtml(full24, { lg: true, label: '近24分钟' });
    expect((strip24.match(/class="up-dot /g) ?? []).length).toBe(24);
    expect(strip24).toContain('up-strip up-lg');
  });

  it('derivePollHealth and derivePollHealthSlots adapt thresholds to server poll/heartbeat schedule', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    const seen400sAgo = '2026-06-15T11:53:20Z';
    const seen900sAgo = '2026-06-15T11:45:00Z';

    // Under 1m/5m (60s/300s), 400s stale is err
    expect(
      derivePollHealth({ status: 'online', last_seen: seen400sAgo }, now, { pollInterval: 60, heartbeatInterval: 300 }),
    ).toMatchObject({ tone: 'err', score: 25 });

    // Under 5m/15m (300s/900s), 400s stale is still healthy (< 465s), and 900s is warn
    expect(
      derivePollHealth({ status: 'online', last_seen: seen400sAgo }, now, { pollInterval: 300, heartbeatInterval: 900 }),
    ).toMatchObject({ tone: 'ok', score: 100 });
    expect(
      derivePollHealth({ status: 'online', last_seen: seen900sAgo }, now, { pollInterval: 300, heartbeatInterval: 900 }),
    ).toMatchObject({ tone: 'warn', score: 65 });

    const slots5m = derivePollHealthSlots({ status: 'online', last_seen: seen400sAgo }, 12, now, 300);
    expect(slots5m.every((s) => s === 'ok')).toBe(true);

    const dots5m = uptimeDotsHtml(slots5m, { windowSec: 300 });
    expect(dots5m).toContain('约 5 分钟前');
    expect(dots5m).toContain('约 55 分钟前');

    // Asymmetric 1m/10m (60s/600s): 350s stale must stay 'warn' in both derivePollHealth and derivePollHealthSlots
    const seen350sAgo = '2026-06-15T11:54:10Z';
    expect(
      derivePollHealth({ status: 'online', last_seen: seen350sAgo }, now, { pollInterval: 60, heartbeatInterval: 600 }),
    ).toMatchObject({ tone: 'warn', score: 65 });
    const slotsAsym = derivePollHealthSlots({ status: 'online', last_seen: seen350sAgo }, 12, now, 60, 600);
    expect(slotsAsym.includes('err')).toBe(false);
    expect(slotsAsym.at(-1)).toBe('warn');

    // Shorter custom heartbeat (60s/180s): 250s stale must be 'err' in BOTH derivePollHealth and derivePollHealthSlots
    const seen250sAgo = '2026-06-15T11:55:50Z';
    expect(
      derivePollHealth({ status: 'online', last_seen: seen250sAgo }, now, { pollInterval: 60, heartbeatInterval: 180 }),
    ).toMatchObject({ tone: 'err', score: 25 });
    const slotsShortHb = derivePollHealthSlots({ status: 'online', last_seen: seen250sAgo }, 12, now, 60, 180);
    expect(slotsShortHb.at(-1)).toBe('err');
  });

  it('hTr inherits data-lbl for string and 2-tuple cells while honoring 3-tuple overrides and suppression', () => {
    const labels = ['状态', '主机', '输出', '操作 "X"', ''];
    const html = hTr(
      [
        '<span>online</span>',
        ['node-01', 'nw'],
        ['hidden-label', 'txs', ''],
        ['custom', 'mono', '自定义 <标签>'],
        ['<button>详情</button>', 'tr'],
      ],
      labels,
    );

    expect(html).toBe(
      '<tr>' +
        '<td data-lbl="状态"><span>online</span></td>' +
        '<td class="nw" data-lbl="主机">node-01</td>' +
        '<td class="txs">hidden-label</td>' +
        '<td class="mono" data-lbl="自定义 &lt;标签&gt;">custom</td>' +
        '<td class="tr"><button>详情</button></td>' +
        '</tr>',
    );
    expect(hTr(['plain', ['styled', 'cls']])).toBe('<tr><td>plain</td><td class="cls">styled</td></tr>');
  });

  it('ipCopyHtml and healthTimelineHtml render direct copy targets and timeline tooltips with XSS escaping', () => {
    expect(ipCopyHtml('')).toBe('<span class="mut">—</span>');
    expect(ipCopyHtml('—')).toBe('<span class="mut">—</span>');
    const ipv6 = '2001:db8:85a3::8a2e:370:7334" onclick="xss()';
    const ipBtn = ipCopyHtml(ipv6, 'tsm');
    expect(ipBtn).toContain('class="ip-t ip-cp mono tsm"');
    expect(ipBtn).toContain('data-copy-ip="2001:db8:85a3::8a2e:370:7334&quot; onclick=&quot;xss()"');
    expect(ipBtn).not.toContain('onclick="xss()"');

    const tl = healthTimelineHtml(
      [
        {
          start: '2026-11-28T00:00:00Z',
          end: '2026-11-28T01:00:00Z',
          label: '08:00',
          status: 'ok',
          uptime_pct: 100,
          online_devices: 2,
          healthy_devices: 2,
          total_devices: 2,
          samples: 10,
          expected: 10,
        },
        {
          start: '2026-11-28T01:00:00Z',
          end: '2026-11-28T02:00:00Z',
          label: '09:00',
          status: 'warn',
          uptime_pct: 50,
          online_devices: 1,
          healthy_devices: 1,
          total_devices: 2,
          samples: 5,
          expected: 10,
        },
      ],
      { fleet: true, leftAxis: '08:00', centerAxis: '近 24 小时 <script>', rightAxis: '当前', label: '集群健康' },
    );
    expect(tl).toContain('class="up-wrap"');
    expect(tl).toContain('data-fit-dot="10"');
    expect(tl).toContain('data-up-left-axis');
    expect(tl).toContain('data-up-lbl="08:00"');
    expect(tl).toContain('data-up-tip="08:00 · 正常 · 可用率 100.0% · 2/2 在线 · 10/10 心跳"');
    expect(tl).toContain('data-up-tip="09:00 · 波动 · 可用率 50.0% · 1/2 在线 · 5/10 心跳"');
    expect(tl).toContain('&lt;script&gt;');

    const css = fs.readFileSync(path.join(rootDir, 'web/src/styles.css'), 'utf8');
    expect(css).toContain('.up-lg .up-dot{flex:0 0 10px;width:10px;min-width:10px;max-width:10px;height:10px;border-radius:999px}');
    expect(css).toContain('.tbl .up-dot{flex:0 0 8px;width:8px;min-width:8px;max-width:8px;height:8px;border-radius:999px}');
  });

  it('fleet-cache merges incremental device updates, reconciles active_ids deletions, detects missingIds, and isolates per-user caches', () => {
    clearFleetCache();
    expect(loadFleetSnapshot(1).canIncremental).toBe(false);

    const d1 = { id: 'dev_1', owner_id: 1, name: 'n1', platform: 'linux', status: 'online' as const, last_seen: '2026-11-30T10:00:00Z' };
    const d2 = { id: 'dev_2', owner_id: 1, name: 'n2', platform: 'macos', status: 'offline' as const, last_seen: '' };

    const full = mergeFleetSnapshot(
      1,
      { total: 2, page: 1, per_page: 200, devices: [d1, d2], incremental: false, server_time: '2026-11-30T10:01:00Z' },
      [],
    );
    expect(full.missingIds).toBe(false);
    expect(full.structureChanged).toBe(true);
    expect(full.changedIds).toEqual(['dev_1', 'dev_2']);
    expect(full.devices.map((d) => d.id)).toEqual(['dev_1', 'dev_2']);
    expect(loadFleetSnapshot(1).canIncremental).toBe(true);
    expect(loadFleetSnapshot(2).devices).toEqual([]);

    // No-op incremental merge reports zero changedIds and no structureChanged
    const noop = mergeFleetSnapshot(1, {
      total: 2,
      page: 1,
      per_page: 200,
      devices: [],
      incremental: true,
      active_ids: ['dev_1', 'dev_2'],
      server_time: '2026-11-30T10:01:30Z',
    }, []);
    expect(noop.structureChanged).toBe(false);
    expect(noop.changedIds).toEqual([]);

    // Incremental update: rename dev_2 only -> changedIds=['dev_2'], structureChanged=false
    const d2Upd = { ...d2, name: 'n2-updated', status: 'online' as const };
    const incPatch = mergeFleetSnapshot(1, {
      total: 2,
      page: 1,
      per_page: 200,
      devices: [d2Upd],
      incremental: true,
      active_ids: ['dev_1', 'dev_2'],
      server_time: '2026-11-30T10:01:45Z',
    }, []);
    expect(incPatch.structureChanged).toBe(false);
    expect(incPatch.changedIds).toEqual(['dev_2']);

    // Incremental deletion via active_ids
    const inc = mergeFleetSnapshot(1, {
      total: 1,
      page: 1,
      per_page: 200,
      devices: [],
      incremental: true,
      active_ids: ['dev_2'],
      server_time: '2026-11-30T10:02:00Z',
    });
    expect(inc.missingIds).toBe(false);
    expect(inc.structureChanged).toBe(true);
    expect(inc.devices).toHaveLength(1);
    expect(inc.devices[0]?.name).toBe('n2-updated');

    // createRef notifies only when value actually changes
    const countRef = createRef(1);
    const seen: number[] = [];
    const unwatch = countRef.watch((next) => seen.push(next));
    countRef.value = 1;
    countRef.value = 2;
    unwatch();
    countRef.value = 3;
    expect(seen).toEqual([2]);

    // Missing ID in active_ids triggers fallback flag
    const miss = mergeFleetSnapshot(1, {
      total: 2,
      page: 1,
      per_page: 200,
      devices: [],
      incremental: true,
      active_ids: ['dev_2', 'dev_unknown'],
      server_time: '2026-11-30T10:03:00Z',
    });
    expect(miss.missingIds).toBe(true);

    // Health & view caches scoped by userId
    saveCachedHealthHistory(1, 'dash:1h:UTC', {
      range: '1h', granularity: '5m', bucket_seconds: 30, timezone: 'UTC',
      heartbeat_interval: 300, poll_interval: 60, generated_at: '2026-11-30T10:03:00Z',
      overall_uptime_pct: 100, buckets: [], devices: [],
    });
    expect(loadCachedHealthHistory(1, 'dash:1h:UTC')?.overall_uptime_pct).toBe(100);
    expect(loadCachedHealthHistory(2, 'dash:1h:UTC')).toBeNull();
    saveViewCache(1, 'logs:terminal:::25', { total: 1, logs: [{ result_id: 'res_1' }] });
    expect(loadViewCache<{ total: number }>(1, 'logs:terminal:::25')?.total).toBe(1);
    expect(loadViewCache<{ total: number }>(2, 'logs:terminal:::25')).toBeNull();
    clearFleetCache();
    expect(loadFleetSnapshot(1).devices).toEqual([]);
    expect(loadCachedHealthHistory(1, 'dash:1h:UTC')).toBeNull();
    expect(loadViewCache(1, 'logs:terminal:::25')).toBeNull();
  });
});

describe('build artifacts', () => {
  it('produces split self-hosted web/dist/index.html + hashed CSS/JS assets, synced ui-bundle.ts, and synced scripts-bundle.ts', async () => {
    const htmlPath = path.join(rootDir, 'web', 'dist', 'index.html');
    const bundlePath = path.join(rootDir, 'server', 'src', 'ui-bundle.ts');
    const scriptsBundlePath = path.join(rootDir, 'server', 'src', 'scripts-bundle.ts');

    expect(fs.existsSync(htmlPath)).toBe(true);
    expect(fs.existsSync(bundlePath)).toBe(true);
    expect(fs.existsSync(scriptsBundlePath)).toBe(true);

    const mod = (await import('../../server/src/ui-bundle')) as {
      UI_HTML: string;
      UI_JS_NAME: string;
      UI_CSS_NAME: string;
      UI_JS: string;
      UI_CSS: string;
    };
    const html = fs.readFileSync(htmlPath, 'utf8');
    const jsAssetPath = path.join(rootDir, 'web', 'dist', 'assets', mod.UI_JS_NAME);
    const cssAssetPath = path.join(rootDir, 'web', 'dist', 'assets', mod.UI_CSS_NAME);
    expect(mod.UI_JS_NAME).toMatch(/^app\.[0-9a-f]{10}\.js$/);
    expect(mod.UI_CSS_NAME).toMatch(/^app\.[0-9a-f]{10}\.css$/);
    expect(fs.existsSync(jsAssetPath)).toBe(true);
    expect(fs.existsSync(cssAssetPath)).toBe(true);

    const js = fs.readFileSync(jsAssetPath, 'utf8');
    const css = fs.readFileSync(cssAssetPath, 'utf8');
    const combined = `${html}\n${css}\n${js}`;
    const sizeBytes = Buffer.byteLength(combined, 'utf8');

    expect(html).toContain(`<link rel="stylesheet" href="/assets/${mod.UI_CSS_NAME}">`);
    expect(html).toContain(`<script defer src="/assets/${mod.UI_JS_NAME}"></script>`);
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(1024);

    expect(combined).toContain('<title>CSLite');
    expect(combined).toContain('CSLite');
    expect(combined).not.toContain('>Cslite<');
    expect(combined).not.toContain('Cslite · ');
    expect(combined).toContain('OpenWrt without curl?');
    expect(combined).toContain('ssh root@router');
    expect(combined).toContain('轮询健康值');
    expect(combined).toContain('最近轮询请求');
    expect(combined).toContain('健康检测');
    expect(combined).toContain('检测上线状态');
    expect(combined).not.toContain('选择 API Key');
    expect(combined).not.toContain('inst-key-pick');
    expect(combined).not.toContain('更换 / 自定义密钥');
    expect(combined).not.toContain('已智能填充');
    expect(combined).toContain('单机绑定');
    expect(combined).toContain('轮换密钥');
    expect(combined).toContain('终端与即时指令');
    expect(combined).toContain('健康日志');
    expect(combined).toContain('定时任务日志');
    expect(combined).toContain('全部定时任务');
    expect(combined).toContain('系统时区');
    expect(combined).toContain('.ip-t');
    expect(combined).toContain('.exp-b');
    expect(combined).toContain('.csel-pop');
    expect(combined).toContain('.ip-modal-list');
    expect(combined).toContain('.col-pick');
    expect(combined).toContain('scrollbar-gutter:stable');
    expect(combined).toContain('tbl-slim');
    expect(combined).toContain('表头');
    expect(combined).toContain('清理日志');
    expect(combined).toContain('展开全部');
    expect(combined).toContain('ovr-plus');
    expect(combined).toContain('tip-pop');
    expect(combined).toContain('tag-clay');
    expect(combined).toContain('info-help-btn');
    expect(combined).toContain('sys-edit-btn');
    expect(combined).toContain('心跳健康上报');
    expect(combined).toContain('条/页');
    expect(combined).toContain('升级探针');
    expect(combined).toContain('position:fixed');
    expect(combined).toContain('data-copy-ip');
    expect(combined).toContain('health-history');
    expect(combined).toContain('#111110');
    expect(combined).toContain('#f9f9f7');
    expect(combined).toContain('#c6613f');
    expect(combined).toContain('#d97757');
    expect(combined).toContain('#184f95');
    expect(combined).toContain('#6da7ec');
    expect(combined).toContain('#0d0d0c');
    expect(combined).not.toContain('#111936');
    expect(combined).not.toContain('#7267EF');
    expect(combined).not.toContain('#7635DC');
    expect(combined).not.toContain('#F4F6F8');
    expect(html).not.toMatch(/https?:\/\/[^"'\s>]+(?:fonts\.googleapis|cdn\.|unpkg|jsdelivr)/i);

    const gzipBytes = zlib.gzipSync(Buffer.from(combined, 'utf8')).byteLength;
    expect(gzipBytes).toBeLessThan(185 * 1024);
    expect(sizeBytes).toBeLessThan(580 * 1024);

    expect(mod.UI_HTML).toBe(html);
    expect(mod.UI_JS).toBe(js);
    expect(mod.UI_CSS).toBe(css);

    const scriptsMod = (await import('../../server/src/scripts-bundle')) as Record<string, string>;
    expect(scriptsMod.INSTALL_UNIX_SH).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/install.sh'), 'utf8'),
    );
    expect(scriptsMod.INSTALL_WINDOWS_PS1).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/install.ps1'), 'utf8'),
    );
    expect(scriptsMod.INSTALL_ANDROID_SH).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/install-android.sh'), 'utf8'),
    );
    expect(scriptsMod.UPGRADE_UNIX_SH).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/upgrade.sh'), 'utf8'),
    );
    expect(scriptsMod.UPGRADE_WINDOWS_PS1).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/upgrade.ps1'), 'utf8'),
    );
    const agentVer = fs.readFileSync(path.join(rootDir, 'agent/VERSION'), 'utf8').trim();
    expect(scriptsMod.AGENT_LITE_SH).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/openwrt/cslite-agent-lite.sh'), 'utf8'),
    );
    expect(scriptsMod.AGENT_LITE_SH).toContain(`VERSION="${agentVer}"`);
    expect(scriptsMod.AGENT_LITE_PS1).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/scripts/cslite-agent-lite.ps1'), 'utf8'),
    );
    expect(scriptsMod.AGENT_LITE_PS1).toContain(`$Version = "${agentVer}"`);
    expect(scriptsMod.OPENWRT_INIT_SH).toBe(
      fs.readFileSync(path.join(rootDir, 'agent/openwrt/cslite-agent.init'), 'utf8'),
    );
  });

  it('has zero idle background polling intervals in passive views and install modal', () => {
    const guardedFiles = [
      'web/src/views/DevicesView.vue',
      'web/src/views/DashboardView.vue',
      'web/src/views/DeviceDetailView.vue',
      'web/src/components/install-modal.ts',
    ];
    for (const relPath of guardedFiles) {
      const src = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      expect(src).not.toMatch(/\bsetManagedInterval\s*\(/);
      expect(src).not.toMatch(/\bsetInterval\s*\(/);
    }
  });
});
