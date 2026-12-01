import type { DeviceAuthCodeResponse, RedeemAuthCodeResponse } from '../../../shared/types';
import type { AppConfig } from '../config';
import type { SqlDriver } from '../db/driver';
import { constantTimeEqual, generateId, sealApiKeySecret, unsealApiKeySecret } from './crypto';
import { buildInstallCommands, pickInstallCommand } from './device-deploy';

export const AUTH_CODE_STEP_SEC = 60;
export const AUTH_CODE_MAX_USES = 5;
export const AUTH_CODE_MAX_FAILS = 5;
export const AUTH_CODE_TTL_MS = 5 * 60_000;

interface AuthCodeRow {
  id: string;
  device_id: string;
  totp_secret: string;
  api_key_secret: string;
  remaining_uses: number;
  max_uses: number;
  failed_attempts: number;
  expires_at: string;
  device_name?: string | null;
  device_platform?: string | null;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function randomTotpSecretHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/** Computes a 6-digit TOTP using HMAC-SHA256 and 60-second time steps. */
export async function computeTotp6(secretHex: string, step: number): Promise<string> {
  const keyBytes = hexToBytes(secretHex);
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(keyBytes),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const msg = new ArrayBuffer(8);
  const view = new DataView(msg);
  view.setBigUint64(0, BigInt(Math.max(0, Math.floor(step))), false);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const offset = sig[sig.length - 1]! & 0x0f;
  const bin =
    ((sig[offset]! & 0x7f) << 24) |
    ((sig[offset + 1]! & 0xff) << 16) |
    ((sig[offset + 2]! & 0xff) << 8) |
    (sig[offset + 3]! & 0xff);
  return String(bin % 1_000_000).padStart(6, '0');
}

function validForSeconds(nowMs: number): number {
  const rem = AUTH_CODE_STEP_SEC - (Math.floor(nowMs / 1000) % AUTH_CODE_STEP_SEC);
  return rem === 0 ? AUTH_CODE_STEP_SEC : rem;
}

async function pruneStaleAuthCodes(driver: SqlDriver, nowIso: string): Promise<void> {
  await driver.run(
    'DELETE FROM auth_codes WHERE expires_at <= ? OR remaining_uses <= 0 OR failed_attempts >= ?',
    [nowIso, AUTH_CODE_MAX_FAILS],
  );
}

export async function getDeviceAuthCode(
  driver: SqlDriver,
  origin: string,
  deviceId: string,
): Promise<DeviceAuthCodeResponse> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await pruneStaleAuthCodes(driver, nowIso);

  const row = await driver.get<AuthCodeRow>(
    'SELECT id, device_id, totp_secret, api_key_secret, remaining_uses, max_uses, failed_attempts, expires_at FROM auth_codes WHERE device_id = ? AND expires_at > ? AND remaining_uses > 0 AND failed_attempts < ? LIMIT 1',
    [deviceId, nowIso, AUTH_CODE_MAX_FAILS],
  );
  if (!row) {
    return {
      enabled: false,
      step_seconds: AUTH_CODE_STEP_SEC,
      max_uses: AUTH_CODE_MAX_USES,
      remaining_uses: 0,
    };
  }

  const step = Math.floor(nowMs / (AUTH_CODE_STEP_SEC * 1000));
  const code = await computeTotp6(row.totp_secret, step);
  return {
    enabled: true,
    code,
    totp_secret: row.totp_secret,
    step_seconds: AUTH_CODE_STEP_SEC,
    valid_for_seconds: validForSeconds(nowMs),
    max_uses: Number(row.max_uses),
    remaining_uses: Number(row.remaining_uses),
    expires_at: row.expires_at,
    curl_command: `curl ${origin.replace(/^https?:\/\//i, '')}/i | sh`,
  };
}

export async function enableDeviceAuthCode(
  driver: SqlDriver,
  config: AppConfig,
  opts: {
    origin: string;
    deviceId: string;
    userId: number;
    rawApiKey: string;
  },
): Promise<DeviceAuthCodeResponse> {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + AUTH_CODE_TTL_MS).toISOString();
  await pruneStaleAuthCodes(driver, nowIso);
  await driver.run('DELETE FROM auth_codes WHERE device_id = ?', [opts.deviceId]);

  const otherActive = await driver.all<{ totp_secret: string }>(
    'SELECT totp_secret FROM auth_codes WHERE expires_at > ? AND remaining_uses > 0 AND failed_attempts < ?',
    [nowIso, AUTH_CODE_MAX_FAILS],
  );
  const step = Math.floor(nowMs / (AUTH_CODE_STEP_SEC * 1000));
  const takenCodes = new Set<string>();
  for (const r of otherActive) {
    takenCodes.add(await computeTotp6(r.totp_secret, step));
    takenCodes.add(await computeTotp6(r.totp_secret, step - 1));
  }

  let totpSecret = randomTotpSecretHex();
  for (let i = 0; i < 6; i++) {
    const candidate = await computeTotp6(totpSecret, step);
    const prevCandidate = await computeTotp6(totpSecret, step - 1);
    if (!takenCodes.has(candidate) && !takenCodes.has(prevCandidate)) {
      break;
    }
    totpSecret = randomTotpSecretHex();
  }

  const sealedKey = await sealApiKeySecret(opts.rawApiKey, config.encryptionKey);
  await driver.run(
    'INSERT INTO auth_codes (id, device_id, user_id, totp_secret, api_key_secret, remaining_uses, max_uses, failed_attempts, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)',
    [
      generateId('auth'),
      opts.deviceId,
      opts.userId,
      totpSecret,
      sealedKey,
      AUTH_CODE_MAX_USES,
      AUTH_CODE_MAX_USES,
      expiresAt,
      nowIso,
    ],
  );

  const code = await computeTotp6(totpSecret, step);
  return {
    enabled: true,
    code,
    totp_secret: totpSecret,
    step_seconds: AUTH_CODE_STEP_SEC,
    valid_for_seconds: validForSeconds(nowMs),
    max_uses: AUTH_CODE_MAX_USES,
    remaining_uses: AUTH_CODE_MAX_USES,
    expires_at: expiresAt,
    curl_command: `curl ${opts.origin.replace(/^https?:\/\//i, '')}/i | sh`,
  };
}

