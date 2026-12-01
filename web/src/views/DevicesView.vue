<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { DeviceDTO, DeviceHealthSummaryDTO, PlatformType } from '../../../shared/types';
import { api, ApiError } from '../api';
import { openUpgradeDevicesModal, showDeviceIpsModal } from '../components/device-modals';
import { paramsFromCreateResponse, showInstallModal } from '../components/install-modal';
import { ADD_PLAT_OPTS, PLAT_OPTS } from '../components/ui';
import AppModal from '../components/vue/AppModal.vue';
import CustomSelect from '../components/vue/CustomSelect.vue';
import DeviceRow from '../components/vue/DeviceRow.vue';
import { fleetDevices, fleetGroups, fleetSyncing, hydrateFleetFromCache, refreshFleet } from '../composables/useFleet';
import { useHealthHistory } from '../composables/useHealthHistory';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, runGuardedMutation, sessionEpoch } from '../composables/useSession';
import { ensureSystemInfo, pollSchedule } from '../composables/useSystemInfo';
import { icons } from '../icons';
import { loadUserPref, saveUserPref } from '../lib/fleet-cache';
import { navigate } from '../router';
import { openHostTab, state, toast } from '../state';
import { deviceGroupIds, deviceIps, platformMeta } from '../utils';

defineOptions({ name: 'DevicesView' });

type OptCol = 'ip' | 'groups' | 'metrics';

const DEV_COLS_PREF_KEY = 'dev_cols';
const BULK_GROUP_CHUNK_SIZE = 4;
const VALID_OPT_COLS = new Set<OptCol>(['ip', 'groups', 'metrics']);
const OPT_COL_DEFS: Array<[OptCol, string]> = [
  ['ip', 'IP 地址'],
  ['groups', '分组'],
  ['metrics', '资源负载'],
];

const STATUS_OPTS: Array<[string, string]> = [
  ['', '全部状态'],
  ['online', '在线'],
  ['busy', '执行中'],
  ['offline', '已离线'],
];
const PLAT_FILTER_OPTS: Array<[string, string]> = [['', '全部平台'], ...PLAT_OPTS];
const EDIT_PLAT_OPTS: Array<[string, string]> = [...PLAT_OPTS, ['unix', 'UNIX'], ['other', 'Other']];

function parseDevCols(raw: string | null): Set<OptCol> {
  if (!raw) return new Set<OptCol>();
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((c): c is OptCol => VALID_OPT_COLS.has(c as OptCol)));
    }
  } catch {
    /* ignore */
  }
  return new Set<OptCol>();
}

const search = ref('');
const statusFilter = ref('');
const platformFilter = ref('');
const groupFilter = ref('');
const bulkGroupTarget = ref('');
const bulkApplying = ref(false);
const colsOpen = ref(false);
const visCols = reactive<Set<OptCol>>(new Set());
const selected = reactive<Set<string>>(new Set());
const expandedIds = reactive<Set<string>>(new Set());
const nowMs = ref(Date.now());

const colsBtnRef = ref<HTMLButtonElement | null>(null);
const colsPopRef = ref<HTMLDivElement | null>(null);

// Add device modal state
const addModalOpen = ref(false);
const addSubmitting = ref(false);
const addForm = reactive({
  name: '',
  platform: 'unix',
  groupIds: new Set<string>(),
});

// Edit device modal state
const editModalOpen = ref(false);
const editSubmitting = ref(false);
const editTarget = ref<DeviceDTO | null>(null);
const editForm = reactive({
  name: '',
  platform: 'linux',
  groupIds: new Set<string>(),
});

// Delete / batch delete confirm modal state
const deleteModalOpen = ref(false);
const deleteSubmitting = ref(false);
const deleteMode = ref<'single' | 'batch'>('single');
const deleteSingleTarget = ref<DeviceDTO | null>(null);
const deleteBatchIds = ref<string[]>([]);

function hydrateDevCols(): void {
  const next = parseDevCols(loadUserPref(state.user?.id, DEV_COLS_PREF_KEY));
  visCols.clear();
  for (const col of next) visCols.add(col);
}

function closeCols(refocus = false): void {
  if (!colsOpen.value) return;
  colsOpen.value = false;
  if (refocus) colsBtnRef.value?.focus();
}

function onDocClick(ev: Event): void {
  if (!colsOpen.value) return;
  const t = ev.target as Node | null;
  if (colsPopRef.value?.contains(t) || colsBtnRef.value?.contains(t)) return;
  closeCols(false);
}

