import type { Context } from 'hono';
import {
  ErrorCode,
  UserRole,
  type DeviceDTO,
  type DeviceMetrics,
  type DeviceStatus,
} from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver, SqlParam, SqlStatement } from '../db/driver';
import { authenticateApiKeyWithScope, type ApiKeyAuthResult, type AppEnv } from '../middleware/auth';
import { generateId, sha256Hex } from './crypto';
import { uniqueStrings } from './device-groups';
import { fail, parseJsonSafe } from './response';

const TOMBSTONE_TTL_MS = 30 * 86_400_000;

export interface DeviceTombstoneLookup {
  deviceId?: string;
  agentId?: string;
  apiKeyHash?: string;
}

export interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  arch: string;
  os_version: string;
  hostname: string;
  status: string;
  owner_id: number;
  group_id: string | null;
  ip_address: string;
  agent_id: string | null;
  agent_version: string;
  metrics_json: string | null;
  last_seen: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
}

export function getOnlineThresholdMs(configOrHeartbeatSec: AppConfig | number): number {
  const hbSec =
    typeof configOrHeartbeatSec === 'number'
      ? configOrHeartbeatSec
      : configOrHeartbeatSec.heartbeatInterval;
  return Math.max(hbSec * 3, 90) * 1000;
}

/**
 * Computes stricter liveness threshold for immediate command dispatch (`fail_if_offline`).
 * Polling agents refresh `last_seen` at least every 15s + pollInterval, so capping below the
 * 180s fleet-offline window detects dead/reclaimed nodes ~3x faster without false positives.
 */
export function getDispatchLivenessMs(heartbeatIntervalSec: number, pollIntervalSec: number): number {
  const onlineMs = getOnlineThresholdMs(heartbeatIntervalSec);
  const pollBasedMs = Math.max(pollIntervalSec * 3 + 25, 60) * 1000;
  return Math.min(onlineMs, pollBasedMs);
}

