import { computed, reactive, ref, watch, type ComputedRef, type Ref } from 'vue';
import type { DeviceDTO, ExecutionDeviceResultDTO } from '../../../shared/types';
import { ApiError, api } from '../api';
import {
  getDiagCommand,
  type DetailTab,
  type DiagState,
  type HealthProbeState,
  type ProbeTaskState,
  type TermTab,
  type TermTheme,
  type TerminalEntry,
} from '../components/device-detail-panels';
import { loadUserPref, saveUserPref } from '../lib/fleet-cache';
import { t } from '../i18n';
import { state, toast } from '../state';
import { platformMeta, stripAnsi, type CanonicalPlatform } from '../utils';
import { useCommandPoller, type CommandPollerHandle } from './useCommandPoller';
import { isSessionCurrent, sessionEpoch } from './useSession';

const MAX_TERM_TABS = 5;
const MAX_TERM_HISTORY = 50;

export interface UseDeviceTerminalOptions {
  device: Ref<DeviceDTO | null>;
  platKey?: ComputedRef<CanonicalPlatform> | Ref<CanonicalPlatform>;
  activeTab?: Ref<DetailTab>;
  isAlive?: () => boolean;
  onRefreshDevice?: (silent?: boolean) => void | Promise<unknown>;
  onRefreshLogs?: () => void | Promise<unknown>;
  pollIntervalMs?: number;
}

export interface DispatchHostCmdOptions {
  name: string;
  content: string;
  timeout?: number;
  shell?: string;
  pollerKey?: string;
  onResult: (dr: ExecutionDeviceResultDTO | undefined, done: boolean) => void;
  onStopRef: (stop: () => void) => void;
  onError: (msg: string) => void;
}

export interface RunProbeTaskOptions {
  target: ProbeTaskState;
  cmdName: string;
  content: string;
  shell?: string;
  tab: DetailTab;
  pollerKey?: string;
  onDone?: () => void;
}

function readTermThemePref(uid: number | undefined): TermTheme {
  const raw = loadUserPref(uid, 'term_theme');
  return raw === 'midnight' || raw === 'light' || raw === 'dracula' ? raw : 'dracula';
}

