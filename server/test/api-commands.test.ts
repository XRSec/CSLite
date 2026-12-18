import { describe, expect, it } from 'vitest';
import { extractCookieValue, registerTestCleanup, reqJson, setupTestApp } from './helpers';

registerTestCleanup();

describe("Cslite API — Commands, Schedules & Logs", () => {
  it('covers command pause/resume/cancel, log queries, base64 result log, device/group delete, and registration lock', async () => {
    const { app } = await setupTestApp({ CSLITE_ALLOW_REGISTRATION: 'false' });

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
        body: JSON.stringify({ name: 'locked-key' }),
      })
    ).body.data.api_key;

    // Registration disabled returns 403 / 40013
    const regBlocked = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey },
      body: JSON.stringify({ name: 'x', platform: 'linux', version: '4.0.0' }),
    });
    expect(regBlocked.res.status).toBe(403);
    expect(regBlocked.body.code).toBe(40013);

    // Pre-created device + command pause/resume/cancel + logs on registration-enabled app
    const env2 = await setupTestApp();
    const t2 = (
      await reqJson<{ session_token: string }>(env2.app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    const k2 = (
      await reqJson<{ api_key: string }>(env2.app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'k2' }),
      })
    ).body.data.api_key;

    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(env2.app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': k2 },
        body: JSON.stringify({ name: 'mac-mini', platform: 'macos', version: '4.0.0' }),
      })
    ).body.data;

    const grp = (
      await reqJson<{ id: string }>(env2.app, '/api/groups', {
        method: 'POST',
        headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'macs', description: 'M-series' }),
      })
    ).body.data;

    await reqJson(env2.app, `/api/groups/${grp.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'apple-fleet', description: 'updated' }),
    });
    await reqJson(env2.app, `/api/groups/${grp.id}/devices`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [reg.device_id] }),
    });

    // Cron pause -> resume -> cancel lifecycle
    const cronCmd = (
      await reqJson<{ id: string }>(env2.app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'cron-lifecycle',
          type: 'cron',
          schedule: '*/15 2-4 1,15 jan-mar mon-fri',
          content: 'date',
          target_type: 'groups',
          target_ids: [grp.id],
        }),
      })
    ).body.data;

    expect((await reqJson(env2.app, `/api/commands/${cronCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    })).res.status).toBe(200);

    expect((await reqJson(env2.app, `/api/commands/${cronCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    })).res.status).toBe(200);

    expect((await reqJson(env2.app, `/api/commands/${cronCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' }),
    })).res.status).toBe(200);

    // Pausing cancelled command -> 409 conflict
    expect((await reqJson(env2.app, `/api/commands/${cronCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    })).res.status).toBe(409);

    // Immediate command + base64 log result
    const immCmd = (
      await reqJson<{ id: string }>(env2.app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'base64-cmd',
          type: 'immediate',
          content: 'echo b64',
          target_type: 'devices',
          target_ids: [reg.device_id],
        }),
      })
    ).body.data;

    const polled = (
      await reqJson<{ commands: Array<{ result_id: string; execution_id: string }> }>(
        env2.app,
        `/api/agent/commands?agent_id=${reg.agent_id}`,
        { headers: { 'X-API-Key': k2 } },
      )
    ).body.data.commands[0]!;

    const encodedLog = Buffer.from('hello from base64 log\nline 2', 'utf8').toString('base64');
    await reqJson(env2.app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': k2 },
      body: JSON.stringify({
        result_id: polled.result_id,
        execution_id: polled.execution_id,
        device_id: reg.device_id,
        status: 'completed',
        exit_code: 0,
        log: encodedLog,
      }),
    });

    const cmdFilter = await reqJson<{ total: number }>(
      env2.app,
      `/api/commands?device=${reg.device_id}&type=immediate&status=completed`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(cmdFilter.body.data.total).toBe(1);

    // Query parameter aliases: group_id on GET /api/devices and device_id on GET /api/commands
    const devByGroupAlias = await reqJson<{ total: number; devices: Array<{ id: string }> }>(
      env2.app,
      `/api/devices?group_id=${grp.id}`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(devByGroupAlias.body.data.total).toBe(1);
    expect(devByGroupAlias.body.data.devices[0]?.id).toBe(reg.device_id);

    const cmdByDeviceAlias = await reqJson<{ total: number }>(
      env2.app,
      `/api/commands?device_id=${reg.device_id}&type=immediate&status=completed`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(cmdByDeviceAlias.body.data.total).toBe(1);

    // Invalid ISO schedule on once command -> 400 / 40004
    const badOnceSched = await reqJson(env2.app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'bad-once-sched',
        type: 'once',
        schedule: 'not-a-timestamp',
        content: 'echo hi',
        target_type: 'devices',
        target_ids: [reg.device_id],
      }),
    });
    expect(badOnceSched.res.status).toBe(400);
    expect(badOnceSched.body.code).toBe(40004);

    const cmdResults = await reqJson<{ executions: Array<{ status: string }> }>(
      env2.app,
      `/api/commands/${immCmd.id}/results`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(cmdResults.body.data.executions[0]?.status).toBe('completed');

    const cmdLogs = await reqJson<{ total: number; logs: Array<{ output_preview: string }> }>(
      env2.app,
      `/api/logs/command?device_id=${reg.device_id}`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(cmdLogs.body.data.total).toBe(1);
    expect(cmdLogs.body.data.logs[0]?.output_preview).toContain('hello from base64 log');

    const devLogs = await reqJson<{ total: number }>(
      env2.app,
      `/api/logs/device?device_id=${reg.device_id}`,
      { headers: { Authorization: `Bearer ${t2}` } },
    );
    expect(devLogs.body.data.total).toBeGreaterThanOrEqual(2);

    const auditLogs = await reqJson<{ total: number }>(env2.app, '/api/logs/user', {
      headers: { Authorization: `Bearer ${t2}` },
    });
    expect(auditLogs.body.data.total).toBeGreaterThan(0);

    const userList = await reqJson<{ total: number }>(env2.app, '/api/auth/user?search=admin', {
      headers: { Authorization: `Bearer ${t2}` },
    });
    expect(userList.body.data.total).toBe(1);

    // Unbind device from group and delete device
    await reqJson(env2.app, `/api/groups/${grp.id}/devices`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_ids: [reg.device_id] }),
    });
    await reqJson(env2.app, `/api/devices/${reg.device_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${t2}` },
    });
    const afterDel = await reqJson<{ total: number }>(env2.app, '/api/devices', {
      headers: { Authorization: `Bearer ${t2}` },
    });
    expect(afterDel.body.data.total).toBe(0);
  });


  it('decouples immediate commands from scheduled tasks and enriches command logs with type and content', async () => {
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
        body: JSON.stringify({ name: 'cmd-log-key' }),
      })
    ).body.data.api_key;

    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'sched-node', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    const immCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'terminal-ls',
          type: 'immediate',
          content: 'ls -la /tmp',
          target_type: 'devices',
          target_ids: [reg.device_id],
        }),
      })
    ).body.data;

    const futureIso = new Date(Date.now() + 120_000).toISOString();
    const onceCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'once-disk-check',
          type: 'once',
          schedule: futureIso,
          content: 'df -h',
          target_type: 'devices',
          target_ids: [reg.device_id],
        }),
      })
    ).body.data;

    const cronCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'cron-uptime',
          type: 'cron',
          schedule: '* * * * *',
          content: 'uptime',
          target_type: 'devices',
          target_ids: [reg.device_id],
        }),
      })
    ).body.data;

    // Backdate scheduled next_run_at so agent poll materializes both once & cron commands
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    await driver.run('UPDATE commands SET next_run_at = ? WHERE id IN (?, ?)', [
      pastIso,
      onceCmd.id,
      cronCmd.id,
    ]);

    const polled = await reqJson<{
      commands: Array<{
        result_id: string;
        execution_id: string;
        command_id: string;
        type: string;
      }>;
    }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: reg.agent_id, limit: 10 }),
    });
    expect(polled.res.status).toBe(200);
    expect(polled.body.data.commands).toHaveLength(3);

    for (const task of polled.body.data.commands) {
      const submitRes = await reqJson(app, '/api/agent/result', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          result_id: task.result_id,
          execution_id: task.execution_id,
          device_id: reg.device_id,
          status: 'completed',
          exit_code: 0,
          output: `ran ${task.type}`,
        }),
      });
      expect(submitRes.res.status).toBe(200);
    }

    // GET /api/commands?type=cron,once returns ONLY once + cron
    const scheduledCmds = await reqJson<{
      total: number;
      commands: Array<{ id: string; type: string }>;
    }>(app, '/api/commands?type=cron,once', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(scheduledCmds.res.status).toBe(200);
    expect(scheduledCmds.body.data.total).toBe(2);
    expect(scheduledCmds.body.data.commands.map((c) => c.type).sort()).toEqual(['cron', 'once']);
    expect(scheduledCmds.body.data.commands.some((c) => c.id === immCmd.id)).toBe(false);

    // GET /api/commands?exclude_type=immediate excludes immediate
    const excludedImm = await reqJson<{
      total: number;
      commands: Array<{ id: string; type: string }>;
    }>(app, '/api/commands?exclude_type=immediate', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(excludedImm.res.status).toBe(200);
    expect(excludedImm.body.data.total).toBe(2);
    expect(excludedImm.body.data.commands.map((c) => c.type).sort()).toEqual(['cron', 'once']);

    // Invalid type filter returns 0 rows cleanly
    const invalidFilter = await reqJson<{ total: number; commands: unknown[] }>(
      app,
      '/api/commands?type=nonexistent',
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(invalidFilter.res.status).toBe(200);
    expect(invalidFilter.body.data.total).toBe(0);
    expect(invalidFilter.body.data.commands).toEqual([]);

    // GET /api/logs/command?type=immediate returns ONLY immediate logs with command_type & command_content
    const immLogs = await reqJson<{
      total: number;
      logs: Array<{
        command_id: string;
        command_type?: string;
        command_content?: string;
      }>;
    }>(app, '/api/logs/command?type=immediate', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(immLogs.res.status).toBe(200);
    expect(immLogs.body.data.total).toBe(1);
    expect(immLogs.body.data.logs[0]).toMatchObject({
      command_id: immCmd.id,
      command_type: 'immediate',
      command_content: 'ls -la /tmp',
    });

    // GET /api/logs/command?type=cron,once returns ONLY scheduled logs
    const schedLogs = await reqJson<{
      total: number;
      logs: Array<{
        command_id: string;
        command_type?: string;
        command_content?: string;
      }>;
    }>(app, '/api/logs/command?type=cron,once', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(schedLogs.res.status).toBe(200);
    expect(schedLogs.body.data.total).toBe(2);
    expect(schedLogs.body.data.logs.map((l) => l.command_type).sort()).toEqual(['cron', 'once']);
    expect(schedLogs.body.data.logs.map((l) => l.command_content).sort()).toEqual([
      'df -h',
      'uptime',
    ]);
  });

  it('reaps timed-out queued commands, enforces fail_if_offline, and supports wait_ms long-polling', async () => {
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
        body: JSON.stringify({ name: 'lp-key' }),
      })
    ).body.data.api_key;

    const regOnline = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'node-online', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    const regOffline = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'node-offline', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    // Backdate node-offline last_seen by 5 minutes so it is offline
    const staleIso = new Date(Date.now() - 300_000).toISOString();
    await driver.run("UPDATE devices SET last_seen = ?, status = 'offline' WHERE id = ?", [
      staleIso,
      regOffline.device_id,
    ]);

    // 1. fail_if_offline rejects all-offline targets immediately with 409 / 40011
    const offlineReject = await reqJson<{ offline_device_ids: string[] }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'offline-fast-fail',
        type: 'immediate',
        content: 'uptime',
        target_type: 'devices',
        target_ids: [regOffline.device_id],
        fail_if_offline: true,
      }),
    });
    expect(offlineReject.res.status).toBe(409);
    expect(offlineReject.body.code).toBe(40011);
    expect(offlineReject.body.data.offline_device_ids).toEqual([regOffline.device_id]);

    // 2. Queued command expires via timeout_at and is reaped cleanly
    const queuedCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'queued-expiry',
          type: 'immediate',
          content: 'echo never-claimed',
          target_type: 'devices',
          target_ids: [regOffline.device_id],
          timeout: 15,
          queue_timeout: 5,
          fail_if_offline: false,
        }),
      })
    ).body.data;

    // Backdate execution_results.timeout_at to the past so reaper fires deterministically
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    await driver.run('UPDATE execution_results SET timeout_at = ? WHERE command_id = ?', [
      pastIso,
      queuedCmd.id,
    ]);

    const reapedDetail = await reqJson<{
      status: string;
      execution_history: Array<{
        status: string;
        device_results: Array<{ status: string; output: string }>;
      }>;
    }>(app, `/api/commands/${queuedCmd.id}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(reapedDetail.res.status).toBe(200);
    expect(reapedDetail.body.data.status).toBe('failed');
    expect(reapedDetail.body.data.execution_history[0]?.status).toBe('timeout');
    expect(reapedDetail.body.data.execution_history[0]?.device_results[0]?.status).toBe('timeout');
    expect(reapedDetail.body.data.execution_history[0]?.device_results[0]?.output).toContain(
      'timed out while queued',
    );

    // 3. Partial offline with fail_if_offline marks offline device failed and queues online device
    const partialCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'partial-offline',
          type: 'immediate',
          content: 'hostname',
          target_type: 'devices',
          target_ids: [regOnline.device_id, regOffline.device_id],
          fail_if_offline: true,
        }),
      })
    ).body.data;
    const partialDetail = (
      await reqJson<{
        execution_history: Array<{ device_results: Array<{ device_id: string; status: string }> }>;
      }>(app, `/api/commands/${partialCmd.id}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    ).body.data;
    const byDev = new Map(
      partialDetail.execution_history[0]!.device_results.map((r) => [r.device_id, r.status]),
    );
    expect(byDev.get(regOnline.device_id)).toBe('queued');
    expect(byDev.get(regOffline.device_id)).toBe('failed');
    // Cancel partialCmd so queue is empty for long-poll test
    await reqJson(app, `/api/commands/${partialCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' }),
    });

    // 4. End-to-end agent long-poll + client POST ?wait_ms= completes in a single round-trip
    const agentLongPollPromise = reqJson<{
      commands: Array<{ result_id: string; execution_id: string; command_id: string }>;
      long_poll_ms?: number;
    }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: regOnline.agent_id, limit: 4, wait_ms: 4000 }),
    });

    // Give agent poll a moment to park on waitForDeviceWake, then dispatch with client wait_ms
    await new Promise((r) => setTimeout(r, 40));
    const t0 = Date.now();
    const clientWaitPromise = reqJson<{
      id: string;
      status: string;
      execution_history: Array<{ device_results: Array<{ output: string; exit_code: number }> }>;
    }>(app, '/api/commands?wait_ms=4000', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'instant-long-poll',
        type: 'immediate',
        content: 'echo fast',
        target_type: 'devices',
        target_ids: [regOnline.device_id],
        fail_if_offline: true,
      }),
    });

    const polled = await agentLongPollPromise;
    expect(polled.res.status).toBe(200);
    expect(polled.body.data.long_poll_ms).toBeGreaterThan(0);
    expect(polled.body.data.commands).toHaveLength(1);
    const task = polled.body.data.commands[0]!;

    await reqJson(app, '/api/agent/result', {
      method: 'POST',
      headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        result_id: task.result_id,
        execution_id: task.execution_id,
        device_id: regOnline.device_id,
        status: 'completed',
        exit_code: 0,
        output: 'fast\n',
      }),
    });

    const clientResp = await clientWaitPromise;
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(clientResp.res.status).toBe(201);
    expect(clientResp.body.data.status).toBe('completed');
    expect(clientResp.body.data.execution_history[0]?.device_results[0]?.output).toBe('fast\n');
  });

});
