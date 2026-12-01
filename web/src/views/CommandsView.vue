<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import type {
  CommandAction,
  CommandDTO,
  CommandDetailDTO,
  CommandType,
  ExecutionDTO,
  TargetType,
} from '../../../shared/types';
import { api, ApiError } from '../api';
import { commandSourceMeta, logDownloadUrl } from '../components/badges';
import { isTerminalExecStatus, SHELL_OPTS } from '../components/ui';
import AppModal from '../components/vue/AppModal.vue';
import CustomSelect from '../components/vue/CustomSelect.vue';
import PaginationBar from '../components/vue/PaginationBar.vue';
import StatusBadge from '../components/vue/StatusBadge.vue';
import { useCachedQuery } from '../composables/useCachedQuery';
import { fleetDevices, fleetGroups, hydrateFleetFromCache, refreshFleet } from '../composables/useFleet';
import { useKeepAliveView } from '../composables/useKeepAliveView';
import { isSessionCurrent, runGuardedMutation, sessionEpoch } from '../composables/useSession';
import { t } from '../i18n';
import { icons } from '../icons';
import { routeState } from '../router';
import { copyText, state, toast } from '../state';
import { cronLabel, formatDate, formatElapsed, formatRelativeZh, stripAnsi } from '../utils';

defineOptions({ name: 'CommandsView' });

type TargetScope = 'devices' | 'groups' | 'all';

const cronPresets = computed<ReadonlyArray<readonly [string, string]>>(() => [
  [t('cmd.presetEvery5m'), '*/5 * * * *'],
  [t('cmd.presetEvery15m'), '*/15 * * * *'],
  [t('cmd.presetHourly'), '0 * * * *'],
  [t('cmd.presetDaily3'), '0 3 * * *'],
  [t('cmd.presetWeeklySun2'), '0 2 * * 0'],
]);

const typeOpts = computed<Array<[string, string]>>(() => [
  ['', t('cmd.typeAll')],
  ['cron', t('cmd.typeCron')],
  ['once', t('cmd.typeOnce')],
]);

const statusOpts = computed<Array<[string, string]>>(() => [
  ['', t('cmd.statusAll')],
  ['pending', t('cmd.statusPending')],
  ['running', t('cmd.statusRunning')],
  ['completed', t('cmd.statusCompleted')],
  ['failed', t('cmd.statusFailed')],
  ['paused', t('cmd.statusPaused')],
  ['cancelled', t('cmd.statusCancelled')],
]);

const createTypeOpts = computed<Array<[string, string]>>(() => [
  ['cron', t('cmd.typeCron')],
  ['once', t('cmd.typeOnce')],
]);

const targetScopeTabs = computed<ReadonlyArray<readonly [TargetScope, string]>>(() => [
  ['devices', t('cmd.scopeDevices')],
  ['groups', t('cmd.scopeGroups')],
  ['all', t('cmd.scopeAll')],
]);

const search = ref('');
const statusFilter = ref('');
const typeFilter = ref('');
const page = ref(1);
const perPage = ref(25);
const busyCmdId = ref<string | null>(null);

const createOpen = ref(false);
const createSubmitting = ref(false);
const createForm = reactive<{
  name: string;
  type: CommandType;
  schedule: string;
  onceAt: string;
  shell: string;
  timeout: number;
  content: string;
  envText: string;
  targetScope: TargetScope;
}>({
  name: '',
  type: 'cron',
  schedule: '*/5 * * * *',
  onceAt: '',
  shell: 'auto',
  timeout: 300,
  content: '',
  envText: '',
  targetScope: 'devices',
});
const pickedTargets = ref<Set<string>>(new Set());

const inspectOpen = ref(false);
const inspectId = ref('');
const inspectLoading = ref(false);
const inspectError = ref('');
const inspectDetail = ref<CommandDetailDTO | null>(null);
const inspectExecs = ref<ExecutionDTO[]>([]);

let inspectSeq = 0;
let explicitRefresh = false;

