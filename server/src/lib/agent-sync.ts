import type { Context } from 'hono';
import type {
  AgentPollCommandsRequest,
  CommandTask,
  CommandType,
  DeviceMetrics,
} from '../../../shared/types';
import type { SqlDriver, SqlStatement } from '../db/driver';
import type { AppEnv } from '../middleware/auth';
import { maybeDispatchAutoUpgrade } from './auto-upgrade';
import { nextCronAfter } from './cron';
import { generateId } from './crypto';
import { loadDeviceGroupIdsMap, uniqueStrings } from './device-groups';
import { getOnlineThresholdMs, isDeviceOnline } from './device-helpers';
import { writeDeviceLog } from './reconcile';
import { getClientIp, parseJsonSafe } from './response';
import type { ResolvedRuntimeConfig } from './runtime-settings';

export interface AgentDeviceRow {
  agent_id: string;
  device_id: string;
  device_name?: string;
  platform?: string;
  owner_id: number;
  device_status: string;
  device_last_seen: string;
  last_heartbeat: string | null;
  group_id: string | null;
  ip_address: string;
  agent_version: string;
  metrics_json: string | null;
  os_version: string;
  hostname: string;
}

export type PollTelemetry = Pick<
  Partial<AgentPollCommandsRequest>,
  'metrics' | 'ip_address' | 'version' | 'os_version' | 'hostname'
>;

interface DueScheduledCommandRow {
  id: string;
  type: CommandType;
  schedule: string;
  target_type: string;
  next_run_at: string;
}

export function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const maybe = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (maybe.code === 'ER_DUP_ENTRY' || maybe.errno === 1062) return true;
  const msg = String(maybe.message ?? '');
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT|Duplicate entry/i.test(msg);
}

async function resolveCommandTargetDeviceIds(
  driver: SqlDriver,
  commandId: string,
  targetType: string,
): Promise<string[]> {
  if (targetType === 'devices') {
    const rows = await driver.all<{ target_id: string }>(
      "SELECT target_id FROM command_targets WHERE command_id = ? AND target_type = 'devices'",
      [commandId],
    );
    return uniqueStrings(rows.map((r) => r.target_id));
  }
  const rows = await driver.all<{ id: string }>(
    "SELECT DISTINCT d.id FROM devices d INNER JOIN command_targets ct ON ct.target_type = 'groups' LEFT JOIN device_groups dg ON dg.device_id = d.id AND dg.group_id = ct.target_id WHERE ct.command_id = ? AND (dg.group_id IS NOT NULL OR d.group_id = ct.target_id)",
    [commandId],
  );
  return uniqueStrings(rows.map((r) => r.id));
}

export async function materializeDueScheduledForDevice(
  driver: SqlDriver,
  effectiveTimeZone: string,
  deviceId: string,
  fallbackGroupId: string | null,
  now: Date,
  nowIso: string,
): Promise<void> {
  const groupMap = await loadDeviceGroupIdsMap(driver, [deviceId]);
  const groupIds = uniqueStrings([...(groupMap.get(deviceId) ?? []), fallbackGroupId]);

  const dueCommands =
    groupIds.length > 0
      ? await driver.all<DueScheduledCommandRow>(
          `SELECT DISTINCT c.id, c.type, c.schedule, c.target_type, c.next_run_at FROM commands c INNER JOIN command_targets ct ON ct.command_id = c.id WHERE ((c.type = 'cron' AND c.status IN ('pending', 'running')) OR (c.type = 'once' AND c.status = 'pending')) AND c.next_run_at IS NOT NULL AND c.next_run_at <= ? AND ((ct.target_type = 'devices' AND ct.target_id = ?) OR (ct.target_type = 'groups' AND ct.target_id IN (${groupIds.map(() => '?').join(', ')}))) ORDER BY c.next_run_at ASC LIMIT 10`,
          [nowIso, deviceId, ...groupIds],
        )
      : await driver.all<DueScheduledCommandRow>(
          "SELECT DISTINCT c.id, c.type, c.schedule, c.target_type, c.next_run_at FROM commands c INNER JOIN command_targets ct ON ct.command_id = c.id WHERE ((c.type = 'cron' AND c.status IN ('pending', 'running')) OR (c.type = 'once' AND c.status = 'pending')) AND c.next_run_at IS NOT NULL AND c.next_run_at <= ? AND ct.target_type = 'devices' AND ct.target_id = ? ORDER BY c.next_run_at ASC LIMIT 10",
          [nowIso, deviceId],
        );

  if (dueCommands.length === 0) return;

  for (const cmd of dueCommands) {
    const scheduledFor = cmd.next_run_at;
    const targetDeviceIds = await resolveCommandTargetDeviceIds(driver, cmd.id, cmd.target_type);
    if (!targetDeviceIds.includes(deviceId)) {
      targetDeviceIds.push(deviceId);
    }

    const execId = generateId('exec');
    const stmts: SqlStatement[] = [
      {
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES (?, ?, 'queued', ?, ?, NULL, ?)",
        params: [execId, cmd.id, scheduledFor, nowIso, nowIso],
      },
    ];

    for (const devId of targetDeviceIds) {
      stmts.push({
        sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, log_content, timeout_at, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, '', NULL, NULL, NULL, NULL, ?, ?)",
        params: [generateId('res'), execId, cmd.id, devId, nowIso, nowIso],
      });
    }

    if (cmd.type === 'cron') {
      const nextRun = nextCronAfter(cmd.schedule, now, effectiveTimeZone);
      stmts.push({
        sql: 'UPDATE commands SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?',
        params: [nextRun, nowIso, cmd.id, scheduledFor],
      });
    } else {
      stmts.push({
        sql: "UPDATE commands SET status = 'running', next_run_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending' AND next_run_at = ?",
        params: [nowIso, cmd.id, scheduledFor],
      });
    }

    try {
      await driver.batch(stmts);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        continue;
      }
      throw err;
    }
  }
}

