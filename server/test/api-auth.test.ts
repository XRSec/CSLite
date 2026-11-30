import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import type { SqlDriver } from '../src/db/driver';
import { extractCookieValue, registerTestCleanup, reqJson, setupTestApp, type Envelope } from './helpers';

registerTestCleanup();

describe("Cslite API — Auth, RBAC & Origin Guard", () => {
  it('keeps GET /health zero-DB and serves UI HTML at GET /', async () => {
    const { app, driver } = await setupTestApp();

    const healthRes = await app.request('/health');
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as Envelope<{ status: string; runtime: string }>;
    expect(health.code).toBe(20000);
    expect(health.data.status).toBe('ok');

    // Verify ensureMigrated was NOT triggered by /health
    const tables = await driver.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'",
    );
    expect(tables).toHaveLength(0);

    const uiRes = await app.request('/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get('content-type')).toContain('text/html');
    const html = await uiRes.text();
    expect(html).toContain('CSLite');

    // Now /api/system/info triggers migration & admin seed
    const sys = await reqJson<{ db_dialect: string; runtime: string; allow_registration: boolean }>(
      app,
      '/api/system/info',
    );
    expect(sys.res.status).toBe(200);
    expect(sys.body.data.db_dialect).toBe('sqlite');
    expect(sys.body.data.allow_registration).toBe(true);
  });

  it('enforces PBKDF2 100k, consistent cookie Secure flags on login/logout, CSRF guard, password change, and API keys', async () => {
    const { app, driver } = await setupTestApp();

    // Bad credentials -> 401
    const badLogin = await reqJson(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong' }),
    });
    expect(badLogin.res.status).toBe(401);
    expect(badLogin.body.code).toBe(40001);

    // HTTPS login via x-forwarded-proto sets Secure cookie
    const httpsLogin = await reqJson<{ user: { id: number; username: string; role: number }; session_token: string }>(
      app,
      'http://cslite.test/api/auth/login',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-forwarded-proto': 'https',
        },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      },
    );
    expect(httpsLogin.res.status).toBe(200);
    const loginSetCookie = httpsLogin.res.headers.get('set-cookie') || '';
    expect(loginSetCookie).toContain('cslite_session=');
    expect(loginSetCookie).toContain('HttpOnly');
    expect(loginSetCookie).toContain('SameSite=Lax');
    expect(loginSetCookie).toContain('Path=/');
    expect(loginSetCookie).toContain('Secure');

    const adminRow = await driver.get<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE username = 'admin'",
    );
    expect(adminRow?.password_hash.startsWith('pbkdf2$100000$')).toBe(true);

    const token = extractCookieValue(loginSetCookie);
    expect(token).toBe(httpsLogin.body.data.session_token);

    // Logout over HTTPS also includes identical Secure flag
    const httpsLogout = await reqJson(app, 'http://cslite.test/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `cslite_session=${token}`,
        Origin: 'http://cslite.test',
        'x-forwarded-proto': 'https',
      },
    });
    expect(httpsLogout.res.status).toBe(200);
    const logoutSetCookie = httpsLogout.res.headers.get('set-cookie') || '';
    expect(logoutSetCookie).toContain('cslite_session=;');
    expect(logoutSetCookie).toContain('HttpOnly');
    expect(logoutSetCookie).toContain('SameSite=Lax');
    expect(logoutSetCookie).toContain('Path=/');
    expect(logoutSetCookie).toContain('Secure');

    // Old session revoked after logout
    const afterLogoutMe = await reqJson(app, '/api/auth/me', {
      headers: { Cookie: `cslite_session=${token}` },
    });
    expect(afterLogoutMe.res.status).toBe(401);

    // HTTP login does NOT set Secure; HTTP logout matches
    const httpLogin = await reqJson<{ session_token: string }>(
      app,
      'http://cslite.test/api/auth/login',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'admin' }),
      },
    );
    const httpCookie = httpLogin.res.headers.get('set-cookie') || '';
    expect(httpCookie).not.toContain('Secure');
    const httpToken = extractCookieValue(httpCookie);

    // CSRF guard checks for cookie-authenticated mutations
    const csrfCrossOrigin = await reqJson(app, 'http://cslite.test/api/devices', {
      method: 'POST',
      headers: {
        Cookie: `cslite_session=${httpToken}`,
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'x', platform: 'linux' }),
    });
    expect(csrfCrossOrigin.res.status).toBe(403);

    const csrfNoJsonNoOrigin = await reqJson(app, 'http://cslite.test/api/devices', {
      method: 'POST',
      headers: {
        Cookie: `cslite_session=${httpToken}`,
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify({ name: 'x', platform: 'linux' }),
    });
    expect(csrfNoJsonNoOrigin.res.status).toBe(403);

    // Bearer skips CSRF guard
    const bearerMe = await reqJson<{ username: string }>(app, '/api/auth/me', {
      headers: { Authorization: `Bearer ${httpToken}` },
    });
    expect(bearerMe.res.status).toBe(200);
    expect(bearerMe.body.data.username).toBe('admin');

    // Password change invalidates wrong old password, accepts valid change
    const badPwd = await reqJson(app, '/api/auth/password', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${httpToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ old_password: 'nope', new_password: 'NewPass123!' }),
    });
    expect(badPwd.res.status).toBe(401);

    const okPwd = await reqJson(app, '/api/auth/password', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${httpToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ old_password: 'admin', new_password: 'NewPass123!' }),
    });
    expect(okPwd.res.status).toBe(200);

    const oldPwdLogin = await reqJson(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    expect(oldPwdLogin.res.status).toBe(401);

    const newPwdLogin = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'NewPass123!' }),
    });
    expect(newPwdLogin.res.status).toBe(200);
    const freshToken = newPwdLogin.body.data.session_token;

    // API Key create, list, use, revoke
    const keyRes = await reqJson<{ id: string; api_key: string; key_prefix: string }>(
      app,
      '/api/auth/key',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${freshToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ name: 'ci-key' }),
      },
    );
    expect(keyRes.res.status).toBe(201);
    expect(keyRes.body.data.api_key.startsWith('ak_live_')).toBe(true);

    const listKeys = await reqJson<{ total: number; keys: Array<{ id: string; api_key?: string; key_prefix: string }> }>(
      app,
      '/api/auth/key',
      { headers: { Authorization: `Bearer ${freshToken}` } },
    );
    expect(listKeys.body.data.total).toBe(1);
    expect(listKeys.body.data.keys[0]?.api_key).toBeUndefined();
    expect(listKeys.body.data.keys[0]?.key_prefix.startsWith('ak_live_')).toBe(true);

    // X-API-Key works for API access and skips CSRF
    const apiKeyMe = await reqJson<{ username: string }>(app, '/api/auth/me', {
      headers: { 'X-API-Key': keyRes.body.data.api_key },
    });
    expect(apiKeyMe.res.status).toBe(200);

    // Revoke API key
    const delKey = await reqJson(app, `/api/auth/key/${keyRes.body.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${freshToken}` },
    });
    expect(delKey.res.status).toBe(200);

    const revokedUse = await reqJson(app, '/api/auth/me', {
      headers: { 'X-API-Key': keyRes.body.data.api_key },
    });
    expect(revokedUse.res.status).toBe(401);

    // HTTP logout has NO Secure flag
    const httpLogout = await reqJson(app, 'http://cslite.test/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `cslite_session=${httpToken}`,
        'Content-Type': 'application/json',
      },
    });
    expect(httpLogout.res.status).toBe(200);
    expect(httpLogout.res.headers.get('set-cookie')).not.toContain('Secure');
  });

  it('enforces RBAC & IDOR protection across users, devices, groups, commands, and logs', async () => {
    const { app } = await setupTestApp();

    const adminLogin = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const adminToken = adminLogin.body.data.session_token;

    // Self-delete blocked (409), missing user (404)
    const selfDel = await reqJson(app, '/api/auth/user/1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(selfDel.res.status).toBe(409);

    const missingDel = await reqJson(app, '/api/auth/user/9999', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(missingDel.res.status).toBe(404);

    // Create User A and User B
    const userARes = await reqJson<{ id: number }>(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'Password123', role: 0 }),
    });
    expect(userARes.res.status).toBe(201);

    const dupUser = await reqJson(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'Password123', role: 0 }),
    });
    expect(dupUser.res.status).toBe(409);
    expect(dupUser.body.code).toBe(40009);

    const userBRes = await reqJson<{ id: number }>(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password: 'Password123', role: 0 }),
    });
    expect(userBRes.res.status).toBe(201);

    const aliceToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'Password123' }),
      })
    ).body.data.session_token;

    const bobToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'Password123' }),
      })
    ).body.data.session_token;

    // Non-admin cannot access user admin endpoints or audit logs
    expect((await reqJson(app, '/api/auth/user', { headers: { Authorization: `Bearer ${aliceToken}` } })).res.status).toBe(403);
    expect((await reqJson(app, '/api/logs/user', { headers: { Authorization: `Bearer ${aliceToken}` } })).res.status).toBe(403);

    // Alice creates group, device, and command
    const aliceGroup = (
      await reqJson<{ id: string }>(app, '/api/groups', {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'alice-grp', description: 'prod' }),
      })
    ).body.data;

    const aliceDev = (
      await reqJson<{ id: string }>(app, '/api/devices', {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'alice-box', platform: 'linux', group_id: aliceGroup.id }),
      })
    ).body.data;

    const aliceCmd = (
      await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${aliceToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'whoami',
          type: 'immediate',
          content: 'id',
          target_type: 'devices',
          target_ids: [aliceDev.id],
        }),
      })
    ).body.data;

    const aliceDetail = await reqJson<{
      execution_history: Array<{ device_results?: Array<{ result_id?: string }> }>;
    }>(app, `/api/commands/${aliceCmd.id}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    const aliceResultId = aliceDetail.body.data.execution_history[0]!.device_results![0]!.result_id!;

    // Bob cannot read/modify/delete Alice's resources
    expect((await reqJson(app, `/api/devices/${aliceDev.id}`, { headers: { Authorization: `Bearer ${bobToken}` } })).res.status).toBe(403);
    expect((await reqJson(app, `/api/devices/status?id=${aliceDev.id}`, { headers: { Authorization: `Bearer ${bobToken}` } })).res.status).toBe(403);
    expect((await reqJson(app, `/api/devices/${aliceDev.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'pwn' }),
    })).res.status).toBe(403);
    expect((await reqJson(app, `/api/devices/${aliceDev.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bobToken}` },
    })).res.status).toBe(403);
    expect((await reqJson(app, '/api/devices/batch-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [aliceDev.id] }),
    })).res.status).toBe(403);

    expect((await reqJson(app, `/api/groups/${aliceGroup.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'hijack' }),
    })).res.status).toBe(403);
    expect((await reqJson(app, `/api/groups/${aliceGroup.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bobToken}` },
    })).res.status).toBe(403);

    expect((await reqJson(app, '/api/commands', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'evil',
        type: 'immediate',
        content: 'rm -rf /',
        target_type: 'devices',
        target_ids: [aliceDev.id],
      }),
    })).res.status).toBe(403);
    expect((await reqJson(app, `/api/commands/${aliceCmd.id}`, { headers: { Authorization: `Bearer ${bobToken}` } })).res.status).toBe(403);
    expect((await reqJson(app, `/api/commands/${aliceCmd.id}/results`, { headers: { Authorization: `Bearer ${bobToken}` } })).res.status).toBe(403);
    expect((await reqJson(app, `/api/commands/${aliceCmd.id}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${bobToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' }),
    })).res.status).toBe(403);

    const bobDownload = await app.request(`/api/logs/download/${aliceResultId}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobDownload.status).toBe(403);

    // Bob's device/command/log lists do NOT leak Alice's items
    const bobDevs = await reqJson<{ total: number }>(app, '/api/devices', {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobDevs.body.data.total).toBe(0);

    const bobLogs = await reqJson<{ total: number }>(app, '/api/logs/command', {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    expect(bobLogs.body.data.total).toBe(0);

    // Admin can delete User B
    const delBob = await reqJson(app, `/api/auth/user/${userBRes.body.data.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delBob.res.status).toBe(200);
  });


  it('preserves API keys, device ownership, and admin seed invariants across admin replacement', async () => {
    const { app, driver, config } = await setupTestApp();

    // 1. Admin A logs in, creates an API key, and registers a device
    const adminALogin = await reqJson<{
      user: { id: number; username: string; role: number };
      session_token: string;
    }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    expect(adminALogin.res.status).toBe(200);
    const adminAId = adminALogin.body.data.user.id;
    const adminAToken = adminALogin.body.data.session_token;

    const keyARes = await reqJson<{ id: string; api_key: string }>(app, '/api/auth/key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'admin-a-probe-key' }),
    });
    expect(keyARes.res.status).toBe(201);
    const keyAId = keyARes.body.data.id;
    const keyA = keyARes.body.data.api_key;

    const reg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': keyA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'prod-node-1', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    // 2. Admin A creates Admin B (role: 1) and Admin B logs in
    const adminBCreate = await reqJson<{ id: number; username: string; role: number }>(
      app,
      '/api/auth/user',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminAToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin2', password: 'Password123!', role: 1 }),
      },
    );
    expect(adminBCreate.res.status).toBe(201);
    const adminBId = adminBCreate.body.data.id;

    const adminBLogin = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin2', password: 'Password123!' }),
    });
    expect(adminBLogin.res.status).toBe(200);
    const adminBToken = adminBLogin.body.data.session_token;

    // Admin B immediately sees Admin A's probe key with owner_username === 'admin'
    const keysBeforeDelete = await reqJson<{
      total: number;
      keys: Array<{ id: string; user_id?: number; owner_username?: string }>;
    }>(app, '/api/auth/key', {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(keysBeforeDelete.res.status).toBe(200);
    expect(keysBeforeDelete.body.data.total).toBeGreaterThanOrEqual(1);
    expect(keysBeforeDelete.body.data.keys[0]).toMatchObject({
      id: keyAId,
      user_id: adminAId,
      owner_username: 'admin',
    });

    // 3. Admin B deletes Admin A
    const delAdminA = await reqJson(app, `/api/auth/user/${adminAId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(delAdminA.res.status).toBe(200);

    // Admin B still sees the API key, now transferred to adminB
    const keysAfterDelete = await reqJson<{
      total: number;
      keys: Array<{ id: string; user_id?: number; owner_username?: string }>;
    }>(app, '/api/auth/key', {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(keysAfterDelete.res.status).toBe(200);
    expect(keysAfterDelete.body.data.total).toBe(1);
    expect(keysAfterDelete.body.data.keys[0]).toMatchObject({
      id: keyAId,
      user_id: adminBId,
      owner_username: 'admin2',
    });

    // Old API key from Admin A still authenticates agent heartbeat & poll with 200
    const hbAfter = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': keyA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: reg.agent_id }),
    });
    expect(hbAfter.res.status).toBe(200);

    const pollAfter = await reqJson<{ commands: unknown[] }>(app, '/api/agent/commands', {
      method: 'POST',
      headers: { 'X-API-Key': keyA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: reg.agent_id, limit: 5 }),
    });
    expect(pollAfter.res.status).toBe(200);

    // Device owner_id transferred to Admin B
    const devAfter = await reqJson<{ owner_id: number }>(app, `/api/devices/${reg.device_id}`, {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(devAfter.res.status).toBe(200);
    expect(devAfter.body.data.owner_id).toBe(adminBId);

    // 4. Deleting the last remaining admin fails with 409
    const delLastAdmin = await reqJson(app, `/api/auth/user/${adminBId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(delLastAdmin.res.status).toBe(409);
    expect(delLastAdmin.body.message).toBe('Cannot delete the last admin');

    // 5. Simulate cold-start ensureMigrated on a fresh Hono app sharing the same DB
    const coldStartDriver: SqlDriver = {
      dialect: driver.dialect,
      all: (sql, params) => driver.all(sql, params),
      get: (sql, params) => driver.get(sql, params),
      run: (sql, params) => driver.run(sql, params),
      batch: (stmts) => driver.batch(stmts),
    };
    const coldStartApp = createApp(coldStartDriver, config);

    const usersAfterRestart = await reqJson<{
      total: number;
      users: Array<{ id: number; username: string; role: number }>;
    }>(coldStartApp, '/api/auth/user', {
      headers: { Authorization: `Bearer ${adminBToken}` },
    });
    expect(usersAfterRestart.res.status).toBe(200);
    expect(usersAfterRestart.body.data.total).toBe(1);
    expect(usersAfterRestart.body.data.users.map((u) => u.username)).toEqual(['admin2']);
  });

  it('revokes personal API keys and transfers devices when deleting a non-admin user', async () => {
    const { app } = await setupTestApp();

    const adminLogin = await reqJson<{
      user: { id: number };
      session_token: string;
    }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const adminId = adminLogin.body.data.user.id;
    const adminToken = adminLogin.body.data.session_token;

    const memberRes = await reqJson<{ id: number }>(app, '/api/auth/user', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'member1', password: 'Password123!', role: 0 }),
    });
    expect(memberRes.res.status).toBe(201);
    const memberId = memberRes.body.data.id;

    const memberToken = (
      await reqJson<{ session_token: string }>(app, '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'member1', password: 'Password123!' }),
      })
    ).body.data.session_token;

    const memberKey = (
      await reqJson<{ api_key: string }>(app, '/api/auth/key', {
        method: 'POST',
        headers: { Authorization: `Bearer ${memberToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'member-personal-key' }),
      })
    ).body.data.api_key;

    const memberReg = (
      await reqJson<{ agent_id: string; device_id: string }>(app, '/api/agent/register', {
        method: 'POST',
        headers: { 'X-API-Key': memberKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'member-node', platform: 'linux', version: '4.0.0' }),
      })
    ).body.data;

    // Delete non-admin user
    const delMember = await reqJson(app, `/api/auth/user/${memberId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delMember.res.status).toBe(200);

    // Member's personal API key is revoked (401)
    const revokedMe = await reqJson(app, '/api/auth/me', {
      headers: { 'X-API-Key': memberKey },
    });
    expect(revokedMe.res.status).toBe(401);

    const revokedHb = await reqJson(app, '/api/agent/heartbeat', {
      method: 'POST',
      headers: { 'X-API-Key': memberKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: memberReg.agent_id }),
    });
    expect(revokedHb.res.status).toBe(401);

    // Member's device is transferred to acting admin (not orphaned)
    const transferredDev = await reqJson<{ owner_id: number }>(
      app,
      `/api/devices/${memberReg.device_id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(transferredDev.res.status).toBe(200);
    expect(transferredDev.body.data.owner_id).toBe(adminId);
  });


  it('enforces origin-secret guard and security/cache headers', async () => {
    const secret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const { app, driver } = await setupTestApp({
      CSLITE_ORIGIN_SECRET: secret,
    });

    // Missing or wrong secret is rejected with 403 and zero-byte body BEFORE migration
    for (const target of ['/', '/health', '/api/system/info']) {
      const noHdr = await app.request(target);
      expect(noHdr.status).toBe(403);
      expect(await noHdr.text()).toBe('');

      const badHdr = await app.request(target, {
        headers: { 'X-CSLite-Origin-Secret': 'wrong-secret' },
      });
      expect(badHdr.status).toBe(403);
      expect(await badHdr.text()).toBe('');
    }

    const tablesBefore = await driver.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'users'",
    );
    expect(tablesBefore).toHaveLength(0);

    // Matching origin secret passes through and emits Referrer-Policy + scoped Cache-Control headers
    const okUi = await app.request('/', {
      headers: { 'X-CSLite-Origin-Secret': secret },
    });
    expect(okUi.status).toBe(200);
    expect(okUi.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(okUi.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate, no-transform');

    const okApi = await app.request('/api/system/info', {
      headers: { 'X-CSLite-Origin-Secret': secret },
    });
    expect(okApi.status).toBe(200);
    expect(okApi.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(okApi.headers.get('cache-control')).toBe('no-store');
  });

});
