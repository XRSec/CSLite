import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ErrorCode } from '../../shared/types';
import { registerTestCleanup, reqJson, setupTestApp } from './helpers';

const execFileAsync = promisify(execFile);

registerTestCleanup();

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('Agent Scripts & Rust Version Consistency', () => {
  it('keeps agent/VERSION, agent-rs/Cargo.toml, and cslite-agent-lite.sh versions aligned and shell syntax valid', () => {
    const versionFile = fs.readFileSync(path.join(rootDir, 'agent/VERSION'), 'utf8').trim();
    const cargoToml = fs.readFileSync(path.join(rootDir, 'agent-rs/Cargo.toml'), 'utf8');
    const liteSh = fs.readFileSync(path.join(rootDir, 'agent/openwrt/cslite-agent-lite.sh'), 'utf8');

    const cargoVer = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    expect(cargoVer).toBe(versionFile.replace(/^v/, ''));
    expect(liteSh).toContain(`VERSION="${versionFile}"`);

    for (const rel of [
      'agent/openwrt/cslite-agent-lite.sh',
      'agent/scripts/install.sh',
      'agent/scripts/upgrade.sh',
      'agent/openwrt/cslite-agent.init',
      'agent/openwrt/build-ipk.sh',
    ]) {
      execFileSync('sh', ['-n', path.join(rootDir, rel)], { stdio: 'pipe' });
    }
  });

  it('runs cslite-agent-lite.sh --once end-to-end against local Hono HTTP server', async () => {
    const { app } = await setupTestApp();
    const server = createServer(async (req, res) => {
      try {
        const chunks: Buffer[] = [];
        for await (const ch of req) chunks.push(ch as Buffer);
        const body = Buffer.concat(chunks);
        const url = `http://127.0.0.1${req.url || '/'}`;
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string') headers.set(k, v);
          else if (Array.isArray(v)) headers.set(k, v.join(', '));
        }
        const hRes = await app.fetch(
          new Request(url, {
            method: req.method,
            headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
          }),
        );
        res.statusCode = hRes.status;
        hRes.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(Buffer.from(await hRes.arrayBuffer()));
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cslite-lite-e2e-'));
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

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
          body: JSON.stringify({ name: 'lite-sh-e2e' }),
        })
      ).body.data.api_key;

      const litePath = path.join(rootDir, 'agent/openwrt/cslite-agent-lite.sh');
      await execFileAsync(
        'sh',
        [
          litePath,
          'run',
          '--once',
          '--server',
          baseUrl,
          '--key',
          apiKey,
          '--name',
          'lite-node-1',
        ],
        {
          env: { ...process.env, CSLITE_CONFIG_DIR: tmpDir },
          timeout: 15_000,
        },
      );

      const devList = await reqJson<{ devices: Array<{ id: string; name: string; status: string }> }>(
        app,
        '/api/devices',
        { headers: { Authorization: `Bearer ${adminToken}` } },
      );
      expect(devList.body.code).toBe(ErrorCode.OK);
      const dev = devList.body.data.devices.find((d) => d.name === 'lite-node-1');
      expect(dev).toBeDefined();
      expect(dev?.status).toBe('online');

      // Queue an immediate command and verify second --once executes & reports it
      const cmdRes = await reqJson<{ id: string }>(app, '/api/commands', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'lite-echo',
          type: 'immediate',
          content: 'printf "hello-lite-ok"',
          target_type: 'devices',
          target_ids: [dev!.id],
        }),
      });
      expect(cmdRes.res.status).toBe(201);

      await execFileAsync('sh', [litePath, 'run', '--once', '--server', baseUrl, '--key', apiKey], {
        env: { ...process.env, CSLITE_CONFIG_DIR: tmpDir },
        timeout: 15_000,
      });

      const results = await reqJson<{
        executions: Array<{ status: string; device_results: Array<{ output: string; exit_code: number }> }>;
      }>(app, `/api/commands/${cmdRes.body.data.id}/results`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      expect(results.body.data.executions[0]?.status).toBe('completed');
      expect(results.body.data.executions[0]?.device_results[0]?.output).toBe('hello-lite-ok');
      expect(results.body.data.executions[0]?.device_results[0]?.exit_code).toBe(0);
    } finally {
      server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('install.sh falls back cleanly when `id` is missing and system dirs are skipped/overridden', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cslite-inst-recovery-'));
    const binMockDir = path.join(tmpDir, 'bin');
    const cfgDir = path.join(tmpDir, 'cfg');
    const instDir = path.join(tmpDir, 'inst');
    fs.mkdirSync(binMockDir, { recursive: true });
    // Symlink essential POSIX tools WITHOUT `id` to simulate stripped macOS Recovery
    for (const tool of ['sh', 'uname', 'mkdir', 'chmod', 'mv', 'rm', 'cp', 'cat', 'sed', 'awk', 'grep', 'tr', 'printf', 'curl', 'dirname', 'basename', 'date', 'head', 'tail']) {
      for (const dir of ['/bin', '/usr/bin']) {
        const src = path.join(dir, tool);
        if (fs.existsSync(src)) {
          fs.symlinkSync(src, path.join(binMockDir, tool));
          break;
        }
      }
    }
    try {
      const installSh = path.join(rootDir, 'agent/scripts/install.sh');
      await execFileAsync(
        'sh',
        [
          installSh,
          '--lite',
          '--server',
          'http://127.0.0.1:1',
          '--key',
          'ak_dev_test_recovery',
          '--bin-url',
          path.join(rootDir, 'agent/openwrt/cslite-agent-lite.sh'),
        ],
        {
          env: {
            PATH: binMockDir,
            HOME: '/nonexistent-readonly-home',
            TMPDIR: tmpDir,
            CSLITE_LOCAL_DIR: path.join(rootDir, 'agent'),
            CSLITE_INSTALL_DIR: instDir,
            CSLITE_CONFIG_DIR: cfgDir,
            CSLITE_SKIP_SERVICE_EXEC: '1',
            CSLITE_NON_INTERACTIVE: '1',
          },
          timeout: 10_000,
        },
      );
      expect(fs.existsSync(path.join(instDir, 'cslite-agent-lite'))).toBe(true);
      expect(fs.existsSync(path.join(cfgDir, 'config.env'))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('upgrade.sh hands off full-binary upgrade to cslite-daemon via CSLITE_UPGRADE_FILE when managed by daemon', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cslite-upg-daemon-'));
    const instDir = path.join(tmpDir, 'bin');
    const cfgDir = path.join(tmpDir, 'cfg');
    const upgFile = path.join(cfgDir, 'upgrade.env');
    fs.mkdirSync(instDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    const mockAgent = path.join(instDir, 'cslite-agent');
    fs.writeFileSync(mockAgent, '#!/bin/sh\necho "cslite-agent v1.2.3 (rust, linux/amd64, tls)"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(cfgDir, 'config.env'), 'CSLITE_SERVER=https://cs.example.com\n');

    try {
      const upgradeSh = path.join(rootDir, 'agent/scripts/upgrade.sh');
      const { stdout } = await execFileAsync(
        'sh',
        [
          upgradeSh,
          '--version',
          'v1.3.0',
          '--auto',
          '--sha256-map',
          'cslite-agent-linux-armv7=1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd,cslite-agent-linux-amd64=23698631e598ee110ccc152e22a0f6ed144cc74c86013debe4519929c1b927d0',
        ],
        {
          env: {
            ...process.env,
            CSLITE_INSTALL_DIR: instDir,
            CSLITE_CONFIG_DIR: cfgDir,
            CSLITE_MANAGED_BY_DAEMON: '1',
            CSLITE_UPGRADE_FILE: upgFile,
            CSLITE_UPGRADE_OS: 'linux',
            CSLITE_UPGRADE_ARCH: 'armv7',
          },
          timeout: 10_000,
        },
      );
      expect(stdout).toContain('Queued agent upgrade via cslite-daemon');
      const kv = Object.fromEntries(
        fs
          .readFileSync(upgFile, 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const idx = line.indexOf('=');
            return [line.slice(0, idx), line.slice(idx + 1)];
          }),
      );
      expect(kv.VERSION).toBe('v1.3.0');
      expect(kv.TARGET).toBe('agent');
      expect(kv.AUTO).toBe('true');
      expect(kv.SHA256).toBe('1fc865dac37c99efa7054a7ec089a38c394bf85beee2e96873ca8faf84967cdd');
      expect(kv.URL).toBe('https://github.com/XRSec/Cslite/releases/download/v1.3.0/cslite-agent-linux-armv7');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
