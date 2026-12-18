<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { CommandLogDTO, DeviceDTO } from '../../../../shared/types';
import { t } from '../../i18n';
import { icons } from '../../icons';
import { copyText } from '../../state';
import {
  computeDiffLines,
  formatDate,
  formatElapsed,
  formatRelativeZh,
  platformMeta,
  stripAnsi,
  type CanonicalPlatform,
} from '../../utils';
import { commandSourceMeta, logDownloadUrl } from '../badges';
import {
  getPresets,
  type DiagState,
  type TermTab,
  type TermTheme,
} from '../device-detail-panels';
import { isTerminalExecStatus, SHELL_OPTS } from '../ui';
import CustomSelect from './CustomSelect.vue';
import StatusBadge from './StatusBadge.vue';

defineOptions({ name: 'DeviceDetailPanels' });

export type TaskFilter = 'all' | 'immediate' | 'health' | 'scheduled';

const props = defineProps<{
  panel: 'terminal' | 'status' | 'tasks';
  device: DeviceDTO;
  platKey: CanonicalPlatform;
  termTabs: TermTab[];
  activeTermId: string;
  termTheme: TermTheme;
  cmdHistory: string[];
  histIdx: number;
  termPinned: boolean;
  lastUserScrollAt: number;
  diags: DiagState[];
  recentLogs: CommandLogDTO[];
  taskFilter: TaskFilter;
  expandedLogIdx: number | null;
  diffLogIdx: number | null;
}>();

const emit = defineEmits<{
  (e: 'update:activeTermId', id: string): void;
  (e: 'update:termTheme', t: TermTheme): void;
  (e: 'update:histIdx', idx: number): void;
  (e: 'update:termPinned', v: boolean): void;
  (e: 'update:lastUserScrollAt', ts: number): void;
  (e: 'updateTermShell', shell: string): void;
  (e: 'updateTermTimeout', timeout: number): void;
  (e: 'newTermTab'): void;
  (e: 'closeTermTab', id: string): void;
  (e: 'clearTerm'): void;
  (e: 'stopTerm'): void;
  (e: 'execTerm', content: string, timeout: number): void;
  (e: 'runDiag', id: DiagState['id']): void;
  (e: 'runAllDiag'): void;
  (e: 'update:taskFilter', f: TaskFilter): void;
  (e: 'update:expandedLogIdx', idx: number | null): void;
  (e: 'update:diffLogIdx', idx: number | null): void;
  (e: 'refreshLogs'): void;
}>();

const THEME_OPTS: Array<[string, string]> = [
  ['dracula', 'Dracula'],
  ['midnight', 'Midnight'],
  ['light', 'Light'],
];

const taskFilterTabs = computed<ReadonlyArray<[TaskFilter, string]>>(() => [
  ['all', t('detail.filterAll')],
  ['immediate', t('detail.filterImm')],
  ['health', t('dev.healthProbe')],
  ['scheduled', t('detail.filterSched')],
]);

const cmdInput = ref('');
const termScreenRef = ref<HTMLElement | null>(null);
const termInputRef = ref<HTMLInputElement | null>(null);
const timeoutInputRef = ref<HTMLInputElement | null>(null);

const activeTerm = computed<TermTab>(
  () => props.termTabs.find((t) => t.id === props.activeTermId) ?? props.termTabs[0]!,
);
const presets = computed(() => getPresets(props.platKey));

const filteredLogs = computed(() =>
  props.recentLogs.filter((l) => {
    const t = l.command_type ?? 'immediate';
    if (props.taskFilter === 'health') return (l.command_name ?? '').startsWith('health-probe:');
    if (props.taskFilter === 'immediate') return t === 'immediate';
    if (props.taskFilter === 'scheduled') return t === 'cron' || t === 'once';
    return true;
  }),
);

const logsTab = computed(() =>
  props.taskFilter === 'health' ? 'health' : props.taskFilter === 'scheduled' ? 'scheduled' : 'terminal',
);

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

