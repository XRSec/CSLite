import type {
  DeviceDTO,
  DeviceListResponse,
  GroupDTO,
  HealthHistoryResponse,
} from '../../../shared/types';
import { state } from '../state';

export const FLEET_CACHE_KEY = 'cslite_fleet_cache_v1';
const HEALTH_CACHE_KEY = 'cslite_health_cache_v1';
const FULL_SYNC_MAX_AGE_MS = 6 * 3600_000;
const HEALTH_CACHE_MAX_AGE_MS = 30 * 60_000;

export interface FleetSnapshot {
  userId?: number;
  devices: DeviceDTO[];
  groups: GroupDTO[];
  total: number;
  syncCursor: string;
  fullSyncAt: number;
}

interface HealthCacheBag {
  userId?: number;
  entries: Record<string, { at: number; data: HealthHistoryResponse }>;
}

let memFleet: FleetSnapshot | null = null;
let memHealth: HealthCacheBag | null = null;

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

export function loadFleetSnapshot(userId?: number): FleetSnapshot & { canIncremental: boolean } {
  let snap = memFleet && matchesUser(memFleet.userId, userId) ? memFleet : null;
  if (!snap) {
    const raw = safeStorageGet(FLEET_CACHE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<FleetSnapshot> | null;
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
      } catch {
        /* ignore corrupt cache */
      }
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
): { devices: DeviceDTO[]; groups: GroupDTO[]; total: number; missingIds: boolean } {
  const prev = loadFleetSnapshot(userId);
  const nextGroups = groups ?? prev.groups;

  let mergedDevices: DeviceDTO[];
  let missingIds = false;
  let fullSyncAt = prev.fullSyncAt;

  if (devRes.incremental && Array.isArray(devRes.active_ids)) {
    const byId = new Map<string, DeviceDTO>();
    for (const d of prev.devices) byId.set(d.id, d);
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
    };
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

  return { devices: mergedDevices, groups: nextGroups, total: nextTotal, missingIds: false };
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
  state.devicesCache = [];
  state.groupsCache = [];
  safeStorageRemove(FLEET_CACHE_KEY);
  safeStorageRemove(HEALTH_CACHE_KEY);
}
