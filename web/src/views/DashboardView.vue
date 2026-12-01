<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  CommandDTO,
  DeviceDTO,
  DeviceHealthSummaryDTO,
  HealthHistoryRange,
} from '../../../shared/types';
import { api } from '../api';
import { commandSourceMeta, type PollSlotState } from '../components/badges';
import { showDeviceIpsModal } from '../components/device-modals';
import HealthTimeline from '../components/vue/HealthTimeline.vue';
import IpCopy from '../components/vue/IpCopy.vue';
import OsBadge from '../components/vue/OsBadge.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import UptimeDots from '../components/vue/UptimeDots.vue';
import { useCachedQuery } from '../composables/useCachedQuery';
import {
  fleetDevices,
  fleetGroups,
  fleetTotal,
  hydrateFleetFromCache,
  refreshFleet,
} from '../composables/useFleet';
import { useHealthHistory } from '../composables/useHealthHistory';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, sessionEpoch } from '../composables/useSession';
import { ensureSystemInfo } from '../composables/useSystemInfo';
import { t } from '../i18n';
import { icons } from '../icons';
import { loadUserPref, saveUserPref } from '../lib/fleet-cache';
import { formatCadence } from '../lib/poll-health';
import { navigate } from '../router';
import { openHostTab, state, toast } from '../state';
import {
  clampPercent,
  cronLabel,
  deviceIps,
  formatMemory,
  formatRelativeZh,
  getMemoryPercent,
  platformMeta,
  type CanonicalPlatform,
} from '../utils';

defineOptions({ name: 'DashboardView' });

const healthRanges = computed<ReadonlyArray<readonly [HealthHistoryRange, string, string]>>(() => [
  ['1h', t('dash.r1h'), t('dash.g30s')],
  ['24h', t('dash.r24h'), t('dash.g15m')],
  ['7d', t('dash.r7d'), t('dash.g1h')],
  ['30d', t('dash.r30d'), t('dash.g6h')],
]);

const PLAT_ROWS: ReadonlyArray<readonly [CanonicalPlatform, string]> = [
  ['linux', 'Linux'],
  ['openwrt', 'OpenWrt'],
  ['macos', 'macOS'],
  ['windows', 'Windows'],
  ['android', 'Android'],
  ['unix', 'UNIX'],
  ['other', 'Other'],
];

function parseHealthRange(raw: string | null): HealthHistoryRange {
  if (raw === '1h' || raw === '24h' || raw === '7d' || raw === '30d') return raw;
  return '24h';
}

const range = ref<HealthHistoryRange>(parseHealthRange(loadUserPref(state.user?.id, 'health_range')));

function syncRangeFromPref(uid = state.user?.id): void {
  const saved = parseHealthRange(loadUserPref(uid, 'health_range'));
  if (range.value !== saved) {
    range.value = saved;
  }
}

async function loadFleetAndSystem(silent: boolean, forceFull = false): Promise<void> {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  const seq = keepAlive.viewSeq.value;
  try {
    await Promise.all([
      refreshFleet({ forceFull }),
      ensureSystemInfo(forceFull),
    ]);
  } catch (err) {
    if (!silent && isSessionCurrent(epoch, uid) && !keepAlive.isStale(seq)) {
      toast(err instanceof Error ? err.message : t('dash.loadErr'), 'err');
    }
  }
}

const keepAlive = useKeepAliveView({
  onEnter: ({ isInitial }) => {
    syncRangeFromPref();
    const hasWarmFleet = hydrateFleetFromCache();
    void loadFleetAndSystem(!isInitial || hasWarmFleet || fleetDevices.value.length > 0, false);
  },
  watchUserChange: (nextUid) => {
    syncRangeFromPref(nextUid);
    if (nextUid === undefined || !keepAlive.isActive.value) return;
    const hasWarmFleet = hydrateFleetFromCache();
    void loadFleetAndSystem(hasWarmFleet, false);
  },
});