function formatTermOutput(raw: string): string {
  return stripAnsi(raw).replace(/\n+$/, '');
}

function copyOutput(text: string, msg = t('detail.copiedOut')) {
  void copyText(text, msg);
}

function onTermScroll() {
  const screen = termScreenRef.value;
  if (!screen) return;
  const dist = screen.scrollHeight - screen.scrollTop - screen.clientHeight;
  if (dist > 40) {
    emit('update:lastUserScrollAt', Date.now());
    emit('update:termPinned', false);
  } else {
    emit('update:termPinned', true);
  }
}

function scrollToBottomIfPinned() {
  if (props.panel !== 'terminal') return;
  void nextTick(() => {
    const screen = termScreenRef.value;
    if (!screen) return;
    if (props.termPinned && Date.now() - props.lastUserScrollAt >= 150) {
      screen.scrollTop = screen.scrollHeight;
    }
  });
}

watch(
  () => {
    const entries = activeTerm.value?.entries ?? [];
    const last = entries[entries.length - 1];
    return [props.panel, props.activeTermId, entries.length, last?.output, last?.status];
  },
  scrollToBottomIfPinned,
  { immediate: true },
);

function onSelectTermTab(id: string) {
  if (id !== props.activeTermId) emit('update:activeTermId', id);
}

function clampTimeout(raw: unknown): number {
  const n = Number(raw);
  return Math.max(5, Math.min(3600, Number.isFinite(n) && n > 0 ? n : 60));
}

function onTimeoutChange(ev: Event) {
  const el = ev.target as HTMLInputElement;
  const clamped = clampTimeout(el.value);
  el.value = String(clamped);
  emit('updateTermTimeout', clamped);
}

function copyAllTerminal() {
  const txt =
    activeTerm.value.entries.map((e) => `$ ${e.commandText}\n${stripAnsi(e.output)}`).join('\n\n') || t('detail.emptyParen');
  copyOutput(txt, t('detail.copiedTermOut'));
}

function applyPreset(cmd: string, sh?: string) {
  cmdInput.value = cmd;
  if (sh) emit('updateTermShell', sh);
  termInputRef.value?.focus();
}

function onTermKeydown(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229) {
    if (ev.key === 'Enter') ev.preventDefault();
    return;
  }
  if (ev.key === 'ArrowUp' && props.cmdHistory.length) {
    ev.preventDefault();
    const next = Math.min(props.histIdx + 1, props.cmdHistory.length - 1);
    emit('update:histIdx', next);
    cmdInput.value = props.cmdHistory[next] ?? '';
  } else if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    const idx = props.histIdx;
    if (idx <= 0) {
      emit('update:histIdx', -1);
      cmdInput.value = '';
    } else {
      emit('update:histIdx', idx - 1);
      cmdInput.value = props.cmdHistory[idx - 1] ?? '';
    }
  }
}

function onSubmitTerm() {
  if (activeTerm.value.running) return;
  const content = cmdInput.value.trim();
  if (!content) return;
  const timeout = clampTimeout(timeoutInputRef.value?.value ?? activeTerm.value.timeout);
  cmdInput.value = '';
  emit('execTerm', content, timeout);
}

function lineCount(output: string): number {
  return output ? output.split('\n').filter(Boolean).length : 0;
}

function onSelectTaskFilter(next: TaskFilter) {
  emit('update:taskFilter', next);
  emit('update:expandedLogIdx', null);
  emit('update:diffLogIdx', null);
}

function onToggleTask(idx: number, ev: MouseEvent) {
  if ((ev.target as HTMLElement | null)?.closest('button, a')) return;
  emit('update:expandedLogIdx', props.expandedLogIdx === idx ? null : idx);
}

function onToggleDiff(idx: number) {
  emit('update:diffLogIdx', props.diffLogIdx === idx ? null : idx);
}

function getDiff(idx: number) {
  const cur = filteredLogs.value[idx];
  const prev = filteredLogs.value[idx + 1];
  if (!cur || !prev) return null;
  return computeDiffLines(prev.output_preview ?? '', cur.output_preview ?? '');
}
</script>

