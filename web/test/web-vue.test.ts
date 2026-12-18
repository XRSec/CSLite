import fs from 'node:fs';
import { transformSync } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as VueRuntime from 'vue';
import { createRenderer, createSSRApp, h, nextTick, ref, ssrContextKey, type Component } from 'vue';
import { compileScript, compileTemplate, parse as parseSfc } from 'vue/compiler-sfc';
import { renderToString } from 'vue/server-renderer';
import { ErrorCode, type ExecutionDeviceResultDTO, type SystemInfoDTO, type UserDTO } from '../../shared/types';
import { ApiError, api, setUnauthorizedHandler, type FleetSyncResult } from '../src/api';
import App from '../src/App.vue';
import AppModal from '../src/components/vue/AppModal.vue';
import CodeBox from '../src/components/vue/CodeBox.vue';
import CustomSelect from '../src/components/vue/CustomSelect.vue';
import DeviceDetailPanels from '../src/components/vue/DeviceDetailPanels.vue';
import DeviceMetricsPanel from '../src/components/vue/DeviceMetricsPanel.vue';
import DeviceRow from '../src/components/vue/DeviceRow.vue';
import HealthTimeline from '../src/components/vue/HealthTimeline.vue';
import IpCopy from '../src/components/vue/IpCopy.vue';
import LogPreviewModal from '../src/components/vue/LogPreviewModal.vue';
import MobileDrawer from '../src/components/vue/MobileDrawer.vue';
import MobileTabStrip from '../src/components/vue/MobileTabStrip.vue';
import OsBadge from '../src/components/vue/OsBadge.vue';
import PaginationBar from '../src/components/vue/PaginationBar.vue';
import SettingsModals from '../src/components/vue/SettingsModals.vue';
import StatusBadge from '../src/components/vue/StatusBadge.vue';
import TopBar from '../src/components/vue/TopBar.vue';
import UptimeDots from '../src/components/vue/UptimeDots.vue';
import {
  invalidateQueryPrefix,
  resetQueryMemoryCache,
  useCachedQuery,
} from '../src/composables/useCachedQuery';
import { isTerminalExecStatus, useCommandPoller } from '../src/composables/useCommandPoller';
import {
  fleetDevices,
  fleetGroups,
  hydrateFleetFromCache,
  refreshFleet,
  resetFleetState,
} from '../src/composables/useFleet';
import {
  beginSession,
  ensureAuth,
  handleUnauthorized,
  logoutSession,
  onSessionMismatch,
  resetSessionState,
  sessionEpoch,
} from '../src/composables/useSession';
import {
  activeTimeZone,
  ensureSystemInfo,
  pollSchedule,
  resetSystemInfoState,
  systemInfo,
} from '../src/composables/useSystemInfo';
import {
  clearFleetCache,
  clearUserPrefs,
  loadCachedSystemInfo,
  loadFleetSnapshot,
  loadUserPref,
  loadViewCache,
  mergeFleetSnapshot,
  saveCachedSystemInfo,
  saveCachedUser,
  saveUserPref,
  saveViewCache,
} from '../src/lib/fleet-cache';
import { parseHash, routeState, startVueRouter } from '../src/router';
import { openHostTab, setTimezonePref, state } from '../src/state';
import CommandsView from '../src/views/CommandsView.vue';
import ConsoleView from '../src/views/ConsoleView.vue';
import DashboardView from '../src/views/DashboardView.vue';
import DeviceDetailView from '../src/views/DeviceDetailView.vue';
import DevicesView from '../src/views/DevicesView.vue';
import GroupsView from '../src/views/GroupsView.vue';
import LoginView from '../src/views/LoginView.vue';
import LogsView from '../src/views/LogsView.vue';
import SettingsView from '../src/views/SettingsView.vue';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonOkResponse<T>(data: T): Response {
  return new Response(JSON.stringify({ code: ErrorCode.OK, message: 'ok', data }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

function makeUser(id: number, username: string, email: string, role: 0 | 1 = 1): UserDTO {
  return { id, username, email, role, created_at: '2026-11-30T00:00:00Z' };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

async function renderComponent(comp: Parameters<typeof h>[0], props: Record<string, unknown> = {}): Promise<string> {
  const app = createSSRApp({ render: () => h(comp, props) });
  return renderToString(app);
}

interface TestNode {
  nodeType: number;
  textContent: string;
  parentNode: TestElement | null;
}

class TestElement implements TestNode {
  nodeType = 1;
  tag: string;
  id = '';
  className = '';
  value = '';
  innerHTML = '';
  textContent = '';
  disabled = false;
  type = '';
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  children: TestNode[] = [];
  parentNode: TestElement | null = null;
  listeners = new Map<string, Set<(ev?: unknown) => void>>();
  _assign?: (val: unknown) => void;
  private static readonly leafFallback = { addEventListener() {}, removeEventListener() {} };

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
  }

  get isConnected(): boolean {
    let cur: TestElement | null = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur.tag === 'body' || cur.tag === 'root';
  }

  get lastChild(): TestNode | typeof TestElement.leafFallback {
    return this.children[this.children.length - 1] ?? TestElement.leafFallback;
  }

  classList = {
    add: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.add(cls);
      this.className = Array.from(set).join(' ');
    },
    remove: (cls: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.delete(cls);
      this.className = Array.from(set).join(' ');
    },
    contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
  };

  addEventListener(type: string, fn: (ev?: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev?: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: {
    type: string;
    target?: unknown;
    bubbles?: boolean;
    preventDefault?: () => void;
    stopPropagation?: () => void;
    [key: string]: unknown;
  }): void {
    let stopped = false;
    const origStop = ev.stopPropagation;
    const event = {
      preventDefault() {},
      target: this,
      currentTarget: this as TestElement | null,
      ...ev,
      stopPropagation() {
        stopped = true;
        origStop?.();
      },
    };
    let cur: TestElement | null = this;
    while (cur && !stopped) {
      event.currentTarget = cur;
      for (const fn of Array.from(cur.listeners.get(ev.type) ?? [])) {
        fn(event);
      }
      if (ev.bubbles !== true) break;
      cur = cur.parentNode;
    }
  }

  setAttribute(k: string, v: string): void {
    const val = String(v);
    if (k === 'id') this.id = val;
    else if (k === 'class') this.className = val;
    else if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
      this.dataset[camel] = val;
    }
    this.attrs.set(k, val);
  }

  getAttribute(k: string): string | null {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attrs.get(k) ?? null;
  }

  removeAttribute(k: string): void {
    if (k === 'id') this.id = '';
    else if (k === 'class') this.className = '';
    this.attrs.delete(k);
  }

  appendChild(child: TestNode): TestNode {
    if (child.parentNode) {
      const idx = child.parentNode.children.indexOf(child);
      if (idx >= 0) child.parentNode.children.splice(idx, 1);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }

  focus(): void {}

  contains(other: unknown): boolean {
    let cur = other as TestNode | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  find(pred: (el: TestElement) => boolean): TestElement | null {
    if (pred(this)) return this;
    for (const child of this.children) {
      if (child instanceof TestElement) {
        const hit = child.find(pred);
        if (hit) return hit;
      }
    }
    return null;
  }

  findById(id: string): TestElement | null {
    return this.find((el) => el.id === id);
  }

  querySelector(sel: string): TestElement | null {
    if (sel.startsWith('#')) return this.findById(sel.slice(1));
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      return this.find((el) => el.classList.contains(cls));
    }
    return this.find((el) => el.tag === sel.toLowerCase());
  }

  querySelectorAll(sel: string): TestElement[] {
    const out: TestElement[] = [];
    const pred = (el: TestElement): boolean => {
      if (sel.startsWith('#')) return el.id === sel.slice(1);
      if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
      return el.tag === sel.toLowerCase();
    };
    const walk = (node: TestElement) => {
      if (pred(node)) out.push(node);
      for (const child of node.children) {
        if (child instanceof TestElement) walk(child);
      }
    };
    walk(this);
    return out;
  }

  collectText(): string {
    const parts: string[] = [];
    if (this.innerHTML) parts.push(this.innerHTML);
    if (this.textContent) parts.push(this.textContent);
    for (const child of this.children) {
      if (child instanceof TestElement) parts.push(child.collectText());
      else if (child.textContent) parts.push(child.textContent);
    }
    return parts.join(' ');
  }
}

function addListenerValue(el: TestElement, event: string, val: unknown): void {
  if (typeof val === 'function') {
    el.addEventListener(event, val as (ev?: unknown) => void);
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'function') el.addEventListener(event, item as (ev?: unknown) => void);
    }
  }
}

function removeListenerValue(el: TestElement, event: string, val: unknown): void {
  if (typeof val === 'function') {
    el.removeEventListener(event, val as (ev?: unknown) => void);
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'function') el.removeEventListener(event, item as (ev?: unknown) => void);
    }
  }
}

