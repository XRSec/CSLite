import { computed, watch, type ComputedRef } from 'vue';
import type { HealthHistoryRange, HealthHistoryResponse } from '../../../shared/types';
import { api } from '../api';
import { resolveDisplayTimeZone } from '../state';
import { getActiveTimeZone } from '../utils';
import { useCachedQuery, type CachedQueryResult } from './useCachedQuery';

export interface UseHealthHistoryOptions {
  range: () => HealthHistoryRange | null;
  deviceId?: () => string | undefined;
  isAlive?: () => boolean;
  immediate?: boolean;
  staleTimeMs?: number;
}

export interface UseHealthHistoryResult extends CachedQueryResult<HealthHistoryResponse> {
  key: ComputedRef<string>;
}

export function resolveTzParam(): string | undefined {
  const active = resolveDisplayTimeZone() ?? getActiveTimeZone();
  if (active) return active;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function createAbortError(): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export function useHealthHistory(opts: UseHealthHistoryOptions): UseHealthHistoryResult {
  const hasDeviceGetter = typeof opts.deviceId === 'function';
  const resolvedRange = computed(() => opts.range());
  const resolvedDeviceId = computed(() => (hasDeviceGetter ? opts.deviceId?.() : undefined));

  const queryKey = computed(() => {
    const r = resolvedRange.value;
    if (!r) return '';
    const tz = resolveTzParam() ?? '';
    if (hasDeviceGetter) {
      const id = resolvedDeviceId.value;
      return id ? `dev:${id}:${r}:${tz}` : '';
    }
    return `dash:${r}:${tz}`;
  });

  const query = useCachedQuery<HealthHistoryResponse>({
    bag: 'health',
    key: () => queryKey.value,
    enabled: () => Boolean(queryKey.value),
    immediate: opts.immediate,
    staleTimeMs: opts.staleTimeMs,
    fetcher: async () => {
      const r = resolvedRange.value;
      if (!r) {
        throw createAbortError();
      }
      const id = hasDeviceGetter ? resolvedDeviceId.value : undefined;
      if (hasDeviceGetter && !id) {
        throw createAbortError();
      }
      if (opts.isAlive && !opts.isAlive()) {
        throw createAbortError();
      }
      const tz = resolveTzParam();
      const res = await api.getHealthHistory({
        range: r,
        device_id: hasDeviceGetter ? id : undefined,
        tz,
        dense: 1,
      });
      if (opts.isAlive && !opts.isAlive()) {
        throw createAbortError();
      }
      return res;
    },
  });

  watch(
    queryKey,
    (nextKey, prevKey) => {
      if (nextKey !== prevKey) {
        query.hydrate();
      }
    },
    { flush: 'sync' },
  );

  async function refresh(refreshOpts?: {
    force?: boolean;
    silent?: boolean;
  }): Promise<HealthHistoryResponse | undefined> {
    if (opts.isAlive && !opts.isAlive()) {
      return undefined;
    }
    return query.refresh(refreshOpts);
  }

  return {
    data: query.data,
    loading: query.loading,
    validating: query.validating,
    error: query.error,
    hydrate: query.hydrate,
    refresh,
    mutate: query.mutate,
    key: queryKey,
  };
}
