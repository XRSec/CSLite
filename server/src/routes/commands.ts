import { Hono } from 'hono';
import {
  ErrorCode,
  UserRole,
  type CommandAction,
  type CommandDTO,
  type CommandDetailDTO,
  type CommandStatus,
  type CommandType,
  type CreateCommandRequest,
  type RetryPolicy,
  type TargetType,
  type UpdateCommandStatusRequest,
} from '../../../shared/types';
import type { SqlParam, SqlStatement } from '../db/driver';
import {
  appendCommandTypeFilters,
  hydrateExecutions,
  toCommandDTO,
  type CommandRow,
  type ExecutionRow,
} from '../lib/command-helpers';
import { loadCommandDetail, waitForCommandRow } from '../lib/command-wait';
import { CronValidationError, nextCronAfter, parseCron } from '../lib/cron';
import { generateId } from '../lib/crypto';
import { uniqueStrings } from '../lib/device-groups';
import { getDispatchLivenessMs, isDeviceOnline } from '../lib/device-helpers';
import { reapTimedOutExecutions, writeAuditLog } from '../lib/reconcile';
import { resolveRuntimeConfig } from '../lib/runtime-settings';
import { resolveEffectiveTimeZone } from '../lib/timezone';
import {
  fail,
  getClientIp,
  ok,
  parsePagination,
  readJsonBody,
} from '../lib/response';
import {
  maxClientWaitMs,
  notifyCommandUpdated,
  notifyDeviceQueued,
  parseWaitMs,
} from '../lib/wait-hub';
import { requireAuth, type AppEnv } from '../middleware/auth';