const liveRenderer = createRenderer<TestNode, TestElement>({
  createElement: (type) => new TestElement(type),
  createText: (text) => ({ nodeType: 3, textContent: text, parentNode: null }),
  createComment: (text) => ({ nodeType: 8, textContent: text, parentNode: null }),
  setText: (node, text) => {
    node.textContent = text;
  },
  setElementText: (el, text) => {
    el.children = [];
    el.textContent = text;
  },
  insert: (child, parent, anchor) => {
    if (child.parentNode) {
      const prevIdx = child.parentNode.children.indexOf(child);
      if (prevIdx >= 0) child.parentNode.children.splice(prevIdx, 1);
    }
    child.parentNode = parent;
    if (anchor) {
      const idx = parent.children.indexOf(anchor);
      if (idx >= 0) {
        parent.children.splice(idx, 0, child);
        return;
      }
    }
    parent.children.push(child);
  },
  remove: (child) => {
    if (!child.parentNode) return;
    const idx = child.parentNode.children.indexOf(child);
    if (idx >= 0) child.parentNode.children.splice(idx, 1);
    child.parentNode = null;
  },
  insertStaticContent: (content, parent, anchor) => {
    const el = new TestElement('static');
    el.innerHTML = content;
    el.parentNode = parent;
    if (anchor) {
      const idx = parent.children.indexOf(anchor);
      if (idx >= 0) {
        parent.children.splice(idx, 0, el);
        return [el, el];
      }
    }
    parent.children.push(el);
    return [el, el];
  },
  parentNode: (node) => node.parentNode,
  nextSibling: (node) => {
    const p = node.parentNode;
    if (!p) return null;
    const idx = p.children.indexOf(node);
    return idx >= 0 && idx + 1 < p.children.length ? p.children[idx + 1] : null;
  },
  patchProp: (el, key, prevValue, nextValue) => {
    if (key.startsWith('on') && key.length > 2) {
      const event = key.slice(2).replace(/(?:Once|Passive|Capture)+$/, '').toLowerCase();
      removeListenerValue(el, event, prevValue);
      addListenerValue(el, event, nextValue);
      return;
    }
    if (key === 'class') {
      el.className = typeof nextValue === 'string' ? nextValue : '';
    } else if (key === 'id') {
      el.id = nextValue == null ? '' : String(nextValue);
    } else if (key === 'value') {
      el.value = nextValue == null ? '' : String(nextValue);
    } else if (key === 'disabled') {
      el.disabled = Boolean(nextValue);
    } else if (key === 'innerHTML') {
      el.innerHTML = nextValue == null ? '' : String(nextValue);
    } else if (key === 'style') {
      el.style = nextValue && typeof nextValue === 'object' ? { ...(nextValue as Record<string, string>) } : {};
    } else if (nextValue == null || nextValue === false) {
      el.removeAttribute(key);
    } else {
      el.setAttribute(key, String(nextValue));
    }
  },
});

