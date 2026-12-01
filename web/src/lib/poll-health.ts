import type { DeviceDTO } from '../../../shared/types';
import type { PollSlotState } from '../components/badges';
import { t } from '../i18n';
import { esc } from '../utils';

export type { PollSlotState };

const GRP_TONES = ['b', 'g', 'c', 'w'] as const;

/** Deterministic 4-tone pill class per group ID so multi-group badges remain visually distinct. */
export function groupToneClass(gid: string): string {
  let h = 0;
  for (let i = 0; i < gid.length; i++) h = (h * 31 + gid.charCodeAt(i)) >>> 0;
  return `grp-pill-${GRP_TONES[h % 4]}`;
}

/** Render up to max clickable group pills plus a +N overflow badge with full tooltip. */
export function groupPillsHtml(
  gids: string[],
  groupNameFn: (gid: string) => string,
  max = 2,
): string {
  if (!gids.length) return '';
  const shown = gids.slice(0, max);
  const rest = gids.slice(max);
  const pills = shown
    .map((gid) => {
      const name = groupNameFn(gid);
      return `<button type="button" class="grp-pill ${groupToneClass(gid)}" data-filter-grp="${esc(gid)}" title="${esc(t('health.filterByGroup', { name }))}"><span class="grp-pill-txt">${esc(name)}</span></button>`;
    })
    .join('');
  const more = rest.length
    ? `<span class="grp-pill grp-more" title="${esc(rest.map((gid) => groupNameFn(gid)).join(', '))}">+${rest.length}</span>`
    : '';
  return `<div class="grp-stack">${pills}${more}</div>`;
}

export interface PollHealth {
  score: number;
  label: string;
  tone: 'ok' | 'warn' | 'err';
  badgeCls: 'bd-ok' | 'bd-wn' | 'bd-er';
  textCls: 'tok' | 'twn' | 'ter';
}

const pollResult = (score: number, label: string, tone: PollHealth['tone']): PollHealth => ({
  score,
  label,
  tone,
  badgeCls: tone === 'ok' ? 'bd-ok' : tone === 'warn' ? 'bd-wn' : 'bd-er',
  textCls: tone === 'ok' ? 'tok' : tone === 'warn' ? 'twn' : 'ter',
});

export interface PollSchedule {
  pollInterval?: number;
  heartbeatInterval?: number;
}

/** Format interval seconds concisely (e.g. 60 -> "1m", 300 -> "5m", 15 -> "15s"). */
export function formatCadence(sec?: number): string {
  const n = Number(sec);
  if (!Number.isFinite(n) || n <= 0) return '--';
  if (n >= 60) return n % 60 === 0 ? `${n / 60}m` : `${Math.round((n / 60) * 10) / 10}m`;
  return `${Math.round(n)}s`;
}

export function resolvePollThresholds(schedule?: PollSchedule) {
  const pollSec = Math.max(5, Number(schedule?.pollInterval) || 60);
  const hbSec = Math.max(pollSec, Number(schedule?.heartbeatInterval) || Math.max(300, pollSec * 5));
  const healthyMaxSec = Math.max(Math.round(pollSec * 1.5 + 15), 30);
  const warnMaxSec = Math.max(Math.round(pollSec * 3.5), hbSec);
  return { pollSec, hbSec, healthyMaxSec, warnMaxSec };
}

/** Derive passive agent health from device status, last activity, and configured poll/heartbeat schedule. */
export function derivePollHealth(
  device: Pick<DeviceDTO, 'status' | 'last_seen'>,
  nowMs = Date.now(),
  schedule?: PollSchedule,
): PollHealth {
  if (device.status !== 'online' && device.status !== 'busy') {
    return pollResult(0, t('health.offlineNoPoll'), 'err');
  }
  const { healthyMaxSec, warnMaxSec } = resolvePollThresholds(schedule);
  const lastMs = device.last_seen ? Date.parse(device.last_seen) : Number.NaN;
  const ageSec = Number.isNaN(lastMs) ? Number.POSITIVE_INFINITY : Math.max(0, (nowMs - lastMs) / 1000);
  if (ageSec <= healthyMaxSec) return pollResult(100, t('health.healthyActive'), 'ok');
  if (ageSec <= warnMaxSec) return pollResult(65, t('health.delayedSlow'), 'warn');
  return pollResult(25, t('health.timeoutNoPoll'), 'err');
}

/** Derive chronological (oldest->newest) N-slot polling history states for Uptime-style strip. */
export function derivePollHealthSlots(
  device: Pick<DeviceDTO, 'status' | 'last_seen' | 'created_at'>,
  count = 12,
  nowMs = Date.now(),
  windowSec = 60,
  heartbeatSec?: number,
): PollSlotState[] {
  const { pollSec: winSec, healthyMaxSec, warnMaxSec } = resolvePollThresholds({
    pollInterval: windowSec,
    heartbeatInterval: heartbeatSec,
  });
  const slots: PollSlotState[] = Array.from({ length: count }, () => 'empty');
  const lastMs = device.last_seen ? Date.parse(device.last_seen) : Number.NaN;
  const hasLast = Number.isFinite(lastMs);
  if (device.status === 'offline' && !hasLast) return slots;

  const createdMs = device.created_at ? Date.parse(device.created_at) : Number.NaN;
  const lifetime = Number.isFinite(createdMs)
    ? Math.min(count, Math.max(1, Math.ceil((nowMs - createdMs) / (winSec * 1000))))
    : count;
  const start = count - lifetime;
  for (let i = start; i < count; i++) slots[i] = 'ok';

  const ageSec = hasLast ? Math.max(0, (nowMs - lastMs) / 1000) : Number.POSITIVE_INFINITY;
  if (device.status === 'offline') {
    const missed = Math.min(lifetime, Math.max(1, Math.ceil(ageSec / winSec)));
    for (let i = count - missed; i < count; i++) slots[i] = 'err';
    return slots;
  }

  if (ageSec <= healthyMaxSec) return slots;
  if (ageSec <= warnMaxSec) {
    const missed = Math.min(lifetime, Math.max(1, Math.floor((ageSec - winSec) / winSec)));
    for (let i = count - missed; i < count; i++) slots[i] = 'warn';
    return slots;
  }

  const missed = Math.min(lifetime, Math.max(3, Math.floor(ageSec / winSec)));
  const errStart = count - missed;
  for (let i = errStart; i < count; i++) slots[i] = 'err';
  if (lifetime > missed && errStart - 1 >= start) slots[errStart - 1] = 'warn';
  return slots;
}
