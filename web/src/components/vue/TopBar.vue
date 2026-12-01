<script setup lang="ts">
import { computed } from 'vue';
import { localeState, t, toggleLocale } from '../../i18n';
import { icons } from '../../icons';
import { navigate, routeState } from '../../router';
import { closeHostTab, state, themeLabel, toggleTheme } from '../../state';
import OsBadge from './OsBadge.vue';

defineProps<{
  navItems: Array<[string, string, () => string]>;
}>();

const emit = defineEmits<{
  (e: 'logout'): void;
  (e: 'toggleDrawer'): void;
}>();

const activeDeviceId = computed(() =>
  routeState.path.startsWith('/devices/') ? decodeURIComponent(routeState.path.slice(9)) : '',
);
const homeActive = computed(() => routeState.path === '/' || routeState.path === '/devices');
const themeIconSvg = computed(() =>
  state.theme === 'light' ? icons.sun() : state.theme === 'system' ? icons.monitor() : icons.moon(),
);

function isNavActive(navPath: string): boolean {
  return navPath === '/' ? homeActive.value : routeState.path === navPath || routeState.path.startsWith(`${navPath}/`);
}

function handleCloseTab(id: string) {
  const wasActive = activeDeviceId.value === id;
  closeHostTab(id);
  if (wasActive) navigate('/');
}
</script>

<template>
  <header id="topbar" class="topbar" :aria-label="t('nav.topbarAria')">
    <div class="tb-left">
      <button type="button" class="bic tb-mob-btn" :aria-label="t('nav.menuAria')" @click="emit('toggleDrawer')" v-html="icons.menu()" />
      <a href="#/" class="brand-pill" :class="{ active: homeActive }">
        <span v-html="icons.brand()" />
        <span>{{ t('nav.brandHosts') }}</span>
      </a>
      <div class="host-tabs" role="tablist">
        <div
          v-for="tItem in state.hostTabs"
          :key="tItem.id"
          class="htab"
          :class="{ active: activeDeviceId === tItem.id }"
          role="tab"
          :aria-selected="activeDeviceId === tItem.id ? 'true' : 'false'"
          :title="tItem.name"
          @click="navigate(`/devices/${encodeURIComponent(tItem.id)}`)"
        >
          <OsBadge :platform="tItem.platform" size="sm" />
          <span
            class="dot"
            :class="tItem.status === 'online' ? 'dot-ok dot-pulse' : tItem.status === 'busy' ? 'dot-warn' : 'dot-err'"
          />
          <span class="htab-name truncate">{{ tItem.name }}</span>
          <button
            type="button"
            class="htab-x"
            :aria-label="t('nav.closeTab', { name: tItem.name })"
            @click.stop="handleCloseTab(tItem.id)"
          >
            ×
          </button>
        </div>
      </div>
    </div>

    <div class="tb-right">
      <nav class="top-nav">
        <a
          v-for="[p, lbl, ic] in navItems"
          :key="p"
          :href="`#${p}`"
          class="tnav-link"
          :class="{ active: isNavActive(p) }"
        >
          <span v-html="ic()" />
          <span>{{ lbl }}</span>
        </a>
      </nav>
      <button
        id="topbar-lang-btn"
        type="button"
        class="theme-pill"
        :title="t('nav.switchToOtherLang')"
        :aria-label="t('nav.switchLang')"
        @click="toggleLocale()"
      >
        <span v-html="icons.globe()" />
        <span>{{ localeState.resolved === 'en-US' ? '中文' : 'EN' }}</span>
      </button>
      <button
        id="topbar-theme-btn"
        type="button"
        class="theme-pill"
        :title="t('nav.switchTheme')"
        @click="toggleTheme()"
      >
        <span v-html="themeIconSvg" />
        <span>{{ themeLabel(state.theme) }}</span>
      </button>
      <div
        v-if="state.user"
        class="user-av"
        :title="state.user.username"
        :aria-label="state.user.username"
      >
        {{ state.user.username.slice(0, 2).toUpperCase() }}
      </div>
      <button id="btn-logout" type="button" class="bic ter" :title="t('nav.signOut')" @click="emit('logout')" v-html="icons.logout()" />
    </div>
  </header>
</template>
