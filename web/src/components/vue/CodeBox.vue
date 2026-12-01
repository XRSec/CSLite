<script setup lang="ts">
import { computed, ref } from 'vue';
import { t } from '../../i18n';
import { icons } from '../../icons';
import { copyText } from '../../state';

const props = defineProps<{
  code: string;
  copyLabel?: string;
  title?: string;
}>();

const resolvedCopyLabel = computed(() => props.copyLabel ?? t('common.cmdCopied'));
const resolvedTitle = computed(() => props.title ?? t('common.copyCmd'));

const copied = ref(false);
let lockUntil = 0;

function doCopy(fromPre = false) {
  if (fromPre) {
    const sel = window.getSelection?.()?.toString() ?? '';
    if (sel && sel.length < props.code.length) return;
  }
  const now = Date.now();
  if (now < lockUntil) return;
  lockUntil = now + 450;
  void copyText(props.code, resolvedCopyLabel.value, `code:${resolvedCopyLabel.value}`);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 1100);
}
</script>

<template>
  <div class="code-box" data-vue-codebox @dblclick="doCopy(false)">
    <pre class="code-pre" :title="resolvedTitle" @click="doCopy(true)"><code>{{ code }}</code></pre>
    <button
      type="button"
      class="btn b2x bg code-copy"
      :class="{ 'is-copied': copied }"
      :title="resolvedTitle"
      @click="doCopy(false)"
      v-html="copied ? '✓' : icons.copy()"
    />
  </div>
</template>
