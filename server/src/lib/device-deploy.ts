import type { DeviceDeployKeyResponse } from '../../../shared/types';
import type { SqlStatement } from '../db/driver';
import { generateDeviceApiKey, generateId, sealApiKeySecret, sha256Hex } from './crypto';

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
  return {
    unix: `curl -fsSL ${origin}/i | sh -s -- ${resolvedKey} ${deviceId}`,
    windows: `$k="${resolvedKey}";$d="${deviceId}";irm ${origin}/i.ps1|iex`,
    android: `curl -fsSL ${origin}/ia | sh -s -- ${resolvedKey} ${deviceId}`,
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
