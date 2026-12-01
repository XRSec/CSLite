import { ref } from 'vue';
import type { DeviceDTO, GroupDTO } from '../../../shared/types';
import { api, type FleetSyncResult } from '../api';
import { loadFleetSnapshot } from '../lib/fleet-cache';
import { state, syncHostTabs } from '../state';
import { getSessionSignal, isSessionCurrent, sessionEpoch } from './useSession';

export const fleetDevices = ref<DeviceDTO[]>([]);
export const fleetGroups = ref<GroupDTO[]>([]);
export const fleetTotal = ref(0);
export const fleetSyncing = ref(false);

let localEpoch = 0;
let fleetReqSeq = 0;
let inflightSync: {
  uid: number | undefined;
  epoch: number;
  localEpoch: number;
  seq: number;
  promise: Promise<FleetSyncResult>;
} | null = null;
let lastUserId: number | undefined;
let lastSessionEpoch: number | undefined;

function emptyFleetResult(): FleetSyncResult {
  return {
    devices: [],
    groups: [],
    total: 0,
    incremental: false,
    changedIds: [],
    structureChanged: false,
    groupsChanged: false,
  };
}

export function resetFleetState(): void {
  localEpoch++;
  fleetReqSeq++;
  inflightSync = null;
  lastUserId = undefined;
  lastSessionEpoch = undefined;
  fleetDevices.value = [];
  fleetGroups.value = [];
  fleetTotal.value = 0;
  fleetSyncing.value = false;
}

export function hydrateFleetFromCache(): boolean {
  const uid = state.user?.id;
  const epoch = sessionEpoch.value;
  if (lastUserId !== uid || lastSessionEpoch !== epoch) {
    lastUserId = uid;
    lastSessionEpoch = epoch;
    fleetDevices.value = [];
    fleetGroups.value = [];
    fleetTotal.value = 0;
  }
  if (uid === undefined) {
    return false;
  }
  const snap = loadFleetSnapshot(uid);
  if (snap.devices.length || snap.groups.length) {
    fleetDevices.value = snap.devices;
    fleetGroups.value = snap.groups;
    fleetTotal.value = snap.total || snap.devices.length;
    state.devicesCache = snap.devices;
    state.groupsCache = snap.groups;
    syncHostTabs(snap.devices);
    return true;
  }
  return false;
}

export async function refreshFleet(opts?: { forceFull?: boolean }): Promise<FleetSyncResult> {
  const uid = state.user?.id;
  if (uid === undefined) {
    return emptyFleetResult();
  }
  const epoch = sessionEpoch.value;
  const local = localEpoch;
  const forceFull = Boolean(opts?.forceFull);

  if (
    !forceFull &&
    inflightSync &&
    inflightSync.uid === uid &&
    inflightSync.epoch === epoch &&
    inflightSync.localEpoch === local
  ) {
    return inflightSync.promise;
  }

  const seq = ++fleetReqSeq;
  fleetSyncing.value = true;
  let p!: Promise<FleetSyncResult>;
  p = api
    .fetchFleet({ forceFull, signal: getSessionSignal() })
    .then((res) => {
      if (isSessionCurrent(epoch, uid) && local === localEpoch && seq === fleetReqSeq) {
        fleetDevices.value = res.devices;
        fleetGroups.value = res.groups;
        fleetTotal.value = res.total || res.devices.length;
        syncHostTabs(res.devices);
        return res;
      }
      return emptyFleetResult();
    })
    .finally(() => {
      if (inflightSync?.promise === p) {
        inflightSync = null;
      }
      if (seq === fleetReqSeq) {
        fleetSyncing.value = false;
      }
    });

  inflightSync = { uid, epoch, localEpoch: local, seq, promise: p };
  return p;
}
