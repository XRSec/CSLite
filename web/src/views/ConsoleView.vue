<script setup lang="ts">
import { computed, ref } from 'vue';
import type { DeviceDTO, ExecutionDeviceResultDTO, TargetType } from '../../../shared/types';
import { api, ApiError } from '../api';
import { logDownloadUrl } from '../components/badges';
import { isTerminalExecStatus, SHELL_OPTS } from '../components/ui';
import CustomSelect from '../components/vue/CustomSelect.vue';
import OsBadge from '../components/vue/OsBadge.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import { useCommandPoller } from '../composables/useCommandPoller';
import { fleetDevices, fleetGroups, hydrateFleetFromCache, refreshFleet } from '../composables/useFleet';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, runGuardedMutation, sessionEpoch } from '../composables/useSession';
import { icons } from '../icons';
import { routeState } from '../router';
import { copyText, state, toast } from '../state';
import { computeDiffLines, deviceGroupIds, formatElapsed, platformMeta, stripAnsi } from '../utils';

defineOptions({ name: 'ConsoleView' });

const QUICK_PICKS: Array<[string, string]> = [
  ['online', '在线'],
  ['linux', 'Linux'],
  ['openwrt', 'OpenWrt'],
  ['macos', 'macOS'],
  ['windows', 'Windows'],
  ['android', 'Android'],
  ['clear', '清空'],
];

const PRESETS = ['uname -a', 'ubus call system board', 'df -h', 'uptime', 'ip addr'];

const targetType = ref<TargetType>('devices');
const selectedDevices = ref<Set<string>>(new Set());
const selectedGroups = ref<Set<string>>(new Set());
const targetSearch = ref('');

const cmdName = ref('');
const shellVal = ref('auto');
const timeoutSec = ref(60);
const cmdContent = ref('');
const cmdTextareaRef = ref<HTMLTextAreaElement | null>(null);

const submitting = ref(false);
const activeCmdId = ref('');
const activeCmdContent = ref('');
const results = ref<ExecutionDeviceResultDTO[]>([]);
const viewMode = ref<'cards' | 'diff'>('cards');
const resultFilter = ref<'all' | 'active' | 'ok' | 'err'>('all');
const collapsedCards = ref<Set<string>>(new Set());

let lastTargetQueryKey: string | null = null;

const keepAlive = useKeepAliveView({
  onEnter: ({ isInitial, routeChanged }) => {
    if (routeChanged) {
      applyQueryTargets(isInitial);
    }
    void syncFleet();
    if (
      activeCmdId.value &&
      (!results.value.length || results.value.some((r) => !isTerminalExecStatus(r.status)))
    ) {
      poller.resume();
    }
  },
  onLeave: () => {
    poller.pause();
  },
  onRouteChange: () => {
    applyQueryTargets(false);
  },
  watchUserChange: (nextUid) => {
    poller.stop();
    activeCmdId.value = '';
    activeCmdContent.value = '';
    results.value = [];
    collapsedCards.value = new Set();
    selectedDevices.value = new Set();
    selectedGroups.value = new Set();
    lastTargetQueryKey = null;
    if (nextUid !== undefined) {
      void syncFleet();
    }
  },
});

const poller = useCommandPoller({
  intervalMs: 1200,
  isAlive: () => keepAlive.isActive.value,
});
const polling = poller.polling;

const devMap = computed(() => new Map(fleetDevices.value.map((d) => [d.id, d])));

const onlineCounts = computed(() => {
  const devices = fleetDevices.value;
  const groups = fleetGroups.value;
  if (targetType.value === 'devices') {
    const list = devices.filter((d) => selectedDevices.value.has(d.id));
    return { total: list.length, online: list.filter((d) => d.status === 'online').length };
  }
  const list = groups.filter((g) => selectedGroups.value.has(g.id));
  const memberIds = new Set<string>();
  for (const g of list) {
    for (const id of g.device_ids ?? []) memberIds.add(id);
  }
  for (const d of devices) {
    if (deviceGroupIds(d).some((gid) => selectedGroups.value.has(gid))) memberIds.add(d.id);
  }
  const members = devices.filter((d) => memberIds.has(d.id));
  return {
    total: members.length || list.reduce((acc, g) => acc + (g.device_count || 0), 0),
    online: members.filter((d) => d.status === 'online').length,
  };
});

