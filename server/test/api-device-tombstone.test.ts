import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../../shared/types';
import { createApp } from '../src/app';
import { buildConfig } from '../src/config';
import { ensureMigrated } from '../src/db/migrate';
import { createNodeSqliteDriver } from '../src/db/node-sqlite';
import { SQLITE_DDL_STATEMENTS } from '../src/db/schema';
import { runLogRetentionCleanup } from '../src/lib/cleanup';
import { sha256Hex } from '../src/lib/crypto';
import { registerTestCleanup, reqJson, setupTestApp, trackDriver } from './helpers';

registerTestCleanup();

async function loginAdmin(app: ReturnType<typeof createApp>): Promise<string> {
  const login = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  return login.body.data.session_token;
}

async function createAndRegisterDevice(
  app: ReturnType<typeof createApp>,
  adminToken: string,
  name: string,
): Promise<{ deviceId: string; apiKey: string; agentId: string }> {
  const created = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, platform: 'linux' }),
  });
  expect(created.res.status).toBe(201);
  const deviceId = created.body.data.id;
  const apiKey = created.body.data.api_key;

  const reg = await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
    method: 'POST',
    headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, platform: 'linux', version: '4.3.0', device_id: deviceId }),
  });
  expect(reg.res.status).toBe(200);
  return { deviceId, apiKey, agentId: reg.body.data.agent_id };
}

