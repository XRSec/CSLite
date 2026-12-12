<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  CommandLogDTO,
  DeviceDTO,
  GroupDTO,
  HealthHistoryRange,
  HealthHistoryResponse,
  PlatformType,
} from '../../../shared/types';
import { api, ApiError } from '../api';
import type { NetChartMode } from '../components/charts';
import type { DetailTab } from '../components/device-detail-panels';
import { openUpgradeDevicesModal, showDeviceIpsModal } from '../components/device-modals';
import { showInstallModal } from '../components/install-modal';
import { PLAT_OPTS } from '../components/ui';
import AppModal from '../components/vue/AppModal.vue';
import CustomSelect from '../components/vue/CustomSelect.vue';
import DeviceDetailPanels from '../components/vue/DeviceDetailPanels.vue';
import DeviceMetricsPanel from '../components/vue/DeviceMetricsPanel.vue';
import IpCopy from '../components/vue/IpCopy.vue';
import OsBadge from '../components/vue/OsBadge.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import { useCachedQuery } from '../composables/useCachedQuery';
import { useDeviceTerminal } from '../composables/useDeviceTerminal';
import { fleetDevices, fleetGroups, refreshFleet } from '../composables/useFleet';
import { useHealthHistory } from '../composables/useHealthHistory';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, runGuardedMutation, sessionEpoch } from '../composables/useSession';
import { getAdjacentItem, useSwipeGesture } from '../composables/useSwipeGesture';
import { pollSchedule } from '../composables/useSystemInfo';
import { t } from '../i18n';
import { icons } from '../icons';
import { loadFleetSnapshot } from '../lib/fleet-cache';
import { formatCadence, groupToneClass } from '../lib/poll-health';
import { navigate, routeState } from '../router';
import { closeHostTab, openHostTab, pushTelemetrySample, state, toast } from '../state';
import {
  clampPercent,
  deviceGroupIds,
  deviceIps,
  formatDuration,
  formatMemory,
  formatRate,
  formatRelativeZh,
  getMemoryPercent,
  platformMeta,
} from '../utils';

defineOptions({ name: 'DeviceDetailView' });

type TaskFilter = 'all' | 'immediate' | 'health' | 'scheduled';

const subnavItems = computed<ReadonlyArray<[DetailTab, string, () => string]>>(() => [
  ['metrics', t('dev.colMetrics'), icons.activity],
  ['terminal', t('dev.onlineTerm'), icons.console],
  ['status', t('detail.tabStatus'), icons.cpu],
  ['tasks', t('detail.tabTasks'), icons.logs],
]);

const EDIT_PLAT_OPTS: Array<[string, string]> = [...PLAT_OPTS, ['unix', 'UNIX'], ['other', 'Other']];

let loadedDeviceId = '';
let cleanupPollers: () => void = () => {};
let resetTerminal: (shell?: string) => void = () => {};
let triggerHealthProbe: () => Promise<void> = () => Promise.resolve();

const device = ref<DeviceDTO | null>(null);
const groups = ref<GroupDTO[]>([]);
const loading = ref(false);
const loadError = ref('');

const activeTab = ref<DetailTab>('metrics');
const netMode = ref<NetChartMode>('both');
const expandedLogIdx = ref<number | null>(null);
const diffLogIdx = ref<number | null>(null);
const taskFilter = ref<TaskFilter>('all');
const healthRange = ref<'live' | HealthHistoryRange>('live');

const editOpen = ref(false);
const editName = ref('');
const editPlatform = ref('linux');
const editGroups = ref<string[]>([]);
const editSaving = ref(false);

const deleteOpen = ref(false);
const deleting = ref(false);

const currentDeviceId = computed(() => routeState.params.id ?? '');
const platKey = computed(() => platformMeta(device.value?.platform).key);

