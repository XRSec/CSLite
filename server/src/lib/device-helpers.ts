import {
  ErrorCode,
  UserRole,
  type DeviceDTO,
  type DeviceMetrics,
  type DeviceStatus,
} from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver, SqlStatement } from '../db/driver';
import { uniqueStrings } from './device-groups';
import { parseJsonSafe } from './response';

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

export async function deleteDevicesByIds(driver: SqlDriver, ids: string[]): Promise<void> {
  const stmts: SqlStatement[] = [];
  for (const id of ids) {
    stmts.push({ sql: 'DELETE FROM api_keys WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM agents WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM device_logs WHERE device_id = ?', params: [id] });
    stmts.push({ sql: 'DELETE FROM device_groups WHERE device_id = ?', params: [id] });
    stmts.push({
      sql: "DELETE FROM command_targets WHERE target_type = 'devices' AND target_id = ?",
      params: [id],
    });
    stmts.push({ sql: 'DELETE FROM devices WHERE id = ?', params: [id] });
  }
  await driver.batch(stmts);
}
