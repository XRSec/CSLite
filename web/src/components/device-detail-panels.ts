import type { CommandLogDTO, DeviceDTO, ExecutionDeviceResultDTO } from '../../../shared/types';
import { api, ApiError } from '../api';
import { icons } from '../icons';
import { copyText, toast } from '../state';
import { esc, formatDate, formatElapsed, formatRelativeZh, platformMeta, stripAnsi, type CanonicalPlatform } from '../utils';
import { commandSourceBadge, exitCodeBadge, logDownloadUrl, statusBadge } from './badges';
import { bindChange, bindCopyButtons, btn, copyBtnHtml, diffPreHtml, dlBtnHtml, hCard, hEmp, hInp, hLnk, hMs, hMut, hPre, hRb, hRow, hRw, hTag, isTerminalExecStatus, on, onAll, preOutputHtml, selectHtml, shellSelectHtml, tabsHtml } from './ui';

export type DetailTab = 'metrics' | 'terminal' | 'status' | 'tasks';
export type TermTheme = 'dracula' | 'midnight' | 'light';

export interface TerminalEntry {
  commandText: string;
  shell: string;
  sentAt: string;
  status: string;
  exitCode: number | null;
  output: string;
  startedAt: string | null;
  completedAt: string | null;
  resultId?: string;
  logUrl?: string;
}

export interface TermTab {
  id: string;
  title: string;
  shell: string;
  timeout: number;
  entries: TerminalEntry[];
  running: boolean;
  stopPoll: (() => void) | null;
}

export interface ProbeTaskState {
  running: boolean;
  status: string;
  exitCode: number | null;
  output: string;
  updatedAt: string;
  stopPoll: (() => void) | null;
  startedAt?: string | null;
  completedAt?: string | null;
}

export interface DiagState extends ProbeTaskState {
  id: 'proc' | 'net' | 'disk' | 'log';
  title: string;
}

export type HealthProbeState = ProbeTaskState;

export const HIST_KEY = 'cslite_term_history';
export const TERM_THEME_KEY = 'cslite_term_theme';