export function hasPollTelemetry(telemetry?: PollTelemetry): boolean {
  if (!telemetry) return false;
  if (telemetry.metrics && typeof telemetry.metrics === 'object' && !Array.isArray(telemetry.metrics)) {
    return true;
  }
  return Boolean(
    (typeof telemetry.ip_address === 'string' && telemetry.ip_address.trim()) ||
      (typeof telemetry.version === 'string' && telemetry.version.trim()) ||
      (typeof telemetry.os_version === 'string' && telemetry.os_version.trim()) ||
      (typeof telemetry.hostname === 'string' && telemetry.hostname.trim()),
  );
}

export function summarizeMetrics(metricsObj: DeviceMetrics | null): string {
  if (!metricsObj) return '';
  const parts: string[] = [];
  if (typeof metricsObj.cpu_usage === 'number' && Number.isFinite(metricsObj.cpu_usage)) {
    parts.push(`CPU ${metricsObj.cpu_usage.toFixed(1)}%`);
  }
  if (typeof metricsObj.memory_percent === 'number' && Number.isFinite(metricsObj.memory_percent)) {
    parts.push(`Mem ${metricsObj.memory_percent.toFixed(1)}%`);
  } else if (typeof metricsObj.memory_used === 'number' && Number.isFinite(metricsObj.memory_used)) {
    const memSummary =
      typeof metricsObj.memory_total === 'number' && metricsObj.memory_total > 0
        ? `Mem ${metricsObj.memory_used}/${metricsObj.memory_total}`
        : `Mem ${metricsObj.memory_used}`;
    parts.push(memSummary);
  }
  if (typeof metricsObj.disk_usage === 'number' && Number.isFinite(metricsObj.disk_usage)) {
    parts.push(`Disk ${metricsObj.disk_usage.toFixed(1)}%`);
  }
  if (typeof metricsObj.load_avg === 'string' && metricsObj.load_avg.trim()) {
    parts.push(`Load ${metricsObj.load_avg.trim()}`);
  }
  if (
    typeof metricsObj.network_in === 'number' &&
    Number.isFinite(metricsObj.network_in) &&
    typeof metricsObj.network_out === 'number' &&
    Number.isFinite(metricsObj.network_out)
  ) {
    parts.push(`Net ↓${Math.round(metricsObj.network_in)} ↑${Math.round(metricsObj.network_out)} KB/s`);
  }
  return parts.join(', ');
}

