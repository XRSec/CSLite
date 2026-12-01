import {
  computed,
  getCurrentInstance,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  shallowRef,
  watch,
  type Ref,
  type ShallowRef,
} from 'vue';
import type { HealthHistoryResponse } from '../../../shared/types';
import {
  loadCachedHealthHistory,
  loadViewCache,
  saveCachedHealthHistory,
  saveViewCache,
} from '../lib/fleet-cache';
import { state } from '../state';
import { getSessionSignal, isSessionCurrent, sessionEpoch } from './useSession';

export type QueryBagKind = 'view' | 'health' | 'memory';

export interface CachedQueryOptions<T> {
  key: () => string;
  fetcher: (signal?: AbortSignal) => Promise<T>;
  bag?: QueryBagKind;
  enabled?: () => boolean;
  immediate?: boolean;
  staleTimeMs?: number;
  onError?: (err: unknown) => void;
}

export interface CachedQueryResult<T> {
  data: ShallowRef<T | undefined>;
  loading: Ref<boolean>;
  validating: Ref<boolean>;
  error: Ref<unknown>;
  hydrate: () => boolean;
  refresh: (opts?: { force?: boolean; silent?: boolean }) => Promise<T | undefined>;
  mutate: (next: T) => void;
}

interface MemEntry {
  data: unknown;
  sig: string;
  at: number;
  invalidated: boolean;
}

interface InflightEntry {
  reqSeq: number;
  promise: Promise<unknown>;
}

interface QueryListener {
  getKey: () => string;
  isActive: () => boolean;
  isEnabled: () => boolean;
  markDirty: () => void;
  revalidate: () => void;
  syncFromCache: (uid: number | undefined, keyStr: string, data: unknown, sig: string) => void;
}

const memCache = new Map<string, MemEntry>();
const inflightMap = new Map<string, InflightEntry>();
const seqMap = new Map<string, number>();
const componentListeners = new Set<QueryListener>();
const standaloneListeners = new Set<QueryListener>();

function makeMemKey(uid: number | undefined, keyStr: string): string {
  return `${uid ?? 'anon'}:${keyStr}`;
}

function makeInflightKey(epoch: number, uid: number | undefined, keyStr: string): string {
  return `${epoch}:${uid ?? 'anon'}:${keyStr}`;
}

function extractKeyFromMemKey(memKey: string): string {
  const idx = memKey.indexOf(':');
  return idx >= 0 ? memKey.slice(idx + 1) : memKey;
}

function extractKeyFromInflightKey(inflightKey: string): string {
  const first = inflightKey.indexOf(':');
  if (first < 0) return inflightKey;
  const second = inflightKey.indexOf(':', first + 1);
  return second >= 0 ? inflightKey.slice(second + 1) : inflightKey;
}

