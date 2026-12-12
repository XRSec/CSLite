<script setup lang="ts">
import { computed, ref } from 'vue';
import type { AuditLogDTO, CommandLogDTO, DeviceLogDTO } from '../../../shared/types';
import { api, ApiError } from '../api';
import { commandSourceMeta } from '../components/badges';
import AppModal from '../components/vue/AppModal.vue';
import CustomSelect from '../components/vue/CustomSelect.vue';
import IpCopy from '../components/vue/IpCopy.vue';
import LogPreviewModal, { type PreviewState } from '../components/vue/LogPreviewModal.vue';
import PaginationBar from '../components/vue/PaginationBar.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import { useCachedQuery } from '../composables/useCachedQuery';
import { fleetDevices, hydrateFleetFromCache, refreshFleet } from '../composables/useFleet';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { currentUserId, isAdmin, runGuardedMutation } from '../composables/useSession';
import { getAdjacentItem, useSwipeGesture } from '../composables/useSwipeGesture';
import { ensureSystemInfo } from '../composables/useSystemInfo';
import { t } from '../i18n';
import { icons } from '../icons';
import { loadUserPref, saveUserPref } from '../lib/fleet-cache';
import { routeState } from '../router';
import { state, toast } from '../state';
import { clampPercent, formatDate, formatMemory, formatRate, getMemoryPercent, stripAnsi } from '../utils';

defineOptions({ name: 'LogsView' });

type LogTab = 'terminal' | 'health' | 'scheduled' | 'device' | 'audit';
type HealthLogMode = 'heartbeat' | 'probe';
type LogPayloadKind = 'cmd' | 'dev' | 'aud';

interface LogsQueryResult {
  kind: LogPayloadKind;
  total: number;
  logs: Array<CommandLogDTO | DeviceLogDTO | AuditLogDTO>;
}

const LOGS_PP_PREF = 'logs_pp';
const ALLOWED_PP = new Set([10, 25, 50, 100]);
const CLEANUP_PRESETS = [1, 7, 14, 30, 90];

const statusOptions = computed<Array<[string, string]>>(() => [
  ['', t('logs.statusAll')],
  ['completed', t('logs.statusCompleted')],
  ['failed', t('logs.statusFailed')],
  ['timeout', t('logs.statusTimeout')],
  ['running', t('logs.statusRunning')],
]);

const eventTypeOptions = computed<Array<[string, string]>>(() => [
  ['', t('logs.eventAll')],
  ['register', t('logs.eventRegister')],
  ['command_result', t('logs.eventCommandResult')],
  ['health_online', t('logs.eventHealthOnline')],
  ['command_timeout', t('logs.eventCommandTimeout')],
  ['heartbeat', t('logs.eventHeartbeat')],
]);

function loadSavedPerPage(userId: number | undefined): number {
  const n = Number(loadUserPref(userId, LOGS_PP_PREF));
  return ALLOWED_PP.has(n) ? n : 25;
}

const tab = ref<LogTab>('terminal');
const healthMode = ref<HealthLogMode>('heartbeat');
const page = ref(1);
const perPage = ref(loadSavedPerPage(currentUserId.value));
const deviceId = ref('');
const commandId = ref('');
const committedCommandId = ref('');
const statusFilter = ref('');
const eventType = ref('');

const preview = ref<PreviewState>(null);
const cleanupOpen = ref(false);
const cleanDays = ref('30');
const cleaning = ref(false);
const manualRefreshing = ref(false);

const devNameMap = computed(() => new Map(fleetDevices.value.map((d) => [d.id, d.name])));
const isCmdMode = computed(
  () => tab.value === 'terminal' || tab.value === 'scheduled' || (tab.value === 'health' && healthMode.value === 'probe'),
);
const currentKind = computed<LogPayloadKind>(() => (isCmdMode.value ? 'cmd' : tab.value === 'audit' ? 'aud' : 'dev'));

const tabItems = computed<Array<[LogTab, string]>>(() => {
  const items: Array<[LogTab, string]> = [
    ['terminal', t('logs.tabTerminal')],
    ['health', t('logs.tabHealth')],
    ['scheduled', t('logs.tabScheduled')],
    ['device', t('logs.tabDevice')],
  ];
  if (isAdmin.value) items.push(['audit', t('logs.tabAudit')]);
  return items;
});