export async function persistAgentTelemetry(
  c: Context<AppEnv>,
  driver: SqlDriver,
  row: AgentDeviceRow,
  telemetry: PollTelemetry,
  nowIso: string,
  runtimeCfg: ResolvedRuntimeConfig,
): Promise<void> {
  const nextIp =
    getClientIp(c, typeof telemetry.ip_address === 'string' ? telemetry.ip_address : undefined) ||
    row.ip_address;
  const nextVersion =
    typeof telemetry.version === 'string' && telemetry.version.trim()
      ? telemetry.version.trim().slice(0, 64)
      : row.agent_version;
  const nextOsVersion =
    typeof telemetry.os_version === 'string' && telemetry.os_version.trim()
      ? telemetry.os_version.trim().slice(0, 191)
      : row.os_version;
  const nextHostname =
    typeof telemetry.hostname === 'string' && telemetry.hostname.trim()
      ? telemetry.hostname.trim().slice(0, 191)
      : row.hostname;
  const metricsObj =
    telemetry.metrics && typeof telemetry.metrics === 'object' && !Array.isArray(telemetry.metrics)
      ? telemetry.metrics
      : null;
  const nextMetricsJson = metricsObj ? JSON.stringify(metricsObj) : row.metrics_json;
  const nowMs = Date.parse(nowIso) || Date.now();
  const recoveredFromOffline =
    Boolean(row.device_last_seen) &&
    !isDeviceOnline(row.device_last_seen, nowMs, getOnlineThresholdMs(runtimeCfg.heartbeatInterval));

  await driver.batch([
    {
      sql: "UPDATE devices SET last_seen = ?, status = 'online', ip_address = ?, os_version = ?, hostname = ?, agent_version = ?, metrics_json = ?, updated_at = ? WHERE id = ?",
      params: [
        nowIso,
        nextIp,
        nextOsVersion,
        nextHostname,
        nextVersion,
        nextMetricsJson,
        nowIso,
        row.device_id,
      ],
    },
    {
      sql: 'UPDATE agents SET last_heartbeat = ?, heartbeat_metrics = ?, version = ?, updated_at = ? WHERE id = ?',
      params: [nowIso, nextMetricsJson, nextVersion, nowIso, row.agent_id],
    },
  ]);

  const metricSummary = summarizeMetrics(metricsObj);
  if (recoveredFromOffline) {
    await writeDeviceLog(
      driver,
      row.device_id,
      'health_online',
      `Device recovered online after offline period${metricSummary ? ` (${metricSummary})` : ''}`,
      {
        previous_last_seen: row.device_last_seen,
        ip_address: nextIp,
        agent_version: nextVersion,
        ...(metricsObj ? { metrics: metricsObj } : {}),
      },
      nowIso,
    );
  } else if (metricsObj) {
    const minGapMs = Math.max(30_000, Math.floor(runtimeCfg.heartbeatInterval * 0.75) * 1000);
    const lastLoggedRow = await driver.get<{ max_ts: string | null }>(
      "SELECT MAX(timestamp) AS max_ts FROM device_logs WHERE device_id = ? AND type IN ('heartbeat', 'health_online')",
      [row.device_id],
    );
    const prevLoggedMs = lastLoggedRow?.max_ts ? Date.parse(lastLoggedRow.max_ts) : 0;
    const shouldLogHeartbeat =
      !Number.isFinite(prevLoggedMs) ||
      prevLoggedMs <= 0 ||
      nowMs - prevLoggedMs >= minGapMs;
    if (shouldLogHeartbeat) {
      await writeDeviceLog(
        driver,
        row.device_id,
        'heartbeat',
        metricSummary ? `Heartbeat OK (${metricSummary})` : 'Heartbeat OK',
        { ip_address: nextIp, agent_version: nextVersion, metrics: metricsObj },
        nowIso,
      );
    }
  }

  const reportedVersion =
    typeof telemetry.version === 'string' && telemetry.version.trim()
      ? telemetry.version.trim().slice(0, 64)
      : '';
  if (reportedVersion) {
    try {
      await maybeDispatchAutoUpgrade(
        c,
        driver,
        c.get('config'),
        runtimeCfg,
        row,
        reportedVersion,
        nowIso,
      );
    } catch {
      // Auto-upgrade dispatch must never fail heartbeat/telemetry ingestion.
    }
  }
}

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

/**
 * Atomically claims up to `limit` queued execution_results for `deviceId` and sets execution timeout_at.
 */
export async function claimQueuedTasksForDevice(
  driver: SqlDriver,
  deviceId: string,
  limit: number,
  defaultTimeoutSeconds: number,
): Promise<CommandTask[]> {
  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const candidates = await driver.all<QueuedTaskRow>(
    "SELECT er.id, er.execution_id, er.command_id, c.name AS cmd_name, c.type AS cmd_type, c.schedule AS cmd_schedule, c.content AS cmd_content, c.timeout AS cmd_timeout, c.shell AS cmd_shell, c.env_vars_json AS cmd_env_vars_json FROM execution_results er INNER JOIN commands c ON c.id = er.command_id WHERE er.device_id = ? AND er.status = 'queued' AND c.status IN ('pending', 'running') ORDER BY er.created_at ASC LIMIT ?",
    [deviceId, limit],
  );
  const tasks: CommandTask[] = [];
  for (const row of candidates) {
    const timeoutSec =
      Number(row.cmd_timeout) > 0 ? Number(row.cmd_timeout) : defaultTimeoutSeconds;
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
        env_vars: parseJsonSafe<Record<string, string> | undefined>(
          row.cmd_env_vars_json,
          undefined,
        ),
      });
    }
  }
  return tasks;
}
