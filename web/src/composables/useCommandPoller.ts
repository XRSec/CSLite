import { ref, type Ref } from 'vue';
import type { ExecutionDeviceResultDTO } from '../../../shared/types';
import { api } from '../api';
import { state } from '../state';
import { sessionEpoch } from './useSession';

export function isTerminalExecStatus(s: string): boolean {
  return s === 'completed' || s === 'failed' || s === 'timeout' || s === 'cancelled';
}

export interface UseCommandPollerOptions {
  intervalMs?: number;
  isAlive?: () => boolean;
}

export interface CommandPollerHandle {
  polling: Ref<boolean>;
  start: (
    cmdId: string,
    onTick: (results: ExecutionDeviceResultDTO[], allDone: boolean) => void,
    onError?: (err: unknown) => void,
  ) => void;
  pause: () => void;
  resume: () => void;
  stop: () => void;
}

export function useCommandPoller(opts?: UseCommandPollerOptions): CommandPollerHandle {
  const intervalMs = opts?.intervalMs ?? 1200;
  const polling = ref(false);

  let timer: number | null = null;
  let pollSeq = 0;
  let inflightSeq = 0;
  let activeCmdId = '';
  let paused = false;
  let capturedUid: number | undefined;
  let capturedEpoch = 0;
  let tickHandler: ((results: ExecutionDeviceResultDTO[], allDone: boolean) => void) | null = null;
  let errorHandler: ((err: unknown) => void) | undefined;

  function clearTimer(): void {
    if (timer !== null) {
      if (typeof window !== 'undefined') {
        window.clearTimeout(timer);
      }
      timer = null;
    }
  }

  function isContextValid(mySeq: number): boolean {
    if (typeof window === 'undefined') return false;
    if (mySeq !== pollSeq) return false;
    if (paused || !activeCmdId) return false;
    if (state.user?.id !== capturedUid || sessionEpoch.value !== capturedEpoch) return false;
    if (opts?.isAlive && !opts.isAlive()) return false;
    return true;
  }

  function scheduleNext(mySeq: number): void {
    clearTimer();
    if (!isContextValid(mySeq)) return;
    timer = window.setTimeout(() => {
      timer = null;
      void runTick(mySeq);
    }, intervalMs);
  }

  async function runTick(mySeq: number): Promise<void> {
    if (!isContextValid(mySeq)) {
      if (mySeq === pollSeq && !paused) {
        if (state.user?.id !== capturedUid || sessionEpoch.value !== capturedEpoch) {
          stop();
        } else {
          clearTimer();
          polling.value = false;
        }
      }
      return;
    }

    if (inflightSeq === mySeq) {
      scheduleNext(mySeq);
      return;
    }

    inflightSeq = mySeq;
    const cmdId = activeCmdId;
    let res: Awaited<ReturnType<typeof api.getCommandResults>>;
    try {
      res = await api.getCommandResults(cmdId);
    } catch (err) {
      if (inflightSeq === mySeq) inflightSeq = 0;
      if (!isContextValid(mySeq)) {
        if (mySeq === pollSeq && !paused) {
          if (state.user?.id !== capturedUid || sessionEpoch.value !== capturedEpoch) {
            stop();
          } else {
            clearTimer();
            polling.value = false;
          }
        }
        return;
      }
      errorHandler?.(err);
      if (isContextValid(mySeq)) {
        scheduleNext(mySeq);
      }
      return;
    }

    if (inflightSeq === mySeq) inflightSeq = 0;

    if (!isContextValid(mySeq)) {
      if (mySeq === pollSeq && !paused) {
        if (state.user?.id !== capturedUid || sessionEpoch.value !== capturedEpoch) {
          stop();
        } else {
          clearTimer();
          polling.value = false;
        }
      }
      return;
    }

    const list = res.executions?.[0]?.device_results ?? [];
    const done = list.length > 0 && list.every((r) => isTerminalExecStatus(r.status));
    if (done) {
      const handler = tickHandler;
      stop();
      handler?.(list, true);
      return;
    }

    const handler = tickHandler;
    handler?.(list, false);
    if (isContextValid(mySeq)) {
      scheduleNext(mySeq);
    }
  }

  function stop(): void {
    pollSeq++;
    inflightSeq = 0;
    paused = false;
    activeCmdId = '';
    tickHandler = null;
    errorHandler = undefined;
    clearTimer();
    polling.value = false;
  }

  function start(
    cmdId: string,
    onTick: (results: ExecutionDeviceResultDTO[], allDone: boolean) => void,
    onError?: (err: unknown) => void,
  ): void {
    stop();
    if (!cmdId) return;
    activeCmdId = cmdId;
    paused = false;
    capturedUid = state.user?.id;
    capturedEpoch = sessionEpoch.value;
    tickHandler = onTick;
    errorHandler = onError;
    if (typeof window === 'undefined') return;
    if (opts?.isAlive && !opts.isAlive()) return;
    const mySeq = ++pollSeq;
    polling.value = true;
    void runTick(mySeq);
  }

  function pause(): void {
    if (paused) return;
    paused = true;
    pollSeq++;
    inflightSeq = 0;
    clearTimer();
    polling.value = false;
  }

  function resume(): void {
    if (!activeCmdId || (!paused && polling.value)) return;
    if (typeof window === 'undefined') return;
    if (state.user?.id !== capturedUid || sessionEpoch.value !== capturedEpoch) {
      stop();
      return;
    }
    if (opts?.isAlive && !opts.isAlive()) return;
    paused = false;
    const mySeq = ++pollSeq;
    polling.value = true;
    void runTick(mySeq);
  }

  return {
    polling,
    start,
    pause,
    resume,
    stop,
  };
}
