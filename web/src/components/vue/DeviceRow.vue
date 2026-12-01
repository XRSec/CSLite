<script setup lang="ts">
import { computed } from 'vue';
import type { DeviceDTO, DeviceHealthSummaryDTO } from '../../../../shared/types';
import { icons } from '../../icons';
import {
  derivePollHealth,
  derivePollHealthSlots,
  formatCadence,
  groupToneClass,
  resolvePollThresholds,
  type PollSchedule,
} from '../../lib/poll-health';
import {
  clampPercent,
  deviceGroupIds,
  deviceIps,
  formatDate,
  formatDuration,
  formatMemory,
  formatRate,
  formatRelativeZh,
  getMemoryPercent,
  platformMeta,
} from '../../utils';
import IpCopy from './IpCopy.vue';
import OsBadge from './OsBadge.vue';
import StatusBadge from './StatusBadge.vue';
import UptimeDots from './UptimeDots.vue';

defineOptions({ name: 'DeviceRow' });

const props = withDefaults(
  defineProps<{
    device: DeviceDTO;
    nowMs: number;
    sched: PollSchedule;
    hasSystemInfo: boolean;
    showIp: boolean;
    showGroups: boolean;
    showMetrics: boolean;
    selected: boolean;
    expanded: boolean;
    groupName: (gid?: string | null) => string;
    histSummary?: DeviceHealthSummaryDTO;
    histLabels?: string[];
  }>(),
  { histSummary: undefined, histLabels: undefined },
);

const emit = defineEmits<{
  (e: 'toggle-select', id: string, checked: boolean): void;
  (e: 'toggle-expand', id: string): void;
  (e: 'filter-group', gid: string): void;
  (e: 'show-ips', device: DeviceDTO): void;
  (e: 'open-device', device: DeviceDTO): void;
  (e: 'upgrade', device: DeviceDTO): void;
  (e: 'deploy', device: DeviceDTO): void;
  (e: 'edit', device: DeviceDTO): void;
  (e: 'delete', device: DeviceDTO): void;
}>();

const meta = computed(() => platformMeta(props.device.platform));
const subOs = computed(() => [props.device.os_version || meta.value.label, props.device.arch].filter(Boolean).join(' · '));
const encId = computed(() => encodeURIComponent(props.device.id));
const hostTip = computed(() => [props.device.id, subOs.value].filter(Boolean).join(' · '));

const thresholds = computed(() => resolvePollThresholds(props.sched));
const cadenceHint = computed(() =>
  props.hasSystemInfo ? `${formatCadence(props.sched.pollInterval)}/${formatCadence(props.sched.heartbeatInterval)}` : '',
);
const health = computed(() => derivePollHealth(props.device, props.nowMs, props.sched));
const slots = computed(() =>
  props.histSummary
    ? props.histSummary.slots
    : derivePollHealthSlots(props.device, 90, props.nowMs, thresholds.value.pollSec, thresholds.value.hbSec),
);
const availTxt = computed(() => {
  if (props.histSummary) {
    return props.histSummary.uptime_pct !== null ? `${props.histSummary.uptime_pct.toFixed(1)}%` : '--';
  }
  const active = slots.value.filter((s) => s !== 'empty');
  return active.length ? `${Math.round((active.filter((s) => s === 'ok').length / active.length) * 100)}%` : '--';
});
const windowLbl = computed(() =>
  props.histSummary ? '近 1h' : `近 ${formatCadence(slots.value.length * thresholds.value.pollSec)}`,
);
const lastSeenRel = computed(() => formatRelativeZh(props.device.last_seen, props.nowMs));
const dotsLabel = computed(
  () => `${health.value.label}${cadenceHint.value ? ` · 调度 ${cadenceHint.value}` : ''} (${lastSeenRel.value})`,
);
const sDot = computed(() =>
  props.device.status === 'online'
    ? 'dot-ok dot-pulse'
    : props.device.status === 'busy'
      ? 'dot-warn dot-pulse'
      : 'dot-err',
);
const sTxt = computed(() =>
  props.device.status === 'online' ? '在线' : props.device.status === 'busy' ? '执行中' : '离线',
);

