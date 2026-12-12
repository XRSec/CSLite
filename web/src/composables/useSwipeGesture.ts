import { readonly, ref, type Ref } from 'vue';

export const TOP_NAV_ROUTES = ['/', '/overview', '/console', '/groups', '/commands', '/logs', '/settings'] as const;
export const MOBILE_BREAKPOINT = 860;

export type SwipeDirection = 'left' | 'right';
export interface SwipeMoveDetail { dx: number; dy: number; progress: number; direction: SwipeDirection; }
export interface SwipeEndDetail { direction: SwipeDirection; dx: number; dy: number; velocity: number; target: EventTarget | null; }

export interface SwipeGestureOptions {
  maxViewportWidth?: number; // default MOBILE_BREAKPOINT (860); set Infinity for any width
  minDistance?: number; // default 56 (px)
  flickDistance?: number; // default 36 (px) when elapsed <= flickMaxMs
  flickMaxMs?: number; // default 260 (ms)
  axisLockDistance?: number; // default 12 (px)
  horizontalBias?: number; // default 1.35 (|dx| > |dy| * horizontalBias)
  edgeGuardPx?: number; // default 18 (px from viewport edges; set 0 for drawers)
  respectExclusions?: boolean; // default true
  enabled?: () => boolean;
  onSwipeStart?: (e: TouchEvent) => void;
  onSwipeMove?: (detail: SwipeMoveDetail, e: TouchEvent) => void;
  /** Return `true` to mark gesture consumed (`markSwipeHandled(e)`); `false`/void allows parent fallback. */
  onSwipeEnd?: (detail: SwipeEndDetail, e: TouchEvent) => boolean | void;
  onSwipeCancel?: () => void;
}
export interface SwipeGestureHandlers { onTouchstart: (e: TouchEvent) => void; onTouchmove: (e: TouchEvent) => void; onTouchend: (e: TouchEvent) => void; onTouchcancel: () => void; }
interface ElementLike {
  nodeType?: number; tagName?: string; tag?: string; className?: unknown;
  classList?: { contains?: (cls: string) => boolean };
  attrs?: Map<string, string> | Record<string, string | undefined>;
  dataset?: Record<string, string | undefined>; style?: Record<string, string | undefined>;
  isContentEditable?: boolean; contentEditable?: string;
  scrollWidth?: number; clientWidth?: number; scrollLeft?: number;
  parentElement?: ElementLike | null; parentNode?: ElementLike | null;
  getAttribute?: (name: string) => string | null;
}

const EXCLUDED_TAGS = new Set(['input', 'textarea', 'select', 'option', 'pre', 'code']);
const EXCLUDED_CLASSES = new Set([
  'm-bg', 'm-pan', 'csel-pop', 'col-pop', 'tip-pop',
  't-scr', 'term-pre', 'code-pre', 'host-pre', 'code-box',
  'chart-wrap', 'collie-chart', 'up-wrap', 'up-strip',
  'host-tabs', 't-tabs-strip', 'ws-nav', 'mob-tabs', 'tabs',
]);
const handledSwipeEvents = new WeakSet<object>();

export function isMobileViewport(maxWidth: number = MOBILE_BREAKPOINT): boolean {
  return typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth <= maxWidth;
}

export function markSwipeHandled(e: Event | null | undefined): void {
  if (e && typeof e === 'object') handledSwipeEvents.add(e);
}

export function isSwipeHandled(e: Event | null | undefined): boolean {
  return Boolean(e && typeof e === 'object' && handledSwipeEvents.has(e));
}

function getAttr(el: ElementLike, name: string): string | null {
  if (typeof el.getAttribute === 'function') return el.getAttribute(name);
  if (el.attrs instanceof Map) return el.attrs.get(name) ?? null;
  if (el.attrs && typeof el.attrs === 'object') {
    const val = (el.attrs as Record<string, string | undefined>)[name];
    return typeof val === 'string' ? val : null;
  }
  return null;
}

