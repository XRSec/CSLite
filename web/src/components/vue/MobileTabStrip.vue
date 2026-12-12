<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { TOP_NAV_ROUTES } from '../../composables/useSwipeGesture';
import { t } from '../../i18n';
import { navigate, routeState } from '../../router';

const ROUTE_LABEL_KEYS: Record<(typeof TOP_NAV_ROUTES)[number], string> = {
  '/': 'nav.hosts',
  '/overview': 'nav.overview',
  '/console': 'nav.console',
  '/groups': 'nav.groups',
  '/commands': 'nav.commands',
  '/logs': 'nav.logs',
  '/settings': 'nav.settings',
};

const stripRef = ref<HTMLElement | null>(null);

const navItems = computed(() =>
  TOP_NAV_ROUTES.map((path) => ({
    path,
    label: t(ROUTE_LABEL_KEYS[path]),
  })),
);

function isActive(path: string): boolean {
  if (path === '/') {
    return (
      routeState.path === '/' ||
      routeState.path === '/devices' ||
      routeState.path.startsWith('/devices/')
    );
  }
  return routeState.path === path || routeState.path.startsWith(`${path}/`);
}

watch(
  () => routeState.path,
  async () => {
    await nextTick();
    if (typeof stripRef.value?.querySelector !== 'function') return;
    const activeEl = stripRef.value.querySelector('.mob-tab.on') as HTMLElement | null;
    if (typeof activeEl?.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
  },
  { immediate: true },
);
</script>

<template>
  <nav ref="stripRef" class="mob-tabs" role="tablist" :aria-label="t('nav.topbarAria')" data-swipe-ignore="true">
    <a
      v-for="item in navItems"
      :key="item.path"
      :href="`#${item.path}`"
      class="mob-tab"
      :class="{ on: isActive(item.path) }"
      role="tab"
      :aria-selected="isActive(item.path)"
      @click.prevent="navigate(item.path)"
    >
      {{ item.label }}
    </a>
  </nav>
</template>
