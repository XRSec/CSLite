import { Hono, type Context } from 'hono';
import {
  ErrorCode,
  UserRole,
  type BatchDeleteDevicesRequest,
  type CreateDeviceRequest,
  type CreateDeviceResponse,
  type DeviceDeployKeyRequest,
  type UpdateDeviceRequest,
  type UpgradeDeviceRequest,
  type UpgradeDeviceResponse,
} from '../../../shared/types';
import type { SqlParam, SqlStatement } from '../db/driver';
import { generateId } from '../lib/crypto';
import {
  buildBoundKeyInsertStmt,
  buildDeployKeyResponse,
  buildInstallCommands,
  createBoundDeviceKeyParams,
  pickInstallCommand,
  resolveOrCreateDeviceKey,
} from '../lib/device-deploy';
import {
  disableDeviceAuthCode,
  enableDeviceAuthCode,
  getDeviceAuthCode,
} from '../lib/auth-codes';
import {
  buildReplaceDeviceGroupsStmts,
  loadDeviceGroupIdsMap,
  uniqueStrings,
} from '../lib/device-groups';
import {
  deleteDevicesByIds,
  getOnlineThresholdMs,
  isDeviceOnline,
  toDeviceDTO,
  validateOwnedGroupIds,
  type DeviceRow,
} from '../lib/device-helpers';
import { buildUpgradeCommand } from '../lib/device-upgrade';
import { buildDeviceHealthHistory, isValidHealthRange } from '../lib/health-history';
import { writeAuditLog } from '../lib/reconcile';
import {
  escapeLike,
  fail,
  getClientIp,
  getRequestOrigin,
  ok,
  parsePagination,
  readJsonBody,
} from '../lib/response';
import { resolveRuntimeConfig } from '../lib/runtime-settings';
import { isValidTimeZone } from '../lib/timezone';
import { requireAuth, type AppEnv } from '../middleware/auth';

export { getOnlineThresholdMs, isDeviceOnline, toDeviceDTO, type DeviceRow };

