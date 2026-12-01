import { normalizeTimeZone } from './lib/timezone';
import { BUNDLED_AGENT_VERSION } from './scripts-bundle';

export type RuntimeKind = 'node' | 'cloudflare-worker' | 'scf';

export interface AppConfig {
  runtime: RuntimeKind;
  version: string;
  agentVersion: string;
  githubToken?: string;
  githubRepo: string;
  adminUsername: string;
  adminPassword: string;
  allowRegistration: boolean;
  envAllowRegistration?: boolean;
  autoUpgrade: boolean;
  envAutoUpgrade?: boolean;
  heartbeatInterval: number;
  envHeartbeatInterval?: number;
  pollInterval: number;
  envPollInterval?: number;
  sessionTtlSeconds: number;
  cookieSecure?: boolean;
  publicBaseUrl?: string;
  agentBaseUrl?: string;
  forceWebHttps: boolean;
  encryptionKey?: string;
  originSecret?: string;
  originSecretHeader: string;
  timezone?: string;
  envLogRetentionDays?: number;
  logRetentionDays: number;
  defaultTimeoutSeconds: number;
  maxPayloadBytes: number;
  maxOutputBytes: number;
  downloadPerKeyHourly: number;
  downloadGlobalDaily: number;
}

function parsePositiveInt(val: string | undefined, fallback: number): number {
  if (!val) return fallback;
  const parsed = Number.parseInt(val, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveInt(val: string | undefined): number | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalBool(val: string | undefined): boolean | undefined {
  if (val === undefined || val === '') return undefined;
  const lower = val.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return undefined;
}

/**
 * Builds runtime-independent configuration from environment bindings.
 */
export function buildConfig(
  env: Record<string, string | undefined>,
  runtime: RuntimeKind,
): AppConfig {
  const envAllowRegistration = parseOptionalBool(env.CSLITE_ALLOW_REGISTRATION);
  const envAutoUpgrade = parseOptionalBool(env.CSLITE_AUTO_UPGRADE);
  const envHeartbeatInterval = parseOptionalPositiveInt(env.CSLITE_HEARTBEAT_INTERVAL);
  const envPollInterval = parseOptionalPositiveInt(env.CSLITE_POLL_INTERVAL);
  const publicBaseUrl =
    (env.PUBLIC_BASE_URL?.trim() || env.CSLITE_PUBLIC_BASE_URL?.trim() || '').replace(/\/+$/, '') ||
    undefined;
  const agentBaseUrl =
    (env.CSLITE_AGENT_BASE_URL?.trim() || '').replace(/\/+$/, '') || undefined;
  const forceWebHttps = parseOptionalBool(env.CSLITE_FORCE_WEB_HTTPS) ?? false;
  const encryptionKey =
    env.CSLITE_ENCRYPTION_KEY?.trim() || env.CSLITE_SECRET?.trim() || undefined;
  const originSecret = env.CSLITE_ORIGIN_SECRET?.trim() || undefined;
  const originSecretHeader =
    env.CSLITE_ORIGIN_SECRET_HEADER?.trim().toLowerCase() || 'x-cslite-origin-secret';
  const timezone =
    normalizeTimeZone(env.CSLITE_TIMEZONE) ?? normalizeTimeZone(env.TZ) ?? undefined;
  const rawRetention = env.CSLITE_LOG_RETENTION_DAYS?.trim();
  const envLogRetentionDays =
    rawRetention !== undefined && /^\d+$/.test(rawRetention)
      ? Math.min(3650, Number.parseInt(rawRetention, 10))
      : undefined;
  return {
    runtime,
    version: env.CSLITE_VERSION || '4.0.0',
    agentVersion: env.CSLITE_AGENT_VERSION?.trim() || BUNDLED_AGENT_VERSION || 'v1.3.0',
    githubToken: env.CSLITE_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || undefined,
    githubRepo: env.CSLITE_GITHUB_REPO?.trim() || 'XRSec/Cslite',
    adminUsername: env.CSLITE_ADMIN_USERNAME || 'admin',
    adminPassword: env.CSLITE_ADMIN_PASSWORD || 'admin',
    allowRegistration: envAllowRegistration ?? true,
    envAllowRegistration,
    autoUpgrade: envAutoUpgrade ?? true,
    envAutoUpgrade,
    heartbeatInterval: envHeartbeatInterval ?? 60,
    envHeartbeatInterval,
    pollInterval: envPollInterval ?? 10,
    envPollInterval,
    sessionTtlSeconds: parsePositiveInt(env.CSLITE_SESSION_TTL, 7 * 24 * 3600),
    cookieSecure: parseOptionalBool(env.CSLITE_COOKIE_SECURE),
    publicBaseUrl,
    agentBaseUrl,
    forceWebHttps,
    encryptionKey,
    originSecret,
    originSecretHeader,
    timezone,
    envLogRetentionDays,
    logRetentionDays: envLogRetentionDays ?? 30,
    defaultTimeoutSeconds: parsePositiveInt(env.CSLITE_DEFAULT_TIMEOUT, 1800),
    maxPayloadBytes: 1024 * 1024,
    maxOutputBytes: 256 * 1024,
    downloadPerKeyHourly: parsePositiveInt(env.CSLITE_DOWNLOAD_KEY_HOURLY_LIMIT, 10),
    downloadGlobalDaily: parsePositiveInt(env.CSLITE_DOWNLOAD_GLOBAL_DAILY_LIMIT, 500),
  };
}