const devOptions = computed<Array<[string, string]>>(() => [
  ['', t('logs.allHosts')],
  ...fleetDevices.value.map((d): [string, string] => [d.id, d.name]),
]);

const firstCmdLabel = computed(() =>
  tab.value === 'scheduled'
    ? t('logs.colScheduledCmd')
    : tab.value === 'health'
      ? t('logs.colHealthProbe')
      : t('logs.colCmdSource'),
);

const cmdEmptyMsg = computed(() =>
  tab.value === 'health'
    ? t('logs.emptyHealthProbe')
    : tab.value === 'terminal'
      ? t('logs.emptyTerminal')
      : t('logs.emptyScheduled'),
);

const queryKey = computed(() => {
  const mode = tab.value === 'health' ? healthMode.value : '';
  const cmd = committedCommandId.value;
  if (!statusFilter.value && !eventType.value && !cmd && page.value === 1) {
    return `logs:${tab.value}:${mode}:${deviceId.value}:${perPage.value}`;
  }
  return `logs:${tab.value}:${mode}:${deviceId.value}:${perPage.value}:p${page.value}:s${statusFilter.value}:e${eventType.value}:c${cmd}`;
});

function syncUrlQuery() {
  if (typeof window === 'undefined' || routeState.path !== '/logs' || !view.isActive.value) return;
  const qs = new URLSearchParams();
  if (tab.value !== 'terminal') qs.set('tab', tab.value);
  if (tab.value === 'health' && healthMode.value === 'probe') qs.set('mode', 'probe');
  if (deviceId.value) qs.set('device_id', deviceId.value);
  if (committedCommandId.value) qs.set('command_id', committedCommandId.value);
  if (statusFilter.value) qs.set('status', statusFilter.value);
  if (eventType.value) qs.set('type', eventType.value);
  const nextHash = qs.toString() ? `#/logs?${qs.toString()}` : '#/logs';
  if (window.location.hash !== nextHash) {
    try {
      window.history.replaceState(null, '', nextHash);
    } catch {
      /* ignore */
    }
  }
}

function applyRouteQuery(q: URLSearchParams): boolean {
  const rawTab = q.get('tab');
  const nextTab: LogTab =
    rawTab === 'health' || rawTab === 'scheduled' || rawTab === 'device' || (rawTab === 'audit' && isAdmin.value)
      ? rawTab
      : 'terminal';
  const nextMode: HealthLogMode = q.get('mode') === 'probe' ? 'probe' : 'heartbeat';
  const nextDev = q.get('device_id') ?? '';
  const rawCmd = q.get('command_id') ?? '';
  const nextCmd = rawCmd.trim();
  const nextStatus = q.get('status') ?? '';
  const nextEvent = q.get('type') ?? '';

  const changed =
    tab.value !== nextTab ||
    healthMode.value !== nextMode ||
    deviceId.value !== nextDev ||
    committedCommandId.value !== nextCmd ||
    statusFilter.value !== nextStatus ||
    eventType.value !== nextEvent;

  tab.value = nextTab;
  healthMode.value = nextMode;
  deviceId.value = nextDev;
  commandId.value = rawCmd;
  committedCommandId.value = nextCmd;
  statusFilter.value = nextStatus;
  eventType.value = nextEvent;
  if (changed) page.value = 1;
  return changed;
}

if (routeState.path === '/logs') {
  applyRouteQuery(routeState.query);
}

const view = useKeepAliveView({
  onEnter({ isInitial, routeChanged }) {
    if (!isInitial && routeChanged) {
      applyRouteQuery(routeState.query);
    } else if (!isAdmin.value && tab.value === 'audit') {
      tab.value = 'terminal';
      page.value = 1;
    }
    syncUrlQuery();
    if (isInitial) {
      hydrateFleetFromCache();
      if (!fleetDevices.value.length) void refreshFleet().catch(() => {});
    } else {
      void refreshFleet().catch(() => {});
    }
  },
  onRouteChange() {
    if (routeState.path !== '/logs') return;
    applyRouteQuery(routeState.query);
    syncUrlQuery();
  },
  onLeave() {
    preview.value = null;
    cleanupOpen.value = false;
  },
  watchUserChange(nextUid) {
    perPage.value = loadSavedPerPage(nextUid);
    preview.value = null;
    cleanupOpen.value = false;
    if (!isAdmin.value && tab.value === 'audit') {
      tab.value = 'terminal';
      page.value = 1;
    }
  },
});