describe('Cslite API — Device Deletion Tombstones', () => {
  it('returns 404 DEVICE_DELETED (40014, uninstall=true) for deleted device with bound ak_dev_* while preserving 401 on /register', async () => {
    const { app, driver } = await setupTestApp();
    const adminToken = await loginAdmin(app);
    const dev = await createAndRegisterDevice(app, adminToken, 'tombstone-dev-1');

    // Seed auth_codes & device_upgrade_skips to verify full cleanup on delete
    const nowIso = new Date().toISOString();
    await driver.batch([
      {
        sql: 'INSERT INTO auth_codes (id, device_id, user_id, totp_secret, api_key_secret, remaining_uses, max_uses, failed_attempts, expires_at, created_at) VALUES (?, ?, 1, ?, ?, 5, 5, 0, ?, ?)',
        params: ['ac_1', dev.deviceId, 'JBSWY3DPEHPK3PXP', `plain:${dev.apiKey}`, nowIso, nowIso],
      },
      {
        sql: 'INSERT INTO device_upgrade_skips (device_id, version, sha256, reason, created_at) VALUES (?, ?, ?, ?, ?)',
        params: [dev.deviceId, 'v4.3.1', 'abc123', 'test_skip', nowIso],
      },
    ]);

    const delRes = await reqJson(app, `/api/devices/${dev.deviceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.res.status).toBe(200);

    // Verify device rows cleaned up and tombstone recorded with 30-day TTL
    expect(await driver.get('SELECT id FROM devices WHERE id = ?', [dev.deviceId])).toBeNull();
    expect(await driver.get('SELECT id FROM api_keys WHERE device_id = ?', [dev.deviceId])).toBeNull();
    expect(await driver.get('SELECT id FROM auth_codes WHERE device_id = ?', [dev.deviceId])).toBeNull();
    expect(
      await driver.get('SELECT device_id FROM device_upgrade_skips WHERE device_id = ?', [
        dev.deviceId,
      ]),
    ).toBeNull();

    const keyHash = await sha256Hex(dev.apiKey);
    const tomb = await driver.get<{
      device_id: string;
      agent_id: string | null;
      api_key_hash: string | null;
      deleted_at: string;
      expires_at: string;
    }>('SELECT device_id, agent_id, api_key_hash, deleted_at, expires_at FROM device_deletion_tombstones WHERE device_id = ?', [
      dev.deviceId,
    ]);
    expect(tomb).not.toBeNull();
    expect(tomb?.agent_id).toBe(dev.agentId);
    expect(tomb?.api_key_hash).toBe(keyHash);
    const ttlMs = Date.parse(tomb!.expires_at) - Date.parse(tomb!.deleted_at);
    expect(ttlMs).toBe(30 * 86_400_000);

    // GET /api/agent/commands
    const getCmds = await reqJson<{ uninstall: boolean }>(
      app,
      `/api/agent/commands?agent_id=${dev.agentId}`,
      { headers: { 'X-API-Key': dev.apiKey } },
    );
    expect(getCmds.res.status).toBe(404);
    expect(getCmds.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(getCmds.body.data).toEqual({ uninstall: true });

    // POST /api/agent/commands
    const postCmds = await reqJson<{ uninstall: boolean }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(postCmds.res.status).toBe(404);
    expect(postCmds.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(postCmds.body.data).toEqual({ uninstall: true });

    // POST /api/agent/heartbeat
    const hb = await reqJson<{ uninstall: boolean }>(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(hb.res.status).toBe(404);
    expect(hb.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(hb.body.data).toEqual({ uninstall: true });

    // POST /api/agent/result
    const resultRes = await reqJson<{ uninstall: boolean }>(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        execution_id: 'exec_any',
        device_id: dev.deviceId,
        status: 'completed',
      }),
    });
    expect(resultRes.res.status).toBe(404);
    expect(resultRes.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(resultRes.body.data).toEqual({ uninstall: true });

    // POST /api/agent/upgrade-status
    const upgRes = await reqJson<{ uninstall: boolean }>(app, '/api/agent/upgrade-status', {
      method: 'POST',
      headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: dev.agentId,
        version: 'v4.3.1',
        status: 'verified',
      }),
    });
    expect(upgRes.res.status).toBe(404);
    expect(upgRes.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(upgRes.body.data).toEqual({ uninstall: true });

    // POST /api/agent/register with deleted ak_dev_* MUST remain 401
    const regRes = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'linux', version: '4.3.0' }),
    });
    expect(regRes.res.status).toBe(401);
    expect(regRes.body.code).toBe(ErrorCode.UNAUTHORIZED);
  });

  it('keeps rotated old ak_dev_* returning 401 (40003), NOT 40014', async () => {
    const { app } = await setupTestApp();
    const adminToken = await loginAdmin(app);
    const dev = await createAndRegisterDevice(app, adminToken, 'rotate-key-dev');
    const oldKey = dev.apiKey;

    const rotated = await reqJson<{ api_key: string; rotated: boolean }>(
      app,
      `/api/devices/${dev.deviceId}/deploy-key`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ rotate: true }),
      },
    );
    expect(rotated.res.status).toBe(200);
    expect(rotated.body.data.rotated).toBe(true);
    const newKey = rotated.body.data.api_key;
    expect(newKey).not.toBe(oldKey);

    // Old key must return 401 UNAUTHORIZED across all agent endpoints
    const oldGetCmds = await reqJson(app, `/api/agent/commands?agent_id=${dev.agentId}`, {
      headers: { 'X-API-Key': oldKey },
    });
    expect(oldGetCmds.res.status).toBe(401);
    expect(oldGetCmds.body.code).toBe(ErrorCode.UNAUTHORIZED);

    const oldPostCmds = await reqJson(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': oldKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(oldPostCmds.res.status).toBe(401);
    expect(oldPostCmds.body.code).toBe(ErrorCode.UNAUTHORIZED);

    const oldHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': oldKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(oldHb.res.status).toBe(401);
    expect(oldHb.body.code).toBe(ErrorCode.UNAUTHORIZED);

    const oldResult = await reqJson(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': oldKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ execution_id: 'exec_1', device_id: dev.deviceId, status: 'completed' }),
    });
    expect(oldResult.res.status).toBe(401);
    expect(oldResult.body.code).toBe(ErrorCode.UNAUTHORIZED);

    const oldUpg = await reqJson(app, '/api/agent/upgrade-status', {
      method: 'POST',
      headers: { 'X-API-Key': oldKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId, version: 'v4.3.1', status: 'verified' }),
    });
    expect(oldUpg.res.status).toBe(401);
    expect(oldUpg.body.code).toBe(ErrorCode.UNAUTHORIZED);

    // New key still succeeds
    const newHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': newKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(newHb.res.status).toBe(200);
  });

  it('returns 40014 for deleted device using global ak_live_* while keeping 40010 for unknown agent_missing', async () => {
    const { app } = await setupTestApp();
    const adminToken = await loginAdmin(app);
    const globalKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'global-key' }),
      })
    ).body.data.api_key;
    expect(globalKey).toMatch(/^ak_live_/);

    const dev = await createAndRegisterDevice(app, adminToken, 'global-key-dev');
    const delRes = await reqJson(app, `/api/devices/${dev.deviceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.res.status).toBe(200);

    // Deleted device with ak_live_* returns 404 (40014, uninstall=true)
    const getCmds = await reqJson(app, `/api/agent/commands?agent_id=${dev.agentId}`, {
      headers: { 'X-API-Key': globalKey },
    });
    expect(getCmds.res.status).toBe(404);
    expect(getCmds.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(getCmds.body.data).toEqual({ uninstall: true });

    const postCmds = await reqJson(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(postCmds.res.status).toBe(404);
    expect(postCmds.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(postCmds.body.data).toEqual({ uninstall: true });

    const hb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev.agentId }),
    });
    expect(hb.res.status).toBe(404);
    expect(hb.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(hb.body.data).toEqual({ uninstall: true });

    const resPost = await reqJson(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ execution_id: 'exec_1', device_id: dev.deviceId, status: 'failed' }),
    });
    expect(resPost.res.status).toBe(404);
    expect(resPost.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(resPost.body.data).toEqual({ uninstall: true });

    const upgPost = await reqJson(app, '/api/agent/upgrade-status', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: dev.deviceId, version: 'v4.3.1', status: 'download_failed' }),
    });
    expect(upgPost.res.status).toBe(404);
    expect(upgPost.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(upgPost.body.data).toEqual({ uninstall: true });

    const regDeleted = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 're-reg',
        platform: 'linux',
        version: '4.3.0',
        device_id: dev.deviceId,
      }),
    });
    expect(regDeleted.res.status).toBe(404);
    expect(regDeleted.body.code).toBe(ErrorCode.DEVICE_DELETED);
    expect(regDeleted.body.data).toEqual({ uninstall: true });

    // Unknown non-deleted agent/device with ak_live_* keeps 40010
    const missingHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: 'agent_missing' }),
    });
    expect(missingHb.res.status).toBe(404);
    expect(missingHb.body.code).toBe(ErrorCode.DEVICE_NOT_FOUND);

    const missingReg = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': globalKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'unknown',
        platform: 'linux',
        version: '4.3.0',
        device_id: 'dev_missing',
      }),
    });
    expect(missingReg.res.status).toBe(404);
    expect(missingReg.body.code).toBe(ErrorCode.DEVICE_NOT_FOUND);
  });

  it('records tombstones for all batch-deleted devices and expires/prunes old tombstones via cleanup', async () => {
    const { app, driver } = await setupTestApp();
    const adminToken = await loginAdmin(app);
    const dev1 = await createAndRegisterDevice(app, adminToken, 'batch-dev-1');
    const dev2 = await createAndRegisterDevice(app, adminToken, 'batch-dev-2');

    const batchRes = await reqJson(app, '/api/devices/batch-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [dev1.deviceId, dev2.deviceId] }),
    });
    expect(batchRes.res.status).toBe(200);

    for (const dev of [dev1, dev2]) {
      const hb = await reqJson(app, '/api/agent/heartbeat', {
        method: 'POST',
        headers: { 'X-API-Key': dev.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent_id: dev.agentId }),
      });
      expect(hb.res.status).toBe(404);
      expect(hb.body.code).toBe(ErrorCode.DEVICE_DELETED);
      expect(hb.body.data).toEqual({ uninstall: true });
    }

    // Expire dev1's tombstone; keep dev2's valid
    await driver.run('UPDATE device_deletion_tombstones SET expires_at = ? WHERE device_id = ?', [
      '2020-01-01T00:00:00.000Z',
      dev1.deviceId,
    ]);

    // Expired tombstone no longer triggers 40014
    const expiredHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': dev1.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: dev1.agentId }),
    });
    expect(expiredHb.res.status).toBe(401);
    expect(expiredHb.body.code).toBe(ErrorCode.UNAUTHORIZED);

    // Cleanup prunes expired tombstone without altering deleted summary keys
    const cleanup = await runLogRetentionCleanup(driver, 30);
    expect(Object.keys(cleanup.deleted).sort()).toEqual([
      'audit_logs',
      'commands',
      'device_logs',
      'execution_results',
      'executions',
      'sessions',
    ]);
    expect(
      await driver.get('SELECT id FROM device_deletion_tombstones WHERE device_id = ?', [
        dev1.deviceId,
      ]),
    ).toBeNull();
    expect(
      await driver.get('SELECT id FROM device_deletion_tombstones WHERE device_id = ?', [
        dev2.deviceId,
      ]),
    ).not.toBeNull();
  });

  it('creates device_deletion_tombstones cleanly when migrating an existing legacy database', async () => {
    const legacyDriver = await createNodeSqliteDriver(':memory:');
    trackDriver(legacyDriver);

    // Populate all pre-tombstone tables
    const legacyStatements = SQLITE_DDL_STATEMENTS.filter(
      (sql) => !sql.includes('device_deletion_tombstones') && !sql.includes('device_tombstones'),
    );
    await legacyDriver.batch(legacyStatements.map((sql) => ({ sql })));

    const cfg = buildConfig({ CSLITE_ADMIN_USERNAME: 'admin', CSLITE_ADMIN_PASSWORD: 'admin' }, 'node');
    await ensureMigrated(legacyDriver, cfg);

    const tbl = await legacyDriver.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_deletion_tombstones'",
    );
    expect(tbl?.name).toBe('device_deletion_tombstones');
  });
});