function onDocKey(ev: KeyboardEvent): void {
  if (colsOpen.value && ev.key === 'Escape' && !ev.isComposing && ev.keyCode !== 229) {
    ev.preventDefault();
    closeCols(true);
  }
}

function resetModalsAndPopovers(): void {
  colsOpen.value = false;
  addModalOpen.value = false;
  editModalOpen.value = false;
  deleteModalOpen.value = false;
}

const keepAlive = useKeepAliveView({
  onEnter: ({ isInitial, seq }) => {
    nowMs.value = Date.now();
    hydrateDevCols();
    if (typeof document !== 'undefined') {
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onDocKey);
      keepAlive.onCleanup(() => {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKey);
      });
    }
    const warmFleet = hydrateFleetFromCache();
    const warmHist = healthQuery.hydrate();
    const silent = isInitial ? warmFleet || warmHist : true;
    void loadData(silent, false, seq);
  },
  onLeave: () => {
    resetModalsAndPopovers();
  },
  watchUserChange: () => {
    selected.clear();
    expandedIds.clear();
    resetModalsAndPopovers();
    hydrateDevCols();
    if (keepAlive.isActive.value) {
      hydrateFleetFromCache();
      healthQuery.hydrate();
      const seq = keepAlive.bumpSeq();
      void loadData(true, false, seq);
    }
  },
});

const healthQuery = useHealthHistory({
  range: () => '1h',
  isAlive: () => keepAlive.isActive.value,
  immediate: false,
});

const healthMap = computed(() => {
  const list = healthQuery.data.value?.devices;
  return list ? new Map(list.map((s) => [s.device_id, s])) : new Map<string, DeviceHealthSummaryDTO>();
});
const healthLabels = computed(() => healthQuery.data.value?.buckets.map((b) => b.label) ?? []);

const devices = computed(() => fleetDevices.value);
const groups = computed(() => fleetGroups.value);

const showIp = computed(() => visCols.has('ip'));
const showGroups = computed(() => visCols.has('groups'));
const showMetrics = computed(() => visCols.has('metrics'));
const isSlim = computed(() => !showIp.value && !showGroups.value && !showMetrics.value);

const sched = pollSchedule;
const hasSystemInfo = computed(() => Boolean(state.systemInfo));

const grpOpts = computed<Array<[string, string]>>(() => [
  ['', '全部分组'],
  ['__none__', '未分组'],
  ...groups.value.map((g): [string, string] => [g.id, g.name]),
]);
const bulkGrpOpts = computed<Array<[string, string]>>(() => [
  ['', '加入分组…'],
  ['__none__', '清空所有分组'],
  ...groups.value.map((g): [string, string] => [g.id, g.name]),
]);

const filteredDevices = computed(() => {
  const q = search.value.trim().toLowerCase();
  return devices.value.filter((d) => {
    if (statusFilter.value && d.status !== statusFilter.value) return false;
    if (platformFilter.value && platformMeta(d.platform).key !== platformFilter.value) return false;
    const gids = deviceGroupIds(d);
    if (groupFilter.value === '__none__' && gids.length > 0) return false;
    if (groupFilter.value && groupFilter.value !== '__none__' && !gids.includes(groupFilter.value)) return false;
    if (q && !`${d.name} ${d.hostname ?? ''} ${deviceIps(d).join(' ')} ${d.id}`.toLowerCase().includes(q)) {
      return false;
    }
    return true;
  });
});

const onlineCount = computed(() => devices.value.filter((d) => d.status === 'online').length);
const allChecked = computed(
  () => filteredDevices.value.length > 0 && filteredDevices.value.every((d) => selected.has(d.id)),
);
const someChecked = computed(
  () => filteredDevices.value.some((d) => selected.has(d.id)),
);
const allExpanded = computed(
  () => filteredDevices.value.length > 0 && filteredDevices.value.every((d) => expandedIds.has(d.id)),
);

const deleteModalTitle = computed(() => (deleteMode.value === 'batch' ? '确认批量删除' : '删除主机'));
const deleteConfirmLabel = computed(() =>
  deleteMode.value === 'batch' ? `删除 ${deleteBatchIds.value.length} 台主机` : '确认删除',
);

function groupName(gid?: string | null): string {
  return gid ? groups.value.find((g) => g.id === gid)?.name ?? gid : '';
}

