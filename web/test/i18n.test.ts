import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSSRApp, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import TopBar from '../src/components/vue/TopBar.vue';
import { applyLocale, detectBrowserLocale, i18n, localeState, t, toggleLocale } from '../src/i18n';
import { icons } from '../src/icons';
import { enUS, zhCN } from '../src/locales';
import LoginView from '../src/views/LoginView.vue';
import SettingsView from '../src/views/SettingsView.vue';

const WEB_SRC_DIR = path.resolve(__dirname, '../src');

async function renderHtml(comp: Parameters<typeof h>[0], props: Record<string, unknown> = {}): Promise<string> {
  const app = createSSRApp({ render: () => h(comp, props) });
  app.use(i18n);
  return renderToString(app);
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSourceFiles(full));
    else if (entry.isFile() && /\.(ts|vue)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('web bilingual vue-i18n', () => {
  afterEach(() => {
    applyLocale('zh-CN');
  });

  it('detects preferred browser language and falls back to en-US for non-zh locales', () => {
    expect(detectBrowserLocale({ languages: ['zh-CN', 'en-US'] })).toBe('zh-CN');
    expect(detectBrowserLocale({ languages: ['zh-TW'] })).toBe('zh-CN');
    expect(detectBrowserLocale({ languages: ['en-US', 'zh-CN'] })).toBe('en-US');
    expect(detectBrowserLocale({ language: 'ja-JP' })).toBe('en-US');
    expect(detectBrowserLocale(null)).toBe('zh-CN');
  });

  it('toggles between zh-CN and en-US reactively via vue-i18n', () => {
    applyLocale('zh-CN');
    expect(localeState.resolved).toBe('zh-CN');
    expect(i18n.global.locale.value).toBe('zh-CN');
    expect(t('nav.hosts')).toBe('主机管理');

    const next = toggleLocale();
    expect(next).toBe('en-US');
    expect(localeState.resolved).toBe('en-US');
    expect(i18n.global.locale.value).toBe('en-US');
    expect(t('nav.hosts')).toBe('Hosts');

    expect(toggleLocale()).toBe('zh-CN');
  });

  it('keeps zh-CN and en-US locale dictionaries in exact key parity with no leaked CJK in en-US', () => {
    const zhKeys = Object.keys(zhCN).sort();
    const enKeys = Object.keys(enUS).sort();
    expect(enKeys).toEqual(zhKeys);

    const leakedEn = Object.entries(enUS)
      .filter(([k, v]) => k !== 'nav.switchToOtherLang' && /[\u4e00-\u9fff]/.test(v))
      .map(([k, v]) => `${k}: ${v}`);
    expect(leakedEn).toEqual([]);
  });

  it('has zero hardcoded Chinese UI strings outside web/src/locales/', () => {
    const files = collectSourceFiles(WEB_SRC_DIR).filter(
      (f) => !f.includes(`${path.sep}locales${path.sep}`),
    );
    const leaks: string[] = [];
    for (const file of files) {
      const rel = path.relative(WEB_SRC_DIR, file);
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (/^\s*(\/\/|\*|\/\*|<!--)/.test(line)) return;
        if (!/[\u4e00-\u9fff]/.test(line)) return;
        // Allow intentional native language self-names in switcher controls and localeDisplayName
        const stripped = line.replace(/'(简体中文|中文)'/g, '');
        if (/[\u4e00-\u9fff]/.test(stripped)) {
          leaks.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
    expect(leaks).toEqual([]);
  });

  it('renders labeled settings/lang/theme controls and avatar-only user in TopBar', async () => {
    applyLocale('en-US');
    const html = await renderHtml(TopBar, {
      navItems: [
        ['/overview', t('nav.overview'), icons.overview],
        ['/settings', t('nav.settings'), icons.cog],
      ],
    });
    expect(html).toContain('Settings');
    expect(html).toContain('id="topbar-lang-btn"');
    expect(html).toContain('中文');
    expect(html).toContain('id="topbar-theme-btn"');
    expect(html).toContain('CSLite · Hosts');
    expect(html).toContain('Overview');
    expect(html).not.toContain('role-chip');
    expect(html).not.toContain('class="user-name');
  });

  it('renders language toggle on LoginView and language selector in SettingsView', async () => {
    applyLocale('en-US');
    const loginHtml = await renderHtml(LoginView);
    expect(loginHtml).toContain('id="login-lang-btn"');
    expect(loginHtml).toContain('Sign In');

    const settingsHtml = await renderHtml(SettingsView);
    expect(settingsHtml).toContain('id="lang-disp-sel"');
    expect(settingsHtml).toContain('Interface Language');
  });
});
