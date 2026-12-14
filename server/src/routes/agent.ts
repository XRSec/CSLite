import { Hono, type Context } from 'hono';
import {
  ErrorCode,
  UserRole,
  type AgentHeartbeatRequest,
  type AgentPollCommandsRequest,
  type AgentRegisterRequest,
  type AgentResultRequest,
  type AgentUpgradeStatusRequest,
  type CommandTask,
  type CommandType,
} from '../../../shared/types';
import type { SqlStatement } from '../db/driver';
import {
  hasPollTelemetry,
  materializeDueScheduledForDevice,
  persistAgentTelemetry,
  type AgentDeviceRow,
  type PollTelemetry,
} from '../lib/agent-sync';
import { recordDeviceUpgradeStatus } from '../lib/auto-upgrade';
import { maybeRunScheduledCleanup } from '../lib/cleanup';
import { generateId } from '../lib/crypto';
import { authenticateAgentRequest, failDeviceOrTombstone } from '../lib/device-helpers';
import { DownloadLimiter } from '../lib/download-limiter';
import { resolveActiveReleaseStore } from '../lib/oss-providers';
import {
  fetchOrFillReleaseAsset,
  isAllowedReleaseAsset,
  normalizeReleaseVersion,
  pruneOldReleaseVersions,
  ReleaseAssetError,
  syncReleaseAssetsToStore,
} from '../lib/release-download';
import {
  reapTimedOutExecutions,
  reconcileExecutionAndCommand,
  writeDeviceLog,
} from '../lib/reconcile';
import {
  decodeBase64Utf8,
  fail,
  getClientIp,
  ok,
  parseJsonSafe,
  readJsonBody,
  truncateUtf8Bytes,
} from '../lib/response';
import { resolveRuntimeConfig } from '../lib/runtime-settings';
import { authenticateApiKeyWithScope, type AppEnv } from '../middleware/auth';

interface QueuedTaskRow {
  id: string;
  execution_id: string;
  command_id: string;
  cmd_name: string;
  cmd_type: CommandType;
  cmd_schedule: string;
  cmd_content: string;
  cmd_timeout: number;
  cmd_shell: string;
  cmd_env_vars_json: string | null;
}

const LAST_SEEN_THROTTLE_MS = 30_000;
const downloadLimiter = new DownloadLimiter();

