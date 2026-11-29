import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { buildConfig } from '../src/config';
import type { SqlDriver } from '../src/db/driver';
import { createNodeSqliteDriver } from '../src/db/node-sqlite';
import { registerTestCleanup, reqJson, setupTestApp, trackDriver } from './helpers';

registerTestCleanup();

describe("Cslite API — Per-Device Deploy Keys & Migrations", () => {
  it('binds per-device API keys, pre-fills install commands, enforces blast-radius isolation, supports idempotent/rotated deploy-key, and seals secrets with CSLITE_ENCRYPTION_KEY', async () => {
    const { app, driver } = await setupTestApp({
      CSLITE_ENCRYPTION_KEY: 'super-secret-device-key-encryption-passphrase',
    });

    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    // Create global admin API key (ak_live_...)
    const globalKey = (
      await reqJson<{ id: string; api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'global-admin-key' }),
      })
    ).body.data;
    expect(globalKey.api_key).toMatch(/^ak_live_/);

    // Create a non-admin user to verify ownership + cross-user isolation
    const memberCreate = await reqJson<{ id: number }>(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'password123', role: 0 }),
    });
    expect(memberCreate.res.status).toBe(201);
    const aliceToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'password123' }),
      })
    ).body.data.session_token;

    // a) POST /api/devices returns ak_dev_... pre-filled in install commands & encrypted in DB
    const devA = await reqJson<{
      id: string;
      name: string;
      platform: string;
      api_key: string;
      api_key_id: string;
      api_key_prefix: string;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, 'https://ctrl.example.com/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'edge-node-01', platform: 'linux' }),
    });
    expect(devA.res.status).toBe(201);
    expect(devA.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(devA.body.data.api_key_id).toMatch(/^key_/);
    expect(devA.body.data.api_key_prefix).toBe(`${devA.body.data.api_key.slice(0, 12)}...`);
    expect(devA.body.data.install_command).toBe(
      `curl -fsSL https://ctrl.example.com/i | sh -s -- ${devA.body.data.api_key} ${devA.body.data.id}`,
    );
    expect(devA.body.data.install_commands.windows).toBe(
      `$k="${devA.body.data.api_key}";$d="${devA.body.data.id}";irm https://ctrl.example.com/i.ps1|iex`,
    );

    // f) CSLITE_ENCRYPTION_KEY seals key_secret with enc1:... in SQLite
    const dbRowA = await driver.get<{ device_id: string | null; key_secret: string | null }>(
      'SELECT device_id, key_secret FROM api_keys WHERE id = ?',
      [devA.body.data.api_key_id],
    );
    expect(dbRowA?.device_id).toBe(devA.body.data.id);
    expect(dbRowA?.key_secret).toMatch(/^enc1:[0-9a-f]{24}:[0-9a-f]+$/);
    expect(dbRowA?.key_secret).not.toContain(devA.body.data.api_key);

    // Sibling device B
    const devB = await reqJson<{
      id: string;
      api_key: string;
      api_key_id: string;
    }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'edge-node-02', platform: 'linux' }),
    });
    expect(devB.res.status).toBe(201);
    expect(devB.body.data.api_key).toMatch(/^ak_dev_/);

    // GET /api/auth/key lists device_id & device_name without leaking key_secret or key_hash
    const keysList = await reqJson<{
      total: number;
      keys: Array<Record<string, unknown>>;
    }>(app, '/api/auth/key', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(keysList.res.status).toBe(200);
    const listedDevAKey = keysList.body.data.keys.find((k) => k.id === devA.body.data.api_key_id);
    expect(listedDevAKey).toMatchObject({
      id: devA.body.data.api_key_id,
      name: 'device:edge-node-01',
      device_id: devA.body.data.id,
      device_name: 'edge-node-01',
    });
    expect(listedDevAKey).not.toHaveProperty('key_secret');
    expect(listedDevAKey).not.toHaveProperty('key_hash');

    const listedGlobalKey = keysList.body.data.keys.find((k) => k.id === globalKey.id);
    expect(listedGlobalKey?.device_id).toBeNull();
    expect(listedGlobalKey?.device_name).toBeUndefined();

    // b) Device-bound key works for its own device across /register (even omitting device_id), /heartbeat, /commands, /result
    const regAOmitId = await reqJson<{ agent_id: string; device_id: string }>(
      app,
      '/api/agent/register',
      {
        method: 'POST',
        headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          platform: 'linux',
          arch: 'amd64',
          hostname: 'edge-node-01.local',
          version: '4.2.0',
        }),
      },
    );
    expect(regAOmitId.res.status).toBe(200);
    expect(regAOmitId.body.data.device_id).toBe(devA.body.data.id);

    // Verify no extra device was spawned by omitting device_id
    const devCountAfterReg = await driver.get<{ total: number }>(
      'SELECT COUNT(*) AS total FROM devices',
    );
    expect(Number(devCountAfterReg?.total)).toBe(2);

    // Register sibling device B with its own bound key
    const regB = await reqJson<{ agent_id: string; device_id: string }>(
      app,
      '/api/agent/register',
      {
        method: 'POST',
        headers: { 'X-API-Key': devB.body.data.api_key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: devB.body.data.id,
          platform: 'linux',
          version: '4.2.0',
        }),
      },
    );
    expect(regB.res.status).toBe(200);
    expect(regB.body.data.device_id).toBe(devB.body.data.id);

    // Own heartbeat succeeds
    const hbA = await reqJson<{ status: string }>(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: regAOmitId.body.data.agent_id,
        device_id: devA.body.data.id,
      }),
    });
    expect(hbA.res.status).toBe(200);
    expect(hbA.body.data.status).toBe('ok');

    // Dispatch immediate command to device A and device B
    const cmdRes = await reqJson<{ id: string }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'scoped-check',
        type: 'immediate',
        content: 'uname -a',
        target_type: 'devices',
        target_ids: [devA.body.data.id, devB.body.data.id],
      }),
    });
    expect(cmdRes.res.status).toBe(201);

    // Own /commands succeeds and claims device A's task
    const pollA = await reqJson<{
      commands: Array<{ result_id: string; execution_id: string }>;
    }>(app, `/api/agent/commands?agent_id=${regAOmitId.body.data.agent_id}`, {
      headers: { 'X-API-Key': devA.body.data.api_key },
    });
    expect(pollA.res.status).toBe(200);
    expect(pollA.body.data.commands).toHaveLength(1);

    // Own /result succeeds
    const resA = await reqJson<{ logged: boolean }>(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        result_id: pollA.body.data.commands[0]!.result_id,
        execution_id: pollA.body.data.commands[0]!.execution_id,
        device_id: devA.body.data.id,
        status: 'completed',
        exit_code: 0,
        output: 'Linux edge-node-01',
      }),
    });
    expect(resA.res.status).toBe(200);
    expect(resA.body.data.logged).toBe(true);

    // c) Blast-radius isolation: device-bound key gets 403 on management APIs (X-API-Key & Bearer)
    const deviceKeyHeaders: Array<Record<string, string>> = [
      { 'X-API-Key': devA.body.data.api_key },
      { Authorization: `Bearer ${devA.body.data.api_key}` },
    ];
    for (const headers of deviceKeyHeaders) {
      const mgmtDevices = await reqJson(app, '/api/devices', { headers });
      expect(mgmtDevices.res.status).toBe(403);
      const mgmtKeys = await reqJson(app, '/api/auth/key', { headers });
      expect(mgmtKeys.res.status).toBe(403);
      const mgmtCreate = await reqJson(app, '/api/devices', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'rogue', platform: 'linux' }),
      });
      expect(mgmtCreate.res.status).toBe(403);
      const mgmtDeploy = await reqJson(app, `/api/devices/${devA.body.data.id}/deploy-key`, {
        method: 'POST',
        headers,
      });
      expect(mgmtDeploy.res.status).toBe(403);
    }

    // Device A key gets 403 targeting sibling device B on /register, /heartbeat, /commands, /result
    const crossReg = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: devB.body.data.id,
        platform: 'linux',
        version: '4.2.0',
      }),
    });
    expect(crossReg.res.status).toBe(403);

    const crossHbAgent = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: regB.body.data.agent_id }),
    });
    expect(crossHbAgent.res.status).toBe(403);

    const crossHbDeviceMismatch = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: regAOmitId.body.data.agent_id,
        device_id: devB.body.data.id,
      }),
    });
    expect(crossHbDeviceMismatch.res.status).toBe(403);

    const crossPoll = await reqJson(
      app,
      `/api/agent/commands?agent_id=${regB.body.data.agent_id}`,
      { headers: { 'X-API-Key': devA.body.data.api_key } },
    );
    expect(crossPoll.res.status).toBe(403);

    const crossResult = await reqJson(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        execution_id: pollA.body.data.commands[0]!.execution_id,
        device_id: devB.body.data.id,
        status: 'completed',
        exit_code: 0,
      }),
    });
    expect(crossResult.res.status).toBe(403);

    // d) deploy-key is idempotent (supports empty POST body), and rotate=true rotates ONLY this device's key
    const deployRepeat1 = await reqJson<{
      id: string;
      device_id: string;
      name: string;
      api_key: string;
      key_prefix: string;
      created: boolean;
      rotated: boolean;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, `https://ctrl.example.com/api/devices/${devA.body.data.id}/deploy-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(deployRepeat1.res.status).toBe(200);
    expect(deployRepeat1.body.data.id).toBe(devA.body.data.api_key_id);
    expect(deployRepeat1.body.data.api_key).toBe(devA.body.data.api_key);
    expect(deployRepeat1.body.data.created).toBe(false);
    expect(deployRepeat1.body.data.rotated).toBe(false);
    expect(deployRepeat1.body.data.install_command).toBe(
      `curl -fsSL https://ctrl.example.com/i | sh -s -- ${devA.body.data.api_key} ${devA.body.data.id}`,
    );

    // Non-owner alice cannot call deploy-key on admin's device
    const aliceForbidden = await reqJson(app, `/api/devices/${devA.body.data.id}/deploy-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceForbidden.res.status).toBe(403);

    // Rotate device A's key
    const rotatedA = await reqJson<{
      id: string;
      api_key: string;
      created: boolean;
      rotated: boolean;
      install_command: string;
    }>(app, `https://ctrl.example.com/api/devices/${devA.body.data.id}/deploy-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ rotate: true }),
    });
    expect(rotatedA.res.status).toBe(200);
    expect(rotatedA.body.data.created).toBe(true);
    expect(rotatedA.body.data.rotated).toBe(true);
    expect(rotatedA.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(rotatedA.body.data.api_key).not.toBe(devA.body.data.api_key);
    expect(rotatedA.body.data.install_command).toContain(rotatedA.body.data.api_key);

    // Old device A key is revoked (401), new device A key works (200)
    const oldKeyHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': devA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: regAOmitId.body.data.agent_id }),
    });
    expect(oldKeyHb.res.status).toBe(401);

    const newKeyHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': rotatedA.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: regAOmitId.body.data.agent_id }),
    });
    expect(newKeyHb.res.status).toBe(200);

    // Sibling device B's bound key and global admin key remain unaffected
    const sibPoll = await reqJson(
      app,
      `/api/agent/commands?agent_id=${regB.body.data.agent_id}`,
      { headers: { 'X-API-Key': devB.body.data.api_key } },
    );
    expect(sibPoll.res.status).toBe(200);

    const globalDevices = await reqJson(app, '/api/devices', {
      headers: { 'X-API-Key': globalKey.api_key },
    });
    expect(globalDevices.res.status).toBe(200);

    // e) Legacy device without bound key gets one on deploy-key, and deleting device removes its bound key
    await driver.run('DELETE FROM api_keys WHERE device_id = ?', [devB.body.data.id]);
    const legacyDeploy = await reqJson<{
      id: string;
      device_id: string;
      api_key: string;
      created: boolean;
      rotated: boolean;
    }>(app, `/api/devices/${devB.body.data.id}/deploy-key`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(legacyDeploy.res.status).toBe(200);
    expect(legacyDeploy.body.data.device_id).toBe(devB.body.data.id);
    expect(legacyDeploy.body.data.created).toBe(true);
    expect(legacyDeploy.body.data.rotated).toBe(false);
    expect(legacyDeploy.body.data.api_key).toMatch(/^ak_dev_/);

    // Deleting device B removes its bound key and revokes agent access
    const delB = await reqJson(app, `/api/devices/${devB.body.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delB.res.status).toBe(200);

    const boundRowBAfterDelete = await driver.get<{ id: string }>(
      'SELECT id FROM api_keys WHERE device_id = ?',
      [devB.body.data.id],
    );
    expect(boundRowBAfterDelete).toBeNull();

    const deletedKeyReg = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': legacyDeploy.body.data.api_key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'linux', version: '4.2.0' }),
    });
    expect(deletedKeyReg.res.status).toBe(401);

    // Unrecoverable encrypted key (e.g. rotated CSLITE_ENCRYPTION_KEY) gracefully rebinds on deploy-key
    await driver.run('UPDATE api_keys SET key_secret = ? WHERE device_id = ?', [
      'enc1:000000000000000000000000:deadbeefdeadbeefdeadbeefdeadbeef',
      devA.body.data.id,
    ]);
    const recoveredDeploy = await reqJson<{ api_key: string; created: boolean; rotated: boolean }>(
      app,
      `/api/devices/${devA.body.data.id}/deploy-key`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
      },
    );
    expect(recoveredDeploy.res.status).toBe(200);
    expect(recoveredDeploy.body.data.created).toBe(true);
    expect(recoveredDeploy.body.data.rotated).toBe(false);
    expect(recoveredDeploy.body.data.api_key).toMatch(/^ak_dev_/);

    // Batch-delete also removes bound api_keys
    const batchDel = await reqJson(app, '/api/devices/batch-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [devA.body.data.id] }),
    });
    expect(batchDel.res.status).toBe(200);
    const remainingDevKeys = await driver.all<{ id: string }>(
      'SELECT id FROM api_keys WHERE device_id IS NOT NULL',
    );
    expect(remainingDevKeys).toHaveLength(0);

    // CSLITE_SECRET fallback & plain: fallback when no encryption key is configured
    const secretFallbackConfig = buildConfig({ CSLITE_SECRET: 'fallback-secret' }, 'node');
    expect(secretFallbackConfig.encryptionKey).toBe('fallback-secret');
    const plainConfig = buildConfig({}, 'node');
    expect(plainConfig.encryptionKey).toBeUndefined();
    const { sealApiKeySecret, unsealApiKeySecret } = await import('../src/lib/crypto');
    const plainSealed = await sealApiKeySecret('ak_dev_test', plainConfig.encryptionKey);
    expect(plainSealed).toBe('plain:ak_dev_test');
    expect(await unsealApiKeySecret(plainSealed)).toBe('ak_dev_test');
    const encSealed = await sealApiKeySecret('ak_dev_test', secretFallbackConfig.encryptionKey);
    expect(encSealed).toMatch(/^enc1:/);
    expect(await unsealApiKeySecret(encSealed, 'wrong-secret')).toBeNull();
    expect(await unsealApiKeySecret(encSealed, 'fallback-secret')).toBe('ak_dev_test');
  });

  it('upgrades legacy SQLite api_keys tables missing device_id/key_secret and guards MySQL 8.4 DDL via information_schema', async () => {
    const legacyDriver = await createNodeSqliteDriver(':memory:');
    trackDriver(legacyDriver);

    // Simulate pre-existing legacy SQLite api_keys table without device_id / key_secret
    await legacyDriver.run(
      'CREATE TABLE api_keys (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL, last_used TEXT, created_at TEXT NOT NULL)',
    );
    const legacyConfig = buildConfig(
      { CSLITE_ADMIN_USERNAME: 'admin', CSLITE_ADMIN_PASSWORD: 'admin' },
      'node',
    );
    const legacyApp = createApp(legacyDriver, legacyConfig);

    const sys = await reqJson(legacyApp, '/api/system/info');
    expect(sys.res.status).toBe(200);

    const cols = await legacyDriver.all<{ name: string }>('PRAGMA table_info(api_keys)');
    const colNames = cols.map((c) => c.name);
    expect(colNames).toContain('device_id');
    expect(colNames).toContain('key_secret');

    // Verify MySQL 8.4 migration helper checks information_schema without IF NOT EXISTS
    const executedMysqlSql: string[] = [];
    const mockMysqlDriver: SqlDriver = {
      dialect: 'mysql',
      async all<T>(sql: string): Promise<T[]> {
        executedMysqlSql.push(sql);
        if (sql.includes('information_schema.COLUMNS')) {
          return [{ COLUMN_NAME: 'id' }, { COLUMN_NAME: 'key_hash' }] as T[];
        }
        return [] as T[];
      },
      async get<T>(sql: string): Promise<T | null> {
        executedMysqlSql.push(sql);
        return null;
      },
      async run(sql: string) {
        executedMysqlSql.push(sql);
        return { changes: 0 };
      },
      async batch() {
        return [];
      },
    };
    const { ensureApiKeyDeviceColumns } = await import('../src/db/migrate');
    await ensureApiKeyDeviceColumns(mockMysqlDriver);
    expect(executedMysqlSql).toEqual([
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'api_keys'",
      'ALTER TABLE api_keys ADD COLUMN device_id VARCHAR(64) NULL',
      'ALTER TABLE api_keys ADD COLUMN key_secret VARCHAR(512) NULL',
      "SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'api_keys' AND INDEX_NAME = 'idx_api_keys_device_id' LIMIT 1",
      'ALTER TABLE api_keys ADD INDEX idx_api_keys_device_id (device_id)',
    ]);
    for (const sql of executedMysqlSql) {
      expect(sql).not.toMatch(/IF NOT EXISTS/i);
    }
  });

});
