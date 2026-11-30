import type { Context } from 'hono';
import type { AppConfig } from '../config';
import type { SqlDriver } from '../db/driver';
import type { AppEnv } from '../middleware/auth';
import { enqueueDeviceUpgradeCommand } from './device-upgrade';
import { fetchReleaseAssetDigests } from './github-release';
import { writeDeviceLog } from './reconcile';
import { getRequestOrigin } from './response';
import type { ResolvedRuntimeConfig } from './runtime-settings';

const AUTO_UPGRADE_COOLDOWN_MS = 30 * 60 * 1000;

export function parseSemver(raw: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/i.exec(raw.trim());
  if (!m) return null;
  const major = Number.parseInt(m[1]!, 10);
  const minor = Number.parseInt(m[2]!, 10);
  const patch = Number.parseInt(m[3]!, 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return null;
  }
  return [major, minor, patch];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

export interface AutoUpgradeCandidate {
  device_id: string;
  device_name?: string;
  owner_id: number;
  platform?: string;
}

/**
 * Checks whether a heartbeat-reported agent version trails the configured target version
 * and queues a deduplicated, cooldown-guarded upgrade command for the device.
 */
export async function maybeDispatchAutoUpgrade(
  c: Context<AppEnv>,
  driver: SqlDriver,
  config: AppConfig,
  runtimeCfg: ResolvedRuntimeConfig,
  device: AutoUpgradeCandidate,
  reportedVersion: string,
  nowIso: string,
): Promise<boolean> {
  if (!runtimeCfg.autoUpgrade) return false;

  const targetVersion = config.agentVersion.trim();
  const reported = parseSemver(reportedVersion);
  const target = parseSemver(targetVersion);
  if (!reported || !target || compareSemver(reported, target) >= 0) {
    return false;
  }

  const skipped = await driver.get<{ version: string }>(
    'SELECT version FROM device_upgrade_skips WHERE device_id = ? AND version = ? LIMIT 1',
    [device.device_id, targetVersion],
  );
  if (skipped) return false;

  const nowMs = Date.parse(nowIso) || Date.now();
  const cutoffIso = new Date(nowMs - AUTO_UPGRADE_COOLDOWN_MS).toISOString();
  const targetSuffixPattern = `%(${targetVersion})`;

  const existing = await driver.get<{ id: string }>(
    `SELECT er.id
     FROM execution_results er
     INNER JOIN commands c ON c.id = er.command_id
     WHERE er.device_id = ?
       AND c.name LIKE 'agent-upgrade:%'
       AND (er.status IN ('queued', 'running') OR (er.created_at >= ? AND c.name LIKE ?))
     LIMIT 1`,
    [device.device_id, cutoffIso, targetSuffixPattern],
  );
  if (existing) return false;

  const digestCfg =
    runtimeCfg.githubToken !== config.githubToken
      ? { ...config, githubToken: runtimeCfg.githubToken }
      : config;
  const releaseLookup = await fetchReleaseAssetDigests(digestCfg, targetVersion);
  if (!releaseLookup.found) {
    return false;
  }

  const origin = getRequestOrigin(c);
  const { commandId, executionId } = await enqueueDeviceUpgradeCommand({
    driver,
    origin,
    deviceId: device.device_id,
    deviceName: device.device_name || device.device_id,
    platform: device.platform || 'linux',
    userId: Number(device.owner_id),
    version: targetVersion,
    auto: true,
    sha256Map: releaseLookup.digests,
    nowIso,
  });

  await writeDeviceLog(
    driver,
    device.device_id,
    'auto_upgrade',
    `Auto-upgrade queued (${reportedVersion} -> ${targetVersion})`,
    {
      from_version: reportedVersion,
      target_version: targetVersion,
      command_id: commandId,
      execution_id: executionId,
    },
    nowIso,
  );
  return true;
}

export interface RecordUpgradeStatusInput {
  driver: SqlDriver;
  deviceId: string;
  version: string;
  sha256: string;
  status: 'startup_failed' | 'download_failed' | 'verified';
  hashVerified: boolean;
  reason: string;
  nowIso: string;
}

/**
 * Records daemon-reported upgrade outcomes. Only hash-verified startup failures
 * mark the version as skipped so transient download errors continue retrying.
 */
export async function recordDeviceUpgradeStatus(
  input: RecordUpgradeStatusInput,
): Promise<{ skipped: boolean }> {
  const version = input.version.trim().slice(0, 64);
  const sha256 = input.sha256.trim().toLowerCase().slice(0, 64);
  const reason = input.reason.trim().slice(0, 255);

  if (input.status === 'startup_failed' && input.hashVerified) {
    const sql =
      input.driver.dialect === 'mysql'
        ? 'REPLACE INTO device_upgrade_skips (device_id, version, sha256, reason, created_at) VALUES (?, ?, ?, ?, ?)'
        : 'INSERT OR REPLACE INTO device_upgrade_skips (device_id, version, sha256, reason, created_at) VALUES (?, ?, ?, ?, ?)';
    await input.driver.run(sql, [input.deviceId, version, sha256, reason, input.nowIso]);
    await writeDeviceLog(
      input.driver,
      input.deviceId,
      'upgrade_skipped',
      `Skipped broken upgrade ${version}${reason ? ` (${reason})` : ''}`,
      { version, sha256, reason, hash_verified: true },
      input.nowIso,
    );
    return { skipped: true };
  }

  if (input.status === 'verified') {
    await input.driver.run('DELETE FROM device_upgrade_skips WHERE device_id = ? AND version = ?', [
      input.deviceId,
      version,
    ]);
    return { skipped: false };
  }

  await writeDeviceLog(
    input.driver,
    input.deviceId,
    'upgrade_failed',
    `Upgrade ${input.status} for ${version}${reason ? ` (${reason})` : ''}`,
    { version, sha256, reason, status: input.status, hash_verified: input.hashVerified },
    input.nowIso,
  );
  return { skipped: false };
}

export async function clearDeviceUpgradeSkips(
  driver: SqlDriver,
  deviceId: string,
  version?: string,
): Promise<void> {
  if (!version || version === 'latest') {
    await driver.run('DELETE FROM device_upgrade_skips WHERE device_id = ?', [deviceId]);
    return;
  }
  await driver.run('DELETE FROM device_upgrade_skips WHERE device_id = ? AND version = ?', [
    deviceId,
    version,
  ]);
}