const logsQuery = useCachedQuery<LogsQueryResult>({
  bag: 'view',
  key: () => queryKey.value,
  enabled: () => currentUserId.value !== undefined && (tab.value !== 'audit' || isAdmin.value),
  fetcher: async () => {
    const curTab = tab.value;
    const curHealthMode = healthMode.value;
    const curIsCmd = curTab === 'terminal' || curTab === 'scheduled' || (curTab === 'health' && curHealthMode === 'probe');
    const params = { page: page.value, per_page: perPage.value };
    const dev = deviceId.value || undefined;
    const ev = eventType.value || undefined;

    const res: { logs?: Array<CommandLogDTO | DeviceLogDTO | AuditLogDTO>; total?: number } = curIsCmd
      ? await api.listCommandLogs({
          ...params,
          type: curTab === 'terminal' ? 'immediate' : curTab === 'scheduled' ? 'cron,once' : undefined,
          source: curTab === 'health' ? 'health' : undefined,
          device_id: dev,
          command_id: committedCommandId.value || undefined,
          status: statusFilter.value || undefined,
        })
      : curTab === 'audit'
        ? await api.listAuditLogs(params)
        : await api.listDeviceLogs(
            curTab === 'health'
              ? { ...params, device_id: dev, type: 'heartbeat,health_online' }
              : { ...params, device_id: dev, type: ev, exclude_type: ev ? undefined : 'heartbeat' },
          );

    const rows = res.logs ?? [];
    return { kind: curIsCmd ? 'cmd' : curTab === 'audit' ? 'aud' : 'dev', total: res.total ?? rows.length, logs: rows };
  },
  onError: (err) => {
    if (!view.isActive.value) return;
    if (!manualRefreshing.value && logsQuery.data.value !== undefined) return;
    toast(err instanceof ApiError ? err.message : t('logs.loadFailed'), 'err');
  },
});

const total = computed(() => logsQuery.data.value?.total ?? 0);
const loading = computed(() => logsQuery.loading.value || manualRefreshing.value);

const matchedLogs = computed(() => {
  const d = logsQuery.data.value;
  if (!d || (d.kind && d.kind !== currentKind.value)) return [];
  return d.logs ?? [];
});

const cmdLogs = computed(() => (isCmdMode.value ? (matchedLogs.value as CommandLogDTO[]) : []));
const devLogs = computed(() => (!isCmdMode.value && tab.value !== 'audit' ? (matchedLogs.value as DeviceLogDTO[]) : []));
const auditLogs = computed(() => (!isCmdMode.value && tab.value === 'audit' ? (matchedLogs.value as AuditLogDTO[]) : []));

function exitCodeInfo(code: number | undefined | null, status?: string): { cls: string; text: string } {
  if (status === 'queued' || status === 'running' || code === undefined || code === null) {
    return { cls: 'bd-m', text: 'exit --' };
  }
  return { cls: code === 0 ? 'bd-ok' : 'bd-er', text: `exit ${code}` };
}

function formatTelemetrySummary(l: DeviceLogDTO): { isMetrics: boolean; text: string } {
  const m = (l.metadata?.metrics ?? null) as {
    cpu_usage?: number;
    memory_used?: number;
    memory_total?: number;
    memory_percent?: number;
    disk_usage?: number;
    network_in?: number;
    network_out?: number;
    load_avg?: string;
  } | null;
  if (!m || typeof m !== 'object') return { isMetrics: false, text: l.message };
  const parts: string[] = [];
  if (typeof m.cpu_usage === 'number') parts.push(`CPU ${clampPercent(m.cpu_usage).toFixed(1)}%`);
  if (m.memory_total || m.memory_percent !== undefined) {
    const pct = getMemoryPercent(m as never);
    parts.push(
      m.memory_total
        ? `${t('logs.metricMem')} ${formatMemory(m.memory_used)}/${formatMemory(m.memory_total)} (${pct.toFixed(0)}%)`
        : `${t('logs.metricMem')} ${pct.toFixed(1)}%`,
    );
  }
  if (typeof m.disk_usage === 'number') parts.push(`${t('logs.metricDisk')} ${clampPercent(m.disk_usage).toFixed(0)}%`);
  if (m.load_avg) parts.push(`Load ${m.load_avg}`);
  if (typeof m.network_in === 'number' && typeof m.network_out === 'number') {
    parts.push(`${t('logs.metricNet')} ↓${formatRate(m.network_in)} ↑${formatRate(m.network_out)}`);
  }
  return parts.length ? { isMetrics: true, text: parts.join(' · ') } : { isMetrics: false, text: l.message };
}

