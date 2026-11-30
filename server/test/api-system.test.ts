import { describe, expect, it, vi } from 'vitest';
import { UI_CSS_NAME, UI_JS_NAME } from '../src/ui-bundle';
import { buildConfig } from '../src/config';
import { buildMysqlDsnFromEnv, normalizeMysqlDsn, resolveMysqlDsn } from '../src/db/mysql';
import { nextCronAfter } from '../src/lib/cron';
import { extractCookieValue, registerTestCleanup, reqJson, setupTestApp } from './helpers';

registerTestCleanup();

describe("Cslite API — System Settings, Timezone, Retention & DB", () => {
  it('supports PUBLIC_BASE_URL behind Tencent CDN for CSRF and install commands', async () => {
    const { app, config } = await setupTestApp({
      PUBLIC_BASE_URL: 'https://ctrl.example.com/',
    });
    expect(config.publicBaseUrl).toBe('https://ctrl.example.com');

    const fallbackConfig = buildConfig(
      { CSLITE_PUBLIC_BASE_URL: 'https://alt.example.com///' },
      'scf',
    );
    expect(fallbackConfig.publicBaseUrl).toBe('https://alt.example.com');

    const loginRes = await reqJson<{ session_token: string }>(
      app,
      'https://1300000000-test.ap-nanjing.tencentscf.com/api/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Host: '1300000000-test.ap-nanjing.tencentscf.com',
          Origin: 'https://ctrl.example.com',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      },
    );
    expect(loginRes.res.status).toBe(200);
    const cookieToken = extractCookieValue(loginRes.res.headers.get('set-cookie'));
    expect(cookieToken).toBeTruthy();

    // Cookie-authenticated POST /api/devices succeeds when CDN forwards SCF Host but browser sends PUBLIC_BASE_URL Origin
    const createRes = await reqJson<{
      id: string;
      api_key: string;
      install_command: string;
      install_commands: Record<string, string>;
    }>(app, 'http://1300000000-test.ap-nanjing.tencentscf.com/api/devices', {
      method: 'POST',
      headers: {
        Cookie: `cslite_session=${cookieToken}`,
        Host: '1300000000-test.ap-nanjing.tencentscf.com',
        Origin: 'https://ctrl.example.com',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'cdn-edge-node', platform: 'linux' }),
    });
    expect(createRes.res.status).toBe(201);
    expect(createRes.body.data.api_key).toMatch(/^ak_dev_[0-9a-f]{40}$/);
    expect(createRes.body.data.install_command).toBe(
      `curl -fsSL https://ctrl.example.com/i | sh -s -- ${createRes.body.data.api_key} ${createRes.body.data.id}`,
    );
    expect(createRes.body.data.install_commands.windows).toBe(
      `$k="${createRes.body.data.api_key}";$d="${createRes.body.data.id}";irm https://ctrl.example.com/i.ps1|iex`,
    );
    expect(createRes.body.data.install_commands.android).toBe(
      `curl -fsSL https://ctrl.example.com/ia | sh -s -- ${createRes.body.data.api_key} ${createRes.body.data.id}`,
    );
    expect(createRes.body.data.install_command).not.toContain('tencentscf.com');
    for (const cmd of Object.values(createRes.body.data.install_commands)) {
      expect(cmd).toContain('https://ctrl.example.com');
      expect(cmd).not.toContain('tencentscf.com');
    }

    for (const shortRoute of ['/i', '/i.ps1', '/ia']) {
      const sRes = await app.request(`http://1300000000-test.ap-nanjing.tencentscf.com${shortRoute}`, {
        headers: { Host: '1300000000-test.ap-nanjing.tencentscf.com' },
      });
      expect(sRes.status).toBe(200);
      expect(sRes.headers.get('cache-control')).toBe('no-store');
      const txt = await sRes.text();
      expect(txt).toContain('https://ctrl.example.com');
      expect(txt).not.toContain('__CSLITE_DEFAULT_SERVER__');
      expect(txt).not.toContain('tencentscf.com');
    }

    // Wrong Origin still fails CSRF check with 403
    const evilOriginRes = await reqJson(
      app,
      'http://1300000000-test.ap-nanjing.tencentscf.com/api/devices',
      {
        method: 'POST',
        headers: {
          Cookie: `cslite_session=${cookieToken}`,
          Host: '1300000000-test.ap-nanjing.tencentscf.com',
          Origin: 'https://evil.example.com',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'evil-node', platform: 'linux' }),
      },
    );
    expect(evilOriginRes.res.status).toBe(403);
  });

  it('resolves standard MYSQL_* env vars, Go-style DSNs, and serverless MySQL pool SSL options', async () => {
    expect(
      buildMysqlDsnFromEnv({
        MYSQL_HOST: 'cdb-123.mysql.tencentcdb.com',
        MYSQL_USER: 'cslite',
        MYSQL_PASSWORD: 'p@ss:word/1?2',
        MYSQL_DATABASE: 'cslite_db',
      }),
    ).toBe('mysql://cslite:p%40ss%3Aword%2F1%3F2@cdb-123.mysql.tencentcdb.com:3306/cslite_db');

    expect(
      resolveMysqlDsn({
        MYSQL_HOST: 'mysql.example.com',
        MYSQL_PORT: '3307',
        MYSQL_USER: 'cslite_user',
        MYSQL_PASSWORD: 'secret',
        MYSQL_DATABASE: 'cslite',
      }),
    ).toBe('mysql://cslite_user:secret@mysql.example.com:3307/cslite');

    expect(
      resolveMysqlDsn({
        CSLITE_DB_DRIVER: 'sqlite',
        MYSQL_HOST: 'mysql.example.com',
        MYSQL_USER: 'cslite_user',
        MYSQL_DATABASE: 'cslite',
      }),
    ).toBeNull();

    expect(
      normalizeMysqlDsn(
        'cslite:p@ss:word@tcp(10.0.0.8:3306)/cslite?charset=utf8mb4,utf8&parseTime=True&loc=Local&tls=true',
      ),
    ).toBe('mysql://cslite:p%40ss%3Aword@10.0.0.8:3306/cslite?charset=utf8mb4');

    expect(
      resolveMysqlDsn({
        CSLITE_DB_DSN: 'root:secret@tcp(127.0.0.1:3306)/cslite?parseTime=True&loc=Local',
      }),
    ).toBe('mysql://root:secret@127.0.0.1:3306/cslite');

    const capturedConfigs: Array<Record<string, unknown>> = [];
    const mockPool = {
      query: vi.fn(async () => [[], []]),
      getConnection: vi.fn(),
      end: vi.fn(async () => {}),
    };
    vi.doMock('mysql2/promise', () => ({
      createPool: vi.fn((opts: Record<string, unknown>) => {
        capturedConfigs.push(opts);
        return mockPool;
      }),
    }));

    const prevSsl = process.env.MYSQL_SSL;
    try {
      const { createMysqlDriver } = await import('../src/db/mysql');

      delete process.env.MYSQL_SSL;
      const d1 = await createMysqlDriver('mysql://user:pass@localhost:3306/cslite');
      await d1.close?.();

      process.env.MYSQL_SSL = 'true';
      const d2 = await createMysqlDriver('user:pass@tcp(localhost:3306)/cslite?parseTime=True&loc=Local');
      await d2.close?.();

      expect(capturedConfigs[0]).toMatchObject({
        uri: 'mysql://user:pass@localhost:3306/cslite',
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        connectTimeout: 5000,
        timezone: 'Z',
      });
      expect('ssl' in capturedConfigs[0]!).toBe(false);

      expect(capturedConfigs[1]).toMatchObject({
        uri: 'mysql://user:pass@localhost:3306/cslite',
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        connectTimeout: 5000,
        timezone: 'Z',
        ssl: { rejectUnauthorized: false },
      });
    } finally {
      if (prevSsl === undefined) {
        delete process.env.MYSQL_SSL;
      } else {
        process.env.MYSQL_SSL = prevSsl;
      }
      vi.doUnmock('mysql2/promise');
    }
  });


  it('supports server timezone configuration (env + system_settings), DST-safe nextCronAfter, and timezone-aware cron scheduling', async () => {
    // 1. Direct nextCronAfter DST & IANA timezone unit verification
    // Asia/Shanghai (UTC+8): 09:00 CST = 01:00 UTC
    expect(nextCronAfter('0 9 * * *', new Date('2026-06-01T00:30:00.000Z'), 'Asia/Shanghai')).toBe(
      '2026-06-01T01:00:00.000Z',
    );
    expect(nextCronAfter('0 9 * * *', new Date('2026-06-01T01:00:00.000Z'), 'Asia/Shanghai')).toBe(
      '2026-06-02T01:00:00.000Z',
    );

    // America/New_York spring forward (2026-03-08 02:00 EST -> 03:00 EDT):
    // 00:00 on 2026-03-08 must NOT be skipped when stepping from 2026-03-07
    expect(
      nextCronAfter('0 0 * * *', new Date('2026-03-07T06:00:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-08T05:00:00.000Z');
    // 03:00 EDT after 01:30 EST on spring-forward day -> 07:00Z
    expect(
      nextCronAfter('0 3 * * *', new Date('2026-03-08T06:30:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-08T07:00:00.000Z');
    // Non-existent 02:30 on 2026-03-08 advances cleanly to 2026-03-09 02:30 EDT (06:30Z)
    expect(
      nextCronAfter('30 2 * * *', new Date('2026-03-08T06:30:00.000Z'), 'America/New_York'),
    ).toBe('2026-03-09T06:30:00.000Z');
    // America/New_York fall back (2026-11-01): 00:00 EDT -> 04:00Z
    expect(
      nextCronAfter('0 0 * * *', new Date('2026-10-31T05:00:00.000Z'), 'America/New_York'),
    ).toBe('2026-11-01T04:00:00.000Z');
    // Invalid timezone falls back cleanly to UTC
    expect(nextCronAfter('0 9 * * *', new Date('2026-06-01T00:30:00.000Z'), 'Invalid/Zone')).toBe(
      '2026-06-01T09:00:00.000Z',
    );

    // 2. TZ / CSLITE_TIMEZONE env resolution & PUT/PATCH /api/system/settings overrides
    const { app, driver } = await setupTestApp({ TZ: 'Asia/Tokyo' });

    const sysInitial = await reqJson<{
      timezone: string;
      timezone_source?: string;
      env_timezone?: string | null;
      log_retention_days?: number;
      log_retention_source?: string;
    }>(app, '/api/system/info');
    expect(sysInitial.res.status).toBe(200);
    expect(sysInitial.body.data).toMatchObject({
      timezone: 'Asia/Tokyo',
      timezone_source: 'env',
      env_timezone: 'Asia/Tokyo',
      log_retention_days: 30,
      log_retention_source: 'default',
      env_log_retention_days: null,
    });

    const adminToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      })
    ).body.data.session_token;

    // Non-admin receives 403 on PUT /api/system/settings
    await reqJson(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'viewer', password: 'Password123!', role: 0 }),
    });
    const viewerToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'viewer', password: 'Password123!' }),
      })
    ).body.data.session_token;

    const nonAdminSet = await reqJson(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${viewerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: 'Asia/Shanghai' }),
    });
    expect(nonAdminSet.res.status).toBe(403);

    // Empty body or invalid timezone returns 400
    const emptySet = await reqJson(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(emptySet.res.status).toBe(400);

    const invalidTzSet = await reqJson(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: 'Mars/Olympus' }),
    });
    expect(invalidTzSet.res.status).toBe(400);

    // Set timezone to Asia/Shanghai via PUT
    const setShanghai = await reqJson<{
      timezone: string;
      timezone_source?: string;
      env_timezone?: string | null;
    }>(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: 'Asia/Shanghai' }),
    });
    expect(setShanghai.res.status).toBe(200);
    expect(setShanghai.body.data).toMatchObject({
      timezone: 'Asia/Shanghai',
      timezone_source: 'setting',
      env_timezone: 'Asia/Tokyo',
    });

    // Cron command schedules in Asia/Shanghai (UTC+8)
    const apiKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'tz-key' }),
      })
    ).body.data.api_key;
    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'shanghai-node', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    const beforeCmd = new Date();
    const cronRes = await reqJson<{ id: string; next_run: string | null }>(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'shanghai-daily',
        type: 'cron',
        schedule: '0 9 * * *',
        content: 'uptime',
        target_type: 'devices',
        target_ids: [reg.device_id],
      }),
    });
    const afterCmd = new Date();
    expect(cronRes.res.status).toBe(201);
    const expectedLow = nextCronAfter('0 9 * * *', beforeCmd, 'Asia/Shanghai');
    const expectedHigh = nextCronAfter('0 9 * * *', afterCmd, 'Asia/Shanghai');
    expect([expectedLow, expectedHigh]).toContain(cronRes.body.data.next_run);
    // 09:00 Asia/Shanghai is always 01:00 UTC
    expect(cronRes.body.data.next_run).toMatch(/T01:00:00\.000Z$/);

    // Pause -> backdate -> resume recomputes next_run in Asia/Shanghai
    await reqJson(app, `/api/commands/${cronRes.body.data.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'pause' }),
    });
    await driver.run('UPDATE commands SET next_run_at = ? WHERE id = ?', [
      new Date(Date.now() - 60_000).toISOString(),
      cronRes.body.data.id,
    ]);
    await reqJson(app, `/api/commands/${cronRes.body.data.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'resume' }),
    });
    const resumedCmd = await driver.get<{ next_run_at: string | null }>(
      'SELECT next_run_at FROM commands WHERE id = ?',
      [cronRes.body.data.id],
    );
    expect(resumedCmd?.next_run_at).toMatch(/T01:00:00\.000Z$/);

    // Reset timezone back to env via PATCH timezone: null
    const resetTz = await reqJson<{ timezone: string; timezone_source?: string }>(
      app,
      '/api/system/settings',
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ timezone: null }),
      },
    );
    expect(resetTz.res.status).toBe(200);
    expect(resetTz.body.data).toMatchObject({
      timezone: 'Asia/Tokyo',
      timezone_source: 'env',
    });
  });

  it('supports configurable log retention days and manual POST /api/system/cleanup pruning while preserving cron definitions and recent logs', async () => {
    const { app, driver } = await setupTestApp({ CSLITE_LOG_RETENTION_DAYS: '14' });

    const sysEnvOnly = await reqJson<{
      log_retention_days?: number;
      log_retention_source?: string;
      env_log_retention_days?: number | null;
    }>(app, '/api/system/info');
    expect(sysEnvOnly.body.data).toMatchObject({
      log_retention_days: 14,
      log_retention_source: 'env',
      env_log_retention_days: 14,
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
        body: JSON.stringify({ name: 'cleanup-key' }),
      })
    ).body.data.api_key;

    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'cleanup-node', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    // Invalid log_retention_days -> 400
    for (const badVal of [-1, 3651, 1.5, 'abc']) {
      const badRes = await reqJson(app, '/api/system/settings', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ log_retention_days: badVal }),
      });
      expect(badRes.res.status).toBe(400);
    }

    // Setting log_retention_days=0 disables automatic cleanup -> manual cleanup without retention_days returns 400
    const disableRes = await reqJson<{ log_retention_days?: number; log_retention_source?: string }>(
      app,
      '/api/system/settings',
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ log_retention_days: 0 }),
      },
    );
    expect(disableRes.res.status).toBe(200);
    expect(disableRes.body.data).toMatchObject({
      log_retention_days: 0,
      log_retention_source: 'setting',
    });

    const disabledCleanup = await reqJson(app, '/api/system/cleanup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(disabledCleanup.res.status).toBe(400);

    // Update retention to 7 days (custom setting must override env CSLITE_LOG_RETENTION_DAYS=14)
    const set7Res = await reqJson<{
      log_retention_days?: number;
      log_retention_source?: string;
      env_log_retention_days?: number | null;
    }>(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ log_retention_days: 7 }),
    });
    expect(set7Res.res.status).toBe(200);
    expect(set7Res.body.data).toMatchObject({
      log_retention_days: 7,
      log_retention_source: 'setting',
      env_log_retention_days: 14,
    });

    // Seed old (30 days ago) and recent rows across tables + a cron command
    const oldIso = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const recentIso = new Date(Date.now() - 3600_000).toISOString();

    await driver.batch([
      // Old non-cron completed command + execution + result + target
      {
        sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, status, next_run_at, created_by, created_at, updated_at) VALUES ('cmd_old_imm', 'old-imm', 'immediate', '', 'echo old', 'devices', '[]', 60, '', 'completed', NULL, 1, ?, ?)",
        params: [oldIso, oldIso],
      },
      {
        sql: "INSERT INTO command_targets (command_id, target_type, target_id) VALUES ('cmd_old_imm', 'devices', ?)",
        params: [reg.device_id],
      },
      {
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES ('exec_old_imm', 'cmd_old_imm', 'completed', NULL, ?, ?, ?)",
        params: [oldIso, oldIso, oldIso],
      },
      {
        sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, completed_at, created_at, updated_at) VALUES ('res_old_imm', 'exec_old_imm', 'cmd_old_imm', ?, 'completed', 0, 'old out', ?, ?, ?)",
        params: [reg.device_id, oldIso, oldIso, oldIso],
      },
      // Old cron command (must stay!) + old cron execution/result (must be pruned!)
      {
        sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, status, next_run_at, created_by, created_at, updated_at) VALUES ('cmd_old_cron', 'old-cron', 'cron', '0 * * * *', 'uptime', 'devices', '[]', 60, '', 'pending', ?, 1, ?, ?)",
        params: [recentIso, oldIso, oldIso],
      },
      {
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES ('exec_old_cron', 'cmd_old_cron', 'completed', ?, ?, ?, ?)",
        params: [oldIso, oldIso, oldIso, oldIso],
      },
      {
        sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, completed_at, created_at, updated_at) VALUES ('res_old_cron', 'exec_old_cron', 'cmd_old_cron', ?, 'completed', 0, 'cron out', ?, ?, ?)",
        params: [reg.device_id, oldIso, oldIso, oldIso],
      },
      // Recent non-cron completed command + execution + result (must stay!)
      {
        sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, status, next_run_at, created_by, created_at, updated_at) VALUES ('cmd_recent_imm', 'recent-imm', 'immediate', '', 'echo new', 'devices', '[]', 60, '', 'completed', NULL, 1, ?, ?)",
        params: [recentIso, recentIso],
      },
      {
        sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES ('exec_recent_imm', 'cmd_recent_imm', 'completed', NULL, ?, ?, ?)",
        params: [recentIso, recentIso, recentIso],
      },
      {
        sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, completed_at, created_at, updated_at) VALUES ('res_recent_imm', 'exec_recent_imm', 'cmd_recent_imm', ?, 'completed', 0, 'new out', ?, ?, ?)",
        params: [reg.device_id, recentIso, recentIso, recentIso],
      },
      // Old & recent device_logs
      {
        sql: "INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES ('dlog_old', ?, 'heartbeat', ?, 'old log', NULL)",
        params: [reg.device_id, oldIso],
      },
      {
        sql: "INSERT INTO device_logs (id, device_id, type, timestamp, message, metadata_json) VALUES ('dlog_new', ?, 'heartbeat', ?, 'new log', NULL)",
        params: [reg.device_id, recentIso],
      },
      // Old & recent audit_logs
      {
        sql: "INSERT INTO audit_logs (id, user_id, username, action, target_id, ip, detail, timestamp) VALUES ('alog_old', 1, 'admin', 'old_action', '', '', NULL, ?)",
        params: [oldIso],
      },
      {
        sql: "INSERT INTO audit_logs (id, user_id, username, action, target_id, ip, detail, timestamp) VALUES ('alog_new', 1, 'admin', 'new_action', '', '', NULL, ?)",
        params: [recentIso],
      },
      // Expired session
      {
        sql: "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('sess_expired', 1, 'expired_hash_123', ?, ?)",
        params: [oldIso, oldIso],
      },
    ]);

    const cleanupRes = await reqJson<{
      retention_days: number;
      cutoff_at: string;
      ran_at: string;
      deleted: {
        execution_results: number;
        executions: number;
        commands: number;
        device_logs: number;
        audit_logs: number;
        sessions: number;
      };
    }>(app, '/api/system/cleanup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(cleanupRes.res.status).toBe(200);
    expect(cleanupRes.body.data.retention_days).toBe(7);
    expect(cleanupRes.body.data.deleted).toEqual({
      execution_results: 2,
      executions: 2,
      commands: 1,
      device_logs: 1,
      audit_logs: 1,
      sessions: 1,
    });

    // Cron command definition and recent rows remain intact; old non-cron command & target removed
    const oldImmCmd = await driver.get('SELECT id FROM commands WHERE id = ?', ['cmd_old_imm']);
    const oldImmTarget = await driver.get('SELECT command_id FROM command_targets WHERE command_id = ?', [
      'cmd_old_imm',
    ]);
    const oldCronCmd = await driver.get('SELECT id FROM commands WHERE id = ?', ['cmd_old_cron']);
    const recentImmCmd = await driver.get('SELECT id FROM commands WHERE id = ?', ['cmd_recent_imm']);
    const recentRes = await driver.get('SELECT id FROM execution_results WHERE id = ?', [
      'res_recent_imm',
    ]);
    const recentDlog = await driver.get('SELECT id FROM device_logs WHERE id = ?', ['dlog_new']);
    const recentAlog = await driver.get('SELECT id FROM audit_logs WHERE id = ?', ['alog_new']);

    expect(oldImmCmd).toBeNull();
    expect(oldImmTarget).toBeNull();
    expect(oldCronCmd).not.toBeNull();
    expect(recentImmCmd).not.toBeNull();
    expect(recentRes).not.toBeNull();
    expect(recentDlog).not.toBeNull();
    expect(recentAlog).not.toBeNull();

    // GET /api/system/info reports last_cleanup_at and resets retention back to env when null
    const infoAfter = await reqJson<{ last_cleanup_at?: string | null }>(app, '/api/system/info');
    expect(infoAfter.body.data.last_cleanup_at).toBe(cleanupRes.body.data.ran_at);

    const resetRet = await reqJson<{ log_retention_days?: number; log_retention_source?: string }>(
      app,
      '/api/system/settings',
      {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ log_retention_days: null }),
      },
    );
    expect(resetRet.res.status).toBe(200);
    expect(resetRet.body.data).toMatchObject({
      log_retention_days: 14,
      log_retention_source: 'env',
    });
  });


  it('supports DB overrides over env vars for heartbeat_interval, poll_interval, and allow_registration', async () => {
    const { app } = await setupTestApp({
      CSLITE_HEARTBEAT_INTERVAL: '300',
      CSLITE_POLL_INTERVAL: '15',
      CSLITE_ALLOW_REGISTRATION: 'true',
    });
    const login = await reqJson(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const cookie = extractCookieValue(login.res.headers.get('set-cookie'));

    const before = await reqJson<{
      heartbeat_interval: number;
      heartbeat_interval_source: string;
      env_heartbeat_interval: number | null;
      poll_interval: number;
      poll_interval_source: string;
      env_poll_interval: number | null;
      allow_registration: boolean;
      allow_registration_source: string;
      env_allow_registration: boolean | null;
      github_token_configured: boolean;
      github_token_source: string;
      env_github_token_configured: boolean;
    }>(app, '/api/system/info');
    expect(before.body.data.heartbeat_interval).toBe(300);
    expect(before.body.data.heartbeat_interval_source).toBe('env');
    expect(before.body.data.env_heartbeat_interval).toBe(300);
    expect(before.body.data.poll_interval).toBe(15);
    expect(before.body.data.poll_interval_source).toBe('env');
    expect(before.body.data.env_poll_interval).toBe(15);
    expect(before.body.data.allow_registration).toBe(true);
    expect(before.body.data.allow_registration_source).toBe('env');
    expect(before.body.data.env_allow_registration).toBe(true);
    expect(before.body.data.github_token_configured).toBe(false);
    expect(before.body.data.github_token_source).toBe('default');
    expect(before.body.data.env_github_token_configured).toBe(false);

    const updated = await reqJson<{
      heartbeat_interval: number;
      heartbeat_interval_source: string;
      env_heartbeat_interval: number | null;
      poll_interval: number;
      poll_interval_source: string;
      env_poll_interval: number | null;
      allow_registration: boolean;
      allow_registration_source: string;
      env_allow_registration: boolean | null;
      auto_upgrade: boolean;
      auto_upgrade_source: string;
      github_token_configured: boolean;
      github_token_source: string;
      agent_version: string;
    }>(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        heartbeat_interval: 60,
        poll_interval: 5,
        allow_registration: false,
        auto_upgrade: false,
        github_token: 'ghp_test_token_123',
      }),
    });
    expect(updated.res.status).toBe(200);
    expect(updated.body.data.heartbeat_interval).toBe(60);
    expect(updated.body.data.heartbeat_interval_source).toBe('setting');
    expect(updated.body.data.env_heartbeat_interval).toBe(300);
    expect(updated.body.data.poll_interval).toBe(5);
    expect(updated.body.data.poll_interval_source).toBe('setting');
    expect(updated.body.data.env_poll_interval).toBe(15);
    expect(updated.body.data.allow_registration).toBe(false);
    expect(updated.body.data.allow_registration_source).toBe('setting');
    expect(updated.body.data.auto_upgrade).toBe(false);
    expect(updated.body.data.auto_upgrade_source).toBe('setting');
    expect(updated.body.data.github_token_configured).toBe(true);
    expect(updated.body.data.github_token_source).toBe('setting');
    expect(JSON.stringify(updated.body.data)).not.toContain('ghp_test_token_123');
    expect(updated.body.data.agent_version).toMatch(/^v\d+\.\d+\.\d+$/);

    const keyRes = await reqJson<{ api_key: string }>(app, '/api/auth/key', {
      method: 'POST',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'test-mcp' }),
    });
    const blockedReg = await reqJson(app, '/api/agent/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': keyRes.body.data.api_key },
      body: JSON.stringify({ name: 'blocked-node', platform: 'linux', version: 'v1.2.2' }),
    });
    expect(blockedReg.res.status).toBe(403);

    const reset = await reqJson<{
      heartbeat_interval: number;
      heartbeat_interval_source: string;
      poll_interval: number;
      poll_interval_source: string;
      allow_registration: boolean;
      allow_registration_source: string;
      auto_upgrade: boolean;
      auto_upgrade_source: string;
      github_token_configured: boolean;
      github_token_source: string;
    }>(app, '/api/system/settings', {
      method: 'PATCH',
      headers: { Cookie: `cslite_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        heartbeat_interval: null,
        poll_interval: null,
        allow_registration: null,
        auto_upgrade: null,
        github_token: null,
      }),
    });
    expect(reset.res.status).toBe(200);
    expect(reset.body.data.heartbeat_interval).toBe(300);
    expect(reset.body.data.heartbeat_interval_source).toBe('env');
    expect(reset.body.data.poll_interval).toBe(15);
    expect(reset.body.data.poll_interval_source).toBe('env');
    expect(reset.body.data.allow_registration).toBe(true);
    expect(reset.body.data.allow_registration_source).toBe('env');
    expect(reset.body.data.auto_upgrade).toBe(true);
    expect(reset.body.data.auto_upgrade_source).toBe('default');
    expect(reset.body.data.github_token_configured).toBe(false);
    expect(reset.body.data.github_token_source).toBe('default');
  });

  it('serves UI shell with ETag/304 and immutable hashed JS/CSS assets', async () => {
    const { app } = await setupTestApp();

    const first = await app.request('/');
    expect(first.status).toBe(200);
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(first.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate, no-transform');
    const html = await first.text();
    expect(html).toContain(`/assets/${UI_CSS_NAME}`);
    expect(html).toContain(`/assets/${UI_JS_NAME}`);

    const conditionalRoot = await app.request('/', {
      headers: { 'If-None-Match': etag! },
    });
    expect(conditionalRoot.status).toBe(304);
    expect(conditionalRoot.headers.get('etag')).toBe(etag);
    expect(conditionalRoot.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate, no-transform');
    expect(await conditionalRoot.text()).toBe('');

    const conditionalSpa = await app.request('/devices', {
      headers: { 'If-None-Match': etag!.replace(/^W\//, '') },
    });
    expect(conditionalSpa.status).toBe(304);

    const mismatched = await app.request('/index.html', {
      headers: { 'If-None-Match': '"stale-etag"' },
    });
    expect(mismatched.status).toBe(200);
    expect(mismatched.headers.get('etag')).toBe(etag);

    const jsRes = await app.request(`/assets/${UI_JS_NAME}`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-type')).toContain('application/javascript');
    expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable, no-transform');
    const jsEtag = jsRes.headers.get('etag');
    expect(jsEtag).toBeTruthy();

    const js304 = await app.request(`/assets/${UI_JS_NAME}`, {
      headers: { 'If-None-Match': jsEtag! },
    });
    expect(js304.status).toBe(304);

    const cssRes = await app.request(`/assets/${UI_CSS_NAME}`);
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-type')).toContain('text/css');
    expect(cssRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable, no-transform');

    const missAsset = await app.request('/assets/app.stale1234.js');
    expect(missAsset.status).toBe(404);
    expect(missAsset.headers.get('cache-control')).toBe('no-store');
  });
});