function parseTabQuery(): DetailTab | null {
  const raw = routeState.query.get('tab');
  return raw === 'metrics' || raw === 'terminal' || raw === 'status' || raw === 'tasks' ? raw : null;
}

function consumeAutoProbeQuery(devId: string): void {
  if (routeState.query.get('probe') !== '1') return;
  window.history?.replaceState?.(
    null,
    '',
    `#/devices/${encodeURIComponent(devId)}?tab=${activeTab.value}`,
  );
  void triggerHealthProbe();
}

const keepAlive = useKeepAliveView({
  onEnter({ seq }) {
    const id = currentDeviceId.value;
    if (!id || id !== loadedDeviceId) {
      void initForDevice(id, seq);
      return;
    }
    const qTab = parseTabQuery();
    if (qTab) activeTab.value = qTab;
    void hydrateFresh(id, true, seq);
    if (device.value) consumeAutoProbeQuery(device.value.id);
  },
  onLeave: () => cleanupPollers(),
  onRouteChange({ seq }) {
    if (!routeState.path.startsWith('/devices/')) return;
    const id = currentDeviceId.value;
    if (!id || id !== loadedDeviceId) {
      void initForDevice(id, seq);
      return;
    }
    activeTab.value = parseTabQuery() ?? 'metrics';
    if (device.value) consumeAutoProbeQuery(device.value.id);
  },
  watchUserChange(nextUid) {
    keepAlive.bumpSeq();
    cleanupPollers();
    loadedDeviceId = '';
    device.value = null;
    groups.value = [];
    loadError.value = '';
    loading.value = false;
    editOpen.value = false;
    deleteOpen.value = false;
    resetTerminal('auto');
    if (nextUid !== undefined && keepAlive.isActive.value && routeState.path.startsWith('/devices/')) {
      void initForDevice(currentDeviceId.value, keepAlive.viewSeq.value);
    }
  },
});

const activeHealthRange = computed<HealthHistoryRange>(() =>
  healthRange.value === 'live' ? '1h' : healthRange.value,
);

const healthQuery = useHealthHistory({
  range: () => activeHealthRange.value,
  deviceId: () => currentDeviceId.value,
  isAlive: () => keepAlive.isActive.value,
});

const healthCache = computed<Partial<Record<HealthHistoryRange, HealthHistoryResponse>>>(() => {
  const data = healthQuery.data.value;
  return data ? { [activeHealthRange.value]: data } : {};
});

const recentLogsQuery = useCachedQuery<CommandLogDTO[]>({
  key: () => (currentDeviceId.value ? `devlogs:${currentDeviceId.value}` : ''),
  bag: 'view',
  fetcher: async () => {
    const id = currentDeviceId.value;
    const epoch = sessionEpoch.value;
    const uid = state.user?.id;
    if (!id || !keepAlive.isActive.value) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    const res = await api.listCommandLogs({ device_id: id, per_page: 25 });
    if (!isSessionCurrent(epoch, uid) || !keepAlive.isActive.value) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }
    return res.logs ?? [];
  },
  onError: (err) => {
    if (!recentLogsQuery.data.value && keepAlive.isActive.value) {
      toast(err instanceof ApiError ? err.message : t('detail.loadLogsErr'), 'err');
    }
  },
});

const recentLogs = computed(() => recentLogsQuery.data.value ?? []);

function refreshRecentLogs(): Promise<CommandLogDTO[] | undefined> {
  return recentLogsQuery.refresh({ force: true });
}

const {
  termTabs,
  activeTermId,
  termTheme,
  cmdHistory,
  histIdx,
  lastUserScrollAt,
  termPinned,
  diags,
  healthProbe,
  resetTerminalForDevice,
  runHealthProbe,
  runDiagnostic,
  runAllDiagnostics,
  onChangeTheme,
  onNewTermTab,
  onCloseTermTab,
  onUpdateTermShell,
  onUpdateTermTimeout,
  onClearTerm,
  onStopTerm,
  onExecTerm,
  cleanupAllPollers,
} = useDeviceTerminal({
  device,
  platKey,
  activeTab,
  isAlive: () => keepAlive.isActive.value,
  onRefreshDevice: (silent) => refreshDevice(Boolean(silent)),
  onRefreshLogs: refreshRecentLogs,
});

