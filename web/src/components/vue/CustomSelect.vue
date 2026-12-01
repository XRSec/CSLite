<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onDeactivated, ref } from 'vue';
import { icons } from '../../icons';

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: Array<[string, string]>;
    id?: string;
    size?: 'sm' | 'xs' | 'full';
    extraClass?: string;
  }>(),
  { id: '', size: 'sm', extraClass: '' },
);

const emit = defineEmits<{ (e: 'update:modelValue', v: string): void; (e: 'change', v: string): void }>();

const open = ref(false);
const focIdx = ref(-1);
const btnRef = ref<HTMLButtonElement | null>(null);
const popRef = ref<HTMLDivElement | null>(null);
const popStyle = ref<Record<string, string>>({});

const activeLabel = computed(
  () => props.options.find(([v]) => v === props.modelValue)?.[1] ?? props.options[0]?.[1] ?? '',
);
const wrapCls = computed(() => (props.size === 'xs' ? 'csel-xs' : props.size === 'sm' ? 'csel-sm' : 'csel-full'));
const btnCls = computed(() => {
  const base = props.size === 'xs' ? 'input ixs' : props.size === 'sm' ? 'input ism' : 'input';
  return props.extraClass ? `${base} ${props.extraClass} csel-btn` : `${base} csel-btn`;
});

function close(restoreFocus = false) {
  if (!open.value) return;
  open.value = false;
  focIdx.value = -1;
  removeListeners();
  if (restoreFocus) btnRef.value?.focus();
}

function selectIndex(idx: number, restoreFocus = true) {
  const opt = props.options[idx];
  if (!opt) return close(restoreFocus);
  emit('update:modelValue', opt[0]);
  emit('change', opt[0]);
  close(restoreFocus);
}

function positionPop() {
  const b = btnRef.value;
  const p = popRef.value;
  if (!b || !p) return;
  const rect = b.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const minW = Math.max(Math.round(rect.width), 140);
  const popW = Math.min(Math.max(p.offsetWidth || minW, minW), Math.min(360, vw - 16));
  const popH = Math.min(p.offsetHeight || 220, 260);
  const left = Math.max(8, Math.min(vw - popW - 8, rect.left));
  const spaceBelow = vh - rect.bottom - 8;
  const spaceAbove = rect.top - 8;
  const placeAbove = spaceBelow < popH && spaceAbove > spaceBelow;
  const top = placeAbove ? Math.max(8, rect.top - Math.min(popH, spaceAbove) - 6) : Math.min(vh - 48, rect.bottom + 6);
  popStyle.value = {
    minWidth: `${minW}px`,
    maxWidth: `${Math.min(360, vw - 16)}px`,
    left: `${Math.round(left)}px`,
    top: `${Math.round(top)}px`,
    maxHeight: `${Math.max(120, Math.min(260, placeAbove ? spaceAbove - 6 : spaceBelow - 4))}px`,
  };
}

function onDocClick(ev: MouseEvent) {
  const t = ev.target as Node | null;
  if (popRef.value?.contains(t) || btnRef.value?.contains(t)) return;
  close(false);
}

function onDocKey(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229 || !open.value) return;
  const len = props.options.length;
  if (!len) return;
  if (ev.key === 'Escape') {
    ev.preventDefault();
    ev.stopPropagation();
    close(true);
  } else if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    focIdx.value = (focIdx.value + 1 + len) % len;
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    focIdx.value = (focIdx.value - 1 + len) % len;
  } else if (ev.key === 'Enter' || ev.key === ' ') {
    ev.preventDefault();
    if (focIdx.value >= 0) selectIndex(focIdx.value, true);
    else close(true);
  } else if (ev.key === 'Tab') {
    close(false);
  }
}

function onDocScroll(ev: Event) {
  if (!open.value) return;
  const t = ev.target as Node | null;
  if (t && popRef.value?.contains(t)) return;
  close(false);
}

function addListeners() {
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onDocKey, true);
  window.addEventListener('resize', positionPop);
  window.addEventListener('scroll', onDocScroll, true);
}

function removeListeners() {
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('keydown', onDocKey, true);
  window.removeEventListener('resize', positionPop);
  window.removeEventListener('scroll', onDocScroll, true);
}

async function openPop(startLast = false) {
  open.value = true;
  const curIdx = props.options.findIndex(([v]) => v === props.modelValue);
  focIdx.value = startLast ? props.options.length - 1 : Math.max(0, curIdx);
  addListeners();
  await nextTick();
  positionPop();
}

function toggle() {
  if (open.value) close(false);
  else void openPop(false);
}

function onBtnKeydown(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229) return;
  if (!open.value && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(ev.key)) {
    ev.preventDefault();
    void openPop(ev.key === 'ArrowUp');
  }
}

onDeactivated(() => close(false));
onBeforeUnmount(() => close(false));
</script>

<template>
  <div class="csel" :class="wrapCls">
    <button
      :id="id || undefined"
      ref="btnRef"
      type="button"
      :class="btnCls"
      aria-haspopup="listbox"
      :aria-expanded="open ? 'true' : 'false'"
      @click="toggle"
      @keydown="onBtnKeydown"
    >
      <span class="csel-lbl truncate">{{ activeLabel }}</span>
      <span class="csel-ico" v-html="icons.chevronDown()" />
    </button>
    <Teleport to="body">
      <div v-if="open" ref="popRef" class="csel-pop" role="listbox" :style="popStyle">
        <button
          v-for="([v, lbl], idx) in options"
          :key="v"
          type="button"
          class="csel-opt"
          :class="{ active: v === modelValue, 'is-foc': idx === focIdx }"
          role="option"
          :aria-selected="v === modelValue ? 'true' : 'false'"
          @click.stop="selectIndex(idx, true)"
        >
          <span class="truncate">{{ lbl }}</span>
          <span v-if="v === modelValue" class="csel-chk">✓</span>
        </button>
      </div>
    </Teleport>
  </div>
</template>