export async function disableDeviceAuthCode(driver: SqlDriver, deviceId: string): Promise<void> {
  await driver.run('DELETE FROM auth_codes WHERE device_id = ?', [deviceId]);
}

export type RedeemAuthCodeOutcome =
  | { ok: true; data: RedeemAuthCodeResponse }
  | { ok: false; reason: 'invalid_format' | 'unavailable' | 'mismatch'; remainingAttempts?: number };

export async function redeemAuthCode(
  driver: SqlDriver,
  config: AppConfig,
  rawCode: string,
  origin: string,
): Promise<RedeemAuthCodeOutcome> {
  const code = rawCode.replace(/\s+/g, '').replace(/^t-/i, '');
  if (!/^\d{6}$/.test(code)) {
    return { ok: false, reason: 'invalid_format' };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await pruneStaleAuthCodes(driver, nowIso);

  const activeRows = await driver.all<AuthCodeRow>(
    'SELECT a.id, a.device_id, a.totp_secret, a.api_key_secret, a.remaining_uses, a.max_uses, a.failed_attempts, a.expires_at, d.name AS device_name, d.platform AS device_platform FROM auth_codes a LEFT JOIN devices d ON d.id = a.device_id WHERE a.expires_at > ? AND a.remaining_uses > 0 AND a.failed_attempts < ?',
    [nowIso, AUTH_CODE_MAX_FAILS],
  );

  if (activeRows.length === 0) {
    return { ok: false, reason: 'unavailable' };
  }

  const step = Math.floor(nowMs / (AUTH_CODE_STEP_SEC * 1000));
  let matched: AuthCodeRow | null = null;
  for (const row of activeRows) {
    const curCode = await computeTotp6(row.totp_secret, step);
    const prevCode = await computeTotp6(row.totp_secret, step - 1);
    if (constantTimeEqual(code, curCode) || constantTimeEqual(code, prevCode)) {
      matched = row;
      break;
    }
  }

  if (!matched) {
    // Circuit breaker: count failed attempts across all active windows and burn at max fails
    await driver.run(
      'UPDATE auth_codes SET failed_attempts = failed_attempts + 1 WHERE expires_at > ?',
      [nowIso],
    );
    await driver.run('DELETE FROM auth_codes WHERE failed_attempts >= ?', [AUTH_CODE_MAX_FAILS]);
    const maxFailsSeen = Math.max(...activeRows.map((r) => Number(r.failed_attempts) + 1));
    return {
      ok: false,
      reason: 'mismatch',
      remainingAttempts: Math.max(0, AUTH_CODE_MAX_FAILS - maxFailsSeen),
    };
  }

  const claim = await driver.run(
    'UPDATE auth_codes SET remaining_uses = remaining_uses - 1, failed_attempts = 0 WHERE id = ? AND remaining_uses > 0 AND failed_attempts < ? AND expires_at > ?',
    [matched.id, AUTH_CODE_MAX_FAILS, nowIso],
  );
  if (claim.changes !== 1) {
    return { ok: false, reason: 'unavailable' };
  }

  const remainingAfter = Math.max(0, Number(matched.remaining_uses) - 1);
  if (remainingAfter === 0) {
    await driver.run('DELETE FROM auth_codes WHERE id = ?', [matched.id]);
  }

  const apiKey = await unsealApiKeySecret(matched.api_key_secret, config.encryptionKey);
  if (!apiKey) {
    return { ok: false, reason: 'unavailable' };
  }

  const installCommands = buildInstallCommands(origin, matched.device_id, apiKey);
  return {
    ok: true,
    data: {
      device_id: matched.device_id,
      device_name: matched.device_name || matched.device_id,
      api_key: apiKey,
      install_command: pickInstallCommand(matched.device_platform || 'linux', installCommands),
      install_commands: installCommands,
      remaining_uses: remainingAfter,
      max_uses: Number(matched.max_uses),
      expires_at: matched.expires_at,
    },
  };
}