<template>
  <!-- Terminal Panel -->
  <section v-if="panel === 'terminal'" class="card t-card" :class="`t-theme-${termTheme}`">
    <div class="t-tabs-bar">
      <div class="t-tabs-strip">
        <div
          v-for="tab in termTabs"
          :key="tab.id"
          class="term-tab"
          :class="{ active: tab.id === activeTerm.id }"
          @click="onSelectTermTab(tab.id)"
        >
          <span v-if="tab.running" class="dot dot-warn dot-pulse" />
          <span>{{ tab.title }}</span>
          <button
            v-if="termTabs.length > 1"
            type="button"
            class="htab-x"
            @click.stop="emit('closeTermTab', tab.id)"
          >
            ×
          </button>
        </div>
        <button v-if="termTabs.length < 5" type="button" class="term-add" @click="emit('newTermTab')">
          <span v-html="icons.plus()" /> {{ t('detail.newTab') }}
        </button>
      </div>
      <div class="row gxs">
        <label class="t2xs mut" for="term-theme">{{ t('detail.theme') }}</label>
        <CustomSelect
          id="term-theme"
          :model-value="termTheme"
          :options="THEME_OPTS"
          size="xs"
          @update:model-value="(v: string) => emit('update:termTheme', v as TermTheme)"
        />
      </div>
    </div>

    <div class="t-hd">
      <div class="row gxs wrap">
        <span class="term-dots"><i /><i /><i /></span>
        <strong class="mono tsm">{{ device.hostname || device.name }}</strong>
      </div>
      <div class="row gxs wrap">
        <label class="t2xs mut" for="term-shell">Shell</label>
        <CustomSelect
          id="term-shell"
          :model-value="activeTerm.shell"
          :options="SHELL_OPTS"
          size="xs"
          extra-class="mono"
          @update:model-value="(v: string) => emit('updateTermShell', v)"
        />
        <label class="t2xs mut" for="term-timeout">{{ t('detail.timeoutSec') }}</label>
        <input
          id="term-timeout"
          ref="timeoutInputRef"
          type="number"
          min="5"
          max="3600"
          class="input ixs mono w-70"
          :value="activeTerm.timeout"
          @change="onTimeoutChange"
        >
        <button type="button" class="btn bxs bg" @click="copyAllTerminal">{{ t('detail.copyAll') }}</button>
        <button type="button" class="btn bxs bg" @click="emit('clearTerm')">{{ t('dev.clear') }}</button>
      </div>
    </div>

    <div class="preset-bar">
      <span class="mut t2xs">{{ t('detail.presetsLbl') }}</span>
      <button
        v-for="[lbl, cmd, sh] in presets"
        :key="lbl"
        type="button"
        class="chip"
        @click="applyPreset(cmd, sh)"
      >
        {{ lbl }}
      </button>
    </div>

    <div id="term-output" ref="termScreenRef" class="t-scr" @scroll="onTermScroll">
      <div v-if="!activeTerm.entries.length" class="t-wlc mut">
        {{ t('detail.termWelcome') }}
      </div>
      <div v-for="(e, idx) in activeTerm.entries" v-else :key="idx" class="te">
        <div class="te-hd">
          <div class="row gxs wrap te-cmd">
            <span class="prompt-sig mono">$</span>
            <code class="mono term-cmd">{{ e.commandText }}</code>
            <span v-if="e.shell !== 'auto'" class="tag">{{ e.shell }}</span>
          </div>
          <div class="row gxs wrap te-meta">
            <StatusBadge :status="e.status" />
            <span class="bdg" :class="exitCls(e.exitCode, e.status)">
              {{ exitText(e.exitCode, e.status) }}
            </span>
            <span class="mut t2xs mono num">
              {{ formatElapsed(e.startedAt ?? e.sentAt, e.completedAt) }} · {{ formatDate(e.sentAt).slice(11) }}
            </span>
            <button
              type="button"
              class="btn b2x bg"
              :title="t('detail.copy')"
              @click.stop="copyOutput(stripAnsi(e.output))"
              v-html="icons.copy()"
            />
            <a
              v-if="logDownloadUrl(e.resultId, e.logUrl)"
              class="btn b2x bg"
              :href="logDownloadUrl(e.resultId, e.logUrl)!"
              download
              :title="t('detail.downloadLog')"
              v-html="icons.download()"
            />
          </div>
        </div>
        <pre class="term-pre"><template v-if="formatTermOutput(e.output)">{{ formatTermOutput(e.output) }}</template><span v-else class="mut">{{ isTerminalExecStatus(e.status) ? t('detail.noOutput') : t('detail.waitAgent') }}</span></pre>
      </div>
    </div>

    <form class="t-prm" @submit.prevent="onSubmitTerm">
      <span class="prompt-sig mono">$</span>
      <input
        id="term-input"
        ref="termInputRef"
        v-model="cmdInput"
        class="term-input mono"
        type="text"
        :placeholder="t('detail.termPh')"
        autocomplete="off"
        spellcheck="false"
        @keydown="onTermKeydown"
      >
      <button
        type="button"
        class="btn bxs be"
        :class="{ hidden: !activeTerm.running }"
        @click="emit('stopTerm')"
      >
        <span v-html="icons.stop()" /> {{ t('detail.stop') }}
      </button>
      <button type="submit" class="btn bsm bp" :disabled="activeTerm.running">
        <span v-html="icons.play()" /> {{ t('detail.exec') }}
      </button>
    </form>
  </section>

  <!-- System Diagnostics Panel -->
  <div v-else-if="panel === 'status'">
    <div class="card mb-2">
      <div class="rb wrap gsm">
        <div>
          <h3 class="card-title">{{ t('detail.diagTitle') }}</h3>
          <div class="mut txs">{{ t('detail.diagSub', { plat: platformMeta(device.platform).label }) }}</div>
        </div>
        <button type="button" class="btn bsm bp" @click="emit('runAllDiag')">
          <span v-html="icons.play()" /> {{ t('detail.collectAll') }}
        </button>
      </div>
    </div>
    <div class="grid-2">
      <div v-for="d in diags" :key="d.id" class="card sxs">
        <div class="rb wrap gxs">
          <div class="row gxs">
            <strong>{{ d.title }}</strong>
            <StatusBadge v-if="d.status" :status="d.status" />
            <span v-if="d.exitCode !== null" class="bdg" :class="exitCls(d.exitCode, d.status)">
              {{ exitText(d.exitCode, d.status) }}
            </span>
            <span v-if="lineCount(d.output)" class="tag num">{{ t('detail.linesCount', { count: lineCount(d.output) }) }}</span>
          </div>
          <div class="row gxs">
            <span v-if="d.updatedAt" class="mut t2xs">{{ formatRelativeZh(d.updatedAt) }}</span>
            <button
              v-if="d.output"
              type="button"
              class="btn bxs bg"
              :title="t('detail.copy')"
              @click="copyOutput(d.output)"
              v-html="icons.copy()"
            />
            <button type="button" class="btn bxs ba" :disabled="d.running" @click="emit('runDiag', d.id)">
              <template v-if="d.running">{{ t('detail.collecting') }}</template>
              <template v-else><span v-html="icons.play()" /> {{ t('detail.collect') }}</template>
            </button>
          </div>
        </div>
        <pre v-if="d.output" class="term-pre host-pre">{{ d.output }}</pre>
        <div v-else-if="d.running" class="ld-b"><span class="spinner" /> {{ t('detail.collecting') }}</div>
        <div v-else class="emp-i mut txs">{{ t('detail.clickCollect', { title: d.title }) }}</div>
      </div>
    </div>
  </div>

  <!-- Execution Logs Panel -->
  <div v-else class="card ssm">
    <div class="rb wrap gsm">
      <div>
        <h3 class="card-title">{{ t('detail.tabTasks') }}</h3>
        <div class="mut txs">{{ t('detail.logsSub') }}</div>
      </div>
      <div class="row gxs wrap">
        <div class="tabs tabs-sm">
          <button
            v-for="[k, lbl] in taskFilterTabs"
            :key="k"
            type="button"
            class="tab-btn"
            :class="{ active: taskFilter === k }"
            @click="onSelectTaskFilter(k)"
          >
            {{ lbl }}
          </button>
        </div>
        <button type="button" class="btn bsm bg" @click="emit('refreshLogs')">
          <span v-html="icons.refresh()" /> {{ t('dash.refresh') }}
        </button>
        <a
          class="btn bsm ba"
          :href="`#/logs?tab=${logsTab}&device_id=${encodeURIComponent(device.id)}`"
        >
          {{ t('detail.logCenter') }}
        </a>
      </div>
    </div>

    <div v-if="!filteredLogs.length" class="emp-i mut">{{ t('detail.noMatchLogs') }}</div>
    <template v-else>
      <div v-for="(l, idx) in filteredLogs" :key="l.execution_id || l.result_id || idx" class="hc">
        <div class="hc-hd" @click="onToggleTask(idx, $event)">
          <div class="row gxs wrap">
            <span class="chev" :class="{ rot: expandedLogIdx !== idx }" v-html="icons.chevronDown()" />
            <span class="tag" :class="commandSourceMeta(l.command_type, l.command_name).cls">
              {{ commandSourceMeta(l.command_type, l.command_name).label }}
            </span>
            <strong>{{ l.command_name || l.command_id || l.execution_id }}</strong>
            <StatusBadge :status="l.status" />
            <span class="bdg" :class="exitCls(l.exit_code, l.status)">
              {{ exitText(l.exit_code, l.status) }}
            </span>
          </div>
          <div class="row gxs">
            <span class="mut t2xs mono num">
              {{ formatElapsed(l.started_at, l.completed_at) }} · {{ formatRelativeZh(l.started_at) }}
            </span>
            <button
              v-if="filteredLogs[idx + 1]"
              type="button"
              class="btn b2x"
              :class="diffLogIdx === idx ? 'bp' : 'bg'"
              @click.stop="onToggleDiff(idx)"
            >
              {{ t('detail.diff') }}
            </button>
            <button
              type="button"
              class="btn b2x bg"
              :title="t('detail.copy')"
              @click.stop="copyOutput(stripAnsi(l.output_preview || ''))"
              v-html="icons.copy()"
            />
            <a
              v-if="logDownloadUrl(l.result_id, l.log_url)"
              class="btn b2x bg"
              :href="logDownloadUrl(l.result_id, l.log_url)!"
              download
              :title="t('detail.downloadLog')"
              @click.stop
              v-html="icons.download()"
            />
          </div>
        </div>
        <template v-if="expandedLogIdx === idx">
          <div v-if="l.command_content" class="mut p-2 mono t2xs cmd-bar">$ {{ l.command_content }}</div>
          <pre class="term-pre host-pre"><template v-if="stripAnsi(l.output_preview || '')">{{ stripAnsi(l.output_preview || '') }}</template><span v-else class="mut">{{ t('detail.noOutput') }}</span></pre>
        </template>
        <template v-if="diffLogIdx === idx && filteredLogs[idx + 1]">
          <div v-if="getDiff(idx)?.identical" class="mut txs p-2">{{ t('detail.diffIdentical') }}</div>
          <pre v-else class="term-pre host-pre"><template v-for="(ln, li) in getDiff(idx)?.lines ?? []" :key="li"><span :class="`diff-${ln.kind}`">{{ ln.kind === 'add' ? '+ ' : ln.kind === 'del' ? '- ' : '  ' }}{{ ln.text }}</span><template v-if="li < (getDiff(idx)?.lines.length ?? 0) - 1">{{ '\n' }}</template></template></pre>
        </template>
      </div>
    </template>
  </div>
</template>
