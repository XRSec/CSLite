import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import { buildConfig } from '../src/config';
import { createNodeSqliteDriver } from '../src/db/node-sqlite';
import { DownloadLimiter } from '../src/lib/download-limiter';
import {
  buildAliyunOssAuthorization,
  buildAwsS3V4Headers,
} from '../src/lib/oss-providers';
import { pruneOldReleaseVersions } from '../src/lib/release-download';
import { createMemoryReleaseStore } from '../src/lib/release-storage';
import { buildCosAuthorization, createCosPresignedUrl } from '../src/lib/tencent-cos-demo';
import { registerTestCleanup, reqJson, trackDriver } from './helpers';

registerTestCleanup();

describe('Release R2 Download, Rate Limiting & Tencent COS Demo', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requires valid API key, populates R2 on miss, serves from R2 on hit, and enforces download limits', async () => {
    const driver = await createNodeSqliteDriver(':memory:');
    trackDriver(driver);
    const config = buildConfig(
      {
        CSLITE_ADMIN_USERNAME: 'admin',
        CSLITE_ADMIN_PASSWORD: 'admin',
        CSLITE_AGENT_VERSION: 'v1.3.0',
        CSLITE_DOWNLOAD_KEY_HOURLY_LIMIT: '2',
        CSLITE_DOWNLOAD_GLOBAL_DAILY_LIMIT: '10',
      },
      'node',
    );
    const releaseStore = createMemoryReleaseStore();
    const app = createApp(driver, config, { releaseStore });

    // 1. Unauthenticated request must fail with 401
    const unauthRes = await app.request('/api/agent/download/v1.3.0/cslite-agent-linux-armv7');
    expect(unauthRes.status).toBe(401);

    // Login & create API key
    const loginRes = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const token = loginRes.body.data.session_token;

    const keyRes = await reqJson<{ api_key: string }>(app, '/api/auth/key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'dl-test-key' }),
    });
    const apiKey = keyRes.body.data.api_key;

    // 2. Reject invalid version / asset path traversal
    const badRes = await app.request('/api/agent/download/v1.3.0/..passwd', {
      headers: { 'X-API-Key': apiKey },
    });
    expect(badRes.status).toBe(400);

    // 3. Mock upstream GitHub Release binary on first miss
    const fakeBin = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(fakeBin, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      }),
    );

    const missRes = await app.request('/api/agent/download/latest/cslite-agent-linux-armv7', {
      headers: { 'X-API-Key': apiKey },
    });
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get('x-cache')).toBe('MISS');
    expect(missRes.headers.get('x-sha256')).toMatch(/^[0-9a-f]{64}$/);
    expect(new Uint8Array(await missRes.arrayBuffer())).toEqual(fakeBin);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://github.com/XRSec/Cslite/releases/download/v1.3.0/cslite-agent-linux-armv7',
    );
    expect(releaseStore.keys()).toEqual(['releases/v1.3.0/cslite-agent-linux-armv7']);

    // 4. Second request must hit R2 without calling upstream fetch again
    const hitRes = await app.request('/api/agent/download/v1.3.0/cslite-agent-linux-armv7', {
      headers: { 'X-API-Key': apiKey },
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get('x-cache')).toBe('HIT');
    expect(new Uint8Array(await hitRes.arrayBuffer())).toEqual(fakeBin);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 5. Third request within the hour exceeds perKeyHourly=2 -> 429
    const limitedRes = await app.request('/api/agent/download/v1.3.0/cslite-agent-linux-armv7', {
      headers: { 'X-API-Key': apiKey },
    });
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('enforces global daily cap in DownloadLimiter', () => {
    const limiter = new DownloadLimiter();
    const cfg = { perKeyHourly: 10, globalDaily: 2 };
    const now = Date.parse('2026-11-30T10:00:00.000Z');

    expect(limiter.checkAndConsume('k1', cfg, now).allowed).toBe(true);
    expect(limiter.checkAndConsume('k2', cfg, now + 1000).allowed).toBe(true);
    const blocked = limiter.checkAndConsume('k3', cfg, now + 2000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe('global_daily_limit');

    // Resets on next UTC day
    const nextDay = Date.parse('2026-12-01T00:00:01.000Z');
    expect(limiter.checkAndConsume('k3', cfg, nextDay).allowed).toBe(true);
  });

  it('generates valid Tencent Cloud COS V5 Authorization and presigned URLs', async () => {
    const auth = await buildCosAuthorization({
      secretId: 'AKIDtest123',
      secretKey: 'SecretKeyTest456',
      method: 'GET',
      pathname: '/releases/v1.3.0/cslite-agent-linux-armv7',
      headers: { host: 'cslite-1250000000.cos.ap-guangzhou.myqcloud.com' },
      nowSeconds: 1700000000,
      ttlSeconds: 60,
    });
    expect(auth).toContain('q-sign-algorithm=sha1');
    expect(auth).toContain('q-ak=AKIDtest123');
    expect(auth).toContain('q-sign-time=1700000000;1700000060');
    expect(auth).toMatch(/q-signature=[0-9a-f]{40}$/);

    const url = await createCosPresignedUrl(
      {
        bucket: 'cslite-1250000000',
        region: 'ap-guangzhou',
        secretId: 'AKIDtest123',
        secretKey: 'SecretKeyTest456',
      },
      'releases/v1.3.0/cslite-agent-linux-armv7',
      60,
    );
    expect(url).toMatch(
      /^https:\/\/cslite-1250000000\.cos\.ap-guangzhou\.myqcloud\.com\/releases\/v1\.3\.0\/cslite-agent-linux-armv7\?q-sign-algorithm=sha1/,
    );
  });

  it('syncs missing GitHub release assets to R2 via GET /api/agent/releases/sync', async () => {
    const driver = await createNodeSqliteDriver(':memory:');
    trackDriver(driver);
    const config = buildConfig(
      {
        CSLITE_ADMIN_USERNAME: 'admin',
        CSLITE_ADMIN_PASSWORD: 'admin',
      },
      'node',
    );
    const releaseStore = createMemoryReleaseStore();
    await releaseStore.put('releases/v1.3.0/SHA256SUMS.txt', new Uint8Array([1, 2, 3]), {
      contentType: 'text/plain',
    });
    const app = createApp(driver, config, { releaseStore });

    const loginRes = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const token = loginRes.body.data.session_token;
    const keyRes = await reqJson<{ api_key: string }>(app, '/api/auth/key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ci-sync-key' }),
    });
    const apiKey = keyRes.body.data.api_key;

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.3.0',
            assets: [
              { name: 'SHA256SUMS.txt' },
              { name: 'cslite-agent-linux-armv7' },
              { name: 'unrelated-file.zip' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), { status: 200 });
    });

    const res = await reqJson<{
      version: string;
      total: number;
      synced: string[];
      skipped: string[];
      failed: Array<{ asset: string; error: string }>;
    }>(app, '/api/agent/releases/sync?version=v1.3.0', {
      headers: { 'X-API-Key': apiKey },
    });

    expect(res.res.status).toBe(200);
    expect(res.body.data).toEqual({
      version: 'v1.3.0',
      total: 2,
      synced: ['cslite-agent-linux-armv7'],
      skipped: ['SHA256SUMS.txt'],
      failed: [],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(releaseStore.keys()).toContain('releases/v1.3.0/cslite-agent-linux-armv7');
  });

  it('generates Aliyun OSS and AWS S3 V4 signatures and persists masked release_storage settings', async () => {
    const ossAuth = await buildAliyunOssAuthorization({
      accessKeyId: 'LTAI5tTestKey',
      accessKeySecret: 'TestSecretValue',
      method: 'PUT',
      bucket: 'cslite-releases',
      objectKey: 'releases/v1.3.0/cslite-agent-linux-armv7',
      date: 'Mon, 30 Nov 2026 12:00:00 GMT',
      contentType: 'application/octet-stream',
      ossHeaders: { 'x-oss-meta-sha256': 'abcd1234' },
    });
    expect(ossAuth).toMatch(/^OSS LTAI5tTestKey:[A-Za-z0-9+/=]+$/);

    const s3Hdrs = await buildAwsS3V4Headers({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'cn-east-1',
      method: 'GET',
      host: 'cslite.s3.bitiful.net',
      canonicalUri: '/releases/v1.3.0/cslite-agent-linux-armv7',
      payloadHash: 'UNSIGNED-PAYLOAD',
      now: new Date('2026-11-30T12:00:00.000Z'),
    });
    expect(s3Hdrs.Authorization).toContain(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261130/cn-east-1/s3/aws4_request',
    );
    expect(s3Hdrs.Authorization).toMatch(/Signature=[0-9a-f]{64}$/);

    // Persist and verify release_storage settings masking & secret preservation
    const driver = await createNodeSqliteDriver(':memory:');
    trackDriver(driver);
    const config = buildConfig(
      { CSLITE_ADMIN_USERNAME: 'admin', CSLITE_ADMIN_PASSWORD: 'admin' },
      'node',
    );
    const app = createApp(driver, config);

    const loginRes = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const token = loginRes.body.data.session_token;

    const saveRes = await reqJson<{
      release_storage: {
        provider: string;
        bucket: string;
        secret_key_configured: boolean;
        secret_key?: string;
      };
    }>(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        release_storage: {
          provider: 's3',
          bucket: 'cslite-bin',
          region: 'cn-east-1',
          endpoint: 's3.bitiful.net',
          scheme: 'http',
          access_key: 'ak_bitiful',
          secret_key: 'sk_super_secret',
          path_style: true,
        },
      }),
    });
    expect(saveRes.res.status).toBe(200);
    expect(saveRes.body.data.release_storage.provider).toBe('s3');
    expect(saveRes.body.data.release_storage.secret_key_configured).toBe(true);
    expect(saveRes.body.data.release_storage.secret_key).toBeUndefined();

    // Update endpoint without re-sending secret_key -> must preserve existing secret_key
    const updateRes = await reqJson<{
      release_storage: {
        endpoint: string;
        secret_key_configured: boolean;
        max_versions: number;
        rate_limit_key_hourly: number;
        rate_limit_global_daily: number;
      };
    }>(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        release_storage: {
          provider: 's3',
          endpoint: 's3.custom.local',
          max_versions: 3,
          rate_limit_key_hourly: 25,
          rate_limit_global_daily: 1200,
        },
      }),
    });
    expect(updateRes.res.status).toBe(200);
    expect(updateRes.body.data.release_storage.endpoint).toBe('s3.custom.local');
    expect(updateRes.body.data.release_storage.secret_key_configured).toBe(true);
    expect(updateRes.body.data.release_storage.max_versions).toBe(3);
    expect(updateRes.body.data.release_storage.rate_limit_key_hourly).toBe(25);
    expect(updateRes.body.data.release_storage.rate_limit_global_daily).toBe(1200);
  });

  it('prunes older release versions beyond max_versions', async () => {
    const store = createMemoryReleaseStore();
    const bin = new Uint8Array([1, 2, 3]);
    await store.put('releases/v1.1.0/cslite-agent-linux-amd64', bin);
    await store.put('releases/v1.2.0/cslite-agent-linux-amd64', bin);
    await store.put('releases/v1.3.0/cslite-agent-linux-amd64', bin);
    await store.put('releases/v1.3.1/cslite-agent-linux-amd64', bin);

    const pruned = await pruneOldReleaseVersions(store, 2);
    expect(pruned.deleted_versions).toEqual(['v1.2.0', 'v1.1.0']);
    expect(pruned.deleted_keys).toBe(2);
    expect(store.keys().sort()).toEqual([
      'releases/v1.3.0/cslite-agent-linux-amd64',
      'releases/v1.3.1/cslite-agent-linux-amd64',
    ]);
  });

  it('returns 302 presigned COS redirect when direct_redirect is enabled on tencent_cos', async () => {
    const driver = await createNodeSqliteDriver(':memory:');
    trackDriver(driver);
    const config = buildConfig(
      {
        CSLITE_ADMIN_USERNAME: 'admin',
        CSLITE_ADMIN_PASSWORD: 'admin',
        CSLITE_AGENT_VERSION: 'v1.3.0',
      },
      'node',
    );
    const app = createApp(driver, config);

    const loginRes = await reqJson<{ session_token: string }>(app, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    const token = loginRes.body.data.session_token;
    const keyRes = await reqJson<{ api_key: string }>(app, '/api/auth/key', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'cos-302-key' }),
    });
    const apiKey = keyRes.body.data.api_key;

    await reqJson(app, '/api/system/settings', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        release_storage: {
          provider: 'tencent_cos',
          bucket: 'cslite-1250000000',
          region: 'ap-guangzhou',
          scheme: 'auto',
          access_key: 'AKIDtest123',
          secret_key: 'SecretKeyTest456',
          direct_redirect: true,
        },
      }),
    });

    // Mock HEAD -> 200 OK (object already in COS)
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 200 }));

    // 1. HTTP request -> 302 Location uses http://
    const dlHttp = await app.request(
      'http://cs-origin.xrsec.fun/api/agent/download/v1.3.0/cslite-agent-linux-armv7-notls',
      { headers: { 'X-API-Key': apiKey } },
    );
    expect(dlHttp.status).toBe(302);
    expect(dlHttp.headers.get('x-cache')).toBe('HIT');
    expect(dlHttp.headers.get('location')).toMatch(
      /^http:\/\/cslite-1250000000\.cos\.ap-guangzhou\.myqcloud\.com\/releases\/v1\.3\.0\/cslite-agent-linux-armv7-notls\?q-sign-algorithm=sha1/,
    );

    // 2. HTTPS request -> 302 Location uses https://
    const dlHttps = await app.request(
      'https://cs.xrsec.fun/api/agent/download/v1.3.0/cslite-agent-linux-armv7-notls',
      { headers: { 'X-API-Key': apiKey } },
    );
    expect(dlHttps.status).toBe(302);
    expect(dlHttps.headers.get('location')).toMatch(
      /^https:\/\/cslite-1250000000\.cos\.ap-guangzhou\.myqcloud\.com\/releases\/v1\.3\.0\/cslite-agent-linux-armv7-notls\?q-sign-algorithm=sha1/,
    );
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('redirects web HTTP requests when CSLITE_FORCE_WEB_HTTPS=true while keeping agent paths plain HTTP', async () => {
    const driver = await createNodeSqliteDriver(':memory:');
    trackDriver(driver);
    const config = buildConfig(
      {
        CSLITE_ADMIN_USERNAME: 'admin',
        CSLITE_ADMIN_PASSWORD: 'admin',
        PUBLIC_BASE_URL: 'https://cs.xrsec.fun',
        CSLITE_FORCE_WEB_HTTPS: 'true',
      },
      'node',
    );
    const app = createApp(driver, config);

    // Web UI path on plain HTTP -> 301 redirect to HTTPS
    const webRes = await app.request('http://cs.xrsec.fun/settings');
    expect(webRes.status).toBe(301);
    expect(webRes.headers.get('location')).toBe('https://cs.xrsec.fun/settings');

    // Agent install script on plain HTTP -> stays 200 OK with http:// server baked in
    const instRes = await app.request('http://cs-origin.xrsec.fun/i');
    expect(instRes.status).toBe(200);
    const instText = await instRes.text();
    expect(instText).toContain('DEFAULT_SERVER="http://cs.xrsec.fun"');

    // Agent API path on plain HTTP -> not redirected (401 auth check, not 301)
    const agentRes = await app.request('http://cs-origin.xrsec.fun/api/agent/download/v1.3.0/cslite-agent-linux-armv7-notls');
    expect(agentRes.status).toBe(401);
  });
});
