import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAdjacentItem,
  isMobileViewport,
  isSwipeHandled,
  markSwipeHandled,
  MOBILE_BREAKPOINT,
  shouldIgnoreSwipeTarget,
  TOP_NAV_ROUTES,
  useSwipeGesture,
  type SwipeEndDetail,
  type SwipeMoveDetail,
} from '../src/composables/useSwipeGesture';

interface StubEl {
  nodeType?: number;
  tagName?: string;
  className?: string;
  classList?: { contains: (cls: string) => boolean };
  attrs?: Map<string, string>;
  dataset?: Record<string, string>;
  style?: Record<string, string>;
  isContentEditable?: boolean;
  contentEditable?: string;
  scrollWidth?: number;
  clientWidth?: number;
  scrollLeft?: number;
  parentElement?: StubEl | null;
  getAttribute?: (name: string) => string | null;
}

function makeEl(opts: Partial<StubEl> = {}): StubEl {
  const classes = (opts.className ?? '').split(/\s+/).filter(Boolean);
  return {
    nodeType: 1,
    tagName: opts.tagName ?? 'DIV',
    className: opts.className ?? '',
    classList: opts.classList ?? { contains: (cls: string) => classes.includes(cls) },
    attrs: opts.attrs,
    dataset: opts.dataset,
    style: opts.style,
    isContentEditable: opts.isContentEditable,
    contentEditable: opts.contentEditable,
    scrollWidth: opts.scrollWidth,
    clientWidth: opts.clientWidth,
    scrollLeft: opts.scrollLeft,
    parentElement: opts.parentElement ?? null,
    getAttribute: opts.getAttribute ?? ((name: string) => opts.attrs?.get(name) ?? null),
  };
}

function makeTouchEvent(
  type: string,
  opts: {
    touches?: Array<{ clientX: number; clientY: number }>;
    changedTouches?: Array<{ clientX: number; clientY: number }>;
    target?: EventTarget | null;
  } = {},
): TouchEvent {
  return {
    type,
    touches: opts.touches ?? [],
    changedTouches: opts.changedTouches ?? opts.touches ?? [],
    target: opts.target ?? (makeEl() as unknown as EventTarget),
  } as unknown as TouchEvent;
}

function stubMobileWindow(width = 390, selectedText = ''): void {
  vi.stubGlobal('window', {
    innerWidth: width,
    getSelection: () => ({ toString: () => selectedText }),
  });
}