const selectedCount = computed(() =>
  targetType.value === 'devices' ? selectedDevices.value.size : selectedGroups.value.size,
);

const filteredDevices = computed(() => {
  const q = targetSearch.value.trim().toLowerCase();
  return fleetDevices.value.filter(
    (d) => !q || `${d.name} ${d.hostname ?? ''} ${d.ip_address ?? ''} ${d.platform}`.toLowerCase().includes(q),
  );
});

const filteredGroups = computed(() => {
  const q = targetSearch.value.trim().toLowerCase();
  return fleetGroups.value.filter((g) => !q || g.name.toLowerCase().includes(q));
});

function isErrStatus(s: string): boolean {
  return s === 'failed' || s === 'timeout' || s === 'cancelled';
}

const totalCount = computed(() => results.value.length);
const doneOkCount = computed(() => results.value.filter((r) => r.status === 'completed').length);
const doneErrCount = computed(() => results.value.filter((r) => isErrStatus(r.status)).length);
const activeCount = computed(() => results.value.filter((r) => r.status === 'queued' || r.status === 'running').length);
const progressPct = computed(() =>
  totalCount.value > 0 ? ((doneOkCount.value + doneErrCount.value) / totalCount.value) * 100 : 0,
);

const filteredResults = computed(() => {
  return results.value.filter((r) => {
    if (resultFilter.value === 'active') return r.status === 'queued' || r.status === 'running';
    if (resultFilter.value === 'ok') return r.status === 'completed';
    if (resultFilter.value === 'err') return isErrStatus(r.status);
    return true;
  });
});

const resultFilterTabs = computed<Array<['all' | 'active' | 'ok' | 'err', string]>>(() => [
  ['all', `全部 (${totalCount.value})`],
  ['active', `运行中 (${activeCount.value})`],
  ['ok', `成功 (${doneOkCount.value})`],
  ['err', `异常 (${doneErrCount.value})`],
]);

const baseRes = computed(
  () =>
    results.value.find((r) => r.status === 'completed') ??
    results.value.find((r) => isTerminalExecStatus(r.status)) ??
    results.value[0],
);

const baseName = computed(() => {
  const br = baseRes.value;
  return br ? br.device_name || devMap.value.get(br.device_id)?.name || br.device_id : '';
});

function deviceDotClass(status: string): string {
  if (status === 'online') return 'dot-ok dot-pulse';
  if (status === 'busy') return 'dot-warn';
  return 'dot-err';
}

function toggleDevice(id: string, checked: boolean) {
  const next = new Set(selectedDevices.value);
  if (checked) next.add(id);
  else next.delete(id);
  selectedDevices.value = next;
}

function toggleGroup(id: string, checked: boolean) {
  const next = new Set(selectedGroups.value);
  if (checked) next.add(id);
  else next.delete(id);
  selectedGroups.value = next;
}

function applyQuickPick(mode: string) {
  if (mode === 'clear') {
    selectedDevices.value = new Set();
    return;
  }
  if (mode === 'online') {
    selectedDevices.value = new Set(fleetDevices.value.filter((d) => d.status === 'online').map((d) => d.id));
    return;
  }
  const next = new Set(selectedDevices.value);
  for (const d of fleetDevices.value) {
    if (platformMeta(d.platform).key === mode) next.add(d.id);
  }
  selectedDevices.value = next;
}

function applyPreset(cmd: string) {
  cmdContent.value = cmd;
  cmdTextareaRef.value?.focus();
}

function onTextareaKeydown(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229) return;
  if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
    ev.preventDefault();
    void handleSubmit();
  }
}

