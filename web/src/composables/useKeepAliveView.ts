import { onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch, type Ref } from 'vue';
import { routeState } from '../router';
import { state } from '../state';

export interface UseKeepAliveViewOptions {
  onEnter?: (ctx: { isInitial: boolean; routeChanged: boolean; seq: number }) => void | Promise<void>;
  onLeave?: () => void;
  onRouteChange?: (ctx: { seq: number }) => void;
  watchUserChange?: (nextUid: number | undefined, prevUid: number | undefined) => void;
}

export interface KeepAliveViewHandle {
  isActive: Ref<boolean>;
  viewSeq: Ref<number>;
  isStale: (seq?: number) => boolean;
  bumpSeq: () => number;
  onCleanup: (fn: () => void) => () => void;
}

export function useKeepAliveView(opts?: UseKeepAliveViewOptions): KeepAliveViewHandle {
  const isActive = ref(false);
  const viewSeq = ref(0);
  let skipNextActivated = false;
  let lastSeenRouteSeq = routeState.seq;
  const cleanups = new Set<() => void>();

  function isStale(seq?: number): boolean {
    if (!isActive.value) return true;
    if (seq !== undefined && seq !== viewSeq.value) return true;
    return false;
  }

  function bumpSeq(): number {
    return ++viewSeq.value;
  }

  function onCleanup(fn: () => void): () => void {
    cleanups.add(fn);
    return () => {
      cleanups.delete(fn);
    };
  }

  function runRegisteredCleanups(): void {
    for (const fn of Array.from(cleanups)) {
      cleanups.delete(fn);
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  }

  function leave(): void {
    isActive.value = false;
    ++viewSeq.value;
    runRegisteredCleanups();
    opts?.onLeave?.();
  }

  onMounted(() => {
    isActive.value = true;
    skipNextActivated = true;
    const seq = ++viewSeq.value;
    lastSeenRouteSeq = routeState.seq;
    void opts?.onEnter?.({ isInitial: true, routeChanged: true, seq });
  });

  onActivated(() => {
    isActive.value = true;
    if (skipNextActivated) {
      skipNextActivated = false;
      return;
    }
    const seq = ++viewSeq.value;
    const routeChanged = routeState.seq !== lastSeenRouteSeq;
    lastSeenRouteSeq = routeState.seq;
    void opts?.onEnter?.({ isInitial: false, routeChanged, seq });
  });

  onDeactivated(leave);
  onBeforeUnmount(leave);

  if (opts?.onRouteChange) {
    const onRouteChange = opts.onRouteChange;
    watch(
      () => routeState.seq,
      (routeSeq) => {
        if (!isActive.value || routeSeq === lastSeenRouteSeq) return;
        lastSeenRouteSeq = routeSeq;
        const seq = ++viewSeq.value;
        onRouteChange({ seq });
      },
    );
  }

  if (opts?.watchUserChange) {
    const watchUserChange = opts.watchUserChange;
    watch(
      () => state.user?.id,
      (nextUid, prevUid) => {
        if (nextUid !== prevUid) {
          watchUserChange(nextUid, prevUid);
        }
      },
    );
  }

  return {
    isActive,
    viewSeq,
    isStale,
    bumpSeq,
    onCleanup,
  };
}