async function loadData(silent = false, forceFull = false, seqOverride?: number): Promise<void> {
  const seq = seqOverride ?? keepAlive.bumpSeq();
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  try {
    const [fleet] = await Promise.all([
      refreshFleet({ forceFull }),
      ensureSystemInfo(),
      healthQuery.refresh({ force: forceFull, silent: true }),
    ]);

    if (keepAlive.isStale(seq) || !isSessionCurrent(epoch, uid)) return;

    nowMs.value = Date.now();

    const validIds = new Set(fleet.devices.map((d) => d.id));
    for (const id of Array.from(selected)) {
      if (!validIds.has(id)) selected.delete(id);
    }
    for (const id of Array.from(expandedIds)) {
      if (!validIds.has(id)) expandedIds.delete(id);
    }
  } catch (err) {
    if (!silent && !keepAlive.isStale(seq) && isSessionCurrent(epoch, uid)) {
      toast(err instanceof ApiError ? err.message : '加载主机列表失败', 'err');
    }
  }
}

function toggleCol(col: OptCol, checked: boolean): void {
  if (checked) visCols.add(col);
  else visCols.delete(col);
  saveUserPref(state.user?.id, DEV_COLS_PREF_KEY, JSON.stringify(Array.from(visCols)));
}

function clearFilters(): void {
  search.value = '';
  statusFilter.value = '';
  platformFilter.value = '';
  groupFilter.value = '';
}

function toggleAllExpanded(): void {
  const list = filteredDevices.value;
  const allNow = list.length > 0 && list.every((d) => expandedIds.has(d.id));
  for (const d of list) {
    if (allNow) expandedIds.delete(d.id);
    else expandedIds.add(d.id);
  }
}

function toggleAllSelected(checked: boolean): void {
  for (const d of filteredDevices.value) {
    if (checked) selected.add(d.id);
    else selected.delete(d.id);
  }
}

function toggleSelectRow(id: string, checked: boolean): void {
  if (checked) selected.add(id);
  else selected.delete(id);
}

function toggleExpandRow(id: string): void {
  if (expandedIds.has(id)) expandedIds.delete(id);
  else expandedIds.add(id);
}

function toggleFilterGroup(gid: string): void {
  groupFilter.value = groupFilter.value === gid ? '' : gid;
}

function handleShowIps(dev: DeviceDTO): void {
  showDeviceIpsModal(dev.name, deviceIps(dev));
}

function handleOpenDevice(dev: DeviceDTO): void {
  openHostTab({ id: dev.id, name: dev.name, platform: dev.platform, status: dev.status });
}

function handleUpgradeDevice(dev: DeviceDTO): void {
  openUpgradeDevicesModal([dev], () => {
    if (keepAlive.isActive.value) void loadData(true);
  });
}

function handleDeployDevice(dev: DeviceDTO): void {
  void showInstallModal({ deviceId: dev.id, name: dev.name, platform: dev.platform });
}

function toggleSetItem(set: Set<string>, id: string, checked: boolean): void {
  if (checked) set.add(id);
  else set.delete(id);
}

function openAddDeviceModal(): void {
  addForm.name = '';
  addForm.platform = 'unix';
  addForm.groupIds.clear();
  addModalOpen.value = true;
}

async function submitAddDevice(): Promise<void> {
  const name = addForm.name.trim();
  if (!name || addSubmitting.value) return;
  const platform = addForm.platform as PlatformType;
  const groupIds = Array.from(addForm.groupIds);
  const seq = keepAlive.viewSeq.value;
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  const isCurrent = () => !keepAlive.isStale(seq) && isSessionCurrent(epoch, uid);

  addSubmitting.value = true;
  try {
    const result = await runGuardedMutation(
      () =>
        api.createDevice({
          name,
          platform,
          group_ids: groupIds.length ? groupIds : undefined,
        }),
      {
        isAlive: isCurrent,
        invalidatePrefixes: ['dash:1h:'],
        onSuccess: async () => {
          addModalOpen.value = false;
          toast(`主机 "${name}" 已创建`, 'ok');
          await loadData(true);
        },
      },
    );
    if (!result.ok || keepAlive.isStale() || !isSessionCurrent(epoch, uid)) return;
    await showInstallModal(paramsFromCreateResponse(result.data, name, platform));
  } finally {
    addSubmitting.value = false;
  }
}