export function createDeviceRoutes(): Hono<AppEnv> {
  const router = new Hono<AppEnv>();
  router.use('*', requireAuth);

  router.post('/', async (c) => {
    const body = await readJsonBody<Partial<CreateDeviceRequest>>(
      c,
      c.get('config').maxPayloadBytes,
    );
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const platform = typeof body.platform === 'string' ? body.platform.trim() : '';
    const groupId = typeof body.group_id === 'string' ? body.group_id.trim() : undefined;

    if (!name || name.length > 100 || !platform || platform.length > 64) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Valid name (1-100) and platform are required', 400);
    }

    if (body.group_ids !== undefined) {
      if (!Array.isArray(body.group_ids) || body.group_ids.some((g) => typeof g !== 'string')) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'group_ids must be an array of strings', 400);
      }
    }

    const driver = c.get('driver');
    const user = c.get('user');

    const requestedGroupIds =
      body.group_ids !== undefined ? uniqueStrings(body.group_ids) : groupId ? [groupId] : [];
    const groupCheck = await validateOwnedGroupIds(driver, requestedGroupIds, user);
    if (!groupCheck.ok) {
      return fail(c, groupCheck.code, groupCheck.message, groupCheck.status);
    }

    const devId = generateId('dev');
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();
    const config = c.get('config');
    const boundKey = await createBoundDeviceKeyParams(
      user.id,
      devId,
      name,
      nowIso,
      config.encryptionKey,
    );

    await driver.batch([
      {
        sql: "INSERT INTO devices (id, name, platform, arch, os_version, hostname, status, owner_id, group_id, ip_address, agent_id, agent_version, metrics_json, last_seen, expires_at, created_at, updated_at) VALUES (?, ?, ?, '', '', '', 'offline', ?, ?, '', NULL, '', NULL, '', ?, ?, ?)",
        params: [
          devId,
          name,
          platform,
          user.id,
          groupCheck.groupIds[0] ?? null,
          expiresAt,
          nowIso,
          nowIso,
        ],
      },
      buildBoundKeyInsertStmt(boundKey),
      ...buildReplaceDeviceGroupsStmts(driver, devId, groupCheck.groupIds, nowIso),
    ]);

    const origin = getRequestOrigin(c);
    const installCommands = buildInstallCommands(origin, devId, boundKey.rawKey);
    const installCommand = pickInstallCommand(platform, installCommands);

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'create_device',
      targetId: devId,
      ip: getClientIp(c),
      detail: `${name} (${platform})`,
      timestamp: nowIso,
    });

    const responsePayload: CreateDeviceResponse = {
      id: devId,
      name,
      platform,
      api_key: boundKey.rawKey,
      api_key_id: boundKey.id,
      api_key_prefix: boundKey.keyPrefix,
      install_command: installCommand,
      install_commands: installCommands,
      expires_at: expiresAt,
    };

    return ok(c, responsePayload, 'Device created', 201);
  });

  // Register static /status BEFORE /:id so Hono resolves it deterministically
  router.get('/status', async (c) => {
    const id = c.req.query('id')?.trim();
    if (!id) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Query parameter id is required', 400);
    }

    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<DeviceRow>('SELECT * FROM devices WHERE id = ? LIMIT 1', [id]);
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const runtimeCfg = await resolveRuntimeConfig(driver, config);
    const dto = toDeviceDTO(row, runtimeCfg.heartbeatInterval);
    return ok(c, {
      id: dto.id,
      status: dto.status,
      last_updated: dto.last_seen || row.updated_at,
      metrics: dto.metrics ?? null,
    });
  });

  // Register static /health-history BEFORE /:id so Hono resolves it deterministically
  router.get('/health-history', async (c) => {
    const rawRange = c.req.query('range')?.trim() || '24h';
    if (!isValidHealthRange(rawRange)) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid range (expected 1h, 24h, 7d, or 30d)', 400);
    }

    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');
    const deviceId = c.req.query('device_id')?.trim();
    const tzQuery = c.req.query('tz')?.trim();
    const dense = c.req.query('dense') === '1' || c.req.query('dense') === 'true';
    const runtimeCfg = await resolveRuntimeConfig(driver, config);
    const timeZone =
      tzQuery && isValidTimeZone(tzQuery)
        ? tzQuery
        : runtimeCfg.timezone;

    let scopedDevices: Array<Pick<DeviceRow, 'id' | 'last_seen' | 'created_at'>>;
    if (deviceId) {
      const row = await driver.get<DeviceRow>(
        'SELECT id, last_seen, created_at, owner_id FROM devices WHERE id = ? LIMIT 1',
        [deviceId],
      );
      if (!row) {
        return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
      }
      if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
        return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
      }
      scopedDevices = [row];
    } else if (user.role !== UserRole.ADMIN) {
      scopedDevices = await driver.all<Pick<DeviceRow, 'id' | 'last_seen' | 'created_at'>>(
        'SELECT id, last_seen, created_at FROM devices WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200',
        [user.id],
      );
    } else {
      scopedDevices = await driver.all<Pick<DeviceRow, 'id' | 'last_seen' | 'created_at'>>(
        'SELECT id, last_seen, created_at FROM devices ORDER BY created_at DESC LIMIT 200',
      );
    }

    const history = await buildDeviceHealthHistory(driver, config, scopedDevices, {
      range: rawRange,
      timeZone,
      heartbeatInterval: runtimeCfg.heartbeatInterval,
      pollInterval: runtimeCfg.pollInterval,
      dense,
    });
    return ok(c, history);
  });

  router.get('/', async (c) => {
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');
    const { page, limit, offset } = parsePagination(c);

    const statusFilter = c.req.query('status')?.trim().toLowerCase();
    const groupFilter = (c.req.query('group') || c.req.query('group_id'))?.trim();
    const platformFilter = c.req.query('platform')?.trim();
    const ownerFilter = c.req.query('owner')?.trim();
    const search = c.req.query('search')?.trim();
    const since = c.req.query('since')?.trim();

    const runtimeCfg = await resolveRuntimeConfig(driver, config);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const thresholdMs = getOnlineThresholdMs(runtimeCfg.heartbeatInterval);
    const cutoffIso = new Date(nowMs - thresholdMs).toISOString();

    const where: string[] = [];
    const params: SqlParam[] = [];

    if (user.role !== UserRole.ADMIN) {
      where.push('owner_id = ?');
      params.push(user.id);
    } else if (ownerFilter && /^\d+$/.test(ownerFilter)) {
      where.push('owner_id = ?');
      params.push(Number.parseInt(ownerFilter, 10));
    }

    const sinceMs = since ? Date.parse(since) : Number.NaN;
    const canIncremental =
      Boolean(since) &&
      Number.isFinite(sinceMs) &&
      !statusFilter &&
      !groupFilter &&
      !platformFilter &&
      !search &&
      page === 1;

    if (canIncremental) {
      const ownerWhereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const activeRows = await driver.all<{ id: string }>(
        `SELECT id FROM devices ${ownerWhereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      );
      const activeIds = activeRows.map((r) => r.id);

      const prevCutoffIso = new Date(sinceMs - thresholdMs - 5_000).toISOString();
      const incWhere = [
        ...where,
        "(updated_at >= ? OR (last_seen != '' AND last_seen < ? AND last_seen >= ?))",
      ];
      const incParams: SqlParam[] = [...params, since!, cutoffIso, prevCutoffIso, limit];
      const incRows = await driver.all<DeviceRow>(
        `SELECT * FROM devices WHERE ${incWhere.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
        incParams,
      );
      const groupMap = await loadDeviceGroupIdsMap(
        driver,
        incRows.map((r) => r.id),
      );
      return ok(c, {
        total: activeIds.length,
        page: 1,
        per_page: limit,
        devices: incRows.map((row) =>
          toDeviceDTO(row, runtimeCfg.heartbeatInterval, nowMs, groupMap.get(row.id)),
        ),
        incremental: true,
        server_time: nowIso,
        active_ids: activeIds,
      });
    }

    if (statusFilter === 'online') {
      where.push("last_seen != '' AND last_seen >= ?");
      params.push(cutoffIso);
    } else if (statusFilter === 'offline') {
      where.push("(last_seen = '' OR last_seen < ?)");
      params.push(cutoffIso);
    }

    if (groupFilter) {
      if (groupFilter === '__none__' || groupFilter === 'ungrouped') {
        where.push(
          "NOT EXISTS (SELECT 1 FROM device_groups dg WHERE dg.device_id = devices.id) AND (group_id IS NULL OR group_id = '')",
        );
      } else {
        where.push(
          '(EXISTS (SELECT 1 FROM device_groups dg WHERE dg.device_id = devices.id AND dg.group_id = ?) OR group_id = ?)',
        );
        params.push(groupFilter, groupFilter);
      }
    }

    if (platformFilter) {
      if (platformFilter.includes('/')) {
        where.push('LOWER(platform) = ?');
        params.push(platformFilter.toLowerCase());
      } else {
        const lowerPlat = platformFilter.toLowerCase();
        where.push("(LOWER(platform) = ? OR LOWER(platform) LIKE ? ESCAPE '!')");
        params.push(lowerPlat, `${escapeLike(lowerPlat)}/%`);
      }
    }

    if (search) {
      const like = `%${escapeLike(search)}%`;
      where.push(
        "(name LIKE ? ESCAPE '!' OR hostname LIKE ? ESCAPE '!' OR ip_address LIKE ? ESCAPE '!')",
      );
      params.push(like, like, like);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const countRow = await driver.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM devices ${whereSql}`,
      params,
    );
    const rows = await driver.all<DeviceRow>(
      `SELECT * FROM devices ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    const groupMap = await loadDeviceGroupIdsMap(
      driver,
      rows.map((r) => r.id),
    );

    return ok(c, {
      total: Number(countRow?.total ?? 0),
      page,
      per_page: limit,
      devices: rows.map((row) => toDeviceDTO(row, runtimeCfg.heartbeatInterval, nowMs, groupMap.get(row.id))),
      incremental: false,
      server_time: nowIso,
    });
  });

  router.get('/:id', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<DeviceRow>('SELECT * FROM devices WHERE id = ? LIMIT 1', [id]);
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const [groupMap, runtimeCfg] = await Promise.all([
      loadDeviceGroupIdsMap(driver, [row.id]),
      resolveRuntimeConfig(driver, config),
    ]);
    return ok(c, toDeviceDTO(row, runtimeCfg.heartbeatInterval, Date.now(), groupMap.get(row.id)));
  });

  const handleUpdateDevice = async (c: Context<AppEnv, '/:id'>) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<DeviceRow>('SELECT * FROM devices WHERE id = ? LIMIT 1', [id]);
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const body = await readJsonBody<Partial<UpdateDeviceRequest>>(c, config.maxPayloadBytes);
    const updates: string[] = [];
    const params: SqlParam[] = [];
    let replaceGroupIds: string[] | null = null;

    if (body.name !== undefined) {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 100) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid device name (1-100)', 400);
      }
      updates.push('name = ?');
      params.push(name);
    }

    if (body.platform !== undefined) {
      const platform = typeof body.platform === 'string' ? body.platform.trim() : '';
      if (!platform || platform.length > 64) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid platform', 400);
      }
      updates.push('platform = ?');
      params.push(platform);
    }

    if (body.group_ids !== undefined) {
      if (!Array.isArray(body.group_ids) || body.group_ids.some((g) => typeof g !== 'string')) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'group_ids must be an array of strings', 400);
      }
      const groupCheck = await validateOwnedGroupIds(driver, body.group_ids, user);
      if (!groupCheck.ok) {
        return fail(c, groupCheck.code, groupCheck.message, groupCheck.status);
      }
      replaceGroupIds = groupCheck.groupIds;
      updates.push('group_id = ?');
      params.push(replaceGroupIds[0] ?? null);
    } else if (body.group_id !== undefined) {
      if (body.group_id === null || (typeof body.group_id === 'string' && !body.group_id.trim())) {
        replaceGroupIds = [];
        updates.push('group_id = NULL');
      } else if (typeof body.group_id === 'string') {
        const gid = body.group_id.trim();
        const groupCheck = await validateOwnedGroupIds(driver, [gid], user);
        if (!groupCheck.ok) {
          return fail(c, groupCheck.code, groupCheck.message, groupCheck.status);
        }
        replaceGroupIds = groupCheck.groupIds;
        updates.push('group_id = ?');
        params.push(replaceGroupIds[0]!);
      } else {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid group_id', 400);
      }
    }

    if (updates.length === 0) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'No updatable fields provided', 400);
    }

    const nowIso = new Date().toISOString();
    updates.push('updated_at = ?');
    params.push(nowIso, id);

    const stmts: SqlStatement[] = [
      { sql: `UPDATE devices SET ${updates.join(', ')} WHERE id = ?`, params },
    ];
    if (replaceGroupIds !== null) {
      stmts.push(...buildReplaceDeviceGroupsStmts(driver, id, replaceGroupIds, nowIso));
    }

    await driver.batch(stmts);
    const updated = await driver.get<DeviceRow>('SELECT * FROM devices WHERE id = ? LIMIT 1', [id]);
    if (!updated) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }

    const [groupMap, runtimeCfg] = await Promise.all([
      loadDeviceGroupIdsMap(driver, [id]),
      resolveRuntimeConfig(driver, config),
    ]);
    return ok(c, toDeviceDTO(updated, runtimeCfg.heartbeatInterval, Date.now(), groupMap.get(id)));
  };

  router.patch('/:id', handleUpdateDevice);
  router.put('/:id', handleUpdateDevice);

  const handleBatchDelete = async (c: Context<AppEnv>) => {
    const body = await readJsonBody<Partial<BatchDeleteDevicesRequest>>(
      c,
      c.get('config').maxPayloadBytes,
    );
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'ids must be a non-empty array', 400);
    }
    const uniqueIds = [
      ...new Set(
        body.ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    ];
    if (uniqueIds.length === 0 || uniqueIds.length !== body.ids.length) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'All ids must be unique non-empty strings', 400);
    }

    const driver = c.get('driver');
    const user = c.get('user');
    const placeholders = uniqueIds.map(() => '?').join(', ');
    const rows = await driver.all<{ id: string; owner_id: number }>(
      `SELECT id, owner_id FROM devices WHERE id IN (${placeholders})`,
      uniqueIds,
    );
    if (rows.length !== uniqueIds.length) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'One or more devices not found', 404);
    }
    if (user.role !== UserRole.ADMIN && rows.some((r) => Number(r.owner_id) !== user.id)) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    await deleteDevicesByIds(driver, uniqueIds);

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'batch_delete_devices',
      targetId: uniqueIds.join(',').slice(0, 128),
      ip: getClientIp(c),
    });

    return ok(c, { deleted_count: uniqueIds.length }, 'Devices deleted');
  };

  router.delete('/', handleBatchDelete);
  router.post('/batch-delete', handleBatchDelete);

  router.post('/:id/deploy-key', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<{ id: string; name: string; platform: string; owner_id: number }>(
      'SELECT id, name, platform, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const body = await readJsonBody<Partial<DeviceDeployKeyRequest>>(c, config.maxPayloadBytes);
    const rotate = body.rotate === true;
    const origin = getRequestOrigin(c);
    const resolved = await resolveOrCreateDeviceKey(
      driver,
      config,
      row,
      user,
      getClientIp(c),
      rotate,
    );

    return ok(
      c,
      buildDeployKeyResponse(
        origin,
        row,
        {
          id: resolved.id,
          name: resolved.name,
          api_key: resolved.apiKey,
          key_prefix: resolved.keyPrefix,
          created_at: resolved.createdAt,
        },
        resolved.created,
        resolved.created && rotate,
      ),
    );
  });

  router.get('/:id/auth-code', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');

    const row = await driver.get<{ id: string; owner_id: number }>(
      'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    return ok(c, await getDeviceAuthCode(driver, getRequestOrigin(c), row.id));
  });

  router.post('/:id/auth-code', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<{ id: string; name: string; platform: string; owner_id: number }>(
      'SELECT id, name, platform, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const origin = getRequestOrigin(c);
    const resolved = await resolveOrCreateDeviceKey(driver, config, row, user, getClientIp(c), false);
    const res = await enableDeviceAuthCode(driver, config, {
      origin,
      deviceId: row.id,
      userId: user.id,
      rawApiKey: resolved.apiKey,
    });

    return ok(c, res, 'Auth code enabled', 201);
  });

  router.delete('/:id/auth-code', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');

    const row = await driver.get<{ id: string; owner_id: number }>(
      'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    await disableDeviceAuthCode(driver, row.id);
    return ok(c, { enabled: false }, 'Auth code disabled');
  });

  router.post('/:id/upgrade', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');
    const config = c.get('config');

    const row = await driver.get<{ id: string; name: string; platform: string; owner_id: number }>(
      'SELECT id, name, platform, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    const body = await readJsonBody<Partial<UpgradeDeviceRequest>>(c, config.maxPayloadBytes);
    const version = (typeof body.version === 'string' && body.version.trim()) || 'latest';
    if (!/^(latest|v?[0-9A-Za-z][0-9A-Za-z._-]{0,63})$/.test(version)) {
      return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid target version format', 400);
    }

    let binUrl: string | undefined;
    if (typeof body.bin_url === 'string' && body.bin_url.trim()) {
      const candidate = body.bin_url.trim();
      if (!/^https?:\/\/[^\s'"`\\;$|&<>]+$/.test(candidate) || candidate.length > 512) {
        return fail(c, ErrorCode.VALIDATION_ERROR, 'Invalid custom binary URL', 400);
      }
      binUrl = candidate;
    }

    const origin = getRequestOrigin(c);
    const { shell, content } = buildUpgradeCommand(
      origin,
      row.platform,
      version,
      binUrl,
      body.lite === true,
    );

    const nowIso = new Date().toISOString();
    const cmdId = generateId('cmd');
    const execId = generateId('exec');
    const resId = generateId('res');
    const cmdName = `agent-upgrade: ${row.name} (${version})`;

    await driver.batch([
      {
        sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, env_vars_json, status, next_run_at, created_by, created_at, updated_at) VALUES (?, ?, 'immediate', '', ?, 'devices', ?, 120, ?, NULL, 'pending', NULL, ?, ?, ?)",
        params: [cmdId, cmdName, content, JSON.stringify([row.id]), shell, user.id, nowIso, nowIso],
      },
      {
        sql: "INSERT INTO command_targets (command_id, target_type, target_id) VALUES (?, 'devices', ?)",
        params: [cmdId, row.id],
      },
      {
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES (?, ?, 'queued', NULL, ?, NULL, ?)",
        params: [execId, cmdId, nowIso, nowIso],
      },
      {
        sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, log_content, timeout_at, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, '', NULL, NULL, NULL, NULL, ?, ?)",
        params: [resId, execId, cmdId, row.id, nowIso, nowIso],
      },
    ]);

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'upgrade_device',
      targetId: row.id,
      ip: getClientIp(c),
      detail: `${row.name} (${version}${body.lite ? ', lite' : ''})`,
      timestamp: nowIso,
    });

    const payload: UpgradeDeviceResponse = {
      command_id: cmdId,
      execution_id: execId,
      device_id: row.id,
      version,
    };
    return ok(c, payload, 'Agent upgrade scheduled', 201);
  });

  router.delete('/:id', async (c) => {
    const id = c.req.param('id');
    const driver = c.get('driver');
    const user = c.get('user');

    const row = await driver.get<{ id: string; owner_id: number }>(
      'SELECT id, owner_id FROM devices WHERE id = ? LIMIT 1',
      [id],
    );
    if (!row) {
      return fail(c, ErrorCode.DEVICE_NOT_FOUND, 'Device not found', 404);
    }
    if (Number(row.owner_id) !== user.id && user.role !== UserRole.ADMIN) {
      return fail(c, ErrorCode.FORBIDDEN, 'Forbidden', 403);
    }

    await deleteDevicesByIds(driver, [id]);

    await writeAuditLog(driver, {
      userId: user.id,
      username: user.username,
      action: 'delete_device',
      targetId: id,
      ip: getClientIp(c),
    });

    return ok(c, { id, deleted_count: 1 }, 'Device deleted');
  });

  return router;
}
