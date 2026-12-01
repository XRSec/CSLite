<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { CommandLogDTO, DeviceDTO, HealthHistoryRange, HealthHistoryResponse } from '../../../../shared/types';
import { t } from '../../i18n';
import { icons } from '../../icons';
import { derivePollHealth, derivePollHealthSlots, formatCadence, type PollSchedule } from '../../lib/poll-health';
import { copyText, getTelemetrySeries } from '../../state';
import {
  clampPercent,
  formatDate,
  formatDuration,
  formatElapsed,
  formatMemory,
  formatRate,
  formatRelativeZh,
  getMemoryPercent,
  stripAnsi,
} from '../../utils';
import { bindChartTooltips, networkBarChartHtml, singleBarChartHtml, type NetChartMode } from '../charts';
import type { HealthProbeState } from '../device-detail-panels';
import HealthTimeline from './HealthTimeline.vue';
import StatusBadge from './StatusBadge.vue';
import UptimeDots from './UptimeDots.vue';

defineOptions({ name: 'DeviceMetricsPanel' });

const props = defineProps<{
  device: DeviceDTO;
  recentLogs: CommandLogDTO[];
  healthProbe: HealthProbeState;
  pollSchedule: PollSchedule;
  healthRange: 'live' | HealthHistoryRange;
  healthCache: Partial<Record<HealthHistoryRange, HealthHistoryResponse>>;
  healthLoading: boolean;
  netMode: NetChartMode;
}>();

const emit = defineEmits<{
  (e: 'update:healthRange', r: 'live' | HealthHistoryRange): void;
  (e: 'update:netMode', m: NetChartMode): void;
  (e: 'loadHealthHistory', r: HealthHistoryRange): void;
  (e: 'runHealthProbe'): void;
}>();

const cpuChartRef = ref<HTMLElement | null>(null);
const memChartRef = ref<HTMLElement | null>(null);
const netChartRef = ref<HTMLElement | null>(null);

const rangeTabs = computed<ReadonlyArray<['live' | HealthHistoryRange, string]>>(() => [
  ['live', t('metrics.live')],
  ['1h', t('dash.r1h')],
  ['24h', t('dash.r24h')],
  ['7d', t('dash.r7d')],
  ['30d', t('dash.r30d')],
]);

const rangeMeta = computed<Record<HealthHistoryRange, [string, string]>>(() => ({
  '1h': [t('dash.r1h'), t('dash.g30s')],
  '24h': [t('dash.r24h'), t('dash.g15m')],
  '7d': [t('dash.r7d'), t('dash.g1h')],
  '30d': [t('dash.r30d'), t('dash.g6h')],
}));

const netModeTabs = computed<ReadonlyArray<[NetChartMode, string]>>(() => [
  ['both', t('metrics.netBoth')],
  ['tx', t('metrics.netTx')],
  ['rx', t('metrics.netRx')],
]);

const m = computed(() => props.device.metrics);
const series = computed(() => getTelemetrySeries(props.device.id, m.value));
const realSamples = computed(() => series.value.filter((s) => !s.seeded).length);
const sampleSub = computed(() => (realSamples.value > 1 ? t('metrics.manualSamples', { count: realSamples.value }) : ''));
const cpu = computed(() => clampPercent(m.value?.cpu_usage ?? 0));
const memPct = computed(() => getMemoryPercent(m.value));
const disk = computed(() => clampPercent(m.value?.disk_usage ?? 0));
const diskTone = computed(() => (disk.value >= 90 ? 'err' : disk.value >= 75 ? 'warn' : 'accent'));

const pollSec = computed(() => Math.max(5, Number(props.pollSchedule.pollInterval) || 60));
const hbSec = computed(() => Math.max(pollSec.value, Number(props.pollSchedule.heartbeatInterval) || Math.max(300, pollSec.value * 5)));
const health = computed(() => derivePollHealth(props.device, Date.now(), props.pollSchedule));
const lastPollAt = computed(() => (props.device.last_seen ? formatDate(props.device.last_seen) : '--'));

const sysRows = computed<Array<[string, string, string]>>(() => [
  [t('dev.hostId'), props.device.id, ''],
  [t('metrics.agentVer'), props.device.agent_version ? `v${props.device.agent_version.replace(/^v/, '')}` : '—', ''],
  [t('dev.cadencePeriod'), `${formatCadence(pollSec.value)} / ${formatCadence(hbSec.value)}`, 'num'],
  [t('metrics.uptime'), formatDuration(m.value?.uptime), 'num'],
]);