function openEditDeviceModal(dev: DeviceDTO): void {
  editTarget.value = dev;
  editForm.name = dev.name;
  editForm.platform = platformMeta(dev.platform).key;
  editForm.groupIds.clear();
  for (const gid of deviceGroupIds(dev)) editForm.groupIds.add(gid);
  editModalOpen.value = true;
}

async function submitEditDevice(): Promise<void> {
  const dev = editTarget.value;
  if (!dev || editSubmitting.value) return;
  const name = editForm.name.trim();
  if (!name) return;
  const platform = (
    platformMeta(dev.platform).key === editForm.platform ? dev.platform : editForm.platform
  ) as PlatformType;
  const groupIds = Array.from(editForm.groupIds);
  const seq = keepAlive.viewSeq.value;
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  const isCurrent = () => !keepAlive.isStale(seq) && isSessionCurrent(epoch, uid);

  editSubmitting.value = true;
  try {
    await runGuardedMutation(
      () =>
        api.updateDevice(dev.id, {
          name,
          platform,
          group_ids: groupIds,
        }),
      {
        isAlive: isCurrent,
        invalidatePrefixes: ['dash:1h:', `dev:${dev.id}:`],
        onSuccess: async () => {
          editModalOpen.value = false;
          toast('主机信息已更新', 'ok');
          await loadData(false);
        },
      },
    );
  } finally {
    editSubmitting.value = false;
  }
}

function openDeleteDeviceModal(dev: DeviceDTO): void {
  deleteMode.value = 'single';
  deleteSingleTarget.value = dev;
  deleteBatchIds.value = [];
  deleteModalOpen.value = true;
}

function openBulkDeleteModal(): void {
  const ids = Array.from(selected);
  if (!ids.length) return;
  deleteMode.value = 'batch';
  deleteSingleTarget.value = null;
  deleteBatchIds.value = ids;
  deleteModalOpen.value = true;
}

async function submitDelete(): Promise<void> {
  if (deleteSubmitting.value) return;
  const mode = deleteMode.value;
  const dev = deleteSingleTarget.value;
  const ids = [...deleteBatchIds.value];
  if (mode === 'single' && !dev) return;
  if (mode === 'batch' && !ids.length) return;

  const seq = keepAlive.viewSeq.value;
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  const isCurrent = () => !keepAlive.isStale(seq) && isSessionCurrent(epoch, uid);

  deleteSubmitting.value = true;
  try {
    if (mode === 'single' && dev) {
      await runGuardedMutation(
        () => api.deleteDevice(dev.id),
        {
          isAlive: isCurrent,
          invalidatePrefixes: ['dash:1h:', 'dash:cmds', `dev:${dev.id}:`],
          onSuccess: async () => {
            selected.delete(dev.id);
            expandedIds.delete(dev.id);
            deleteModalOpen.value = false;
            toast(`已删除主机 ${dev.name}`, 'ok');
            await loadData(false);
          },
        },
      );
    } else {
      await runGuardedMutation(
        () => api.batchDeleteDevices(ids),
        {
          isAlive: isCurrent,
          invalidatePrefixes: ['dash:1h:', 'dash:cmds', ...ids.map((id) => `dev:${id}:`)],
          onSuccess: async () => {
            selected.clear();
            for (const id of ids) expandedIds.delete(id);
            deleteModalOpen.value = false;
            toast(`已删除 ${ids.length} 台主机`, 'ok');
            await loadData(false);
          },
        },
      );
    }
  } finally {
    deleteSubmitting.value = false;
  }
}

async function clearGroupsChunked(
  ids: string[],
  isCurrent: () => boolean,
): Promise<{ succeeded: number; failed: number; firstError: unknown; aborted: boolean }> {
  let succeeded = 0;
  let failed = 0;
  let firstError: unknown = null;
  for (let i = 0; i < ids.length; i += BULK_GROUP_CHUNK_SIZE) {
    if (!isCurrent()) {
      return { succeeded, failed, firstError, aborted: true };
    }
    const chunk = ids.slice(i, i + BULK_GROUP_CHUNK_SIZE);
    const results = await Promise.allSettled(
      chunk.map((id) => api.updateDevice(id, { group_ids: [] })),
    );
    for (const r of results) {
      if (r.status === 'fulfilled') {
        succeeded++;
      } else {
        failed++;
        if (firstError === null) firstError = r.reason;
      }
    }
  }
  return { succeeded, failed, firstError, aborted: false };
}