cleanupPollers = cleanupAllPollers;
resetTerminal = resetTerminalForDevice;
triggerHealthProbe = runHealthProbe;

const pollSec = computed(() => Math.max(5, Number(pollSchedule.value.pollInterval) || 60));
const hbSec = computed(() =>
  Math.max(pollSec.value, Number(pollSchedule.value.heartbeatInterval) || Math.max(300, pollSec.value * 5)),
);
const ips = computed(() => (device.value ? deviceIps(device.value) : []));
const memPct = computed(() => getMemoryPercent(device.value?.metrics));

const statusExtra = computed(() => {
  const d = device.value;
  if (!d) return undefined;
  if (d.status === 'online') return d.metrics?.uptime ? t('detail.uptimePrefix', { dur: formatDuration(d.metrics.uptime) }) : undefined;
  if (d.status === 'offline') return t('detail.lastSeenPrefix', { rel: formatRelativeZh(d.last_seen) });
  return undefined;
});

const deviceSubline = computed(() => {
  const d = device.value;
  if (!d) return '';
  const meta = platformMeta(d.platform);
  return [
    d.id,
    meta.label,
    d.os_version,
    d.arch,
    d.agent_version && `v${d.agent_version.replace(/^v/, '')}`,
  ]
    .filter(Boolean)
    .join(' · ');
});

function groupName(gid?: string | null): string {
  return gid ? (groups.value.find((g) => g.id === gid)?.name ?? gid) : '';
}

async function hydrateFresh(id: string, paintUpdates: boolean, seq: number): Promise<DeviceDTO | null> {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  try {
    const [dev, grpRes] = await Promise.all([
      api.getDevice(id),
      groups.value.length ? Promise.resolve(groups.value) : api.listGroups().catch(() => [] as GroupDTO[]),
    ]);
    if (!isSessionCurrent(epoch, uid) || keepAlive.isStale(seq)) return null;
    const devChanged = Boolean(device.value && JSON.stringify(dev) !== JSON.stringify(device.value));
    device.value = dev;
    groups.value = grpRes;
    state.groupsCache = grpRes;
    if (!paintUpdates || devChanged) {
      if (dev.metrics) pushTelemetrySample(dev.id, dev.metrics);
      openHostTab({ id: dev.id, name: dev.name, platform: dev.platform, status: dev.status });
    }
    return dev;
  } catch (err) {
    if (paintUpdates || !isSessionCurrent(epoch, uid) || keepAlive.isStale(seq)) return null;
    loadError.value = err instanceof Error ? err.message : t('detail.loadErr');
    return null;
  }
}

async function initForDevice(id: string, seq: number): Promise<void> {
  cleanupAllPollers();
  loadedDeviceId = id;
  loadError.value = '';

  if (!id) {
    resetTerminalForDevice('auto');
    device.value = null;
    loading.value = false;
    return;
  }

  activeTab.value = parseTabQuery() ?? 'metrics';
  netMode.value = 'both';
  expandedLogIdx.value = null;
  diffLogIdx.value = null;
  taskFilter.value = 'all';
  healthRange.value = 'live';

  const uid = state.user?.id;
  const snap = loadFleetSnapshot(uid);
  const warmDev =
    fleetDevices.value.find((d) => d.id === id) ?? snap.devices.find((d) => d.id === id) ?? null;
  groups.value = snap.groups.length
    ? snap.groups
    : fleetGroups.value.length
      ? fleetGroups.value
      : state.groupsCache;

  const initShell = warmDev && platformMeta(warmDev.platform).key === 'windows' ? 'powershell' : 'auto';
  resetTerminalForDevice(initShell);

  if (warmDev) {
    device.value = warmDev;
    loading.value = false;
    openHostTab({ id: warmDev.id, name: warmDev.name, platform: warmDev.platform, status: warmDev.status });
    if (warmDev.metrics) pushTelemetrySample(warmDev.id, warmDev.metrics);
    void hydrateFresh(id, true, seq);
  } else {
    device.value = null;
    loading.value = true;
    const freshDev = await hydrateFresh(id, false, seq);
    if (keepAlive.isStale(seq)) return;
    loading.value = false;
    if (!freshDev) return;
    if (platformMeta(freshDev.platform).key === 'windows' && termTabs.value[0]?.shell === 'auto') {
      termTabs.value[0].shell = 'powershell';
    }
  }

  if (device.value) consumeAutoProbeQuery(device.value.id);
}

