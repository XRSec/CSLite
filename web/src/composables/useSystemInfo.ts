import { computed, type ComputedRef, type WritableComputedRef } from 'vue';
import type { SystemInfoDTO, UpdateSystemSettingsRequest } from '../../../shared/types';
import { api } from '../api';
import { loadCachedSystemInfo, saveCachedSystemInfo } from '../lib/fleet-cache';
import type { PollSchedule } from '../lib/poll-health';
import { resolveDisplayTimeZone, state, syncActiveTimeZone } from '../state';
import { isSessionCurrent, sessionEpoch } from './useSession';

export const systemInfo: WritableComputedRef<SystemInfoDTO | null> = computed({
  get: () => state.systemInfo,
  set: (next: SystemInfoDTO | null) => {
    state.systemInfo = next;
    syncActiveTimeZone();
  },
});

export const pollSchedule: ComputedRef<PollSchedule> = computed(() => ({
  pollInterval: state.systemInfo?.poll_interval,
  heartbeatInterval: state.systemInfo?.heartbeat_interval,
}));

export const activeTimeZone: ComputedRef<string | null> = computed(() => resolveDisplayTimeZone());

let localEpoch = 0;
let sysReqSeq = 0;
let lastHydratedUid: number | undefined;
let lastHydratedEpoch: number | undefined;
let fetchedKey: string | null = null;
let inflightSys: {
  uid: number | undefined;
  epoch: number;
  localEpoch: number;
  seq: number;
  promise: Promise<SystemInfoDTO | null>;
} | null = null;

export function resetSystemInfoState(): void {
  localEpoch++;
  sysReqSeq++;
  inflightSys = null;
  lastHydratedUid = undefined;
  lastHydratedEpoch = undefined;
  fetchedKey = null;
  if (state.systemInfo !== null) {
    state.systemInfo = null;
  }
  syncActiveTimeZone();
}

export function hydrateSystemInfo(): SystemInfoDTO | null {
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  if (uid === undefined) {
    lastHydratedUid = undefined;
    lastHydratedEpoch = undefined;
    if (state.systemInfo !== null) {
      state.systemInfo = null;
      syncActiveTimeZone();
    }
    return null;
  }

  if (lastHydratedUid !== undefined && (lastHydratedUid !== uid || lastHydratedEpoch !== epoch)) {
    state.systemInfo = null;
    syncActiveTimeZone();
  }
  lastHydratedUid = uid;
  lastHydratedEpoch = epoch;

  if (state.systemInfo) {
    syncActiveTimeZone();
    return state.systemInfo;
  }

  const cached = loadCachedSystemInfo(uid);
  if (cached) {
    state.systemInfo = cached;
    syncActiveTimeZone();
    return cached;
  }

  return null;
}

export async function refreshSystemInfo(force = false): Promise<SystemInfoDTO | null> {
  const uid = state.user?.id;
  if (uid === undefined) {
    return null;
  }
  const epoch = sessionEpoch.value;
  const local = localEpoch;

  if (
    !force &&
    inflightSys &&
    inflightSys.uid === uid &&
    inflightSys.epoch === epoch &&
    inflightSys.localEpoch === local
  ) {
    return inflightSys.promise;
  }

  const seq = ++sysReqSeq;
  let p!: Promise<SystemInfoDTO | null>;
  p = api
    .getSystemInfo()
    .then((sys) => {
      if (isSessionCurrent(epoch, uid) && local === localEpoch && seq === sysReqSeq) {
        state.systemInfo = sys;
        lastHydratedUid = uid;
        lastHydratedEpoch = epoch;
        fetchedKey = `${epoch}:${local}:${uid}`;
        saveCachedSystemInfo(sys, uid);
        syncActiveTimeZone();
        return sys;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightSys?.promise === p) {
        inflightSys = null;
      }
    });

  inflightSys = { uid, epoch, localEpoch: local, seq, promise: p };
  return p;
}

export async function ensureSystemInfo(force = false): Promise<SystemInfoDTO | null> {
  const uid = state.user?.id;
  if (uid === undefined) {
    return null;
  }
  if (force) {
    return refreshSystemInfo(true);
  }
  const curKey = `${sessionEpoch.value}:${localEpoch}:${uid}`;
  const hydrated = hydrateSystemInfo();
  if (hydrated) {
    if (fetchedKey !== curKey) {
      void refreshSystemInfo(false);
    }
    return hydrated;
  }
  return refreshSystemInfo(false);
}

export async function updateSystemSettingsPatch(
  patch: UpdateSystemSettingsRequest,
): Promise<SystemInfoDTO | null> {
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  const local = localEpoch;

  const updated = await api.updateSystemSettings(patch);
  if (!isSessionCurrent(epoch, uid) || local !== localEpoch) {
    return null;
  }

  sysReqSeq++;
  inflightSys = null;
  state.systemInfo = updated;
  lastHydratedUid = uid;
  lastHydratedEpoch = epoch;
  if (uid !== undefined) {
    fetchedKey = `${epoch}:${local}:${uid}`;
    saveCachedSystemInfo(updated, uid);
  }
  syncActiveTimeZone();
  return updated;
}
