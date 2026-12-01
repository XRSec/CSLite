import { Hono, type Context } from 'hono';
import {
  ErrorCode,
  type SystemCleanupRequest,
  type SystemInfoDTO,
  type UpdateSystemSettingsRequest,
} from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver, SqlStatement } from '../db/driver';
import {
  normalizeRetentionDays,
  resolveRetentionConfig,
  runLogRetentionCleanup,
} from '../lib/cleanup';
import { clearReleaseDigestCache } from '../lib/github-release';
import { writeAuditLog } from '../lib/reconcile';
import { fail, getClientIp, ok, readJsonBody } from '../lib/response';
import {
  defaultReleaseStorageSettings,
  normalizeBooleanSetting,
  normalizeGithubToken,
  normalizeHeartbeatInterval,
  normalizeIntRange,
  normalizePollInterval,
  parseReleaseStorageSettings,
  resolveRuntimeConfig,
  toReleaseStorageDTO,
} from '../lib/runtime-settings';
import { isValidTimeZone } from '../lib/timezone';
import { requireAdmin, requireAuth, type AppEnv } from '../middleware/auth';

const ALLOWED_PROVIDERS = new Set(['r2', 'tencent_cos', 'aliyun_oss', 's3', 'github']);

async function buildSystemInfoDTO(
  driver: SqlDriver,
  config: AppConfig,
  opts?: { r2Bound?: boolean; includeStorageSecretsMeta?: boolean },
): Promise<SystemInfoDTO> {
  const rt = await resolveRuntimeConfig(driver, config);
  const r2Bound = Boolean(opts?.r2Bound);
  return {
    version: config.version,
    agent_version: config.agentVersion,
    runtime: config.runtime,
    db_dialect: driver.dialect,
    allow_registration: rt.allowRegistration,
    allow_registration_source: rt.allowRegistrationSource,
    env_allow_registration: rt.envAllowRegistration,
    auto_upgrade: rt.autoUpgrade,
    auto_upgrade_source: rt.autoUpgradeSource,
    env_auto_upgrade: rt.envAutoUpgrade,
    github_token_configured: rt.githubTokenConfigured,
    github_token_source: rt.githubTokenSource,
    env_github_token_configured: rt.envGithubTokenConfigured,
    heartbeat_interval: rt.heartbeatInterval,
    heartbeat_interval_source: rt.heartbeatIntervalSource,
    env_heartbeat_interval: rt.envHeartbeatInterval,
    poll_interval: rt.pollInterval,
    poll_interval_source: rt.pollIntervalSource,
    env_poll_interval: rt.envPollInterval,
    timezone: rt.timezone,
    timezone_source: rt.timezoneSource,
    env_timezone: rt.envTimezone,
    log_retention_days: rt.logRetentionDays,
    log_retention_source: rt.logRetentionSource,
    env_log_retention_days: rt.envLogRetentionDays,
    last_cleanup_at: rt.lastCleanupAt,
    release_storage: opts?.includeStorageSecretsMeta
      ? toReleaseStorageDTO(rt.releaseStorage, r2Bound)
      : {
          provider: rt.releaseStorage.provider,
          bucket: '',
          region: '',
          endpoint: '',
          custom_host: '',
          scheme: rt.releaseStorage.scheme,
          prefix: '',
          path_style: false,
          direct_redirect: false,
          access_key: '',
          secret_key_configured: Boolean(rt.releaseStorage.secret_key),
          max_versions: rt.releaseStorage.max_versions,
          rate_limit_key_hourly: rt.releaseStorage.rate_limit_key_hourly,
          rate_limit_global_daily: rt.releaseStorage.rate_limit_global_daily,
          r2_bound: r2Bound,
        },
    server_time: new Date().toISOString(),
  };
}

