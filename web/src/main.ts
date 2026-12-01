import './styles.css';
import { createApp } from 'vue';
import App from './App.vue';
import { initCodeCopyHandler, initCustomSelects, initHoverTips, initIpCopyHandler } from './components/ui';
import { startVueRouter } from './router';
import { applyTheme, initThemeWatcher, state } from './state';

function bootstrap(): void {
  applyTheme(state.theme);
  initThemeWatcher();
  initCustomSelects();
  initIpCopyHandler();
  initCodeCopyHandler();
  initHoverTips();

  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  createApp(App).mount('#app');
  startVueRouter();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
  else bootstrap();
}