function readTermHistoryPref(uid: number | undefined): string[] {
  const raw = loadUserPref(uid, 'term_history');
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function createInitialTermTabs(defaultShell = 'auto'): TermTab[] {
  return [reactive<TermTab>({ id: 't1', title: t('terminal.defaultTab'), shell: defaultShell, timeout: 60, entries: [], running: false, stopPoll: null })];
}

export function createInitialDiags(): DiagState[] {
  return ([['proc', t('terminal.diagProc')], ['net', t('terminal.diagNet')], ['disk', t('terminal.diagDisk')], ['log', t('terminal.diagLog')]] as const).map(([id, title]) =>
    reactive<DiagState>({ id, title, running: false, status: '', exitCode: null, output: '', updatedAt: '', stopPoll: null }),
  );
}

export function useDeviceTerminal(opts: UseDeviceTerminalOptions) {
  const resolvedPlatKey = computed<CanonicalPlatform>(() =>
    opts.platKey ? opts.platKey.value : platformMeta(opts.device.value?.platform).key,
  );
  const defaultShell = computed(() => (resolvedPlatKey.value === 'windows' ? 'powershell' : 'auto'));

  const termTheme = ref<TermTheme>(readTermThemePref(state.user?.id));
  const cmdHistory = ref<string[]>(readTermHistoryPref(state.user?.id));
  const histIdx = ref(-1);
  const lastUserScrollAt = ref(0);
  const termPinned = ref(true);
  const termTabs = ref<TermTab[]>(createInitialTermTabs(defaultShell.value));
  const activeTermId = ref('t1');
  const diags = ref<DiagState[]>(createInitialDiags());
  const healthProbe = reactive<HealthProbeState>({
    running: false, status: '', exitCode: null, output: '', startedAt: null, completedAt: null, updatedAt: '', stopPoll: null,
  });

  let tabSeq = 1;
  let terminalEpoch = 0;
  let adhocPollerSeq = 0;
  let pausedByCaller = false;
  const pollers = new Map<string, CommandPollerHandle>();
  const pollerAliveChecks = new Map<string, () => boolean>();
  const runSeqs = new Map<string, number>();

  const checkAlive = (): boolean => !pausedByCaller && (opts.isAlive ? opts.isAlive() : true);
  const currentTerm = (): TermTab => termTabs.value.find((t) => t.id === activeTermId.value) ?? termTabs.value[0]!;
  const bumpRunSeq = (key: string): number => {
    const next = (runSeqs.get(key) ?? 0) + 1;
    runSeqs.set(key, next);
    return next;
  };
  const dropPollerEntry = (key: string): void => {
    pollers.delete(key);
    pollerAliveChecks.delete(key);
    runSeqs.delete(key);
  };
  const getOrCreatePoller = (key: string): CommandPollerHandle => {
    let poller = pollers.get(key);
    if (!poller) {
      poller = useCommandPoller({
        intervalMs: opts.pollIntervalMs,
        isAlive: () => pollerAliveChecks.get(key)?.() ?? checkAlive(),
      });
      pollers.set(key, poller);
    }
    return poller;
  };

  function syncUserPrefs(uid: number | undefined = state.user?.id): void {
    termTheme.value = readTermThemePref(uid);
    cmdHistory.value = readTermHistoryPref(uid);
    histIdx.value = -1;
  }

  function pauseAllPollers(): void {
    pausedByCaller = true;
    for (const poller of pollers.values()) poller.pause();
  }

  function resumeAllPollers(): void {
    pausedByCaller = false;
    if (opts.isAlive && !opts.isAlive()) return;
    for (const [key, poller] of pollers.entries()) {
      const check = pollerAliveChecks.get(key);
      if (!check || check()) poller.resume();
      else poller.stop();
    }
  }

  function cleanupAllPollers(): void {
    terminalEpoch++;
    pausedByCaller = false;
    for (const [key, poller] of pollers.entries()) {
      bumpRunSeq(key);
      poller.stop();
    }
    pollers.clear();
    pollerAliveChecks.clear();
    runSeqs.clear();
    const clearTarget = (t: { stopPoll: (() => void) | null; running: boolean }) => {
      t.stopPoll?.();
      t.stopPoll = null;
      t.running = false;
    };
    clearTarget(healthProbe);
    for (const t of termTabs.value) clearTarget(t);
    for (const d of diags.value) clearTarget(d);
  }

  function resetHealthProbe(): void {
    bumpRunSeq('health');
    pollers.get('health')?.stop();
    healthProbe.stopPoll?.();
    Object.assign(healthProbe, {
      stopPoll: null, running: false, status: '', exitCode: null, output: '', startedAt: null, completedAt: null, updatedAt: '',
    });
  }

  function resetTerminalForDevice(shell?: string): void {
    cleanupAllPollers();
    histIdx.value = -1;
    tabSeq = 1;
    lastUserScrollAt.value = 0;
    termPinned.value = true;
    resetHealthProbe();
    diags.value = createInitialDiags();
    termTabs.value = createInitialTermTabs(shell ?? defaultShell.value);
    activeTermId.value = 't1';
  }

  watch(() => state.user?.id, (nextUid, prevUid) => {
    if (nextUid === prevUid) return;
    cleanupAllPollers();
    syncUserPrefs(nextUid);
  }, { flush: 'sync' });

  async function dispatchHostCmd(cmdOpts: DispatchHostCmdOptions): Promise<void> {
    const dev = opts.device.value;
    if (!dev) return;
    const sessEpoch = sessionEpoch.value;
    const uid = state.user?.id;
    const localEpoch = terminalEpoch;
    const devId = dev.id;
    const isAdhoc = !cmdOpts.pollerKey;
    const key = cmdOpts.pollerKey ?? `cmd:${++adhocPollerSeq}`;
    const myRunSeq = bumpRunSeq(key);

    const isStillValid = (): boolean =>
      isSessionCurrent(sessEpoch, uid) &&
      localEpoch === terminalEpoch &&
      myRunSeq === runSeqs.get(key) &&
      checkAlive();

    try {
      const cmd = await api.execDeviceCommand(devId, {
        name: cmdOpts.name, content: cmdOpts.content, timeout: cmdOpts.timeout, shell: cmdOpts.shell,
      });
      if (!isStillValid()) return;
      pollerAliveChecks.set(key, isStillValid);
      const poller = getOrCreatePoller(key);
      cmdOpts.onStopRef(() => {
        bumpRunSeq(key);
        poller.stop();
        if (isAdhoc) dropPollerEntry(key);
      });
      poller.start(cmd.id, (list, allDone) => {
        if (!isStillValid()) {
          poller.stop();
          return;
        }
        const dr = list.find((r) => r.device_id === devId) ?? list[0];
        if (allDone && isAdhoc) dropPollerEntry(key);
        cmdOpts.onResult(dr, allDone);
      });
    } catch (err) {
      if (!isStillValid()) return;
      cmdOpts.onError(err instanceof ApiError ? err.message : t('terminal.dispatchFailed'));
    }
  }

  async function runProbeTask(taskOpts: RunProbeTaskOptions): Promise<void> {
    const t = taskOpts.target;
    const dev = opts.device.value;
    if (t.running || !dev) return;
    const pollerKey =
      taskOpts.pollerKey ??
      (t === healthProbe ? 'health' : 'id' in t ? `diag:${String((t as DiagState).id)}` : undefined);

    t.stopPoll?.();
    const now = new Date().toISOString();
    Object.assign(t, { running: true, status: 'queued', exitCode: null, output: '', startedAt: now, completedAt: null, updatedAt: now });
    if (taskOpts.tab === 'metrics' && opts.activeTab && opts.activeTab.value !== 'metrics') {
      opts.activeTab.value = 'metrics';
      if (typeof window !== 'undefined') {
        window.history?.replaceState?.(null, '', `#/devices/${encodeURIComponent(dev.id)}?tab=metrics`);
      }
    }
    await dispatchHostCmd({
      name: taskOpts.cmdName, content: taskOpts.content, timeout: 45, shell: taskOpts.shell, pollerKey,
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
          taskOpts.onDone?.();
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
        toast(msg, 'err');
      },
    });
  }

  function runHealthProbe(): Promise<void> {
    const dev = opts.device.value;
    if (!dev) return Promise.resolve();
    const spec = resolvedPlatKey.value === 'windows'
      ? { shell: 'powershell', content: 'Get-CimInstance Win32_OperatingSystem | Select CSName,LastBootUpTime,FreePhysicalMemory,TotalVisibleMemorySize | ft -a; Get-PSDrive C | ft -a' }
      : { content: 'uname -sr && uptime && (free -m 2>/dev/null || vm_stat 2>/dev/null | head -n 6 || head -n 5 /proc/meminfo) && df -h /' };
    return runProbeTask({
      target: healthProbe, cmdName: `health-probe: ${dev.name}`, content: spec.content, shell: spec.shell, tab: 'metrics', pollerKey: 'health',
      onDone: () => { void opts.onRefreshDevice?.(true); void opts.onRefreshLogs?.(); },
    });
  }

  function runDiagnostic(diagId: DiagState['id']): Promise<void> {
    const dev = opts.device.value;
    const diag = diags.value.find((d) => d.id === diagId);
    if (!dev || !diag) return Promise.resolve();
    const spec = getDiagCommand(diag.id, resolvedPlatKey.value);
    return runProbeTask({
      target: diag, cmdName: `diag-${diag.id}: ${dev.name}`, content: spec.cmd, shell: spec.shell, tab: 'status', pollerKey: `diag:${diag.id}`,
    });
  }

  function runAllDiagnostics(): void {
    for (const d of diags.value) void runDiagnostic(d.id);
  }

  function onChangeTheme(t: TermTheme): void {
    termTheme.value = t;
    saveUserPref(state.user?.id, 'term_theme', t);
  }

  function onNewTermTab(): void {
    if (termTabs.value.length >= MAX_TERM_TABS) return;
    const nextSeq = ++tabSeq;
    const id = `t${Date.now()}_${nextSeq}`;
    termTabs.value.push(
      reactive<TermTab>({ id, title: t('terminal.tabN', { n: nextSeq }), shell: defaultShell.value, timeout: 60, entries: [], running: false, stopPoll: null }),
    );
    activeTermId.value = id;
  }

  function onCloseTermTab(id: string): void {
    if (termTabs.value.length <= 1) return;
    const idx = termTabs.value.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const key = `term:${id}`;
    bumpRunSeq(key);
    termTabs.value[idx]?.stopPoll?.();
    pollers.get(key)?.stop();
    dropPollerEntry(key);
    termTabs.value.splice(idx, 1);
    if (activeTermId.value === id) activeTermId.value = termTabs.value[Math.max(0, idx - 1)]!.id;
  }

  const onUpdateTermShell = (shell: string): void => { currentTerm().shell = shell; };
  const onUpdateTermTimeout = (timeout: number): void => { currentTerm().timeout = timeout; };
  const onClearTerm = (): void => { currentTerm().entries.length = 0; };

  function onStopTerm(): void {
    const cur = currentTerm();
    const key = `term:${cur.id}`;
    bumpRunSeq(key);
    cur.stopPoll?.();
    cur.stopPoll = null;
    pollers.get(key)?.stop();
    cur.running = false;
  }

  async function onExecTerm(content: string, timeout: number): Promise<void> {
    const targetTab = currentTerm();
    if (targetTab.running || !opts.device.value) return;
    termPinned.value = true;
    targetTab.timeout = timeout;
    if (cmdHistory.value[0] !== content) {
      cmdHistory.value.unshift(content);
      if (cmdHistory.value.length > MAX_TERM_HISTORY) cmdHistory.value.length = MAX_TERM_HISTORY;
      saveUserPref(state.user?.id, 'term_history', JSON.stringify(cmdHistory.value));
    }
    histIdx.value = -1;
    targetTab.running = true;

    const entry = reactive<TerminalEntry>({
      commandText: content, shell: targetTab.shell, sentAt: new Date().toISOString(), status: 'queued', exitCode: null, output: '', startedAt: null, completedAt: null,
    });
    targetTab.entries.push(entry);

    await dispatchHostCmd({
      name: `quick: ${content.slice(0, 48)}`, content, timeout: targetTab.timeout, shell: targetTab.shell, pollerKey: `term:${targetTab.id}`,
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
        }
        if (allDone) {
          targetTab.stopPoll?.();
          targetTab.stopPoll = null;
          targetTab.running = false;
          void opts.onRefreshLogs?.();
        }
      },
      onError(msg) {
        targetTab.stopPoll?.();
        targetTab.stopPoll = null;
        entry.status = 'failed';
        entry.output = msg;
        targetTab.running = false;
        toast(msg, 'err');
      },
    });
  }

  return {
    termTabs, activeTermId, termTheme, cmdHistory, histIdx, lastUserScrollAt, termPinned,
    diags, healthProbe, createInitialTermTabs, createInitialDiags,
    resetHealthProbe, resetTerminalForDevice, syncUserPrefs,
    dispatchHostCmd, runProbeTask, runHealthProbe, runDiagnostic, runAllDiagnostics,
    onChangeTheme, onNewTermTab, onCloseTermTab, onUpdateTermShell, onUpdateTermTimeout,
    onClearTerm, onStopTerm, onExecTerm,
    pauseAllPollers, resumeAllPollers, cleanupAllPollers,
  };
}

export type DeviceTerminalHandle = ReturnType<typeof useDeviceTerminal>;
