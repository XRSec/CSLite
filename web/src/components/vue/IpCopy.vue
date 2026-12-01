<script setup lang="ts">
import { computed } from 'vue';
import { t } from '../../i18n';

const props = withDefaults(
  defineProps<{
    ip?: string | null;
    extraClass?: string;
    tipPrefix?: string;
  }>(),
  { ip: '', extraClass: '' },
);

const clean = computed(() => (props.ip ?? '').trim());
const prefix = computed(() => props.tipPrefix ?? t('common.clickToCopy'));
</script>

<template>
  <span v-if="!clean || clean === '—'" class="mut">—</span>
  <button
    v-else
    type="button"
    class="ip-t ip-cp mono"
    :class="extraClass"
    :data-copy-ip="clean"
    :title="`${prefix} ${clean}`"
  >
    {{ clean }}
  </button>
</template>
