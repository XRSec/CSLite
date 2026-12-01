import { computed, ref, type ComputedRef, type Ref } from 'vue';
import { UserRole, type UserDTO } from '../../../shared/types';
import { ApiError, api, setSessionSignalGetter } from '../api';
import { t } from '../i18n';
import { clearFleetCache, loadCachedUser, saveCachedUser } from '../lib/fleet-cache';
import { navigate } from '../router';
import {
  clearCachedDeployKey,
  clearHostTabs,
  clearTelemetryRing,
  closeModal,
  reloadHostTabsForUser,
  state,
  toast,
} from '../state';
import { invalidateQueryPrefix, resetQueryMemoryCache } from './useCachedQuery';
import { resetFleetState } from './useFleet';

export interface EnsureAuthOptions {
  onUserMismatch?: (fresh: UserDTO, previous: UserDTO) => void;
}

export interface GuardedMutationOptions<T> {
  isAlive?: () => boolean;
  invalidatePrefixes?: string[];
  errorTitle?: string;
  onSuccess?: (val: T) => void | Promise<void>;
}

export type GuardedMutationResult<T> =
  | { ok: true; data: T }
  | { ok: false; stale?: boolean };

export const sessionEpoch: Ref<number> = ref(0);
export const currentUserId: ComputedRef<number | undefined> = computed(() => state.user?.id);
export const isAdmin: ComputedRef<boolean> = computed(
  () => state.user !== null && Number(state.user.role) === UserRole.ADMIN,
);

function createController(): AbortController | null {
  return typeof AbortController !== 'undefined' ? new AbortController() : null;
}

let sessionController: AbortController | null = createController();
let authChecked = false;
let authCheckSeq = 0;
let authPromise: Promise<UserDTO | null> | null = null;
let warmVerifyPromise: Promise<void> | null = null;
const mismatchListeners = new Set<(fresh: UserDTO, previous: UserDTO) => void>();

function rotateSessionController(): void {
  if (sessionController && !sessionController.signal.aborted) {
    sessionController.abort();
  }
  sessionController = createController();
}

export function getSessionSignal(): AbortSignal | undefined {
  return sessionController?.signal;
}

setSessionSignalGetter(getSessionSignal);

export function isSessionCurrent(epoch: number, uid: number | undefined): boolean {
  return epoch === sessionEpoch.value && state.user?.id === uid;
}

export function onSessionMismatch(fn: (fresh: UserDTO, previous: UserDTO) => void): () => void {
  mismatchListeners.add(fn);
  return () => mismatchListeners.delete(fn);
}

export function beginSession(user: UserDTO): void {
  const isAccountSwitch = state.user !== null && state.user.id !== user.id;
  const isNewSession = !state.user || isAccountSwitch;
  if (isAccountSwitch) {
    clearHostTabs();
    state.systemInfo = null;
    state.mintedKeys = {};
    state.devicesCache = [];
    state.groupsCache = [];
    state.mobileMenuOpen = false;
    resetFleetState();
    clearTelemetryRing();
    closeModal();
  }
  if (isNewSession) {
    sessionEpoch.value++;
    rotateSessionController();
    resetQueryMemoryCache();
  }
  state.user = user;
  saveCachedUser(user);
  if (isNewSession) {
    reloadHostTabsForUser();
  }
}

export function wipeSessionState(opts?: { clearUserCache?: boolean }): void {
  const preserveUserCache = opts?.clearUserCache === false;
  const prevCachedUser = preserveUserCache ? loadCachedUser() : null;

  sessionEpoch.value++;
  authCheckSeq++;
  authPromise = null;
  warmVerifyPromise = null;
  rotateSessionController();

  clearHostTabs();
  state.user = null;
  state.systemInfo = null;
  state.mintedKeys = {};
  state.devicesCache = [];
  state.groupsCache = [];
  state.mobileMenuOpen = false;

  resetFleetState();
  resetQueryMemoryCache();
  clearTelemetryRing();
  clearCachedDeployKey();
  clearFleetCache();
  if (preserveUserCache && prevCachedUser) {
    saveCachedUser(prevCachedUser);
  }
  closeModal();
}

