<script setup lang="ts">
import { computed } from 'vue';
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
  props.perPageOptions.map((n) => [String(n), `${n} 条/页`]),
);
</script>

<template>
  <div v-if="total > 0 || pages > 1" class="pager mt-3">
    <span class="mut txs">共 {{ total }} 条 · 第 {{ page }}/{{ pages }} 页</span>
    <CustomSelect
      :model-value="String(perPage)"
      :options="ppOptions"
      size="xs"
      extra-class="pp-pick"
      @update:model-value="(v) => emit('update:perPage', Number(v))"
    />
    <button type="button" class="btn bsm bg" :disabled="page <= 1" @click="emit('update:page', Math.max(1, page - 1))">
      上一页
    </button>
    <button
      type="button"
      class="btn bsm bg"
      :disabled="page >= pages"
      @click="emit('update:page', Math.min(pages, page + 1))"
    >
      下一页
    </button>
  </div>
</template>