export function createSystemRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.get('/info', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    return ok(
      c,
      await buildSystemInfoDTO(driver, config, {
        r2Bound: Boolean(c.get('releaseStore')),
        includeStorageSecretsMeta: false,
      }),
    );
  });

  router.get('/release-storage', requireAuth, requireAdmin, async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const rt = await resolveRuntimeConfig(driver, config);
    return ok(c, toReleaseStorageDTO(rt.releaseStorage, Boolean(c.get('releaseStore'))));
  });

  const handleUpdateSettings = async (c: Context<AppEnv>) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const user = c.get('user');

    const body = await readJsonBody<Partial<UpdateSystemSettingsRequest>>(
      c,
      config.maxPayloadBytes,
    );

    if (
      body.timezone === undefined &&
      body.log_retention_days === undefined &&
      body.heartbeat_interval === undefined &&
      body.poll_interval === undefined &&
      body.allow_registration === undefined &&
      body.auto_upgrade === undefined &&
      body.github_token === undefined &&
      body.release_storage === undefined
    ) {
      return fail(
        c,
        ErrorCode.VALIDATION_ERROR,
        'At least one setting field must be provided',
        400,
      );
    }

    const nowIso = new Date().toISOString();
    const stmts: SqlStatement[] = [];
    const auditDetail: Record<string, unknown> = {};

    if (body.timezone !== undefined) {
      if (body.timezone === null || (typeof body.timezone === 'string' && !body.timezone.trim())) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'timezone'" });
        auditDetail.timezone = null;
      } else if (typeof body.timezone === 'string') {
        const trimmed = body.timezone.trim();
        if (!isValidTimeZone(trimmed)) {
          return fail(c, ErrorCode.VALIDATION_ERROR, `Invalid IANA timezone: "${trimmed}"`, 400);
        }
        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'timezone'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('timezone', ?, ?)",
            params: [trimmed, nowIso],
          },
        );
        auditDetail.timezone = trimmed;
      } else {
        return fail(
          c,
          ErrorCode.VALIDATION_ERROR,
          'timezone must be a valid IANA timezone string or null',
          400,
        );
      }
    }

    if (body.log_retention_days !== undefined) {
      if (body.log_retention_days === null) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'log_retention_days'" });
        auditDetail.log_retention_days = null;
      } else {
        const days = normalizeRetentionDays(body.log_retention_days);
        if (days === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'log_retention_days must be an integer between 0 and 3650',
            400,
          );
        }
        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'log_retention_days'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('log_retention_days', ?, ?)",
            params: [String(days), nowIso],
          },
        );
        auditDetail.log_retention_days = days;
      }
    }

    if (body.heartbeat_interval !== undefined) {
      if (body.heartbeat_interval === null) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'heartbeat_interval'" });
        auditDetail.heartbeat_interval = null;
      } else {
        const hb = normalizeHeartbeatInterval(body.heartbeat_interval);
        if (hb === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'heartbeat_interval must be an integer between 10 and 3600 seconds',
            400,
          );
        }
        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'heartbeat_interval'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('heartbeat_interval', ?, ?)",
            params: [String(hb), nowIso],
          },
        );
        auditDetail.heartbeat_interval = hb;
      }
    }

    if (body.poll_interval !== undefined) {
      if (body.poll_interval === null) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'poll_interval'" });
        auditDetail.poll_interval = null;
      } else {
        const poll = normalizePollInterval(body.poll_interval);
        if (poll === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'poll_interval must be an integer between 1 and 300 seconds',
            400,
          );
        }
        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'poll_interval'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('poll_interval', ?, ?)",
            params: [String(poll), nowIso],
          },
        );
        auditDetail.poll_interval = poll;
      }
    }

    const applyBooleanSetting = (
      key: 'allow_registration' | 'auto_upgrade',
      rawVal: boolean | null | undefined,
    ): Response | null => {
      if (rawVal === undefined) return null;
      if (rawVal === null) {
        stmts.push({ sql: `DELETE FROM system_settings WHERE key_name = '${key}'` });
        auditDetail[key] = null;
        return null;
      }
      const parsed = normalizeBooleanSetting(rawVal);
      if (parsed === null) {
        return fail(c, ErrorCode.VALIDATION_ERROR, `${key} must be a boolean or null`, 400);
      }
      stmts.push(
        { sql: `DELETE FROM system_settings WHERE key_name = '${key}'` },
        {
          sql: `INSERT INTO system_settings (key_name, value, updated_at) VALUES ('${key}', ?, ?)`,
          params: [parsed ? 'true' : 'false', nowIso],
        },
      );
      auditDetail[key] = parsed;
      return null;
    };

    const allowRegErr = applyBooleanSetting('allow_registration', body.allow_registration);
    if (allowRegErr) return allowRegErr;
    const autoUpgErr = applyBooleanSetting('auto_upgrade', body.auto_upgrade);
    if (autoUpgErr) return autoUpgErr;

    if (body.github_token !== undefined) {
      if (body.github_token === null || (typeof body.github_token === 'string' && !body.github_token.trim())) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'github_token'" });
        auditDetail.github_token = null;
      } else {
        const tok = normalizeGithubToken(body.github_token);
        if (!tok) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'github_token must be a non-empty token string without whitespace',
            400,
          );
        }
        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'github_token'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('github_token', ?, ?)",
            params: [tok, nowIso],
          },
        );
        auditDetail.github_token = 'configured';
      }
    }

    if (body.release_storage !== undefined) {
      if (body.release_storage === null) {
        stmts.push({ sql: "DELETE FROM system_settings WHERE key_name = 'release_storage'" });
        auditDetail.release_storage = null;
      } else if (typeof body.release_storage === 'object') {
        const inp = body.release_storage;
        const provider = typeof inp.provider === 'string' ? inp.provider.trim() : '';
        if (!ALLOWED_PROVIDERS.has(provider)) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'release_storage.provider must be one of r2, tencent_cos, aliyun_oss, s3, github',
            400,
          );
        }

        const existingRow = await driver.get<{ value: string }>(
          "SELECT value FROM system_settings WHERE key_name = 'release_storage' LIMIT 1",
        );
        const existingCfg = existingRow?.value
          ? parseReleaseStorageSettings(existingRow.value, config)
          : defaultReleaseStorageSettings(config);

        const maxVersions =
          inp.max_versions !== undefined
            ? normalizeIntRange(inp.max_versions, 0, 100)
            : existingCfg.max_versions;
        if (maxVersions === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'release_storage.max_versions must be an integer between 0 and 100',
            400,
          );
        }

        const keyHourly =
          inp.rate_limit_key_hourly !== undefined
            ? normalizeIntRange(inp.rate_limit_key_hourly, 0, 10000)
            : existingCfg.rate_limit_key_hourly;
        if (keyHourly === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'release_storage.rate_limit_key_hourly must be an integer between 0 and 10000',
            400,
          );
        }

        const globalDaily =
          inp.rate_limit_global_daily !== undefined
            ? normalizeIntRange(inp.rate_limit_global_daily, 0, 100000)
            : existingCfg.rate_limit_global_daily;
        if (globalDaily === null) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'release_storage.rate_limit_global_daily must be an integer between 0 and 100000',
            400,
          );
        }

        const nextCfg = {
          provider: provider as ReturnType<typeof defaultReleaseStorageSettings>['provider'],
          bucket: typeof inp.bucket === 'string' ? inp.bucket.trim() : existingCfg.bucket,
          region: typeof inp.region === 'string' ? inp.region.trim() : existingCfg.region,
          endpoint: typeof inp.endpoint === 'string' ? inp.endpoint.trim() : existingCfg.endpoint,
          custom_host:
            typeof inp.custom_host === 'string' ? inp.custom_host.trim() : existingCfg.custom_host,
          scheme:
            inp.scheme === 'auto' || inp.scheme === 'http' || inp.scheme === 'https'
              ? inp.scheme
              : existingCfg.scheme,
          prefix: typeof inp.prefix === 'string' ? inp.prefix.trim() : existingCfg.prefix,
          path_style:
            typeof inp.path_style === 'boolean' ? inp.path_style : existingCfg.path_style,
          direct_redirect:
            typeof inp.direct_redirect === 'boolean'
              ? inp.direct_redirect
              : existingCfg.direct_redirect,
          access_key:
            typeof inp.access_key === 'string' ? inp.access_key.trim() : existingCfg.access_key,
          secret_key:
            typeof inp.secret_key === 'string' && inp.secret_key.trim()
              ? inp.secret_key.trim()
              : existingCfg.secret_key,
          max_versions: maxVersions,
          rate_limit_key_hourly: keyHourly,
          rate_limit_global_daily: globalDaily,
        };

        if (provider === 'tencent_cos' || provider === 'aliyun_oss' || provider === 's3') {
          if (!nextCfg.bucket || !nextCfg.access_key || !nextCfg.secret_key) {
            return fail(
              c,
              ErrorCode.VALIDATION_ERROR,
              `bucket, access_key, and secret_key are required for ${provider}`,
              400,
            );
          }
        }

        stmts.push(
          { sql: "DELETE FROM system_settings WHERE key_name = 'release_storage'" },
          {
            sql: "INSERT INTO system_settings (key_name, value, updated_at) VALUES ('release_storage', ?, ?)",
            params: [JSON.stringify(nextCfg), nowIso],
          },
        );
        auditDetail.release_storage = {
          provider: nextCfg.provider,
          bucket: nextCfg.bucket,
          region: nextCfg.region,
          scheme: nextCfg.scheme,
          secret_key_configured: Boolean(nextCfg.secret_key),
        };
      } else {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid release_storage payload', 400);
      }
    }

    if (stmts.length > 0) {
      await driver.batch(stmts);
    }
    if (body.github_token !== undefined) {
      clearReleaseDigestCache();
    }

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'update_system_settings',
      targetId: 'system',
      ip: getClientIp(c),
      detail: JSON.stringify(auditDetail),
      timestamp: nowIso,
    });

    return ok(
      c,
      await buildSystemInfoDTO(driver, config, {
        r2Bound: Boolean(c.get('releaseStore')),
        includeStorageSecretsMeta: true,
      }),
      'System settings updated',
    );
  };

  router.put('/settings', requireAuth, requireAdmin, handleUpdateSettings);
  router.patch('/settings', requireAuth, requireAdmin, handleUpdateSettings);

  router.post('/cleanup', requireAuth, requireAdmin, async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const user = c.get('user');

    const body = await readJsonBody<Partial<SystemCleanupRequest>>(c, config.maxPayloadBytes);
    let retentionDays: number;

    if (body.retention_days !== undefined) {
      const parsed = normalizeRetentionDays(body.retention_days);
      if (parsed === null || parsed < 1) {
        return fail(
          c,
          ErrorCode.VALIDATION_ERROR,
          'retention_days must be an integer between 1 and 3650',
          400,
        );
      }
      retentionDays = parsed;
    } else {
      const resolved = await resolveRetentionConfig(driver, config);
      if (resolved.retentionDays <= 0) {
        return fail(
          c,
          ErrorCode.VALIDATION_ERROR,
          'Log retention cleanup is currently disabled (log_retention_days=0); specify retention_days >= 1 for manual cleanup',
          400,
        );
      }
      retentionDays = resolved.retentionDays;
    }

    const result = await runLogRetentionCleanup(driver, retentionDays);

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'run_log_cleanup',
      targetId: 'system',
      ip: getClientIp(c),
      detail: JSON.stringify({
        retention_days: result.retention_days,
        cutoff_at: result.cutoff_at,
        deleted: result.deleted,
      }),
      timestamp: result.ran_at,
    });

    return ok(c, result, 'Log cleanup completed');
  });

  return router;
}