const keepAlive = useKeepAliveView({
  onEnter: () => {
    hydrateFleetFromCache();
    checkInspectQuery();
  },
  onLeave: () => {
    inspectSeq++;
    createOpen.value = false;
    inspectOpen.value = false;
  },
  onRouteChange: () => {
    checkInspectQuery();
  },
  watchUserChange: (nextUid) => {
    inspectSeq++;
    inspectOpen.value = false;
    createOpen.value = false;
    if (nextUid === undefined) {
      cmdQuery.data.value = undefined;
      cmdQuery.loading.value = false;
      return;
    }
    if (!cmdQuery.hydrate()) {
      cmdQuery.data.value = undefined;
      cmdQuery.loading.value = true;
    }
  },
});

const cmdQuery = useCachedQuery<CommandDTO[]>({
  key: () => (!statusFilter.value && !typeFilter.value ? 'cmds' : `cmds:${statusFilter.value}:${typeFilter.value}`),
  bag: 'view',
  fetcher: async () => {
    const [cmdRes] = await Promise.all([
      api.listCommands({
        status: statusFilter.value || undefined,
        type: typeFilter.value || 'cron,once',
        per_page: 100,
      }),
      fleetDevices.value.length ? Promise.resolve(null) : refreshFleet().catch(() => null),
    ]);
    return cmdRes.commands ?? [];
  },
  onError: (err) => {
    if (!keepAlive.isActive.value) return;
    if (explicitRefresh || cmdQuery.data.value === undefined) {
      toast(err instanceof ApiError ? err.message : t('cmd.loadFailed'), 'err');
    }
  },
});

const commands = computed(() => cmdQuery.data.value ?? []);
const loading = cmdQuery.loading;

const filteredCommands = computed(() => {
  const q = search.value.trim().toLowerCase();
  return commands.value.filter((c) => {
    if (c.type !== 'cron' && c.type !== 'once') return false;
    if (statusFilter.value && c.status !== statusFilter.value) return false;
    if (typeFilter.value && c.type !== typeFilter.value) return false;
    if (q && !`${c.name} ${c.id} ${c.content ?? ''}`.toLowerCase().includes(q)) return false;
    return true;
  });
});

const pagedCommands = computed(() => {
  const list = filteredCommands.value;
  const maxPage = Math.max(1, Math.ceil(list.length / Math.max(1, perPage.value)));
  const curPage = Math.min(Math.max(1, page.value), maxPage);
  const start = (curPage - 1) * perPage.value;
  return list.slice(start, start + perPage.value);
});

watch([search, statusFilter, typeFilter], () => {
  page.value = 1;
});

watch(filteredCommands, (list) => {
  const maxPage = Math.max(1, Math.ceil(list.length / Math.max(1, perPage.value)));
  if (page.value > maxPage) page.value = maxPage;
});

async function manualRefresh(): Promise<void> {
  explicitRefresh = true;
  try {
    await cmdQuery.refresh({ force: true });
  } finally {
    explicitRefresh = false;
  }
}

function onPerPageChange(nextPerPage: number): void {
  perPage.value = nextPerPage;
  page.value = 1;
}

async function handleAction(id: string, action: CommandAction): Promise<void> {
  if (busyCmdId.value) return;
  busyCmdId.value = id;
  try {
    await runGuardedMutation(() => api.updateCommandStatus(id, action), {
      isAlive: () => keepAlive.isActive.value,
      invalidatePrefixes: ['cmds', 'dash:cmds'],
      errorTitle: t('cmd.actionFailed', { action }),
      onSuccess: () => {
        toast(t('cmd.actionDone', { action }), 'ok');
      },
    });
  } finally {
    busyCmdId.value = null;
  }
}

function openCreateModal(): void {
  createForm.name = '';
  createForm.type = 'cron';
  createForm.schedule = '*/5 * * * *';
  createForm.onceAt = '';
  createForm.shell = 'auto';
  createForm.timeout = 300;
  createForm.content = '';
  createForm.envText = '';
  createForm.targetScope = 'devices';
  pickedTargets.value = new Set();
  createSubmitting.value = false;
  createOpen.value = true;
  if (!fleetDevices.value.length) {
    void refreshFleet().catch(() => {});
  }
}