async function handleSubmit() {
  if (submitting.value) return;
  const targetIds = Array.from(targetType.value === 'devices' ? selectedDevices.value : selectedGroups.value);
  if (!targetIds.length) {
    toast(`请至少选择一个${targetType.value === 'devices' ? '目标主机' : '目标分组'}`, 'warn');
    return;
  }
  const content = cmdContent.value.trim();
  if (!content) {
    toast('指令内容不能为空', 'warn');
    return;
  }

  const nameVal = cmdName.value.trim();
  const timeoutVal = Math.max(5, Math.min(3600, Number(timeoutSec.value) || 60));
  const submitViewSeq = keepAlive.viewSeq.value;

  poller.stop();
  submitting.value = true;

  try {
    await runGuardedMutation(
      () =>
        api.createCommand({
          name: nameVal || `fleet: ${content.split('\n')[0].slice(0, 40)}`,
          type: 'immediate',
          content,
          target_type: targetType.value,
          target_ids: targetIds,
          timeout: timeoutVal,
          shell: shellVal.value === 'auto' ? undefined : shellVal.value,
        }),
      {
        isAlive: () => !keepAlive.isStale(submitViewSeq),
        errorTitle: '指令下发失败',
        onSuccess: (cmd) => {
          activeCmdId.value = cmd.id;
          activeCmdContent.value = content;
          results.value = [];
          collapsedCards.value = new Set();
          poller.start(cmd.id, (list) => {
            results.value = list;
          });
          toast('指令已批量下发', 'ok');
        },
      },
    );
  } finally {
    submitting.value = false;
  }
}

function hostLabel(r: ExecutionDeviceResultDTO): string {
  return r.device_name || devMap.value.get(r.device_id)?.name || r.device_id;
}

function devFor(r: ExecutionDeviceResultDTO): DeviceDTO | undefined {
  return devMap.value.get(r.device_id);
}

function cleanOutput(r: ExecutionDeviceResultDTO): string {
  return stripAnsi(r.output ?? '');
}

function logUrlFor(r: ExecutionDeviceResultDTO): string | null {
  return logDownloadUrl(r.result_id ?? r.id, r.log_url);
}

function hasExitCode(r: ExecutionDeviceResultDTO): boolean {
  return !(
    r.status === 'queued' ||
    r.status === 'running' ||
    r.exit_code === undefined ||
    r.exit_code === null
  );
}

function copyOutput(r: ExecutionDeviceResultDTO) {
  void copyText(cleanOutput(r), '已复制输出');
}

function toggleCollapse(deviceId: string, ev: MouseEvent) {
  if ((ev.target as HTMLElement | null)?.closest('button, a')) return;
  const next = new Set(collapsedCards.value);
  if (next.has(deviceId)) next.delete(deviceId);
  else next.add(deviceId);
  collapsedCards.value = next;
}

function expandAll() {
  collapsedCards.value = new Set();
}

function collapseAll() {
  collapsedCards.value = new Set(results.value.map((r) => r.device_id));
}

function getDiffInfo(r: ExecutionDeviceResultDTO) {
  const br = baseRes.value;
  const isBase = Boolean(br && r.device_id === br.device_id);
  const diff = computeDiffLines(br?.output ?? '', r.output ?? '');
  return { isBase, diff };
}