const healthQuery = useHealthHistory({
  range: () => range.value,
  isAlive: () => keepAlive.isActive.value,
});

const cmdQuery = useCachedQuery<CommandDTO[]>({
  key: () => 'dash:cmds',
  bag: 'view',
  fetcher: () => api.listCommands({ type: 'cron,once', per_page: 6 }).then((r) => r.commands ?? []),
  onError: (err) => {
    if (!cmdQuery.data.value && keepAlive.isActive.value) {
      toast(err instanceof Error ? err.message : t('dash.cmdsLoadErr'), 'err');
    }
  },
});

const totalDevices = computed(() => fleetTotal.value || fleetDevices.value.length);
const commands = computed(() => cmdQuery.data.value ?? []);
const healthHistory = computed(() => healthQuery.data.value ?? null);
const healthLoading = computed(() => healthQuery.loading.value);

function selectRange(nextRange: HealthHistoryRange): void {
  if (nextRange === range.value && healthQuery.data.value) return;
  saveUserPref(state.user?.id, 'health_range', nextRange);
  if (nextRange === range.value) {
    void healthQuery.refresh();
    return;
  }
  range.value = nextRange;
}

async function handleRefresh(): Promise<void> {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  const seq = keepAlive.viewSeq.value;

  cmdQuery.error.value = undefined;
  healthQuery.error.value = undefined;

  const [fleetRes] = await Promise.allSettled([
    refreshFleet({ forceFull: true }),
    cmdQuery.refresh({ force: true }),
    ensureSystemInfo(true),
    healthQuery.refresh({ force: true }),
  ]);

  if (!isSessionCurrent(epoch, uid) || keepAlive.isStale(seq)) return;

  const err =
    (fleetRes.status === 'rejected' ? fleetRes.reason : null) ??
    healthQuery.error.value ??
    cmdQuery.error.value;
  if (err) {
    toast(err instanceof Error ? err.message : t('dash.loadErr'), 'err');
  }
}

const onlineCount = computed(() => fleetDevices.value.filter((d) => d.status === 'online').length);
const busyCount = computed(() => fleetDevices.value.filter((d) => d.status === 'busy').length);
const offlineCount = computed(() => fleetDevices.value.filter((d) => d.status === 'offline').length);
const denom = computed(() => Math.max(fleetDevices.value.length, 1));
const onlineRate = computed(() => Math.round((onlineCount.value / denom.value) * 100));

const rangeMeta = computed(() => healthRanges.value.find(([k]) => k === range.value) ?? healthRanges.value[1]!);
const rangeShort = computed(() => rangeMeta.value[1]);
const rangeDesc = computed(() => rangeMeta.value[2]);

const pctInfo = computed(() => {
  const pct = healthHistory.value?.overall_uptime_pct ?? null;
  const txt = pct !== null ? `${pct.toFixed(1)}%` : '--';
  const tone = pct === null ? 'm' : pct >= 98 ? 'ok' : pct >= 85 ? 'warn' : 'err';
  const kpiCls = tone === 'm' ? 'kpi-a' : tone === 'ok' ? 'kpi-ok' : tone === 'warn' ? 'kpi-wn' : 'kpi-er';
  const valCls = tone === 'm' ? '' : tone === 'ok' ? 'tok' : tone === 'warn' ? 'twn' : 'ter';
  return { txt, kpiCls, valCls };
});

const cadenceTxt = computed(() => {
  const pollSec = healthHistory.value?.poll_interval ?? state.systemInfo?.poll_interval ?? 60;
  const hbSec = healthHistory.value?.heartbeat_interval ?? state.systemInfo?.heartbeat_interval ?? 300;
  return `${formatCadence(pollSec)}/${formatCadence(hbSec)}`;
});