export function createCommandRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  router.use('*', requireAuth);

  router.post('/', async (c) => {
    const config = c.get('config');
    const body = await readJsonBody<Partial<CreateCommandRequest>>(c, config.maxPayloadBytes);

    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const type = body.type;
    const content = typeof body.content === 'string' ? body.content : '';
    const targetType = body.target_type;
    const rawTargets = Array.isArray(body.target_ids) ? body.target_ids : [];
    const targetIds = [
      ...new Set(
        rawTargets.filter((t): t is string => typeof t === 'string' && t.trim().length > 0),
      ),
    ];

    if (!name || name.length > 191 || !content.trim()) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'name and content are required', 400);
    }
    if (type !== 'immediate' && type !== 'once' && type !== 'cron') {
      return fail(
        c,
        ErrorCode.VALIDATION_ERROR,
        'type must be immediate, once, or cron',
        400,
      );
    }
    if (targetType !== 'devices' && targetType !== 'groups') {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'target_type must be devices or groups', 400);
    }
    if (targetIds.length === 0) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'target_ids must be a non-empty array', 400);
    }

    const timeout =
      body.timeout !== undefined
        ? Number(body.timeout)
        : config.defaultTimeoutSeconds;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 86400) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'timeout must be an integer between 1 and 86400', 400);
    }

    let explicitQueueTimeout: number | undefined;
    if (body.queue_timeout !== undefined && body.queue_timeout !== null) {
      const qt = Number(body.queue_timeout);
      if (!Number.isInteger(qt) || qt < 1 || qt > 86400) {
        return fail(
          c,
          ErrorCode.VALIDATION_ERROR,
          'queue_timeout must be an integer between 1 and 86400',
          400,
        );
      }
      explicitQueueTimeout = qt;
    }
    const failIfOffline = body.fail_if_offline === true;

    const shell = typeof body.shell === 'string' ? body.shell.trim().slice(0, 64) : '';
    let envVarsJson: string | null = null;
    if (body.env_vars !== undefined && body.env_vars !== null) {
      if (typeof body.env_vars !== 'object' || Array.isArray(body.env_vars)) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'env_vars must be a string map', 400);
      }
      const normalizedEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.env_vars)) {
        if (typeof k === 'string' && typeof v === 'string') {
          normalizedEnv[k] = v;
        }
      }
      envVarsJson = JSON.stringify(normalizedEnv);
    }

    let retryPolicyJson: string | null = null;
    if (body.retry_policy !== undefined && body.retry_policy !== null) {
      const rp = body.retry_policy as Partial<RetryPolicy>;
      retryPolicyJson = JSON.stringify({
        enabled: Boolean(rp.enabled),
        max_attempts:
          typeof rp.max_attempts === 'number' && rp.max_attempts >= 1
            ? Math.min(10, Math.floor(rp.max_attempts))
            : 1,
      });
    }

    const driver = c.get('driver');
    const user = c.get('user');
    const isAdmin = user.role === UserRole.ADMIN;
    const placeholders = targetIds.map(() => '?').join(', ');

    let resolvedDeviceIds: string[] = [];
    const deviceLastSeen = new Map<string, string>();
    if (targetType === 'devices') {
      const devices = await driver.all<{ id: string; owner_id: number; last_seen: string }>(
        `SELECT id, owner_id, last_seen FROM devices WHERE id IN (${placeholders})`,
        targetIds,
      );
      if (devices.length !== targetIds.length) {
        return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'One or more target devices not found', 404);
      }
      if (!isAdmin && devices.some((d) => Number(d.owner_id) !== user.id)) {
        return fail(c, ErrorCode.FORBIDDEN, 'Forbidden for one or more target devices', 403);
      }
      for (const d of devices) {
        deviceLastSeen.set(d.id, d.last_seen || '');
      }
      resolvedDeviceIds = targetIds;
    } else {
      const groups = await driver.all<{ id: string; created_by: number }>(
        `SELECT id, created_by FROM \`groups\` WHERE id IN (${placeholders})`,
        targetIds,
      );
      if (groups.length !== targetIds.length) {
        return fail(c, ErrorCode.NOT_FOUND, 'One or more target groups not found', 404);
      }
      if (!isAdmin && groups.some((g) => Number(g.created_by) !== user.id)) {
        return fail(c, ErrorCode.FORBIDDEN, 'Forbidden for one or more target groups', 403);
      }
      const groupDevices = await driver.all<{ id: string; owner_id: number; last_seen: string }>(
        `SELECT DISTINCT d.id, d.owner_id, d.last_seen FROM devices d LEFT JOIN device_groups dg ON dg.device_id = d.id WHERE dg.group_id IN (${placeholders}) OR d.group_id IN (${placeholders})`,
        [...targetIds, ...targetIds],
      );
      if (!isAdmin && groupDevices.some((d) => Number(d.owner_id) !== user.id)) {
        return fail(c, ErrorCode.FORBIDDEN, 'Forbidden for device in target group', 403);
      }
      for (const d of groupDevices) {
        deviceLastSeen.set(d.id, d.last_seen || '');
      }
      resolvedDeviceIds = uniqueStrings(groupDevices.map((d) => d.id));
      if (type !== 'cron' && resolvedDeviceIds.length === 0) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Target groups contain no devices', 400);
      }
    }

    const now = new Date();
    const nowIso = now.toISOString();
    let scheduleStr = '';
    let nextRunAt: string | null = null;
    let shouldQueueNow = type === 'immediate' || type === 'once';

    if (type === 'cron') {
      scheduleStr = typeof body.schedule === 'string' ? body.schedule.trim() : '';
      if (!scheduleStr) {
        return fail(c, ErrorCode.INVALID_CRON, 'Cron schedule is required', 400);
      }
      try {
        const parsed = parseCron(scheduleStr);
        const { timezone } = await resolveEffectiveTimeZone(driver, config);
        nextRunAt = nextCronAfter(parsed, now, timezone);
      } catch (err) {
        const msg = err instanceof CronValidationError ? err.message : 'Invalid cron expression';
        return fail(c, ErrorCode.INVALID_CRON, msg, 400);
      }
    } else if (type === 'once' && body.schedule !== undefined && body.schedule !== null) {
      if (typeof body.schedule !== 'string') {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'schedule must be an ISO-8601 string', 400);
      }
      const rawSchedule = body.schedule.trim();
      if (rawSchedule) {
        const parsedMs = Date.parse(rawSchedule);
        if (!Number.isFinite(parsedMs)) {
          return fail(
            c,
            ErrorCode.VALIDATION_ERROR,
            'Invalid ISO-8601 schedule timestamp for once command',
            400,
          );
        }
        const normalizedIso = new Date(parsedMs).toISOString();
        scheduleStr = normalizedIso;
        if (parsedMs > now.getTime()) {
          nextRunAt = normalizedIso;
          shouldQueueNow = false;
        }
      }
    }

    const queuedDeviceIds: string[] = [];
    const offlineDeviceIds = new Set<string>();
    let queuedTimeoutAt: string | null = null;

    if (shouldQueueNow) {
      const runtimeCfg = await resolveRuntimeConfig(driver, config);
      if (failIfOffline) {
        const livenessMs = getDispatchLivenessMs(
          runtimeCfg.heartbeatInterval,
          runtimeCfg.pollInterval,
        );
        const nowMs = now.getTime();
        for (const devId of resolvedDeviceIds) {
          if (!isDeviceOnline(deviceLastSeen.get(devId), nowMs, livenessMs)) {
            offlineDeviceIds.add(devId);
          }
        }
        if (offlineDeviceIds.size === resolvedDeviceIds.length) {
          const offlineList = [...offlineDeviceIds];
          return fail(
            c,
            ErrorCode.DEVICE_OFFLINE,
            `Target device(s) offline: ${offlineList.join(', ')}`,
            409,
            { offline_device_ids: offlineList },
          );
        }
      }

      if (explicitQueueTimeout !== undefined) {
        queuedTimeoutAt = new Date(now.getTime() + explicitQueueTimeout * 1000).toISOString();
      } else if (type === 'immediate') {
        const defaultQueueSec = Math.max(timeout, Math.min(runtimeCfg.pollInterval * 3, 60));
        queuedTimeoutAt = new Date(now.getTime() + defaultQueueSec * 1000).toISOString();
      }
    }

    const cmdId = generateId('cmd');
    const stmts: SqlStatement[] = [
      {
        sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, retry_policy_json, env_vars_json, status, next_run_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)",
        params: [
          cmdId,
          name,
          type,
          scheduleStr,
          content,
          targetType,
          JSON.stringify(targetIds),
          timeout,
          shell,
          retryPolicyJson,
          envVarsJson,
          nextRunAt,
          user.id,
          nowIso,
          nowIso,
        ],
      },
    ];

    for (const tid of targetIds) {
      stmts.push({
        sql: 'INSERT INTO command_targets (command_id, target_type, target_id) VALUES (?, ?, ?)',
        params: [cmdId, targetType, tid],
      });
    }

    if (shouldQueueNow) {
      const execId = generateId('exec');
      stmts.push({
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES (?, ?, 'queued', NULL, ?, NULL, ?)",
        params: [execId, cmdId, nowIso, nowIso],
      });
      for (const devId of resolvedDeviceIds) {
        if (offlineDeviceIds.has(devId)) {
          stmts.push({
            sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, log_content, timeout_at, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'failed', -1, 'Device is offline (fail_if_offline)', NULL, NULL, NULL, ?, ?, ?)",
            params: [generateId('res'), execId, cmdId, devId, nowIso, nowIso, nowIso],
          });
        } else {
          queuedDeviceIds.push(devId);
          stmts.push({
            sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, log_content, timeout_at, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, '', NULL, ?, NULL, NULL, ?, ?)",
            params: [generateId('res'), execId, cmdId, devId, queuedTimeoutAt, nowIso, nowIso],
          });
        }
      }
    }

    await driver.batch(stmts);
    for (const devId of queuedDeviceIds) {
      notifyDeviceQueued(devId);
    }

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'create_command',
      targetId: cmdId,
      ip: getClientIp(c),
      detail: `${name} (${type})`,
      timestamp: nowIso,
    });

    const waitMs = parseWaitMs(c.req.query('wait_ms'), maxClientWaitMs(config.runtime));
    if (waitMs > 0 && shouldQueueNow) {
      const initialRow = await driver.get<CommandRow>(
        'SELECT * FROM commands WHERE id = ? LIMIT 1',
        [cmdId],
      );
      if (initialRow) {
        const finalRow = await waitForCommandRow(
          driver,
          config,
          cmdId,
          initialRow,
          waitMs,
          c.req.raw.signal,
        );
        const detail = await loadCommandDetail(driver, finalRow);
        return ok(c, detail, 'Command created', 201);
      }
    }

    const createdDto: CommandDTO = {
      id: cmdId,
      name,
      type,
      schedule: scheduleStr || undefined,
      content,
      target_type: targetType,
      target_ids: targetIds,
      timeout,
      shell: shell || undefined,
      status: 'pending',
      next_run: nextRunAt,
      created_by: user.id,
      created_at: nowIso,
      updated_at: nowIso,
    };

    return ok(c, createdDto, 'Command created', 201);
  });

  router.get('/', async (c) => {
    const driver = c.get('driver');
    const user = c.get('user');
    const { page, limit, offset } = parsePagination(c);

    const statusFilter = c.req.query('status')?.trim();
    const typeFilter = c.req.query('type')?.trim();
    const excludeTypeFilter = c.req.query('exclude_type')?.trim();
    const deviceFilter = (c.req.query('device') || c.req.query('device_id'))?.trim();
    const ownerFilter = c.req.query('owner')?.trim();

    const where: string[] = [];
    const params: SqlParam[] = [];

    if (user.role !== UserRole.ADMIN) {
      where.push('c.created_by = ?');
      params.push(user.id);
    } else if (ownerFilter && /^\d+$/.test(ownerFilter)) {
      where.push('c.created_by = ?');
      params.push(Number.parseInt(ownerFilter, 10));
    }

    if (statusFilter) {
      where.push('c.status = ?');
      params.push(statusFilter);
    }
    appendCommandTypeFilters(where, params, typeFilter, excludeTypeFilter);
    if (deviceFilter) {
      where.push(
        "(EXISTS (SELECT 1 FROM execution_results er WHERE er.command_id = c.id AND er.device_id = ?) OR EXISTS (SELECT 1 FROM command_targets ct WHERE ct.command_id = c.id AND ((ct.target_type = 'devices' AND ct.target_id = ?) OR (ct.target_type = 'groups' AND (EXISTS (SELECT 1 FROM device_groups dg WHERE dg.device_id = ? AND dg.group_id = ct.target_id) OR EXISTS (SELECT 1 FROM devices d WHERE d.id = ? AND d.group_id = ct.target_id))))))",
      );
      params.push(deviceFilter, deviceFilter, deviceFilter, deviceFilter);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const [countRow, rows] = await Promise.all([
      driver.get<{ total: number }>(
        `SELECT COUNT(*) AS total FROM commands c ${whereSql}`,
        params,
      ),
      driver.all<CommandRow>(
        `SELECT c.* FROM commands c ${whereSql} ORDER BY c.created_at DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ),
    ]);

    return ok(c, {
      total: Number(countRow?.total ?? 0),
      page,
      per_page: limit,
      commands: rows.map(toCommandDTO),
    });
  });

  router.get('/:id', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const config = c.get('config');
    const user = c.get('user');

    await reapTimedOutExecutions(driver, new Date().toISOString());

    let row = await driver.get<CommandRow>('SELECT * FROM commands WHERE id = ? LIMIT 1', [id]);
    if (!row) {
      return fail(c, ErrorCode.EXECUTION_NOT_FOUND, 'Command not found', 404);
    }
    if (Number(row.created_by) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const waitMs = parseWaitMs(c.req.query('wait_ms'), maxClientWaitMs(config.runtime));
    if (waitMs > 0) {
      row = await waitForCommandRow(driver, config, id, row, waitMs, c.req.raw.signal);
    }

    const detail: CommandDetailDTO = await loadCommandDetail(driver, row);
    return ok(c, detail);
  });

  router.put('/:id', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');

    const row = await driver.get<CommandRow>('SELECT * FROM commands WHERE id = ? LIMIT 1', [id]);
    if (!row) {
      return fail(c, ErrorCode.EXECUTION_NOT_FOUND, 'Command not found', 404);
    }
    if (Number(row.created_by) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const body = await readJsonBody<Partial<UpdateCommandStatusRequest>>(
      c,
      c.get('config').maxPayloadBytes,
    );
    const action = body.action as CommandAction | undefined;
    if (action !== 'pause' && action !== 'resume' && action !== 'cancel') {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'action must be pause, resume, or cancel', 400);
    }

    const now = new Date();
    const nowIso = now.toISOString();

    if (action === 'pause') {
      if (row.status !== 'pending' && row.status !== 'running') {
        return fail(c, ErrorCode.CONFLICT, `Cannot pause command in status "${row.status}"`, 409);
      }
      await driver.run("UPDATE commands SET status = 'paused', updated_at = ? WHERE id = ?", [
        nowIso,
        id,
      ]);
    } else if (action === 'resume') {
      if (row.status !== 'paused') {
        return fail(c, ErrorCode.CONFLICT, `Cannot resume command in status "${row.status}"`, 409);
      }
      let nextRun = row.next_run_at;
      if (row.type === 'cron' && (!nextRun || nextRun <= nowIso)) {
        const { timezone } = await resolveEffectiveTimeZone(driver, c.get('config'));
        nextRun = nextCronAfter(row.schedule, now, timezone);
      }
      await driver.run(
        "UPDATE commands SET status = 'pending', next_run_at = ?, updated_at = ? WHERE id = ?",
        [nextRun, nowIso, id],
      );
    } else if (action === 'cancel') {
      if (row.status !== 'pending' && row.status !== 'running' && row.status !== 'paused') {
        return fail(c, ErrorCode.CONFLICT, `Cannot cancel command in status "${row.status}"`, 409);
      }
      await driver.batch([
        {
          sql: "UPDATE commands SET status = 'cancelled', updated_at = ? WHERE id = ?",
          params: [nowIso, id],
        },
        {
          sql: "UPDATE execution_results SET status = 'cancelled', completed_at = ?, updated_at = ? WHERE command_id = ? AND status IN ('queued', 'running')",
          params: [nowIso, nowIso, id],
        },
        {
          sql: "UPDATE executions SET status = 'cancelled', completed_at = ? WHERE command_id = ? AND status IN ('queued', 'running')",
          params: [nowIso, id],
        },
      ]);
      notifyCommandUpdated(id);
    }

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: `command_${action}`,
      targetId: id,
      ip: getClientIp(c),
      timestamp: nowIso,
    });

    return ok(c, { id, action, updated_at: nowIso }, `Command ${action}d`);
  });

  router.get('/:id/results', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const { limit, offset } = parsePagination(c);

    await reapTimedOutExecutions(driver, new Date().toISOString());

    const row = await driver.get<{ id: string; created_by: number }>(
      'SELECT id, created_by FROM commands WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.EXECUTION_NOT_FOUND, 'Command not found', 404);
    }
    if (Number(row.created_by) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const execRows = await driver.all<ExecutionRow>(
      'SELECT * FROM executions WHERE command_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      [id, limit, offset],
    );
    const executions = await hydrateExecutions(driver, execRows);

    return ok(c, {
      command_id: id,
      executions,
    });
  });

  return router;
}
