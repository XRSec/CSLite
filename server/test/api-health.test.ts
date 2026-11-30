import { describe, expect, it, vi } from 'vitest';
import { extractCookieValue, registerTestCleanup, reqJson, setupTestApp } from './helpers';

registerTestCleanup();

describe("Cslite API — Agent Telemetry & Health History", () => {
  it('supports two-tier passive poll-with-telemetry via POST /api/agent/commands and preserves lightweight polling', async () => {
    const { app, driver } = await setupTestApp({
      CSLITE_POLL_INTERVAL: '15',
      CSLITE_HEARTBEAT_INTERVAL: '300',
    });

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
        body: JSON.stringify({ name: 'poll-telemetry-key' }),
      })
    ).body.data.api_key;

    const reg = (
      await reqJson<{
        agent_id: string;
        device_id: string;
        poll_interval: number;
        heartbeat_interval: number;
      }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey },
        body: JSON.stringify({
          name: 'edge-gw',
          platform: 'linux',
          version: '1.0.0',
        }),
      })
    ).body.data;
    expect(reg.poll_interval).toBe(15);
    expect(reg.heartbeat_interval).toBe(300);

    // 1. Lightweight GET /api/agent/commands stays backwards-compatible and pushes intervals
    const getPoll = await reqJson<{
      commands: unknown[];
      poll_interval: number;
      next_heartbeat: number;
    }>(app, `/api/agent/commands?agent_id=${reg.agent_id}&limit=1`, {
      headers: { 'X-API-Key': apiKey },
    });
    expect(getPoll.res.status).toBe(200);
    expect(getPoll.body.data).toEqual({
      commands: [],
      poll_interval: 15,
      next_heartbeat: 300,
    });

    // 2. Lightweight POST /api/agent/commands returns intervals and keeps device online without clearing metrics
    const lightPoll = await reqJson<{
      commands: unknown[];
      poll_interval: number;
      next_heartbeat: number;
    }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({
        agent_id: reg.agent_id,
        limit: 1,
      }),
    });
    expect(lightPoll.res.status).toBe(200);
    expect(lightPoll.body.data).toEqual({
      commands: [],
      poll_interval: 15,
      next_heartbeat: 300,
    });

    const devAfterLight = await reqJson<{ status: string; metrics: unknown }>(
      app,
      `/api/devices/${reg.device_id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(devAfterLight.body.data.status).toBe('online');
    expect(devAfterLight.body.data.metrics).toBeNull();

    // 3. Queue a command and deliver telemetry + command in a single POST /api/agent/commands round-trip
    const createdCmd = await reqJson<{ id: string }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'uptime-check',
        type: 'immediate',
        content: 'uptime',
        target_type: 'devices',
        target_ids: [reg.device_id],
      }),
    });
    expect(createdCmd.res.status).toBe(201);

    const beforeRow = await driver.get<{ last_seen: string }>(
      'SELECT last_seen FROM devices WHERE id = ?',
      [reg.device_id],
    );
    await new Promise((r) => setTimeout(r, 15));

    const telemetryPoll = await reqJson<{
      commands: Array<{ command_id: string; content: string }>;
      poll_interval: number;
      next_heartbeat: number;
    }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: {
        'X-API-Key': apiKey,
        'x-forwarded-for': '198.51.100.7',
      },
      body: JSON.stringify({
        agent_id: reg.agent_id,
        limit: 5,
        version: '1.2.0',
        os_version: 'Debian 12',
        hostname: 'edge-gw-host',
        timestamp: new Date().toISOString(),
        metrics: {
          cpu_usage: 42.5,
          memory_used: 512,
          memory_total: 2048,
          memory_percent: 25,
          disk_usage: 18.2,
          network_in: 120,
          network_out: 80,
          load_avg: '0.15 0.10 0.05',
          uptime: 3600,
        },
      }),
    });
    expect(telemetryPoll.res.status).toBe(200);
    expect(telemetryPoll.body.data.poll_interval).toBe(15);
    expect(telemetryPoll.body.data.next_heartbeat).toBe(300);
    expect(telemetryPoll.body.data.commands).toHaveLength(1);
    expect(telemetryPoll.body.data.commands[0]?.command_id).toBe(createdCmd.body.data.id);

    const devAfterTelemetry = await reqJson<{
      status: string;
      ip_address: string;
      os_version: string;
      hostname: string;
      agent_version: string;
      last_seen: string;
      metrics: { cpu_usage: number; memory_used: number; uptime: number } | null;
    }>(app, `/api/devices/${reg.device_id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(devAfterTelemetry.body.data).toMatchObject({
      status: 'online',
      ip_address: '198.51.100.7',
      os_version: 'Debian 12',
      hostname: 'edge-gw-host',
      agent_version: '1.2.0',
    });
    expect(devAfterTelemetry.body.data.last_seen).not.toBe(beforeRow?.last_seen);
    expect(devAfterTelemetry.body.data.metrics).toMatchObject({
      cpu_usage: 42.5,
      memory_used: 512,
      uptime: 3600,
    });

    const agentRow = await driver.get<{ version: string; heartbeat_metrics: string | null }>(
      'SELECT version, heartbeat_metrics FROM agents WHERE id = ?',
      [reg.agent_id],
    );
    expect(agentRow?.version).toBe('1.2.0');
    expect(agentRow?.heartbeat_metrics).toContain('"cpu_usage":42.5');

    // 4. Subsequent lightweight poll preserves existing metrics and metadata
    const secondLightPoll = await reqJson<{ commands: unknown[] }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({ agent_id: reg.agent_id, limit: 1 }),
    });
    expect(secondLightPoll.res.status).toBe(200);
    const devPreserved = await reqJson<{
      hostname: string;
      os_version: string;
      agent_version: string;
      metrics: { cpu_usage: number } | null;
    }>(app, `/api/devices/${reg.device_id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(devPreserved.body.data.hostname).toBe('edge-gw-host');
    expect(devPreserved.body.data.os_version).toBe('Debian 12');
    expect(devPreserved.body.data.agent_version).toBe('1.2.0');
    expect(devPreserved.body.data.metrics?.cpu_usage).toBe(42.5);
  });


  it('filters health command logs via source=health, records health_online on offline recovery, and supports comma-separated device log types', async () => {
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
        body: JSON.stringify({ name: 'health-key' }),
      })
    ).body.data.api_key;

    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'health-node', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    // Dispatch 2 health-prefixed commands and 1 regular command
    for (const [cmdName, content] of [
      ['health-probe:ping-check', 'ping -c 1 1.1.1.1'],
      ['diag-dns:lookup', 'nslookup example.com'],
      ['regular-task', 'uname -a'],
    ]) {
      await reqJson(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: cmdName,
          type: 'immediate',
          content,
          target_type: 'devices',
          target_ids: [reg.device_id],
        }),
      });
    }

    const poll = await reqJson<{
      commands: Array<{ result_id: string; execution_id: string; name?: string }>;
    }>(app, `/api/agent/commands?agent_id=${reg.agent_id}&limit=10`, {
      headers: { 'X-API-Key': apiKey },
    });
    expect(poll.body.data.commands).toHaveLength(3);
    for (const task of poll.body.data.commands) {
      await reqJson(app, '/api/agent/result', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          result_id: task.result_id,
          execution_id: task.execution_id,
          device_id: reg.device_id,
          status: 'completed',
          exit_code: 0,
          output: `ok ${task.name}`,
        }),
      });
    }

    // GET /api/logs/command?source=health returns only health-probe:* and diag-*:*
    const healthLogs = await reqJson<{
      total: number;
      logs: Array<{ command_name?: string }>;
    }>(app, '/api/logs/command?source=health', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(healthLogs.res.status).toBe(200);
    expect(healthLogs.body.data.total).toBe(2);
    expect(healthLogs.body.data.logs.map((l) => l.command_name).sort()).toEqual([
      'diag-dns:lookup',
      'health-probe:ping-check',
    ]);

    // Backdate device last_seen beyond 180s offline threshold, then recover via heartbeat with metrics
    const offlineAt = new Date(Date.now() - 300_000).toISOString();
    await driver.run('UPDATE devices SET last_seen = ?, status = ? WHERE id = ?', [
      offlineAt,
      'offline',
      reg.device_id,
    ]);

    const recoverHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: reg.agent_id,
        metrics: {
          cpu_usage: 23.4,
          memory_used: 512,
          memory_total: 1024,
          memory_percent: 50,
          disk_usage: 40,
          network_in: 10,
          network_out: 20,
        },
      }),
    });
    expect(recoverHb.res.status).toBe(200);

    // Comma-separated device log types filter
    const recoveryOnly = await reqJson<{
      total: number;
      logs: Array<{ type: string; message: string }>;
    }>(app, `/api/logs/device?device_id=${reg.device_id}&type=health_online`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(recoveryOnly.res.status).toBe(200);
    expect(recoveryOnly.body.data.total).toBe(1);
    expect(recoveryOnly.body.data.logs[0]?.type).toBe('health_online');
    expect(recoveryOnly.body.data.logs[0]?.message).toContain('CPU 23.4%');
    expect(recoveryOnly.body.data.logs[0]?.message).toContain('Mem 50.0%');

    const multiTypes = await reqJson<{
      total: number;
      logs: Array<{ type: string }>;
    }>(app, `/api/logs/device?device_id=${reg.device_id}&type=health_online,register`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(multiTypes.res.status).toBe(200);
    expect(multiTypes.body.data.total).toBe(2);
    expect(multiTypes.body.data.logs.map((l) => l.type).sort()).toEqual([
      'health_online',
      'register',
    ]);

    // Rapid second online heartbeat within throttle window should NOT duplicate heartbeat log
    await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: reg.agent_id,
        metrics: { cpu_usage: 24.0, memory_used: 512, memory_total: 1024, memory_percent: 50, disk_usage: 40, network_in: 12, network_out: 22 },
      }),
    });
    const hbNone = await reqJson<{ total: number }>(
      app,
      `/api/logs/device?device_id=${reg.device_id}&type=heartbeat`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(hbNone.body.data.total).toBe(0);

    // After heartbeat interval elapses, online heartbeat records a throttled heartbeat health log
    const oldHbAt = new Date(Date.now() - 120_000).toISOString();
    await driver.run(
      "UPDATE device_logs SET timestamp = ? WHERE device_id = ? AND type IN ('heartbeat', 'health_online')",
      [oldHbAt, reg.device_id],
    );
    await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: reg.agent_id,
        metrics: { cpu_usage: 31.2, memory_used: 512, memory_total: 1024, memory_percent: 50, disk_usage: 42, network_in: 15, network_out: 25, ip_addresses: ['1.2.3.4', '2402:4e00::1'] },
      }),
    });

    const hbOnly = await reqJson<{ total: number; logs: Array<{ type: string; message: string }> }>(
      app,
      `/api/logs/device?device_id=${reg.device_id}&type=heartbeat`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(hbOnly.body.data.total).toBe(1);
    expect(hbOnly.body.data.logs[0]?.message).toContain('CPU 31.2%');

    const excludedHb = await reqJson<{ total: number; logs: Array<{ type: string }> }>(
      app,
      `/api/logs/device?device_id=${reg.device_id}&exclude_type=heartbeat`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(excludedHb.body.data.total).toBe(5);
    expect(excludedHb.body.data.logs.some((l) => l.type === 'heartbeat')).toBe(false);
    expect(excludedHb.body.data.logs.some((l) => l.type === 'health_online')).toBe(true);
    expect(excludedHb.body.data.logs.some((l) => l.type === 'command_result')).toBe(true);

    // POST /api/devices/:id/upgrade queues detached upgrade command without leaking API key
    const badVer = await reqJson(app, `/api/devices/${reg.device_id}/upgrade`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 'v1.0;id' }),
    });
    expect(badVer.res.status).toBe(400);

    const badUrl = await reqJson(app, `/api/devices/${reg.device_id}/upgrade`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bin_url: 'javascript:alert(1)' }),
    });
    expect(badUrl.res.status).toBe(400);

    const upgRes = await reqJson<{ command_id: string; execution_id: string; device_id: string; version: string }>(
      app,
      `/api/devices/${reg.device_id}/upgrade`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 'v1.1.0' }),
      },
    );
    expect(upgRes.res.status).toBe(201);
    expect(upgRes.body.data.device_id).toBe(reg.device_id);
    expect(upgRes.body.data.version).toBe('v1.1.0');
    const upgCmdRow = await driver.get<{ name: string; content: string }>(
      'SELECT name, content FROM commands WHERE id = ?',
      [upgRes.body.data.command_id],
    );
    expect(upgCmdRow?.name).toContain('agent-upgrade:');
    expect(upgCmdRow?.content).toContain('/u');
    expect(upgCmdRow?.content).toContain('uclient-fetch');
    expect(upgCmdRow?.content).toContain('command -v setsid');
    expect(upgCmdRow?.content).toContain('command -v nohup');
    expect(upgCmdRow?.content).toContain('trap "" HUP TERM');
    expect(upgCmdRow?.content).toContain("trap '' HUP TERM");
    expect(upgCmdRow?.content).toContain('v1.1.0');
    expect(upgCmdRow?.content).not.toContain(apiKey);
  });


  it('aggregates 1h/24h/7d/30d health-history from device_logs with timezone alignment and ownership scoping', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '60' });

    // Unauthenticated rejected
    const noAuth = await app.request('/api/devices/health-history?range=24h');
    expect(noAuth.status).toBe(401);

    // Login admin
    const adminLogin = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const adminToken = adminLogin.body.data.session_token;

    // Create normal user via admin endpoint to test device_id ownership isolation
    const aliceCreate = await reqJson<{ id: number }>(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePass123!', role: 0 }),
    });
    expect(aliceCreate.res.status).toBe(201);
    const aliceLogin = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'AlicePass123!' }),
    });
    const aliceToken = aliceLogin.body.data.session_token;

    // Invalid range -> 400
    const badRange = await reqJson(app, '/api/devices/health-history?range=99d', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(badRange.res.status).toBe(400);

    // Create two admin devices: dev1 (tracked for 3d) and dev2 (brand new, never seen -> empty)
    const dev1 = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'prod-vps', platform: 'linux' }),
    });
    const dev2 = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'pending-node', platform: 'openwrt' }),
    });
    const id1 = dev1.body.data.id;
    const id2 = dev2.body.data.id;

    // Non-admin ownership & missing checks
    const forbidden = await reqJson(app, `/api/devices/health-history?device_id=${id1}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    expect(forbidden.res.status).toBe(403);
    const notFound = await reqJson(app, '/api/devices/health-history?device_id=dev_missing', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(notFound.res.status).toBe(404);

    // Initially with 0 heartbeat logs & no last_seen -> empty buckets and null uptime
    const emptyHist = await reqJson<{
      overall_uptime_pct: number | null;
      buckets: Array<{ status: string }>;
      devices: Array<{ device_id: string; uptime_pct: number | null }>;
    }>(app, `/api/devices/health-history?range=24h&device_id=${id1}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(emptyHist.res.status).toBe(200);
    expect(emptyHist.body.data.overall_uptime_pct).toBeNull();
    expect(emptyHist.body.data.buckets).toHaveLength(24);
    expect(emptyHist.body.data.buckets.every((b) => b.status === 'empty')).toBe(true);

    // Seed dev1 created_at & last_seen + real heartbeat logs across 5m / hour / day buckets
    const nowMs = Date.now();
    const threeDaysAgoIso = new Date(nowMs - 3 * 86_400_000).toISOString();
    await driver.run('UPDATE devices SET created_at = ?, last_seen = ?, status = ? WHERE id = ?', [
      threeDaysAgoIso,
      new Date(nowMs - 5_000).toISOString(),
      'online',
      id1,
    ]);

    const hbStmts: Array<{ sql: string; params: Array<string | number> }> = [];
    let seq = 0;
    const addHb = (tsMs: number) => {
      hbStmts.push({
        sql: "INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES (?, ?, 'heartbeat', ?, 'ok', NULL)",
        params: [`hb_test_${++seq}`, id1, new Date(tsMs).toISOString()],
      });
    };

    // Anchor earliest telemetry 3 days ago + full hour 2h ago (60 HBs) + partial hour 1h ago (20 HBs -> warn)
    const curHourStart = Math.floor(nowMs / 3_600_000) * 3_600_000;
    addHb(nowMs - 2 * 86_400_000);
    for (let m = 0; m < 60; m++) addHb(curHourStart - 2 * 3_600_000 + m * 60_000 + 5_000);
    for (let m = 0; m < 20; m++) addHb(curHourStart - 1 * 3_600_000 + m * 60_000 + 5_000);

    // Full 5m slot right before current 5m slot for 1h test (5 HBs)
    const cur5mStart = Math.floor(nowMs / 300_000) * 300_000;
    for (let k = 0; k < 5; k++) addHb(cur5mStart - 300_000 + k * 60_000 + 5_000);
    await driver.batch(hbStmts);

    // 1h range -> 12 x 5m buckets, second-to-last bucket is ok with 5/5
    const h1 = await reqJson<{
      range: string;
      granularity: string;
      bucket_seconds: number;
      buckets: Array<{ status: string; samples: number }>;
    }>(app, `/api/devices/health-history?range=1h&device_id=${id1}&tz=Asia/Shanghai`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(h1.res.status).toBe(200);
    expect(h1.body.data.granularity).toBe('5m');
    expect(h1.body.data.bucket_seconds).toBe(300);
    expect(h1.body.data.buckets).toHaveLength(12);
    expect(h1.body.data.buckets[10]?.status).toBe('ok');
    expect(h1.body.data.buckets[10]?.samples).toBeGreaterThanOrEqual(5);

    // 24h fleet -> 24 x 1h buckets; buckets before trackingStart are 'empty'; -2h is 'ok'; -1h is 'warn'; pending dev2 stays empty
    const h24 = await reqJson<{
      range: string;
      granularity: string;
      timezone: string;
      overall_uptime_pct: number | null;
      buckets: Array<{ status: string; samples: number; total_devices: number }>;
      devices: Array<{ device_id: string; uptime_pct: number | null; slots: string[] }>;
    }>(app, '/api/devices/health-history?range=24h&tz=Asia/Shanghai', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(h24.res.status).toBe(200);
    expect(h24.body.data.granularity).toBe('hour');
    expect(h24.body.data.timezone).toBe('Asia/Shanghai');
    expect(h24.body.data.buckets).toHaveLength(24);
    expect(h24.body.data.buckets[21]?.status).toBe('ok');
    expect(h24.body.data.buckets[22]?.status).toBe('warn');
    expect(h24.body.data.devices.find((d) => d.device_id === id2)?.uptime_pct).toBeNull();
    expect(h24.body.data.overall_uptime_pct).not.toBeNull();

    // 7d and 30d + timezone label check (Asia/Shanghai vs UTC)
    const h7 = await reqJson<{
      granularity: string;
      bucket_seconds: number;
      buckets: Array<{ label: string; status: string }>;
    }>(app, '/api/devices/health-history?range=7d&tz=UTC', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(h7.res.status).toBe(200);
    expect(h7.body.data.granularity).toBe('day');
    expect(h7.body.data.bucket_seconds).toBe(86400);
    expect(h7.body.data.buckets).toHaveLength(7);
    expect(h7.body.data.buckets.slice(0, 4).every((b) => b.status === 'empty')).toBe(true);

    const h30 = await reqJson<{ buckets: Array<{ status: string }> }>(
      app,
      '/api/devices/health-history?range=30d&tz=Asia/Shanghai',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(h30.res.status).toBe(200);
    expect(h30.body.data.buckets).toHaveLength(30);
    expect(h30.body.data.buckets[0]?.status).toBe('empty');
  });

  it('does not starve device_logs heartbeats when 60s agent heartbeats arrive under 300s server interval', async () => {
    vi.useFakeTimers();
    try {
      const baseMs = Date.parse('2026-11-28T10:00:00.000Z');
      vi.setSystemTime(baseMs);
      const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '300' });

      const login = await reqJson(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      });
      const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

      const dev = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'rust-node', platform: 'linux' }),
      });
      const reg = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: dev.body.data.api_key,
          device_id: dev.body.data.id,
          name: 'rust-node',
          platform: 'linux',
          arch: 'amd64',
          version: 'v1.2.3',
        }),
      });
      const agentId = reg.body.data.agent_id;

      // Send 60s heartbeats for 6 minutes (t=0, 1m, 2m, 3m, 4m, 5m)
      // Under server heartbeatInterval=300s (minGap=225s), logs must be written at t=0 and t=4m (240s >= 225s)
      for (let m = 0; m <= 5; m++) {
        vi.setSystemTime(baseMs + m * 60_000);
        const hb = await reqJson(app, '/api/agent/heartbeat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
          body: JSON.stringify({
            agent_id: agentId,
            metrics: { cpu_usage: 5 + m, memory_used: 100, memory_total: 1000 },
          }),
        });
        expect(hb.res.status).toBe(200);
      }

      const logs = await driver.all<{ timestamp: string }>(
        "SELECT timestamp FROM device_logs WHERE device_id = ? AND type = 'heartbeat' ORDER BY timestamp ASC",
        [dev.body.data.id],
      );
      expect(logs).toHaveLength(2);
      expect(logs[0]?.timestamp).toBe('2026-11-28T10:00:00.000Z');
      expect(logs[1]?.timestamp).toBe('2026-11-28T10:04:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes earliestTelemetryMs per device in fleet health-history so older devices do not turn newer logs red', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '300' });
    const login = await reqJson(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

    const oldDev = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'old-lite', platform: 'openwrt' }),
    });
    const newLogDev = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'new-rust', platform: 'linux' }),
    });

    const nowMs = Date.now();
    const oldCreated = new Date(nowMs - 24 * 3600_000).toISOString();
    const nowIso = new Date(nowMs - 10_000).toISOString();
    await driver.run('UPDATE devices SET created_at = ?, last_seen = ? WHERE id IN (?, ?)', [
      oldCreated,
      nowIso,
      oldDev.body.data.id,
      newLogDev.body.data.id,
    ]);

    // old-lite has logs across the entire 1h window; new-rust only has a log in the latest 5m bucket
    for (let i = 0; i < 12; i++) {
      await driver.run(
        'INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES (?, ?, ?, ?, ?, NULL)',
        [
          `dlog_old_${i}`,
          oldDev.body.data.id,
          'heartbeat',
          new Date(nowMs - (11 - i) * 300_000).toISOString(),
          'ok',
        ],
      );
    }
    await driver.run(
      'INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES (?, ?, ?, ?, ?, NULL)',
      ['dlog_new_cur', newLogDev.body.data.id, 'heartbeat', nowIso, 'ok'],
    );

    const h1 = await reqJson<{
      devices: Array<{ device_id: string; uptime_pct: number | null; slots: string[] }>;
    }>(app, '/api/devices/health-history?range=1h', {
      headers: { Cookie: `cslite_session=${cookie}` },
    });
    expect(h1.res.status).toBe(200);
    const newSummary = h1.body.data.devices.find((d) => d.device_id === newLogDev.body.data.id);
    expect(newSummary?.uptime_pct).toBe(100);
    expect(newSummary?.slots.slice(0, 11).every((s) => s === 'empty')).toBe(true);
    expect(newSummary?.slots[11]).toBe('ok');
  });

  it('writes initial heartbeat device_log even when device already has metrics_json and recent last_heartbeat', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '300' });
    const login = await reqJson(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

    const dev = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'existing-rust', platform: 'linux' }),
    });
    const reg = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: dev.body.data.api_key,
        device_id: dev.body.data.id,
        name: 'existing-rust',
        platform: 'linux',
        arch: 'amd64',
        version: 'v1.2.3',
      }),
    });
    const nowIso = new Date().toISOString();
    await driver.run("UPDATE devices SET metrics_json = ?, last_seen = ?, status = 'online' WHERE id = ?", [
      JSON.stringify({ cpu_usage: 10, memory_used: 100, memory_total: 1000 }),
      nowIso,
      dev.body.data.id,
    ]);
    await driver.run('UPDATE agents SET last_heartbeat = ? WHERE id = ?', [nowIso, reg.body.data.agent_id]);

    const hb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
      body: JSON.stringify({
        agent_id: reg.body.data.agent_id,
        metrics: { cpu_usage: 12, memory_used: 120, memory_total: 1000 },
      }),
    });
    expect(hb.res.status).toBe(200);

    const logs = await driver.all<{ type: string }>(
      "SELECT type FROM device_logs WHERE device_id = ? AND type = 'heartbeat'",
      [dev.body.data.id],
    );
    expect(logs).toHaveLength(1);
  });

  it('supports ?dense=1 granular health buckets across 1h/24h/7d/30d without false reds on 300s heartbeats', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_HEARTBEAT_INTERVAL: '300' });
    const login = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const token = login.body.data.session_token;

    const dev = await reqJson<{ id: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dense-node', platform: 'linux' }),
    });
    const devId = dev.body.data.id;
    const nowMs = Date.now();
    await driver.run("UPDATE devices SET created_at = ?, last_seen = ?, status = 'online' WHERE id = ?", [
      new Date(nowMs - 2 * 3600_000).toISOString(),
      new Date(nowMs - 10_000).toISOString(),
      devId,
    ]);
    for (let m = 0; m <= 60; m += 5) {
      await driver.run(
        'INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES (?, ?, ?, ?, ?, NULL)',
        [
          `dlog_dense_${m}`,
          devId,
          'heartbeat',
          new Date(nowMs - m * 60_000).toISOString(),
          'ok',
        ],
      );
    }

    const d1h = await reqJson<{ bucket_seconds: number; buckets: Array<{ status: string }> }>(
      app,
      '/api/devices/health-history?range=1h&dense=1&tz=UTC',
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(d1h.res.status).toBe(200);
    expect(d1h.body.data.bucket_seconds).toBe(30);
    expect(d1h.body.data.buckets).toHaveLength(120);
    expect(d1h.body.data.buckets.every((b) => b.status === 'ok')).toBe(true);

    const [d24h, d7d, d30d] = await Promise.all([
      reqJson<{ buckets: unknown[] }>(app, '/api/devices/health-history?range=24h&dense=1&tz=UTC', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      reqJson<{ buckets: unknown[] }>(app, '/api/devices/health-history?range=7d&dense=1&tz=UTC', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      reqJson<{ buckets: unknown[] }>(app, '/api/devices/health-history?range=30d&dense=1&tz=UTC', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ]);
    expect(d24h.body.data.buckets).toHaveLength(96);
    expect(d7d.body.data.buckets).toHaveLength(168);
    expect(d30d.body.data.buckets).toHaveLength(120);
  });

  it('auto-dispatches deduplicated upgrade command when heartbeat reports older agent version and respects auto_upgrade setting', async () => {
    const { app, driver } = await setupTestApp({
      CSLITE_AGENT_VERSION: 'v1.3.0',
      CSLITE_AUTO_UPGRADE: 'true',
    });

    const login = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

    const dev = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'auto-upg-node', platform: 'openwrt' }),
    });
    const reg = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: dev.body.data.api_key,
        device_id: dev.body.data.id,
        name: 'auto-upg-node',
        platform: 'openwrt',
        arch: 'arm',
        version: 'v1.2.3',
      }),
    });
    const agentId = reg.body.data.agent_id;

    // 1. Outdated heartbeat triggers auto-upgrade command
    const hb1 = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
      body: JSON.stringify({
        agent_id: agentId,
        version: 'v1.2.3',
        metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
      }),
    });
    expect(hb1.res.status).toBe(200);

    // 2. Second outdated heartbeat inside cooldown does NOT create duplicate command
    const hb2 = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
      body: JSON.stringify({
        agent_id: agentId,
        version: 'v1.2.3',
        metrics: { cpu_usage: 6, memory_used: 50, memory_total: 200 },
      }),
    });
    expect(hb2.res.status).toBe(200);

    const cmds = await driver.all<{ id: string; name: string; content: string }>(
      "SELECT id, name, content FROM commands WHERE name LIKE 'agent-upgrade:%' ORDER BY created_at ASC",
    );
    expect(cmds).toHaveLength(1);
    expect(cmds[0]?.name).toContain('auto-upg-node (v1.3.0)');
    expect(cmds[0]?.content).toContain('v1.3.0');

    const autoLogs = await driver.all<{ message: string }>(
      "SELECT message FROM device_logs WHERE device_id = ? AND type = 'auto_upgrade'",
      [dev.body.data.id],
    );
    expect(autoLogs).toHaveLength(1);
    expect(autoLogs[0]?.message).toContain('v1.2.3 -> v1.3.0');

    // Agent poll receives the queued upgrade command
    const poll1 = await reqJson<{ commands: Array<{ command_id: string; content: string }> }>(
      app,
      `/api/agent/commands?agent_id=${agentId}&limit=5`,
      { headers: { 'X-API-Key': dev.body.data.api_key } },
    );
    expect(poll1.body.data.commands).toHaveLength(1);
    expect(poll1.body.data.commands[0]?.command_id).toBe(cmds[0]?.id);

    // 3. When auto_upgrade is disabled via system settings, outdated device does NOT receive upgrade
    await reqJson(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto_upgrade: false }),
    });
    const dev2 = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'auto-upg-off', platform: 'linux' }),
    });
    const reg2 = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: dev2.body.data.api_key,
        device_id: dev2.body.data.id,
        name: 'auto-upg-off',
        platform: 'linux',
        version: 'v1.2.3',
      }),
    });
    await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': dev2.body.data.api_key },
      body: JSON.stringify({
        agent_id: reg2.body.data.agent_id,
        version: 'v1.2.3',
        metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
      }),
    });
    const cmdsAfterDisable = await driver.all<{ id: string }>(
      "SELECT id FROM commands WHERE name LIKE 'agent-upgrade:%'",
    );
    expect(cmdsAfterDisable).toHaveLength(1);
  });

  it('skips auto-upgrade only after client reports hash-verified startup failure, while keeping download failures retryable', async () => {
    vi.useFakeTimers();
    try {
      const baseMs = Date.parse('2026-11-30T10:00:00.000Z');
      vi.setSystemTime(baseMs);
      const { app, driver } = await setupTestApp({
        CSLITE_AGENT_VERSION: 'v1.3.1',
        CSLITE_AUTO_UPGRADE: 'true',
      });

      const login = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      });
      const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

      const dev = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'skip-node', platform: 'openwrt' }),
      });
      const reg = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: dev.body.data.api_key,
          device_id: dev.body.data.id,
          name: 'skip-node',
          platform: 'openwrt',
          version: 'v1.2.3',
        }),
      });
      const agentId = reg.body.data.agent_id;

      // 1. Initial heartbeat queues v1.3.1, agent polls & reports handoff completion
      await reqJson(app, '/api/agent/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: agentId,
          version: 'v1.2.3',
          metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
        }),
      });
      const poll1 = await reqJson<{ commands: Array<{ execution_id: string; result_id: string }> }>(
        app,
        `/api/agent/commands?agent_id=${agentId}&limit=5`,
        { headers: { 'X-API-Key': dev.body.data.api_key } },
      );
      expect(poll1.body.data.commands).toHaveLength(1);
      await reqJson(app, '/api/agent/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          result_id: poll1.body.data.commands[0]!.result_id,
          execution_id: poll1.body.data.commands[0]!.execution_id,
          device_id: dev.body.data.id,
          status: 'completed',
          exit_code: 0,
          output: 'Queued agent upgrade via cslite-daemon',
        }),
      });
      expect(
        (await driver.all<{ id: string }>("SELECT id FROM commands WHERE name LIKE 'agent-upgrade:%'")).length,
      ).toBe(1);

      // 2. Client reports download_failed -> must NOT record skip; after 30m cooldown it retries!
      const dlFail = await reqJson<{ skipped: boolean }>(app, '/api/agent/upgrade-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: agentId,
          version: 'v1.3.1',
          status: 'download_failed',
          hash_verified: false,
          reason: 'timeout',
        }),
      });
      expect(dlFail.res.status).toBe(200);
      expect(dlFail.body.data.skipped).toBe(false);

      vi.setSystemTime(baseMs + 31 * 60_000);
      await reqJson(app, '/api/agent/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: agentId,
          version: 'v1.2.3',
          metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
        }),
      });
      const poll2 = await reqJson<{ commands: Array<{ execution_id: string; result_id: string }> }>(
        app,
        `/api/agent/commands?agent_id=${agentId}&limit=5`,
        { headers: { 'X-API-Key': dev.body.data.api_key } },
      );
      expect(poll2.body.data.commands).toHaveLength(1);
      await reqJson(app, '/api/agent/result', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          result_id: poll2.body.data.commands[0]!.result_id,
          execution_id: poll2.body.data.commands[0]!.execution_id,
          device_id: dev.body.data.id,
          status: 'completed',
          exit_code: 0,
          output: 'Queued agent upgrade via cslite-daemon',
        }),
      });
      expect(
        (await driver.all<{ id: string }>("SELECT id FROM commands WHERE name LIKE 'agent-upgrade:%'")).length,
      ).toBe(2);

      // 3. Client reports hash-verified startup_failed -> server skips v1.3.1 permanently for auto-upgrade
      const stFail = await reqJson<{ skipped: boolean }>(app, '/api/agent/upgrade-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: agentId,
          version: 'v1.3.1',
          sha256: '1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd',
          status: 'startup_failed',
          hash_verified: true,
          reason: 'early_exit: 1',
        }),
      });
      expect(stFail.res.status).toBe(200);
      expect(stFail.body.data.skipped).toBe(true);

      vi.setSystemTime(baseMs + 90 * 60_000);
      await reqJson(app, '/api/agent/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: agentId,
          version: 'v1.2.3',
          metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
        }),
      });
      expect(
        (await driver.all<{ id: string }>("SELECT id FROM commands WHERE name LIKE 'agent-upgrade:%'")).length,
      ).toBe(2);

      // 4. Manual UI upgrade clears skip for v1.3.1
      const manual = await reqJson(app, `/api/devices/${dev.body.data.id}/upgrade`, {
        method: 'POST',
        headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: 'v1.3.1' }),
      });
      expect(manual.res.status).toBe(201);
      const remainingSkips = await driver.all<{ version: string }>(
        'SELECT version FROM device_upgrade_skips WHERE device_id = ?',
        [dev.body.data.id],
      );
      expect(remainingSkips).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetches GitHub Release asset digests with GITHUB_TOKEN and embeds --sha256-map into auto-upgrade commands', async () => {
    const { clearReleaseDigestCacheForTest } = await import('../src/lib/github-release');
    clearReleaseDigestCacheForTest();
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          assets: [
            {
              name: 'cslite-agent-linux-armv7',
              digest: 'sha256:1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd',
            },
            {
              name: 'cslite-agent-darwin-arm64',
              digest: 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const { app, driver } = await setupTestApp({
        CSLITE_AGENT_VERSION: 'v1.3.0',
        CSLITE_AUTO_UPGRADE: 'true',
        CSLITE_GITHUB_TOKEN: 'ghp_test_token_123',
      });
      const login = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      });
      const cookie = extractCookieValue(login.res.headers.get('set-cookie'));
      const dev = await reqJson<{ id: string; api_key: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'gh-digest-node', platform: 'openwrt' }),
      });
      const reg = await reqJson<{ agent_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: dev.body.data.api_key,
          device_id: dev.body.data.id,
          name: 'gh-digest-node',
          platform: 'openwrt',
          version: 'v1.2.3',
        }),
      });
      await reqJson(app, '/api/agent/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': dev.body.data.api_key },
        body: JSON.stringify({
          agent_id: reg.body.data.agent_id,
          version: 'v1.2.3',
          metrics: { cpu_usage: 5, memory_used: 50, memory_total: 200 },
        }),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer ghp_test_token_123');
      const cmd = await driver.get<{ content: string }>(
        "SELECT content FROM commands WHERE name LIKE 'agent-upgrade:%' LIMIT 1",
      );
      expect(cmd?.content).toContain('--sha256-map');
      expect(cmd?.content).toContain('cslite-agent-linux-armv7=1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd');
      expect(cmd?.content).not.toContain('cslite-agent-darwin-arm64');
    } finally {
      vi.unstubAllGlobals();
      clearReleaseDigestCacheForTest();
    }
  });
});