function loadHealthHistory(_range: HealthHistoryRange): void {
  void healthQuery.refresh();
}

async function refreshDevice(silent: boolean): Promise<void> {
  const dev = device.value;
  if (!dev) return;
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  const seq = keepAlive.viewSeq.value;
  const id = dev.id;
  const [stRes, fullDev] = await Promise.all([
    api.getDeviceStatus(id).catch(() => null),
    api.getDevice(id).catch(() => null),
  ]);
  if (!isSessionCurrent(epoch, uid) || keepAlive.isStale(seq)) return;
  if (fullDev) {
    device.value = fullDev;
  } else if (stRes && device.value) {
    device.value = {
      ...device.value,
      status: stRes.status,
      last_seen: stRes.last_updated,
      metrics: stRes.metrics ?? device.value.metrics,
    };
  } else {
    if (!silent) toast(t('detail.refreshStatusErr'), 'err');
    return;
  }
  const updated = device.value!;
  if (updated.metrics) pushTelemetrySample(updated.id, updated.metrics);
  openHostTab({ id: updated.id, name: updated.name, platform: updated.platform, status: updated.status });
  void healthQuery.refresh({ force: true });
}

function switchTab(next: DetailTab): void {
  if (!device.value || next === activeTab.value) return;
  activeTab.value = next;
  window.history?.replaceState?.(
    null,
    '',
    `#/devices/${encodeURIComponent(device.value.id)}?tab=${next}`,
  );
}

const { handlers: swipeHandlers } = useSwipeGesture({
  enabled: () =>
    Boolean(
      keepAlive.isActive.value &&
      device.value &&
      !editOpen.value &&
      !deleteOpen.value &&
      !state.mobileMenuOpen,
    ),
  onSwipeEnd({ direction }) {
    const tabIds = subnavItems.value.map((item) => item[0]);
    const next = getAdjacentItem(tabIds, activeTab.value, direction);
    if (next) {
      switchTab(next);
      return true;
    }
    if (direction === 'right' && activeTab.value === tabIds[0]) {
      navigate('/');
      return true;
    }
    return false;
  },
});

function onShowIps(): void {
  if (device.value) showDeviceIpsModal(device.value.name, ips.value);
}

function onUpgradeDevice(): void {
  if (!device.value) return;
  const seq = keepAlive.viewSeq.value;
  openUpgradeDevicesModal([device.value], () => {
    if (keepAlive.isStale(seq)) return;
    void refreshDevice(true);
    void refreshRecentLogs();
  });
}

function onShowInstall(): void {
  if (!device.value) return;
  void showInstallModal({
    deviceId: device.value.id,
    name: device.value.name,
    platform: device.value.platform,
  });
}

async function onManualRefreshLogs(): Promise<void> {
  if (!device.value) return;
  recentLogsQuery.error.value = undefined;
  await recentLogsQuery.refresh({ force: true });
  if (keepAlive.isActive.value && recentLogsQuery.error.value) {
    const err = recentLogsQuery.error.value;
    toast(err instanceof ApiError ? err.message : t('detail.refreshErr'), 'err');
  }
}

