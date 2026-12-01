<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, type Component } from 'vue';
import { setUnauthorizedHandler } from './api';
import MobileDrawer from './components/vue/MobileDrawer.vue';
import TopBar from './components/vue/TopBar.vue';
import { handleUnauthorized, logoutSession, sessionEpoch } from './composables/useSession';
import { t } from './i18n';
import { icons } from './icons';
import { routeState } from './router';
import { state } from './state';
import CommandsView from './views/CommandsView.vue';
import ConsoleView from './views/ConsoleView.vue';
import DashboardView from './views/DashboardView.vue';
import DeviceDetailView from './views/DeviceDetailView.vue';
import DevicesView from './views/DevicesView.vue';
import GroupsView from './views/GroupsView.vue';
import LoginView from './views/LoginView.vue';
import LogsView from './views/LogsView.vue';
import SettingsView from './views/SettingsView.vue';

const navItems = computed<Array<[string, string, () => string]>>(() => [
  ['/overview', t('nav.overview'), icons.overview],
  ['/console', t('nav.console'), icons.console],
  ['/groups', t('nav.groups'), icons.groups],
  ['/commands', t('nav.commands'), icons.commands],
  ['/logs', t('nav.logs'), icons.logs],
  ['/settings', t('nav.settings'), icons.cog],
]);

const KEEP_ALIVE_VIEWS = [
  'DashboardView',
  'DevicesView',
  'GroupsView',
  'CommandsView',
  'LogsView',
  'SettingsView',
  'ConsoleView',
];

const isLogin = computed(() => routeState.path === '/login');
const isDeviceDetail = computed(() => routeState.path.startsWith('/devices/'));
const isAuthOnly = computed(() => isLogin.value || !state.user || !routeState.ready);

const activeView = computed<Component>(() => {
  const path = routeState.path;
  if (path === '/login' || !state.user) return LoginView;
  if (path === '/overview') return DashboardView;
  if (path === '/devices') return DevicesView;
  if (path.startsWith('/devices/')) return DeviceDetailView;
  if (path === '/console') return ConsoleView;
  if (path === '/groups') return GroupsView;
  if (path === '/commands') return CommandsView;
  if (path === '/logs') return LogsView;
  if (path === '/settings') return SettingsView;
  return DevicesView;
});

const viewKey = computed(() =>
  isDeviceDetail.value ? `detail:${routeState.params.id ?? ''}` : undefined,
);

function toggleDrawer(open: boolean): void {
  state.mobileMenuOpen = open;
}

setUnauthorizedHandler(handleUnauthorized);

function onDocKeydown(ev: KeyboardEvent): void {
  if (state.mobileMenuOpen && ev.key === 'Escape' && !ev.isComposing && ev.keyCode !== 229) {
    toggleDrawer(false);
  }
}

onMounted(() => {
  document.addEventListener('keydown', onDocKeydown);
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocKeydown);
});
</script>

<template>
  <div
    id="shell"
    class="shell"
    :class="{
      'auth-only': isAuthOnly,
      'drawer-open': state.mobileMenuOpen,
    }"
  >
    <TopBar
      :nav-items="navItems"
      @logout="void logoutSession()"
      @toggle-drawer="toggleDrawer(!state.mobileMenuOpen)"
    />
    <MobileDrawer
      :nav-items="navItems"
      @logout="void logoutSession()"
    />
    <main id="view-root" class="view-root">
      <div v-if="!routeState.ready" class="ld-skel">
        <div class="skel-grid">
          <div class="skel-card" />
          <div class="skel-card" />
          <div class="skel-card" />
          <div class="skel-card" />
        </div>
        <div class="skel-bar" style="height: 220px" />
      </div>
      <KeepAlive v-else :key="`ka:${state.user?.id ?? 'anon'}:${sessionEpoch}`" :include="KEEP_ALIVE_VIEWS">
        <component :is="activeView" :key="viewKey" />
      </KeepAlive>
    </main>
  </div>
  <div id="modal-root" />
  <div id="toast-root" class="toast-root" />
</template>
