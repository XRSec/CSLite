<script setup lang="ts">
import { computed } from 'vue';
import { UserRole } from '../../../../shared/types';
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
  <header id="topbar" class="topbar" aria-label="顶部导航">
    <div class="tb-left">
      <button type="button" class="bic tb-mob-btn" aria-label="菜单" @click="emit('toggleDrawer')" v-html="icons.menu()" />
      <a href="#/" class="brand-pill" :class="{ active: homeActive }">
        <span v-html="icons.brand()" />
        <span>CSLite · 主机管理</span>
      </a>
      <div class="host-tabs" role="tablist">
        <div
          v-for="t in state.hostTabs"
          :key="t.id"
          class="htab"
          :class="{ active: activeDeviceId === t.id }"
          role="tab"
          :aria-selected="activeDeviceId === t.id ? 'true' : 'false'"
          :title="t.name"
          @click="navigate(`/devices/${encodeURIComponent(t.id)}`)"
        >
          <OsBadge :platform="t.platform" size="sm" />
          <span
            class="dot"
            :class="t.status === 'online' ? 'dot-ok dot-pulse' : t.status === 'busy' ? 'dot-warn' : 'dot-err'"
          />
          <span class="htab-name truncate">{{ t.name }}</span>
          <button
            type="button"
            class="htab-x"
            :aria-label="`关闭 ${t.name}`"
            @click.stop="handleCloseTab(t.id)"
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
      <button type="button" class="theme-pill" title="切换主题" @click="toggleTheme()">
        <span v-html="themeIconSvg" />
        <span>{{ themeLabel(state.theme) }}</span>
      </button>
      <div v-if="state.user" class="user-pill">
        <div class="user-av">{{ state.user.username.slice(0, 2).toUpperCase() }}</div>
        <span class="user-name truncate">{{ state.user.username }}</span>
        <span class="role-chip">{{ state.user.role === UserRole.ADMIN ? '管理员' : '成员' }}</span>
      </div>
      <button type="button" class="bic ter" title="退出" @click="emit('logout')" v-html="icons.logout()" />
    </div>
  </header>
</template>