describe('useSwipeGesture & mobile swipe helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('getAdjacentItem computes left/right transitions, boundary null, and unknown item null', () => {
    const items = ['a', 'b', 'c'] as const;
    expect(getAdjacentItem(items, 'a', 'left')).toBe('b');
    expect(getAdjacentItem(items, 'b', 'left')).toBe('c');
    expect(getAdjacentItem(items, 'c', 'left')).toBeNull();

    expect(getAdjacentItem(items, 'c', 'right')).toBe('b');
    expect(getAdjacentItem(items, 'b', 'right')).toBe('a');
    expect(getAdjacentItem(items, 'a', 'right')).toBeNull();

    expect(getAdjacentItem(items, 'unknown' as (typeof items)[number], 'left')).toBeNull();
    expect(getAdjacentItem(items, 'unknown' as (typeof items)[number], 'right')).toBeNull();

    expect(getAdjacentItem(TOP_NAV_ROUTES, '/', 'left')).toBe('/overview');
    expect(getAdjacentItem(TOP_NAV_ROUTES, '/logs', 'right')).toBe('/commands');
    expect(getAdjacentItem(TOP_NAV_ROUTES, '/settings', 'left')).toBeNull();
  });

  it('isMobileViewport handles undefined window, desktop widths, and mobile breakpoint', () => {
    vi.stubGlobal('window', undefined);
    expect(isMobileViewport()).toBe(false);

    vi.stubGlobal('window', { innerWidth: 1280 });
    expect(isMobileViewport()).toBe(false);

    vi.stubGlobal('window', { innerWidth: MOBILE_BREAKPOINT + 1 });
    expect(isMobileViewport()).toBe(false);

    vi.stubGlobal('window', { innerWidth: MOBILE_BREAKPOINT });
    expect(isMobileViewport()).toBe(true);

    vi.stubGlobal('window', { innerWidth: 390 });
    expect(isMobileViewport()).toBe(true);
    expect(isMobileViewport(360)).toBe(false);
  });

  it('shouldIgnoreSwipeTarget excludes inputs, swipe-ignore, modals, code, charts, tabs, and overflowing tables', () => {
    expect(shouldIgnoreSwipeTarget(makeEl({ tagName: 'INPUT' }) as unknown as EventTarget)).toBe(true);
    expect(shouldIgnoreSwipeTarget(makeEl({ tagName: 'TEXTAREA' }) as unknown as EventTarget)).toBe(true);
    expect(shouldIgnoreSwipeTarget(makeEl({ tagName: 'SELECT' }) as unknown as EventTarget)).toBe(true);
    expect(shouldIgnoreSwipeTarget(makeEl({ isContentEditable: true }) as unknown as EventTarget)).toBe(true);
    expect(shouldIgnoreSwipeTarget(makeEl({ contentEditable: 'true' }) as unknown as EventTarget)).toBe(true);

    const ignoredParent = makeEl({ dataset: { swipeIgnore: 'true' } });
    const ignoredChild = makeEl({ tagName: 'SPAN', parentElement: ignoredParent });
    expect(shouldIgnoreSwipeTarget(ignoredChild as unknown as EventTarget)).toBe(true);

    const attrIgnored = makeEl({ attrs: new Map([['data-swipe-ignore', 'true']]) });
    expect(shouldIgnoreSwipeTarget(attrIgnored as unknown as EventTarget)).toBe(true);

    for (const cls of ['m-bg', 'csel-pop', 'col-pop', 't-scr', 'term-pre', 'code-pre', 'chart-wrap', 'up-wrap', 'host-tabs', 'mob-tabs', 'ws-nav', 'tabs']) {
      const parent = makeEl({ className: cls });
      const child = makeEl({ tagName: 'SPAN', parentElement: parent });
      expect(shouldIgnoreSwipeTarget(child as unknown as EventTarget)).toBe(true);
    }

    for (const tag of ['PRE', 'CODE']) {
      expect(shouldIgnoreSwipeTarget(makeEl({ tagName: tag }) as unknown as EventTarget)).toBe(true);
    }

    const overflowingTable = makeEl({ className: 'table-wrap', scrollWidth: 640, clientWidth: 320, scrollLeft: 40 });
    expect(shouldIgnoreSwipeTarget(overflowingTable as unknown as EventTarget)).toBe(true);
    expect(shouldIgnoreSwipeTarget(overflowingTable as unknown as EventTarget, -60)).toBe(true);
    expect(shouldIgnoreSwipeTarget(overflowingTable as unknown as EventTarget, 60)).toBe(true);

    const tableAtRightEdge = makeEl({ className: 'table-wrap', scrollWidth: 640, clientWidth: 320, scrollLeft: 320 });
    expect(shouldIgnoreSwipeTarget(tableAtRightEdge as unknown as EventTarget, -60)).toBe(false);

    const cardifiedTable = makeEl({ className: 'table-wrap', scrollWidth: 320, clientWidth: 320, scrollLeft: 0 });
    expect(shouldIgnoreSwipeTarget(cardifiedTable as unknown as EventTarget)).toBe(false);
    expect(shouldIgnoreSwipeTarget(cardifiedTable as unknown as EventTarget, -60)).toBe(false);

    const normalCard = makeEl({ className: 'card' });
    const normalText = makeEl({ tagName: 'SPAN', parentElement: normalCard });
    expect(shouldIgnoreSwipeTarget(normalText as unknown as EventTarget)).toBe(false);
  });

  it('fires onSwipeEnd on left and right swipes beyond minDistance and resets tracking state', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
    stubMobileWindow(390);

    const moves: SwipeMoveDetail[] = [];
    const ends: SwipeEndDetail[] = [];
    const { isTracking, dragOffsetX, handlers } = useSwipeGesture({
      onSwipeMove: (detail) => moves.push(detail),
      onSwipeEnd: (detail) => {
        ends.push(detail);
        return true;
      },
    });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 240, clientY: 200 }] }));
    expect(isTracking.value).toBe(true);

    vi.advanceTimersByTime(60);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 210, clientY: 202 }] }));
    expect(dragOffsetX.value).toBe(-30);
    expect(moves.at(-1)?.direction).toBe('left');

    vi.advanceTimersByTime(80);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 160, clientY: 204 }] }));
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 160, clientY: 204 }] }));

    expect(isTracking.value).toBe(false);
    expect(dragOffsetX.value).toBe(0);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ direction: 'left', dx: -80, dy: 4 });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 100, clientY: 200 }] }));
    vi.advanceTimersByTime(100);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 130, clientY: 200 }] }));
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 170, clientY: 205 }] }));

    expect(ends).toHaveLength(2);
    expect(ends[1]).toMatchObject({ direction: 'right', dx: 70, dy: 5 });
  });

  it('triggers on fast short flick (< 200ms) but ignores slow short drag (500ms)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
    stubMobileWindow(390);

    const onSwipeEnd = vi.fn((_detail: SwipeEndDetail) => true);
    const { handlers } = useSwipeGesture({ onSwipeEnd });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 200, clientY: 200 }] }));
    vi.advanceTimersByTime(80);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 170, clientY: 200 }] }));
    vi.advanceTimersByTime(70);
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 160, clientY: 202 }] }));

    expect(onSwipeEnd).toHaveBeenCalledTimes(1);
    expect(onSwipeEnd.mock.calls[0]?.[0]).toMatchObject({ direction: 'left', dx: -40 });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 200, clientY: 200 }] }));
    vi.advanceTimersByTime(250);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 170, clientY: 200 }] }));
    vi.advanceTimersByTime(250);
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 160, clientY: 200 }] }));

    expect(onSwipeEnd).toHaveBeenCalledTimes(1);
  });

  it('locks to vertical scroll and never fires swipe even if moved horizontally later', () => {
    stubMobileWindow(390);
    const onSwipeEnd = vi.fn();
    const onSwipeCancel = vi.fn();
    const { isTracking, handlers } = useSwipeGesture({ onSwipeEnd, onSwipeCancel });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 200, clientY: 200 }] }));
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 210, clientY: 240 }] }));

    expect(isTracking.value).toBe(false);
    expect(onSwipeCancel).toHaveBeenCalledTimes(1);

    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 80, clientY: 240 }] }));
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 80, clientY: 240 }] }));
    expect(onSwipeEnd).not.toHaveBeenCalled();
  });

  it('enforces viewport edge guard by default and allows edges when edgeGuardPx is 0', () => {
    stubMobileWindow(390);
    const onEndDefault = vi.fn();
    const guarded = useSwipeGesture({ onSwipeEnd: onEndDefault });

    guarded.handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 10, clientY: 150 }] }));
    expect(guarded.isTracking.value).toBe(false);
    guarded.handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 380, clientY: 150 }] }));
    expect(guarded.isTracking.value).toBe(false);

    const onEndZero = vi.fn((_detail: SwipeEndDetail) => {});
    const unguarded = useSwipeGesture({ edgeGuardPx: 0, onSwipeEnd: onEndZero });
    unguarded.handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 10, clientY: 150 }] }));
    expect(unguarded.isTracking.value).toBe(true);
    unguarded.handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 40, clientY: 150 }] }));
    unguarded.handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 90, clientY: 150 }] }));
    expect(onEndZero).toHaveBeenCalledTimes(1);
    expect(onEndZero.mock.calls[0]?.[0]).toMatchObject({ direction: 'right', dx: 80 });
  });

  it('ignores multi-touch gestures and active text selections', () => {
    stubMobileWindow(390, '');
    const onSwipeCancel = vi.fn();
    const onSwipeEnd = vi.fn();
    const { isTracking, handlers } = useSwipeGesture({ onSwipeCancel, onSwipeEnd });

    handlers.onTouchstart(
      makeTouchEvent('touchstart', {
        touches: [
          { clientX: 120, clientY: 200 },
          { clientX: 200, clientY: 200 },
        ],
      }),
    );
    expect(isTracking.value).toBe(false);

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 220, clientY: 200 }] }));
    expect(isTracking.value).toBe(true);
    handlers.onTouchmove(
      makeTouchEvent('touchmove', {
        touches: [
          { clientX: 150, clientY: 200 },
          { clientX: 190, clientY: 210 },
        ],
      }),
    );
    expect(isTracking.value).toBe(false);
    expect(onSwipeCancel).toHaveBeenCalledTimes(1);
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 120, clientY: 200 }] }));
    expect(onSwipeEnd).not.toHaveBeenCalled();

    stubMobileWindow(390, 'copied text');
    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 220, clientY: 200 }] }));
    expect(isTracking.value).toBe(false);
  });

  it('coordinates child and parent swipe handlers via markSwipeHandled / isSwipeHandled', () => {
    stubMobileWindow(390);

    let childConsume = true;
    const childSpy = vi.fn(() => childConsume);
    const parentSpy = vi.fn(() => true);

    const child = useSwipeGesture({ onSwipeEnd: childSpy });
    const parent = useSwipeGesture({ onSwipeEnd: parentSpy });

    const runBubble = () => {
      const target = makeEl({ className: 'card' }) as unknown as EventTarget;
      const evStart = makeTouchEvent('touchstart', { touches: [{ clientX: 250, clientY: 200 }], target });
      const evMove = makeTouchEvent('touchmove', { touches: [{ clientX: 200, clientY: 200 }], target });
      const evEnd = makeTouchEvent('touchend', { changedTouches: [{ clientX: 150, clientY: 200 }], target });

      child.handlers.onTouchstart(evStart);
      parent.handlers.onTouchstart(evStart);
      child.handlers.onTouchmove(evMove);
      parent.handlers.onTouchmove(evMove);
      child.handlers.onTouchend(evEnd);
      parent.handlers.onTouchend(evEnd);
      return evEnd;
    };

    const consumedEnd = runBubble();
    expect(isSwipeHandled(consumedEnd)).toBe(true);
    expect(childSpy).toHaveBeenCalledTimes(1);
    expect(parentSpy).not.toHaveBeenCalled();

    childConsume = false;
    const bubbledEnd = runBubble();
    expect(isSwipeHandled(bubbledEnd)).toBe(true);
    expect(childSpy).toHaveBeenCalledTimes(2);
    expect(parentSpy).toHaveBeenCalledTimes(1);

    const manualEv = makeTouchEvent('touchend');
    expect(isSwipeHandled(manualEv)).toBe(false);
    markSwipeHandled(manualEv);
    expect(isSwipeHandled(manualEv)).toBe(true);
  });

  it('fires onSwipeCancel and resets dragOffsetX on slow sub-threshold horizontal drag', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T10:00:00Z'));
    stubMobileWindow(390);

    const onSwipeMove = vi.fn();
    const onSwipeEnd = vi.fn();
    const onSwipeCancel = vi.fn();
    const { isTracking, dragOffsetX, handlers } = useSwipeGesture({
      onSwipeMove,
      onSwipeEnd,
      onSwipeCancel,
    });

    handlers.onTouchstart(makeTouchEvent('touchstart', { touches: [{ clientX: 200, clientY: 200 }] }));
    vi.advanceTimersByTime(160);
    handlers.onTouchmove(makeTouchEvent('touchmove', { touches: [{ clientX: 170, clientY: 200 }] }));

    expect(onSwipeMove).toHaveBeenCalledTimes(1);
    expect(onSwipeMove.mock.calls[0]?.[0]).toMatchObject({ direction: 'left', dx: -30 });
    expect(dragOffsetX.value).toBe(-30);

    vi.advanceTimersByTime(160);
    handlers.onTouchend(makeTouchEvent('touchend', { changedTouches: [{ clientX: 170, clientY: 200 }] }));

    expect(onSwipeEnd).not.toHaveBeenCalled();
    expect(onSwipeCancel).toHaveBeenCalledTimes(1);
    expect(isTracking.value).toBe(false);
    expect(dragOffsetX.value).toBe(0);
  });
});
