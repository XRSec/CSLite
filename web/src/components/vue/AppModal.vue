<script setup lang="ts">
import { nextTick, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { t } from '../../i18n';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    wide?: boolean;
  }>(),
  { wide: false },
);

const emit = defineEmits<{ (e: 'close'): void }>();

const panelRef = ref<HTMLElement | null>(null);
let prevFocus: HTMLElement | null = null;
let keyBound = false;

function onKeydown(ev: KeyboardEvent) {
  if (ev.isComposing || ev.keyCode === 229 || !props.open) return;
  const cselPop = document.querySelector('.csel-pop:not(.hidden)');
  if (ev.key === 'Escape' && !cselPop) {
    ev.preventDefault();
    emit('close');
  }
}

function unbindKey() {
  if (keyBound && typeof window !== 'undefined') {
    window.removeEventListener('keydown', onKeydown);
    keyBound = false;
  }
}

watch(
  () => props.open,
  async (val) => {
    if (typeof window === 'undefined') return;
    if (val) {
      prevFocus = document.activeElement as HTMLElement | null;
      if (!keyBound) {
        window.addEventListener('keydown', onKeydown);
        keyBound = true;
      }
      await nextTick();
      const panel = panelRef.value;
      if (panel && !panel.contains(document.activeElement)) {
        const first =
          panel.querySelector<HTMLElement>('.m-bd input:not([type=hidden]):not([disabled]),.m-bd textarea:not([disabled])') ??
          panel;
        first.focus();
      }
    } else {
      unbindKey();
      if (prevFocus && prevFocus.isConnected) prevFocus.focus();
      prevFocus = null;
    }
  },
  { immediate: true },
);

onDeactivated(unbindKey);
onBeforeUnmount(unbindKey);
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="m-bg" @click.self="emit('close')">
      <div ref="panelRef" class="m-pan" :class="{ 'm-wd': wide }" role="dialog" aria-modal="true" tabindex="-1">
        <div class="m-hd">
          <h3 class="m-ttl">{{ title }}</h3>
          <button type="button" class="bic" :aria-label="t('common.close')" @click="emit('close')">×</button>
        </div>
        <div class="m-bd">
          <slot />
        </div>
        <div v-if="$slots.footer" class="m-ft">
          <slot name="footer" />
        </div>
      </div>
    </div>
  </Teleport>
</template>