export function ensureAuth(opts?: EnsureAuthOptions): Promise<UserDTO | null> {
  if (authPromise) {
    return authPromise;
  }
  if (state.user && (authChecked || warmVerifyPromise)) {
    return Promise.resolve(state.user);
  }
  if (!state.user && authChecked) {
    return Promise.resolve(null);
  }

  const warmUser = !state.user ? loadCachedUser() : null;
  if (warmUser) {
    beginSession(warmUser);
    authChecked = true;
    const startEpoch = sessionEpoch.value;
    const seq = ++authCheckSeq;

    const bg = api
      .getMe(false)
      .then((fresh) => {
        if (sessionEpoch.value !== startEpoch || seq !== authCheckSeq) {
          return;
        }
        if (fresh.id !== warmUser.id) {
          wipeSessionState();
          beginSession(fresh);
          authChecked = true;
          for (const listener of Array.from(mismatchListeners)) {
            try {
              listener(fresh, warmUser);
            } catch {
              /* ignore */
            }
          }
          opts?.onUserMismatch?.(fresh, warmUser);
          return;
        }
        beginSession(fresh);
      })
      .catch(() => {
        if (sessionEpoch.value === startEpoch && seq === authCheckSeq) {
          authChecked = false;
        }
      })
      .finally(() => {
        if (warmVerifyPromise === bg) {
          warmVerifyPromise = null;
        }
      });

    warmVerifyPromise = bg;
    return Promise.resolve(warmUser);
  }

  if (state.user) {
    authChecked = true;
    return Promise.resolve(state.user);
  }

  const startEpoch = sessionEpoch.value;
  const seq = ++authCheckSeq;

  let pending: Promise<UserDTO | null> | null = null;
  pending = (async (): Promise<UserDTO | null> => {
    try {
      const user = await api.getMe(true);
      if (sessionEpoch.value !== startEpoch || seq !== authCheckSeq) {
        return state.user;
      }
      beginSession(user);
      return user;
    } catch {
      if (sessionEpoch.value === startEpoch && seq === authCheckSeq) {
        wipeSessionState();
      }
      return null;
    } finally {
      if (sessionEpoch.value === startEpoch && seq === authCheckSeq) {
        authChecked = true;
      }
      if (authPromise === pending) {
        authPromise = null;
      }
    }
  })();

  authPromise = pending;
  return pending;
}

export async function loginWithPassword(username: string, password: string): Promise<UserDTO> {
  const res = await api.login({ username: username.trim(), password });
  authCheckSeq++;
  authPromise = null;
  warmVerifyPromise = null;
  beginSession(res.user);
  authChecked = true;
  return res.user;
}

export async function logoutSession(): Promise<void> {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  await api.logout().catch(() => {});
  if (!isSessionCurrent(epoch, uid)) {
    return;
  }
  toast(t('session.signedOut'), 'info');
  wipeSessionState();
  authChecked = true;
  if (typeof window !== 'undefined') {
    navigate('/login');
  }
}

export function handleUnauthorized(): void {
  const hadUser = state.user !== null;
  if (hadUser) {
    toast(t('session.expired'), 'warn');
    wipeSessionState();
    authChecked = true;
    if (typeof window !== 'undefined') {
      navigate('/login');
    }
    return;
  }
  if (typeof window !== 'undefined' && window.location.hash !== '#/login') {
    wipeSessionState();
    authChecked = true;
    navigate('/login');
  }
}

export async function runGuardedMutation<T>(
  fn: () => Promise<T>,
  opts?: GuardedMutationOptions<T>,
): Promise<GuardedMutationResult<T>> {
  const epoch = sessionEpoch.value;
  const uid = state.user?.id;
  try {
    const data = await fn();
    if (!isSessionCurrent(epoch, uid) || (opts?.isAlive && !opts.isAlive())) {
      return { ok: false, stale: true };
    }
    if (opts?.invalidatePrefixes?.length) {
      for (const prefix of opts.invalidatePrefixes) {
        invalidateQueryPrefix(prefix);
      }
    }
    if (opts?.onSuccess) {
      await opts.onSuccess(data);
    }
    return { ok: true, data };
  } catch (err) {
    if (!isSessionCurrent(epoch, uid) || (opts?.isAlive && !opts.isAlive())) {
      return { ok: false, stale: true };
    }
    toast(err instanceof ApiError ? err.message : (opts?.errorTitle ?? t('common.opFailed')), 'err');
    return { ok: false };
  }
}

export function resetSessionState(): void {
  authChecked = false;
  authCheckSeq++;
  authPromise = null;
  warmVerifyPromise = null;
  mismatchListeners.clear();
  sessionEpoch.value++;
  rotateSessionController();

  state.user = null;
  state.systemInfo = null;
  state.mintedKeys = {};
  state.devicesCache = [];
  state.groupsCache = [];
  state.mobileMenuOpen = false;

  resetFleetState();
  resetQueryMemoryCache();
  clearTelemetryRing();
  clearCachedDeployKey();
  clearFleetCache();
  clearHostTabs();
  closeModal();
  setSessionSignalGetter(getSessionSignal);
}
