import type { AppConfig } from '../config';
import type { SqlDriver } from '../db/driver';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  MAX_LOG_RETENTION_DAYS,
  normalizeRetentionDays,
} from './cleanup';
import { normalizeTimeZone } from './timezone';

export type SettingSource = 'setting' | 'env' | 'default';

export const MIN_HEARTBEAT_INTERVAL = 10;
export const MAX_HEARTBEAT_INTERVAL = 3600;
export const DEFAULT_HEARTBEAT_INTERVAL = 60;

export const MIN_POLL_INTERVAL = 1;
export const MAX_POLL_INTERVAL = 300;
export const DEFAULT_POLL_INTERVAL = 10;

export interface ResolvedRuntimeConfig {
  allowRegistration: boolean;
  allowRegistrationSource: SettingSource;
  envAllowRegistration: boolean | null;

  autoUpgrade: boolean;
  autoUpgradeSource: SettingSource;
  envAutoUpgrade: boolean | null;

  githubToken: string | undefined;
  githubTokenConfigured: boolean;
  githubTokenSource: SettingSource;
  envGithubTokenConfigured: boolean;

  heartbeatInterval: number;
  heartbeatIntervalSource: SettingSource;
  envHeartbeatInterval: number | null;

  pollInterval: number;
  pollIntervalSource: SettingSource;
  envPollInterval: number | null;

  timezone: string;
  timezoneSource: SettingSource;
  envTimezone: string | null;

  logRetentionDays: number;
  logRetentionSource: SettingSource;
  envLogRetentionDays: number | null;
  lastCleanupAt: string | null;
}

export function normalizeIntRange(val: unknown, min: number, max: number): number | null {
  if (typeof val === 'number') {
    return Number.isInteger(val) && val >= min && val <= max ? val : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : null;
  }
  return null;
}

export function normalizeHeartbeatInterval(val: unknown): number | null {
  return normalizeIntRange(val, MIN_HEARTBEAT_INTERVAL, MAX_HEARTBEAT_INTERVAL);
}

export function normalizePollInterval(val: unknown): number | null {
  return normalizeIntRange(val, MIN_POLL_INTERVAL, MAX_POLL_INTERVAL);
}

export function normalizeBooleanSetting(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (val === 1) return true;
    if (val === 0) return false;
    return null;
  }
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  return null;
}

export function normalizeGithubToken(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) return null;
  return trimmed;
}

/**
 * Resolves all overridable runtime settings in a single query:
 * DB system_settings > environment variable > system default.
 */