async function applyBulkGroup(): Promise<void> {
  const ids = Array.from(selected);
  if (!ids.length || bulkApplying.value) return;
  const gid = bulkGroupTarget.value;
  if (!gid) {
    toast('请先选择目标分组', 'warn');
    return;
  }
  const seq = keepAlive.viewSeq.value;
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  const isCurrent = () => !keepAlive.isStale(seq) && isSessionCurrent(epoch, uid);

  bulkApplying.value = true;
  try {
    if (gid === '__none__') {
      await runGuardedMutation(
        async () => {
          const res = await clearGroupsChunked(ids, isCurrent);
          if (res.aborted) return res;
          if (res.succeeded === 0 && res.failed > 0) {
            throw res.firstError ?? new Error('分组分配失败');
          }
          return res;
        },
        {
          isAlive: isCurrent,
          errorTitle: '分组分配失败',
          onSuccess: async (res) => {
            if (res.aborted) return;
            if (res.failed > 0) {
              toast(`已清空 ${res.succeeded} 台主机分组，${res.failed} 台失败`, 'warn');
            } else {
              bulkGroupTarget.value = '';
              toast(`已清空 ${res.succeeded} 台主机的分组`, 'ok');
            }
            await loadData(false);
          },
        },
      );
    } else {
      await runGuardedMutation(
        () => api.assignGroupDevices(gid, ids),
        {
          isAlive: isCurrent,
          errorTitle: '分组分配失败',
          onSuccess: async () => {
            bulkGroupTarget.value = '';
            toast(`已将 ${ids.length} 台主机加入分组`, 'ok');
            await loadData(false);
          },
        },
      );
    }
  } finally {
    bulkApplying.value = false;
  }
}

function openBulkConsole(): void {
  navigate(`/console?devices=${encodeURIComponent(Array.from(selected).join(','))}`);
}

function openBulkUpgrade(): void {
  const list = devices.value.filter((d) => selected.has(d.id));
  openUpgradeDevicesModal(list, () => {
    if (keepAlive.isActive.value) void loadData(true);
  });
}
</script>

