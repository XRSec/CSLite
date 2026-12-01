import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSSRApp, h, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { ErrorCode, type ExecutionDeviceResultDTO, type SystemInfoDTO, type UserDTO } from '../../shared/types';
import { ApiError, api, setUnauthorizedHandler, type FleetSyncResult } from '../src/api';
import App from '../src/App.vue';
import CodeBox from '../src/components/vue/CodeBox.vue';
import CustomSelect from '../src/components/vue/CustomSelect.vue';
import DeviceRow from '../src/components/vue/DeviceRow.vue';
import HealthTimeline from '../src/components/vue/HealthTimeline.vue';
import IpCopy from '../src/components/vue/IpCopy.vue';
import PaginationBar from '../src/components/vue/PaginationBar.vue';
import StatusBadge from '../src/components/vue/StatusBadge.vue';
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
import { parseHash } from '../src/router';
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
});
