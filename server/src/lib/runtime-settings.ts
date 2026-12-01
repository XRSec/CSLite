import type { ReleaseStorageConfigDTO, ReleaseStorageProvider } from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver } from '../db/driver';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  MAX_LOG_RETENTION_DAYS,
  normalizeRetentionDays,
} from './cleanup';
import type { StoredReleaseStorageSettings } from './oss-providers';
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

  releaseStorage: StoredReleaseStorageSettings;
}

const VALID_STORAGE_PROVIDERS = new Set<ReleaseStorageProvider>([
  'r2',
  'tencent_cos',
  'aliyun_oss',
  's3',
  'github',
]);

export const DEFAULT_RELEASE_MAX_VERSIONS = 5;

export function defaultReleaseStorageSettings(config?: AppConfig): StoredReleaseStorageSettings {
  return {
    provider: 'r2',
    bucket: '',
    region: '',
    endpoint: '',
    custom_host: '',
    scheme: 'auto',
    prefix: 'releases',
    path_style: false,
    direct_redirect: false,
    access_key: '',
    secret_key: '',
    max_versions: DEFAULT_RELEASE_MAX_VERSIONS,
    rate_limit_key_hourly: config?.downloadPerKeyHourly ?? 10,
    rate_limit_global_daily: config?.downloadGlobalDaily ?? 500,
  };
}

export function parseReleaseStorageSettings(
  raw: string,
  config?: AppConfig,
): StoredReleaseStorageSettings {
  const base = defaultReleaseStorageSettings(config);
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object') return base;
    const provider =
      typeof obj.provider === 'string' && VALID_STORAGE_PROVIDERS.has(obj.provider as ReleaseStorageProvider)
        ? (obj.provider as ReleaseStorageProvider)
        : 'r2';
    const maxVersions = normalizeIntRange(obj.max_versions, 0, 100);
    const keyHourly = normalizeIntRange(obj.rate_limit_key_hourly, 0, 10000);
    const globalDaily = normalizeIntRange(obj.rate_limit_global_daily, 0, 100000);
    return {
      provider,
      bucket: typeof obj.bucket === 'string' ? obj.bucket.trim() : '',
      region: typeof obj.region === 'string' ? obj.region.trim() : '',
      endpoint: typeof obj.endpoint === 'string' ? obj.endpoint.trim() : '',
      custom_host: typeof obj.custom_host === 'string' ? obj.custom_host.trim() : '',
      scheme: obj.scheme === 'http' || obj.scheme === 'https' ? obj.scheme : 'auto',
      prefix: typeof obj.prefix === 'string' ? obj.prefix.trim() : 'releases',
      path_style: obj.path_style === true,
      direct_redirect: obj.direct_redirect === true,
      access_key: typeof obj.access_key === 'string' ? obj.access_key.trim() : '',
      secret_key: typeof obj.secret_key === 'string' ? obj.secret_key.trim() : '',
      max_versions: maxVersions ?? base.max_versions,
      rate_limit_key_hourly: keyHourly ?? base.rate_limit_key_hourly,
      rate_limit_global_daily: globalDaily ?? base.rate_limit_global_daily,
    };
  } catch {
    return base;
  }
}

export function toReleaseStorageDTO(
  cfg: StoredReleaseStorageSettings,
  r2Bound: boolean,
): ReleaseStorageConfigDTO {
  return {
    provider: cfg.provider,
    bucket: cfg.bucket,
    region: cfg.region,
    endpoint: cfg.endpoint,
    custom_host: cfg.custom_host,
    scheme: cfg.scheme,
    prefix: cfg.prefix,
    path_style: cfg.path_style,
    direct_redirect: cfg.direct_redirect,
    access_key: cfg.access_key,
    secret_key_configured: Boolean(cfg.secret_key),
    max_versions: cfg.max_versions,
    rate_limit_key_hourly: cfg.rate_limit_key_hourly,
    rate_limit_global_daily: cfg.rate_limit_global_daily,
    r2_bound: r2Bound,
  };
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
  let releaseStorage = defaultReleaseStorageSettings(config);

  try {
    const rows = await driver.all<{ key_name: string; value: string }>(
      "SELECT key_name, value FROM system_settings WHERE key_name IN ('allow_registration', 'auto_upgrade', 'github_token', 'heartbeat_interval', 'poll_interval', 'timezone', 'log_retention_days', 'log_cleanup_last_run', 'release_storage')",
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
      } else if (r.key_name === 'release_storage' && r.value.trim()) {
        releaseStorage = parseReleaseStorageSettings(r.value, config);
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
    releaseStorage,
  };
}