const platCounts = computed(() => {
  const counts: Record<CanonicalPlatform, number> = {
    linux: 0,
    openwrt: 0,
    macos: 0,
    windows: 0,
    android: 0,
    unix: 0,
    other: 0,
  };
  for (const d of fleetDevices.value) counts[platformMeta(d.platform).key]++;
  return counts;
});

const visiblePlats = computed(() =>
  fleetDevices.value.length ? PLAT_ROWS.filter(([k]) => platCounts.value[k] > 0) : PLAT_ROWS,
);

interface AvailRowItem {
  device: DeviceDTO;
  uptime_pct: number | null;
  miniSlots: PollSlotState[];
}

const availList = computed<AvailRowItem[]>(() => {
  const devices = fleetDevices.value;
  const devMap = new Map(devices.map((d) => [d.id, d]));
  const src: DeviceHealthSummaryDTO[] =
    healthHistory.value?.devices ??
    devices.map((d) => ({ device_id: d.id, uptime_pct: null, slots: [] }));
  return src
    .filter((s) => devMap.has(s.device_id))
    .slice()
    .sort((a, b) => (a.uptime_pct ?? 101) - (b.uptime_pct ?? 101))
    .slice(0, 6)
    .map((s) => ({
      device: devMap.get(s.device_id)!,
      uptime_pct: s.uptime_pct,
      miniSlots: s.slots.length ? s.slots.slice(-60) : [],
    }));
});

const topDevices = computed(() =>
  [...fleetDevices.value]
    .sort((a, b) => (b.metrics?.cpu_usage ?? -1) - (a.metrics?.cpu_usage ?? -1))
    .slice(0, 6),
);

function segWidth(count: number): string {
  return `${((count / denom.value) * 100).toFixed(1)}%`;
}

function uptimePctClass(p: number | null): string {
  return p === null ? 'mut' : p >= 98 ? 'tok' : p >= 85 ? 'twn' : 'ter';
}

function statusDotClass(status: DeviceDTO['status']): string {
  return status === 'online' ? 'dot-ok dot-pulse' : status === 'busy' ? 'dot-warn dot-pulse' : 'dot-err';
}

function cpuBarClass(cpu?: number | null): string {
  const val = clampPercent(cpu ?? 0);
  const tone = val >= 90 ? 'err' : val >= 75 ? 'warn' : 'accent';
  return `mbar-${tone}`;
}

function formatMemLabel(d: DeviceDTO): string {
  if (!d.metrics) return '—';
  const memPct = getMemoryPercent(d.metrics);
  return memPct ? `${memPct.toFixed(0)}%` : formatMemory(d.metrics.memory_used);
}

function ipTipFor(d: DeviceDTO): string {
  const ips = deviceIps(d);
  if (!ips.length) return d.hostname || d.id;
  return ips.slice(0, 12).join(', ') + (ips.length > 12 ? ` (+${ips.length - 12})` : '');
}

function platformArchLabel(d: DeviceDTO): string {
  return [platformMeta(d.platform).label, d.arch].filter(Boolean).join(' · ');
}

function goDevice(dev: DeviceDTO): void {
  openHostTab({ id: dev.id, name: dev.name, platform: dev.platform, status: dev.status });
  navigate(`/devices/${encodeURIComponent(dev.id)}`);
}

function onNodeCardClick(dev: DeviceDTO, ev: MouseEvent): void {
  if ((ev.target as HTMLElement | null)?.closest('button,a')) return;
  goDevice(dev);
}

function openIpsModal(dev: DeviceDTO): void {
  showDeviceIpsModal(dev.name, deviceIps(dev));
}