function applyQueryTargets(forceIfInitial = false) {
  if (!forceIfInitial && routeState.path !== '/console') return;
  const qDevices = (routeState.query.get('devices') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const qGroup = (routeState.query.get('group') ?? '').trim();
  const nextQueryKey = `d:${qDevices.join(',')}|g:${qGroup}`;
  if (nextQueryKey === lastTargetQueryKey) return;
  lastTargetQueryKey = nextQueryKey;
  if (qGroup) {
    targetType.value = 'groups';
    selectedGroups.value = new Set([qGroup]);
  } else if (qDevices.length > 0) {
    targetType.value = 'devices';
    selectedDevices.value = new Set(qDevices);
  }
}

async function syncFleet() {
  const seq = keepAlive.viewSeq.value;
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  const hasWarm = hydrateFleetFromCache();
  if (!hasWarm) {
    try {
      await refreshFleet();
    } catch (err) {
      if (keepAlive.isStale(seq) || !isSessionCurrent(epoch, uid)) return;
      toast(err instanceof ApiError ? err.message : '加载目标主机失败', 'err');
    }
  } else {
    void refreshFleet().catch(() => {});
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2 class="page-title">批量执行</h2>
        <div class="mut txs mt-1">多机并行命令与输出 Diff</div>
      </div>
      <div class="row gsm wrap">
        <div id="con-online-badge">
          <span class="bdg num" :class="onlineCounts.online > 0 ? 'bd-ok' : 'bd-m'">
            <span class="dot" :class="{ 'dot-pulse': onlineCounts.online > 0 }" />
            目标在线 {{ onlineCounts.online }} / {{ onlineCounts.total }}
          </span>
        </div>
      </div>
    </div>

    <div class="c-lay">
      <aside class="card c-tgt">
        <div class="rb mb-2">
          <div class="tabs tabs-sm">
            <button
              type="button"
              class="tab-btn"
              :class="{ active: targetType === 'devices' }"
              @click="targetType = 'devices'"
            >
              按主机
            </button>
            <button
              type="button"
              class="tab-btn"
              :class="{ active: targetType === 'groups' }"
              @click="targetType = 'groups'"
            >
              按分组
            </button>
          </div>
          <span id="con-sel-count" class="mut txs num">
            已选 {{ selectedCount }} {{ targetType === 'devices' ? '台' : '组' }}
          </span>
        </div>

        <div id="con-quick-picks" class="row gxs wrap mb-2" :class="{ hidden: targetType !== 'devices' }">
          <button
            v-for="[k, lbl] in QUICK_PICKS"
            :key="k"
            type="button"
            class="chip"
            @click="applyQuickPick(k)"
          >
            {{ lbl }}
          </button>
        </div>

        <input
          id="con-search"
          v-model="targetSearch"
          class="input ism mb-2"
          type="search"
          placeholder="筛选目标…"
        >

        <div id="con-target-list" class="target-list">
          <template v-if="targetType === 'devices'">
            <div v-if="!filteredDevices.length" class="mut txs p-2">无匹配的主机</div>
            <label
              v-for="d in filteredDevices"
              :key="d.id"
              class="target-item"
              :class="{ selected: selectedDevices.has(d.id) }"
            >
              <input
                type="checkbox"
                class="con-chk"
                :checked="selectedDevices.has(d.id)"
                @change="toggleDevice(d.id, ($event.target as HTMLInputElement).checked)"
              >
              <div class="target-item-info">
                <div class="rb gxs">
                  <strong class="truncate tsm">{{ d.name }}</strong>
                  <span class="dot" :class="deviceDotClass(d.status)" />
                </div>
                <div class="mut t2xs mono truncate">
                  {{ platformMeta(d.platform).label }} · {{ d.ip_address || d.hostname || d.id }}
                </div>
              </div>
            </label>
          </template>
          <template v-else>
            <div v-if="!filteredGroups.length" class="mut txs p-2">无匹配的分组</div>
            <label
              v-for="g in filteredGroups"
              :key="g.id"
              class="target-item"
              :class="{ selected: selectedGroups.has(g.id) }"
            >
              <input
                type="checkbox"
                class="con-chk"
                :checked="selectedGroups.has(g.id)"
                @change="toggleGroup(g.id, ($event.target as HTMLInputElement).checked)"
              >
              <div class="target-item-info">
                <div class="rb gxs">
                  <strong class="truncate tsm">{{ g.name }}</strong>
                  <span class="tag num">{{ g.device_count }}</span>
                </div>
                <div class="mut t2xs mono truncate">{{ g.description || '暂无描述' }}</div>
              </div>
            </label>
          </template>
        </div>
      </aside>

      <div class="smd">
        <section class="card">
          <form id="con-form" class="ssm" @submit.prevent="handleSubmit">
            <div class="row gsm wrap">
              <input
                id="con-name"
                v-model="cmdName"
                class="input ism flex-1"
                type="text"
                placeholder="任务名称 (可选)"
              >
              <CustomSelect
                id="con-shell"
                v-model="shellVal"
                :options="SHELL_OPTS"
                size="sm"
                extra-class="w-130 mono"
              />
              <div class="row gxs">
                <label class="txs mut" for="con-timeout">超时(s)</label>
                <input
                  id="con-timeout"
                  v-model.number="timeoutSec"
                  class="input ism w-70 mono"
                  type="number"
                  min="5"
                  max="3600"
                >
              </div>
            </div>

            <div class="preset-bar">
              <span class="mut t2xs">预设:</span>
              <button
                v-for="c in PRESETS"
                :key="c"
                type="button"
                class="chip"
                @click="applyPreset(c)"
              >
                {{ c === 'ubus call system board' ? 'ubus board' : c }}
              </button>
            </div>

            <textarea
              id="con-cmd"
              ref="cmdTextareaRef"
              v-model="cmdContent"
              class="input mono t-ta"
              rows="3"
              placeholder="输入命令或脚本 (Ctrl/Cmd + Enter 执行)"
              @keydown="onTextareaKeydown"
            />

            <div class="rb wrap gsm">
              <span class="mut txs">就绪</span>
              <div class="row gsm">
                <button
                  id="con-stop"
                  type="button"
                  class="btn bsm be"
                  :class="{ hidden: !polling }"
                  @click="poller.stop()"
                >
                  <span class="row" v-html="icons.stop()" />
                  <span>停止</span>
                </button>
                <button
                  id="con-run"
                  type="submit"
                  class="btn bsm bp"
                  :disabled="submitting"
                >
                  <template v-if="submitting">下发中…</template>
                  <template v-else>
                    <span class="row" v-html="icons.play()" />
                    <span>下发执行</span>
                  </template>
                </button>
              </div>
            </div>
          </form>
        </section>

        <section id="con-results-card" class="card">
          <div v-if="!activeCmdId" class="emp-i mut">
            选择左侧主机或分组，输入命令下发即可实时查看输出。
          </div>

          <div v-else class="ssm">
            <div class="rb wrap gsm">
              <div>
                <div class="row gxs wrap">
                  <strong>执行结果</strong>
                  <span class="tag mono">{{ activeCmdId }}</span>
                  <span v-if="polling" class="bdg bd-wn">
                    <span class="dot dot-pulse" />轮询中
                  </span>
                </div>
                <div class="mut txs mono mt-1 truncate max-w-460">$ {{ activeCmdContent }}</div>
              </div>
              <div class="tabs tabs-sm">
                <button
                  type="button"
                  class="tab-btn"
                  :class="{ active: viewMode === 'cards' }"
                  @click="viewMode = 'cards'"
                >
                  主机卡片
                </button>
                <button
                  type="button"
                  class="tab-btn"
                  :class="{ active: viewMode === 'diff' }"
                  @click="viewMode = 'diff'"
                >
                  输出 Diff
                </button>
              </div>
            </div>

            <div class="seg-bar">
              <div
                class="seg-ok"
                :style="{ width: `${totalCount ? ((doneOkCount / totalCount) * 100).toFixed(1) : 0}%` }"
              />
              <div
                class="seg-warn"
                :style="{ width: `${totalCount ? ((activeCount / totalCount) * 100).toFixed(1) : 0}%` }"
              />
              <div
                class="seg-err"
                :style="{ width: `${totalCount ? ((doneErrCount / totalCount) * 100).toFixed(1) : 0}%` }"
              />
            </div>

            <div class="rb wrap gsm">
              <div class="row gxs wrap">
                <button
                  v-for="[k, lbl] in resultFilterTabs"
                  :key="k"
                  type="button"
                  class="chip num"
                  :class="{ active: resultFilter === k }"
                  @click="resultFilter = k"
                >
                  {{ lbl }}
                </button>
              </div>
              <div class="row gxs">
                <span class="mut txs num">{{ Math.round(progressPct) }}%</span>
                <template v-if="viewMode === 'cards' && results.length">
                  <button id="con-expand-all" type="button" class="btn b2x bg" @click="expandAll">
                    全部展开
                  </button>
                  <button id="con-collapse-all" type="button" class="btn b2x bg" @click="collapseAll">
                    全部折叠
                  </button>
                </template>
              </div>
            </div>

            <div v-if="!filteredResults.length" class="emp-i mut">
              {{ results.length === 0 ? '正在等待探针拉取执行…' : '当前筛选下无匹配结果。' }}
            </div>

            <div v-else-if="viewMode === 'cards'" class="ssm">
              <div v-for="r in filteredResults" :key="r.device_id" class="hc">
                <div class="hc-hd" @click="toggleCollapse(r.device_id, $event)">
                  <div class="row gxs wrap">
                    <span
                      class="chev"
                      :class="{ rot: collapsedCards.has(r.device_id) }"
                      v-html="icons.chevronDown()"
                    />
                    <strong>{{ hostLabel(r) }}</strong>
                    <span
                      v-if="devFor(r)"
                      class="plat-pill"
                      :class="`plat-${platformMeta(devFor(r)!.platform).key}`"
                    >
                      <OsBadge :platform="devFor(r)!.platform" size="sm" />
                      <span>{{ platformMeta(devFor(r)!.platform).label }}</span>
                      <span v-if="devFor(r)!.arch" class="arch-tag">{{ devFor(r)!.arch }}</span>
                    </span>
                    <StatusBadge :status="r.status" />
                    <span v-if="!hasExitCode(r)" class="bdg bd-m">exit --</span>
                    <span v-else class="bdg" :class="r.exit_code === 0 ? 'bd-ok' : 'bd-er'">
                      exit {{ r.exit_code }}
                    </span>
                  </div>
                  <div class="row gxs">
                    <span class="mut t2xs mono num">{{ formatElapsed(r.started_at, r.completed_at) }}</span>
                    <button
                      type="button"
                      class="btn b2x bg"
                      title="复制输出"
                      @click.stop="copyOutput(r)"
                      v-html="icons.copy()"
                    />
                    <a
                      v-if="logUrlFor(r)"
                      class="btn b2x bg"
                      :href="logUrlFor(r)!"
                      download
                      title="下载日志"
                      @click.stop
                      v-html="icons.download()"
                    />
                  </div>
                </div>

                <pre v-if="!collapsedCards.has(r.device_id)" class="term-pre host-pre"><template v-if="cleanOutput(r)">{{ cleanOutput(r) }}</template><span v-else class="mut">{{ isTerminalExecStatus(r.status) ? '(无输出)' : '等待探针返回…' }}</span></pre>
              </div>
            </div>

            <div v-else class="ssm">
              <div class="mut txs">对比基准: <strong>{{ baseName }}</strong></div>
              <div v-for="r in filteredResults" :key="r.device_id" class="hc">
                <div class="hc-hd">
                  <div class="row gxs wrap">
                    <strong>{{ hostLabel(r) }}</strong>
                    <span v-if="getDiffInfo(r).isBase" class="tag">基准</span>
                    <span v-else-if="getDiffInfo(r).diff.identical" class="bdg bd-ok">一致</span>
                    <span v-else class="bdg bd-wn">有差异</span>
                    <StatusBadge :status="r.status" />
                    <span v-if="!hasExitCode(r)" class="bdg bd-m">exit --</span>
                    <span v-else class="bdg" :class="r.exit_code === 0 ? 'bd-ok' : 'bd-er'">
                      exit {{ r.exit_code }}
                    </span>
                  </div>
                  <div class="row gxs">
                    <span class="mut t2xs mono num">{{ formatElapsed(r.started_at, r.completed_at) }}</span>
                    <button
                      type="button"
                      class="btn b2x bg"
                      title="复制输出"
                      @click.stop="copyOutput(r)"
                      v-html="icons.copy()"
                    />
                    <a
                      v-if="logUrlFor(r)"
                      class="btn b2x bg"
                      :href="logUrlFor(r)!"
                      download
                      title="下载日志"
                      @click.stop
                      v-html="icons.download()"
                    />
                  </div>
                </div>

                <pre
                  v-if="getDiffInfo(r).isBase || getDiffInfo(r).diff.identical"
                  class="term-pre host-pre"
                ><template v-if="cleanOutput(r)">{{ cleanOutput(r) }}</template><span v-else class="mut">(无输出)</span></pre>
                <pre
                  v-else
                  class="term-pre host-pre"
                ><template v-for="(ln, idx) in getDiffInfo(r).diff.lines" :key="idx"><span :class="`diff-${ln.kind}`">{{ ln.kind === 'add' ? '+ ' : ln.kind === 'del' ? '- ' : '  ' }}{{ ln.text }}</span>{{ idx < getDiffInfo(r).diff.lines.length - 1 ? '\n' : '' }}</template></pre>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