function getClassTokens(el: ElementLike): string[] {
  const raw = typeof el.className === 'string' ? el.className : (getAttr(el, 'class') ?? '');
  return raw ? raw.trim().split(/\s+/) : [];
}

function hasExcludedClass(el: ElementLike): boolean {
  const tokens = getClassTokens(el);
  if (tokens.length > 0) return tokens.some((cls) => EXCLUDED_CLASSES.has(cls));
  if (el.classList && typeof el.classList.contains === 'function') {
    for (const cls of EXCLUDED_CLASSES) if (el.classList.contains(cls)) return true;
  }
  return false;
}

function isHorizontallyScrollable(el: ElementLike, isTableWrap: boolean): boolean {
  if (typeof el.scrollWidth !== 'number' || typeof el.clientWidth !== 'number') return false;
  if (el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 2) return false;
  if (isTableWrap) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    try {
      const overflowX = window.getComputedStyle(el as Element).overflowX;
      return overflowX === 'auto' || overflowX === 'scroll';
    } catch { /* fallback for stub elements */ }
  }
  const inlineOverflowX = el.style?.overflowX;
  return inlineOverflowX !== 'hidden' && inlineOverflowX !== 'visible';
}

export function shouldIgnoreSwipeTarget(target: EventTarget | null, dx?: number): boolean {
  let cur = target as ElementLike | null;
  while (cur && typeof cur === 'object') {
    if (typeof cur.nodeType !== 'number' || cur.nodeType === 1) {
      const tag = (cur.tagName || cur.tag || '').toLowerCase();
      if (EXCLUDED_TAGS.has(tag)) return true;
      if (cur.isContentEditable === true || cur.contentEditable === 'true' || getAttr(cur, 'contenteditable') === 'true') return true;
      if (cur.dataset?.swipeIgnore === 'true' || getAttr(cur, 'data-swipe-ignore') === 'true') return true;
      if (hasExcludedClass(cur)) return true;
      const isTableWrap = getClassTokens(cur).includes('table-wrap') || Boolean(cur.classList?.contains?.('table-wrap'));
      if (isHorizontallyScrollable(cur, isTableWrap)) {
        if (dx === undefined) {
          if (isTableWrap) return true;
        } else {
          const scrollLeft = typeof cur.scrollLeft === 'number' ? cur.scrollLeft : 0;
          if ((dx < 0 && scrollLeft + cur.clientWidth! < cur.scrollWidth! - 2) || (dx > 0 && scrollLeft > 2)) return true;
        }
      }
    }
    cur = cur.parentElement ?? cur.parentNode ?? null;
  }
  return false;
}

export function getAdjacentItem<T>(items: readonly T[], current: T, direction: SwipeDirection): T | null {
  const idx = items.indexOf(current);
  if (idx < 0) return null;
  const nextIdx = direction === 'left' ? idx + 1 : idx - 1;
  return nextIdx >= 0 && nextIdx < items.length ? items[nextIdx] : null;
}

