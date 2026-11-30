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
const USER_CACHE_KEY = 'cslite_user_v1';
const SYS_CACHE_KEY = 'cslite_sys_v1';
const FULL_SYNC_MAX_AGE_MS = 6 * 3600_000;
const HEALTH_CACHE_MAX_AGE_MS = 30 * 60_000;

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

interface HealthCacheBag {
  userId?: number;
  entries: Record<string, { at: number; data: HealthHistoryResponse }>;
}

let memFleet: FleetSnapshot | null = null;
let memHealth: HealthCacheBag | null = null;
let memUser: UserDTO | null = null;
let memSys: SystemInfoDTO | null = null;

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

export function loadCachedSystemInfo(): SystemInfoDTO | null {
  if (memSys) return memSys;
  const parsed = safeReadJson<SystemInfoDTO>(SYS_CACHE_KEY);
  if (parsed && typeof parsed === 'object') {
    memSys = parsed;
    return memSys;
  }
  return null;
}

export function saveCachedSystemInfo(info: SystemInfoDTO | null): void {
  memSys = info;
  if (!info) safeStorageRemove(SYS_CACHE_KEY);
  else safeStorageSet(SYS_CACHE_KEY, JSON.stringify(info));
}

export function loadFleetSnapshot(userId?: number): FleetSnapshot & { canIncremental: boolean } {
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

  state.devicesCache = snap.devices;
  state.groupsCache = snap.groups;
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

  memFleet = nextSnap;
  state.devicesCache = mergedDevices;
  state.groupsCache = nextGroups;
  safeStorageSet(FLEET_CACHE_KEY, JSON.stringify(nextSnap));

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

export function loadCachedHealthHistory(
  userId: number | undefined,
  key: string,
): HealthHistoryResponse | null {
  let bag = memHealth && matchesUser(memHealth.userId, userId) ? memHealth : null;
  if (!bag) {
    const raw = safeStorageGet(HEALTH_CACHE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<HealthCacheBag> | null;
        if (parsed && matchesUser(parsed.userId, userId) && parsed.entries && typeof parsed.entries === 'object') {
          bag = { userId: parsed.userId, entries: parsed.entries };
          memHealth = bag;
        }
      } catch {
        /* ignore */
      }
    }
  }
  const hit = bag?.entries?.[key];
  if (!hit || Date.now() - hit.at > HEALTH_CACHE_MAX_AGE_MS) return null;
  return hit.data;
}

export function saveCachedHealthHistory(
  userId: number | undefined,
  key: string,
  data: HealthHistoryResponse,
): void {
  const bag: HealthCacheBag =
    memHealth && matchesUser(memHealth.userId, userId)
      ? memHealth
      : { userId, entries: {} };
  bag.entries[key] = { at: Date.now(), data };
  const keys = Object.keys(bag.entries);
  if (keys.length > 6) {
    keys
      .sort((a, b) => (bag.entries[a]?.at ?? 0) - (bag.entries[b]?.at ?? 0))
      .slice(0, keys.length - 6)
      .forEach((k) => {
        delete bag.entries[k];
      });
  }
  memHealth = bag;
  safeStorageSet(HEALTH_CACHE_KEY, JSON.stringify(bag));
}

export function clearFleetCache(): void {
  memFleet = null;
  memHealth = null;
  memUser = null;
  memSys = null;
  state.devicesCache = [];
  state.groupsCache = [];
  safeStorageRemove(FLEET_CACHE_KEY);
  safeStorageRemove(HEALTH_CACHE_KEY);
  safeStorageRemove(USER_CACHE_KEY);
  safeStorageRemove(SYS_CACHE_KEY);
}