const ips = computed(() => deviceIps(props.device));
const fullIpTip = computed(() =>
  ips.value.length > 1
    ? `${ips.value.slice(0, 10).join(', ')}${ips.value.length > 10 ? ` (+${ips.value.length - 10})` : ''}`
    : [props.device.ip_address, props.device.hostname].filter(Boolean).join(' · ') || '—',
);

const gids = computed(() => deviceGroupIds(props.device));
const shownGids = computed(() => gids.value.slice(0, 2));
const restGids = computed(() => gids.value.slice(2));
const restTitle = computed(() => restGids.value.map((gid) => props.groupName(gid)).join(', '));

const colSpan = computed(() => 4 + (props.showIp ? 1 : 0) + (props.showGroups ? 1 : 0) + (props.showMetrics ? 1 : 0));

const cpuPct = computed(() => clampPercent(props.device.metrics?.cpu_usage ?? 0));
const memPct = computed(() => getMemoryPercent(props.device.metrics));
const diskPct = computed(() => clampPercent(props.device.metrics?.disk_usage ?? 0));
const memText = computed(() => {
  const m = props.device.metrics;
  if (!m) return '0%';
  return m.memory_total ? `${formatMemory(m.memory_used)}/${formatMemory(m.memory_total)}` : `${memPct.value.toFixed(0)}%`;
});
const verUp = computed(
  () =>
    [
      props.device.agent_version ? `v${props.device.agent_version.replace(/^v/, '')}` : '',
      props.device.metrics?.uptime ? `开机 ${formatDuration(props.device.metrics.uptime)}` : '',
    ]
      .filter(Boolean)
      .join(' · ') || '—',
);

function metricTone(val: number): 'err' | 'warn' | 'accent' {
  const clamped = clampPercent(val);
  return clamped >= 90 ? 'err' : clamped >= 75 ? 'warn' : 'accent';
}

function onRowClick(ev: MouseEvent) {
  if ((ev.target as HTMLElement | null)?.closest('a,button,input,label')) return;
  emit('toggle-expand', props.device.id);
}

function onCheckChange(ev: Event) {
  emit('toggle-select', props.device.id, (ev.target as HTMLInputElement).checked);
}
</script>