<template>
  <div>
    <div class="card tb-c">
      <div class="toolbar">
        <div class="search-wrap">
          <span style="display:contents" v-html="icons.search()" />
          <input
            id="f-search"
            v-model="search"
            class="input input-pill ism"
            type="search"
            placeholder="搜索主机名 / IP / ID..."
          >
        </div>
        <CustomSelect id="f-platform" v-model="platformFilter" :options="PLAT_FILTER_OPTS" />
        <CustomSelect id="f-group" v-model="groupFilter" :options="grpOpts" />
        <CustomSelect id="f-status" v-model="statusFilter" :options="STATUS_OPTS" />
        <span id="dev-count-pill" class="count-pill num">
          共 {{ filteredDevices.length }}<template v-if="filteredDevices.length !== devices.length"> / {{ devices.length }}</template> 台主机 · <span class="tok">{{ onlineCount }} 在线</span>
        </span>
        <div class="row gxs ml-auto">
          <button
            v-if="filteredDevices.length"
            id="dev-toggle-all"
            type="button"
            class="btn bsm bg"
            @click="toggleAllExpanded"
          >
            {{ allExpanded ? '收起全部' : '展开全部' }}
          </button>
          <div class="col-pick">
            <button
              id="dev-cols-btn"
              ref="colsBtnRef"
              type="button"
              class="btn bsm bg"
              aria-haspopup="true"
              :aria-expanded="colsOpen ? 'true' : 'false'"
              title="自定义显示列"
              @click.stop="colsOpen = !colsOpen"
            >
              <span style="display:inline-flex" v-html="icons.settings()" />
              <span>表头</span>
            </button>
            <div v-if="colsOpen" id="dev-cols-pop" ref="colsPopRef" class="csel-pop col-pop">
              <div class="col-pop-hd">自定义表头列</div>
              <label class="col-opt dis"><input type="checkbox" checked disabled><span>主机</span></label>
              <label class="col-opt dis"><input type="checkbox" checked disabled><span>轮询健康值</span></label>
              <label v-for="[k, lbl] in OPT_COL_DEFS" :key="k" class="col-opt">
                <input
                  type="checkbox"
                  class="col-vis-chk"
                  :value="k"
                  :checked="visCols.has(k)"
                  @change="toggleCol(k, ($event.target as HTMLInputElement).checked)"
                >
                <span>{{ lbl }}</span>
              </label>
              <label class="col-opt dis"><input type="checkbox" checked disabled><span>操作</span></label>
            </div>
          </div>
          <button
            id="dev-refresh"
            type="button"
            class="btn bsm bg"
            title="刷新列表"
            :disabled="fleetSyncing"
            @click="void loadData(false, true)"
          >
            <span style="display:inline-flex" v-html="icons.refresh()" />
            <span>刷新</span>
          </button>
          <button
            id="btn-add-device"
            type="button"
            class="btn bsm bp"
            @click="openAddDeviceModal"
          >
            <span style="display:inline-flex" v-html="icons.plus()" />
            <span>绑定主机</span>
          </button>
        </div>
      </div>

      <div v-if="selected.size > 0" class="bulk-bar">
        <span class="tsm">已选 <strong class="num">{{ selected.size }}</strong> 台主机</span>
        <div class="row gxs wrap">
          <CustomSelect id="bulk-grp-sel" v-model="bulkGroupTarget" :options="bulkGrpOpts" size="xs" />
          <button
            id="bulk-grp-apply"
            type="button"
            class="btn bxs bg"
            :disabled="bulkApplying"
            @click="void applyBulkGroup()"
          >
            应用分组
          </button>
          <button id="bulk-console" type="button" class="btn bxs ba" @click="openBulkConsole">
            <span style="display:inline-flex" v-html="icons.console()" />
            <span>批量执行</span>
          </button>
          <button id="bulk-upgrade" type="button" class="btn bxs bg" @click="openBulkUpgrade">
            <span style="display:inline-flex" v-html="icons.download()" />
            <span>批量升级</span>
          </button>
          <button id="bulk-delete" type="button" class="btn bxs be" @click="openBulkDeleteModal">
            <span style="display:inline-flex" v-html="icons.trash()" />
            <span>批量删除</span>
          </button>
          <button id="bulk-clear" type="button" class="btn bxs bg" @click="selected.clear()">清空</button>
        </div>
      </div>
    </div>

    <div class="card card-tbl mt-3">
      <div v-if="filteredDevices.length" class="table-wrap">
        <table class="tbl tbl-r" :class="{ 'tbl-slim': isSlim }">
          <thead>
            <tr>
              <th class="col-chk">
                <input
                  id="chk-all"
                  type="checkbox"
                  :checked="allChecked"
                  :indeterminate="someChecked && !allChecked"
                  aria-label="全选"
                  @change="toggleAllSelected(($event.target as HTMLInputElement).checked)"
                >
              </th>
              <th class="col-host">主机</th>
              <th class="col-health">轮询健康值</th>
              <th v-if="showIp" class="col-ip">IP</th>
              <th v-if="showGroups">分组</th>
              <th v-if="showMetrics">资源负载</th>
              <th class="col-act"><span class="tr" style="display:block">操作</span></th>
            </tr>
          </thead>
          <tbody>
            <DeviceRow
              v-for="d in filteredDevices"
              :key="d.id"
              :device="d"
              :now-ms="nowMs"
              :sched="sched"
              :has-system-info="hasSystemInfo"
              :show-ip="showIp"
              :show-groups="showGroups"
              :show-metrics="showMetrics"
              :selected="selected.has(d.id)"
              :expanded="expandedIds.has(d.id)"
              :group-name="groupName"
              :hist-summary="healthMap.get(d.id)"
              :hist-labels="healthLabels"
              @toggle-select="toggleSelectRow"
              @toggle-expand="toggleExpandRow"
              @filter-group="toggleFilterGroup"
              @show-ips="handleShowIps"
              @open-device="handleOpenDevice"
              @upgrade="handleUpgradeDevice"
              @deploy="handleDeployDevice"
              @edit="openEditDeviceModal"
              @delete="openDeleteDeviceModal"
            />
          </tbody>
        </table>
      </div>
      <div v-else class="emp-box">
        <template v-if="devices.length === 0">
          <div class="emp-ico" v-html="icons.devices()" />
          <h3>暂无纳管主机</h3>
          <p class="mut tsm">绑定首台设备，开启实时监控与远程终端。</p>
          <div class="mt-3">
            <button id="emp-add-device" type="button" class="btn bp" @click="openAddDeviceModal">
              <span style="display:inline-flex" v-html="icons.plus()" />
              <span>绑定主机</span>
            </button>
          </div>
        </template>
        <template v-else>
          <h3>无匹配主机</h3>
          <p class="mut tsm">请调整搜索或筛选条件。</p>
          <div class="mt-2">
            <button id="emp-clear-filter" type="button" class="btn bsm bg" @click="clearFilters">清除筛选</button>
          </div>
        </template>
      </div>
    </div>

    <AppModal :open="addModalOpen" title="绑定主机" @close="addModalOpen = false">
      <form id="add-dev-form" class="smd" @submit.prevent="void submitAddDevice()">
        <div class="field">
          <label for="dev-name">主机名称</label>
          <input
            id="dev-name"
            v-model="addForm.name"
            class="input"
            type="text"
            required
            maxlength="100"
            placeholder="例如 openwrt-edge-01"
          >
        </div>
        <div class="field">
          <label for="dev-plat">目标平台家族</label>
          <CustomSelect id="dev-plat" v-model="addForm.platform" :options="ADD_PLAT_OPTS" size="full" />
        </div>
        <div class="field">
          <label>所属分组 (可多选)</label>
          <div class="grp-picker">
            <span v-if="!groups.length" class="mut txs">暂无分组（可在“分组”页创建）</span>
            <label
              v-for="g in groups"
              :key="g.id"
              class="grp-opt"
              :class="{ selected: addForm.groupIds.has(g.id) }"
            >
              <input
                type="checkbox"
                class="grp-pchk"
                :value="g.id"
                :checked="addForm.groupIds.has(g.id)"
                @change="toggleSetItem(addForm.groupIds, g.id, ($event.target as HTMLInputElement).checked)"
              >
              <span>{{ g.name }}</span>
            </label>
          </div>
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bg" @click="addModalOpen = false">取消</button>
        <button type="submit" form="add-dev-form" class="btn bp" :disabled="addSubmitting">
          {{ addSubmitting ? '创建中…' : '创建并获取安装指令' }}
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="editModalOpen"
      :title="editTarget ? `编辑主机 — ${editTarget.name}` : '编辑主机'"
      @close="editModalOpen = false"
    >
      <form id="edit-dev-form" class="smd" @submit.prevent="void submitEditDevice()">
        <div class="field">
          <label for="ed-name">主机名称</label>
          <input id="ed-name" v-model="editForm.name" class="input" type="text" required>
        </div>
        <div class="field">
          <label for="ed-plat">平台类型</label>
          <CustomSelect id="ed-plat" v-model="editForm.platform" :options="EDIT_PLAT_OPTS" size="full" />
        </div>
        <div class="field">
          <label>所属分组 (可多选)</label>
          <div class="grp-picker">
            <span v-if="!groups.length" class="mut txs">暂无分组（可在“分组”页创建）</span>
            <label
              v-for="g in groups"
              :key="g.id"
              class="grp-opt"
              :class="{ selected: editForm.groupIds.has(g.id) }"
            >
              <input
                type="checkbox"
                class="grp-pchk"
                :value="g.id"
                :checked="editForm.groupIds.has(g.id)"
                @change="toggleSetItem(editForm.groupIds, g.id, ($event.target as HTMLInputElement).checked)"
              >
              <span>{{ g.name }}</span>
            </label>
          </div>
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bg" @click="editModalOpen = false">取消</button>
        <button type="submit" form="edit-dev-form" class="btn bp" :disabled="editSubmitting">
          {{ editSubmitting ? '保存中…' : '保存修改' }}
        </button>
      </template>
    </AppModal>

    <AppModal :open="deleteModalOpen" :title="deleteModalTitle" @close="deleteModalOpen = false">
      <p v-if="deleteMode === 'single' && deleteSingleTarget">
        确定移除主机 <strong>{{ deleteSingleTarget.name }}</strong> (<span class="mono">{{ deleteSingleTarget.id }}</span>) 吗？
      </p>
      <p v-else-if="deleteMode === 'batch'">
        确定删除已选的 <strong>{{ deleteBatchIds.length }}</strong> 台主机吗？此操作不可撤销。
      </p>
      <template #footer>
        <button type="button" class="btn bg" :disabled="deleteSubmitting" @click="deleteModalOpen = false">取消</button>
        <button type="button" class="btn be" :disabled="deleteSubmitting" @click="void submitDelete()">
          {{ deleteConfirmLabel }}
        </button>
      </template>
    </AppModal>
  </div>
</template>
