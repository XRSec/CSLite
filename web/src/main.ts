import './styles.css';
import { createApp } from 'vue';
import App from './App.vue';
import { initCodeCopyHandler, initCustomSelects, initHoverTips, initIpCopyHandler } from './components/ui';
import { startVueRouter } from './router';
import { applyLocale, i18n, localeState } from './i18n';
import { applyTheme, initThemeWatcher, state } from './state';

function bootstrap(): void {
  applyTheme(state.theme);
  applyLocale(localeState.mode);
  initThemeWatcher();
  initCustomSelects();
  initIpCopyHandler();
  initCodeCopyHandler();
  initHoverTips();

  const appRoot = document.getElementById('app');
  if (!appRoot) return;

  createApp(App).use(i18n).mount('#app');
  startVueRouter();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootstrap);
  else bootstrap();
}