const liveHist = computed(() => props.healthCache['1h']);
const liveSlots = computed(
  () =>
    liveHist.value?.devices?.[0]?.slots ??
    liveHist.value?.buckets.map((b) => b.status) ??
    derivePollHealthSlots(props.device, 60, Date.now(), pollSec.value, hbSec.value),
);
const liveWin = computed(() => liveHist.value?.bucket_seconds ?? pollSec.value);
const livePct = computed(() => liveHist.value?.devices?.[0]?.uptime_pct ?? liveHist.value?.overall_uptime_pct ?? null);
const liveMid = computed(
  () =>
    `${t('metrics.perSlot', { cadence: formatCadence(liveWin.value) })}${livePct.value !== null ? t('metrics.last1hPct', { pct: livePct.value.toFixed(1) }) : ''}`,
);

const activeRangeMeta = computed<[string, string]>(() =>
  props.healthRange === 'live' ? ['', ''] : rangeMeta.value[props.healthRange],
);
const hist = computed(() => (props.healthRange === 'live' ? undefined : props.healthCache[props.healthRange]));
const histPct = computed(() => hist.value?.overall_uptime_pct ?? null);
const histPctCls = computed(() =>
  histPct.value === null ? 'bd-m' : histPct.value >= 98 ? 'bd-ok' : histPct.value >= 85 ? 'bd-wn' : 'bd-er',
);

const encId = computed(() => encodeURIComponent(props.device.id));
const healthLogsHref = computed(() => `#/logs?tab=health&device_id=${encId.value}`);

const hasProbe = computed(
  () => props.healthProbe.running || Boolean(props.healthProbe.status) || Boolean(props.healthProbe.output),
);
const recentHealth = computed(() =>
  !hasProbe.value ? props.recentLogs.find((l) => (l.command_name ?? '').startsWith('health-probe:')) : undefined,
);

const cpuChartHtml = computed(() => singleBarChartHtml({ samples: series.value, pick: (s) => s.cpu, label: 'CPU' }));
const memChartHtml = computed(() =>
  singleBarChartHtml({ samples: series.value, pick: (s) => s.memPct, label: t('dash.mem'), tone: 'mint' }),
);
const netChartHtml = computed(() => networkBarChartHtml(series.value, props.netMode));

function exitPending(code: number | undefined | null, status?: string): boolean {
  return status === 'queued' || status === 'running' || code === undefined || code === null;
}

function exitCls(code: number | undefined | null, status?: string): string {
  if (exitPending(code, status)) return 'bd-m';
  return code === 0 ? 'bd-ok' : 'bd-er';
}

function exitText(code: number | undefined | null, status?: string): string {
  if (exitPending(code, status)) return 'exit --';
  return `exit ${code}`;
}

function onSelectRange(next: 'live' | HealthHistoryRange) {
  if (next === props.healthRange) return;
  emit('update:healthRange', next);
  const cacheKey: HealthHistoryRange = next === 'live' ? '1h' : next;
  if (!props.healthCache[cacheKey]) emit('loadHealthHistory', cacheKey);
}

function onSelectNetMode(next: NetChartMode) {
  if (next === props.netMode) return;
  emit('update:netMode', next);
}

function copyOutput(raw: string) {
  void copyText(raw, t('detail.copiedOut'));
}

function bindCharts() {
  if (cpuChartRef.value) bindChartTooltips(cpuChartRef.value);
  if (memChartRef.value) bindChartTooltips(memChartRef.value);
  if (netChartRef.value) bindChartTooltips(netChartRef.value);
}

onMounted(bindCharts);
watch(cpuChartHtml, () => {
  if (cpuChartRef.value) bindChartTooltips(cpuChartRef.value);
}, { flush: 'post' });
watch(memChartHtml, () => {
  if (memChartRef.value) bindChartTooltips(memChartRef.value);
}, { flush: 'post' });
watch(netChartHtml, () => {
  if (netChartRef.value) bindChartTooltips(netChartRef.value);
}, { flush: 'post' });
</script>

