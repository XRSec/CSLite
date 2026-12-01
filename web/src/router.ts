import { reactive } from 'vue';
import { ensureAuth } from './composables/useSession';
import { ensureSystemInfo } from './composables/useSystemInfo';
import { closeModal, state } from './state';

export interface RouteContext {
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  root: HTMLElement;
  isStale: () => boolean;
}

export type ViewHandler = (ctx: RouteContext) => void | Promise<void>;

export interface RouteMatch {
  handler: ViewHandler;
  params: Record<string, string>;
  isPublic?: boolean;
}

export interface ReactiveRouteState {
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  ready: boolean;
  seq: number;
}

export const routeState: ReactiveRouteState = reactive({
  path: '/',
  query: new URLSearchParams(),
  params: {},
  ready: false,
  seq: 0,
}) as ReactiveRouteState;

export function parseHash(hashStr = typeof window !== 'undefined' ? window.location.hash : '#/'): {
  path: string;
  query: URLSearchParams;
} {
  const raw = hashStr.startsWith('#') ? hashStr.slice(1) : hashStr;
  const qIdx = raw.indexOf('?');
  const rawPath = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  const query = new URLSearchParams(qIdx >= 0 ? raw.slice(qIdx + 1) : '');
  return { path: normalized || '/', query };
}

export function navigate(target: string): void {
  const nextHash = target.startsWith('#') ? target : `#${target.startsWith('/') ? target : `/${target}`}`;
  if (window.location.hash === nextHash) {
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  window.location.hash = nextHash;
}

function extractParams(path: string): Record<string, string> {
  if (path.startsWith('/devices/')) return { id: decodeURIComponent(path.slice(9)) };
  return {};
}

export function startVueRouter(): void {
  let renderSeq = 0;

  const handle = async () => {
    const seq = ++renderSeq;
    closeModal();
    state.mobileMenuOpen = false;

    const { path, query } = parseHash();
    const isPublic = path === '/login';

    await ensureAuth({
      onUserMismatch: () => {
        void ensureSystemInfo(true);
        void handle();
      },
    });
    if (seq !== renderSeq) return;

    if (!state.user && !isPublic) {
      navigate('/login');
      return;
    }

    if (state.user && path === '/login') {
      navigate('/');
      return;
    }

    if (state.user) {
      void ensureSystemInfo();
    }

    routeState.path = path;
    routeState.query = query;
    routeState.params = extractParams(path);
    routeState.seq = seq;
    routeState.ready = true;
  };

  window.addEventListener('hashchange', () => {
    void handle();
  });

  if (!window.location.hash) {
    window.location.hash = '#/';
  } else {
    void handle();
  }
}
