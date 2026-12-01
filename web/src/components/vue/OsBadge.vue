<script setup lang="ts">
import { computed } from 'vue';
import { icons } from '../../icons';
import { platformMeta } from '../../utils';

const props = withDefaults(
  defineProps<{
    platform?: string | null;
    size?: 'sm' | 'md';
  }>(),
  { platform: '', size: 'md' },
);

const meta = computed(() => platformMeta(props.platform));
</script>

<template>
  <span
    class="os-badge"
    :class="[`os-${meta.key}`, { 'os-sm': size === 'sm' }]"
    :title="meta.label"
    v-html="icons.platform(meta.key)"
  />
</template>