const cmdRows = computed(() =>
  cmdLogs.value.map((l) => {
    const src = commandSourceMeta(
      tab.value === 'scheduled' ? l.command_type : l.command_type ?? 'immediate',
      l.command_name,
    );
    const rawName = (l.command_name ?? '').trim();
    const rawContent = (l.command_content ?? '').trim();
    const hideTitle = !rawName || (Boolean(rawContent) && (rawName.startsWith('quick:') || rawName === rawContent));
    const titleText = hideTitle ? rawContent || l.command_id || l.execution_id : rawName;
    const subCmd = !hideTitle ? rawContent || l.execution_id : '';
    return {
      log: l,
      src,
      hideTitle,
      titleText,
      subCmd,
      outTxt: stripAnsi(l.output_preview || ''),
      hostName: l.device_name || devNameMap.value.get(l.device_id) || l.device_id,
      exit: exitCodeInfo(l.exit_code, l.status),
    };
  }),
);

const devRows = computed(() =>
  devLogs.value.map((l) => ({
    log: l,
    hostName: devNameMap.value.get(l.device_id) || l.device_id,
    ip: typeof l.metadata?.ip_address === 'string' && l.metadata.ip_address ? l.metadata.ip_address : '',
    telemetry: formatTelemetrySummary(l),
  })),
);

const audRows = computed(() =>
  auditLogs.value.map((l) => ({ log: l, operator: l.username || `uid:${l.user_id}` })),
);

function updateFilter(fn: () => void) {
  fn();
  page.value = 1;
  syncUrlQuery();
}

function selectTab(nextTab: LogTab) {
  if ((nextTab === 'audit' && !isAdmin.value) || nextTab === tab.value) return;
  updateFilter(() => { tab.value = nextTab; });
}

const { handlers: swipeHandlers } = useSwipeGesture({
  enabled: () =>
    Boolean(view.isActive.value && !preview.value && !cleanupOpen.value && !state.mobileMenuOpen),
  onSwipeEnd({ direction }) {
    const tabIds = tabItems.value.map((item) => item[0]);
    const next = getAdjacentItem(tabIds, tab.value, direction);
    if (next) {
      selectTab(next);
      return true;
    }
    return false;
  },
});

function selectHealthMode(nextMode: HealthLogMode) {
  if (nextMode === healthMode.value) return;
  updateFilter(() => { healthMode.value = nextMode; });
}

function onCommandIdCommit() {
  const next = commandId.value.trim();
  if (next === committedCommandId.value && page.value === 1) return;
  updateFilter(() => { committedCommandId.value = next; });
}

function onPageChange(nextPage: number) {
  const totalPages = Math.max(1, Math.ceil(total.value / perPage.value));
  const clamped = Math.max(1, Math.min(totalPages, nextPage));
  if (clamped !== page.value) page.value = clamped;
}

function onPerPageChange(nextPerPage: number) {
  if (!ALLOWED_PP.has(nextPerPage)) return;
  saveUserPref(currentUserId.value, LOGS_PP_PREF, String(nextPerPage));
  perPage.value = nextPerPage;
  page.value = 1;
}

async function handleRefresh() {
  manualRefreshing.value = true;
  try {
    await logsQuery.refresh({ force: true });
  } finally {
    manualRefreshing.value = false;
  }
}

function onDevRowClick(ev: MouseEvent, log: DeviceLogDTO) {
  if ((ev.target as HTMLElement | null)?.closest('button,a')) return;
  preview.value = { kind: 'dev', log };
}

function onAudRowClick(ev: MouseEvent, log: AuditLogDTO) {
  if ((ev.target as HTMLElement | null)?.closest('button,a')) return;
  preview.value = { kind: 'aud', log };
}

