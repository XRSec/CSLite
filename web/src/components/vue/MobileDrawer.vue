<script setup lang="ts">
import { computed } from 'vue';
import { UserRole } from '../../../../shared/types';
import { icons } from '../../icons';
import { navigate, routeState } from '../../router';
import { closeHostTab, state, themeLabel, toggleTheme } from '../../state';
import OsBadge from './OsBadge.vue';

const props = defineProps<{
  navItems: Array<[string, string, () => string]>;
}>();

const emit = defineEmits<{ (e: 'logout'): void }>();

const allLinks = computed<Array<[string, string, () => string]>>(() => [
  ['/', '主机管理', icons.devices],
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
      <span class="role-chip">{{ state.user.role === UserRole.ADMIN ? '管理员' : '成员' }}</span>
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
      <div class="mut t2xs mb-1">已打开主机</div>
      <div class="mob-host-tabs">
        <template v-if="state.hostTabs.length">
          <div
            v-for="t in state.hostTabs"
            :key="t.id"
            class="htab"
            :class="{ active: activeDeviceId === t.id }"
            @click="openHost(t.id)"
          >
            <OsBadge :platform="t.platform" size="sm" />
            <span
              class="dot"
              :class="t.status === 'online' ? 'dot-ok dot-pulse' : t.status === 'busy' ? 'dot-warn' : 'dot-err'"
            />
            <span class="htab-name truncate">{{ t.name }}</span>
            <button type="button" class="htab-x" :aria-label="`关闭 ${t.name}`" @click.stop="closeTab(t.id)">×</button>
          </div>
        </template>
        <span v-else class="mut t2xs">暂无已打开的主机</span>
      </div>
    </div>
    <div class="mob-foot">
      <button type="button" class="btn bsm bg flex-1" @click="toggleTheme()">
        <span v-html="themeIconSvg" />
        <span>{{ themeLabel(state.theme) }}</span>
      </button>
      <button type="button" class="btn bsm be" @click="emit('logout')">
        <span v-html="icons.logout()" /> 退出
      </button>
    </div>
  </aside>
</template>
