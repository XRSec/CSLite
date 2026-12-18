import type { RuntimeKind } from '../config';

type WakeFn = () => void;

const deviceWaiters = new Map<string, Set<WakeFn>>();
const commandWaiters = new Map<string, Set<WakeFn>>();

function notifyMap(map: Map<string, Set<WakeFn>>, key: string): void {
  const set = map.get(key);
  if (!set || set.size === 0) return;
  map.delete(key);
  for (const wake of set) {
    try {
      wake();
    } catch {
      // Ignore individual waiter wakeup failures
    }
  }
}

function waitOnMap(
  map: Map<string, Set<WakeFn>>,
  key: string,
  maxMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (maxMs <= 0 || signal?.aborted) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const cleanup = () => {
      const set = map.get(key);
      if (set) {
        set.delete(onWake);
        if (set.size === 0) map.delete(key);
      }
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (woken: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(woken);
    };
    const onWake = () => finish(true);
    const onAbort = () => finish(false);

    let set = map.get(key);
    if (!set) {
      set = new Set<WakeFn>();
      map.set(key, set);
    }
    set.add(onWake);

    const timer = setTimeout(() => finish(false), maxMs);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export function notifyDeviceQueued(deviceId: string): void {
  if (deviceId) notifyMap(deviceWaiters, deviceId);
}

export function notifyCommandUpdated(commandId: string): void {
  if (commandId) notifyMap(commandWaiters, commandId);
}

export function waitForDeviceWake(
  deviceId: string,
  maxMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return waitOnMap(deviceWaiters, deviceId, maxMs, signal);
}

export function waitForCommandWake(
  commandId: string,
  maxMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return waitOnMap(commandWaiters, commandId, maxMs, signal);
}

export function maxClientWaitMs(runtime: RuntimeKind): number {
  if (runtime === 'node') return 25_000;
  if (runtime === 'scf') return 20_000;
  return 15_000;
}

export function maxAgentLongPollMs(runtime: RuntimeKind): number {
  return runtime === 'node' ? 20_000 : 0;
}

export function parseWaitMs(raw: unknown, maxAllowedMs: number): number {
  if (maxAllowedMs <= 0 || raw === undefined || raw === null || raw === '') {
    return 0;
  }
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d+$/.test(raw.trim())
        ? Number.parseInt(raw.trim(), 10)
        : Number.NaN;
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(Math.floor(num), maxAllowedMs);
}