function openEditModal(): void {
  const dev = device.value;
  if (!dev) return;
  editName.value = dev.name;
  editPlatform.value = platformMeta(dev.platform).key;
  editGroups.value = deviceGroupIds(dev);
  editOpen.value = true;
}

function toggleEditGroup(gid: string): void {
  const idx = editGroups.value.indexOf(gid);
  if (idx >= 0) editGroups.value.splice(idx, 1);
  else editGroups.value.push(gid);
}

async function submitEdit(): Promise<void> {
  const dev = device.value;
  const name = editName.value.trim();
  if (!dev || !name || editSaving.value) return;
  editSaving.value = true;
  try {
    await runGuardedMutation(
      () =>
        api.updateDevice(dev.id, {
          name,
          platform: editPlatform.value as PlatformType,
          group_ids: editGroups.value.slice(),
        }),
      {
        isAlive: () => keepAlive.isActive.value && currentDeviceId.value === dev.id,
        errorTitle: t('detail.opFailed'),
        onSuccess(updated) {
          device.value = updated;
          openHostTab({ id: updated.id, name: updated.name, platform: updated.platform, status: updated.status });
          editOpen.value = false;
          toast(t('dev.updatedToast'), 'ok');
          void refreshFleet();
        },
      },
    );
  } finally {
    editSaving.value = false;
  }
}

async function confirmDelete(): Promise<void> {
  const dev = device.value;
  if (!dev || deleting.value) return;
  deleting.value = true;
  try {
    await runGuardedMutation(() => api.deleteDevice(dev.id), {
      isAlive: () => keepAlive.isActive.value && currentDeviceId.value === dev.id,
      errorTitle: t('detail.opFailed'),
      onSuccess() {
        closeHostTab(dev.id);
        deleteOpen.value = false;
        toast(t('dev.deletedToast', { name: dev.name }), 'ok');
        void refreshFleet();
        navigate('/');
      },
    });
  } finally {
    deleting.value = false;
  }
}
</script>

