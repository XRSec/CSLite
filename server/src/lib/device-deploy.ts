import type { DeviceDeployKeyResponse, UserRole } from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver, SqlStatement } from '../db/driver';
import { generateDeviceApiKey, generateId, sealApiKeySecret, sha256Hex, unsealApiKeySecret } from './crypto';
import { writeAuditLog } from './reconcile';

export interface BoundDeviceKeyParams {
  id: string;
  userId: number;
  deviceId: string;
  name: string;
  rawKey: string;
  keyHash: string;
  keyPrefix: string;
  keySecret: string;
  createdAt: string;
}

export function buildInstallCommands(
  origin: string,
  deviceId: string,
  apiKey: string = 'YOUR_API_KEY',
): Record<string, string> {
  const resolvedKey = apiKey.trim() || 'YOUR_API_KEY';
  const hostOrigin = origin.replace(/^https?:\/\//i, '');
  return {
    unix: `curl ${hostOrigin}/i | sh -s -- ${resolvedKey} ${deviceId}`,
    windows: `$k="${resolvedKey}";$d="${deviceId}";irm ${hostOrigin}/i.ps1|iex`,
    android: `curl ${hostOrigin}/ia | sh -s -- ${resolvedKey} ${deviceId}`,
  };
}

export function pickInstallCommand(platform: string, commands: Record<string, string>): string {
  const lower = platform.toLowerCase();
  if (lower.includes('win')) return commands.windows!;
  if (lower.includes('android')) return commands.android!;
  return commands.unix!;
}

export function buildDeployKeyResponse(
  origin: string,
  device: { id: string; platform: string },
  key: { id: string; name: string; api_key: string; key_prefix: string; created_at: string },
  created: boolean,
  rotated: boolean,
): DeviceDeployKeyResponse {
  const installCommands = buildInstallCommands(origin, device.id, key.api_key);
  return {
    id: key.id,
    device_id: device.id,
    name: key.name,
    api_key: key.api_key,
    key_prefix: key.key_prefix,
    created_at: key.created_at,
    created,
    rotated,
    install_command: pickInstallCommand(device.platform, installCommands),
    install_commands: installCommands,
  };
}

export async function createBoundDeviceKeyParams(
  userId: number,
  deviceId: string,
  deviceName: string,
  nowIso: string,
  encryptionSecret?: string,
): Promise<BoundDeviceKeyParams> {
  const id = generateId('key');
  const rawKey = generateDeviceApiKey();
  const keyHash = await sha256Hex(rawKey);
  const keyPrefix = `${rawKey.slice(0, 12)}...`;
  const keySecret = await sealApiKeySecret(rawKey, encryptionSecret);
  const name = `device:${deviceName}`.slice(0, 100);
  return {
    id,
    userId,
    deviceId,
    name,
    rawKey,
    keyHash,
    keyPrefix,
    keySecret,
    createdAt: nowIso,
  };
}

export function buildBoundKeyInsertStmt(boundKey: BoundDeviceKeyParams): SqlStatement {
  return {
    sql: 'INSERT INTO api_keys (id, user_id, name, key_hash, key_prefix, device_id, key_secret, last_used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)',
    params: [
      boundKey.id,
      boundKey.userId,
      boundKey.name,
      boundKey.keyHash,
      boundKey.keyPrefix,
      boundKey.deviceId,
      boundKey.keySecret,
      boundKey.createdAt,
    ],
  };
}

export interface ResolvedDeviceKey {
  id: string;
  name: string;
  apiKey: string;
  keyPrefix: string;
  createdAt: string;
  created: boolean;
}

export async function resolveOrCreateDeviceKey(
  driver: SqlDriver,
  config: AppConfig,
  device: { id: string; name: string; owner_id: number },
  actor: { id: number; username: string; role: UserRole },
  ip: string,
  rotate = false,
): Promise<ResolvedDeviceKey> {
  if (!rotate) {
    const existing = await driver.get<{
      id: string;
      name: string;
      key_prefix: string;
      key_secret: string | null;
      created_at: string;
    }>(
      'SELECT id, name, key_prefix, key_secret, created_at FROM api_keys WHERE device_id = ? ORDER BY created_at DESC LIMIT 1',
      [device.id],
    );
    if (existing) {
      const rawKey = await unsealApiKeySecret(existing.key_secret, config.encryptionKey);
      if (rawKey) {
        return {
          id: existing.id,
          name: existing.name,
          apiKey: rawKey,
          keyPrefix: existing.key_prefix,
          createdAt: existing.created_at,
          created: false,
        };
      }
    }
  }

  const ownerExists = await driver.get<{ id: number }>(
    'SELECT id FROM users WHERE id = ? LIMIT 1',
    [Number(device.owner_id)],
  );
  const targetUserId = ownerExists ? Number(ownerExists.id) : actor.id;
  const nowIso = new Date().toISOString();
  const boundKey = await createBoundDeviceKeyParams(
    targetUserId,
    device.id,
    device.name,
    nowIso,
    config.encryptionKey,
  );

  await driver.batch([
    { sql: 'DELETE FROM api_keys WHERE device_id = ?', params: [device.id] },
    buildBoundKeyInsertStmt(boundKey),
  ]);

  await writeAuditLog(driver, {
    userId: actor.id,
    username: actor.username,
    action: rotate ? 'rotate_device_api_key' : 'bind_device_api_key',
    targetId: device.id,
    ip,
    detail: `${device.name} (${boundKey.id})`,
    timestamp: nowIso,
  });

  return {
    id: boundKey.id,
    name: boundKey.name,
    apiKey: boundKey.rawKey,
    keyPrefix: boundKey.keyPrefix,
    createdAt: nowIso,
    created: true,
  };
}