<template>
  <tr
    class="dev-row"
    :class="{ 'is-exp': expanded }"
    :data-exp-row="device.id"
    @click="onRowClick"
  >
    <td class="col-chk">
      <input
        type="checkbox"
        class="row-chk"
        :data-id="device.id"
        :checked="selected"
        :aria-label="`选择 ${device.name}`"
        @change="onCheckChange"
      >
    </td>
    <td class="col-host" data-lbl="主机">
      <div class="row gxs min-w-0">
        <button
          type="button"
          class="exp-btn chev"
          :class="{ rot: !expanded }"
          :data-exp-btn="device.id"
          :aria-expanded="expanded ? 'true' : 'false'"
          :title="expanded ? '收起详情' : '展开详情'"
          @click.stop="emit('toggle-expand', device.id)"
          v-html="icons.chevronDown()"
        />
        <a :href="`#/devices/${encId}`" :title="hostTip" @click="emit('open-device', device)">
          <OsBadge :platform="device.platform" size="sm" />
        </a>
        <a
          :href="`#/devices/${encId}`"
          class="node-link truncate max-w-260"
          :title="hostTip"
          @click="emit('open-device', device)"
        >
          <strong>{{ device.name }}</strong>
        </a>
      </div>
    </td>
    <td class="col-health" data-lbl="轮询健康值">
      <div class="sxs">
        <div class="rb gxs">
          <span class="row gxs">
            <span class="dot" :class="sDot" />
            <span class="t2xs" :class="health.textCls">{{ sTxt }}</span>
            <span class="mut t2xs num">{{ lastSeenRel }}</span>
          </span>
          <span class="mut t2xs num">{{ windowLbl }} · {{ availTxt }}</span>
        </div>
        <UptimeDots
          :slots="slots"
          :label="dotsLabel"
          :window-sec="histSummary ? 30 : thresholds.pollSec"
          :labels="histSummary ? histLabels : undefined"
        />
      </div>
    </td>
    <td v-if="showIp" class="col-ip" data-lbl="IP">
      <div class="row gxs">
        <IpCopy
          v-if="ips[0]"
          :ip="ips[0]"
          extra-class="tsm"
          :tip-prefix="`${fullIpTip} · 点击或双击复制`"
        />
        <span v-else class="ip-t mono tsm" :title="fullIpTip">{{ device.hostname || '—' }}</span>
        <button
          v-if="ips.length > 1"
          type="button"
          class="tag tag-accent num"
          :title="`共 ${ips.length} 个 IP · 点击查看`"
          @click.stop="emit('show-ips', device)"
        >
          +{{ ips.length - 1 }}
        </button>
      </div>
    </td>
    <td v-if="showGroups" data-lbl="分组">
      <div v-if="gids.length" class="grp-stack">
        <button
          v-for="gid in shownGids"
          :key="gid"
          type="button"
          class="grp-pill"
          :class="groupToneClass(gid)"
          :data-filter-grp="gid"
          :title="`按分组筛选: ${groupName(gid)}`"
          @click.stop="emit('filter-group', gid)"
        >
          <span class="grp-pill-txt">{{ groupName(gid) }}</span>
        </button>
        <span v-if="restGids.length" class="grp-pill grp-more" :title="restTitle">
          +{{ restGids.length }}
        </span>
      </div>
      <span v-else class="mut txs">—</span>
    </td>
    <td v-if="showMetrics" data-lbl="资源负载">
      <span v-if="device.metrics" class="mono txs num">
        CPU {{ clampPercent(device.metrics.cpu_usage).toFixed(0) }}% · 内存 {{ getMemoryPercent(device.metrics).toFixed(0) }}%
      </span>
      <span v-else class="mut txs">—</span>
    </td>
    <td class="col-act tr">
      <div class="re gxs">
        <a
          class="btn bxs ba"
          :href="`#/devices/${encId}`"
          title="管理主机"
          aria-label="管理"
          @click="emit('open-device', device)"
          v-html="icons.cog()"
        />
        <a
          class="btn bxs bg"
          :href="`#/devices/${encId}?tab=terminal`"
          title="在线终端"
          aria-label="终端"
          @click="emit('open-device', device)"
          v-html="icons.console()"
        />
      </div>
    </td>
  </tr>
  <tr v-if="expanded" class="exp-tr" :data-exp-detail="device.id">
    <td :colspan="colSpan">
      <div class="exp-b">
        <div class="exp-g">
          <div class="exp-s">
            <div class="mut t2xs">资源监控</div>
            <template v-if="device.metrics">
              <div class="exp-m">
                <span class="mut">CPU</span>
                <div class="mbar">
                  <div
                    class="mbar-fill"
                    :class="`mbar-${metricTone(cpuPct)}`"
                    :style="{ width: `${cpuPct.toFixed(1)}%` }"
                  />
                </div>
                <span class="mono num">{{ cpuPct.toFixed(1) }}%</span>
              </div>
              <div v-if="device.metrics.load_avg" class="exp-k">
                <span class="mut nw">负载</span>
                <span class="mono num">{{ device.metrics.load_avg }}</span>
              </div>
              <div class="exp-m">
                <span class="mut">内存</span>
                <div class="mbar">
                  <div class="mbar-fill mbar-ok" :style="{ width: `${memPct.toFixed(1)}%` }" />
                </div>
                <span class="mono num">{{ memText }}</span>
              </div>
              <div class="exp-m">
                <span class="mut">磁盘</span>
                <div class="mbar">
                  <div
                    class="mbar-fill"
                    :class="`mbar-${metricTone(diskPct)}`"
                    :style="{ width: `${diskPct.toFixed(1)}%` }"
                  />
                </div>
                <span class="mono num">{{ diskPct.toFixed(0) }}%</span>
              </div>
              <div class="exp-k">
                <span class="mut nw">网络</span>
                <span class="mono num">↓ {{ formatRate(device.metrics.network_in) }} · ↑ {{ formatRate(device.metrics.network_out) }}</span>
              </div>
            </template>
            <span v-else class="mut txs">暂无遥测快照</span>
          </div>
          <div class="exp-s">
            <div class="mut t2xs">网络与系统</div>
            <div class="exp-k">
              <span class="mut nw">主 IP</span>
              <span class="row gxs min-w-0">
                <IpCopy v-if="ips[0]" :ip="ips[0]" />
                <span v-else class="mut">—</span>
                <button
                  v-if="ips.length > 1"
                  type="button"
                  class="tag tag-accent num"
                  :title="`共 ${ips.length} 个 IP · 点击查看全部`"
                  @click.stop="emit('show-ips', device)"
                >
                  +{{ ips.length - 1 }}
                </button>
              </span>
            </div>
            <div class="exp-k">
              <span class="mut nw">主机名</span>
              <span class="mono truncate" :title="device.hostname || ''">{{ device.hostname || '—' }}</span>
            </div>
            <div class="exp-k">
              <span class="mut nw">系统/架构</span>
              <span class="truncate" :title="subOs">{{ subOs || '—' }}</span>
            </div>
            <div class="exp-k">
              <span class="mut nw">探针/运行</span>
              <span class="mono num">{{ verUp }}</span>
            </div>
          </div>
          <div class="exp-s">
            <div class="mut t2xs">轮询与健康</div>
            <div class="exp-k">
              <span class="mut nw">状态</span>
              <StatusBadge :status="device.status" />
            </div>
            <div class="exp-k">
              <span class="mut nw">轮询健康</span>
              <span :class="health.textCls">{{ health.label }}</span>
            </div>
            <div class="exp-k">
              <span class="mut nw">调度周期</span>
              <span class="mono num">{{ cadenceHint || '—' }}</span>
            </div>
            <div class="exp-k">
              <span class="mut nw">最近轮询</span>
              <span class="mono num">{{ formatDate(device.last_seen) }}</span>
            </div>
            <div class="exp-k">
              <span class="mut nw">主机 ID</span>
              <span class="mono truncate" :title="device.id">{{ device.id }}</span>
            </div>
          </div>
        </div>
        <div class="row wrap exp-f">
          <a
            class="btn bxs bg"
            :href="`#/devices/${encId}?tab=metrics&probe=1`"
            @click="emit('open-device', device)"
          >
            <span style="display:inline-flex" v-html="icons.activity()" />
            <span>健康检测</span>
          </a>
          <a
            class="btn bxs bg"
            :href="`#/devices/${encId}?tab=terminal`"
            @click="emit('open-device', device)"
          >
            <span style="display:inline-flex" v-html="icons.console()" />
            <span>在线终端</span>
          </a>
          <a class="btn bxs bg" :href="`#/logs?tab=health&device_id=${encId}`">
            <span style="display:inline-flex" v-html="icons.logs()" />
            <span>健康日志</span>
          </a>
          <button type="button" class="btn bxs ba" @click="emit('upgrade', device)">
            <span style="display:inline-flex" v-html="icons.download()" />
            <span>升级探针</span>
          </button>
          <button type="button" class="btn bxs bg" @click="emit('deploy', device)">
            <span style="display:inline-flex" v-html="icons.key()" />
            <span>安装命令</span>
          </button>
          <button type="button" class="btn bxs bg" @click="emit('edit', device)">
            <span style="display:inline-flex" v-html="icons.edit()" />
            <span>编辑主机</span>
          </button>
          <button type="button" class="btn bxs bg ter" @click="emit('delete', device)">
            <span style="display:inline-flex" v-html="icons.trash()" />
            <span>删除主机</span>
          </button>
        </div>
      </div>
    </td>
  </tr>
</template>