function extractApiKey(c: Context, bodyKey?: unknown): string {
  const headerKey = c.req.header('x-api-key')?.trim();
  if (headerKey) return headerKey;
  const auth = c.req.header('authorization')?.trim();
  if (auth?.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  if (typeof bodyKey === 'string' && bodyKey.trim()) {
    return bodyKey.trim();
  }
  const queryKey = c.req.query('api_key')?.trim();
  return queryKey || '';
}

async function handlePollCommands(
  c: Context<AppEnv>,
  agentId: string,
  rawLimit: unknown,
  rawApiKey: string,
  pollTelemetry?: PollTelemetry,
): Promise<Response> {
  const driver = c.get('driver');
  const config = c.get('config');
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  const auth = await authenticateAgentRequest(c, rawApiKey, nowIso);
  if (!auth.ok) return auth.response;
  const { keyAuth } = auth;
  const keyUser = keyAuth.user;

  if (!agentId) {
    return fail(c, ErrorCode.VALIDATION_ERROR, 'agent_id is required', 400);
  }

  const limitNum =
    typeof rawLimit === 'number'
      ? rawLimit
      : typeof rawLimit === 'string' && rawLimit.trim()
        ? Number.parseInt(rawLimit, 10)
        : 5;
  const limit = Number.isFinite(limitNum) ? Math.max(1, Math.min(20, Math.floor(limitNum))) : 5;

  const agentRow = await driver.get<AgentDeviceRow>(
    'SELECT a.id AS agent_id, a.device_id, d.name AS device_name, d.platform, d.owner_id, d.status AS device_status, d.last_seen AS device_last_seen, a.last_heartbeat, d.group_id, d.ip_address, d.agent_version, d.metrics_json, d.os_version, d.hostname FROM agents a INNER JOIN devices d ON d.id = a.device_id WHERE a.id = ? LIMIT 1',
    [agentId],
  );
  if (!agentRow) {
    return failDeviceOrTombstone(c, driver, { agentId }, 'Agent or device not found', nowIso);
  }
  if (keyAuth.boundDeviceId && agentRow.device_id !== keyAuth.boundDeviceId) {
    return fail(c, ErrorCode.FORBIDDEN, 'API key is bound to a different device', 403);
  }
  if (Number(agentRow.owner_id) !== keyUser.id && keyUser.role !== UserRole.ADMIN) {
    return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
  }

  const runtimeCfg = await resolveRuntimeConfig(driver, config);

  // 1. Lazy timeout reaper
  await reapTimedOutExecutions(driver, nowIso);

  // 2. Lazy cron & scheduled once materialization
  await materializeDueScheduledForDevice(
    driver,
    runtimeCfg.timezone,
    agentRow.device_id,
    agentRow.group_id,
    now,
    nowIso,
  );

  // 3. Atomic claim of up to `limit` queued results for this device
  const candidates = await driver.all<QueuedTaskRow>(
    "SELECT er.id, er.execution_id, er.command_id, c.name AS cmd_name, c.type AS cmd_type, c.schedule AS cmd_schedule, c.content AS cmd_content, c.timeout AS cmd_timeout, c.shell AS cmd_shell, c.env_vars_json AS cmd_env_vars_json FROM execution_results er INNER JOIN commands c ON c.id = er.command_id WHERE er.device_id = ? AND er.status = 'queued' AND c.status IN ('pending', 'running') ORDER BY er.created_at ASC LIMIT ?",
    [agentRow.device_id, limit],
  );

  const tasks: CommandTask[] = [];
  for (const row of candidates) {
    const timeoutSec =
      Number(row.cmd_timeout) > 0 ? Number(row.cmd_timeout) : config.defaultTimeoutSeconds;
    const timeoutAt = new Date(nowMs + timeoutSec * 1000).toISOString();

    const claim = await driver.run(
      "UPDATE execution_results SET status = 'running', started_at = ?, timeout_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'",
      [nowIso, timeoutAt, nowIso, row.id],
    );

    if (claim.changes === 1) {
      await driver.batch([
        {
          sql: "UPDATE executions SET status = 'running' WHERE id = ? AND status = 'queued'",
          params: [row.execution_id],
        },
        {
          sql: "UPDATE commands SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'",
          params: [nowIso, row.command_id],
        },
      ]);

      const envVars = parseJsonSafe<Record<string, string> | undefined>(
        row.cmd_env_vars_json,
        undefined,
      );
      tasks.push({
        result_id: row.id,
        command_id: row.command_id,
        execution_id: row.execution_id,
        name: row.cmd_name,
        type: row.cmd_type,
        schedule: row.cmd_schedule || undefined,
        content: row.cmd_content,
        timeout: timeoutSec,
        shell: row.cmd_shell || undefined,
        env_vars: envVars,
      });
    }
  }

  // 4. Persist telemetry immediately if carried, else throttled devices.last_seen (> 30s or offline)
  if (pollTelemetry && hasPollTelemetry(pollTelemetry)) {
    await persistAgentTelemetry(c, driver, agentRow, pollTelemetry, nowIso, runtimeCfg);
  } else {
    const lastSeenMs = agentRow.device_last_seen ? Date.parse(agentRow.device_last_seen) : 0;
    if (
      agentRow.device_status !== 'online' ||
      !agentRow.device_last_seen ||
      !Number.isFinite(lastSeenMs) ||
      nowMs - lastSeenMs > LAST_SEEN_THROTTLE_MS
    ) {
      await driver.run(
        "UPDATE devices SET last_seen = ?, status = 'online', updated_at = ? WHERE id = ?",
        [nowIso, nowIso, agentRow.device_id],
      );
    }
  }

  await maybeRunScheduledCleanup(driver, config, now);

  return ok(c, {
    commands: tasks,
    poll_interval: runtimeCfg.pollInterval,
    next_heartbeat: runtimeCfg.heartbeatInterval,
  });
}

export function createAgentRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.post('/register', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const body = await readJsonBody<Partial<AgentRegisterRequest>>(c, config.maxPayloadBytes);
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c, body.api_key);
    const auth = await authenticateAgentRequest(c, rawApiKey, nowIso, false);
    if (!auth.ok) return auth.response;
    const { keyAuth } = auth;
    const keyUser = keyAuth.user;

    const runtimeCfg = await resolveRuntimeConfig(driver, config);
    if (!runtimeCfg.allowRegistration) {
      return fail(c, ErrorCode.REGISTRATION_DISABLED, 'Agent registration is disabled', 403);
    }

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const platform = typeof body.platform === 'string' ? body.platform.trim().slice(0, 64) : '';
    const version = typeof body.version === 'string' ? body.version.trim().slice(0, 64) : '';
    const arch = typeof body.arch === 'string' ? body.arch.trim().slice(0, 64) : '';
    const osVersion =
      typeof body.os_version === 'string' ? body.os_version.trim().slice(0, 191) : '';
    const hostname = typeof body.hostname === 'string' ? body.hostname.trim().slice(0, 191) : '';
    let requestedDeviceId =
      typeof body.device_id === 'string' ? body.device_id.trim() : '';

    if (keyAuth.boundDeviceId) {
      if (requestedDeviceId && requestedDeviceId !== keyAuth.boundDeviceId) {
        return fail(c, ErrorCode.FORBIDDEN, 'API key is bound to a different device', 403);
      }
      requestedDeviceId = keyAuth.boundDeviceId;
    }

    if (name.length > 100 || !platform || !version || (!requestedDeviceId && !name)) {
      return fail(
        c,
        ErrorCode.VALIDATION_ERROR,
        requestedDeviceId
          ? 'platform and version are required'
          : 'name, platform, and version are required',
        400,
      );
    }

    const clientIp = getClientIp(c);

    if (requestedDeviceId) {
      const existingDevice = await driver.get<{
        id: string;
        name: string;
        owner_id: number;
        agent_id: string | null;
        platform: string;
        arch: string;
        os_version: string;
        hostname: string;
      }>(
        'SELECT id, name, owner_id, agent_id, platform, arch, os_version, hostname FROM devices WHERE id = ? LIMIT 1',
        [requestedDeviceId],
      );
      if (!existingDevice) {
        return failDeviceOrTombstone(c, driver, { deviceId: requestedDeviceId }, 'Pre-created device not found', nowIso);
      }
      if (Number(existingDevice.owner_id) !== keyUser.id && keyUser.role !== UserRole.ADMIN) {
        return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
      }

      const existingAgent = await driver.get<{ id: string }>(
        'SELECT id FROM agents WHERE device_id = ? LIMIT 1',
        [requestedDeviceId],
      );
      const agentId = existingAgent?.id || existingDevice.agent_id || generateId('agent');
      const nextName =
        existingDevice.name && (!name || name === hostname)
          ? existingDevice.name
          : name || existingDevice.name;
      const nextPlatform =
        platform && platform.toLowerCase() !== 'other' ? platform : existingDevice.platform;
      const nextArch = arch || existingDevice.arch;
      const nextOsVersion = osVersion || existingDevice.os_version;
      const nextHostname = hostname || existingDevice.hostname;

      const stmts: SqlStatement[] = [
        {
          sql: "UPDATE devices SET name = ?, platform = ?, arch = ?, os_version = ?, hostname = ?, status = 'online', ip_address = ?, agent_id = ?, agent_version = ?, last_seen = ?, updated_at = ? WHERE id = ?",
          params: [
            nextName,
            nextPlatform,
            nextArch,
            nextOsVersion,
            nextHostname,
            clientIp,
            agentId,
            version,
            nowIso,
            nowIso,
            requestedDeviceId,
          ],
        },
        existingAgent
          ? {
              sql: "UPDATE agents SET owner_id = ?, version = ?, status = 'active', last_heartbeat = ?, updated_at = ? WHERE id = ?",
              params: [keyUser.id, version, nowIso, nowIso, agentId],
            }
          : {
              sql: "INSERT INTO agents (id, device_id, owner_id, version, status, last_heartbeat, heartbeat_metrics, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, NULL, ?, ?)",
              params: [agentId, requestedDeviceId, keyUser.id, version, nowIso, nowIso, nowIso],
            },
      ];
      await driver.batch(stmts);

      await writeDeviceLog(
        driver,
        requestedDeviceId,
        'register',
        `Agent ${agentId} registered (${nextPlatform} ${version})`,
        { agent_id: agentId, ip_address: clientIp },
        nowIso,
      );

      return ok(c, {
        agent_id: agentId,
        device_id: requestedDeviceId,
        heartbeat_interval: runtimeCfg.heartbeatInterval,
        poll_interval: runtimeCfg.pollInterval,
      });
    }

    const deviceId = generateId('dev');
    const agentId = generateId('agent');

    await driver.batch([
      {
        sql: "INSERT INTO devices (id, name, platform, arch, os_version, hostname, status, owner_id, group_id, ip_address, agent_id, agent_version, metrics_json, last_seen, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'online', ?, NULL, ?, ?, ?, NULL, ?, NULL, ?, ?)",
        params: [
          deviceId,
          name,
          platform,
          arch,
          osVersion,
          hostname,
          keyUser.id,
          clientIp,
          agentId,
          version,
          nowIso,
          nowIso,
          nowIso,
        ],
      },
      {
        sql: "INSERT INTO agents (id, device_id, owner_id, version, status, last_heartbeat, heartbeat_metrics, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, NULL, ?, ?)",
        params: [agentId, deviceId, keyUser.id, version, nowIso, nowIso, nowIso],
      },
    ]);

    await writeDeviceLog(
      driver,
      deviceId,
      'register',
      `Agent ${agentId} registered (${platform} ${version})`,
      { agent_id: agentId, ip_address: clientIp },
      nowIso,
    );

    return ok(c, {
      agent_id: agentId,
      device_id: deviceId,
      heartbeat_interval: runtimeCfg.heartbeatInterval,
      poll_interval: runtimeCfg.pollInterval,
    });
  });

  router.post('/heartbeat', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const body = await readJsonBody<Partial<AgentHeartbeatRequest>>(c, config.maxPayloadBytes);
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c, body.api_key);
    const auth = await authenticateAgentRequest(c, rawApiKey, nowIso);
    if (!auth.ok) return auth.response;
    const { keyAuth } = auth;
    const keyUser = keyAuth.user;

    const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : '';
    if (!agentId) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'agent_id is required', 400);
    }

    const row = await driver.get<AgentDeviceRow>(
      'SELECT a.id AS agent_id, a.device_id, d.name AS device_name, d.platform, d.owner_id, d.status AS device_status, d.last_seen AS device_last_seen, a.last_heartbeat, d.group_id, d.ip_address, d.agent_version, d.metrics_json, d.os_version, d.hostname FROM agents a INNER JOIN devices d ON d.id = a.device_id WHERE a.id = ? LIMIT 1',
      [agentId],
    );
    if (!row) {
      const requestedDeviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
      return failDeviceOrTombstone(c, driver, { agentId, deviceId: requestedDeviceId || undefined }, 'Agent or device not found', nowIso);
    }
    if (
      keyAuth.boundDeviceId &&
      (row.device_id !== keyAuth.boundDeviceId ||
        (typeof body.device_id === 'string' &&
          body.device_id.trim() &&
          body.device_id.trim() !== keyAuth.boundDeviceId))
    ) {
      return fail(c, ErrorCode.FORBIDDEN, 'API key is bound to a different device', 403);
    }
    if (Number(row.owner_id) !== keyUser.id && keyUser.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const runtimeCfg = await resolveRuntimeConfig(driver, config);
    await persistAgentTelemetry(c, driver, row, body, nowIso, runtimeCfg);

    return ok(c, {
      status: 'ok' as const,
      next_heartbeat: runtimeCfg.heartbeatInterval,
      poll_interval: runtimeCfg.pollInterval,
    });
  });

  router.get('/commands', async (c) => {
    const agentId = c.req.query('agent_id')?.trim() || '';
    const limit = c.req.query('limit');
    const rawApiKey = extractApiKey(c);
    return handlePollCommands(c, agentId, limit, rawApiKey);
  });

  router.post('/commands', async (c) => {
    const body = await readJsonBody<Partial<AgentPollCommandsRequest>>(
      c,
      c.get('config').maxPayloadBytes,
    );
    const agentId =
      (typeof body.agent_id === 'string' ? body.agent_id.trim() : '') ||
      c.req.query('agent_id')?.trim() ||
      '';
    const limit = body.limit ?? c.req.query('limit');
    const rawApiKey = extractApiKey(c, body.api_key);
    return handlePollCommands(c, agentId, limit, rawApiKey, {
      metrics: body.metrics,
      ip_address: body.ip_address,
      version: body.version,
      os_version: body.os_version,
      hostname: body.hostname,
    });
  });

  router.post('/result', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const body = await readJsonBody<Partial<AgentResultRequest>>(c, config.maxPayloadBytes);
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c, body.api_key);
    const auth = await authenticateAgentRequest(c, rawApiKey, nowIso);
    if (!auth.ok) return auth.response;
    const { keyAuth } = auth;
    const keyUser = keyAuth.user;

    const executionId = typeof body.execution_id === 'string' ? body.execution_id.trim() : '';
    const deviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
    const resultId = typeof body.result_id === 'string' ? body.result_id.trim() : '';
    const status = body.status;

    if (!executionId || !deviceId) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'execution_id and device_id are required', 400);
    }
    if (
      status !== 'completed' &&
      status !== 'failed' &&
      status !== 'timeout' &&
      status !== 'cancelled'
    ) {
      return fail(
        c,
        ErrorCode.VALIDATION_ERROR,
        'status must be completed, failed, timeout, or cancelled',
        400,
      );
    }

    const device = await driver.get<{ id: string; owner_id: number }>(
      'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
      [deviceId],
    );
    if (!device) {
      return failDeviceOrTombstone(c, driver, { deviceId }, 'Device not found', nowIso);
    }
    if (keyAuth.boundDeviceId && device.id !== keyAuth.boundDeviceId) {
      return fail(c, ErrorCode.FORBIDDEN, 'API key is bound to a different device', 403);
    }
    if (Number(device.owner_id) !== keyUser.id && keyUser.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const resultRow = resultId
      ? await driver.get<{ id: string; execution_id: string; command_id: string }>(
          'SELECT id, execution_id, command_id FROM execution_results WHERE id = ? AND execution_id = ? AND device_id = ? LIMIT 1',
          [resultId, executionId, deviceId],
        )
      : await driver.get<{ id: string; execution_id: string; command_id: string }>(
          'SELECT id, execution_id, command_id FROM execution_results WHERE execution_id = ? AND device_id = ? LIMIT 1',
          [executionId, deviceId],
        );

    if (!resultRow) {
      return fail(c, ErrorCode.EXECUTION_NOT_FOUND, 'Execution result not found', 404);
    }

    const exitCode =
      typeof body.exit_code === 'number' && Number.isFinite(body.exit_code)
        ? Math.trunc(body.exit_code)
        : status === 'completed'
          ? 0
          : 1;

    const rawOutput = typeof body.output === 'string' ? body.output : '';
    const decodedLog = typeof body.log === 'string' ? decodeBase64Utf8(body.log) : null;
    const output = truncateUtf8Bytes(rawOutput || decodedLog || '', config.maxOutputBytes);
    const logContent =
      decodedLog !== null
        ? truncateUtf8Bytes(decodedLog, config.maxOutputBytes)
        : rawOutput
          ? output
          : null;
    const completedAt =
      typeof body.completed_at === 'string' && body.completed_at.trim()
        ? body.completed_at.trim().slice(0, 32)
        : nowIso;

    const updateRes = await driver.run(
      "UPDATE execution_results SET status = ?, exit_code = ?, output = ?, log_content = ?, completed_at = ?, updated_at = ? WHERE id = ? AND device_id = ? AND status IN ('queued', 'running')",
      [status, exitCode, output, logContent, completedAt, nowIso, resultRow.id, deviceId],
    );

    if (updateRes.changes > 0) {
      await reconcileExecutionAndCommand(
        driver,
        resultRow.execution_id,
        resultRow.command_id,
        nowIso,
      );
      await writeDeviceLog(
        driver,
        deviceId,
        'command_result',
        `Execution ${executionId} finished with ${status} (exit ${exitCode})`,
        {
          execution_id: executionId,
          command_id: resultRow.command_id,
          result_id: resultRow.id,
          exit_code: exitCode,
        },
        nowIso,
      );
    }

    return ok(c, {
      status: 'received' as const,
      logged: updateRes.changes > 0,
    });
  });

  router.post('/upgrade-status', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const body = await readJsonBody<Partial<AgentUpgradeStatusRequest>>(c, config.maxPayloadBytes);
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c, body.api_key);
    const auth = await authenticateAgentRequest(c, rawApiKey, nowIso);
    if (!auth.ok) return auth.response;
    const { keyAuth } = auth;
    const keyUser = keyAuth.user;

    const agentId = typeof body.agent_id === 'string' ? body.agent_id.trim() : '';
    const requestedDeviceId = typeof body.device_id === 'string' ? body.device_id.trim() : '';
    const version = typeof body.version === 'string' ? body.version.trim() : '';
    const status = body.status;

    if (
      !version ||
      version.length > 64 ||
      (status !== 'startup_failed' && status !== 'download_failed' && status !== 'verified')
    ) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid version or upgrade status', 400);
    }

    const row = agentId
      ? await driver.get<{ id: string; owner_id: number }>(
          'SELECT d.id, d.owner_id FROM agents a INNER JOIN devices d ON d.id = a.device_id WHERE a.id = ? LIMIT 1',
          [agentId],
        )
      : requestedDeviceId
        ? await driver.get<{ id: string; owner_id: number }>(
            'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
            [requestedDeviceId],
          )
        : keyAuth.boundDeviceId
          ? await driver.get<{ id: string; owner_id: number }>(
              'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
              [keyAuth.boundDeviceId],
            )
          : null;

    if (!row) {
      return failDeviceOrTombstone(
        c,
        driver,
        { agentId: agentId || undefined, deviceId: requestedDeviceId || keyAuth.boundDeviceId || undefined },
        'Agent or device not found',
        nowIso,
      );
    }
    if (keyAuth.boundDeviceId && row.id !== keyAuth.boundDeviceId) {
      return fail(c, ErrorCode.FORBIDDEN, 'API key is bound to a different device', 403);
    }
    if (Number(row.owner_id) !== keyUser.id && keyUser.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const recorded = await recordDeviceUpgradeStatus({
      driver,
      deviceId: row.id,
      version,
      sha256: typeof body.sha256 === 'string' ? body.sha256 : '',
      status,
      hashVerified: body.hash_verified === true,
      reason: typeof body.reason === 'string' ? body.reason : '',
      nowIso,
    });

    return ok(c, {
      status: 'recorded' as const,
      skipped: recorded.skipped,
    });
  });

  router.get('/releases/sync', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c);
    const keyAuth = await authenticateApiKeyWithScope(driver, rawApiKey, nowIso);
    if (!keyAuth) {
      return fail(c, ErrorCode.UNAUTHORIZED, 'Invalid API key', 401);
    }
    if (keyAuth.boundDeviceId || keyAuth.user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Admin API key required', 403);
    }

    const rt = await resolveRuntimeConfig(driver, config);
    const releaseStore = resolveActiveReleaseStore(rt.releaseStorage, c.get('releaseStore'));
    if (!releaseStore) {
      return fail(
        c,
        ErrorCode.VALIDATION_ERROR,
        'Release storage backend is not configured or incomplete',
        400,
      );
    }

    const rawVersion = c.req.query('version');
    const effectiveConfig = rt.githubToken ? { ...config, githubToken: rt.githubToken } : config;
    try {
      const summary = await syncReleaseAssetsToStore({
        config: effectiveConfig,
        releaseStore,
        rawVersion,
        maxVersions: rt.releaseStorage.max_versions,
      });
      return ok(c, summary);
    } catch (err) {
      if (err instanceof ReleaseAssetError) {
        return fail(
          c,
          err.httpStatus === 404 ? ErrorCode.NOT_FOUND : ErrorCode.INTERNAL_ERROR,
          err.message,
          err.httpStatus,
        );
      }
      return fail(c, ErrorCode.INTERNAL_ERROR, 'Failed to sync release assets', 502);
    }
  });

  router.get('/download/:version/:asset', async (c) => {
    const config = c.get('config');
    const driver = c.get('driver');
    const nowIso = new Date().toISOString();

    const rawApiKey = extractApiKey(c);
    const keyAuth = await authenticateApiKeyWithScope(driver, rawApiKey, nowIso);
    if (!keyAuth) {
      return fail(c, ErrorCode.UNAUTHORIZED, 'Invalid API key', 401);
    }

    const version = normalizeReleaseVersion(c.req.param('version') || '', config.agentVersion);
    const asset = (c.req.param('asset') || '').trim();
    if (!version || !isAllowedReleaseAsset(asset)) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid release version or asset name', 400);
    }

    const rt = await resolveRuntimeConfig(driver, config);
    const limitRes = downloadLimiter.checkAndConsume(keyAuth.apiKeyId, {
      perKeyHourly: rt.releaseStorage.rate_limit_key_hourly,
      globalDaily: rt.releaseStorage.rate_limit_global_daily,
    });
    if (!limitRes.allowed) {
      c.header('Retry-After', String(limitRes.retryAfterSeconds));
      return fail(
        c,
        ErrorCode.FORBIDDEN,
        limitRes.reason === 'global_daily_limit'
          ? 'Global daily release download limit reached'
          : 'API key hourly release download limit reached',
        429,
      );
    }

    try {
      const reqSchemeQuery = c.req.query('scheme')?.trim().toLowerCase();
      const xfp = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      let preferredScheme: 'http' | 'https' = 'https';
      if (reqSchemeQuery === 'http' || reqSchemeQuery === 'https') {
        preferredScheme = reqSchemeQuery;
      } else if (xfp === 'http' || xfp === 'https') {
        preferredScheme = xfp;
      } else if (c.req.url.startsWith('http://')) {
        preferredScheme = 'http';
      }

      const activeStore = resolveActiveReleaseStore(rt.releaseStorage, c.get('releaseStore'));
      const effectiveConfig = rt.githubToken ? { ...config, githubToken: rt.githubToken } : config;
      const result = await fetchOrFillReleaseAsset({
        config: effectiveConfig,
        releaseStore: activeStore,
        version,
        asset,
        directRedirect: rt.releaseStorage.direct_redirect,
        preferredScheme,
      });
      if (result.cacheStatus === 'MISS' && rt.releaseStorage.max_versions > 0) {
        await pruneOldReleaseVersions(activeStore, rt.releaseStorage.max_versions).catch(() => {});
      }

      const headers: Record<string, string> = {
        'Cache-Control': 'no-store',
        'X-Cache': result.cacheStatus,
        'X-Download-Remaining-Key': String(limitRes.remainingKeyHourly),
        'X-Download-Remaining-Daily': String(limitRes.remainingGlobalDaily),
      };
      if (result.sha256) headers['X-Sha256'] = result.sha256;

      if (result.redirectUrl) {
        headers.Location = result.redirectUrl;
        return new Response(null, { status: 302, headers });
      }

      headers['Content-Type'] = result.contentType;
      headers['Content-Disposition'] = `attachment; filename="${asset}"`;
      if (result.size !== undefined) headers['Content-Length'] = String(result.size);

      return new Response(result.body as BodyInit, { status: 200, headers });
    } catch (err) {
      if (err instanceof ReleaseAssetError) {
        return fail(
          c,
          err.httpStatus === 404 ? ErrorCode.NOT_FOUND : ErrorCode.INTERNAL_ERROR,
          err.message,
          err.httpStatus,
        );
      }
      return fail(c, ErrorCode.INTERNAL_ERROR, 'Failed to fetch release asset', 502);
    }
  });

  return router;
}