function setupLiveBrowserEnv(initialHash = '#/login') {
  const body = new TestElement('body');
  const root = new TestElement('root');
  body.appendChild(root);

  const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const testDoc = {
    body,
    activeElement: null,
    getElementById: (id: string) => body.findById(id),
    createElement: (tag: string) => new TestElement(tag),
    querySelector: (sel: string) => body.querySelector(sel),
    addEventListener: (type: string, fn: (ev?: unknown) => void) => {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
      docListeners.get(type)?.delete(fn);
    },
  };

  let currentHash = initialHash;
  const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
  const dispatchEvent = vi.fn((ev: Event) => {
    for (const fn of Array.from(winListeners.get(ev.type) ?? [])) {
      fn(ev);
    }
    return true;
  });

  const location = {
    host: 'cslite.test',
    get hash() {
      return currentHash;
    },
    set hash(next: string) {
      const normalized = next.startsWith('#') ? next : `#${next}`;
      if (normalized === currentHash) return;
      currentHash = normalized;
      setTimeout(() => {
        for (const fn of Array.from(winListeners.get('hashchange') ?? [])) {
          fn(new Event('hashchange'));
        }
      }, 0);
    },
  };

  const winStub = {
    innerWidth: 1280,
    getSelection: () => ({ toString: () => '' }),
    location,
    dispatchEvent,
    addEventListener: (type: string, fn: (ev?: unknown) => void) => {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
      winListeners.get(type)?.delete(fn);
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
    clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
  };

  vi.stubGlobal('localStorage', createMemoryStorage());
  vi.stubGlobal('sessionStorage', createMemoryStorage());
  vi.stubGlobal('document', testDoc);
  vi.stubGlobal('window', winStub);
  vi.stubGlobal('HashChangeEvent', class FakeHashChangeEvent extends Event {});

  return { root, body, winStub, dispatchEvent };
}

function setInputValue(input: TestElement | null, val: string): void {
  expect(input).not.toBeNull();
  input!.value = val;
  if (input!._assign) input!._assign(val);
  input!.dispatchEvent({ type: 'input', target: input! });
}

type RenderableSfc = Component & { __file?: string; render?: (...args: unknown[]) => unknown };

function attachClientRenders(comps: RenderableSfc[]): () => void {
  const patched: RenderableSfc[] = [];
  for (const comp of comps) {
    if (comp.render || !comp.__file) continue;
    const src = fs.readFileSync(comp.__file, 'utf8');
    const { descriptor } = parseSfc(src, { filename: comp.__file });
    if (!descriptor.template) continue;
    const id = comp.__file;
    const script = descriptor.script || descriptor.scriptSetup ? compileScript(descriptor, { id }) : null;
    const tpl = compileTemplate({
      source: descriptor.template.content,
      filename: comp.__file,
      id,
      compilerOptions: { expressionPlugins: ['typescript'], bindingMetadata: script?.bindings },
      ssr: false,
    });
    const tsBody = tpl.code
      .replace(/import\s*\{([^}]+)\}\s*from\s*["']vue["']\s*;?/g, (_m, imports: string) => {
        const destructured = imports
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((item) => item.replace(/\s+as\s+/g, ': '))
          .join(', ');
        return `const { ${destructured} } = Vue;`;
      })
      .replace(/export\s+function\s+render\s*\(/, 'return function render(');
    const jsBody = transformSync(tsBody, { loader: 'ts' }).code;
    comp.render = new Function('Vue', jsBody)(VueRuntime) as (...args: unknown[]) => unknown;
    patched.push(comp);
  }
  return () => {
    for (const comp of patched) {
      delete comp.render;
    }
  };
}

function mountLiveApp() {
  const restoreRenders = attachClientRenders([
    App,
    TopBar,
    MobileTabStrip,
    MobileDrawer,
    OsBadge,
    LoginView,
    CodeBox,
    DevicesView,
    DashboardView,
    ConsoleView,
    GroupsView,
    CommandsView,
    LogsView,
    LogPreviewModal,
    SettingsView,
    SettingsModals,
    DeviceDetailView,
    DeviceDetailPanels,
    DeviceMetricsPanel,
    AppModal,
    CustomSelect,
    DeviceRow,
    StatusBadge,
    IpCopy,
    UptimeDots,
    HealthTimeline,
    PaginationBar,
  ] as RenderableSfc[]);
  const app = liveRenderer.createApp(App);
  app.provide(ssrContextKey, { modules: new Set() });
  return {
    app,
    teardown: () => {
      app.unmount();
      restoreRenders();
    },
  };
}

describe('Vue 3 components, composables, and router/api', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setUnauthorizedHandler(() => {});
    resetSessionState();
    resetQueryMemoryCache();
    resetSystemInfoState();
    resetFleetState();
    clearFleetCache();
    clearUserPrefs();
    setTimezonePref('server');
    state.mobileMenuOpen = false;
    routeState.path = '/';
    routeState.query = new URLSearchParams();
    routeState.params = {};
    routeState.ready = false;
    routeState.seq = 0;
  });

  it('renders StatusBadge, IpCopy, CodeBox, CustomSelect, UptimeDots, and PaginationBar with XSS escaping', async () => {
    const badgeHtml = await renderComponent(StatusBadge, { status: 'online', extraText: '<script>1</script>' });
    expect(badgeHtml).toContain('bd-ok');
    expect(badgeHtml).toContain('在线');
    expect(badgeHtml).toContain('&lt;script&gt;1&lt;/script&gt;');
    expect(badgeHtml).not.toContain('<script>1</script>');

    const ipHtml = await renderComponent(IpCopy, { ip: '10.0.0.1' });
    expect(ipHtml).toContain('data-copy-ip="10.0.0.1"');
    expect(ipHtml).toContain('ip-cp');

    const codeHtml = await renderComponent(CodeBox, { code: 'curl https://cs.xrsec.fun/i | sh' });
    expect(codeHtml).toContain('class="code-pre"');
    expect(codeHtml).toContain('code-copy');
    expect(codeHtml).toContain('curl https://cs.xrsec.fun/i | sh');

    const selHtml = await renderComponent(CustomSelect, {
      modelValue: 'cron',
      options: [['all', '全部'], ['cron', '定时']],
      size: 'sm',
    });
    expect(selHtml).toContain('csel-btn');
    expect(selHtml).toContain('定时');

    const dotsHtml = await renderComponent(UptimeDots, {
      slots: ['ok', 'warn', 'err'],
      dotWidth: 6,
      gap: 3,
      defCap: 16,
    });
    expect(dotsHtml).toContain('up-ok');
    expect(dotsHtml).toContain('up-warn');
    expect(dotsHtml).toContain('up-err');

    const pagerHtml = await renderComponent(PaginationBar, { page: 2, total: 55, perPage: 25 });
    expect(pagerHtml).toContain('共 55 条');
    expect(pagerHtml).toContain('第 2/3 页');
  });

  it('renders LoginView, App shell, HealthTimeline, DeviceRow, and all 8 authenticated views SSR HTML cleanly', async () => {
    const loginHtml = await renderComponent(LoginView);
    expect(loginHtml).toContain('CSLite');
    expect(loginHtml).toContain('账号登录');
    expect(loginHtml).toContain('授权码');
    expect(loginHtml).toContain('登录控制台');

    const tlHtml = await renderComponent(HealthTimeline, {
      buckets: [
        {
          start: '2026-11-30T00:00:00Z',
          end: '2026-11-30T01:00:00Z',
          label: '08:00',
          status: 'ok',
          uptime_pct: 100,
          online_devices: 1,
          healthy_devices: 1,
          total_devices: 1,
          samples: 10,
          expected: 10,
        },
      ],
      fleet: true,
      leftAxis: '08:00',
      centerAxis: '15m/格',
      rightAxis: '当前',
    });
    expect(tlHtml).toContain('up-ok');
    expect(tlHtml).toContain('08:00 · 正常');

    const sampleDev = {
      id: 'dev_ssr',
      owner_id: 1,
      name: 'ssr-router',
      platform: 'openwrt',
      status: 'online' as const,
      last_seen: '2026-11-30T10:00:00Z',
      ip_address: '192.168.1.1',
    };
    const rowHtml = await renderComponent(DeviceRow, {
      device: sampleDev,
      nowMs: Date.parse('2026-11-30T10:00:30Z'),
      sched: { pollInterval: 60, heartbeatInterval: 300 },
      hasSystemInfo: true,
      showIp: true,
      showGroups: true,
      showMetrics: true,
      selected: false,
      expanded: true,
      groupName: (gid?: string | null) => gid ?? '',
    });
    expect(rowHtml).toContain('ssr-router');
    expect(rowHtml).toContain('192.168.1.1');

    state.user = { id: 1, username: 'admin', email: 'alice@test.local', role: 1, created_at: '2026-11-30T00:00:00Z' };
    fleetDevices.value = [sampleDev];
    for (const [view, marker] of [
      [App, 'id="shell"'],
      [DashboardView, '集群总览'],
      [DevicesView, '绑定主机'],
      [DeviceDetailView, '缺少主机 ID'],
      [ConsoleView, '批量执行'],
      [GroupsView, '主机分组'],
      [CommandsView, '定时任务'],
      [LogsView, '日志中心'],
      [SettingsView, '系统设置'],
    ] as const) {
      const html = await renderComponent(view);
      expect(html).toContain(marker);
    }
  });

  it('parses hash routes and query parameters cleanly', () => {
    const r = parseHash('#/devices/dev%2F1?tab=terminal&probe=1');
    expect(r.path).toBe('/devices/dev%2F1');
    expect(r.query.get('tab')).toBe('terminal');
    expect(r.query.get('probe')).toBe('1');
    expect(parseHash('#/logs/').path).toBe('/logs');
    expect(parseHash('').path).toBe('/');
  });

  it('isolates useFleet cache and ignores stale in-flight responses across session reset/account switch', async () => {
    clearFleetCache();
    resetFleetState();
    state.user = { id: 1, username: 'alice', email: 'alice@test.local', role: 1, created_at: '2026-11-30T00:00:00Z' };
    mergeFleetSnapshot(1, {
      total: 1,
      page: 1,
      per_page: 200,
      devices: [{ id: 'dev_a', owner_id: 1, name: 'alice-host', platform: 'linux', status: 'online', last_seen: '' }],
      server_time: '2026-11-30T10:00:00Z',
    });

    expect(hydrateFleetFromCache()).toBe(true);
    expect(fleetDevices.value.map((d) => d.id)).toEqual(['dev_a']);

    let resolveFetch!: (v: FleetSyncResult) => void;
    vi.spyOn(api, 'fetchFleet').mockImplementation(
      () =>
        new Promise<FleetSyncResult>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const pending = refreshFleet();
    // User logs out / switches to user 2 before user 1's request finishes
    state.user = { id: 2, username: 'bob', email: 'bob@test.local', role: 0, created_at: '2026-11-30T00:00:00Z' };
    resetFleetState();
    expect(hydrateFleetFromCache()).toBe(false);
    expect(fleetDevices.value).toEqual([]);
    expect(fleetGroups.value).toEqual([]);

    resolveFetch({
      devices: [{ id: 'dev_a', owner_id: 1, name: 'alice-host', platform: 'linux', status: 'online', last_seen: '' }],
      groups: [],
      total: 1,
      incremental: false,
      changedIds: ['dev_a'],
      structureChanged: true,
      groupsChanged: false,
    });
    await pending;
    // Stale response must NOT pollute user 2's reactive fleet state
    expect(fleetDevices.value).toEqual([]);
  });

  it('invokes unauthorized handler on 401 and wraps ApiError', async () => {
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 40100, message: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    await expect(api.getMe()).rejects.toBeInstanceOf(ApiError);
    expect(onUnauth).toHaveBeenCalledTimes(1);
    setUnauthorizedHandler(() => {});
  });

  it('useSession deduplicates cold-auth /api/auth/me, wipes caches on warm user mismatch, and handles 401 idempotently', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const bob = makeUser(2, 'bob', 'bob@test.local', 0);

    // a1) Cold-auth single-flight deduplication
    const coldDeferred = createDeferred<Response>();
    const fetchMock = vi.fn((_input: string | URL | Request) => coldDeferred.promise);
    vi.stubGlobal('fetch', fetchMock);

    const p1 = ensureAuth();
    const p2 = ensureAuth();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/auth/me');

    coldDeferred.resolve(jsonOkResponse(alice));
    const [u1, u2] = await Promise.all([p1, p2]);
    expect(u1).toEqual(alice);
    expect(u2).toEqual(alice);
    expect(state.user).toEqual(alice);

    // a2) Warm-auth user mismatch wipes old session caches and updates sessionEpoch
    resetSessionState();
    clearFleetCache();

    const localStore = createMemoryStorage();
    vi.stubGlobal('localStorage', localStore);

    saveCachedUser(alice);
    saveViewCache(1, 'logs:terminal:::25', { total: 2, logs: [{ result_id: 'r1' }] });
    mergeFleetSnapshot(1, {
      total: 1,
      page: 1,
      per_page: 200,
      devices: [{ id: 'dev_1', owner_id: 1, name: 'alice-box', platform: 'linux', status: 'online', last_seen: '' }],
      server_time: '2026-11-30T10:00:00Z',
    });
    saveCachedSystemInfo(
      {
        version: '1.3.0',
        runtime: 'node',
        db_dialect: 'sqlite',
        allow_registration: false,
        heartbeat_interval: 300,
        poll_interval: 60,
        timezone: 'Asia/Shanghai',
        server_time: '2026-11-30T10:00:00Z',
      },
      1,
    );

    const mismatchFetch = vi.fn().mockResolvedValue(jsonOkResponse(bob));
    vi.stubGlobal('fetch', mismatchFetch);

    const listenerSpy = vi.fn();
    const optionSpy = vi.fn();
    const unsubMismatch = onSessionMismatch(listenerSpy);

    const epochBeforeWarm = sessionEpoch.value;
    const warmResult = await ensureAuth({ onUserMismatch: optionSpy });
    expect(warmResult).toEqual(alice);
    const epochDuringWarm = sessionEpoch.value;
    expect(epochDuringWarm).toBeGreaterThan(epochBeforeWarm);

    await flushMicrotasks(6);
    unsubMismatch();

    expect(mismatchFetch).toHaveBeenCalledTimes(1);
    expect(state.user).toEqual(bob);
    expect(sessionEpoch.value).toBeGreaterThan(epochDuringWarm);
    expect(loadViewCache(1, 'logs:terminal:::25')).toBeNull();
    expect(loadFleetSnapshot(1).devices).toEqual([]);
    expect(loadCachedSystemInfo(1)).toBeNull();
    expect(listenerSpy).toHaveBeenCalledTimes(1);
    expect(listenerSpy).toHaveBeenCalledWith(bob, alice);
    expect(optionSpy).toHaveBeenCalledTimes(1);
    expect(optionSpy).toHaveBeenCalledWith(bob, alice);

    // a3) Idempotent 401 handleUnauthorized()
    const dispatchEvent = vi.fn();
    const windowStub = {
      location: { hash: '#/dashboard' },
      dispatchEvent,
    };
    vi.stubGlobal('window', windowStub);
    vi.stubGlobal('HashChangeEvent', class FakeHashChangeEvent extends Event {});

    const epochBeforeUnauth = sessionEpoch.value;
    handleUnauthorized();
    const epochAfterFirstUnauth = sessionEpoch.value;

    expect(state.user).toBeNull();
    expect(epochAfterFirstUnauth).toBeGreaterThan(epochBeforeUnauth);
    expect(windowStub.location.hash).toBe('#/login');
    expect(dispatchEvent).not.toHaveBeenCalled();

    // Second 401 while already logged out & on #/login must be a complete no-op
    handleUnauthorized();
    expect(sessionEpoch.value).toBe(epochAfterFirstUnauth);
    expect(windowStub.location.hash).toBe('#/login');
    expect(dispatchEvent).not.toHaveBeenCalled();

    // Also verify non-login hash while unauthenticated navigates once and stays idempotent
    windowStub.location.hash = '#/devices';
    handleUnauthorized();
    const epochAfterGuestRedirect = sessionEpoch.value;
    expect(epochAfterGuestRedirect).toBeGreaterThan(epochAfterFirstUnauth);
    expect(windowStub.location.hash).toBe('#/login');

    handleUnauthorized();
    expect(sessionEpoch.value).toBe(epochAfterGuestRedirect);
    expect(dispatchEvent).not.toHaveBeenCalled();
  });

  it('useCachedQuery hydrates SWR cache synchronously, deduplicates in-flight fetches, preserves errors, and respects invalidation + sessionEpoch', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const bob = makeUser(2, 'bob', 'bob@test.local', 0);

    // b1) Synchronous SWR hydration from user-scoped bag
    state.user = alice;
    saveViewCache(1, 'logs:page:1', { total: 2, items: ['a', 'b'] });

    const swrDeferred = createDeferred<{ total: number; items: string[] }>();
    const swrFetcher = vi.fn(() => swrDeferred.promise);
    const swrQuery = useCachedQuery({
      key: () => 'logs:page:1',
      bag: 'view',
      fetcher: swrFetcher,
    });

    // Hydrated synchronously before fetcher resolves
    expect(swrQuery.data.value).toEqual({ total: 2, items: ['a', 'b'] });
    expect(swrQuery.loading.value).toBe(false);
    expect(swrQuery.validating.value).toBe(true);
    expect(swrFetcher).toHaveBeenCalledTimes(1);

    swrDeferred.resolve({ total: 3, items: ['a', 'b', 'c'] });
    await flushMicrotasks();
    expect(swrQuery.data.value).toEqual({ total: 3, items: ['a', 'b', 'c'] });
    expect(swrQuery.validating.value).toBe(false);

    // User 2 must not hydrate user 1's view bag
    state.user = bob;
    const bobDeferred = createDeferred<{ total: number; items: string[] }>();
    const bobQuery = useCachedQuery({
      key: () => 'logs:page:1',
      bag: 'view',
      fetcher: () => bobDeferred.promise,
    });
    expect(bobQuery.data.value).toBeUndefined();
    expect(bobQuery.loading.value).toBe(true);
    bobDeferred.resolve({ total: 0, items: [] });
    await flushMicrotasks();

    // b2) In-flight deduplication across two consumers with same key
    state.user = alice;
    const sharedDeferred = createDeferred<{ count: number }>();
    const fetcher1 = vi.fn(() => sharedDeferred.promise);
    const fetcher2 = vi.fn(() => sharedDeferred.promise);

    const c1 = useCachedQuery({ key: () => 'shared:metrics', bag: 'memory', fetcher: fetcher1 });
    const c2 = useCachedQuery({ key: () => 'shared:metrics', bag: 'memory', fetcher: fetcher2 });

    expect(fetcher1).toHaveBeenCalledTimes(1);
    expect(fetcher2).toHaveBeenCalledTimes(0);

    sharedDeferred.resolve({ count: 42 });
    await flushMicrotasks();
    expect(c1.data.value).toEqual({ count: 42 });
    expect(c2.data.value).toEqual({ count: 42 });

    // b3) Error preservation: does NOT wipe warm data or write empty data to cache
    saveViewCache(1, 'view:warm', { total: 9, items: ['keep'] });
    const onError = vi.fn();
    const errQuery = useCachedQuery<{ total: number; items: string[] }>({
      key: () => 'view:warm',
      bag: 'view',
      immediate: false,
      fetcher: vi.fn().mockRejectedValue(new Error('network down')),
      onError,
    });
    expect(errQuery.data.value).toEqual({ total: 9, items: ['keep'] });

    const errRes = await errQuery.refresh();
    expect(errRes).toBeUndefined();
    expect(errQuery.error.value).toBeInstanceOf(Error);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(errQuery.data.value).toEqual({ total: 9, items: ['keep'] });
    expect(loadViewCache<{ total: number; items: string[] }>(1, 'view:warm')).toEqual({
      total: 9,
      items: ['keep'],
    });
    expect(errQuery.loading.value).toBe(false);
    expect(errQuery.validating.value).toBe(false);

    // b4) invalidateQueryPrefix + resetQueryMemoryCache across sessionEpoch change
    resetQueryMemoryCache();
    let cmdCall = 0;
    const cmdFetcher = vi.fn(async () => ({ ver: ++cmdCall }));
    const grpFetcher = vi.fn(async () => ({ grp: 1 }));
    const pageRef = ref(1);

    const qCmd = useCachedQuery({
      key: () => `cmds:page:${pageRef.value}`,
      bag: 'memory',
      staleTimeMs: 60_000,
      immediate: false,
      fetcher: cmdFetcher,
    });
    const qGrp = useCachedQuery({
      key: () => 'groups:list',
      bag: 'memory',
      staleTimeMs: 60_000,
      immediate: false,
      fetcher: grpFetcher,
    });

    await qCmd.refresh();
    await qGrp.refresh();
    expect(cmdFetcher).toHaveBeenCalledTimes(1);
    expect(grpFetcher).toHaveBeenCalledTimes(1);

    // Within staleTimeMs, refresh returns cached value without fetching
    await qCmd.refresh();
    expect(cmdFetcher).toHaveBeenCalledTimes(1);

    // Invalidating 'cmds:' revalidates qCmd only, leaving qGrp untouched
    invalidateQueryPrefix('cmds:');
    await flushMicrotasks();
    expect(cmdFetcher).toHaveBeenCalledTimes(2);
    expect(qCmd.data.value).toEqual({ ver: 2 });
    expect(grpFetcher).toHaveBeenCalledTimes(1);

    // Cross-session epoch change discards stale in-flight response & resetQueryMemoryCache clears memory cache
    const crossDeferred = createDeferred<{ ver: number }>();
    const crossFetcher = vi.fn(() => crossDeferred.promise);
    const qCross = useCachedQuery({
      key: () => 'cross:epoch',
      bag: 'memory',
      enabled: () => state.user?.id === 1,
      staleTimeMs: 60_000,
      immediate: false,
      fetcher: crossFetcher,
    });
    const stalePending = qCross.refresh();

    // Switch session epoch & reset memory cache while request is in-flight
    state.user = bob;
    sessionEpoch.value++;
    resetQueryMemoryCache();

    crossDeferred.resolve({ ver: 999 });
    expect(await stalePending).toBeUndefined();
    expect(qCross.data.value).toBeUndefined();

    // After resetQueryMemoryCache(), neither user 2 nor user 1 sees the stale { ver: 999 } cached entry
    const freshFetcher = vi.fn(async () => ({ ver: 100 }));
    const qFresh = useCachedQuery({
      key: () => 'cross:epoch',
      bag: 'memory',
      staleTimeMs: 60_000,
      immediate: false,
      fetcher: freshFetcher,
    });
    await qFresh.refresh();
    expect(freshFetcher).toHaveBeenCalledTimes(1);
    expect(qFresh.data.value).toEqual({ ver: 100 });

    state.user = alice;
    const aliceRequeryFetcher = vi.fn(async () => ({ ver: 101 }));
    const qAliceAfterReset = useCachedQuery({
      key: () => 'cross:epoch',
      bag: 'memory',
      staleTimeMs: 60_000,
      immediate: false,
      fetcher: aliceRequeryFetcher,
    });
    await qAliceAfterReset.refresh();
    expect(aliceRequeryFetcher).toHaveBeenCalledTimes(1);
    expect(qAliceAfterReset.data.value).toEqual({ ver: 101 });
  });

  it('useCommandPoller enforces sequential setTimeout polling, pause/resume, terminal stop, and stops on user switch', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    });

    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const bob = makeUser(2, 'bob', 'bob@test.local', 0);
    state.user = alice;

    const makeExecRes = (status: ExecutionDeviceResultDTO['status']) => ({
      command_id: 'cmd_1',
      executions: [
        {
          id: 'exec_1',
          status,
          started_at: '2026-11-30T10:00:00Z',
          device_results: [
            {
              device_id: 'dev_1',
              status,
              exit_code: status === 'completed' ? 0 : -1,
              output: status,
              log_url: '',
            },
          ],
        },
      ],
    });

    const tick1 = createDeferred<ReturnType<typeof makeExecRes>>();
    const tick2 = createDeferred<ReturnType<typeof makeExecRes>>();
    const tick3 = createDeferred<ReturnType<typeof makeExecRes>>();
    const tick4 = createDeferred<ReturnType<typeof makeExecRes>>();
    const getCmdSpy = vi
      .spyOn(api, 'getCommandResults')
      .mockReturnValueOnce(tick1.promise)
      .mockReturnValueOnce(tick2.promise)
      .mockReturnValueOnce(tick3.promise)
      .mockReturnValueOnce(tick4.promise);

    const onTick = vi.fn();
    const poller = useCommandPoller({ intervalMs: 1000 });

    expect(isTerminalExecStatus('running')).toBe(false);
    expect(isTerminalExecStatus('completed')).toBe(true);
    expect(isTerminalExecStatus('failed')).toBe(true);
    expect(isTerminalExecStatus('timeout')).toBe(true);
    expect(isTerminalExecStatus('cancelled')).toBe(true);

    // c1) Sequential recursive setTimeout: never starts tick 2 while tick 1 is pending
    poller.start('cmd_1', onTick);
    expect(poller.polling.value).toBe(true);
    expect(getCmdSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5000);
    expect(getCmdSpy).toHaveBeenCalledTimes(1);

    // Resolve tick 1 (non-terminal) -> schedules tick 2 after intervalMs
    tick1.resolve(makeExecRes('running'));
    await flushMicrotasks();
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(onTick).toHaveBeenLastCalledWith(expect.any(Array), false);
    expect(getCmdSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(getCmdSpy).toHaveBeenCalledTimes(2);

    // c2) pause() stops scheduling, resume() continues non-terminal command
    tick2.resolve(makeExecRes('running'));
    await flushMicrotasks();
    expect(onTick).toHaveBeenCalledTimes(2);

    poller.pause();
    expect(poller.polling.value).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(getCmdSpy).toHaveBeenCalledTimes(2);

    poller.resume();
    expect(poller.polling.value).toBe(true);
    expect(getCmdSpy).toHaveBeenCalledTimes(3);

    // c3) Terminal status stops cleanly
    tick3.resolve(makeExecRes('completed'));
    await flushMicrotasks();
    expect(onTick).toHaveBeenCalledTimes(3);
    expect(onTick).toHaveBeenLastCalledWith(expect.any(Array), true);
    expect(poller.polling.value).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);
    expect(getCmdSpy).toHaveBeenCalledTimes(3);

    // c4) User switch stops poller cleanly (timer pending + inflight)
    const tick5 = createDeferred<ReturnType<typeof makeExecRes>>();
    getCmdSpy.mockReturnValueOnce(tick4.promise).mockReturnValueOnce(tick5.promise);
    const onTick2 = vi.fn();
    poller.start('cmd_2', onTick2);
    expect(getCmdSpy).toHaveBeenCalledTimes(4);

    tick4.resolve(makeExecRes('running'));
    await flushMicrotasks();
    expect(onTick2).toHaveBeenCalledTimes(1);
    expect(poller.polling.value).toBe(true);

    // Switch user before next scheduled tick fires
    state.user = bob;
    await vi.advanceTimersByTimeAsync(1000);
    expect(getCmdSpy).toHaveBeenCalledTimes(4);
    expect(poller.polling.value).toBe(false);

    // Also verify user switch while tick is inflight discards result and stops
    const inflightTick = createDeferred<ReturnType<typeof makeExecRes>>();
    getCmdSpy.mockReturnValueOnce(inflightTick.promise);
    const onTick3 = vi.fn();
    poller.start('cmd_3', onTick3);
    expect(getCmdSpy).toHaveBeenCalledTimes(5);
    state.user = alice;
    inflightTick.resolve(makeExecRes('running'));
    await flushMicrotasks();
    expect(onTick3).not.toHaveBeenCalled();
    expect(poller.polling.value).toBe(false);
  });

  it('useSystemInfo deduplicates concurrent ensureSystemInfo() calls to one /api/system/info fetch and updates activeTimeZone', async () => {
    state.user = makeUser(1, 'alice', 'alice@test.local', 1);
    setTimezonePref('server');
    expect(activeTimeZone.value).toBeNull();

    const sysPayload: SystemInfoDTO = {
      version: '1.3.0',
      runtime: 'node',
      db_dialect: 'sqlite',
      allow_registration: false,
      heartbeat_interval: 300,
      poll_interval: 60,
      timezone: 'Asia/Tokyo',
      server_time: '2026-11-30T10:00:00Z',
    };
    const sysDeferred = createDeferred<Response>();
    const fetchMock = vi.fn((_input: string | URL | Request) => sysDeferred.promise);
    vi.stubGlobal('fetch', fetchMock);

    const p1 = ensureSystemInfo();
    const p2 = ensureSystemInfo();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/system/info');

    sysDeferred.resolve(jsonOkResponse(sysPayload));
    const [r1, r2] = await Promise.all([p1, p2]);
    await nextTick();

    expect(r1).toEqual(sysPayload);
    expect(r2).toEqual(sysPayload);
    expect(systemInfo.value).toEqual(sysPayload);
    expect(pollSchedule.value).toEqual({ pollInterval: 60, heartbeatInterval: 300 });
    expect(activeTimeZone.value).toBe('Asia/Tokyo');
  });

  it('loadUserPref / saveUserPref isolates user 1 vs user 2 and rejects undefined userId writes', () => {
    const localStore = createMemoryStorage();
    vi.stubGlobal('localStorage', localStore);

    saveUserPref(undefined, 'logs:perPage', '99');
    expect(loadUserPref(undefined, 'logs:perPage')).toBeNull();
    expect(localStore.length).toBe(0);

    saveUserPref(1, 'logs:perPage', '50');
    saveUserPref(2, 'logs:perPage', '100');
    saveUserPref(1, 'devices:cols', 'ip,groups');

    expect(loadUserPref(1, 'logs:perPage')).toBe('50');
    expect(loadUserPref(2, 'logs:perPage')).toBe('100');
    expect(loadUserPref(1, 'devices:cols')).toBe('ip,groups');
    expect(loadUserPref(2, 'devices:cols')).toBeNull();

    // Undefined userId write must not overwrite or pollute existing user buckets
    saveUserPref(undefined, 'logs:perPage', '10');
    expect(loadUserPref(undefined, 'logs:perPage')).toBeNull();
    expect(loadUserPref(1, 'logs:perPage')).toBe('50');
    expect(loadUserPref(2, 'logs:perPage')).toBe('100');

    const rawPrefs = JSON.parse(localStore.getItem('cslite_user_' + 'prefs_v1') ?? '{}') as Record<string, unknown>;
    expect(rawPrefs['undefined']).toBeUndefined();
    expect(Object.keys(rawPrefs).sort()).toEqual(['1', '2']);
  });

  it('prevents aborted GET 401 from triggering unauthorized logout, clears cross-user state in beginSession, and clears disabled queries', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const bob = makeUser(2, 'bob', 'bob@test.local', 0);

    // 1. Aborted session GET returning 401 must NOT invoke onUnauth on the new session
    const onUnauth = vi.fn();
    setUnauthorizedHandler(onUnauth);
    beginSession(alice);

    const fetchDeferred = createDeferred<Response>();
    vi.stubGlobal('fetch', vi.fn(() => fetchDeferred.promise));
    const staleReq = api.getMe(false);

    // Switch session directly via beginSession(bob) -> aborts alice's signal & clears state
    state.systemInfo = {
      version: '1.3.0',
      runtime: 'node',
      db_dialect: 'sqlite',
      allow_registration: false,
      heartbeat_interval: 300,
      poll_interval: 60,
      timezone: 'UTC',
      server_time: '2026-11-30T10:00:00Z',
    };
    openHostTab({ id: 'dev_1', name: 'alice-host', platform: 'linux', status: 'online' });
    const prevEpoch = sessionEpoch.value;
    beginSession(bob);

    expect(sessionEpoch.value).toBeGreaterThan(prevEpoch);
    expect(state.systemInfo).toBeNull();
    expect(state.hostTabs).toEqual([]);

    fetchDeferred.resolve(
      new Response(JSON.stringify({ code: ErrorCode.UNAUTHORIZED, message: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await expect(staleReq).rejects.toMatchObject({ name: 'AbortError' });
    expect(onUnauth).not.toHaveBeenCalled();
    setUnauthorizedHandler(() => {});

    // 2. useCachedQuery clears stale data when enabled becomes false for another user
    state.user = alice;
    saveViewCache(1, 'admin:audit', { secret: true });
    const enabledRef = ref(true);
    const qAudit = useCachedQuery<{ secret: boolean }>({
      key: () => 'admin:audit',
      bag: 'view',
      enabled: () => enabledRef.value,
      immediate: false,
      fetcher: async () => ({ secret: true }),
    });
    expect(qAudit.data.value).toEqual({ secret: true });

    state.user = bob;
    enabledRef.value = false;
    await nextTick();
    expect(qAudit.data.value).toBeUndefined();
  });

  it('redirects App.vue + LoginView to #/ after password login without manual refresh and tears down KeepAlive on logout', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub, dispatchEvent } = setupLiveBrowserEnv('#/login');

    let loginDeferred = createDeferred<Response>();
    const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/auth/me') {
        return Promise.resolve(
          new Response(JSON.stringify({ code: ErrorCode.UNAUTHORIZED, message: 'Unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url === '/api/auth/login') {
        return loginDeferred.promise;
      }
      if (url === '/api/auth/logout') {
        return Promise.resolve(jsonOkResponse({ ok: true }));
      }
      if (url === '/api/system/info') {
        return Promise.resolve(
          jsonOkResponse({
            version: '1.3.0',
            runtime: 'node',
            db_dialect: 'sqlite',
            allow_registration: false,
            heartbeat_interval: 300,
            poll_interval: 60,
            timezone: 'UTC',
            server_time: '2026-11-30T10:00:00Z',
          }),
        );
      }
      if (url.startsWith('/api/devices/health-history')) {
        return Promise.resolve(jsonOkResponse({ range: '1h', interval_seconds: 60, buckets: [] }));
      }
      if (url.startsWith('/api/devices')) {
        return Promise.resolve(jsonOkResponse({ total: 0, page: 1, per_page: 200, devices: [], groups: [] }));
      }
      return Promise.resolve(jsonOkResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.ready).toBe(true);
      expect(routeState.path).toBe('/login');

      const userInputBefore = root.findById('login-user');
      const passInput = root.findById('login-pass');
      const loginForm = root.findById('login-form');
      expect(userInputBefore).not.toBeNull();
      expect(loginForm).not.toBeNull();

      setInputValue(userInputBefore, 'alice');
      setInputValue(passInput, 'secret123');
      loginForm!.dispatchEvent({ type: 'submit' });

      const loginCall = fetchMock.mock.calls.find(([input]) => input === '/api/auth/login');
      expect(loginCall).toBeDefined();
      expect(JSON.parse(String(loginCall![1]?.body))).toEqual({
        username: 'alice',
        password: 'secret123',
      });

      const epochBeforeLogin = sessionEpoch.value;
      loginDeferred.resolve(jsonOkResponse({ user: alice }));

      // Flush Vue reactive updates + submitAccount continuation + defensive microtask (before async hashchange timer)
      await flushMicrotasks(10);
      await nextTick();

      // LoginView was NOT unmounted/remounted when state.user & sessionEpoch changed
      expect(state.user).toEqual(alice);
      expect(sessionEpoch.value).toBeGreaterThan(epochBeforeLogin);
      expect(root.findById('login-user')).toBe(userInputBefore);
      expect(winStub.location.hash).toBe('#/');

      const toastRoot = root.findById('toast-root');
      expect(toastRoot?.children.length).toBe(1);
      expect(toastRoot?.collectText()).toContain('alice');
      expect(dispatchEvent).not.toHaveBeenCalled();

      // Let browser hashchange timer fire -> router switches routeState.path to '/'
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.path).toBe('/');
      expect(root.findById('login-form')).toBeNull();
      expect(root.findById('shell')?.classList.contains('auth-only')).toBe(false);

      const searchInput = root.findById('f-search');
      expect(searchInput).not.toBeNull();
      setInputValue(searchInput, 'edge-node-01');
      expect(searchInput!.value).toBe('edge-node-01');

      // Logout must tear down KeepAlive and return to LoginView
      await logoutSession();
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();

      expect(state.user).toBeNull();
      expect(winStub.location.hash).toBe('#/login');
      expect(routeState.path).toBe('/login');
      expect(root.findById('login-form')).not.toBeNull();
      expect(root.findById('f-search')).toBeNull();
      expect(root.findById('shell')?.classList.contains('auth-only')).toBe(true);

      // Re-login proves KeepAlive cache was destroyed on logout (fresh DevicesView search input)
      loginDeferred = createDeferred<Response>();
      setInputValue(root.findById('login-user'), 'alice');
      setInputValue(root.findById('login-pass'), 'secret123');
      root.findById('login-form')!.dispatchEvent({ type: 'submit' });
      loginDeferred.resolve(jsonOkResponse({ user: alice }));

      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.path).toBe('/');
      expect(root.findById('f-search')?.value).toBe('');
    } finally {
      teardown();
    }
  });

  it('defensive post-flush watcher redirects authenticated user from #/login even if submitAccount was cancelled mid-flight', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub } = setupLiveBrowserEnv('#/login');

    const loginDeferred = createDeferred<Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') {
          return Promise.resolve(
            new Response(JSON.stringify({ code: ErrorCode.UNAUTHORIZED, message: 'Unauthorized' }), {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
        if (url === '/api/auth/login') {
          return loginDeferred.promise;
        }
        return Promise.resolve(jsonOkResponse({ total: 0, page: 1, per_page: 200, devices: [], groups: [], buckets: [] }));
      }),
    );

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.ready).toBe(true);
      expect(routeState.path).toBe('/login');

      setInputValue(root.findById('login-user'), 'alice');
      setInputValue(root.findById('login-pass'), 'secret123');
      root.findById('login-form')!.dispatchEvent({ type: 'submit' });

      // User switches to auth-code tab before login response returns, cancelling submitAccount's navigation
      const codeTabBtn = root.find((el) => el.getAttribute('data-login-tab') === 'code');
      expect(codeTabBtn).not.toBeNull();
      codeTabBtn!.dispatchEvent({ type: 'click' });
      await nextTick();
      expect(root.findById('code-form')).not.toBeNull();

      loginDeferred.resolve(jsonOkResponse({ user: alice }));
      await flushMicrotasks(10);
      await nextTick();

      // submitAccount skipped toast + navigate, but App.vue defensive watcher redirected to #/
      expect(state.user).toEqual(alice);
      expect(root.findById('toast-root')?.children.length).toBe(0);
      expect(winStub.location.hash).toBe('#/');

      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.path).toBe('/');
      expect(root.findById('login-form')).toBeNull();
      expect(root.findById('f-search')).not.toBeNull();
    } finally {
      teardown();
    }
  });

  function dispatchTouchSwipe(
    target: TestElement,
    opts: { startX: number; endX: number; startY?: number; endY?: number },
  ): void {
    const startY = opts.startY ?? 200;
    const endY = opts.endY ?? startY;
    const midX = Math.round((opts.startX + opts.endX) / 2);
    const midY = Math.round((startY + endY) / 2);
    target.dispatchEvent({
      type: 'touchstart',
      bubbles: true,
      target,
      touches: [{ clientX: opts.startX, clientY: startY }],
      changedTouches: [{ clientX: opts.startX, clientY: startY }],
    });
    target.dispatchEvent({
      type: 'touchmove',
      bubbles: true,
      target,
      touches: [{ clientX: midX, clientY: midY }],
      changedTouches: [{ clientX: midX, clientY: midY }],
    });
    target.dispatchEvent({
      type: 'touchend',
      bubbles: true,
      target,
      touches: [],
      changedTouches: [{ clientX: opts.endX, clientY: endY }],
    });
  }

  it('renders MobileTabStrip on mobile, navigates routes via swipe, toggles MobileDrawer, and respects exclusions', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub } = setupLiveBrowserEnv('#/');
    const prevWidth = winStub.innerWidth;
    winStub.innerWidth = 390;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') return Promise.resolve(jsonOkResponse(alice));
        if (url === '/api/system/info') {
          return Promise.resolve(
            jsonOkResponse({
              version: '1.3.0',
              runtime: 'node',
              db_dialect: 'sqlite',
              allow_registration: false,
              heartbeat_interval: 300,
              poll_interval: 60,
              timezone: 'UTC',
              server_time: '2026-11-30T10:00:00Z',
            }),
          );
        }
        if (url.startsWith('/api/devices/health-history')) {
          return Promise.resolve(jsonOkResponse({ range: '1h', interval_seconds: 60, buckets: [] }));
        }
        if (url.startsWith('/api/devices')) {
          return Promise.resolve(jsonOkResponse({ total: 0, page: 1, per_page: 200, devices: [], groups: [] }));
        }
        if (url.startsWith('/api/commands')) {
          return Promise.resolve(jsonOkResponse({ total: 0, commands: [] }));
        }
        return Promise.resolve(jsonOkResponse({}));
      }),
    );

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.ready).toBe(true);
      expect(routeState.path).toBe('/');

      const strip = root.querySelector('.mob-tabs');
      expect(strip).not.toBeNull();
      const stripTabs = strip!.querySelectorAll('.mob-tab');
      expect(stripTabs).toHaveLength(7);
      expect(stripTabs[0]?.classList.contains('on')).toBe(true);

      const viewRoot = root.findById('view-root');
      expect(viewRoot).not.toBeNull();

      // Swipe left on #view-root from '/' -> '/overview'
      dispatchTouchSwipe(viewRoot!, { startX: 260, endX: 120 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();
      expect(routeState.path).toBe('/overview');
      expect(strip!.querySelectorAll('.mob-tab')[1]?.classList.contains('on')).toBe(true);

      // Swipe right on #view-root from '/overview' -> '/'
      dispatchTouchSwipe(viewRoot!, { startX: 120, endX: 260 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();
      expect(routeState.path).toBe('/');
      expect(strip!.querySelectorAll('.mob-tab')[0]?.classList.contains('on')).toBe(true);

      // Swipe right on #view-root from '/' opens MobileDrawer
      dispatchTouchSwipe(viewRoot!, { startX: 120, endX: 260 });
      await nextTick();
      expect(state.mobileMenuOpen).toBe(true);
      expect(root.findById('shell')?.classList.contains('drawer-open')).toBe(true);

      // Swipe left on .mob-drawer closes MobileDrawer
      const drawer = root.querySelector('.mob-drawer');
      expect(drawer).not.toBeNull();
      dispatchTouchSwipe(drawer!, { startX: 220, endX: 100 });
      await nextTick();
      expect(state.mobileMenuOpen).toBe(false);
      expect(root.findById('shell')?.classList.contains('drawer-open')).toBe(false);

      // Swiping starting on input, .code-pre, or inside .m-bg does NOT trigger navigation
      const searchInput = root.findById('f-search');
      expect(searchInput).not.toBeNull();
      dispatchTouchSwipe(searchInput!, { startX: 260, endX: 120 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(4);
      expect(routeState.path).toBe('/');

      const codePre = new TestElement('pre');
      codePre.className = 'code-pre';
      viewRoot!.appendChild(codePre);
      dispatchTouchSwipe(codePre, { startX: 260, endX: 120 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(4);
      expect(routeState.path).toBe('/');
      codePre.remove();

      const modalBg = new TestElement('div');
      modalBg.className = 'm-bg';
      const modalInner = new TestElement('div');
      modalBg.appendChild(modalInner);
      viewRoot!.appendChild(modalBg);
      dispatchTouchSwipe(modalInner, { startX: 260, endX: 120 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(4);
      expect(routeState.path).toBe('/');
      modalBg.remove();
    } finally {
      winStub.innerWidth = prevWidth;
      teardown();
    }
  });

  it('switches LogsView sub-tabs via swipe and bubbles boundary right swipe from terminal to /commands', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub } = setupLiveBrowserEnv('#/logs');
    const prevWidth = winStub.innerWidth;
    winStub.innerWidth = 390;

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') return Promise.resolve(jsonOkResponse(alice));
        if (url === '/api/system/info') {
          return Promise.resolve(
            jsonOkResponse({
              version: '1.3.0',
              runtime: 'node',
              db_dialect: 'sqlite',
              allow_registration: false,
              heartbeat_interval: 300,
              poll_interval: 60,
              timezone: 'UTC',
              server_time: '2026-11-30T10:00:00Z',
            }),
          );
        }
        if (url.startsWith('/api/devices')) {
          return Promise.resolve(jsonOkResponse({ total: 0, page: 1, per_page: 200, devices: [], groups: [] }));
        }
        if (url.startsWith('/api/logs/')) {
          return Promise.resolve(jsonOkResponse({ total: 0, logs: [] }));
        }
        if (url.startsWith('/api/commands')) {
          return Promise.resolve(jsonOkResponse({ total: 0, commands: [] }));
        }
        return Promise.resolve(jsonOkResponse({}));
      }),
    );

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await flushMicrotasks(8);
      await nextTick();

      expect(routeState.path).toBe('/logs');
      const cardTbl = root.querySelector('.card-tbl');
      expect(cardTbl).not.toBeNull();

      const getActiveTabIdx = () =>
        root
          .querySelector('.tabs')!
          .querySelectorAll('.tab-btn')
          .findIndex((btn) => btn.classList.contains('active'));

      expect(getActiveTabIdx()).toBe(0);

      // Swipe left on LogsView switches terminal -> health and does NOT navigate route
      dispatchTouchSwipe(cardTbl!, { startX: 260, endX: 120 });
      await flushMicrotasks(6);
      await nextTick();
      expect(getActiveTabIdx()).toBe(1);
      expect(routeState.path).toBe('/logs');

      // Swipe right on LogsView switches health -> terminal
      dispatchTouchSwipe(cardTbl!, { startX: 120, endX: 260 });
      await flushMicrotasks(6);
      await nextTick();
      expect(getActiveTabIdx()).toBe(0);
      expect(routeState.path).toBe('/logs');

      // Swipe right from first tab (terminal) bubbles to App.vue and navigates to /commands
      dispatchTouchSwipe(cardTbl!, { startX: 120, endX: 260 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();
      expect(routeState.path).toBe('/commands');
    } finally {
      winStub.innerWidth = prevWidth;
      teardown();
    }
  });

  it('switches DeviceDetailView sub-tabs via swipe and returns to / on boundary right swipe from metrics', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub } = setupLiveBrowserEnv('#/devices/dev_1');
    const prevWidth = winStub.innerWidth;
    winStub.innerWidth = 390;

    const sampleDev = {
      id: 'dev_1',
      owner_id: 1,
      name: 'edge-router-01',
      platform: 'openwrt',
      status: 'online' as const,
      last_seen: '2026-11-30T10:00:00Z',
      ip_address: '10.0.0.8',
    };

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') return Promise.resolve(jsonOkResponse(alice));
        if (url === '/api/system/info') {
          return Promise.resolve(
            jsonOkResponse({
              version: '1.3.0',
              runtime: 'node',
              db_dialect: 'sqlite',
              allow_registration: false,
              heartbeat_interval: 300,
              poll_interval: 60,
              timezone: 'UTC',
              server_time: '2026-11-30T10:00:00Z',
            }),
          );
        }
        if (url === '/api/devices/dev_1') {
          return Promise.resolve(jsonOkResponse(sampleDev));
        }
        if (url.startsWith('/api/devices/dev_1/health-history') || url.startsWith('/api/devices/health-history')) {
          return Promise.resolve(jsonOkResponse({ range: '1h', interval_seconds: 60, buckets: [] }));
        }
        if (url.startsWith('/api/devices')) {
          return Promise.resolve(jsonOkResponse({ total: 1, page: 1, per_page: 200, devices: [sampleDev], groups: [] }));
        }
        if (url.startsWith('/api/groups')) {
          return Promise.resolve(jsonOkResponse({ groups: [] }));
        }
        if (url.startsWith('/api/logs/')) {
          return Promise.resolve(jsonOkResponse({ total: 0, logs: [] }));
        }
        return Promise.resolve(jsonOkResponse({}));
      }),
    );

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(10);
      await nextTick();

      expect(routeState.path).toBe('/devices/dev_1');
      const hero = root.findById('dd-hero');
      const subnav = root.findById('dd-subnav');
      expect(hero).not.toBeNull();
      expect(subnav).not.toBeNull();

      const getActiveDetailIdx = () =>
        subnav!.querySelectorAll('.ws-nav-item').findIndex((btn) => btn.classList.contains('active'));

      expect(getActiveDetailIdx()).toBe(0);

      // Swipe left on DeviceDetailView switches metrics -> terminal
      dispatchTouchSwipe(hero!, { startX: 260, endX: 120 });
      await flushMicrotasks(6);
      await nextTick();
      expect(getActiveDetailIdx()).toBe(1);
      expect(routeState.path).toBe('/devices/dev_1');

      // Swipe right on DeviceDetailView switches terminal -> metrics
      dispatchTouchSwipe(hero!, { startX: 120, endX: 260 });
      await flushMicrotasks(6);
      await nextTick();
      expect(getActiveDetailIdx()).toBe(0);
      expect(routeState.path).toBe('/devices/dev_1');

      // Swipe right from first tab (metrics) navigates back to '/'
      dispatchTouchSwipe(hero!, { startX: 120, endX: 260 });
      await new Promise((r) => setTimeout(r, 10));
      await flushMicrotasks(8);
      await nextTick();
      expect(routeState.path).toBe('/');
    } finally {
      winStub.innerWidth = prevWidth;
      teardown();
    }
  });

  it('snaps MobileDrawer back on slow sub-threshold left drag and omits touch-action:pan-y on .swipe-stage', async () => {
    const alice = makeUser(1, 'alice', 'alice@test.local', 1);
    const { root, winStub } = setupLiveBrowserEnv('#/');
    const prevWidth = winStub.innerWidth;
    winStub.innerWidth = 390;

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/auth/me') return Promise.resolve(jsonOkResponse(alice));
        if (url === '/api/system/info') {
          return Promise.resolve(
            jsonOkResponse({
              version: '1.3.0',
              runtime: 'node',
              db_dialect: 'sqlite',
              allow_registration: false,
              heartbeat_interval: 300,
              poll_interval: 60,
              timezone: 'UTC',
              server_time: '2026-11-30T10:00:00Z',
            }),
          );
        }
        if (url.startsWith('/api/devices/health-history')) {
          return Promise.resolve(jsonOkResponse({ range: '1h', interval_seconds: 60, buckets: [] }));
        }
        if (url.startsWith('/api/devices')) {
          return Promise.resolve(jsonOkResponse({ total: 0, page: 1, per_page: 200, devices: [], groups: [] }));
        }
        return Promise.resolve(jsonOkResponse({}));
      }),
    );

    const { app, teardown } = mountLiveApp();
    app.mount(root);
    try {
      startVueRouter();
      await flushMicrotasks(8);
      await nextTick();

      state.mobileMenuOpen = true;
      await nextTick();

      const drawer = root.querySelector('.mob-drawer');
      expect(drawer).not.toBeNull();
      expect(state.mobileMenuOpen).toBe(true);

      drawer!.dispatchEvent({
        type: 'touchstart',
        bubbles: true,
        target: drawer!,
        touches: [{ clientX: 200, clientY: 200 }],
        changedTouches: [{ clientX: 200, clientY: 200 }],
      });
      nowMs += 180;
      drawer!.dispatchEvent({
        type: 'touchmove',
        bubbles: true,
        target: drawer!,
        touches: [{ clientX: 172, clientY: 200 }],
        changedTouches: [{ clientX: 172, clientY: 200 }],
      });
      await nextTick();

      expect(drawer!.classList.contains('is-dragging')).toBe(true);
      expect(drawer!.style.transform).toBe('translate3d(-28px, 0, 0)');

      nowMs += 180;
      drawer!.dispatchEvent({
        type: 'touchend',
        bubbles: true,
        target: drawer!,
        touches: [],
        changedTouches: [{ clientX: 172, clientY: 200 }],
      });
      await nextTick();

      expect(state.mobileMenuOpen).toBe(true);
      expect(drawer!.classList.contains('is-dragging')).toBe(false);
      expect(drawer!.style.transform).toBeUndefined();

      const stylesCss = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
      const swipeStageRules = stylesCss.match(/\.swipe-stage\{[^}]*\}/g) ?? [];
      expect(swipeStageRules.length).toBeGreaterThan(0);
      for (const rule of swipeStageRules) {
        expect(rule).not.toMatch(/touch-action\s*:\s*pan-y/i);
      }

      const uiBundleSrc = fs.readFileSync(new URL('../../server/src/ui-bundle.ts', import.meta.url), 'utf8');
      const bundleSwipeRules = uiBundleSrc.match(/\.swipe-stage\{[^}]*\}/g) ?? [];
      expect(bundleSwipeRules.length).toBeGreaterThan(0);
      for (const rule of bundleSwipeRules) {
        expect(rule).not.toMatch(/touch-action\s*:\s*pan-y/i);
      }
    } finally {
      winStub.innerWidth = prevWidth;
      teardown();
    }
  });

  it('DeviceDetailPanels terminal prevents flex-column entry clipping, trims trailing output newlines, and scopes presets by platform', async () => {
    const baseDevice = {
      id: 'dev_term_1',
      owner_id: 1,
      name: 'ubuntu-box',
      hostname: '7659846a96a3',
      platform: 'linux',
      status: 'online' as const,
      last_seen: '2026-12-19T04:53:00Z',
    };
    const commonProps = {
      panel: 'terminal' as const,
      device: baseDevice,
      activeTermId: 't1',
      termTheme: 'dracula' as const,
      cmdHistory: [],
      histIdx: -1,
      termPinned: true,
      lastUserScrollAt: 0,
      diags: [],
      recentLogs: [],
      taskFilter: 'all' as const,
      expandedLogIdx: null,
      diffLogIdx: null,
      termTabs: [
        {
          id: 't1',
          title: '默认终端',
          shell: 'auto',
          timeout: 60,
          running: false,
          stopPoll: null,
          entries: [
            {
              commandText: 'whoami',
              shell: 'auto',
              sentAt: '2026-12-19T04:52:58Z',
              status: 'completed',
              exitCode: 0,
              output: 'root\n\n',
              startedAt: '2026-12-19T04:52:58Z',
              completedAt: '2026-12-19T04:52:58Z',
            },
            {
              commandText: 'who',
              shell: 'auto',
              sentAt: '2026-12-19T04:52:51Z',
              status: 'completed',
              exitCode: 0,
              output: '\n',
              startedAt: '2026-12-19T04:52:51Z',
              completedAt: '2026-12-19T04:52:51Z',
            },
          ],
        },
      ],
    };

    const linuxHtml = await renderComponent(DeviceDetailPanels, { ...commonProps, platKey: 'linux' });
    expect(linuxHtml).toContain('class="row gxs wrap te-cmd"');
    expect(linuxHtml).toContain('class="row gxs wrap te-meta"');
    expect(linuxHtml).toMatch(/<pre class="term-pre">(?:<!--\[-->)?root(?:<!--\]-->)?<\/pre>/);
    expect(linuxHtml).toContain('(无输出)');
    expect(linuxHtml).toContain('系统服务');
    expect(linuxHtml).not.toContain('OpenWrt 服务');

    const openwrtHtml = await renderComponent(DeviceDetailPanels, { ...commonProps, platKey: 'openwrt' });
    expect(openwrtHtml).toContain('OpenWrt 服务');

    const stylesCss = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
    expect(stylesCss).toMatch(/\.te\{[^}]*flex-shrink:\s*0/);
    expect(stylesCss).toMatch(/\.t-theme-light\{[^}]*--te-hd:#f4f3ef/);
    expect(stylesCss).toContain('.t-scr .btn.bg{color:var(--te-mut)}');
  });
});
