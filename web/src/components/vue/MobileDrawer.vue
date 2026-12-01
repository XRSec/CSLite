<script setup lang="ts">
import { computed } from 'vue';
import { localeState, t, toggleLocale } from '../../i18n';
import { icons } from '../../icons';
import { navigate, routeState } from '../../router';
import { closeHostTab, state, themeLabel, toggleTheme } from '../../state';
import OsBadge from './OsBadge.vue';

const props = defineProps<{
  navItems: Array<[string, string, () => string]>;
}>();

const emit = defineEmits<{ (e: 'logout'): void }>();

const allLinks = computed<Array<[string, string, () => string]>>(() => [
  ['/', t('nav.hosts'), icons.devices],
  ...props.navItems,
]);
const activeDeviceId = computed(() =>
  routeState.path.startsWith('/devices/') ? decodeURIComponent(routeState.path.slice(9)) : '',
);
const themeIconSvg = computed(() =>
  state.theme === 'light' ? icons.sun() : state.theme === 'system' ? icons.monitor() : icons.moon(),
);

function isNavActive(navPath: string): boolean {
  if (navPath === '/') return routeState.path === '/' || routeState.path === '/devices';
  return routeState.path === navPath || routeState.path.startsWith(`${navPath}/`);
}

function closeDrawer() {
  state.mobileMenuOpen = false;
}

function openHost(id: string) {
  closeDrawer();
  navigate(`/devices/${encodeURIComponent(id)}`);
}

function closeTab(id: string) {
  const wasActive = activeDeviceId.value === id;
  closeHostTab(id);
  if (wasActive) navigate('/');
}
</script>

<template>
  <div class="d-bg" @click="closeDrawer" />
  <aside class="mob-drawer">
    <div class="mob-hd">
      <div class="row gxs">
        <span v-html="icons.brand()" />
        <strong>CSLite</strong>
      </div>
      <button type="button" class="bic" @click="closeDrawer">×</button>
    </div>
    <div v-if="state.user" class="mob-user">
      <div class="user-av">{{ state.user.username.slice(0, 2).toUpperCase() }}</div>
      <span class="user-name truncate">{{ state.user.username }}</span>
    </div>
    <nav class="mob-nav">
      <a
        v-for="[p, lbl, ic] in allLinks"
        :key="p"
        :href="`#${p}`"
        class="tnav-link"
        :class="{ active: isNavActive(p) }"
        @click="closeDrawer"
      >
        <span v-html="ic()" />
        <span>{{ lbl }}</span>
      </a>
    </nav>
    <div class="mob-tabs-wrap">
      <div class="mut t2xs mb-1">{{ t('nav.openHosts') }}</div>
      <div class="mob-host-tabs">
        <template v-if="state.hostTabs.length">
          <div
            v-for="tItem in state.hostTabs"
            :key="tItem.id"
            class="htab"
            :class="{ active: activeDeviceId === tItem.id }"
            @click="openHost(tItem.id)"
          >
            <OsBadge :platform="tItem.platform" size="sm" />
            <span
              class="dot"
              :class="tItem.status === 'online' ? 'dot-ok dot-pulse' : tItem.status === 'busy' ? 'dot-warn' : 'dot-err'"
            />
            <span class="htab-name truncate">{{ tItem.name }}</span>
            <button type="button" class="htab-x" :aria-label="t('nav.closeTab', { name: tItem.name })" @click.stop="closeTab(tItem.id)">×</button>
          </div>
        </template>
        <span v-else class="mut t2xs">{{ t('nav.noOpenHosts') }}</span>
      </div>
    </div>
    <div class="mob-foot">
      <button
        type="button"
        class="btn bsm bg"
        :title="t('nav.switchToOtherLang')"
        :aria-label="t('nav.switchLang')"
        @click="toggleLocale()"
      >
        <span v-html="icons.globe()" />
        <span>{{ localeState.resolved === 'en-US' ? '中文' : 'EN' }}</span>
      </button>
      <button type="button" class="btn bsm bg flex-1" @click="toggleTheme()">
        <span v-html="themeIconSvg" />
        <span>{{ themeLabel(state.theme) }}</span>
      </button>
      <button type="button" class="btn bsm be" @click="emit('logout')">
        <span v-html="icons.logout()" /> {{ t('nav.signOut') }}
      </button>
    </div>
  </aside>
</template>
