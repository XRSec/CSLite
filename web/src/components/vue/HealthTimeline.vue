<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { HealthBucketStatus, HealthHistoryBucketDTO } from '../../../../shared/types';

const BUCKET_LABELS: Record<HealthBucketStatus, string> = {
  ok: '正常',
  warn: '波动',
  err: '离线',
  empty: '无记录',
};

const props = withDefaults(
  defineProps<{
    buckets: HealthHistoryBucketDTO[];
    fleet?: boolean;
    leftAxis: string;
    centerAxis: string;
    rightAxis: string;
    label?: string;
  }>(),
  { fleet: false, label: '健康状态时间轴' },
);

const wrapRef = ref<HTMLElement | null>(null);
const stripRef = ref<HTMLElement | null>(null);
const tipRef = ref<HTMLElement | null>(null);
const cap = ref(48);
const tipText = ref('');
const tipLeft = ref(0);
let ro: ResizeObserver | null = null;

function recalc() {
  const el = stripRef.value;
  if (!el) return;
  const availW = el.clientWidth || el.parentElement?.clientWidth || 0;
  cap.value = availW > 0 ? Math.max(12, Math.floor((availW + 5) / 15)) : 48;
}

const hideBefore = computed(() => Math.max(0, props.buckets.length - cap.value));
const visibleLeftAxis = computed(() => props.buckets[hideBefore.value]?.label ?? props.leftAxis);

function tipFor(b: HealthHistoryBucketDTO): string {
  const pctTxt = b.uptime_pct === null ? '无样本' : `可用率 ${b.uptime_pct.toFixed(1)}%`;
  const fleetTxt = props.fleet && b.total_devices > 0 ? ` · ${b.online_devices}/${b.total_devices} 在线` : '';
  const hbTxt = b.expected > 0 ? ` · ${b.samples}/${b.expected} 心跳` : '';
  return `${b.label} · ${BUCKET_LABELS[b.status]} · ${pctTxt}${fleetTxt}${hbTxt}`;
}

function showFor(ev: Event) {
  const dot = (ev.target as Element | null)?.closest<HTMLElement>('[data-up-tip]');
  const text = dot?.getAttribute('data-up-tip') || '';
  if (!text || !wrapRef.value || !dot) {
    tipText.value = '';
    return;
  }
  tipText.value = text;
  void nextTick(() => {
    if (!wrapRef.value || !tipRef.value) return;
    const rect = wrapRef.value.getBoundingClientRect();
    const dRect = dot.getBoundingClientRect();
    const cx = dRect.left + dRect.width / 2 - rect.left;
    const half = Math.ceil((tipRef.value.offsetWidth || 160) / 2) + 6;
    const minX = Math.min(half, rect.width / 2);
    tipLeft.value = Math.round(Math.max(minX, Math.min(rect.width - minX, cx)));
  });
}

function hide() {
  tipText.value = '';
}

onMounted(() => {
  void nextTick(recalc);
  if (typeof ResizeObserver !== 'undefined' && wrapRef.value) {
    ro = new ResizeObserver(() => requestAnimationFrame(recalc));
    ro.observe(wrapRef.value);
  }
});

onActivated(() => void nextTick(recalc));

watch(() => props.buckets.length, () => void nextTick(recalc));

onBeforeUnmount(() => ro?.disconnect());
</script>

<template>
  <div
    ref="wrapRef"
    class="up-wrap"
    @mousemove="showFor"
    @focusin="showFor"
    @mouseleave="hide"
    @focusout="hide"
  >
    <div ref="stripRef" class="up-strip up-lg" role="img" :aria-label="label">
      <i
        v-for="(b, idx) in buckets"
        :key="b.start || idx"
        class="up-dot"
        :class="[`up-${b.status}`, { hidden: idx < hideBefore }]"
        tabindex="0"
        :data-up-tip="tipFor(b)"
        :title="tipFor(b)"
      />
    </div>
    <div ref="tipRef" class="chart-tip up-tip" :class="{ hidden: !tipText }" :style="{ left: `${tipLeft}px` }">
      {{ tipText }}
    </div>
    <div class="rb t2xs mut mt-1">
      <span>{{ visibleLeftAxis }}</span>
      <span>{{ centerAxis }}</span>
      <span>{{ rightAxis }}</span>
    </div>
  </div>
</template>
