export interface DownloadLimitConfig {
  /** Max downloads per API key per hour (default: 10). */
  perKeyHourly: number;
  /** Global max downloads per UTC day across all keys (default: 500). */
  globalDaily: number;
}

export interface DownloadLimitResult {
  allowed: boolean;
  reason?: 'key_hourly_limit' | 'global_daily_limit';
  retryAfterSeconds: number;
  remainingKeyHourly: number;
  remainingGlobalDaily: number;
}

interface KeyWindow {
  windowStartMs: number;
  count: number;
}

interface DailyCounter {
  dayKey: string;
  count: number;
}

const ONE_HOUR_MS = 60 * 60 * 1000;
const MAX_TRACKED_KEYS = 4096;

export class DownloadLimiter {
  private readonly perKey = new Map<string, KeyWindow>();
  private daily: DailyCounter = { dayKey: '', count: 0 };

  checkAndConsume(
    apiKeyId: string,
    cfg: DownloadLimitConfig,
    nowMs: number = Date.now(),
  ): DownloadLimitResult {
    const dayKey = new Date(nowMs).toISOString().slice(0, 10);
    if (this.daily.dayKey !== dayKey) {
      this.daily = { dayKey, count: 0 };
    }

    if (cfg.globalDaily > 0 && this.daily.count >= cfg.globalDaily) {
      const nextMidnightMs = Date.parse(`${dayKey}T00:00:00.000Z`) + 24 * ONE_HOUR_MS;
      const retryAfterSeconds = Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1000));
      return {
        allowed: false,
        reason: 'global_daily_limit',
        retryAfterSeconds,
        remainingKeyHourly: Math.max(0, cfg.perKeyHourly),
        remainingGlobalDaily: 0,
      };
    }

    const existing = this.perKey.get(apiKeyId);
    const activeWindow: KeyWindow =
      existing && nowMs - existing.windowStartMs < ONE_HOUR_MS
        ? existing
        : { windowStartMs: nowMs, count: 0 };

    if (cfg.perKeyHourly > 0 && activeWindow.count >= cfg.perKeyHourly) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((activeWindow.windowStartMs + ONE_HOUR_MS - nowMs) / 1000),
      );
      return {
        allowed: false,
        reason: 'key_hourly_limit',
        retryAfterSeconds,
        remainingKeyHourly: 0,
        remainingGlobalDaily:
          cfg.globalDaily > 0 ? Math.max(0, cfg.globalDaily - this.daily.count) : 0,
      };
    }

    if (this.perKey.size >= MAX_TRACKED_KEYS && !this.perKey.has(apiKeyId)) {
      this.pruneExpired(nowMs);
    }

    activeWindow.count += 1;
    this.perKey.set(apiKeyId, activeWindow);
    this.daily.count += 1;

    return {
      allowed: true,
      retryAfterSeconds: 0,
      remainingKeyHourly:
        cfg.perKeyHourly > 0 ? Math.max(0, cfg.perKeyHourly - activeWindow.count) : 0,
      remainingGlobalDaily:
        cfg.globalDaily > 0 ? Math.max(0, cfg.globalDaily - this.daily.count) : 0,
    };
  }

  private pruneExpired(nowMs: number): void {
    for (const [k, win] of this.perKey) {
      if (nowMs - win.windowStartMs >= ONE_HOUR_MS) {
        this.perKey.delete(k);
      }
    }
    if (this.perKey.size >= MAX_TRACKED_KEYS) {
      this.perKey.clear();
    }
  }
}
