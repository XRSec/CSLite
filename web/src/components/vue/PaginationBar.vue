<script setup lang="ts">
import { computed } from 'vue';
import { t } from '../../i18n';
import CustomSelect from './CustomSelect.vue';

const props = withDefaults(
  defineProps<{
    page: number;
    total: number;
    perPage: number;
    perPageOptions?: number[];
  }>(),
  { perPageOptions: () => [10, 25, 50, 100] },
);

const emit = defineEmits<{
  (e: 'update:page', p: number): void;
  (e: 'update:perPage', pp: number): void;
}>();

const pages = computed(() => Math.max(1, Math.ceil(props.total / Math.max(1, props.perPage))));
const ppOptions = computed<Array<[string, string]>>(() =>
  props.perPageOptions.map((n) => [String(n), t('pager.perPage', { n })]),
);
</script>

<template>
  <div v-if="total > 0 || pages > 1" class="pager mt-3">
    <span class="mut txs">{{ t('pager.summary', { total, page, pages }) }}</span>
    <CustomSelect
      :model-value="String(perPage)"
      :options="ppOptions"
      size="xs"
      extra-class="pp-pick"
      @update:model-value="(v) => emit('update:perPage', Number(v))"
    />
    <button type="button" class="btn bsm bg" :disabled="page <= 1" @click="emit('update:page', Math.max(1, page - 1))">
      {{ t('pager.prev') }}
    </button>
    <button
      type="button"
      class="btn bsm bg"
      :disabled="page >= pages"
      @click="emit('update:page', Math.min(pages, page + 1))"
    >
      {{ t('pager.next') }}
    </button>
  </div>
</template>