<template>
  <div v-if="!currentDeviceId" class="emp-c">{{ t('detail.missingId') }}</div>

  <div v-else-if="loadError && !device" class="emp-c">
    <h3>{{ t('detail.notFound') }}</h3>
    <p class="mut">{{ loadError }}</p>
    <a href="#/" class="btn bsm bg mt-2">
      <span v-html="icons.back()" /> {{ t('detail.backList') }}
    </a>
  </div>

  <div v-else-if="loading && !device" class="ld-b">
    <span class="spinner" /> {{ t('detail.loading') }}
  </div>

  <div
    v-else-if="device"
    @touchstart.passive="swipeHandlers.onTouchstart"
    @touchmove.passive="swipeHandlers.onTouchmove"
    @touchend="swipeHandlers.onTouchend"
    @touchcancel="swipeHandlers.onTouchcancel"
  >
    <!-- Hero Header -->
    <div id="dd-hero" class="host-hero card">
      <div class="rb wrap gsm">
        <div class="row gsm ai-start min-w-0 flex-1">
          <OsBadge :platform="device.platform" size="md" />
          <div class="sxs min-w-0 flex-1">
            <div class="row gxs wrap">
              <h2 class="page-title">{{ device.name }}</h2>
              <StatusBadge :status="device.status" :extra-text="statusExtra" />
              <span class="tag num">{{ t('dash.cadence', { cadence: `${formatCadence(pollSec)}/${formatCadence(hbSec)}` }) }}</span>
              <span
                v-for="gid in deviceGroupIds(device)"
                :key="gid"
                class="grp-pill"
                :class="groupToneClass(gid)"
              >
                {{ groupName(gid) }}
              </span>
            </div>
            <div class="mut txs mono">{{ deviceSubline }}</div>
          </div>
        </div>

        <div class="row gxs wrap">
          <button type="button" class="btn bsm bp" :disabled="healthProbe.running" @click="runHealthProbe">
            <template v-if="healthProbe.running">{{ t('detail.probing') }}</template>
            <template v-else><span v-html="icons.activity()" /> {{ t('dev.healthProbe') }}</template>
          </button>
          <button type="button" class="btn bsm bg" @click="onUpgradeDevice">
            <span v-html="icons.download()" /> {{ t('detail.upgrade') }}
          </button>
          <button type="button" class="btn bsm bg" @click="refreshDevice(false)">
            <span v-html="icons.refresh()" /> {{ t('detail.refreshSnap') }}
          </button>
          <button type="button" class="btn bsm bg" @click="onShowInstall">
            <span v-html="icons.key()" /> {{ t('detail.installInstr') }}
          </button>
          <a class="btn bsm ba" :href="`#/console?devices=${encodeURIComponent(device.id)}`">
            <span v-html="icons.console()" /> {{ t('dash.batchExec') }}
          </a>
          <button type="button" class="btn bsm bg" :title="t('dev.editHost')" @click="openEditModal">
            <span v-html="icons.edit()" /> {{ t('detail.edit') }}
          </button>
          <button type="button" class="btn bsm bg ter" :title="t('dev.delHost')" @click="deleteOpen = true">
            <span v-html="icons.trash()" /> {{ t('detail.delete') }}
          </button>
        </div>
      </div>

      <div class="hero-stats mt-2">
        <div class="hero-stat">
          <span class="mut t2xs">{{ t('detail.ipHostname') }}</span>
          <strong class="mono tsm num">
            <span class="row gxs min-w-0">
              <IpCopy :ip="ips[0]" extra-class="tsm" />
              <button
                v-if="ips.length > 1"
                type="button"
                class="tag tag-accent num"
                :title="t('dev.ipsCountViewTip', { count: ips.length })"
                @click="onShowIps"
              >
                +{{ ips.length - 1 }}
              </button>
              <span v-if="device.hostname" class="mut truncate" :title="device.hostname">({{ device.hostname }})</span>
            </span>
          </strong>
        </div>

        <div class="hero-stat">
          <span class="mut t2xs">{{ t('detail.cpuLoad') }}</span>
          <strong class="mono tsm num">
            {{ device.metrics ? `${clampPercent(device.metrics.cpu_usage).toFixed(1)}%` : '—' }}
            <span class="mut">{{ device.metrics?.load_avg ? `(${device.metrics.load_avg})` : '' }}</span>
          </strong>
        </div>

        <div class="hero-stat">
          <span class="mut t2xs">{{ t('detail.memUsage') }}</span>
          <strong class="mono tsm num">
            {{
              device.metrics
                ? device.metrics.memory_total
                  ? `${formatMemory(device.metrics.memory_used)} / ${formatMemory(device.metrics.memory_total)} (${memPct.toFixed(0)}%)`
                  : formatMemory(device.metrics.memory_used)
                : '—'
            }}
          </strong>
        </div>

        <div class="hero-stat">
          <span class="mut t2xs">{{ t('detail.netRate') }}</span>
          <strong class="mono tsm num">
            {{ device.metrics ? `↓ ${formatRate(device.metrics.network_in)} · ↑ ${formatRate(device.metrics.network_out)}` : '—' }}
          </strong>
        </div>
      </div>
    </div>

    <!-- Workspace Layout -->
    <div class="ws-layout mt-3">
      <aside id="dd-subnav" class="ws-nav card">
        <button
          v-for="[k, lbl, ic] in subnavItems"
          :key="k"
          type="button"
          class="ws-nav-item"
          :class="{ active: activeTab === k }"
          @click="switchTab(k)"
        >
          <span v-html="ic()" />
          <span>{{ lbl }}</span>
        </button>
      </aside>

      <section id="dd-panel" class="ws-body">
        <DeviceMetricsPanel
          v-if="activeTab === 'metrics'"
          v-model:health-range="healthRange"
          v-model:net-mode="netMode"
          :device="device"
          :recent-logs="recentLogs"
          :health-probe="healthProbe"
          :poll-schedule="pollSchedule"
          :health-cache="healthCache"
          :health-loading="healthQuery.loading.value"
          @load-health-history="loadHealthHistory"
          @run-health-probe="runHealthProbe"
        />
        <DeviceDetailPanels
          v-else
          v-model:active-term-id="activeTermId"
          v-model:hist-idx="histIdx"
          v-model:term-pinned="termPinned"
          v-model:last-user-scroll-at="lastUserScrollAt"
          v-model:task-filter="taskFilter"
          v-model:expanded-log-idx="expandedLogIdx"
          v-model:diff-log-idx="diffLogIdx"
          :panel="activeTab"
          :device="device"
          :plat-key="platKey"
          :term-tabs="termTabs"
          :term-theme="termTheme"
          :cmd-history="cmdHistory"
          :diags="diags"
          :recent-logs="recentLogs"
          @update:term-theme="onChangeTheme"
          @update-term-shell="onUpdateTermShell"
          @update-term-timeout="onUpdateTermTimeout"
          @new-term-tab="onNewTermTab"
          @close-term-tab="onCloseTermTab"
          @clear-term="onClearTerm"
          @stop-term="onStopTerm"
          @exec-term="onExecTerm"
          @run-diag="runDiagnostic"
          @run-all-diag="runAllDiagnostics"
          @refresh-logs="onManualRefreshLogs"
        />
      </section>
    </div>

    <!-- Edit Device Modal -->
    <AppModal :open="editOpen" :title="t('dev.editHostTitle', { name: device?.name ?? '' })" @close="editOpen = false">
      <form id="dd-edit-dev-form" class="smd" @submit.prevent="submitEdit">
        <div class="field">
          <label for="dd-ed-name">{{ t('dev.hostName') }}</label>
          <input id="dd-ed-name" v-model="editName" class="input" type="text" required maxlength="100">
        </div>
        <div class="field">
          <label for="dd-ed-plat">{{ t('dev.platType') }}</label>
          <CustomSelect id="dd-ed-plat" v-model="editPlatform" :options="EDIT_PLAT_OPTS" size="full" />
        </div>
        <div class="field">
          <label>{{ t('dev.belongGrps') }}</label>
          <div class="grp-picker">
            <span v-if="!groups.length" class="mut txs">{{ t('dev.noGrpsHint') }}</span>
            <label
              v-for="g in groups"
              :key="g.id"
              class="grp-opt"
              :class="{ selected: editGroups.includes(g.id) }"
            >
              <input
                type="checkbox"
                :checked="editGroups.includes(g.id)"
                @change="toggleEditGroup(g.id)"
              >
              <span>{{ g.name }}</span>
            </label>
          </div>
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bg" @click="editOpen = false">{{ t('dev.cancel') }}</button>
        <button type="submit" form="dd-edit-dev-form" class="btn bp" :disabled="editSaving">{{ t('dev.saveChanges') }}</button>
      </template>
    </AppModal>

    <!-- Delete Device Modal -->
    <AppModal :open="deleteOpen" :title="t('dev.delHost')" @close="deleteOpen = false">
      <p>
        {{ t('dev.confirmDelSinglePre') }}<strong>{{ device?.name }}</strong> (<span class="mono">{{ device?.id }}</span>){{ t('dev.confirmDelSinglePost') }}
      </p>
      <template #footer>
        <button type="button" class="btn bg" @click="deleteOpen = false">{{ t('dev.cancel') }}</button>
        <button type="button" class="btn be" :disabled="deleting" @click="confirmDelete">{{ t('dev.confirmDel') }}</button>
      </template>
    </AppModal>
  </div>
</template>