async function openCleanupModal() {
  const seq = view.viewSeq.value;
  const sys = await ensureSystemInfo();
  if (view.isStale(seq)) return;
  const curRet = Math.max(1, Number(sys?.log_retention_days ?? state.systemInfo?.log_retention_days) || 30);
  cleanDays.value = String(curRet);
  cleanupOpen.value = true;
}

async function submitCleanup() {
  if (cleaning.value) return;
  const daysRaw = String(cleanDays.value ?? '').trim();
  if (!/^\d+$/.test(daysRaw) || Number(daysRaw) < 1 || Number(daysRaw) > 3650) {
    toast(t('logs.cleanupInvalidDays'), 'warn');
    return;
  }
  const seq = view.viewSeq.value;
  cleaning.value = true;
  try {
    await runGuardedMutation(() => api.runSystemCleanup({ retention_days: Number(daysRaw) }), {
      isAlive: () => !view.isStale(seq),
      invalidatePrefixes: ['logs:'],
      errorTitle: t('logs.cleanupFailed'),
      onSuccess: (res) => {
        const delCnt = Object.values(res.deleted ?? {}).reduce((a, n) => a + (Number(n) || 0), 0);
        cleanupOpen.value = false;
        toast(t('logs.cleanupDone', { days: res.retention_days, count: delCnt }), 'ok');
      },
    });
  } finally {
    cleaning.value = false;
  }
}
</script>

