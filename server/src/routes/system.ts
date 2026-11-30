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
  normalizeBooleanSetting,
  normalizeGithubToken,
  normalizeHeartbeatInterval,
  normalizePollInterval,
  resolveRuntimeConfig,
} from '../lib/runtime-settings';
import { isValidTimeZone } from '../lib/timezone';
import { requireAdmin, requireAuth, type AppEnv } from '../middleware/auth';

async function buildSystemInfoDTO(driver: SqlDriver, config: AppConfig): Promise<SystemInfoDTO> {
  const rt = await resolveRuntimeConfig(driver, config);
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
    server_time: new Date().toISOString(),
  };
}

export function createSystemRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.get('/info', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    return ok(c, await buildSystemInfoDTO(driver, config));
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
      body.github_token === undefined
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

    return ok(c, await buildSystemInfoDTO(driver, config), 'System settings updated');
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
