import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractCookieValue, registerTestCleanup, repoRoot, reqJson, setupTestApp } from './helpers';

registerTestCleanup();

describe("Cslite API — Devices, Installers & Multi-Group", () => {
  it('supports pre-created devices, dynamic online/offline filtering, groups, OpenWrt raw JSON agent protocol, UTF-8 byte truncation, and log download', async () => {
    const { app, driver } = await setupTestApp();

    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    const apiKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'agent-key' }),
      })
    ).body.data.api_key;

    // Pre-create OpenWrt device
    const preDev = await reqJson<{
      id: string;
      name: string;
      platform: string;
      api_key: string;
      api_key_id: string;
      api_key_prefix: string;
      install_command: string;
      install_commands: Record<string, string>;
      expires_at: string;
    }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'openwrt-router', platform: 'openwrt' }),
    });
    expect(preDev.res.status).toBe(201);
    expect(preDev.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(preDev.body.data.api_key_id).toMatch(/^key_/);
    expect(preDev.body.data.api_key_prefix).toBe(`${preDev.body.data.api_key.slice(0, 12)}...`);
    expect(Object.keys(preDev.body.data.install_commands).sort()).toEqual([
      'android',
      'unix',
      'windows',
    ]);
    expect(preDev.body.data.install_command).toBe(preDev.body.data.install_commands.unix);
    expect(preDev.body.data.install_commands.unix).toBe(
      `curl -fsSL http://localhost/i | sh -s -- ${preDev.body.data.api_key} ${preDev.body.data.id}`,
    );
    expect(preDev.body.data.install_commands.windows).toBe(
      `$k="${preDev.body.data.api_key}";$d="${preDev.body.data.id}";irm http://localhost/i.ps1|iex`,
    );
    expect(preDev.body.data.install_commands.android).toBe(
      `curl -fsSL http://localhost/ia | sh -s -- ${preDev.body.data.api_key} ${preDev.body.data.id}`,
    );
    for (const cmd of Object.values(preDev.body.data.install_commands)) {
      expect(cmd).not.toContain('(');
      expect(cmd).not.toContain(')');
    }
    expect(preDev.body.data.expires_at).toBeTruthy();

    // Initially offline
    const preStatus = await reqJson<{ status: string }>(
      app,
      `/api/devices/status?id=${preDev.body.data.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(preStatus.body.data.status).toBe('offline');

    // Register binding pre-created device_id with NO Content-Type header and body api_key fallback
    const reg = await reqJson<{
      agent_id: string;
      device_id: string;
      heartbeat_interval: number;
      poll_interval: number;
    }>(app, '/api/agent/register', {
      method: 'POST',
      body: JSON.stringify({
        api_key: apiKey,
        device_id: preDev.body.data.id,
        name: 'openwrt-router',
        platform: 'openwrt',
        arch: 'mipsle',
        os_version: 'OpenWrt 23.05',
        hostname: 'router.lan',
        version: '4.0.0',
      }),
    });
    expect(reg.res.status).toBe(200);
    expect(reg.body.data.device_id).toBe(preDev.body.data.id);

    // Heartbeat with metrics (no Content-Type header, X-API-Key header)
    const hb = await reqJson<{ status: string }>(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'x-forwarded-for': '203.0.113.10' },
      body: JSON.stringify({
        agent_id: reg.body.data.agent_id,
        metrics: {
          cpu_usage: 12.5,
          memory_used: 64,
          memory_total: 128,
          disk_usage: 30,
          network_in: 100,
          network_out: 50,
        },
      }),
    });
    expect(hb.res.status).toBe(200);

    const detail = await reqJson<{
      status: string;
      ip_address: string;
      arch: string;
      os_version: string;
      hostname: string;
      agent_version: string;
      metrics: { cpu_usage: number };
    }>(app, `/api/devices/${preDev.body.data.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(detail.body.data.status).toBe('online');
    expect(detail.body.data.ip_address).toBe('203.0.113.10');
    expect(detail.body.data.arch).toBe('mipsle');
    expect(detail.body.data.metrics.cpu_usage).toBe(12.5);

    // Group CRUD + device assignment + unbind on delete
    const grp = await reqJson<{ id: string }>(app, '/api/groups', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'edge-routers', description: 'OpenWrt fleet' }),
    });
    expect(grp.res.status).toBe(201);

    await reqJson(app, `/api/groups/${grp.body.data.id}/devices`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [preDev.body.data.id] }),
    });

    const grpList = await reqJson<{ groups: Array<{ id: string; device_count: number }> }>(
      app,
      '/api/groups',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(grpList.body.data.groups[0]?.device_count).toBe(1);

    // Filter devices by group, platform, status=online, search
    const filteredOnline = await reqJson<{ total: number }>(
      app,
      `/api/devices?status=online&group=${grp.body.data.id}&platform=openwrt&search=router`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(filteredOnline.body.data.total).toBe(1);

    // Invalid cron -> 400 / 60002
    const badCron = await reqJson(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'bad-cron',
        type: 'cron',
        schedule: '0 0 31 2 *',
        content: 'echo nope',
        target_type: 'groups',
        target_ids: [grp.body.data.id],
      }),
    });
    expect(badCron.res.status).toBe(400);
    expect(badCron.body.code).toBe(60002);

    // Dispatch immediate command to group
    const cmd = await reqJson<{ id: string }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'check-uname',
        type: 'immediate',
        content: 'uname -a',
        target_type: 'groups',
        target_ids: [grp.body.data.id],
      }),
    });
    expect(cmd.res.status).toBe(201);

    // Agent polls via POST /api/agent/commands with body api_key
    const polled = await reqJson<{ commands: Array<{ result_id: string; execution_id: string }> }>(
      app,
      '/api/agent/commands',
      {
        method: 'POST',
        body: JSON.stringify({ api_key: apiKey, agent_id: reg.body.data.agent_id }),
      },
    );
    expect(polled.res.status).toBe(200);
    expect(polled.body.data.commands).toHaveLength(1);
    const task = polled.body.data.commands[0]!;

    // Submit result > 256 KB UTF-8 multibyte text to test byte truncation without broken chars
    const bigMultiByte = '中'.repeat(100_000); // 300,000 bytes > 262,144 bytes
    const resSubmit = await reqJson<{ status: string; logged: boolean }>(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        result_id: task.result_id,
        execution_id: task.execution_id,
        device_id: preDev.body.data.id,
        status: 'completed',
        exit_code: 0,
        output: bigMultiByte,
      }),
    });
    expect(resSubmit.res.status).toBe(200);
    expect(resSubmit.body.data.logged).toBe(true);

    // Duplicate idempotent retry returns logged=false without overwriting
    const dupSubmit = await reqJson<{ status: string; logged: boolean }>(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        result_id: task.result_id,
        execution_id: task.execution_id,
        device_id: preDev.body.data.id,
        status: 'failed',
        exit_code: 99,
        output: 'should not overwrite',
      }),
    });
    expect(dupSubmit.res.status).toBe(200);
    expect(dupSubmit.body.data.logged).toBe(false);

    // Verify UTF-8 truncation <= 256 KB and no replacement character
    const dlRes = await app.request(`/api/logs/download/${task.result_id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain(`cslite-${task.result_id}.log`);
    const dlText = await dlRes.text();
    expect(new TextEncoder().encode(dlText).byteLength).toBeLessThanOrEqual(256 * 1024);
    expect(dlText).not.toContain('\uFFFD');

    // Payload > 1 MB rejected with 413
    const hugeRes = await reqJson(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: 'x'.repeat(1024 * 1024 + 64),
    });
    expect(hugeRes.res.status).toBe(413);

    // Unknown agent heartbeat -> 404 (40010)
    const missingAgentHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({ agent_id: 'agent_missing' }),
    });
    expect(missingAgentHb.res.status).toBe(404);
    expect(missingAgentHb.body.code).toBe(40010);

    // Simulate stale last_seen -> dynamic offline computation
    const staleIso = new Date(Date.now() - 200_000).toISOString();
    await driver.run('UPDATE devices SET last_seen = ? WHERE id = ?', [
      staleIso,
      preDev.body.data.id,
    ]);
    const listOffline = await reqJson<{ total: number; devices: Array<{ status: string }> }>(
      app,
      '/api/devices?status=offline',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(listOffline.body.data.total).toBe(1);
    expect(listOffline.body.data.devices[0]?.status).toBe('offline');

    // Delete group unbinds device_id cleanly
    await reqJson(app, `/api/groups/${grp.body.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const afterGrpDel = await reqJson<{ group_id: string | null }>(
      app,
      `/api/devices/${preDev.body.data.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(afterGrpDel.body.data.group_id).toBeNull();
  });


  it('serves all installer, upgrade, and agent script endpoints zero-DB, bakes origin into installers, and preserves pre-created name on registration', async () => {
    const { app, driver } = await setupTestApp();

    const expectedScripts: Array<[string, string, string, boolean]> = [
      ['/i', 'text/x-shellscript; charset=utf-8', 'agent/scripts/install.sh', true],
      ['/install.sh', 'text/x-shellscript; charset=utf-8', 'agent/scripts/install.sh', true],
      ['/u', 'text/x-shellscript; charset=utf-8', 'agent/scripts/upgrade.sh', true],
      ['/upgrade.sh', 'text/x-shellscript; charset=utf-8', 'agent/scripts/upgrade.sh', true],
      ['/i.ps1', 'text/plain; charset=utf-8', 'agent/scripts/install.ps1', true],
      ['/install.ps1', 'text/plain; charset=utf-8', 'agent/scripts/install.ps1', true],
      ['/u.ps1', 'text/plain; charset=utf-8', 'agent/scripts/upgrade.ps1', true],
      ['/upgrade.ps1', 'text/plain; charset=utf-8', 'agent/scripts/upgrade.ps1', true],
      ['/ia', 'text/x-shellscript; charset=utf-8', 'agent/scripts/install-android.sh', true],
      ['/install-android.sh', 'text/x-shellscript; charset=utf-8', 'agent/scripts/install-android.sh', true],
      ['/agent-lite.sh', 'text/x-shellscript; charset=utf-8', 'agent/openwrt/cslite-agent-lite.sh', false],
      ['/agent-lite.ps1', 'text/plain; charset=utf-8', 'agent/scripts/cslite-agent-lite.ps1', false],
      ['/openwrt/cslite-agent.init', 'text/x-shellscript; charset=utf-8', 'agent/openwrt/cslite-agent.init', false],
    ];

    for (const [routePath, contentType, relFile, bakesOrigin] of expectedScripts) {
      const res = await app.request(routePath);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(contentType);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const bodyBytes = Buffer.from(await res.arrayBuffer());
      const sourceBytes = fs.readFileSync(path.join(repoRoot, relFile));
      if (bakesOrigin) {
        const expected = Buffer.from(
          sourceBytes.toString('utf8').replaceAll('__CSLITE_DEFAULT_SERVER__', 'http://localhost'),
          'utf8',
        );
        expect(bodyBytes.equals(expected)).toBe(true);
        const bodyText = bodyBytes.toString('utf8');
        expect(bodyText).toContain('http://localhost');
        expect(bodyText).not.toContain('__CSLITE_DEFAULT_SERVER__');
      } else {
        expect(bodyBytes.equals(sourceBytes)).toBe(true);
      }
      expect(bodyBytes.byteLength).toBeGreaterThan(100);
    }

    for (const shortRoute of ['/i', '/i.ps1', '/ia']) {
      const res = await app.request(`https://ctrl.example.com${shortRoute}`);
      expect(res.status).toBe(200);
      const txt = await res.text();
      expect(txt).toContain('https://ctrl.example.com');
      expect(txt).not.toContain('__CSLITE_DEFAULT_SERVER__');
    }

    // Confirm none of the 9 script routes triggered ensureMigrated()
    const tablesBeforeApi = await driver.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'",
    );
    expect(tablesBeforeApi).toHaveLength(0);

    // Login & mint API key
    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    const apiKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'script-key' }),
      })
    ).body.data.api_key;

    // 3-family pickInstallCommand for unix, windows, android
    const unixDev = await reqJson<{
      id: string;
      api_key: string;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, 'https://ctrl.example.com/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'openwrt-edge-01', platform: 'unix' }),
    });
    expect(unixDev.res.status).toBe(201);
    expect(unixDev.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(Object.keys(unixDev.body.data.install_commands).sort()).toEqual([
      'android',
      'unix',
      'windows',
    ]);
    expect(unixDev.body.data.install_command).toBe(unixDev.body.data.install_commands.unix);
    expect(unixDev.body.data.install_command).toBe(
      `curl -fsSL https://ctrl.example.com/i | sh -s -- ${unixDev.body.data.api_key} ${unixDev.body.data.id}`,
    );

    const winDev = await reqJson<{
      id: string;
      api_key: string;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, 'https://ctrl.example.com/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'win-box-01', platform: 'windows' }),
    });
    expect(winDev.res.status).toBe(201);
    expect(winDev.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(winDev.body.data.install_command).toBe(winDev.body.data.install_commands.windows);
    expect(winDev.body.data.install_command).toBe(
      `$k="${winDev.body.data.api_key}";$d="${winDev.body.data.id}";irm https://ctrl.example.com/i.ps1|iex`,
    );

    const androidDev = await reqJson<{
      id: string;
      api_key: string;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, 'https://ctrl.example.com/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'pixel-termux', platform: 'android' }),
    });
    expect(androidDev.res.status).toBe(201);
    expect(androidDev.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(androidDev.body.data.install_command).toBe(androidDev.body.data.install_commands.android);
    expect(androidDev.body.data.install_command).toBe(
      `curl -fsSL https://ctrl.example.com/ia | sh -s -- ${androidDev.body.data.api_key} ${androidDev.body.data.id}`,
    );

    // Pre-created 'unix' device keeps pre-created name when agent omits name, updates platform/arch/os_version/hostname
    const regOpenWrt = await reqJson<{ agent_id: string; device_id: string }>(
      app,
      '/api/agent/register',
      {
        method: 'POST',
        headers: { 'X-API-Key': apiKey },
        body: JSON.stringify({
          device_id: unixDev.body.data.id,
          platform: 'openwrt',
          arch: 'aarch64',
          os_version: 'OpenWrt 23.05.3',
          hostname: 'edge-01-gw',
          version: '4.1.0',
        }),
      },
    );
    expect(regOpenWrt.res.status).toBe(200);

    const updatedUnixDev = await reqJson<{
      name: string;
      platform: string;
      arch: string;
      os_version: string;
      hostname: string;
      agent_version: string;
      status: string;
    }>(app, `/api/devices/${unixDev.body.data.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(updatedUnixDev.body.data).toMatchObject({
      name: 'openwrt-edge-01',
      platform: 'openwrt',
      arch: 'aarch64',
      os_version: 'OpenWrt 23.05.3',
      hostname: 'edge-01-gw',
      agent_version: '4.1.0',
      status: 'online',
    });

    // Re-registering with agent fallback name === hostname STILL preserves pre-created 'openwrt-edge-01'
    const regHostnameFallback = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        device_id: unixDev.body.data.id,
        name: 'edge-01-gw',
        platform: 'openwrt',
        hostname: 'edge-01-gw',
        version: '4.1.0',
      }),
    });
    expect(regHostnameFallback.res.status).toBe(200);
    const afterHostFallback = await reqJson<{ name: string }>(
      app,
      `/api/devices/${unixDev.body.data.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(afterHostFallback.body.data.name).toBe('openwrt-edge-01');

    // Explicitly passing a custom name !== hostname updates the device name
    const regCustomName = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        device_id: unixDev.body.data.id,
        name: 'openwrt-edge-custom',
        platform: 'openwrt',
        hostname: 'edge-01-gw',
        version: '4.1.0',
      }),
    });
    expect(regCustomName.res.status).toBe(200);
    const afterCustomName = await reqJson<{ name: string }>(
      app,
      `/api/devices/${unixDev.body.data.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(afterCustomName.body.data.name).toBe('openwrt-edge-custom');

    // Pre-created 'unix' device keeps 'unix' when agent sends platform='other'
    const unixKeepDev = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'freebsd-gw', platform: 'unix' }),
    });
    await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        device_id: unixKeepDev.body.data.id,
        name: 'freebsd-gw',
        platform: 'other',
        arch: 'amd64',
        os_version: 'FreeBSD 14.1',
        hostname: 'bsd-gw',
        version: '4.1.0',
      }),
    });
    const keptDetail = await reqJson<{ platform: string; arch: string; os_version: string }>(
      app,
      `/api/devices/${unixKeepDev.body.data.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(keptDetail.body.data.platform).toBe('unix');
    expect(keptDetail.body.data.arch).toBe('amd64');
    expect(keptDetail.body.data.os_version).toBe('FreeBSD 14.1');
  });


  it('supports multi-group device bindings, additive group assignments, group deletion primary fallback, and deduplicated multi-group command execution', async () => {
    const { app, driver } = await setupTestApp();

    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    const apiKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'multi-grp-key' }),
      })
    ).body.data.api_key;

    const createGroup = async (name: string) =>
      (
        await reqJson<{ id: string }>(app, '/api/groups', {
          method: 'POST',
          headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        })
      ).body.data.id;

    const grp1 = await createGroup('prod');
    const grp2 = await createGroup('canary');
    const grp3 = await createGroup('edge');

    // Create device bound to [grp1, grp2]
    const createdDev = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'multi-host-1',
        platform: 'linux',
        group_ids: [grp1, grp2],
      }),
    });
    expect(createdDev.res.status).toBe(201);
    const devId = createdDev.body.data.id;

    // Bind agent so we can poll commands later
    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: devId,
          platform: 'linux',
          version: '4.0.0',
        }),
      })
    ).body.data;

    const detail1 = await reqJson<{ group_id: string | null; group_ids?: string[] }>(
      app,
      `/api/devices/${devId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(detail1.res.status).toBe(200);
    expect(detail1.body.data.group_ids?.slice().sort()).toEqual([grp1, grp2].sort());
    expect(detail1.body.data.group_ids).toContain(detail1.body.data.group_id);

    // PATCH device group_ids replaces membership -> [grp2, grp3]
    const patched = await reqJson<{ group_id: string | null; group_ids?: string[] }>(
      app,
      `/api/devices/${devId}`,
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ group_ids: [grp2, grp3] }),
      },
    );
    expect(patched.res.status).toBe(200);
    expect(patched.body.data.group_ids?.slice().sort()).toEqual([grp2, grp3].sort());

    // PUT /api/groups/:id/devices is additive and preserves grp2 & grp3
    const addToGrp1 = await reqJson(app, `/api/groups/${grp1}/devices`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [devId] }),
    });
    expect(addToGrp1.res.status).toBe(200);

    const detailAfterAdd = await reqJson<{ group_ids?: string[] }>(app, `/api/devices/${devId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(detailAfterAdd.body.data.group_ids?.slice().sort()).toEqual([grp1, grp2, grp3].sort());

    // GET /api/groups reports accurate device_count and device_ids for all 3 groups
    const groupsList = await reqJson<{
      groups: Array<{ id: string; device_count: number; device_ids?: string[] }>;
    }>(app, '/api/groups', { headers: { Authorization: `Bearer ${adminToken}` } });
    for (const gid of [grp1, grp2, grp3]) {
      const g = groupsList.body.data.groups.find((item) => item.id === gid);
      expect(g?.device_count).toBe(1);
      expect(g?.device_ids).toEqual([devId]);
    }

    // GET /api/devices?group= matches all bound groups, and ?group=__none__ excludes it
    for (const gid of [grp1, grp2, grp3]) {
      const byGrp = await reqJson<{ total: number; devices: Array<{ id: string }> }>(
        app,
        `/api/devices?group=${gid}`,
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(byGrp.body.data.total).toBe(1);
      expect(byGrp.body.data.devices[0]?.id).toBe(devId);
    }
    const ungrouped = await reqJson<{ total: number }>(app, '/api/devices?group=__none__', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(ungrouped.body.data.total).toBe(0);

    // Command targeting [grp1, grp2] deduplicates execution_results for shared device
    const batchCmd = await reqJson<{ id: string }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'multi-grp-imm',
        type: 'immediate',
        content: 'hostname',
        target_type: 'groups',
        target_ids: [grp1, grp2],
      }),
    });
    expect(batchCmd.res.status).toBe(201);

    const execResults = await driver.all<{ id: string; device_id: string }>(
      'SELECT id, device_id FROM execution_results WHERE command_id = ?',
      [batchCmd.body.data.id],
    );
    expect(execResults).toHaveLength(1);
    expect(execResults[0]?.device_id).toBe(devId);

    const pollTasks = await reqJson<{ commands: Array<{ command_id: string }> }>(
      app,
      `/api/agent/commands?agent_id=${reg.agent_id}`,
      { headers: { 'X-API-Key': apiKey } },
    );
    expect(pollTasks.body.data.commands).toHaveLength(1);
    expect(pollTasks.body.data.commands[0]?.command_id).toBe(batchCmd.body.data.id);

    // Cron targeting non-primary group grp1 still matches device on poll and schedules once
    const multiCron = await reqJson<{ id: string }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'multi-grp-cron',
        type: 'cron',
        schedule: '* * * * *',
        content: 'date',
        target_type: 'groups',
        target_ids: [grp1, grp2],
      }),
    });
    expect(multiCron.res.status).toBe(201);

    // GET /api/commands?device= finds multi-group cron even before execution_results exist
    const cmdsByDev = await reqJson<{ commands: Array<{ id: string }> }>(
      app,
      `/api/commands?device=${devId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(cmdsByDev.body.data.commands.map((c) => c.id)).toContain(multiCron.body.data.id);

    await driver.run('UPDATE commands SET next_run_at = ? WHERE id = ?', [
      new Date(Date.now() - 60_000).toISOString(),
      multiCron.body.data.id,
    ]);
    const cronPoll = await reqJson<{ commands: Array<{ command_id: string }> }>(
      app,
      `/api/agent/commands?agent_id=${reg.agent_id}`,
      { headers: { 'X-API-Key': apiKey } },
    );
    expect(cronPoll.body.data.commands).toHaveLength(1);
    expect(cronPoll.body.data.commands[0]?.command_id).toBe(multiCron.body.data.id);

    // Removing primary group syncs devices.group_id to next remaining group
    const beforeRemove = await reqJson<{ group_id: string | null; group_ids?: string[] }>(
      app,
      `/api/devices/${devId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    const primaryGroupId = beforeRemove.body.data.group_id!;
    const remainingTwo = beforeRemove.body.data.group_ids!.filter((g) => g !== primaryGroupId);
    expect(remainingTwo).toHaveLength(2);

    await reqJson(app, `/api/groups/${primaryGroupId}/devices`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [devId] }),
    });
    const afterRemove = await reqJson<{ group_id: string | null; group_ids?: string[] }>(
      app,
      `/api/devices/${devId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(afterRemove.body.data.group_ids?.slice().sort()).toEqual(remainingTwo.slice().sort());
    expect(remainingTwo).toContain(afterRemove.body.data.group_id);

    // Deleting current primary group updates devices.group_id to the last remaining group
    const secondPrimary = afterRemove.body.data.group_id!;
    const lastGroup = remainingTwo.find((g) => g !== secondPrimary)!;
    await reqJson(app, `/api/groups/${secondPrimary}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const afterGrpDelete = await reqJson<{ group_id: string | null; group_ids?: string[] }>(
      app,
      `/api/devices/${devId}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(afterGrpDelete.body.data.group_id).toBe(lastGroup);
    expect(afterGrpDelete.body.data.group_ids).toEqual([lastGroup]);

    // Deleting device cleans up device_groups rows
    await reqJson(app, `/api/devices/${devId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const leftoverDg = await driver.all('SELECT * FROM device_groups WHERE device_id = ?', [devId]);
    expect(leftoverDg).toHaveLength(0);
  });

  it('supports since incremental device sync including passive offline transitions and active_ids reconciliation', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '60' });
    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    const d1 = (
      await reqJson<{ id: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'node-alpha', platform: 'linux' }),
      })
    ).body.data.id;
    const d2 = (
      await reqJson<{ id: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'node-beta', platform: 'macos' }),
      })
    ).body.data.id;

    // Backdate d1/d2 updated_at and give d1 a recent online heartbeat
    const t0Ms = Date.now() - 120_000;
    const t0Iso = new Date(t0Ms).toISOString();
    await driver.run('UPDATE devices SET updated_at = ?, last_seen = ?, status = ? WHERE id = ?', [
      t0Iso,
      new Date(Date.now() - 30_000).toISOString(),
      'online',
      d1,
    ]);
    await driver.run('UPDATE devices SET updated_at = ? WHERE id = ?', [t0Iso, d2]);

    const full = await reqJson<{
      incremental: boolean;
      server_time: string;
      devices: Array<{ id: string }>;
    }>(app, '/api/devices?per_page=200', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(full.body.data.incremental).toBe(false);
    expect(full.body.data.devices).toHaveLength(2);
    const cursor = full.body.data.server_time;

    // 1. Nothing changed -> incremental returns 0 devices, 2 active_ids
    const incEmpty = await reqJson<{
      incremental: boolean;
      devices: Array<{ id: string }>;
      active_ids: string[];
      server_time: string;
    }>(app, `/api/devices?per_page=200&since=${encodeURIComponent(cursor)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(incEmpty.body.data.incremental).toBe(true);
    expect(incEmpty.body.data.devices).toHaveLength(0);
    expect(incEmpty.body.data.active_ids?.slice().sort()).toEqual([d1, d2].sort());

    // 2. Rename d2 -> only d2 is returned in incremental payload
    await new Promise((r) => setTimeout(r, 15));
    await reqJson(app, `/api/devices/${d2}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'node-beta-v2' }),
    });
    const incOne = await reqJson<{
      devices: Array<{ id: string; name: string }>;
      active_ids: string[];
      server_time: string;
    }>(app, `/api/devices?per_page=200&since=${encodeURIComponent(incEmpty.body.data.server_time)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(incOne.body.data.devices).toHaveLength(1);
    expect(incOne.body.data.devices[0]?.id).toBe(d2);
    expect(incOne.body.data.devices[0]?.name).toBe('node-beta-v2');

    // 3. Passive timeout on d1 (last_seen older than 3*60s=180s since cursor, without touching updated_at)
    const staleCursor = new Date(Date.now() - 60_000).toISOString();
    await driver.run('UPDATE devices SET last_seen = ?, updated_at = ? WHERE id = ?', [
      new Date(Date.now() - 200_000).toISOString(),
      t0Iso,
      d1,
    ]);
    const incOffline = await reqJson<{
      devices: Array<{ id: string; status: string }>;
    }>(app, `/api/devices?per_page=200&since=${encodeURIComponent(staleCursor)}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const offlineD1 = incOffline.body.data.devices.find((x) => x.id === d1);
    expect(offlineD1).toBeDefined();
    expect(offlineD1?.status).toBe('offline');

    // 4. Delete d2 -> active_ids drops d2 cleanly
    await reqJson(app, `/api/devices/${d2}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const incAfterDel = await reqJson<{ active_ids: string[] }>(
      app,
      `/api/devices?per_page=200&since=${encodeURIComponent(incOne.body.data.server_time)}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(incAfterDel.body.data.active_ids).toEqual([d1]);
  });
});
