import type {
  DeviceDTO,
  DeviceListResponse,
  GroupDTO,
  HealthHistoryResponse,
  SystemInfoDTO,
  UserDTO,
} from '../../../shared/types';
import { state } from '../state';

export const FLEET_CACHE_KEY = 'cslite_fleet_cache_v1';
const HEALTH_CACHE_KEY = 'cslite_health_cache_v1';
const VIEW_CACHE_KEY = 'cslite_views_v1';
const USER_CACHE_KEY = 'cslite_user_v1';
const SYS_CACHE_KEY = 'cslite_sys_v1';
const USER_PREFS_KEY = 'cslite_user_' + 'prefs_v1';
const FULL_SYNC_MAX_AGE_MS = 6 * 3600_000;
const HEALTH_CACHE_MAX_AGE_MS = 30 * 60_000;
const VIEW_CACHE_MAX_AGE_MS = 10 * 60_000;

export interface ReactiveRef<T> {
  value: T;
  watch: (fn: (next: T, prev: T) => void) => () => void;
}

/** Minimal Vue-ref-style reactive cell notifying subscribers only on real value changes. */
export function createRef<T>(
  initial: T,
  equals: (a: T, b: T) => boolean = Object.is,
): ReactiveRef<T> {
  let cur = initial;
  const subs = new Set<(next: T, prev: T) => void>();
  return {
    get value() {
      return cur;
    },
    set value(next: T) {
      if (equals(cur, next)) return;
      const prev = cur;
      cur = next;
      for (const fn of subs) fn(next, prev);
    },
    watch(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
  };
}

export interface FleetSnapshot {
  userId?: number;
  devices: DeviceDTO[];
  groups: GroupDTO[];
  total: number;
  syncCursor: string;
  fullSyncAt: number;
}

export interface FleetMergeResult {
  devices: DeviceDTO[];
  groups: GroupDTO[];
  total: number;
  missingIds: boolean;
  changedIds: string[];
  structureChanged: boolean;
  groupsChanged: boolean;
}

interface TimedBag {
  userId?: number;
  entries: Record<string, { at: number; data: unknown }>;
}

interface CachedSysInfo {
  userId?: number;
  data: SystemInfoDTO;
}

let memFleet: FleetSnapshot | null = null;
let memUser: UserDTO | null = null;
let memSys: CachedSysInfo | null = null;
const memBags: Record<string, TimedBag> = {};
const memUserPrefs: Record<string, Record<string, string>> = {};

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, val: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
  } catch {
    try {
      if (typeof localStorage !== 'undefined' && key === FLEET_CACHE_KEY) {
        localStorage.removeItem(HEALTH_CACHE_KEY);
        localStorage.setItem(key, val);
      }
    } catch {
      /* ignore quota errors */
    }
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function matchesUser(cachedUserId: number | undefined, userId: number | undefined): boolean {
  if (userId === undefined) return cachedUserId === undefined;
  return cachedUserId === userId;
}

function safeReadJson<T>(key: string): T | null {
  const raw = safeStorageGet(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function loadCachedUser(): UserDTO | null {
  if (memUser) return memUser;
  const parsed = safeReadJson<Partial<UserDTO>>(USER_CACHE_KEY);
  if (parsed && typeof parsed.id === 'number' && typeof parsed.username === 'string') {
    memUser = parsed as UserDTO;
    return memUser;
  }
  return null;
}

export function saveCachedUser(user: UserDTO | null): void {
  memUser = user;
  if (!user) safeStorageRemove(USER_CACHE_KEY);
  else safeStorageSet(USER_CACHE_KEY, JSON.stringify(user));
}

export function loadCachedSystemInfo(userId?: number): SystemInfoDTO | null {
  const uid = arguments.length >= 1 ? userId : state.user?.id;
  if (uid === undefined) return null;
  if (memSys && matchesUser(memSys.userId, uid)) return memSys.data;
  const parsed = safeReadJson<Partial<CachedSysInfo>>(SYS_CACHE_KEY);
  if (
    parsed &&
    typeof parsed === 'object' &&
    parsed.data &&
    typeof parsed.data === 'object' &&
    matchesUser(parsed.userId, uid)
  ) {
    memSys = { userId: parsed.userId, data: parsed.data };
    return memSys.data;
  }
  return null;
}

export function saveCachedSystemInfo(info: SystemInfoDTO | null, userId?: number): void {
  if (!info) {
    memSys = null;
    safeStorageRemove(SYS_CACHE_KEY);
    return;
  }
  const hasExplicitUid = arguments.length >= 2;
  const uid = hasExplicitUid ? userId : state.user?.id;
  if (uid === undefined) return;
  const entry: CachedSysInfo = { userId: uid, data: info };
  memSys = entry;
  safeStorageSet(SYS_CACHE_KEY, JSON.stringify(entry));
}

export function loadFleetSnapshot(userId?: number): FleetSnapshot & { canIncremental: boolean } {
  if (userId === undefined) {
    return {
      userId: undefined,
      devices: [],
      groups: [],
      total: 0,
      syncCursor: '',
      fullSyncAt: 0,
      canIncremental: false,
    };
  }
  let snap = memFleet && matchesUser(memFleet.userId, userId) ? memFleet : null;
  if (!snap) {
    const parsed = safeReadJson<Partial<FleetSnapshot>>(FLEET_CACHE_KEY);
    if (
      parsed &&
      matchesUser(parsed.userId, userId) &&
      Array.isArray(parsed.devices) &&
      Array.isArray(parsed.groups)
    ) {
      snap = {
        userId: parsed.userId,
        devices: parsed.devices,
        groups: parsed.groups,
        total: typeof parsed.total === 'number' ? parsed.total : parsed.devices.length,
        syncCursor: typeof parsed.syncCursor === 'string' ? parsed.syncCursor : '',
        fullSyncAt: typeof parsed.fullSyncAt === 'number' ? parsed.fullSyncAt : 0,
      };
      memFleet = snap;
    }
  }

  if (!snap) {
    return {
      userId,
      devices: [],
      groups: [],
      total: 0,
      syncCursor: '',
      fullSyncAt: 0,
      canIncremental: false,
    };
  }

  if (userId === state.user?.id) {
    state.devicesCache = snap.devices;
    state.groupsCache = snap.groups;
  }
  const freshFull = snap.fullSyncAt > 0 && Date.now() - snap.fullSyncAt < FULL_SYNC_MAX_AGE_MS;
  const canIncremental = Boolean(snap.syncCursor && freshFull && snap.devices.length > 0);
  return { ...snap, canIncremental };
}

export function mergeFleetSnapshot(
  userId: number | undefined,
  devRes: DeviceListResponse,
  groups?: GroupDTO[],
): FleetMergeResult {
  const prev = loadFleetSnapshot(userId);
  const prevById = new Map<string, DeviceDTO>();
  const prevSigById = new Map<string, string>();
  for (const d of prev.devices) {
    prevById.set(d.id, d);
    prevSigById.set(d.id, JSON.stringify(d));
  }

  const nextGroups = groups ?? prev.groups;
  const groupsChanged = JSON.stringify(nextGroups) !== JSON.stringify(prev.groups);

  let mergedDevices: DeviceDTO[];
  let missingIds = false;
  let fullSyncAt = prev.fullSyncAt;

  if (devRes.incremental && Array.isArray(devRes.active_ids)) {
    const byId = new Map<string, DeviceDTO>(prevById);
    for (const d of devRes.devices) byId.set(d.id, d);

    const ordered: DeviceDTO[] = [];
    for (const id of devRes.active_ids) {
      const hit = byId.get(id);
      if (!hit) {
        missingIds = true;
        break;
      }
      ordered.push(hit);
    }
    mergedDevices = missingIds ? prev.devices : ordered;
  } else {
    mergedDevices = devRes.devices ?? [];
    fullSyncAt = Date.now();
  }

  if (missingIds) {
    return {
      devices: mergedDevices,
      groups: nextGroups,
      total: devRes.total ?? mergedDevices.length,
      missingIds: true,
      changedIds: [],
      structureChanged: false,
      groupsChanged: false,
    };
  }

  const prevIds = prev.devices.map((d) => d.id);
  const nextIds = mergedDevices.map((d) => d.id);
  const structureChanged =
    prevIds.length !== nextIds.length || prevIds.some((id, idx) => nextIds[idx] !== id);
  const changedIds: string[] = [];
  for (const d of mergedDevices) {
    const prevSig = prevSigById.get(d.id);
    if (prevSig === undefined || prevSig !== JSON.stringify(d)) {
      changedIds.push(d.id);
    }
  }

  const nextTotal = devRes.total ?? mergedDevices.length;
  const nextCursor = devRes.server_time || new Date().toISOString();
  const nextSnap: FleetSnapshot = {
    userId,
    devices: mergedDevices,
    groups: nextGroups,
    total: nextTotal,
    syncCursor: nextCursor,
    fullSyncAt: fullSyncAt || Date.now(),
  };

  if (userId !== undefined) {
    memFleet = nextSnap;
    state.devicesCache = mergedDevices;
    state.groupsCache = nextGroups;
    safeStorageSet(FLEET_CACHE_KEY, JSON.stringify(nextSnap));
  }

  return {
    devices: mergedDevices,
    groups: nextGroups,
    total: nextTotal,
    missingIds: false,
    changedIds,
    structureChanged,
    groupsChanged,
  };
}

function readBagEntry<T>(storageKey: string, userId: number | undefined, key: string, maxAgeMs: number): T | null {
  if (userId === undefined) return null;
  let bag = memBags[storageKey];
  if (!bag || !matchesUser(bag.userId, userId)) {
    const parsed = safeReadJson<Partial<TimedBag>>(storageKey);
    if (parsed && matchesUser(parsed.userId, userId) && parsed.entries && typeof parsed.entries === 'object') {
      bag = { userId: parsed.userId, entries: parsed.entries };
      memBags[storageKey] = bag;
    } else {
      return null;
    }
  }
  const hit = bag.entries[key];
  if (!hit || Date.now() - hit.at > maxAgeMs) return null;
  return hit.data as T;
}

function writeBagEntry(storageKey: string, userId: number | undefined, key: string, data: unknown, maxEntries = 8): void {
  if (userId === undefined) return;
  const existing = memBags[storageKey];
  const bag: TimedBag = existing && matchesUser(existing.userId, userId) ? existing : { userId, entries: {} };
  bag.entries[key] = { at: Date.now(), data };
  const keys = Object.keys(bag.entries);
  if (keys.length > maxEntries) {
    keys
      .sort((a, b) => (bag.entries[a]?.at ?? 0) - (bag.entries[b]?.at ?? 0))
      .slice(0, keys.length - maxEntries)
      .forEach((k) => {
        delete bag.entries[k];
      });
  }
  memBags[storageKey] = bag;
  safeStorageSet(storageKey, JSON.stringify(bag));
}

export function loadCachedHealthHistory(userId: number | undefined, key: string): HealthHistoryResponse | null {
  return readBagEntry<HealthHistoryResponse>(HEALTH_CACHE_KEY, userId, key, HEALTH_CACHE_MAX_AGE_MS);
}

export function saveCachedHealthHistory(userId: number | undefined, key: string, data: HealthHistoryResponse): void {
  writeBagEntry(HEALTH_CACHE_KEY, userId, key, data, 6);
}

export function loadViewCache<T>(userId: number | undefined, key: string): T | null {
  return readBagEntry<T>(VIEW_CACHE_KEY, userId, key, VIEW_CACHE_MAX_AGE_MS);
}

export function saveViewCache(userId: number | undefined, key: string, data: unknown): void {
  writeBagEntry(VIEW_CACHE_KEY, userId, key, data, 10);
}

function readUserPrefsMap(): Record<string, Record<string, string>> {
  if (typeof localStorage !== 'undefined') {
    const parsed = safeReadJson<Record<string, unknown>>(USER_PREFS_KEY);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [uid, bucket] of Object.entries(parsed)) {
      if (bucket && typeof bucket === 'object' && !Array.isArray(bucket)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(bucket as Record<string, unknown>)) {
          if (typeof v === 'string') clean[k] = v;
        }
        out[uid] = clean;
      }
    }
    return out;
  }
  return memUserPrefs;
}

export function loadUserPref(userId: number | undefined, key: string): string | null {
  if (userId === undefined || !key) return null;
  const bucket = readUserPrefsMap()[String(userId)];
  if (!bucket) return null;
  const val = bucket[key];
  return typeof val === 'string' ? val : null;
}

export function saveUserPref(userId: number | undefined, key: string, value: string): void {
  if (userId === undefined || !key) return;
  const uidKey = String(userId);
  if (typeof localStorage !== 'undefined') {
    const map = readUserPrefsMap();
    map[uidKey] = { ...(map[uidKey] ?? {}), [key]: String(value) };
    safeStorageSet(USER_PREFS_KEY, JSON.stringify(map));
  } else {
    memUserPrefs[uidKey] = { ...(memUserPrefs[uidKey] ?? {}), [key]: String(value) };
  }
}

export function clearUserPrefs(userId?: number): void {
  if (userId === undefined) {
    for (const k of Object.keys(memUserPrefs)) delete memUserPrefs[k];
    safeStorageRemove(USER_PREFS_KEY);
    return;
  }
  const uidKey = String(userId);
  delete memUserPrefs[uidKey];
  if (typeof localStorage !== 'undefined') {
    const map = readUserPrefsMap();
    if (uidKey in map) {
      delete map[uidKey];
      if (Object.keys(map).length === 0) safeStorageRemove(USER_PREFS_KEY);
      else safeStorageSet(USER_PREFS_KEY, JSON.stringify(map));
    }
  }
}

export function clearFleetCache(): void {
  memFleet = null;
  memUser = null;
  memSys = null;
  delete memBags[HEALTH_CACHE_KEY];
  delete memBags[VIEW_CACHE_KEY];
  state.devicesCache = [];
  state.groupsCache = [];
  safeStorageRemove(FLEET_CACHE_KEY);
  safeStorageRemove(HEALTH_CACHE_KEY);
  safeStorageRemove(VIEW_CACHE_KEY);
  safeStorageRemove(USER_CACHE_KEY);
  safeStorageRemove(SYS_CACHE_KEY);
}