export function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function loadHistory(): string[] {
  try {
    const p = JSON.parse(readPref(HIST_KEY) || '[]');
    return Array.isArray(p) ? p.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function getPresets(plat: CanonicalPlatform): Array<[string, string, string?]> {
  return plat === 'windows'
    ? [
        ['系统信息', 'systeminfo', 'cmd'],
        ['磁盘空间', 'Get-PSDrive -PSProvider FileSystem', 'powershell'],
        ['内存占用', 'Get-CimInstance Win32_OperatingSystem | Select FreePhysicalMemory,TotalVisibleMemorySize', 'powershell'],
        ['网络监听', 'Get-NetTCPConnection -State Listen | Select -First 30 LocalAddress,LocalPort,OwningProcess', 'powershell'],
        ['系统服务', 'Get-Service | Select -First 25 Status,Name', 'powershell'],
      ]
    : [
        ['系统信息', plat === 'openwrt' ? 'ubus call system board || uname -a' : 'uname -a'],
        ['磁盘空间', 'df -h'],
        ['内存占用', 'free -m 2>/dev/null || vm_stat 2>/dev/null || head -n 6 /proc/meminfo'],
        ['网络监听', 'ss -tulnp 2>/dev/null || netstat -tuln 2>/dev/null || ip addr'],
        ['OpenWrt 服务', 'ls /etc/init.d 2>/dev/null || systemctl list-units --type=service --state=running | head -n 20'],
      ];
}

export function getDiagCommand(id: DiagState['id'], plat: CanonicalPlatform): { cmd: string; shell?: string } {
  if (plat === 'windows') {
    const m: Record<DiagState['id'], string> = {
      proc: 'Get-Process | Sort CPU -Desc | Select -First 40 Name,Id,CPU,WS | ft -a',
      net: 'Get-NetTCPConnection -State Listen | Select -First 50 LocalAddress,LocalPort,OwningProcess | ft -a',
      disk: 'Get-PSDrive -PSProvider FileSystem | Select Name,Used,Free,Root | ft -a',
      log: 'Get-EventLog -LogName System -Newest 40 | ft -a TimeGenerated,EntryType,Source,Message',
    };
    return { cmd: m[id], shell: 'powershell' };
  }
  const cmds: Record<DiagState['id'], string> = {
    proc: 'ps aux 2>/dev/null | head -n 60 || ps w 2>/dev/null | head -n 60 || ps',
    net: plat === 'macos' ? 'lsof -iTCP -sTCP:LISTEN -nP 2>/dev/null | head -n 60 || netstat -an -p tcp | head -n 60' : 'ss -tulnp 2>/dev/null || netstat -tulnp 2>/dev/null || netstat -an | head -n 60',
    disk: 'df -h',
    log: plat === 'openwrt' ? 'logread | tail -n 80' : plat === 'macos' ? 'log show --last 10m --style compact 2>/dev/null | tail -n 80 || dmesg | tail -n 80' : plat === 'android' ? 'logcat -d -t 80 2>/dev/null || dmesg | tail -n 80' : 'journalctl -n 80 --no-pager 2>/dev/null || dmesg | tail -n 80 || tail -n 80 /var/log/messages',
  };
  return { cmd: cmds[id] };
}

export interface TerminalPanelState {
  device: DeviceDTO;
  platKey: CanonicalPlatform;
  defaultShell: string;
  termTabs: TermTab[];
  cmdHistory: string[];
  getActiveTab: () => DetailTab;
  getActiveTermId: () => string;
  setActiveTermId: (id: string) => void;
  getTermTheme: () => TermTheme;
  setTermTheme: (t: TermTheme) => void;
  getHistIdx: () => number;
  setHistIdx: (idx: number) => void;
  nextTabSeq: () => number;
  getPinned: () => boolean;
  setPinned: (v: boolean) => void;
  getLastUserScrollAt: () => number;
  setLastUserScrollAt: (ts: number) => void;
  refreshRecentLogs: () => void;
  dispatchHostCmd: (opts: {
    name: string;
    content: string;
    timeout?: number;
    shell?: string;
    onResult: (dr: ExecutionDeviceResultDTO | undefined, done: boolean) => void;
    onStopRef: (stop: () => void) => void;
    onError: (msg: string) => void;
  }) => Promise<void>;
}

export function renderDeviceTerminalPanel(panel: HTMLElement, st: TerminalPanelState): void {
  const currentTerm = () => st.termTabs.find((t) => t.id === st.getActiveTermId()) ?? st.termTabs[0];
  const active = currentTerm();
  const termTheme = st.getTermTheme();
  const presets = getPresets(st.platKey);
  const tabStrip =
    st.termTabs
      .map((t) => `<div class="term-tab${t.id === active.id ? ' active' : ''}" data-term-tab="${esc(t.id)}">${t.running ? '<span class="dot dot-warn dot-pulse"></span>' : ''}<span>${esc(t.title)}</span>${st.termTabs.length > 1 ? `<button type="button" class="htab-x" data-term-close="${esc(t.id)}">×</button>` : ''}</div>`)
      .join('') +
    (st.termTabs.length < 5 ? `<button type="button" class="term-add" id="term-new-tab">${icons.plus()} 新建</button>` : '');

  panel.innerHTML =
    `<section class="card t-card t-theme-${termTheme}">` +
    `<div class="t-tabs-bar"><div class="t-tabs-strip">${tabStrip}</div>${hRow(`<label class="t2xs mut" for="term-theme">配色</label>${selectHtml('term-theme', [['dracula', 'Dracula'], ['midnight', 'Midnight'], ['light', 'Light']], termTheme, 'input ixs')}`)}</div>` +
    `<div class="t-hd">${hRw(`<span class="term-dots"><i></i><i></i><i></i></span><strong class="mono tsm">${esc(st.device.hostname || st.device.name)}</strong>`)}${hRw(`<label class="t2xs mut" for="term-shell">Shell</label>${shellSelectHtml('term-shell', active.shell, 'input ixs')}<label class="t2xs mut" for="term-timeout">超时(s)</label>${hInp('term-timeout', 'number', `min="5" max="3600" value="${active.timeout}"`, 'input ixs mono w-70')}${btn('复制全部', 'id="term-copy-all"', 'bxs bg')}${btn('清空', 'id="term-clear"', 'bxs bg')}`)}</div>` +
    `<div class="preset-bar">${hMs('快捷指令:', 't2xs')}${presets.map(([l, c, sh]) => `<button type="button" class="chip" data-preset="${esc(c)}" data-pshell="${esc(sh ?? '')}">${esc(l)}</button>`).join('')}</div>` +
    `<div class="t-scr" id="term-output"></div>` +
    `<form id="term-form" class="t-prm"><span class="prompt-sig mono">$</span>${hInp('term-input', 'text', 'placeholder="输入命令 (↑/↓ 历史，Enter 执行)…" autocomplete="off" spellcheck="false"', 'term-input mono')}${btn(`${icons.stop()} 停止`, 'id="term-stop"', `bxs be${active.running ? '' : ' hidden'}`)}<button type="submit" class="btn bsm bp" id="term-run"${active.running ? ' disabled' : ''}>${icons.play()} 执行</button></form></section>`;

  const screen = panel.querySelector('#term-output') as HTMLElement;
  screen.addEventListener('scroll', () => {
    const dist = screen.scrollHeight - screen.scrollTop - screen.clientHeight;
    if (dist > 40) {
      st.setLastUserScrollAt(Date.now());
      st.setPinned(false);
    } else {
      st.setPinned(true);
    }
  });
  const renderScreen = () => {
    const cur = currentTerm();
    if (!cur.entries.length) {
      screen.innerHTML = '<div class="t-wlc mut">就绪。选择快捷指令或输入命令按 Enter 执行。</div>';
      return;
    }
    screen.innerHTML = cur.entries
      .map((e) => {
        const dl = logDownloadUrl(e.resultId, e.logUrl);
        const cleanOut = stripAnsi(e.output);
        return `<div class="te"><div class="te-hd">${hRw(`<span class="prompt-sig mono">$</span><code class="mono term-cmd">${esc(e.commandText)}</code>${e.shell !== 'auto' ? hTag(esc(e.shell)) : ''}`)}${hRw(`${statusBadge(e.status)}${exitCodeBadge(e.exitCode, e.status)}${hMs(`${esc(formatElapsed(e.startedAt ?? e.sentAt, e.completedAt))} · ${esc(formatDate(e.sentAt).slice(11))}`, 't2xs mono num')}${copyBtnHtml(cleanOut)}${dlBtnHtml(dl)}`)}</div>${preOutputHtml(e.output, isTerminalExecStatus(e.status) ? '(无输出)' : '等待探针执行…', 'term-pre')}</div>`;
      })
      .join('');
    bindCopyButtons(screen);
    if (st.getPinned() && Date.now() - st.getLastUserScrollAt() >= 150) {
      screen.scrollTop = screen.scrollHeight;
    }
  };
  renderScreen();

  const inputEl = panel.querySelector('#term-input') as HTMLInputElement;
  const shellEl = panel.querySelector('#term-shell') as HTMLSelectElement;
  const timeoutEl = panel.querySelector('#term-timeout') as HTMLInputElement;

  bindChange(panel, [
    ['#term-theme', (v) => {
      st.setTermTheme(v as TermTheme);
      try { localStorage.setItem(TERM_THEME_KEY, v); } catch { /* ignore */ }
      renderDeviceTerminalPanel(panel, st);
    }],
    ['#term-shell', (v) => { active.shell = v; }],
    ['#term-timeout', (v) => { active.timeout = Math.max(5, Math.min(3600, Number(v) || 60)); }],
  ]);
  on(panel, '#term-new-tab', () => {
    if (st.termTabs.length >= 5) return;
    const seq = st.nextTabSeq();
    const id = `t${Date.now()}_${seq}`;
    st.termTabs.push({ id, title: `终端 ${seq}`, shell: st.defaultShell, timeout: 60, entries: [], running: false, stopPoll: null });
    st.setActiveTermId(id);
    renderDeviceTerminalPanel(panel, st);
  });
  onAll(panel, '[data-term-tab]', (el, ev) => {
    if ((ev.target as HTMLElement).closest('[data-term-close]')) return;
    const id = el.dataset.termTab;
    if (id && id !== st.getActiveTermId()) {
      st.setActiveTermId(id);
      renderDeviceTerminalPanel(panel, st);
    }
  });
  onAll(panel, '[data-term-close]', (b, ev) => {
    ev.stopPropagation();
    const id = b.dataset.termClose;
    if (!id || st.termTabs.length <= 1) return;
    const idx = st.termTabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    st.termTabs[idx].stopPoll?.();
    st.termTabs.splice(idx, 1);
    if (st.getActiveTermId() === id) st.setActiveTermId(st.termTabs[Math.max(0, idx - 1)].id);
    renderDeviceTerminalPanel(panel, st);
  });
  on(panel, '#term-clear', () => { active.entries.length = 0; renderScreen(); });
  on(panel, '#term-copy-all', () => void copyText(active.entries.map((e) => `$ ${e.commandText}\n${stripAnsi(e.output)}`).join('\n\n') || '(空)', '已复制终端输出'));
  on(panel, '#term-stop', () => { active.stopPoll?.(); active.stopPoll = null; active.running = false; renderDeviceTerminalPanel(panel, st); });
  onAll(panel, '[data-preset]', (b) => {
    inputEl.value = b.dataset.preset ?? '';
    if (b.dataset.pshell) { shellEl.value = b.dataset.pshell; active.shell = b.dataset.pshell; }
    inputEl.focus();
  });
  inputEl.addEventListener('keydown', (ev) => {
    if (ev.isComposing || ev.keyCode === 229) {
      if (ev.key === 'Enter') ev.preventDefault();
      return;
    }
    if (ev.key === 'ArrowUp' && st.cmdHistory.length) {
      ev.preventDefault();
      const next = Math.min(st.getHistIdx() + 1, st.cmdHistory.length - 1);
      st.setHistIdx(next);
      inputEl.value = st.cmdHistory[next] ?? '';
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      const idx = st.getHistIdx();
      if (idx <= 0) {
        st.setHistIdx(-1);
        inputEl.value = '';
      } else {
        st.setHistIdx(idx - 1);
        inputEl.value = st.cmdHistory[idx - 1] ?? '';
      }
    }
  });

  on(panel, '#term-form', async (_el, ev) => {
    ev.preventDefault();
    const targetTab = currentTerm();
    if (targetTab.running) return;
    const content = inputEl.value.trim();
    if (!content) return;
    st.setPinned(true);
    targetTab.shell = shellEl.value;
    targetTab.timeout = Math.max(5, Math.min(3600, Number(timeoutEl.value) || 60));
    if (st.cmdHistory[0] !== content) {
      st.cmdHistory.unshift(content);
      try { localStorage.setItem(HIST_KEY, JSON.stringify(st.cmdHistory.slice(0, 50))); } catch { /* ignore */ }
    }
    st.setHistIdx(-1);
    inputEl.value = '';
    targetTab.running = true;

    const entry: TerminalEntry = { commandText: content, shell: targetTab.shell, sentAt: new Date().toISOString(), status: 'queued', exitCode: null, output: '', startedAt: null, completedAt: null };
    targetTab.entries.push(entry);
    renderDeviceTerminalPanel(panel, st);

    await st.dispatchHostCmd({
      name: `quick: ${content.slice(0, 48)}`,
      content,
      timeout: targetTab.timeout,
      shell: targetTab.shell,
      onStopRef: (s) => { targetTab.stopPoll = s; },
      onResult(dr, allDone) {
        if (dr) {
          entry.status = dr.status;
          entry.exitCode = dr.exit_code;
          entry.output = dr.output ?? '';
          entry.startedAt = dr.started_at ?? entry.sentAt;
          entry.completedAt = dr.completed_at ?? null;
          entry.resultId = dr.result_id ?? dr.id;
          entry.logUrl = dr.log_url;
          if (st.getActiveTab() === 'terminal' && st.getActiveTermId() === targetTab.id) renderScreen();
        }
        if (allDone) {
          targetTab.stopPoll?.();
          targetTab.stopPoll = null;
          targetTab.running = false;
          if (st.getActiveTab() === 'terminal') renderDeviceTerminalPanel(panel, st);
          st.refreshRecentLogs();
        }
      },
      onError(msg) {
        entry.status = 'failed';
        entry.output = msg;
        targetTab.running = false;
        if (st.getActiveTab() === 'terminal') renderDeviceTerminalPanel(panel, st);
        toast(msg, 'err');
      },
    });
  }, 'submit');
}

export function renderDeviceStatusPanel(
  panel: HTMLElement,
  opts: {
    device: DeviceDTO;
    diags: DiagState[];
    onRunDiag: (d: DiagState) => void;
  },
): void {
  const { device, diags, onRunDiag } = opts;
  const cards = diags
    .map((d) => {
      const lines = d.output ? d.output.split('\n').filter(Boolean).length : 0;
      const body = d.output
        ? hPre(esc(d.output))
        : d.running
          ? '<div class="ld-b"><span class="spinner"></span> 采集中…</div>'
          : hEmp(`点击“采集”获取 ${esc(d.title)}`, 'emp-i mut txs');
      return hCard(
        `${hRb(`${hRow(`<strong>${esc(d.title)}</strong>${d.status ? statusBadge(d.status) : ''}${d.exitCode !== null ? exitCodeBadge(d.exitCode, d.status) : ''}${lines ? hTag(`${lines} 行`, 'num') : ''}`)}${hRow(`${d.updatedAt ? hMs(esc(formatRelativeZh(d.updatedAt)), 't2xs') : ''}${d.output ? copyBtnHtml(d.output, 'bxs bg') : ''}${btn(d.running ? '采集中…' : `${icons.play()} 采集`, `data-diag-run="${d.id}"${d.running ? ' disabled' : ''}`, 'bxs ba')}`)}`, 'wrap gxs')}${body}`,
        'sxs',
      );
    })
    .join('');
  panel.innerHTML = `${hCard(hRb(`<div><h3 class="card-title">系统诊断采集</h3>${hMut(`平台 (${esc(platformMeta(device.platform).label)}) 安全只读命令`)}</div>${btn(`${icons.play()} 全部采集`, 'id="diag-run-all"', 'bsm bp')}`), 'mb-2')}<div class="grid-2">${cards}</div>`;
  bindCopyButtons(panel);
  on(panel, '#diag-run-all', () => diags.forEach((d) => void onRunDiag(d)));
  onAll(panel, '[data-diag-run]', (b) => {
    const target = diags.find((d) => d.id === b.dataset.diagRun);
    if (target) void onRunDiag(target);
  });
}

export function renderDeviceTasksPanel(
  panel: HTMLElement,
  opts: {
    device: DeviceDTO;
    getLogs: () => CommandLogDTO[];
    setLogs: (logs: CommandLogDTO[]) => void;
    getFilter: () => 'all' | 'immediate' | 'health' | 'scheduled';
    setFilter: (f: 'all' | 'immediate' | 'health' | 'scheduled') => void;
    getExpandedIdx: () => number | null;
    setExpandedIdx: (idx: number | null) => void;
    getDiffIdx: () => number | null;
    setDiffIdx: (idx: number | null) => void;
    isStale: () => boolean;
  },
): void {
  const { device } = opts;
  const taskFilter = opts.getFilter();
  const expandedLogIdx = opts.getExpandedIdx();
  const diffLogIdx = opts.getDiffIdx();
  const filteredLogs = opts.getLogs().filter((l) => {
    const t = l.command_type ?? 'immediate';
    if (taskFilter === 'health') return (l.command_name ?? '').startsWith('health-probe:');
    if (taskFilter === 'immediate') return t === 'immediate';
    if (taskFilter === 'scheduled') return t === 'cron' || t === 'once';
    return true;
  });
  const rows = filteredLogs
    .map((l, idx) => {
      const dl = logDownloadUrl(l.result_id, l.log_url);
      const cleanOut = stripAnsi(l.output_preview || '');
      const isOpen = expandedLogIdx === idx;
      const isDiff = diffLogIdx === idx;
      const prev = filteredLogs[idx + 1];
      const diffHtml = isDiff && prev ? diffPreHtml(prev.output_preview ?? '', l.output_preview ?? '', '与前次输出一致。') : '';
      const cmdSnippet = l.command_content ? hMut(`$ ${esc(l.command_content)}`, 'p-2 mono t2xs cmd-bar') : '';
      return `<div class="hc"><div class="hc-hd" data-task-toggle="${idx}">${hRw(`<span class="chev${isOpen ? '' : ' rot'}">${icons.chevronDown()}</span>${commandSourceBadge(l.command_type, l.command_name)}<strong>${esc(l.command_name || l.command_id || l.execution_id)}</strong>${statusBadge(l.status)}${exitCodeBadge(l.exit_code, l.status)}`)}${hRow(`${hMs(`${esc(formatElapsed(l.started_at, l.completed_at))} · ${esc(formatRelativeZh(l.started_at))}`, 't2xs mono num')}${prev ? btn('对比', `data-task-diff="${idx}"`, `b2x ${isDiff ? 'bp' : 'bg'}`) : ''}${copyBtnHtml(cleanOut)}${dlBtnHtml(dl)}`)}</div>${isOpen ? `${cmdSnippet}${preOutputHtml(l.output_preview || '', '(无输出)')}` : ''}${diffHtml}</div>`;
    })
    .join('');
  const logsTab = taskFilter === 'health' ? 'health' : taskFilter === 'scheduled' ? 'scheduled' : 'terminal';
  panel.innerHTML = hCard(
    `${hRb(`<div><h3 class="card-title">执行记录</h3>${hMut('按来源筛选终端指令与定时任务回执')}</div>${hRw(`${tabsHtml([['all', '全部'], ['immediate', '终端与即时'], ['health', '健康检测'], ['scheduled', '定时任务']], taskFilter, 'data-task-filter', true)}${btn(`${icons.refresh()} 刷新`, 'id="tasks-refresh"', 'bsm bg')}${hLnk(`#/logs?tab=${logsTab}&device_id=${encodeURIComponent(device.id)}`, '日志中心 →', 'bsm ba')}`)}`)}${rows || hEmp('暂无匹配的命令执行记录。')}`,
    'ssm',
  );
  bindCopyButtons(panel);
  onAll(panel, '[data-task-filter]', (b) => {
    opts.setFilter((b.dataset.taskFilter as 'all' | 'immediate' | 'health' | 'scheduled') || 'all');
    opts.setExpandedIdx(null);
    opts.setDiffIdx(null);
    renderDeviceTasksPanel(panel, opts);
  });
  on(panel, '#tasks-refresh', async () => {
    try {
      opts.setLogs((await api.listCommandLogs({ device_id: device.id, per_page: 25 })).logs ?? []);
      if (!opts.isStale()) renderDeviceTasksPanel(panel, opts);
    } catch (err) { toast(err instanceof ApiError ? err.message : '刷新失败', 'err'); }
  });
  onAll(panel, '[data-task-toggle]', (el, ev) => {
    if ((ev.target as HTMLElement).closest('button, a')) return;
    const idx = Number(el.dataset.taskToggle);
    opts.setExpandedIdx(opts.getExpandedIdx() === idx ? null : idx);
    renderDeviceTasksPanel(panel, opts);
  });
  onAll(panel, '[data-task-diff]', (b, ev) => {
    ev.stopPropagation();
    const idx = Number(b.dataset.taskDiff);
    opts.setDiffIdx(opts.getDiffIdx() === idx ? null : idx);
    renderDeviceTasksPanel(panel, opts);
  });
}
