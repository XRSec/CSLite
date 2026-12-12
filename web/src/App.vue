<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, type Component } from 'vue';
import { setUnauthorizedHandler } from './api';
import MobileDrawer from './components/vue/MobileDrawer.vue';
import MobileTabStrip from './components/vue/MobileTabStrip.vue';
import TopBar from './components/vue/TopBar.vue';
import { handleUnauthorized, logoutSession, sessionEpoch } from './composables/useSession';
import { getAdjacentItem, TOP_NAV_ROUTES, useSwipeGesture } from './composables/useSwipeGesture';
import { t } from './i18n';
import { icons } from './icons';
import { navigate, parseHash, routeState } from './router';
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

type TopNavRoute = (typeof TOP_NAV_ROUTES)[number];
const swipeAnimClass = ref<'swipe-from-right' | 'swipe-from-left' | ''>('');
let swipeAnimTimer: ReturnType<typeof setTimeout> | null = null;

function clearSwipeAnimTimer(): void {
  if (swipeAnimTimer !== null) {
    clearTimeout(swipeAnimTimer);
    swipeAnimTimer = null;
  }
}

function triggerSwipeAnim(cls: 'swipe-from-right' | 'swipe-from-left'): void {
  clearSwipeAnimTimer();
  swipeAnimClass.value = cls;
  swipeAnimTimer = setTimeout(() => {
    swipeAnimTimer = null;
    swipeAnimClass.value = '';
  }, 220);
}

function resolveTopNavRoute(path: string): TopNavRoute | null {
  const normalized = path === '/devices' ? '/' : path;
  return (TOP_NAV_ROUTES as readonly string[]).includes(normalized) ? (normalized as TopNavRoute) : null;
}

const { handlers: swipeHandlers } = useSwipeGesture({
  enabled: () =>
    Boolean(routeState.ready && state.user && routeState.path !== '/login' && !state.mobileMenuOpen),
  onSwipeEnd({ direction }) {
    if (!routeState.ready || !state.user || routeState.path === '/login' || state.mobileMenuOpen) {
      return false;
    }
    const currentPath = resolveTopNavRoute(routeState.path);
    if (!currentPath) return false;
    if (currentPath === '/' && direction === 'right') {
      toggleDrawer(true);
      return true;
    }
    const next = getAdjacentItem(TOP_NAV_ROUTES, currentPath, direction);
    if (!next) return false;
    triggerSwipeAnim(direction === 'left' ? 'swipe-from-right' : 'swipe-from-left');
    navigate(next);
    return true;
  },
});

setUnauthorizedHandler(handleUnauthorized);

function onDocKeydown(ev: KeyboardEvent): void {
  if (state.mobileMenuOpen && ev.key === 'Escape' && !ev.isComposing && ev.keyCode !== 229) {
    toggleDrawer(false);
  }
}

let unmounted = false;

watch(
  () => [routeState.ready, routeState.path, state.user?.id] as const,
  ([ready, path, uid]) => {
    if (!ready || path !== '/login' || !uid) return;
    queueMicrotask(() => {
      if (unmounted || !routeState.ready || routeState.path !== '/login' || !state.user) return;
      if (typeof window === 'undefined' || typeof window.location?.hash !== 'string') return;
      const hashPath = parseHash(window.location.hash).path;
      if (!window.location.hash || hashPath === '/login') {
        navigate('/');
      }
    });
  },
  { flush: 'post' },
);

onMounted(() => {
  document.addEventListener('keydown', onDocKeydown);
});

onBeforeUnmount(() => {
  unmounted = true;
  clearSwipeAnimTimer();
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
    <MobileTabStrip />
    <MobileDrawer
      :nav-items="navItems"
      @logout="void logoutSession()"
    />
    <main
      id="view-root"
      class="view-root swipe-stage"
      :class="swipeAnimClass"
      @touchstart.passive="swipeHandlers.onTouchstart"
      @touchmove.passive="swipeHandlers.onTouchmove"
      @touchend="swipeHandlers.onTouchend"
      @touchcancel="swipeHandlers.onTouchcancel"
    >
      <div v-if="!routeState.ready" class="ld-skel">
        <div class="skel-grid">
          <div class="skel-card" />
          <div class="skel-card" />
          <div class="skel-card" />
          <div class="skel-card" />
        </div>
        <div class="skel-bar" style="height: 220px" />
      </div>
      <LoginView v-else-if="isLogin || !state.user" />
      <KeepAlive v-else :key="`ka:${state.user?.id ?? 'anon'}:${sessionEpoch}`" :include="KEEP_ALIVE_VIEWS">
        <component :is="activeView" :key="viewKey" />
      </KeepAlive>
    </main>
  </div>
  <div id="modal-root" />
  <div id="toast-root" class="toast-root" />
</template>
