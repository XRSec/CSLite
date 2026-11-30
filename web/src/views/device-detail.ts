import type { CommandLogDTO, DeviceDTO, ExecutionDeviceResultDTO, GroupDTO, HealthHistoryRange, HealthHistoryResponse } from '../../../shared/types';
import { api, ApiError } from '../api';
import { osBadge, statusBadge } from '../components/badges';
import type { NetChartMode } from '../components/charts';
import {
  getDiagCommand,
  loadHistory,
  readPref,
  renderDeviceStatusPanel,
  renderDeviceTasksPanel,
  renderDeviceTerminalPanel,
  TERM_THEME_KEY,
  type DetailTab,
  type DiagState,
  type HealthProbeState,
  type ProbeTaskState,
  type TermTab,
  type TermTheme,
} from '../components/device-detail-panels';
import { renderDeviceMetricsPanel } from '../components/device-metrics-panel';
import { showInstallModal } from '../components/install-modal';
import { bindCopyButtons, btn, hLnk, hRb, hRw, ipCopyHtml, on, onAll, startCommandPolling } from '../components/ui';
import { icons } from '../icons';
import { loadCachedHealthHistory, loadFleetSnapshot, loadViewCache, saveCachedHealthHistory, saveViewCache } from '../lib/fleet-cache';
import type { RouteContext } from '../router';
import { getTelemetrySeries, openHostTab, pushTelemetrySample, registerCleanup, state, toast } from '../state';
import { clampPercent, deviceGroupIds, deviceIps, esc, formatDuration, formatMemory, formatRate, formatRelativeZh, getActiveTimeZone, getMemoryPercent, platformMeta, stripAnsi } from '../utils';
import { formatCadence, groupToneClass, openUpgradeDevicesModal, showDeviceIpsModal, type PollSchedule } from './devices';