export function extractAgentApiKey(c: Context, bodyKey?: unknown): string {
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

export function isDeviceOnline(
  lastSeen: string | null | undefined,
  nowMs: number,
  thresholdMs: number,
): boolean {
  if (!lastSeen) return false;
  const ts = Date.parse(lastSeen);
  return Number.isFinite(ts) && ts > 0 && nowMs - ts <= thresholdMs;
}

export function toDeviceDTO(
  row: DeviceRow,
  configOrHeartbeatSec: AppConfig | number,
  nowMs: number = Date.now(),
  groupIds?: string[],
): DeviceDTO {
  const online = isDeviceOnline(row.last_seen, nowMs, getOnlineThresholdMs(configOrHeartbeatSec));
  const status: DeviceStatus = online ? 'online' : 'offline';
  const resolvedGroups = uniqueStrings(groupIds ?? (row.group_id ? [row.group_id] : []));
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    arch: row.arch || '',
    os_version: row.os_version || '',
    hostname: row.hostname || '',
    status,
    owner_id: Number(row.owner_id),
    group_id: resolvedGroups[0] ?? null,
    group_ids: resolvedGroups,
    ip_address: row.ip_address || '',
    agent_id: row.agent_id ?? undefined,
    agent_version: row.agent_version || '',
    metrics: parseJsonSafe<DeviceMetrics | null>(row.metrics_json, null),
    last_seen: row.last_seen || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function validateOwnedGroupIds(
  driver: SqlDriver,
  groupIds: string[],
  user: { id: number; role: UserRole },
): Promise<
  | { ok: true; groupIds: string[] }
  | { ok: false; status: 403 | 404; code: ErrorCode; message: string }
> {
  const cleanIds = uniqueStrings(groupIds);
  if (cleanIds.length === 0) {
    return { ok: true, groupIds: [] };
  }
  const placeholders = cleanIds.map(() => '?').join(', ');
  const groups = await driver.all<{ id: string; created_by: number }>(
    `SELECT id, created_by FROM \`groups\` WHERE id IN (${placeholders})`,
    cleanIds,
  );
  if (groups.length !== cleanIds.length) {
    return {
      ok: false,
      status: 404,
      code: ErrorCode.NOT_FOUND,
      message: cleanIds.length === 1 ? 'Group not found' : 'One or more groups not found',
    };
  }
  if (user.role !== UserRole.ADMIN && groups.some((g) => Number(g.created_by) !== user.id)) {
    return {
      ok: false,
      status: 403,
      code: ErrorCode.FORBIDDEN,
      message: 'Forbidden',
    };
  }
  return { ok: true, groupIds: cleanIds };
}

export async function isDeviceDeletedTombstone(
  driver: SqlDriver,
  lookup: DeviceTombstoneLookup,
  nowIso: string = new Date().toISOString(),
): Promise<boolean> {
  const clauses: string[] = [];
  const params: SqlParam[] = [];

  if (lookup.deviceId) {
    clauses.push('device_id = ?');
    params.push(lookup.deviceId);
  }
  if (lookup.agentId) {
    clauses.push('agent_id = ?');
    params.push(lookup.agentId);
  }
  if (lookup.apiKeyHash) {
    clauses.push('api_key_hash = ?');
    params.push(lookup.apiKeyHash);
  }
  if (clauses.length === 0) {
    return false;
  }

  params.push(nowIso);
  const row = await driver.get<{ id: string }>(
    `SELECT id FROM device_deletion_tombstones WHERE (${clauses.join(' OR ')}) AND expires_at > ? LIMIT 1`,
    params,
  );
  return Boolean(row);
}

export function deviceDeletedResponse(c: Context): Response {
  return fail(c, ErrorCode.DEVICE_DELETED, 'Device deleted; uninstall agent', 404, {
    uninstall: true,
  });
}

export async function authenticateAgentRequest(
  c: Context<AppEnv>,
  rawApiKey: string,
  nowIso: string,
  checkTombstone = true,
): Promise<{ ok: true; keyAuth: ApiKeyAuthResult } | { ok: false; response: Response }> {
  const driver = c.get('driver');
  const keyAuth = await authenticateApiKeyWithScope(driver, rawApiKey, nowIso);
  if (keyAuth) {
    return { ok: true, keyAuth };
  }
  if (checkTombstone && rawApiKey) {
    const apiKeyHash = await sha256Hex(rawApiKey);
    if (await isDeviceDeletedTombstone(driver, { apiKeyHash }, nowIso)) {
      return { ok: false, response: deviceDeletedResponse(c) };
    }
  }
  return { ok: false, response: fail(c, ErrorCode.UNAUTHORIZED, 'Invalid API key', 401) };
}

export async function failDeviceOrTombstone(
  c: Context<AppEnv>,
  driver: SqlDriver,
  lookup: DeviceTombstoneLookup,
  notFoundMessage: string,
  nowIso: string,
): Promise<Response> {
  if (await isDeviceDeletedTombstone(driver, lookup, nowIso)) {
    return deviceDeletedResponse(c);
  }
  return fail(c, ErrorCode.DEVICE_NOT_FOUND, notFoundMessage, 404);
}

export async function deleteDevicesByIds(
  driver: SqlDriver,
  ids: string[],
  now: Date = new Date(),
): Promise<void> {
  const cleanIds = uniqueStrings(ids);
  if (cleanIds.length === 0) return;

  const placeholders = cleanIds.map(() => '?').join(', ');
  const [deviceRows, agentRows, keyRows] = await Promise.all([
    driver.all<{ id: string; agent_id: string | null }>(
      `SELECT id, agent_id FROM devices WHERE id IN (${placeholders})`,
      cleanIds,
    ),
    driver.all<{ id: string; device_id: string }>(
      `SELECT id, device_id FROM agents WHERE device_id IN (${placeholders})`,
      cleanIds,
    ),
    driver.all<{ device_id: string; key_hash: string }>(
      `SELECT device_id, key_hash FROM api_keys WHERE device_id IN (${placeholders})`,
      cleanIds,
    ),
  ]);

  const agentsByDevice = new Map<string, Set<string>>();
  for (const row of deviceRows) {
    if (row.agent_id) {
      const set = agentsByDevice.get(row.id) ?? new Set<string>();
      set.add(row.agent_id);
      agentsByDevice.set(row.id, set);
    }
  }
  for (const row of agentRows) {
    if (row.id) {
      const set = agentsByDevice.get(row.device_id) ?? new Set<string>();
      set.add(row.id);
      agentsByDevice.set(row.device_id, set);
    }
  }

  const keysByDevice = new Map<string, Set<string>>();
  for (const row of keyRows) {
    if (row.key_hash) {
      const set = keysByDevice.get(row.device_id) ?? new Set<string>();
      set.add(row.key_hash);
      keysByDevice.set(row.device_id, set);
    }
  }

  const deletedAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + TOMBSTONE_TTL_MS).toISOString();
  const stmts: SqlStatement[] = [];

  for (const id of cleanIds) {
    const agentIds = [...(agentsByDevice.get(id) ?? [])];
    const keyHashes = [...(keysByDevice.get(id) ?? [])];
    const agentList: Array<string | null> = agentIds.length > 0 ? agentIds : [null];
    const keyList: Array<string | null> = keyHashes.length > 0 ? keyHashes : [null];

    for (const agentId of agentList) {
      for (const apiKeyHash of keyList) {
        stmts.push({
          sql: 'INSERT INTO device_deletion_tombstones (id, device_id, agent_id, api_key_hash, deleted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
          params: [generateId('tomb'), id, agentId, apiKeyHash, deletedAt, expiresAt],
        });
      }
    }

    stmts.push({ sql: 'DELETE FROM api_keys WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM agents WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM device_logs WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM device_groups WHERE device_id = ?', params: [id] });
    stmts.push({
      sql: "DELETE FROM command_targets WHERE target_type = 'devices' AND target_id = ?",
      params: [id],
    });
    stmts.push({ sql: 'DELETE FROM auth_codes WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM device_upgrade_skips WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM devices WHERE id = ?', params: [id] });
  }
  await driver.batch(stmts);
}
