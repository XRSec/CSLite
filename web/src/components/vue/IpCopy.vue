<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    ip?: string | null;
    extraClass?: string;
    tipPrefix?: string;
  }>(),
  { ip: '', extraClass: '', tipPrefix: '点击或双击复制' },
);

const clean = computed(() => (props.ip ?? '').trim());
</script>

<template>
  <span v-if="!clean || clean === '—'" class="mut">—</span>
  <button
    v-else
    type="button"
    class="ip-t ip-cp mono"
    :class="extraClass"
    :data-copy-ip="clean"
    :title="`${tipPrefix} ${clean}`"
  >
    {{ clean }}
  </button>
</template>
