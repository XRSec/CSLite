<script setup lang="ts">
import { computed } from 'vue';
import { t } from '../../i18n';
import type { MessageKey } from '../../locales';

const STATUS_KEYS: Record<string, MessageKey> = {
  online: 'status.online',
  offline: 'status.offline',
  busy: 'status.busy',
  completed: 'status.completed',
  ok: 'status.ok',
  running: 'status.running',
  queued: 'status.queued',
  pending: 'status.pending',
  failed: 'status.failed',
  timeout: 'status.timeout',
  paused: 'status.paused',
  cancelled: 'status.cancelled',
};

const props = defineProps<{ status: string; extraText?: string }>();

const info = computed(() => {
  const s = (props.status || 'unknown').toLowerCase();
  let cls = 'bd-m';
  let pulse = false;
  if (s === 'online' || s === 'completed' || s === 'ok') {
    cls = 'bd-ok';
    pulse = s === 'online';
  } else if (s === 'busy' || s === 'running' || s === 'queued' || s === 'pending') {
    cls = 'bd-wn';
    pulse = s === 'running' || s === 'busy';
  } else if (s === 'offline' || s === 'failed' || s === 'timeout') {
    cls = 'bd-er';
  }
  const key = STATUS_KEYS[s];
  const label = key ? t(key) : s;
  return { cls, pulse, label };
});
</script>

<template>
  <span class="bdg" :class="info.cls">
    <span class="dot" :class="{ 'dot-pulse': info.pulse }" />{{ info.label }}{{ extraText ? ` · ${extraText}` : '' }}
  </span>
</template>