function switchTargetScope(scope: TargetScope): void {
  if (createForm.targetScope === scope) return;
  createForm.targetScope = scope;
  pickedTargets.value = new Set();
}

function toggleTarget(id: string): void {
  const next = new Set(pickedTargets.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  pickedTargets.value = next;
}

async function submitCreate(): Promise<void> {
  if (createSubmitting.value) return;

  let targetType: TargetType;
  let targetIds: string[];
  if (createForm.targetScope === 'all') {
    targetType = 'devices';
    targetIds = fleetDevices.value.map((d) => d.id);
    if (!targetIds.length) {
      toast(t('cmd.noAvailableHosts'), 'warn');
      return;
    }
  } else {
    targetType = createForm.targetScope;
    targetIds = Array.from(pickedTargets.value);
    if (!targetIds.length) {
      toast(
        targetType === 'devices' ? t('cmd.selectAtLeastOneDevice') : t('cmd.selectAtLeastOneGroup'),
        'warn',
      );
      return;
    }
  }

  const timeout = Math.max(5, Math.min(7200, Number(createForm.timeout) || 300));
  const env_vars: Record<string, string> = {};
  for (const line of createForm.envText.split('\n')) {
    const idx = line.indexOf('=');
    if (idx > 0) env_vars[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  createSubmitting.value = true;
  try {
    await runGuardedMutation(
      () =>
        api.createCommand({
          name: createForm.name.trim(),
          type: createForm.type,
          schedule:
            createForm.type === 'cron'
              ? createForm.schedule.trim()
              : createForm.type === 'once'
                ? createForm.onceAt.trim() || undefined
                : undefined,
          content: createForm.content.trim(),
          target_type: targetType,
          target_ids: targetIds,
          timeout,
          shell: createForm.shell === 'auto' ? undefined : createForm.shell,
          env_vars: Object.keys(env_vars).length ? env_vars : undefined,
        }),
      {
        isAlive: () => keepAlive.isActive.value,
        invalidatePrefixes: ['cmds', 'dash:cmds'],
        errorTitle: t('cmd.opFailed'),
        onSuccess: () => {
          createOpen.value = false;
          toast(t('cmd.created'), 'ok');
        },
      },
    );
  } finally {
    createSubmitting.value = false;
  }
}

async function openInspectModal(id: string): Promise<void> {
  const seq = ++inspectSeq;
  const viewSeq = keepAlive.viewSeq.value;
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  inspectId.value = id;
  inspectLoading.value = true;
  inspectError.value = '';
  inspectDetail.value = null;
  inspectExecs.value = [];
  inspectOpen.value = true;

  try {
    const [detail, res] = await Promise.all([
      api.getCommand(id),
      api.getCommandResults(id, { per_page: 20 }).catch(() => ({ executions: [] })),
    ]);
    if (
      keepAlive.isStale(viewSeq) ||
      !isSessionCurrent(epoch, uid) ||
      !inspectOpen.value ||
      seq !== inspectSeq
    ) {
      return;
    }
    inspectDetail.value = detail;
    inspectExecs.value = res.executions?.length ? res.executions : detail.execution_history ?? [];
  } catch (err) {
    if (
      keepAlive.isStale(viewSeq) ||
      !isSessionCurrent(epoch, uid) ||
      !inspectOpen.value ||
      seq !== inspectSeq
    ) {
      return;
    }
    inspectError.value = err instanceof ApiError ? err.message : t('cmd.loadDetailFailed');
  } finally {
    if (seq === inspectSeq) inspectLoading.value = false;
  }
}

function closeInspectModal(): void {
  inspectSeq++;
  inspectOpen.value = false;
}

function exitCodeBadgeCls(code: number | undefined | null, status?: string): string {
  if (status === 'queued' || status === 'running' || code === undefined || code === null) return 'bd-m';
  return code === 0 ? 'bd-ok' : 'bd-er';
}

function exitCodeText(code: number | undefined | null, status?: string): string {
  if (status === 'queued' || status === 'running' || code === undefined || code === null) return 'exit --';
  return `exit ${code}`;
}

function copyOutput(raw?: string | null): void {
  void copyText(stripAnsi(raw ?? ''), t('cmd.copiedOutput'));
}

function checkInspectQuery(): void {
  if (routeState.path !== '/commands') return;
  const qId = routeState.query.get('inspect');
  if (!qId) {
    if (inspectOpen.value) closeInspectModal();
    return;
  }
  if (!(inspectOpen.value && inspectId.value === qId)) {
    void openInspectModal(qId);
  }
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h2 class="page-title">{{ t('cmd.title') }}</h2>
        <div class="mut txs mt-1">{{ t('cmd.subtitle') }}</div>
      </div>
      <div class="row gsm wrap">
        <button id="cmd-refresh" type="button" class="btn bsm bg" @click="void manualRefresh()">
          <span style="display:contents" v-html="icons.refresh()" /> {{ t('cmd.refresh') }}
        </button>
        <button id="cmd-new" type="button" class="btn bsm bp" @click="openCreateModal">
          <span style="display:contents" v-html="icons.plus()" /> {{ t('cmd.createBtn') }}
        </button>
      </div>
    </div>

    <div class="card tb-c">
      <div class="toolbar">
        <div class="search-wrap">
          <span style="display:contents" v-html="icons.search()" />
          <input
            id="c-search"
            v-model="search"
            type="search"
            :placeholder="t('cmd.searchPlaceholder')"
            class="input input-pill ism"
          />
        </div>
        <CustomSelect
          id="c-type"
          v-model="typeFilter"
          :options="typeOpts"
        />
        <CustomSelect
          id="c-status"
          v-model="statusFilter"
          :options="statusOpts"
        />
      </div>
    </div>

    <div class="card card-tbl mt-3">
      <div v-if="pagedCommands.length" class="table-wrap">
        <table class="tbl tbl-r">
          <thead>
            <tr>
              <th>{{ t('cmd.colTask') }}</th>
              <th>{{ t('cmd.colType') }}</th>
              <th>{{ t('cmd.colSchedule') }}</th>
              <th>{{ t('cmd.colStatus') }}</th>
              <th>{{ t('cmd.colNextRun') }}</th>
              <th>{{ t('cmd.colCreatedAt') }}</th>
              <th><span class="tr" style="display:block">{{ t('cmd.colActions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in pagedCommands" :key="c.id">
              <td :data-lbl="t('cmd.colTask')">
                <div class="sxs">
                  <strong>{{ c.name }}</strong>
                  <div class="mut t2xs mono">{{ c.id }}</div>
                </div>
              </td>
              <td :data-lbl="t('cmd.colType')">
                <span class="tag" :class="commandSourceMeta(c.type, c.name).cls">
                  {{ commandSourceMeta(c.type, c.name).label }}
                </span>
              </td>
              <td class="txs" :data-lbl="t('cmd.colSchedule')">
                <div v-if="c.type === 'cron'" class="sxs">
                  <div>{{ cronLabel(c.schedule) }}</div>
                  <div class="mut mono t2xs">{{ c.schedule }}</div>
                </div>
                <span v-else class="mono mut">
                  {{ c.schedule ? formatDate(c.schedule) : t('cmd.onceImmediate') }}
                </span>
              </td>
              <td :data-lbl="t('cmd.colStatus')">
                <StatusBadge :status="c.status" />
              </td>
              <td class="txs mut" :data-lbl="t('cmd.colNextRun')">
                {{ c.next_run ? formatRelativeZh(c.next_run) : '—' }}
              </td>
              <td class="txs mut" :data-lbl="t('cmd.colCreatedAt')">
                {{ formatRelativeZh(c.created_at) }}
              </td>
              <td class="tr">
                <div class="re gxs">
                  <button
                    v-if="c.status === 'pending' || c.status === 'running'"
                    type="button"
                    class="btn bxs bg"
                    :title="t('cmd.pause')"
                    :disabled="busyCmdId === c.id"
                    @click="void handleAction(c.id, 'pause')"
                    v-html="icons.pause()"
                  />
                  <button
                    v-if="c.status === 'paused'"
                    type="button"
                    class="btn bxs bg tok"
                    :title="t('cmd.resume')"
                    :disabled="busyCmdId === c.id"
                    @click="void handleAction(c.id, 'resume')"
                    v-html="icons.play()"
                  />
                  <button
                    v-if="c.status === 'pending' || c.status === 'running' || c.status === 'paused'"
                    type="button"
                    class="btn bxs bg ter"
                    :title="t('cmd.cancel')"
                    :disabled="busyCmdId === c.id"
                    @click="void handleAction(c.id, 'cancel')"
                    v-html="icons.stop()"
                  />
                  <button
                    type="button"
                    class="btn bxs ba"
                    @click="void openInspectModal(c.id)"
                  >
                    <span style="display:contents" v-html="icons.eye()" /> {{ t('cmd.detail') }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="emp-i mut">
        {{ loading ? t('cmd.loading') : t('cmd.empty') }}
      </div>
      <PaginationBar
        v-model:page="page"
        :total="filteredCommands.length"
        :per-page="perPage"
        @update:per-page="onPerPageChange"
      />
    </div>

    <AppModal :open="createOpen" :title="t('cmd.createBtn')" wide @close="createOpen = false">
      <form id="ct-form" class="smd" @submit.prevent="void submitCreate()">
        <div class="grid-2">
          <div class="field">
            <label for="ct-name">{{ t('cmd.fieldName') }}</label>
            <input
              id="ct-name"
              v-model="createForm.name"
              class="input"
              type="text"
              required
              maxlength="100"
              :placeholder="t('cmd.fieldNamePlaceholder')"
            />
          </div>
          <div class="field">
            <label for="ct-type">{{ t('cmd.fieldType') }}</label>
            <CustomSelect
              id="ct-type"
              v-model="createForm.type"
              :options="createTypeOpts"
              size="full"
            />
          </div>
        </div>

        <div v-if="createForm.type === 'cron'" id="ct-cron-box" class="card card-inset sxs">
          <div class="rb wrap gsm">
            <label class="label-sm" for="ct-schedule">
              {{ t('cmd.cronLabel', { tz: state.systemInfo?.timezone || 'UTC' }) }}
            </label>
            <span id="ct-cron-preview" class="bdg bd-m">{{ cronLabel(createForm.schedule) }}</span>
          </div>
          <input id="ct-schedule" v-model="createForm.schedule" class="input mono" type="text" />
          <div class="row gxs wrap">
            <button
              v-for="[lbl, expr] in cronPresets"
              :key="expr"
              type="button"
              class="chip"
              :class="{ active: createForm.schedule.trim() === expr }"
              @click="createForm.schedule = expr"
            >
              {{ lbl }}
            </button>
          </div>
        </div>

        <div v-else id="ct-once-box" class="field">
          <label for="ct-once-at">{{ t('cmd.onceAtLabel') }}</label>
          <input
            id="ct-once-at"
            v-model="createForm.onceAt"
            class="input mono"
            type="text"
            placeholder="2026-12-01T03:00:00Z"
          />
        </div>

        <div class="grid-2">
          <div class="field">
            <label for="ct-shell">Shell</label>
            <CustomSelect
              id="ct-shell"
              v-model="createForm.shell"
              :options="SHELL_OPTS"
              size="full"
              extra-class="mono"
            />
          </div>
          <div class="field">
            <label for="ct-timeout">{{ t('cmd.timeoutLabel') }}</label>
            <input
              id="ct-timeout"
              v-model.number="createForm.timeout"
              class="input mono"
              type="number"
              min="5"
              max="7200"
            />
          </div>
        </div>

        <div class="field">
          <label for="ct-content">{{ t('cmd.scriptLabel') }}</label>
          <textarea
            id="ct-content"
            v-model="createForm.content"
            class="input mono t-ta"
            rows="4"
            required
            placeholder="uptime && df -h"
          />
        </div>

        <div class="field">
          <label for="ct-env">{{ t('cmd.envLabel') }}</label>
          <textarea
            id="ct-env"
            v-model="createForm.envText"
            class="input mono"
            rows="2"
            placeholder="LANG=C.UTF-8"
          />
        </div>

        <div class="field">
          <div class="rb mb-1">
            <label>{{ t('cmd.targetScope') }}</label>
            <div class="tabs tabs-sm">
              <button
                v-for="[scope, lbl] in targetScopeTabs"
                :key="scope"
                type="button"
                class="tab-btn"
                :class="{ active: createForm.targetScope === scope }"
                @click="switchTargetScope(scope)"
              >
                {{ lbl }}
              </button>
            </div>
          </div>

          <div v-if="createForm.targetScope === 'all'" class="card card-inset txs mut">
            {{ t('cmd.allHostsPrefix') }}<strong class="num">{{ fleetDevices.length }}</strong>{{ t('cmd.allHostsSuffix') }}{{
              fleetDevices.length ? '' : t('cmd.allHostsEmptyNote')
            }}
          </div>
          <div v-else id="ct-targets" class="target-list max-h-180">
            <template v-if="createForm.targetScope === 'devices'">
              <div v-if="!fleetDevices.length" class="mut txs p-2">{{ t('cmd.noAvailableHosts') }}</div>
              <label
                v-for="d in fleetDevices"
                :key="d.id"
                class="target-item"
                :class="{ selected: pickedTargets.has(d.id) }"
              >
                <input
                  type="checkbox"
                  class="ct-tchk"
                  :checked="pickedTargets.has(d.id)"
                  @change="toggleTarget(d.id)"
                />
                <div class="rb flex-1">
                  <strong>{{ d.name }}</strong>
                  <span class="mut txs mono">{{ d.ip_address || d.platform }}</span>
                </div>
              </label>
            </template>
            <template v-else>
              <div v-if="!fleetGroups.length" class="mut txs p-2">{{ t('cmd.noAvailableGroups') }}</div>
              <label
                v-for="g in fleetGroups"
                :key="g.id"
                class="target-item"
                :class="{ selected: pickedTargets.has(g.id) }"
              >
                <input
                  type="checkbox"
                  class="ct-tchk"
                  :checked="pickedTargets.has(g.id)"
                  @change="toggleTarget(g.id)"
                />
                <div class="rb flex-1">
                  <strong>{{ g.name }}</strong>
                  <span class="mut txs mono">{{ t('cmd.groupHostCount', { count: g.device_count }) }}</span>
                </div>
              </label>
            </template>
          </div>
        </div>
      </form>
      <template #footer>
        <button type="button" class="btn bg" :disabled="createSubmitting" @click="createOpen = false">{{ t('cmd.cancel') }}</button>
        <button type="submit" form="ct-form" class="btn bp" :disabled="createSubmitting">
          {{ createSubmitting ? t('cmd.creating') : t('cmd.createSubmit') }}
        </button>
      </template>
    </AppModal>

    <AppModal
      :open="inspectOpen"
      :title="t('cmd.inspectTitle', { id: inspectId })"
      wide
      @close="closeInspectModal"
    >
      <div v-if="inspectLoading" class="ld-b">
        <span class="spinner" /> {{ t('cmd.loadingShort') }}
      </div>
      <div v-else-if="inspectError" class="alert alert-err">
        {{ inspectError }}
      </div>
      <div v-else-if="inspectDetail" class="smd">
        <div class="info-grid">
          <div>
            <span class="mut t2xs">{{ t('cmd.fieldName') }}</span>
            <div class="mt-1"><strong>{{ inspectDetail.name }}</strong></div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('cmd.typeAndStatus') }}</span>
            <div class="mt-1">
              <div class="row gxs">
                <span class="tag" :class="commandSourceMeta(inspectDetail.type, inspectDetail.name).cls">
                  {{ commandSourceMeta(inspectDetail.type, inspectDetail.name).label }}
                </span>
                <StatusBadge :status="inspectDetail.status" />
              </div>
            </div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('cmd.schedulePlan') }}</span>
            <div class="mt-1">
              <span class="mono txs">
                {{
                  inspectDetail.type === 'cron'
                    ? cronLabel(inspectDetail.schedule)
                    : inspectDetail.schedule
                      ? formatDate(inspectDetail.schedule)
                      : t('cmd.onceImmediate')
                }}
              </span>
            </div>
          </div>
          <div>
            <span class="mut t2xs">{{ t('cmd.timeoutAndShell') }}</span>
            <div class="mt-1">
              <span class="mono txs">{{ inspectDetail.timeout }}s · {{ inspectDetail.shell || 'auto' }}</span>
            </div>
          </div>
        </div>

        <div>
          <div class="mut txs mb-1">{{ t('cmd.cmdScript') }}</div>
          <pre class="code-pre"><code>{{ inspectDetail.content }}</code></pre>
        </div>

        <div>
          <div class="mut txs mb-1">{{ t('cmd.execHistory', { count: inspectExecs.length }) }}</div>
          <div v-if="!inspectExecs.length" class="mut txs">{{ t('cmd.noExecHistory') }}</div>
          <div v-else class="ssm">
            <div v-for="ex in inspectExecs" :key="ex.id" class="card card-inset sxs">
              <div class="rb wrap gxs">
                <div class="row gxs">
                  <span class="mono txs">{{ ex.id }}</span>
                  <StatusBadge :status="ex.status" />
                </div>
                <span class="mut txs num">
                  {{ formatDate(ex.started_at) }} · {{ formatElapsed(ex.started_at, ex.completed_at) }}
                </span>
              </div>
              <div v-if="ex.device_results?.length" class="sxs mt-1">
                <div
                  v-for="dr in ex.device_results"
                  :key="dr.result_id || dr.id || dr.device_id"
                  class="hc"
                >
                  <div class="hc-hd">
                    <div class="row gxs wrap">
                      <strong>{{ dr.device_name || dr.device_id }}</strong>
                      <StatusBadge :status="dr.status" />
                      <span class="bdg" :class="exitCodeBadgeCls(dr.exit_code, dr.status)">
                        {{ exitCodeText(dr.exit_code, dr.status) }}
                      </span>
                    </div>
                    <div class="row gxs">
                      <span class="mut t2xs mono num">{{ formatElapsed(dr.started_at, dr.completed_at) }}</span>
                      <button
                        type="button"
                        class="btn b2x bg"
                        :title="t('cmd.copyOutput')"
                        @click.stop="copyOutput(dr.output)"
                        v-html="icons.copy()"
                      />
                      <a
                        v-if="logDownloadUrl(dr.result_id ?? dr.id, dr.log_url)"
                        class="btn b2x bg"
                        :href="logDownloadUrl(dr.result_id ?? dr.id, dr.log_url)!"
                        download
                        :title="t('cmd.downloadLog')"
                        v-html="icons.download()"
                      />
                    </div>
                  </div>
                  <pre class="term-pre host-pre"><template v-if="stripAnsi(dr.output ?? '')">{{ stripAnsi(dr.output ?? '') }}</template><span v-else class="mut">{{ isTerminalExecStatus(dr.status) ? t('cmd.noOutput') : t('cmd.waitingOutput') }}</span></pre>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <template #footer>
        <button type="button" class="btn bg" @click="closeInspectModal">{{ t('cmd.close') }}</button>
      </template>
    </AppModal>
  </div>
</template>