<template>
  <div>
    <!-- Passive polling / health history card -->
    <div class="card sxs mb-2">
      <div class="rb wrap gxs">
        <div>
          <div class="row gxs wrap">
            <h3 class="card-title">{{ t('metrics.overviewTitle') }}</h3>
            <template v-if="healthRange === 'live'">
              <span class="bdg" :class="health.badgeCls">
                <span class="dot" />{{ health.label }}
              </span>
            </template>
            <template v-else-if="hist">
              <span class="bdg" :class="histPctCls">
                <span class="dot" />{{ t('metrics.rangeAvail', { range: activeRangeMeta[0], pct: histPct !== null ? `${histPct.toFixed(1)}%` : '--' }) }}
              </span>
            </template>
            <template v-else>
              <span class="bdg bd-m">{{ healthLoading ? t('metrics.loading') : t('metrics.noHistory') }}</span>
            </template>
          </div>
          <div class="mut txs mt-1">
            <template v-if="healthRange === 'live'">
              {{ t('metrics.passivePoll', { rel: formatRelativeZh(device.last_seen) }) }}{{ lastPollAt !== '--' ? ` (${lastPollAt})` : '' }}
            </template>
            <template v-else>
              {{ t('metrics.hbHistory') }}{{ lastPollAt !== '--' ? t('metrics.lastPollInline', { at: lastPollAt }) : '' }}
            </template>
          </div>
        </div>
        <div class="tabs tabs-sm">
          <button
            v-for="[k, lbl] in rangeTabs"
            :key="k"
            type="button"
            class="tab-btn"
            :class="{ active: healthRange === k }"
            @click="onSelectRange(k)"
          >
            {{ lbl }}
          </button>
        </div>
      </div>

      <div v-if="healthRange === 'live'" class="up-wrap">
        <UptimeDots
          :slots="liveSlots"
          lg
          :label="health.label"
          :window-sec="liveWin"
          :labels="liveHist?.buckets.map((b) => b.label)"
        />
        <div class="rb t2xs mut mt-1">
          <span>{{ liveHist?.buckets[0]?.label ?? t('metrics.win60Ago') }}</span>
          <span>{{ liveMid }}</span>
          <span>{{ t('dash.now') }}</span>
        </div>
      </div>
      <template v-else-if="hist">
        <HealthTimeline
          :buckets="hist.buckets"
          :left-axis="hist.buckets[0]?.label ?? ''"
          :center-axis="`${activeRangeMeta[1]} · ${hist.timezone}`"
          :right-axis="t('dash.now')"
          :label="t('metrics.healthTimelineLbl', { name: device.name })"
        />
        <div class="row gsm t2xs mut up-leg">
          <span class="row gxs"><i class="leg-dot up-ok" />{{ t('dash.legOk') }}</span>
          <span class="row gxs"><i class="leg-dot up-warn" />{{ t('dash.legWarn') }}</span>
          <span class="row gxs"><i class="leg-dot up-err" />{{ t('dash.legErr') }}</span>
          <span class="row gxs"><i class="leg-dot up-empty" />{{ t('dash.legEmpty') }}</span>
        </div>
      </template>
      <div v-else class="mut txs p-2">
        {{ healthLoading ? t('metrics.loadingHist') : t('metrics.noHistPeriod') }}
      </div>
    </div>

    <!-- Active health probe result card -->
    <div v-if="hasProbe" class="card sxs mb-2">
      <div class="rb wrap gxs">
        <div class="row gxs wrap">
          <strong>{{ t('metrics.activeProbeTitle') }}</strong>
          <StatusBadge v-if="healthProbe.status" :status="healthProbe.status" />
          <span v-if="healthProbe.exitCode !== null" class="bdg" :class="exitCls(healthProbe.exitCode, healthProbe.status)">
            {{ exitText(healthProbe.exitCode, healthProbe.status) }}
          </span>
        </div>
        <div class="row gxs wrap">
          <span class="mut txs t2xs mono num">{{ formatElapsed(healthProbe.startedAt, healthProbe.completedAt) }}</span>
          <span v-if="healthProbe.updatedAt" class="mut txs t2xs">{{ formatRelativeZh(healthProbe.updatedAt) }}</span>
          <button
            v-if="healthProbe.output"
            type="button"
            class="btn bxs bg"
            :title="t('detail.copy')"
            @click="copyOutput(healthProbe.output)"
            v-html="icons.copy()"
          />
          <a class="btn bxs bg" :href="healthLogsHref">{{ t('metrics.histHealthLogs') }}</a>
        </div>
      </div>
      <pre class="term-pre host-pre"><template v-if="healthProbe.output">{{ healthProbe.output }}</template><span v-else class="mut">{{ healthProbe.running ? t('metrics.waitProbeOut') : t('detail.noOutput') }}</span></pre>
    </div>

    <div v-else-if="recentHealth" class="card mb-2">
      <div class="rb wrap gxs">
        <div class="min-w-0 flex-1">
          <div class="row gxs wrap">
            <strong>{{ t('metrics.activeProbeTitle') }}</strong>
            <StatusBadge :status="recentHealth.status" />
            <span class="bdg" :class="exitCls(recentHealth.exit_code, recentHealth.status)">
              {{ exitText(recentHealth.exit_code, recentHealth.status) }}
            </span>
            <span class="mut txs t2xs">{{ t('metrics.lastProbe', { rel: formatRelativeZh(recentHealth.completed_at || recentHealth.started_at) }) }}</span>
          </div>
          <div v-if="recentHealth.output_preview" class="mut txs mono truncate max-w-460 mt-1">
            {{ stripAnsi(recentHealth.output_preview) }}
          </div>
        </div>
        <div class="row gxs wrap">
          <button type="button" class="btn bxs bp" @click="emit('runHealthProbe')">
            <span v-html="icons.activity()" /> {{ t('metrics.probeNow') }}
          </button>
          <a class="btn bxs bg" :href="healthLogsHref">{{ t('metrics.histHealthLogs') }}</a>
        </div>
      </div>
    </div>

    <div v-else class="card mb-2">
      <div class="rb wrap gxs">
        <div>
          <strong>{{ t('metrics.activeProbeTitle') }}</strong>
          <div class="mut txs mt-1">{{ t('metrics.notProbedYet') }}</div>
        </div>
        <div class="row gxs wrap">
          <button type="button" class="btn bsm bg" @click="emit('runHealthProbe')">
            <span v-html="icons.activity()" /> {{ t('metrics.probeNow') }}
          </button>
          <a class="btn bxs bg" :href="healthLogsHref">{{ t('metrics.histHealthLogs') }}</a>
        </div>
      </div>
    </div>

    <!-- 40-bar Collie charts & disk/system card -->
    <div class="grid-2">
      <div class="card metric-card">
        <div class="rb">
          <div>
            <div class="mut txs">{{ t('metrics.cpuLoad') }}</div>
            <div class="metric-big num">{{ m ? `${cpu.toFixed(1)}%` : '—' }}</div>
          </div>
          <div class="tr">
            <span class="tag mono num">Load {{ m?.load_avg || '—' }}</span>
            <div v-if="sampleSub" class="mut t2xs mt-1">{{ sampleSub }}</div>
          </div>
        </div>
        <div ref="cpuChartRef" v-html="cpuChartHtml" />
      </div>

      <div class="card metric-card">
        <div class="rb">
          <div>
            <div class="mut txs">{{ t('metrics.memUsage') }}</div>
            <div class="metric-big num">{{ m ? `${memPct.toFixed(1)}%` : '—' }}</div>
          </div>
          <div class="tr">
            <span class="tag mono num">
              {{ m ? `${formatMemory(m.memory_used)}${m.memory_total ? `/${formatMemory(m.memory_total)}` : ''}` : '—' }}
            </span>
            <div v-if="sampleSub" class="mut t2xs mt-1">{{ sampleSub }}</div>
          </div>
        </div>
        <div ref="memChartRef" v-html="memChartHtml" />
      </div>

      <div class="card metric-card">
        <div class="rb wrap gxs">
          <div>
            <div class="mut txs">{{ t('metrics.netThroughput') }}</div>
            <div class="row gxs mt-1">
              <span class="net-pill net-tx num">↑ {{ m ? formatRate(m.network_out) : '—' }}</span>
              <span class="net-pill net-rx num">↓ {{ m ? formatRate(m.network_in) : '—' }}</span>
            </div>
          </div>
          <div class="tabs tabs-sm">
            <button
              v-for="[k, lbl] in netModeTabs"
              :key="k"
              type="button"
              class="tab-btn"
              :class="{ active: netMode === k }"
              @click="onSelectNetMode(k)"
            >
              {{ lbl }}
            </button>
          </div>
        </div>
        <div ref="netChartRef" v-html="netChartHtml" />
      </div>

      <div class="card metric-card ssm">
        <div class="rb">
          <div>
            <div class="mut txs">{{ t('metrics.diskAndSys') }}</div>
            <div class="metric-big num">{{ m ? `${disk.toFixed(1)}%` : '—' }}</div>
          </div>
          <span class="tag mono">{{ m?.disk_total ? t('metrics.diskTotal', { size: formatMemory(m.disk_total) }) : t('metrics.rootPart') }}</span>
        </div>
        <div class="mbar">
          <div class="mbar-fill" :class="`mbar-${diskTone}`" :style="{ width: `${disk.toFixed(1)}%` }" />
        </div>
        <div class="sys-kv">
          <div v-for="[k, v, cls] in sysRows" :key="k">
            <span class="mut t2xs">{{ k }}</span>
            <div class="tsm truncate">
              <span class="mono" :class="cls">{{ v }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
