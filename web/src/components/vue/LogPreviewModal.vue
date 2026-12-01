<script setup lang="ts">
import { computed } from 'vue';
import type { AuditLogDTO, CommandLogDTO, DeviceLogDTO } from '../../../../shared/types';
import { t } from '../../i18n';
import { icons } from '../../icons';
import { copyText } from '../../state';
import { clampPercent, formatDate, formatMemory, formatRate, getMemoryPercent, stripAnsi } from '../../utils';
import { commandSourceMeta, logDownloadUrl } from '../badges';
import AppModal from './AppModal.vue';
import StatusBadge from './StatusBadge.vue';

defineOptions({ name: 'LogPreviewModal' });

export type PreviewState =
  | { kind: 'cmd'; log: CommandLogDTO }
  | { kind: 'dev'; log: DeviceLogDTO }
  | { kind: 'aud'; log: AuditLogDTO }
  | null;

const props = defineProps<{
  preview: PreviewState;
  deviceNameMap: Map<string, string>;
}>();

const emit = defineEmits<{
  close: [];
}>();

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

const previewTitle = computed(() => {
  const p = props.preview;
  if (!p) return '';
  if (p.kind === 'cmd') return t('logs.previewCmdTitle', { name: p.log.command_name || p.log.execution_id });
  if (p.kind === 'dev') {
    return t('logs.previewDevTitle', { name: props.deviceNameMap.get(p.log.device_id) || p.log.device_id });
  }
  return t('logs.previewAudTitle', { action: p.log.action });
});

const previewWide = computed(() => props.preview?.kind !== 'aud');

const previewCmdSrc = computed(() => {
  if (props.preview?.kind !== 'cmd') return { label: '', cls: '' };
  return commandSourceMeta(props.preview.log.command_type, props.preview.log.command_name);
});

const previewCmdExit = computed(() => {
  if (props.preview?.kind !== 'cmd') return { cls: 'bd-m', text: 'exit --' };
  return exitCodeInfo(props.preview.log.exit_code, props.preview.log.status);
});

const previewCleanOutput = computed(() => {
  if (props.preview?.kind !== 'cmd') return '';
  return stripAnsi(props.preview.log.output_preview || '');
});

const previewDownloadUrl = computed(() => {
  if (props.preview?.kind !== 'cmd') return null;
  return logDownloadUrl(props.preview.log.result_id, props.preview.log.log_url);
});

const previewDevTelemetry = computed(() => {
  if (props.preview?.kind !== 'dev') return { isMetrics: false, text: '' };
  return formatTelemetrySummary(props.preview.log);
});

const previewDevMetaStr = computed(() => {
  if (props.preview?.kind !== 'dev' || !props.preview.log.metadata) return '';
  return JSON.stringify(props.preview.log.metadata, null, 2);
});

const previewAudText = computed(() => {
  if (props.preview?.kind !== 'aud') return '';
  const l = props.preview.log;
  return `${l.action} (${l.target_id || '—'})\n${l.detail || ''}`;
});

function copyPreviewContent() {
  const p = props.preview;
  if (!p) return;
  if (p.kind === 'cmd') {
    void copyText(previewCleanOutput.value, t('logs.copiedOutput'));
  } else if (p.kind === 'dev') {
    const txt = `${p.log.message}${previewDevMetaStr.value ? `\n\n${previewDevMetaStr.value}` : ''}`;
    void copyText(txt, t('logs.copiedDetail'));
  } else {
    void copyText(previewAudText.value, t('logs.copiedDetail'));
  }
}
</script>

<template>
  <AppModal :open="Boolean(preview)" :title="previewTitle" :wide="previewWide" @close="emit('close')">
    <div v-if="preview?.kind === 'cmd'" class="ssm">
      <div class="row gsm wrap">
        <span class="tag" :class="previewCmdSrc.cls">{{ previewCmdSrc.label }}</span>
        <StatusBadge :status="preview.log.status" />
        <span class="bdg" :class="previewCmdExit.cls">{{ previewCmdExit.text }}</span>
        <span class="mut txs num">{{ formatDate(preview.log.started_at) }}</span>
      </div>
      <div v-if="preview.log.command_content">
        <div class="mut t2xs mb-1">{{ t('logs.previewCmd') }}</div>
        <pre class="code-pre"><code>{{ preview.log.command_content }}</code></pre>
      </div>
      <div>
        <div class="mut t2xs mb-1">{{ t('logs.colOutputPreview') }}</div>
        <pre class="term-pre host-pre"><template v-if="previewCleanOutput">{{ previewCleanOutput }}</template><span v-else class="mut">{{ t('logs.previewEmpty') }}</span></pre>
      </div>
    </div>

    <div v-else-if="preview?.kind === 'dev'" class="ssm">
      <div class="row gsm wrap">
        <span class="tag tag-accent">{{ preview.log.type }}</span>
        <span class="mut txs mono num">{{ formatDate(preview.log.timestamp) }}</span>
      </div>
      <div>
        <div class="mut t2xs mb-1">{{ t('logs.previewSummary') }}</div>
        <pre class="code-pre"><code>{{ preview.log.message }}</code></pre>
      </div>
      <div v-if="previewDevTelemetry.isMetrics">
        <div class="mut t2xs mb-1">{{ t('logs.previewTelemetry') }}</div>
        <div class="mono txs num">{{ previewDevTelemetry.text }}</div>
      </div>
      <div v-if="previewDevMetaStr">
        <div class="mut t2xs mb-1">{{ t('logs.previewMetadata') }}</div>
        <pre class="code-pre"><code>{{ previewDevMetaStr }}</code></pre>
      </div>
    </div>

    <div v-else-if="preview?.kind === 'aud'" class="ssm">
      <div class="row gsm wrap">
        <span class="tag">{{ preview.log.action }}</span>
        <span class="mono txs">{{ preview.log.username || `uid:${preview.log.user_id}` }}</span>
        <span class="mut txs num">{{ formatDate(preview.log.timestamp) }}</span>
      </div>
      <div>
        <div class="mut t2xs mb-1">{{ t('logs.previewTargetDetail') }}</div>
        <pre class="code-pre"><code>{{ previewAudText }}</code></pre>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn bsm bg" @click="copyPreviewContent">
        <span v-html="icons.copy()" />
        {{ preview?.kind === 'cmd' ? t('logs.copyOutput') : preview?.kind === 'aud' ? t('logs.copy') : t('logs.copyDetail') }}
      </button>
      <a
        v-if="preview?.kind === 'cmd' && previewDownloadUrl"
        class="btn bsm ba"
        :href="previewDownloadUrl"
        download
      >
        <span v-html="icons.download()" /> {{ t('logs.downloadFullLog') }}
      </a>
      <button type="button" class="btn bsm bp" @click="emit('close')">{{ t('logs.close') }}</button>
    </template>
  </AppModal>
</template>