<template>
  <div
    @touchstart.passive="swipeHandlers.onTouchstart"
    @touchmove.passive="swipeHandlers.onTouchmove"
    @touchend="swipeHandlers.onTouchend"
    @touchcancel="swipeHandlers.onTouchcancel"
  >
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ t('logs.title') }}</h2>
      </div>
      <div class="row gsm wrap">
        <button v-if="isAdmin" id="logs-cleanup" type="button" class="btn bsm bg ter" @click="openCleanupModal">
          <span v-html="icons.trash()" /> {{ t('logs.cleanupBtn') }}
        </button>
        <button id="logs-refresh" type="button" class="btn bsm bg" @click="handleRefresh">
          <span v-html="icons.refresh()" /> {{ t('logs.refresh') }}
        </button>
      </div>
    </div>

    <div class="card tb-c ssm">
      <div class="rb wrap gsm">
        <div class="tabs">
          <button
            v-for="[k, lbl] in tabItems"
            :key="k"
            type="button"
            class="tab-btn"
            :class="{ active: tab === k }"
            @click="selectTab(k)"
          >
            {{ lbl }}
          </button>
        </div>
        <span class="mut txs num">{{ t('logs.totalCount', { total }) }}</span>
      </div>

      <div v-if="tab === 'health'" class="toolbar">
        <div class="tabs tabs-sm">
          <button type="button" class="tab-btn" :class="{ active: healthMode === 'heartbeat' }" @click="selectHealthMode('heartbeat')">
            {{ t('logs.healthHeartbeat') }}
          </button>
          <button type="button" class="tab-btn" :class="{ active: healthMode === 'probe' }" @click="selectHealthMode('probe')">
            {{ t('logs.healthProbe') }}
          </button>
        </div>
        <CustomSelect id="l-dev" :model-value="deviceId" :options="devOptions" size="sm" @update:model-value="(v) => updateFilter(() => { deviceId = v; })" />
        <template v-if="healthMode === 'probe'">
          <input
            id="l-cmd"
            v-model="commandId"
            type="text"
            class="input ism mono"
            :placeholder="t('logs.cmdIdPlaceholder')"
            @change="onCommandIdCommit"
            @keydown.enter="onCommandIdCommit"
          >
          <CustomSelect id="l-status" :model-value="statusFilter" :options="statusOptions" size="sm" @update:model-value="(v) => updateFilter(() => { statusFilter = v; })" />
        </template>
      </div>

      <div v-else-if="tab === 'terminal' || tab === 'scheduled'" class="toolbar">
        <CustomSelect id="l-dev" :model-value="deviceId" :options="devOptions" size="sm" @update:model-value="(v) => updateFilter(() => { deviceId = v; })" />
        <input
          id="l-cmd"
          v-model="commandId"
          type="text"
          class="input ism mono"
          :placeholder="t('logs.cmdIdPlaceholder')"
          @change="onCommandIdCommit"
          @keydown.enter="onCommandIdCommit"
        >
        <CustomSelect id="l-status" :model-value="statusFilter" :options="statusOptions" size="sm" @update:model-value="(v) => updateFilter(() => { statusFilter = v; })" />
      </div>

      <div v-else-if="tab === 'device'" class="toolbar">
        <CustomSelect id="l-dev" :model-value="deviceId" :options="devOptions" size="sm" @update:model-value="(v) => updateFilter(() => { deviceId = v; })" />
        <CustomSelect id="l-evtype" :model-value="eventType" :options="eventTypeOptions" size="sm" @update:model-value="(v) => updateFilter(() => { eventType = v; })" />
      </div>
    </div>

    <div class="card card-tbl mt-3">
      <template v-if="isCmdMode">
        <div v-if="cmdRows.length" class="table-wrap">
          <table class="tbl tbl-r">
            <thead>
              <tr>
                <th>{{ firstCmdLabel }}</th>
                <th>{{ t('logs.colTargetHost') }}</th>
                <th>{{ t('logs.colStatus') }}</th>
                <th>{{ t('logs.colExitCode') }}</th>
                <th>{{ t('logs.colOutputPreview') }}</th>
                <th>{{ t('logs.colStartedAt') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in cmdRows"
                :key="row.log.result_id || `${row.log.execution_id}-${row.log.device_id}`"
                class="log-row"
                :title="t('logs.clickPreviewFull')"
                @click="preview = { kind: 'cmd', log: row.log }"
              >
                <td :data-lbl="firstCmdLabel">
                  <div class="sxs">
                    <div class="row gxs wrap">
                      <span class="tag" :class="row.src.cls">{{ row.src.label }}</span>
                      <strong class="tsm" :class="{ 'mono truncate max-w-260': row.hideTitle }" :title="row.titleText">{{ row.titleText }}</strong>
                    </div>
                    <div v-if="row.subCmd" class="mut t2xs mono truncate max-w-260" :title="row.subCmd">{{ row.subCmd }}</div>
                  </div>
                </td>
                <td class="nw" :data-lbl="t('logs.colTargetHost')">{{ row.hostName }}</td>
                <td :data-lbl="t('logs.colStatus')"><StatusBadge :status="row.log.status" /></td>
                <td :data-lbl="t('logs.colExitCode')"><span class="bdg" :class="row.exit.cls">{{ row.exit.text }}</span></td>
                <td :data-lbl="t('logs.colOutputPreview')"><div class="mono txs truncate max-w-260" :title="row.outTxt">{{ row.outTxt }}</div></td>
                <td class="txs mut num nw" :data-lbl="t('logs.colStartedAt')">{{ formatDate(row.log.started_at) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="emp-i mut">{{ loading ? t('logs.loading') : cmdEmptyMsg }}</div>
      </template>

      <template v-else-if="tab === 'health'">
        <div v-if="devRows.length" class="table-wrap">
          <table class="tbl tbl-r">
            <thead>
              <tr>
                <th>{{ t('logs.colTime') }}</th>
                <th>{{ t('logs.colHost') }}</th>
                <th>{{ t('logs.colType') }}</th>
                <th>{{ t('logs.colHealthSummary') }}</th>
                <th>{{ t('logs.colSourceIp') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in devRows" :key="row.log.id" class="log-row" :title="t('logs.clickDetail')" @click="onDevRowClick($event, row.log)">
                <td class="txs mut mono num nw" :data-lbl="t('logs.colTime')">{{ formatDate(row.log.timestamp) }}</td>
                <td class="nw" :data-lbl="t('logs.colHost')"><strong>{{ row.hostName }}</strong></td>
                <td :data-lbl="t('logs.colType')">
                  <span class="tag" :class="row.log.type === 'health_online' ? 'tag-accent' : 'tag-ok'">
                    {{ row.log.type === 'health_online' ? t('logs.tagOnline') : t('logs.tagHeartbeat') }}
                  </span>
                </td>
                <td :data-lbl="t('logs.colHealthSummary')">
                  <span v-if="row.telemetry.isMetrics" class="mono txs num">{{ row.telemetry.text }}</span>
                  <template v-else>{{ row.telemetry.text }}</template>
                </td>
                <td :data-lbl="t('logs.colSourceIp')">
                  <IpCopy v-if="row.ip" :ip="row.ip" extra-class="txs" />
                  <span v-else class="mut txs">—</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="emp-i mut">
          {{ loading ? t('logs.loading') : t('logs.emptyHeartbeat') }}
        </div>
      </template>

      <template v-else-if="tab === 'device'">
        <div v-if="devRows.length" class="table-wrap">
          <table class="tbl tbl-r">
            <thead>
              <tr>
                <th>{{ t('logs.colTime') }}</th>
                <th>{{ t('logs.colHost') }}</th>
                <th>{{ t('logs.colEventType') }}</th>
                <th>{{ t('logs.colDetail') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in devRows" :key="row.log.id" class="log-row" :title="t('logs.clickViewDetail')" @click="onDevRowClick($event, row.log)">
                <td class="txs mut mono num nw" :data-lbl="t('logs.colTime')">{{ formatDate(row.log.timestamp) }}</td>
                <td class="nw" :data-lbl="t('logs.colHost')"><strong>{{ row.hostName }}</strong></td>
                <td :data-lbl="t('logs.colEventType')"><span class="tag">{{ row.log.type }}</span></td>
                <td class="tsm" :data-lbl="t('logs.colDetail')">{{ row.log.message }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="emp-i mut">{{ loading ? t('logs.loading') : t('logs.emptyDevice') }}</div>
      </template>

      <template v-else>
        <div v-if="audRows.length" class="table-wrap">
          <table class="tbl tbl-r">
            <thead>
              <tr>
                <th>{{ t('logs.colTime') }}</th>
                <th>{{ t('logs.colOperator') }}</th>
                <th>{{ t('logs.colAction') }}</th>
                <th>{{ t('logs.colTargetObj') }}</th>
                <th>{{ t('logs.colSourceIp') }}</th>
                <th>{{ t('logs.colDetail') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in audRows" :key="row.log.id" class="log-row" :title="t('logs.clickViewDetail')" @click="onAudRowClick($event, row.log)">
                <td class="txs mut mono num nw" :data-lbl="t('logs.colTime')">{{ formatDate(row.log.timestamp) }}</td>
                <td class="nw" :data-lbl="t('logs.colOperator')"><strong>{{ row.operator }}</strong></td>
                <td :data-lbl="t('logs.colAction')"><span class="tag">{{ row.log.action }}</span></td>
                <td class="mono txs" :data-lbl="t('logs.colTargetObj')">{{ row.log.target_id || '—' }}</td>
                <td class="nw" :data-lbl="t('logs.colSourceIp')">
                  <IpCopy v-if="row.log.ip" :ip="row.log.ip" extra-class="txs" />
                  <template v-else>—</template>
                </td>
                <td class="txs mut" :data-lbl="t('logs.colDetail')">{{ row.log.detail || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="emp-i mut">{{ loading ? t('logs.loading') : t('logs.emptyAudit') }}</div>
      </template>

      <PaginationBar :page="page" :total="total" :per-page="perPage" @update:page="onPageChange" @update:per-page="onPerPageChange" />
    </div>

    <LogPreviewModal :preview="preview" :device-name-map="devNameMap" @close="preview = null" />

    <AppModal :open="cleanupOpen" :title="t('logs.cleanupTitle')" @close="cleanupOpen = false">
      <form id="logs-clean-form" class="ssm" @submit.prevent="submitCleanup">
        <div class="alert alert-warn">
          {{ t('logs.cleanupWarn') }}
        </div>
        <div class="field">
          <label for="clean-days">{{ t('logs.cleanupDaysLabel') }}</label>
          <input id="clean-days" v-model="cleanDays" type="number" class="input mono num" min="1" max="3650" step="1" required>
        </div>
        <div class="row gxs wrap">
          <button v-for="n in CLEANUP_PRESETS" :key="n" type="button" class="chip t2xs" @click="cleanDays = String(n)">
            {{ t('logs.cleanupKeepDays', { n }) }}
          </button>
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bsm bg" @click="cleanupOpen = false">{{ t('logs.cancel') }}</button>
        <button type="submit" form="logs-clean-form" class="btn bsm bp" :disabled="cleaning">
          {{ cleaning ? t('logs.cleaning') : t('logs.cleanupConfirm') }}
        </button>
      </template>
    </AppModal>
  </div>
</template>
