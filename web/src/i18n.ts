import { reactive } from 'vue';
import { createI18n } from 'vue-i18n';
import { enUS, zhCN, type MessageKey } from './locales';

export type LocaleMode = 'auto' | 'zh-CN' | 'en-US';
export type ResolvedLocale = 'zh-CN' | 'en-US';

export const LOCALE_STORAGE_KEY = 'cslite_locale';

interface NavigatorLike {
  languages?: readonly string[];
  language?: string;
}

function readLocaleStorage(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(LOCALE_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeLocaleStorage(val: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LOCALE_STORAGE_KEY, val);
  } catch {
    /* ignore */
  }
}

export function parseLocaleMode(raw: string | null | undefined): LocaleMode {
  if (raw === 'zh-CN' || raw === 'en-US' || raw === 'auto') return raw;
  return 'auto';
}

/**
 * Detects browser preferred language.
 * Defaults to 'zh-CN' when window/navigator is absent (SSR/Node tests) or starts with 'zh',
 * otherwise resolves to 'en-US'.
 */
export function detectBrowserLocale(nav?: NavigatorLike | null): ResolvedLocale {
  const target =
    nav !== undefined ? nav : typeof window !== 'undefined' && typeof navigator !== 'undefined' ? navigator : null;
  if (!target) return 'zh-CN';
  const candidates: string[] = [];
  if (Array.isArray(target.languages)) {
    for (const l of target.languages) {
      if (typeof l === 'string' && l.trim()) candidates.push(l.trim().toLowerCase());
    }
  }
  if (typeof target.language === 'string' && target.language.trim()) {
    candidates.push(target.language.trim().toLowerCase());
  }
  if (!candidates.length) return 'zh-CN';
  return candidates[0].startsWith('zh') ? 'zh-CN' : 'en-US';
}

export function resolveLocale(mode: LocaleMode, nav?: NavigatorLike | null): ResolvedLocale {
  if (mode === 'zh-CN' || mode === 'en-US') return mode;
  return detectBrowserLocale(nav);
}

const initialMode = parseLocaleMode(readLocaleStorage());
const initialResolved = resolveLocale(initialMode);

export const i18n = createI18n({
  legacy: false,
  globalInjection: true,
  flatJson: true,
  locale: initialResolved,
  fallbackLocale: 'zh-CN',
  messages: {
    'zh-CN': { ...zhCN },
    'en-US': { ...enUS },
  },
});

export const localeState = reactive<{
  mode: LocaleMode;
  resolved: ResolvedLocale;
}>({
  mode: initialMode,
  resolved: initialResolved,
});

export function applyLocale(mode: LocaleMode, nav?: NavigatorLike | null): ResolvedLocale {
  const clean = parseLocaleMode(mode);
  const resolved = resolveLocale(clean, nav);
  localeState.mode = clean;
  localeState.resolved = resolved;
  i18n.global.locale.value = resolved;
  writeLocaleStorage(clean);
  if (typeof document !== 'undefined') {
    document.documentElement.lang = resolved;
  }
  return resolved;
}

export function toggleLocale(): ResolvedLocale {
  const next: ResolvedLocale = localeState.resolved === 'zh-CN' ? 'en-US' : 'zh-CN';
  return applyLocale(next);
}

export function localeDisplayName(loc: ResolvedLocale): string {
  return loc === 'en-US' ? 'English' : '简体中文';
}

/**
 * Strongly-typed translation helper backed by vue-i18n global composer.
 * Reactive inside Vue templates/computed and directly callable in plain TS modules.
 */
export function t(key: MessageKey, params?: Record<string, string | number>): string {
  // Read localeState.resolved to guarantee Vue reactivity in SSR and non-installed contexts
  void localeState.resolved;
  return params ? String(i18n.global.t(key, params)) : String(i18n.global.t(key));
}
