<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { HealthBucketStatus, HealthHistoryBucketDTO } from '../../../../shared/types';
import { t } from '../../i18n';
import type { MessageKey } from '../../locales';

const BUCKET_KEYS: Record<HealthBucketStatus, MessageKey> = {
  ok: 'health.bucketOk',
  warn: 'health.bucketWarn',
  err: 'health.bucketErr',
  empty: 'health.bucketEmpty',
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
  { fleet: false },
);

const ariaLabel = computed(() => props.label ?? t('health.timelineAria'));

const wrapRef = ref<HTMLElement | null>(null);
const stripRef = ref<HTMLElement | null>(null);
const tipRef = ref<HTMLElement | null>(null);
const cap = ref(48);
const tipText = ref('');
const tipLeft = ref(0);
let ro: ResizeObserver | null = null;
let activeDot: HTMLElement | null = null;

function recalc() {
  const el = stripRef.value;
  if (!el) return;
  const availW = el.clientWidth || el.parentElement?.clientWidth || 0;
  cap.value = availW > 0 ? Math.max(12, Math.floor((availW + 5) / 15)) : 48;
}

const hideBefore = computed(() => Math.max(0, props.buckets.length - cap.value));
const visibleLeftAxis = computed(() => props.buckets[hideBefore.value]?.label ?? props.leftAxis);

function tipFor(b: HealthHistoryBucketDTO): string {
  const pctTxt = b.uptime_pct === null ? t('health.noSamples') : t('health.uptimePct', { pct: b.uptime_pct.toFixed(1) });
  const fleetTxt = props.fleet && b.total_devices > 0 ? ` · ${t('health.onlineRatio', { online: b.online_devices, total: b.total_devices })}` : '';
  const hbTxt = b.expected > 0 ? ` · ${t('health.hbRatio', { samples: b.samples, expected: b.expected })}` : '';
  return `${b.label} · ${t(BUCKET_KEYS[b.status])} · ${pctTxt}${fleetTxt}${hbTxt}`;
}

function showFor(ev: Event, toggleIfSame = false) {
  const dot = (ev.target as { closest?: (sel: string) => HTMLElement | null } | null)?.closest?.('[data-up-tip]') ?? null;
  const text = dot?.getAttribute?.('data-up-tip') || '';
  if (!text || !wrapRef.value || !dot) {
    hide();
    return;
  }
  if (toggleIfSame && activeDot === dot && tipText.value) {
    hide();
    return;
  }
  activeDot = dot;
  tipText.value = text;
  void nextTick(() => {
    if (
      !wrapRef.value ||
      !tipRef.value ||
      typeof wrapRef.value.getBoundingClientRect !== 'function' ||
      typeof dot.getBoundingClientRect !== 'function'
    ) {
      return;
    }
    const rect = wrapRef.value.getBoundingClientRect();
    const dRect = dot.getBoundingClientRect();
    const cx = dRect.left + dRect.width / 2 - rect.left;
    const half = Math.ceil((tipRef.value.offsetWidth || 160) / 2) + 6;
    const minX = Math.min(half, rect.width / 2);
    tipLeft.value = Math.round(Math.max(minX, Math.min(rect.width - minX, cx)));
  });
}

function onPointerDown(ev: PointerEvent) {
  showFor(ev, ev.pointerType !== 'mouse');
}

function hide() {
  tipText.value = '';
  activeDot = null;
}

function onDocPointerDown(ev: Event) {
  if (!tipText.value || !wrapRef.value) return;
  const target = ev.target;
  if (
    typeof Node !== 'undefined' &&
    target instanceof Node &&
    typeof wrapRef.value.contains === 'function' &&
    wrapRef.value.contains(target)
  ) {
    return;
  }
  hide();
}

onMounted(() => {
  void nextTick(recalc);
  if (typeof ResizeObserver !== 'undefined' && wrapRef.value) {
    ro = new ResizeObserver(() => requestAnimationFrame(recalc));
    ro.observe(wrapRef.value);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', onDocPointerDown, { passive: true });
  }
});

onActivated(() => void nextTick(recalc));

watch(() => props.buckets.length, () => void nextTick(recalc));

onBeforeUnmount(() => {
  ro?.disconnect();
  if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
    document.removeEventListener('pointerdown', onDocPointerDown);
  }
});
</script>

<template>
  <div
    ref="wrapRef"
    class="up-wrap"
    @mousemove="showFor"
    @pointerdown.passive="onPointerDown"
    @focusin="showFor"
    @mouseleave="hide"
    @focusout="hide"
  >
    <div ref="stripRef" class="up-strip up-lg" role="img" :aria-label="ariaLabel">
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