export async function resolveRuntimeConfig(
  driver: SqlDriver,
  config: AppConfig,
): Promise<ResolvedRuntimeConfig> {
  const envAllowReg =
    typeof config.envAllowRegistration === 'boolean' ? config.envAllowRegistration : null;
  const envAutoUpgrade =
    typeof config.envAutoUpgrade === 'boolean' ? config.envAutoUpgrade : null;
  const envGithubToken = normalizeGithubToken(config.githubToken);
  const envHb = normalizeHeartbeatInterval(config.envHeartbeatInterval);
  const envPoll = normalizePollInterval(config.envPollInterval);
  const envTz = normalizeTimeZone(config.timezone) ?? null;
  const envRet =
    typeof config.envLogRetentionDays === 'number' &&
    config.envLogRetentionDays >= 0 &&
    config.envLogRetentionDays <= MAX_LOG_RETENTION_DAYS
      ? config.envLogRetentionDays
      : null;

  let setAllowReg: boolean | null = null;
  let setAutoUpgrade: boolean | null = null;
  let setGithubToken: string | null = null;
  let setHb: number | null = null;
  let setPoll: number | null = null;
  let setTz: string | null = null;
  let setRet: number | null = null;
  let lastCleanupAt: string | null = null;

  try {
    const rows = await driver.all<{ key_name: string; value: string }>(
      "SELECT key_name, value FROM system_settings WHERE key_name IN ('allow_registration', 'auto_upgrade', 'github_token', 'heartbeat_interval', 'poll_interval', 'timezone', 'log_retention_days', 'log_cleanup_last_run')",
    );
    for (const r of rows) {
      if (r.key_name === 'allow_registration') {
        setAllowReg = normalizeBooleanSetting(r.value);
      } else if (r.key_name === 'auto_upgrade') {
        setAutoUpgrade = normalizeBooleanSetting(r.value);
      } else if (r.key_name === 'github_token') {
        setGithubToken = normalizeGithubToken(r.value);
      } else if (r.key_name === 'heartbeat_interval') {
        setHb = normalizeHeartbeatInterval(r.value);
      } else if (r.key_name === 'poll_interval') {
        setPoll = normalizePollInterval(r.value);
      } else if (r.key_name === 'timezone') {
        setTz = normalizeTimeZone(r.value);
      } else if (r.key_name === 'log_retention_days') {
        setRet = normalizeRetentionDays(r.value);
      } else if (r.key_name === 'log_cleanup_last_run' && r.value.trim()) {
        lastCleanupAt = r.value.trim();
      }
    }
  } catch {
    // system_settings may be empty or absent during early boot
  }

  const allowRegistrationSource: SettingSource =
    setAllowReg !== null ? 'setting' : envAllowReg !== null ? 'env' : 'default';
  const allowRegistration =
    setAllowReg !== null ? setAllowReg : envAllowReg !== null ? envAllowReg : config.allowRegistration;

  const autoUpgradeSource: SettingSource =
    setAutoUpgrade !== null ? 'setting' : envAutoUpgrade !== null ? 'env' : 'default';
  const autoUpgrade =
    setAutoUpgrade !== null ? setAutoUpgrade : envAutoUpgrade !== null ? envAutoUpgrade : config.autoUpgrade;

  const githubTokenSource: SettingSource = setGithubToken ? 'setting' : envGithubToken ? 'env' : 'default';
  const githubToken = setGithubToken ?? envGithubToken ?? undefined;
  const githubTokenConfigured = Boolean(githubToken);
  const envGithubTokenConfigured = Boolean(envGithubToken);

  const heartbeatIntervalSource: SettingSource =
    setHb !== null ? 'setting' : envHb !== null ? 'env' : 'default';
  const heartbeatInterval =
    setHb !== null
      ? setHb
      : envHb !== null
        ? envHb
        : normalizeHeartbeatInterval(config.heartbeatInterval) ?? DEFAULT_HEARTBEAT_INTERVAL;

  const pollIntervalSource: SettingSource =
    setPoll !== null ? 'setting' : envPoll !== null ? 'env' : 'default';
  const pollInterval =
    setPoll !== null
      ? setPoll
      : envPoll !== null
        ? envPoll
        : normalizePollInterval(config.pollInterval) ?? DEFAULT_POLL_INTERVAL;

  const timezoneSource: SettingSource = setTz ? 'setting' : envTz ? 'env' : 'default';
  const timezone = setTz ?? envTz ?? 'UTC';

  const logRetentionSource: SettingSource =
    setRet !== null ? 'setting' : envRet !== null ? 'env' : 'default';
  const logRetentionDays =
    setRet !== null
      ? setRet
      : envRet !== null
        ? envRet
        : normalizeRetentionDays(config.logRetentionDays) ?? DEFAULT_LOG_RETENTION_DAYS;

  return {
    allowRegistration,
    allowRegistrationSource,
    envAllowRegistration: envAllowReg,
    autoUpgrade,
    autoUpgradeSource,
    envAutoUpgrade,
    githubToken,
    githubTokenConfigured,
    githubTokenSource,
    envGithubTokenConfigured,
    heartbeatInterval,
    heartbeatIntervalSource,
    envHeartbeatInterval: envHb,
    pollInterval,
    pollIntervalSource,
    envPollInterval: envPoll,
    timezone,
    timezoneSource,
    envTimezone: envTz,
    logRetentionDays,
    logRetentionSource,
    envLogRetentionDays: envRet,
    lastCleanupAt,
  };
}
