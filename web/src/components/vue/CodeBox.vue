<script setup lang="ts">
import { ref } from 'vue';
import { icons } from '../../icons';
import { copyText } from '../../state';

const props = withDefaults(
  defineProps<{
    code: string;
    copyLabel?: string;
    title?: string;
  }>(),
  { copyLabel: '命令已复制', title: '复制命令' },
);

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
  void copyText(props.code, props.copyLabel, `code:${props.copyLabel}`);
  copied.value = true;
  setTimeout(() => {
    copied.value = false;
  }, 1100);
}
</script>

<template>
  <div class="code-box" data-vue-codebox @dblclick="doCopy(false)">
    <pre class="code-pre" :title="title" @click="doCopy(true)"><code>{{ code }}</code></pre>
    <button
      type="button"
      class="btn b2x bg code-copy"
      :class="{ 'is-copied': copied }"
      :title="title"
      @click="doCopy(false)"
      v-html="copied ? '✓' : icons.copy()"
    />
  </div>
</template>
