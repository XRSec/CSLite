<script setup lang="ts">
import { computed } from 'vue';

const STATUS_LABELS: Record<string, string> = {
  online: '在线',
  offline: '当前已离线',
  busy: '执行中',
  completed: '已完成',
  ok: '正常',
  running: '运行中',
  queued: '排队中',
  pending: '等待中',
  failed: '失败',
  timeout: '超时',
  paused: '已暂停',
  cancelled: '已取消',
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
  const label = STATUS_LABELS[s] ?? s;
  return { cls, pulse, label };
});
</script>

<template>
  <span class="bdg" :class="info.cls">
    <span class="dot" :class="{ 'dot-pulse': info.pulse }" />{{ info.label }}{{ extraText ? ` · ${extraText}` : '' }}
  </span>
</template>