function computeSig(val: unknown): string {
  try {
    const s = JSON.stringify(val);
    return s === undefined ? '__undefined__' : s;
  } catch {
    return `${Date.now()}:${Math.random()}`;
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}

function readFromBag<T>(bag: QueryBagKind, uid: number | undefined, keyStr: string): T | null {
  if (uid === undefined || !keyStr) return null;
  if (bag === 'view') {
    return loadViewCache<T>(uid, keyStr);
  }
  if (bag === 'health') {
    return loadCachedHealthHistory(uid, keyStr) as T | null;
  }
  return null;
}

function writeToBag(bag: QueryBagKind, uid: number | undefined, keyStr: string, data: unknown): void {
  if (uid === undefined || !keyStr) return;
  if (bag === 'view') {
    saveViewCache(uid, keyStr, data);
  } else if (bag === 'health') {
    saveCachedHealthHistory(uid, keyStr, data as HealthHistoryResponse);
  }
}

function notifyInvalidation(matcher: (k: string) => boolean): void {
  for (const [memKey, entry] of memCache.entries()) {
    if (matcher(extractKeyFromMemKey(memKey))) {
      entry.invalidated = true;
    }
  }
  for (const inflightKey of Array.from(inflightMap.keys())) {
    if (matcher(extractKeyFromInflightKey(inflightKey))) {
      seqMap.set(inflightKey, (seqMap.get(inflightKey) ?? 0) + 1);
      inflightMap.delete(inflightKey);
    }
  }
  const allListeners = [...componentListeners, ...standaloneListeners];
  for (const listener of allListeners) {
    const k = listener.getKey();
    if (!k || !matcher(k)) continue;
    if (listener.isActive()) {
      if (listener.isEnabled()) {
        listener.revalidate();
      }
    } else {
      listener.markDirty();
    }
  }
}

export function invalidateQueryKey(key: string): void {
  if (!key) return;
  notifyInvalidation((k) => k === key);
}

export function invalidateQueryPrefix(prefix: string): void {
  if (!prefix) return;
  notifyInvalidation((k) => k.startsWith(prefix));
}

export function resetQueryMemoryCache(): void {
  memCache.clear();
  inflightMap.clear();
  seqMap.clear();
  standaloneListeners.clear();
}

export function useCachedQuery<T>(opts: CachedQueryOptions<T>): CachedQueryResult<T> {
  const bag: QueryBagKind = opts.bag ?? 'memory';
  const staleTimeMs = opts.staleTimeMs ?? 0;
  const immediate = opts.immediate ?? true;
  const hasInstance = Boolean(getCurrentInstance());

  const data = shallowRef<T | undefined>(undefined);
  const loading = ref(false);
  const validating = ref(false);
  const error = ref<unknown>(undefined);

  const keyStr = computed(() => opts.key());
  const isEnabled = computed(() => (opts.enabled ? opts.enabled() : true));

  let viewActive = !hasInstance;
  let skipNextActivated = false;
  let disposed = false;
  let needsRevalidate = false;
  let instanceCallSeq = 0;
  let lastSig = '';
  let hydratedKey = '';
  let hydratedUid: number | undefined = undefined;

  function clearLocalData(): void {
    if (data.value !== undefined) {
      data.value = undefined;
    }
    lastSig = '';
    error.value = undefined;
    hydratedKey = '';
    hydratedUid = undefined;
  }

  function applyData(nextData: T, sig: string, uid: number | undefined, k: string): void {
    hydratedKey = k;
    hydratedUid = uid;
    error.value = undefined;
    if (sig !== lastSig || data.value === undefined) {
      data.value = nextData;
      lastSig = sig;
    }
  }

  function hydrate(): boolean {
    const k = keyStr.value;
    const uid = state.user?.id;
    if (!k) {
      clearLocalData();
      return false;
    }
    if (!isEnabled.value) {
      if (k !== hydratedKey || uid !== hydratedUid) {
        clearLocalData();
      }
      return false;
    }

    const memKey = makeMemKey(uid, k);
    const memHit = memCache.get(memKey);
    if (memHit) {
      applyData(memHit.data as T, memHit.sig, uid, k);
      return true;
    }

    const bagHit = readFromBag<T>(bag, uid, k);
    if (bagHit !== null) {
      const sig = computeSig(bagHit);
      memCache.set(memKey, { data: bagHit, sig, at: 0, invalidated: false });
      applyData(bagHit, sig, uid, k);
      return true;
    }

    if (k !== hydratedKey || uid !== hydratedUid) {
      clearLocalData();
      hydratedKey = k;
      hydratedUid = uid;
    }
    return false;
  }

  async function refresh(refreshOpts?: { force?: boolean; silent?: boolean }): Promise<T | undefined> {
    if (disposed) {
      return undefined;
    }
    const k = keyStr.value;
    if (!k || !isEnabled.value) {
      return undefined;
    }

    const epoch = sessionEpoch.value;
    const uid = state.user?.id;
    const memKey = makeMemKey(uid, k);
    const inflightKey = makeInflightKey(epoch, uid, k);

    if (k !== hydratedKey || uid !== hydratedUid) {
      hydrate();
    }

    const memHit = memCache.get(memKey);
    const force = Boolean(refreshOpts?.force);
    const silent = Boolean(refreshOpts?.silent);

    if (
      !force &&
      !needsRevalidate &&
      memHit &&
      !memHit.invalidated &&
      staleTimeMs > 0 &&
      Date.now() - memHit.at < staleTimeMs
    ) {
      applyData(memHit.data as T, memHit.sig, uid, k);
      return memHit.data as T;
    }

    needsRevalidate = false;
    const localSeq = ++instanceCallSeq;

    if (!silent) {
      validating.value = true;
      loading.value = data.value === undefined;
    }

    let reqSeq: number;
    let sharedPromise: Promise<T>;

    const existing = !force ? inflightMap.get(inflightKey) : undefined;
    if (existing) {
      reqSeq = existing.reqSeq;
      sharedPromise = existing.promise as Promise<T>;
    } else {
      reqSeq = (seqMap.get(inflightKey) ?? 0) + 1;
      seqMap.set(inflightKey, reqSeq);

      let rawFetch: Promise<T>;
      try {
        rawFetch = opts.fetcher(getSessionSignal());
      } catch (syncErr) {
        rawFetch = Promise.reject(syncErr);
      }

      const p = rawFetch
        .then((res) => {
          if (!isSessionCurrent(epoch, uid)) {
            return undefined as unknown as T;
          }
          if (reqSeq !== seqMap.get(inflightKey)) {
            return res;
          }
          const sig = computeSig(res);
          memCache.set(memKey, { data: res, sig, at: Date.now(), invalidated: false });
          if (uid !== undefined) {
            writeToBag(bag, uid, k, res);
          }
          return res;
        })
        .finally(() => {
          if (inflightMap.get(inflightKey)?.promise === p) {
            inflightMap.delete(inflightKey);
          }
        });

      inflightMap.set(inflightKey, { reqSeq, promise: p });
      sharedPromise = p;
    }

    try {
      const res = await sharedPromise;
      if (!isSessionCurrent(epoch, uid) || disposed) {
        return undefined;
      }
      if (reqSeq !== seqMap.get(inflightKey)) {
        const latest = memCache.get(memKey);
        if (latest && !latest.invalidated && localSeq === instanceCallSeq && keyStr.value === k) {
          applyData(latest.data as T, latest.sig, uid, k);
        }
        return res;
      }
      if (localSeq === instanceCallSeq && keyStr.value === k) {
        const sig = memCache.get(memKey)?.sig ?? computeSig(res);
        applyData(res, sig, uid, k);
      }
      return res;
    } catch (err) {
      if (!isSessionCurrent(epoch, uid) || disposed || isAbortError(err)) {
        return undefined;
      }
      if (reqSeq === seqMap.get(inflightKey) && localSeq === instanceCallSeq && keyStr.value === k) {
        error.value = err;
        opts.onError?.(err);
      }
      return undefined;
    } finally {
      if (!disposed && localSeq === instanceCallSeq) {
        loading.value = false;
        validating.value = false;
      }
    }
  }

  function mutate(next: T): void {
    const k = keyStr.value;
    const uid = state.user?.id;
    const epoch = sessionEpoch.value;
    const sig = computeSig(next);

    applyData(next, sig, uid, k);
    if (!k) return;

    const memKey = makeMemKey(uid, k);
    const inflightKey = makeInflightKey(epoch, uid, k);
    seqMap.set(inflightKey, (seqMap.get(inflightKey) ?? 0) + 1);
    inflightMap.delete(inflightKey);

    memCache.set(memKey, { data: next, sig, at: Date.now(), invalidated: false });
    if (uid !== undefined) {
      writeToBag(bag, uid, k, next);
    }

    for (const listener of [...componentListeners, ...standaloneListeners]) {
      if (listener !== selfListener && listener.getKey() === k) {
        listener.syncFromCache(uid, k, next, sig);
      }
    }
  }

  const selfListener: QueryListener = {
    getKey: () => keyStr.value,
    isActive: () => viewActive && !disposed,
    isEnabled: () => isEnabled.value,
    markDirty: () => {
      needsRevalidate = true;
    },
    revalidate: () => {
      needsRevalidate = true;
      void refresh();
    },
    syncFromCache: (uid, k, nextData, sig) => {
      if (disposed || state.user?.id !== uid || keyStr.value !== k) return;
      applyData(nextData as T, sig, uid, k);
    },
  };

  if (hasInstance) {
    hydrate();

    onMounted(() => {
      viewActive = true;
      skipNextActivated = true;
      componentListeners.add(selfListener);
      hydrate();
      if (immediate && isEnabled.value && keyStr.value) {
        void refresh();
      }
    });

    onActivated(() => {
      viewActive = true;
      if (skipNextActivated) {
        skipNextActivated = false;
        return;
      }
      hydrate();
      if ((immediate || needsRevalidate) && isEnabled.value && keyStr.value) {
        void refresh();
      }
    });

    onDeactivated(() => {
      viewActive = false;
    });

    onBeforeUnmount(() => {
      viewActive = false;
      disposed = true;
      componentListeners.delete(selfListener);
    });
  } else {
    standaloneListeners.add(selfListener);
    hydrate();
    if (immediate && isEnabled.value && keyStr.value) {
      void refresh();
    }
  }

  watch(
    [keyStr, isEnabled, () => state.user?.id],
    ([nextKey, nextEnabled, nextUid], [prevKey, _prevEnabled, prevUid]) => {
      if (disposed) return;

      if (nextUid !== prevUid && nextUid === undefined) {
        clearLocalData();
        return;
      }

      if (!nextKey) {
        clearLocalData();
        return;
      }

      if (!viewActive) {
        if (nextKey !== prevKey || nextUid !== prevUid) {
          needsRevalidate = true;
        }
        return;
      }

      hydrate();
      if (nextEnabled) {
        void refresh();
      }
    },
  );

  return {
    data,
    loading,
    validating,
    error,
    hydrate,
    refresh,
    mutate,
  };
}