function goCommand(cid: string): void {
  if (cid) navigate(`/commands?inspect=${encodeURIComponent(cid)}`);
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ t('dash.title') }}</h2>
      </div>
      <div class="row gsm wrap">
        <button id="dash-refresh" type="button" class="btn bsm bg" @click="handleRefresh">
          <span class="row" v-html="icons.refresh()" /> {{ t('dash.refresh') }}
        </button>
        <a class="btn bsm ba" href="#/console">
          <span class="row" v-html="icons.console()" /> {{ t('dash.batchExec') }}
        </a>
        <a class="btn bsm bg" href="#/">
          <span class="row" v-html="icons.devices()" /> {{ t('dash.hostList') }}
        </a>
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card kpi-a">
        <div class="kpi-label">{{ t('dash.totalHosts') }}</div>
        <div class="kpi-val num">{{ totalDevices }}</div>
        <div class="kpi-sub mut">{{ t('dash.groupsCount', { count: fleetGroups.length }) }}</div>
      </div>
      <div class="kpi-card kpi-ok">
        <div class="kpi-label">{{ t('dash.onlineHosts') }}</div>
        <div class="kpi-val num"><span class="tok">{{ onlineCount }}</span></div>
        <div class="kpi-sub mut">{{ t('dash.liveOnlineRate', { rate: onlineRate }) }}</div>
      </div>
      <div class="kpi-card" :class="pctInfo.kpiCls">
        <div class="kpi-label">{{ t('dash.periodAvail') }}</div>
        <div class="kpi-val num"><span :class="pctInfo.valCls">{{ pctInfo.txt }}</span></div>
        <div class="kpi-sub mut">
          {{ t('dash.rangeStat', { range: rangeShort }) }}{{ busyCount ? t('dash.busyInline', { count: busyCount }) : '' }}
        </div>
      </div>
      <div class="kpi-card kpi-er">
        <div class="kpi-label">{{ t('dash.offline') }}</div>
        <div class="kpi-val num"><span :class="offlineCount ? 'ter' : 'tok'">{{ offlineCount }}</span></div>
        <div class="kpi-sub mut">{{ offlineCount ? t('dash.checkProbe') : t('dash.allOnline') }}</div>
      </div>
    </div>

    <section id="dash-health-card" class="card mt-3 sxs">
      <div class="card-head mb-1">
        <div class="row wrap gsm">
          <h3 class="card-title">{{ t('dash.healthTitle') }}</h3>
          <div class="row gxs">
            <span class="tag tag-ok num"><span class="dot dot-ok" /> {{ t('dash.onlineN', { count: onlineCount }) }}</span>
            <span v-if="busyCount > 0" class="tag tag-warn num"><span class="dot dot-warn" /> {{ t('dash.busyN', { count: busyCount }) }}</span>
            <span v-if="offlineCount > 0" class="tag tag-err num"><span class="dot dot-err" /> {{ t('dash.offlineN', { count: offlineCount }) }}</span>
          </div>
        </div>
        <div class="tabs tabs-sm">
          <button
            v-for="[k, l] in healthRanges"
            :key="k"
            type="button"
            class="tab-btn"
            :class="{ active: range === k }"
            :data-health-range="k"
            @click="selectRange(k)"
          >
            {{ l }}
          </button>
        </div>
      </div>

      <HealthTimeline
        v-if="healthHistory?.buckets.length"
        :buckets="healthHistory.buckets"
        :fleet="true"
        :left-axis="healthHistory.buckets[0]?.label ?? ''"
        :center-axis="`${rangeDesc} · ${healthHistory.timezone}`"
        :right-axis="t('dash.now')"
        :label="t('dash.healthAxisLbl')"
      />
      <div v-else class="mut txs p-2">
        {{ healthLoading ? t('dash.healthLoading') : t('dash.healthEmpty') }}
      </div>

      <div class="rb wrap gxs t2xs mut up-leg">
        <span class="row gsm">
          <span class="row gxs"><i class="leg-dot up-ok" />{{ t('dash.legOk') }}</span>
          <span class="row gxs"><i class="leg-dot up-warn" />{{ t('dash.legWarn') }}</span>
          <span class="row gxs"><i class="leg-dot up-err" />{{ t('dash.legErr') }}</span>
          <span class="row gxs"><i class="leg-dot up-empty" />{{ t('dash.legEmpty') }}</span>
        </span>
        <span>{{ t('dash.cadence', { cadence: cadenceTxt }) }}</span>
      </div>
    </section>

    <div class="grid-2 mt-3">
      <section class="card">
        <div class="card-head">
          <h3>{{ t('dash.platAvailTitle') }}</h3>
          <span class="mut txs num">{{ t('dash.hostCount', { count: fleetDevices.length }) }}</span>
        </div>
        <div class="ssm">
          <div class="rb wrap gxs">
            <span class="tsm">{{ t('dash.liveOnlineLbl') }} <strong class="tok num">{{ onlineRate }}%</strong></span>
            <span class="mut t2xs num">{{ t('dash.offlineTotal', { offline: offlineCount, total: fleetDevices.length }) }}</span>
          </div>
          <div class="seg-bar">
            <div class="seg-ok" :style="{ width: segWidth(onlineCount) }" />
            <div class="seg-warn" :style="{ width: segWidth(busyCount) }" />
            <div class="seg-err" :style="{ width: segWidth(offlineCount) }" />
          </div>
          <div class="sxs">
            <div v-for="[k, l] in visiblePlats" :key="k" class="dist-row">
              <span class="dist-lbl"><OsBadge :platform="k" size="sm" /> {{ l }}</span>
              <div class="dist-bar">
                <div class="mbar">
                  <div
                    class="mbar-fill mbar-accent"
                    :style="{ width: `${clampPercent((platCounts[k] / denom) * 100).toFixed(1)}%` }"
                  />
                </div>
              </div>
              <span class="dist-num mono num">{{ platCounts[k] }}</span>
            </div>
          </div>
          <template v-if="availList.length">
            <div class="divider" />
            <div class="rb gxs">
              <span class="txs mut">{{ t('dash.nodeAvail', { range: rangeShort }) }}</span>
              <span v-if="fleetDevices.length > 6" class="t2xs mut">{{ t('dash.lowAvailFirst') }}</span>
            </div>
            <div class="sxs">
              <div
                v-for="item in availList"
                :key="item.device.id"
                class="avail-row"
                :data-go-device="item.device.id"
                @click="goDevice(item.device)"
              >
                <span class="row gxs min-w-0">
                  <OsBadge :platform="item.device.platform" size="sm" />
                  <strong class="truncate txs">{{ item.device.name }}</strong>
                </span>
                <UptimeDots
                  v-if="item.miniSlots.length"
                  class="avail-mini"
                  :slots="item.miniSlots"
                  :dot-width="6"
                  :gap="3"
                  :min-dots="8"
                  :def-cap="16"
                  :window-sec="healthHistory?.bucket_seconds ?? 60"
                  :label="t('dash.nodeAvailLbl', { name: item.device.name })"
                />
                <span v-else />
                <span class="mono num t2xs nw" :class="uptimePctClass(item.uptime_pct)">
                  {{ item.uptime_pct === null ? '--' : `${item.uptime_pct.toFixed(1)}%` }}
                </span>
              </div>
            </div>
          </template>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>{{ t('dash.topHostsTitle') }}</h3>
          <a href="#/" class="link-btn txs">{{ t('dash.viewAll') }}</a>
        </div>
        <div v-if="!topDevices.length" class="emp-i mut">
          {{ t('dash.noHostsPrefix') }}<a href="#/">{{ t('dash.bindFirst') }}</a>
        </div>
        <div v-else class="sxs">
          <div
            v-for="d in topDevices"
            :key="d.id"
            class="node-mini"
            :data-go-device="d.id"
            @click="onNodeCardClick(d, $event)"
          >
            <div class="row gxs node-mini-left">
              <OsBadge :platform="d.platform" size="sm" />
              <div class="min-w-0 flex-1">
                <div class="rb gxs min-w-0">
                  <div class="row gxs min-w-0">
                    <span class="dot" :class="statusDotClass(d.status)" />
                    <strong class="truncate">{{ d.name }}</strong>
                  </div>
                  <StatusBadge :status="d.status" />
                </div>
                <div class="rb gxs mut t2xs min-w-0 mt-1">
                  <span class="row gxs min-w-0">
                    <template v-if="deviceIps(d).length">
                      <IpCopy
                        :ip="deviceIps(d)[0]"
                        extra-class="t2xs"
                        :tip-prefix="t('dash.copyIpTip', { tip: ipTipFor(d) })"
                      />
                      <button
                        v-if="deviceIps(d).length > 1"
                        type="button"
                        class="tag tag-accent t2xs num"
                        :data-show-ips="d.id"
                        :title="t('dash.ipsCountTip', { count: deviceIps(d).length })"
                        @click.stop="openIpsModal(d)"
                      >
                        +{{ deviceIps(d).length - 1 }}
                      </button>
                    </template>
                    <span v-else class="ip-t mono t2xs" :title="ipTipFor(d)">{{ d.hostname || d.id }}</span>
                  </span>
                  <span class="tag t2xs nw">{{ platformArchLabel(d) }}</span>
                </div>
              </div>
            </div>
            <div class="node-mini-metrics">
              <div class="mini-m">
                <span class="mut t2xs num">CPU {{ d.metrics ? `${clampPercent(d.metrics.cpu_usage).toFixed(0)}%` : '—' }}</span>
                <div class="mbar">
                  <div
                    class="mbar-fill"
                    :class="cpuBarClass(d.metrics?.cpu_usage)"
                    :style="{ width: `${clampPercent(d.metrics?.cpu_usage ?? 0).toFixed(1)}%` }"
                  />
                </div>
              </div>
              <div class="mini-m">
                <span class="mut t2xs num">{{ t('dash.mem') }} {{ formatMemLabel(d) }}</span>
                <div class="mbar">
                  <div
                    class="mbar-fill mbar-ok"
                    :style="{ width: `${getMemoryPercent(d.metrics).toFixed(1)}%` }"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <section class="card mt-3">
      <div class="card-head">
        <h3>{{ t('dash.recentTasksTitle') }}</h3>
        <a href="#/commands" class="link-btn txs">{{ t('dash.allTasks') }}</a>
      </div>
      <div v-if="!commands.length" class="emp-i mut">
        {{ t('dash.noTasksPrefix') }}<a href="#/commands">{{ t('dash.newTask') }}</a>{{ t('dash.noTasksSuffix') }}
      </div>
      <div v-else class="table-wrap">
        <table class="tbl tbl-r">
          <thead>
            <tr>
              <th>{{ t('dash.colTaskName') }}</th>
              <th>{{ t('dash.colType') }}</th>
              <th>{{ t('dash.colSchedule') }}</th>
              <th>{{ t('dash.colStatus') }}</th>
              <th>{{ t('dash.colCreatedAt') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="c in commands"
              :key="c.id"
              class="log-row"
              :data-go-cmd="c.id"
              @click="goCommand(c.id)"
            >
              <td :data-lbl="t('dash.colTaskName')"><strong class="truncate">{{ c.name }}</strong></td>
              <td :data-lbl="t('dash.colType')">
                <span class="tag" :class="commandSourceMeta(c.type, c.name).cls">
                  {{ commandSourceMeta(c.type, c.name).label }}
                </span>
              </td>
              <td class="mono txs" :data-lbl="t('dash.colSchedule')">{{ c.type === 'cron' ? cronLabel(c.schedule) : (c.schedule || '—') }}</td>
              <td :data-lbl="t('dash.colStatus')"><StatusBadge :status="c.status" /></td>
              <td class="txs mut nw" :data-lbl="t('dash.colCreatedAt')">{{ formatRelativeZh(c.created_at) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