export function useSwipeGesture(options: SwipeGestureOptions): {
  isTracking: Readonly<Ref<boolean>>; dragOffsetX: Readonly<Ref<number>>; handlers: SwipeGestureHandlers; reset: () => void;
} {
  const maxViewportWidth = options.maxViewportWidth ?? MOBILE_BREAKPOINT;
  const minDistance = options.minDistance ?? 56, flickDistance = options.flickDistance ?? 36, flickMaxMs = options.flickMaxMs ?? 260;
  const axisLockDistance = options.axisLockDistance ?? 12, horizontalBias = options.horizontalBias ?? 1.35, edgeGuardPx = options.edgeGuardPx ?? 18;
  const respectExclusions = options.respectExclusions ?? true;
  const isTracking = ref(false), dragOffsetX = ref(0);
  let startX = 0, startY = 0, lastDx = 0, lastDy = 0, startTime = 0;
  let startTarget: EventTarget | null = null;
  let axis: 'none' | 'x' | 'y' = 'none';
  let hadSwipeMove = false;

  function reset(): void {
    isTracking.value = false; dragOffsetX.value = 0;
    startX = startY = lastDx = lastDy = startTime = 0; startTarget = null; axis = 'none'; hadSwipeMove = false;
  }
  function cancelTracking(): void { reset(); options.onSwipeCancel?.(); }

  function onTouchstart(e: TouchEvent): void {
    if (isSwipeHandled(e) || (options.enabled && !options.enabled())) return;
    if (maxViewportWidth !== Infinity && !isMobileViewport(maxViewportWidth)) return;
    if (!e.touches || e.touches.length !== 1) return;
    if (typeof window !== 'undefined' && typeof window.getSelection === 'function' && window.getSelection()?.toString()?.trim()) return;
    const touch = e.touches[0];
    if (!touch) return;
    const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0;
    if (edgeGuardPx > 0 && vw > 0 && (touch.clientX < edgeGuardPx || touch.clientX > vw - edgeGuardPx)) return;
    if (respectExclusions && shouldIgnoreSwipeTarget(e.target)) return;

    startX = touch.clientX;
    startY = touch.clientY;
    lastDx = lastDy = 0;
    startTime = Date.now();
    startTarget = e.target;
    axis = 'none';
    hadSwipeMove = false;
    dragOffsetX.value = 0;
    isTracking.value = true;
    options.onSwipeStart?.(e);
  }

  function onTouchmove(e: TouchEvent): void {
    if (!isTracking.value) return;
    const touch = e.touches?.length === 1 ? e.touches[0] : null;
    if (!touch) { cancelTracking(); return; }
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    lastDx = dx;
    lastDy = dy;

    if (axis === 'none') {
      if (Math.hypot(dx, dy) < axisLockDistance) return;
      if (Math.abs(dx) > Math.abs(dy) * horizontalBias) {
        if (respectExclusions && shouldIgnoreSwipeTarget(startTarget, dx)) { cancelTracking(); return; }
        axis = 'x';
      } else {
        axis = 'y';
        cancelTracking();
        return;
      }
    }

    dragOffsetX.value = dx;
    hadSwipeMove = true;
    const direction: SwipeDirection = dx < 0 ? 'left' : 'right';
    const progress = Math.min(1, Math.abs(dx) / Math.max(1, minDistance * 2));
    options.onSwipeMove?.({ dx, dy, progress, direction }, e);
  }

  function onTouchend(e: TouchEvent): void {
    if (!isTracking.value || axis === 'y') { reset(); return; }
    const wasHorizontal = axis === 'x' || hadSwipeMove;
    const touch = e.changedTouches?.[0];
    const dx = touch ? touch.clientX - startX : lastDx;
    const dy = touch ? touch.clientY - startY : lastDy;
    const elapsed = Math.max(1, Date.now() - startTime);
    const absDx = Math.abs(dx), absDy = Math.abs(dy);
    const velocity = absDx / elapsed;
    const capturedTarget = startTarget;
    reset();

    if (
      absDx > absDy * horizontalBias &&
      (absDx >= minDistance || (absDx >= flickDistance && elapsed <= flickMaxMs)) &&
      !isSwipeHandled(e) &&
      !(respectExclusions && shouldIgnoreSwipeTarget(capturedTarget, dx))
    ) {
      const direction: SwipeDirection = dx < 0 ? 'left' : 'right';
      if (options.onSwipeEnd?.({ direction, dx, dy, velocity, target: capturedTarget }, e) === true) {
        markSwipeHandled(e);
      }
      return;
    }

    if (wasHorizontal) options.onSwipeCancel?.();
  }

  function onTouchcancel(): void { if (isTracking.value) cancelTracking(); }
  return {
    isTracking: readonly(isTracking), dragOffsetX: readonly(dragOffsetX),
    handlers: { onTouchstart, onTouchmove, onTouchend, onTouchcancel }, reset,
  };
}
