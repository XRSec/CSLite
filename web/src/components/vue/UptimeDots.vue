<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { t } from '../../i18n';
import type { MessageKey } from '../../locales';
import type { PollSlotState } from '../badges';

const SLOT_KEYS: Record<PollSlotState, MessageKey> = {
  ok: 'health.slotOk',
  warn: 'health.slotWarn',
  err: 'health.slotErr',
  empty: 'health.slotEmpty',
};

const props = withDefaults(
  defineProps<{
    slots: PollSlotState[];
    lg?: boolean;
    label?: string;
    windowSec?: number;
    labels?: string[];
    adaptive?: boolean;
    dotWidth?: number;
    gap?: number;
    minDots?: number;
    defCap?: number;
  }>(),
  { lg: false, windowSec: 60, adaptive: true },
);

const ariaLabel = computed(() => props.label ?? t('health.pollAria'));

const stripRef = ref<HTMLElement | null>(null);
const cap = ref(props.defCap ?? (props.lg ? 48 : 24));
let ro: ResizeObserver | null = null;

function recalc() {
  const el = stripRef.value;
  if (!el || !props.adaptive) {
    cap.value = props.slots.length;
    return;
  }
  const dotW = props.dotWidth ?? (props.lg ? 10 : 8);
  const gap = props.gap ?? (props.lg ? 5 : 4);
  const minDots = props.minDots ?? (props.lg ? 12 : 8);
  const defCap = props.defCap ?? (props.lg ? 48 : 24);
  const availW = el.clientWidth || el.parentElement?.clientWidth || 0;
  cap.value = availW > 0 ? Math.max(minDots, Math.floor((availW + gap) / (dotW + gap))) : defCap;
}

const hideBefore = computed(() => (props.adaptive ? Math.max(0, props.slots.length - cap.value) : 0));

function tipFor(idx: number, s: PollSlotState): string {
  const winSec = Math.max(5, Number(props.windowSec) || 60);
  const ago = props.slots.length - 1 - idx;
  const sec = ago * winSec;
  const customLbl = props.labels?.[idx];
  const when = customLbl || (ago === 0 ? t('health.recentWindow') : sec >= 60 ? t('health.approxMinAgo', { n: Math.round(sec / 60) }) : t('health.approxSecAgo', { n: sec }));
  return `${when} · ${t(SLOT_KEYS[s])}`;
}

onMounted(() => {
  void nextTick(recalc);
  if (typeof ResizeObserver !== 'undefined' && stripRef.value) {
    ro = new ResizeObserver(() => requestAnimationFrame(recalc));
    ro.observe(stripRef.value);
  }
});

onActivated(() => void nextTick(recalc));

watch(() => props.slots.length, () => void nextTick(recalc));

onBeforeUnmount(() => ro?.disconnect());
</script>

<template>
  <div ref="stripRef" class="up-strip" :class="{ 'up-lg': lg }" role="img" :aria-label="ariaLabel">
    <i
      v-for="(s, idx) in slots"
      :key="idx"
      class="up-dot"
      :class="[`up-${s}`, { hidden: idx < hideBefore }]"
      :title="tipFor(idx, s)"
    />
  </div>
</template>