export async function renderDeviceDetail(ctx: RouteContext): Promise<void> {
  const deviceId = ctx.params.id;
  if (!deviceId) {
    ctx.root.innerHTML = '<div class="emp-c">缺少主机 ID</div>';
    return;
  }

  const resolveTzParam = (): string | undefined => {
    const active = getActiveTimeZone();
    if (active) return active;
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined; } catch { return undefined; }
  };

  const uid = state.user?.id, snap = loadFleetSnapshot(uid), warmDev = snap.devices.find((d) => d.id === deviceId) ?? null;
  const tzParam = resolveTzParam(), hCacheKey = `dev:${deviceId}:1h:${tzParam ?? ''}`, logCacheKey = `devlogs:${deviceId}`;
  let device!: DeviceDTO;
  let groups: GroupDTO[] = snap.groups.length ? snap.groups : state.groupsCache;
  let recentLogs: CommandLogDTO[] = loadViewCache<CommandLogDTO[]>(uid, logCacheKey) ?? [];
  let initLiveHist: HealthHistoryResponse | null = loadCachedHealthHistory(uid, hCacheKey);
  const initHealthLoading = Boolean(warmDev && !initLiveHist);

  const hydrateFresh = async (paintUpdates: boolean) => {
    try {
      const [dev, logsRes, grpRes, liveHistRes] = await Promise.all([
        api.getDevice(deviceId),
        api.listCommandLogs({ device_id: deviceId, per_page: 25 }).catch(() => ({ logs: [] as CommandLogDTO[] })),
        groups.length ? Promise.resolve(groups) : api.listGroups().catch(() => [] as GroupDTO[]),
        api.getHealthHistory({ range: '1h', device_id: deviceId, tz: tzParam, dense: 1 }).catch(() => null),
      ]);
      if (ctx.isStale()) return;
      const devChanged = Boolean(warmDev && JSON.stringify(dev) !== JSON.stringify(device));
      device = dev;
      groups = grpRes;
      state.groupsCache = groups;
      const nextLogs = logsRes.logs ?? [];
      saveViewCache(uid, logCacheKey, nextLogs);
      const logsChanged = JSON.stringify(nextLogs) !== JSON.stringify(recentLogs);
      recentLogs = nextLogs;
      if (liveHistRes) saveCachedHealthHistory(uid, hCacheKey, liveHistRes);
      if (!paintUpdates) { initLiveHist = liveHistRes; return; }
      if (devChanged) {
        if (device.metrics) pushTelemetrySample(device.id, device.metrics);
        openHostTab({ id: device.id, name: device.name, platform: device.platform, status: device.status });
        paintHero();
      }
      const histChanged = liveHistRes && JSON.stringify(liveHistRes) !== JSON.stringify(healthCache['1h']);
      if (liveHistRes) healthCache['1h'] = liveHistRes;
      const wasLoading = healthLoading;
      healthLoading = false;
      if ((activeTab === 'metrics' && (logsChanged || histChanged || wasLoading)) || (activeTab === 'tasks' && logsChanged)) paintPanel();
    } catch (err) {
      if (paintUpdates || ctx.isStale()) return;
      ctx.root.innerHTML = `<div class="emp-c"><h3>未找到主机</h3><p class="mut">${esc(err instanceof Error ? err.message : '加载失败')}</p><a href="#/" class="btn bsm bg mt-2">${icons.back()} 返回列表</a></div>`;
      throw err;
    }
  };

  if (warmDev) device = warmDev;
  else {
    try { await hydrateFresh(false); } catch { return; }
    if (ctx.isStale()) return;
  }

  openHostTab({ id: device.id, name: device.name, platform: device.platform, status: device.status });
  if (device.metrics) pushTelemetrySample(device.id, device.metrics);

  const rawTab = ctx.query.get('tab');
  const shouldAutoProbe = ctx.query.get('probe') === '1';
  let activeTab: DetailTab = rawTab === 'terminal' || rawTab === 'status' || rawTab === 'tasks' ? rawTab : 'metrics';
  let netMode: NetChartMode = 'both';
  const savedTheme = readPref(TERM_THEME_KEY);
  let termTheme: TermTheme = savedTheme === 'midnight' || savedTheme === 'light' ? savedTheme : 'dracula';

  const platKey = platformMeta(device.platform).key;
  const defaultShell = platKey === 'windows' ? 'powershell' : 'auto';
  const cmdHistory = loadHistory();
  let histIdx = -1;
  let tabSeq = 1;

  const termTabs: TermTab[] = [
    { id: 't1', title: '默认终端', shell: defaultShell, timeout: 60, entries: [], running: false, stopPoll: null },
  ];
  let activeTermId = 't1';

  const diags: DiagState[] = (
    [['proc', '进程信息'], ['net', '网络端口'], ['disk', '磁盘挂载'], ['log', '系统日志']] as const
  ).map(([id, title]) => ({
    id,
    title,
    running: false,
    status: '',
    exitCode: null,
    output: '',
    updatedAt: '',
    stopPoll: null,
  }));

  const healthProbe: HealthProbeState = {
    running: false,
    status: '',
    exitCode: null,
    output: '',
    startedAt: null,
    completedAt: null,
    updatedAt: '',
    stopPoll: null,
  };

  let expandedLogIdx: number | null = null;
  let diffLogIdx: number | null = null;
  let taskFilter: 'all' | 'immediate' | 'health' | 'scheduled' = 'all';
  let healthRange: 'live' | HealthHistoryRange = 'live';
  let healthCache: Partial<Record<HealthHistoryRange, HealthHistoryResponse>> = initLiveHist
    ? { '1h': initLiveHist }
    : {};
  let healthLoading = initHealthLoading;
  let healthReqSeq = 0;
  let lastUserScrollAt = 0;
  let termPinned = true;

  registerCleanup(() => {
    healthProbe.stopPoll?.();
    healthProbe.stopPoll = null;
    healthProbe.running = false;
    for (const t of termTabs) { t.stopPoll?.(); t.stopPoll = null; t.running = false; }
    for (const d of diags) { d.stopPoll?.(); d.stopPoll = null; d.running = false; }
  });

  const currentTerm = (): TermTab => termTabs.find((t) => t.id === activeTermId) ?? termTabs[0];
  const groupName = (gid?: string | null): string => (gid ? groups.find((g) => g.id === gid)?.name ?? gid : '');
  const refreshRecentLogs = () => {
    api
      .listCommandLogs({ device_id: deviceId, per_page: 25 })
      .then((l) => {
        if (!ctx.isStale()) {
          recentLogs = l.logs ?? [];
          if (activeTab === 'tasks') paintPanel();
        }
      })
      .catch(() => {});
  };

  const dispatchHostCmd = async (opts: {
    name: string;
    content: string;
    timeout?: number;
    shell?: string;
    onResult: (dr: ExecutionDeviceResultDTO | undefined, done: boolean) => void;
    onStopRef: (stop: () => void) => void;
    onError: (msg: string) => void;
  }) => {
    try {
      const cmd = await api.execDeviceCommand(device.id, opts);
      if (ctx.isStale()) return;
      opts.onStopRef(
        startCommandPolling({
          cmdId: cmd.id,
          isStale: ctx.isStale,
          onUpdate(list, allDone) {
            opts.onResult(list.find((r) => r.device_id === device.id) ?? list[0], allDone);
          },
        }),
      );
    } catch (err) {
      opts.onError(err instanceof ApiError ? err.message : '指令下发失败');
    }
  };

  ctx.root.innerHTML =
    `<div class="host-hero card" id="dd-hero"></div>` +
    `<div class="ws-layout mt-3"><aside class="ws-nav card" id="dd-subnav"></aside><section class="ws-body" id="dd-panel"></section></div>`;

  const pollSchedule = (): PollSchedule => ({
    pollInterval: state.systemInfo?.poll_interval,
    heartbeatInterval: state.systemInfo?.heartbeat_interval,
  });

  const paintHero = () => {
    const hero = ctx.root.querySelector('#dd-hero');
    if (!hero) return;
    const m = device.metrics;
    const meta = platformMeta(device.platform);
    const grpPillsHtml = deviceGroupIds(device)
      .map((gid) => `<span class="grp-pill ${groupToneClass(gid)}">${esc(groupName(gid))}</span>`)
      .join('');
    const memPct = getMemoryPercent(m);
    const sched = pollSchedule();
    const pollSec = Math.max(5, Number(sched.pollInterval) || 60);
    const hbSec = Math.max(pollSec, Number(sched.heartbeatInterval) || Math.max(300, pollSec * 5));
    const stHtml = statusBadge(
      device.status,
      device.status === 'online'
        ? m?.uptime
          ? `已开机 ${formatDuration(m.uptime)}`
          : undefined
        : device.status === 'offline'
          ? `最后在线 ${formatRelativeZh(device.last_seen)}`
          : undefined,
    );

    const ips = deviceIps(device);
    const stats: Array<[string, string]> = [
      [
        'IP / 主机名',
        `<span class="row gxs min-w-0">${ips[0] ? ipCopyHtml(ips[0], 'tsm') : '<span class="mut">—</span>'}${ips.length > 1 ? `<button type="button" class="tag tag-accent num" id="dd-all-ips" title="共 ${ips.length} 个 IP · 点击查看">+${ips.length - 1}</button>` : ''}${device.hostname ? `<span class="mut truncate" title="${esc(device.hostname)}">(${esc(device.hostname)})</span>` : ''}</span>`,
      ],
      ['CPU / 负载', `${m ? `${clampPercent(m.cpu_usage).toFixed(1)}%` : '—'} <span class="mut">${m?.load_avg ? `(${esc(m.load_avg)})` : ''}</span>`],
      ['内存使用', esc(m ? (m.memory_total ? `${formatMemory(m.memory_used)} / ${formatMemory(m.memory_total)} (${memPct.toFixed(0)}%)` : formatMemory(m.memory_used)) : '—')],
      ['网络速率', m ? `↓ ${formatRate(m.network_in)} · ↑ ${formatRate(m.network_out)}` : '—'],
    ];

    hero.innerHTML =
      hRb(
        `<div class="row gsm ai-start min-w-0 flex-1">${osBadge(device.platform, 'md')}<div class="sxs min-w-0 flex-1">${hRw(`<h2 class="page-title">${esc(device.name)}</h2>${stHtml}<span class="tag num">调度 ${esc(formatCadence(pollSec))}/${esc(formatCadence(hbSec))}</span>${grpPillsHtml}`)}<div class="mut txs mono">${esc([device.id, meta.label, device.os_version, device.arch, device.agent_version && `v${device.agent_version.replace(/^v/, '')}`].filter(Boolean).join(' · '))}</div></div></div>` +
          hRw(
            `${btn(healthProbe.running ? '检测中…' : `${icons.activity()} 健康检测`, `id="dd-health-probe"${healthProbe.running ? ' disabled' : ''}`, 'bsm bp')}${btn(`${icons.download()} 升级`, 'id="dd-upgrade"', 'bsm bg')}${btn(`${icons.refresh()} 刷新快照`, 'id="dd-refresh"', 'bsm bg')}${btn(`${icons.key()} 安装指令`, 'id="dd-install"', 'bsm bg')}${hLnk(`#/console?devices=${encodeURIComponent(device.id)}`, `${icons.console()} 批量执行`, 'bsm ba')}`,
          ),
      ) +
      `<div class="hero-stats mt-2">${stats.map(([k, v]) => `<div class="hero-stat"><span class="mut t2xs">${k}</span><strong class="mono tsm num">${v}</strong></div>`).join('')}</div>`;

    bindCopyButtons(hero);
    on(hero, '#dd-all-ips', () => showDeviceIpsModal(device.name, ips));
    on(hero, '#dd-upgrade', () =>
      openUpgradeDevicesModal([device], () => {
        void refreshDevice(true);
        refreshRecentLogs();
      }),
    );
    on(hero, '#dd-health-probe', () => void runHealthProbe());
    on(hero, '#dd-install', () => void showInstallModal({ deviceId: device.id, name: device.name, platform: device.platform }));
    on(hero, '#dd-refresh', () => void refreshDevice(false));
  };

  const paintSubNav = () => {
    const nav = ctx.root.querySelector('#dd-subnav');
    if (!nav) return;
    const items: Array<[DetailTab, string, () => string]> = [
      ['metrics', '资源负载', icons.activity],
      ['terminal', '在线终端', icons.console],
      ['status', '系统状态', icons.cpu],
      ['tasks', '执行记录', icons.logs],
    ];
    nav.innerHTML = items.map(([k, l, ic]) => `<button type="button" class="ws-nav-item${activeTab === k ? ' active' : ''}" data-ws-tab="${k}">${ic()}<span>${l}</span></button>`).join('');
    onAll(nav, '[data-ws-tab]', (b) => {
      const next = b.dataset.wsTab as DetailTab;
      if (!next || next === activeTab) return;
      activeTab = next;
      window.history?.replaceState?.(null, '', `#/devices/${encodeURIComponent(device.id)}?tab=${next}`);
      paintSubNav();
      paintPanel();
    });
  };

  const loadHealthHistory = (range: HealthHistoryRange) => {
    const seq = ++healthReqSeq;
    healthLoading = true;
    const curPanel = ctx.root.querySelector('#dd-panel') as HTMLElement | null;
    if (activeTab === 'metrics' && curPanel) paintMetricsPanel(curPanel);
    api
      .getHealthHistory({ range, device_id: device.id, tz: resolveTzParam(), dense: 1 })
      .then((res) => {
        if (!ctx.isStale() && seq === healthReqSeq) healthCache[range] = res;
      })
      .catch(() => {})
      .finally(() => {
        if (!ctx.isStale() && seq === healthReqSeq) {
          healthLoading = false;
          const p = ctx.root.querySelector('#dd-panel') as HTMLElement | null;
          if (activeTab === 'metrics' && p) paintMetricsPanel(p);
        }
      });
  };

  const paintMetricsPanel = (panel: HTMLElement) => renderDeviceMetricsPanel(panel, {
    device,
    recentLogs,
    healthProbe,
    pollSchedule,
    getHealthRange: () => healthRange,
    setHealthRange: (r) => { healthRange = r; },
    getHealthCache: () => healthCache,
    getHealthLoading: () => healthLoading,
    loadHealthHistory,
    getNetMode: () => netMode,
    setNetMode: (m) => { netMode = m; },
    runHealthProbe,
  });

  const paintTerminalPanel = (panel: HTMLElement) => renderDeviceTerminalPanel(panel, {
    device,
    platKey,
    defaultShell,
    termTabs,
    cmdHistory,
    getActiveTab: () => activeTab,
    getActiveTermId: () => activeTermId,
    setActiveTermId: (id) => { activeTermId = id; },
    getTermTheme: () => termTheme,
    setTermTheme: (t) => { termTheme = t; },
    getHistIdx: () => histIdx,
    setHistIdx: (i) => { histIdx = i; },
    nextTabSeq: () => ++tabSeq,
    getPinned: () => termPinned,
    setPinned: (v) => { termPinned = v; },
    getLastUserScrollAt: () => lastUserScrollAt,
    setLastUserScrollAt: (ts) => { lastUserScrollAt = ts; },
    refreshRecentLogs,
    dispatchHostCmd,
  });

  const runProbeTask = async (opts: {
    target: ProbeTaskState;
    cmdName: string;
    content: string;
    shell?: string;
    tab: DetailTab;
    onDone?: () => void;
  }) => {
    const t = opts.target;
    if (t.running) return;
    t.stopPoll?.();
    t.running = true;
    t.status = 'queued';
    t.exitCode = null;
    t.output = '';
    t.startedAt = new Date().toISOString();
    t.completedAt = null;
    t.updatedAt = t.startedAt;
    if (opts.tab === 'metrics' && activeTab !== 'metrics') {
      activeTab = 'metrics';
      window.history?.replaceState?.(null, '', `#/devices/${encodeURIComponent(device.id)}?tab=metrics`);
      paintSubNav();
    }
    if (opts.tab === 'metrics') paintHero();
    if (activeTab === opts.tab) paintPanel();
    await dispatchHostCmd({
      name: opts.cmdName,
      content: opts.content,
      timeout: 45,
      shell: opts.shell,
      onStopRef: (s) => { t.stopPoll = s; },
      onResult(dr, allDone) {
        if (dr) {
          t.status = dr.status;
          t.exitCode = dr.exit_code;
          t.output = stripAnsi(dr.output ?? '');
          t.startedAt = dr.started_at ?? t.startedAt;
          t.completedAt = dr.completed_at ?? null;
          t.updatedAt = dr.completed_at || dr.started_at || new Date().toISOString();
        }
        if (allDone) {
          t.stopPoll?.();
          t.stopPoll = null;
          t.running = false;
          if (opts.tab === 'metrics') paintHero();
          if (activeTab === opts.tab) paintPanel();
          opts.onDone?.();
        } else if (activeTab === opts.tab) {
          paintPanel();
        }
      },
      onError(msg) {
        t.stopPoll?.();
        t.stopPoll = null;
        t.running = false;
        t.status = 'failed';
        t.output = msg;
        t.completedAt = new Date().toISOString();
        t.updatedAt = t.completedAt;
        if (ctx.isStale()) return;
        if (opts.tab === 'metrics') paintHero();
        if (activeTab === opts.tab) paintPanel();
        toast(msg, 'err');
      },
    });
  };

  const runDiagnostic = (diag: DiagState) => {
    const spec = getDiagCommand(diag.id, platKey);
    return runProbeTask({
      target: diag,
      cmdName: `diag-${diag.id}: ${device.name}`,
      content: spec.cmd,
      shell: spec.shell,
      tab: 'status',
    });
  };

  const paintStatusPanel = (panel: HTMLElement) => renderDeviceStatusPanel(panel, {
    device,
    diags,
    onRunDiag: (d) => void runDiagnostic(d),
  });

  const paintTasksPanel = (panel: HTMLElement) => renderDeviceTasksPanel(panel, {
    device,
    getLogs: () => recentLogs,
    setLogs: (logs) => { recentLogs = logs; },
    getFilter: () => taskFilter,
    setFilter: (f) => { taskFilter = f; },
    getExpandedIdx: () => expandedLogIdx,
    setExpandedIdx: (idx) => { expandedLogIdx = idx; },
    getDiffIdx: () => diffLogIdx,
    setDiffIdx: (idx) => { diffLogIdx = idx; },
    isStale: ctx.isStale,
  });

  const paintPanel = () => {
    const panel = ctx.root.querySelector('#dd-panel') as HTMLElement | null;
    if (!panel) return;
    if (activeTab === 'metrics') paintMetricsPanel(panel);
    else if (activeTab === 'terminal') paintTerminalPanel(panel);
    else if (activeTab === 'status') paintStatusPanel(panel);
    else paintTasksPanel(panel);
  };

  const refreshDevice = async (silent: boolean) => {
    healthCache = {};
    const [stRes, fullDev] = await Promise.all([api.getDeviceStatus(deviceId).catch(() => null), api.getDevice(deviceId).catch(() => null)]);
    if (ctx.isStale()) return;
    if (fullDev) device = fullDev;
    else if (stRes) {
      device.status = stRes.status;
      device.last_seen = stRes.last_updated;
      if (stRes.metrics) device.metrics = stRes.metrics;
    } else if (!silent) return void toast('刷新主机状态失败', 'err');
    if (device.metrics) pushTelemetrySample(device.id, device.metrics);
    openHostTab({ id: device.id, name: device.name, platform: device.platform, status: device.status });
    paintHero();
    loadHealthHistory(healthRange === 'live' ? '1h' : healthRange);
  };

  const runHealthProbe = () => {
    const spec =
      platKey === 'windows'
        ? {
            shell: 'powershell',
            content:
              'Get-CimInstance Win32_OperatingSystem | Select CSName,LastBootUpTime,FreePhysicalMemory,TotalVisibleMemorySize | ft -a; Get-PSDrive C | ft -a',
          }
        : {
            content:
              'uname -sr && uptime && (free -m 2>/dev/null || vm_stat 2>/dev/null | head -n 6 || head -n 5 /proc/meminfo) && df -h /',
          };
    return runProbeTask({
      target: healthProbe,
      cmdName: `health-probe: ${device.name}`,
      content: spec.content,
      shell: spec.shell,
      tab: 'metrics',
      onDone: () => {
        void refreshDevice(true);
        refreshRecentLogs();
      },
    });
  };

  paintHero();
  paintSubNav();
  paintPanel();
  if (warmDev) void hydrateFresh(true);
  if (shouldAutoProbe) {
    window.history?.replaceState?.(null, '', `#/devices/${encodeURIComponent(device.id)}?tab=${activeTab}`);
    void runHealthProbe();
  }
}
