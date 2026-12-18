import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../../server/src/app';
import { buildConfig } from '../../server/src/config';
import type { SqlDriver } from '../../server/src/db/driver';
import { createNodeSqliteDriver } from '../../server/src/db/node-sqlite';
import { CsliteClient } from '../src/client';
import { loadRemoteCredentials } from '../src/index';
import { createMcpServer, MCP_TOOLS } from '../src/server';

const driversToClose: SqlDriver[] = [];

afterEach(async () => {
  while (driversToClose.length > 0) {
    const d = driversToClose.pop()!;
    await d.close?.();
  }
});

async function setupServerWithKeys() {
  const driver = await createNodeSqliteDriver(':memory:');
  driversToClose.push(driver);
  const config = buildConfig(
    {
      CSLITE_ADMIN_USERNAME: 'admin',
      CSLITE_ADMIN_PASSWORD: 'admin',
      CSLITE_HEARTBEAT_INTERVAL: '60',
      CSLITE_POLL_INTERVAL: '10',
    },
    'node',
  );
  const app = createApp(driver, config);

  const loginRes = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin' }),
  });
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookie = /cslite_session=([^;]+)/.exec(setCookie)?.[1] || '';

  // Create a device (which also creates a device-scoped key)
  const devRes = await app.request('/api/devices', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `cslite_session=${cookie}`,
    },
    body: JSON.stringify({ name: 'colab-gpu', platform: 'linux', arch: 'amd64' }),
  });
  const devBody = (await devRes.json()) as {
    data: { id: string; api_key: string };
  };
  const deviceId = devBody.data.id;
  const deviceApiKey = devBody.data.api_key;

  // Create an unbound management API key for MCP
  const keyRes = await app.request('/api/auth/key', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `cslite_session=${cookie}`,
    },
    body: JSON.stringify({ name: 'mcp-controller' }),
  });
  const keyBody = (await keyRes.json()) as { data: { api_key: string } };
  const mgmtApiKey = keyBody.data.api_key;

  // Agent register + heartbeat to mark device online
  const regRes = await app.request('/api/agent/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      api_key: deviceApiKey,
      device_id: deviceId,
      name: 'colab-gpu',
      platform: 'linux',
      arch: 'amd64',
      version: 'v1.2.1',
      hostname: 'colab-runtime',
      os_version: 'Ubuntu 22.04',
    }),
  });
  const regBody = (await regRes.json()) as { data: { agent_id: string } };
  const agentId = regBody.data.agent_id;

  await app.request('/api/agent/heartbeat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': deviceApiKey,
    },
    body: JSON.stringify({
      agent_id: agentId,
      metrics: {
        cpu_usage: 12.5,
        memory_used: 2048,
        memory_total: 12288,
        memory_percent: 16.7,
        disk_usage: 25.0,
        network_in: 100,
        network_out: 50,
      },
    }),
  });

  const appFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const pathAndQuery = url.replace(/^https?:\/\/[^/]+/, '');
    return app.request(pathAndQuery, init as RequestInit);
  };

  return { app, deviceId, agentId, deviceApiKey, mgmtApiKey, appFetch };
}

describe('cslite-mcp', () => {
  it('handles MCP JSON-RPC initialize, ping, tools/list, and unknown methods', async () => {
    const client = new CsliteClient({
      baseUrl: 'https://cslite.test',
      apiKey: 'ak_dummy',
      fetchFn: async () => new Response('{}', { status: 200 }),
    });
    const mcp = createMcpServer(client);

    const init = await mcp.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result).toMatchObject({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'cslite-mcp' },
    });

    const notif = await mcp.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notif).toBeNull();

    const ping = await mcp.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});

    const list = await mcp.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect((list?.result as { tools: typeof MCP_TOOLS }).tools).toHaveLength(MCP_TOOLS.length);

    const unknown = await mcp.handleRequest({ jsonrpc: '2.0', id: 4, method: 'unknown/method' });
    expect(unknown?.error?.code).toBe(-32601);
  });

  it('rejects device-scoped API keys and executes full本机->cslite->colab command flow with unbound key', async () => {
    const { app, deviceId, agentId, deviceApiKey, mgmtApiKey, appFetch } = await setupServerWithKeys();

    // Device-scoped API key must be blocked from management endpoints
    const scopedClient = new CsliteClient({
      baseUrl: 'https://cslite.test',
      apiKey: deviceApiKey,
      fetchFn: appFetch,
    });
    const scopedMcp = createMcpServer(scopedClient);
    const denied = await scopedMcp.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'cslite_list_devices', arguments: {} },
    });
    expect((denied?.result as { isError: boolean }).isError).toBe(true);

    // Unbound management API key succeeds end-to-end
    const mgmtClient = new CsliteClient({
      baseUrl: 'https://cslite.test',
      apiKey: mgmtApiKey,
      fetchFn: appFetch,
    });
    const mcp = createMcpServer(mgmtClient);

    const listRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'cslite_list_devices', arguments: { status: 'online' } },
    });
    const listPayload = JSON.parse(
      (listRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { devices: Array<{ id: string; name: string }> };
    expect(listPayload.devices.some((d) => d.id === deviceId && d.name === 'colab-gpu')).toBe(true);

    const devRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'cslite_get_device', arguments: { device_id: deviceId } },
    });
    const devPayload = JSON.parse(
      (devRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { id: string; metrics: { cpu_usage: number } };
    expect(devPayload.id).toBe(deviceId);
    expect(devPayload.metrics.cpu_usage).toBe(12.5);

    // Dispatch async command (wait: false), have Colab agent poll & report, then inspect via cslite_get_command
    const runRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'cslite_run_command',
        arguments: {
          target_ids: [deviceId],
          content: 'nvidia-smi --query-gpu=name --format=csv,noheader',
          wait: false,
        },
      },
    });
    const runPayload = JSON.parse(
      (runRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { command_id: string; waited: boolean };
    expect(runPayload.waited).toBe(false);
    expect(runPayload.command_id).toMatch(/^cmd_/);

    // Simulate Colab agent polling and returning output
    const pollRes = await app.request(`/api/agent/commands?agent_id=${encodeURIComponent(agentId)}`, {
      headers: { 'X-API-Key': deviceApiKey },
    });
    const pollBody = (await pollRes.json()) as {
      data: { commands: Array<{ command_id: string; execution_id: string }> };
    };
    expect(pollBody.data.commands).toHaveLength(1);
    const execId = pollBody.data.commands[0]!.execution_id;

    await app.request('/api/agent/result', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': deviceApiKey,
      },
      body: JSON.stringify({
        execution_id: execId,
        agent_id: agentId,
        device_id: deviceId,
        status: 'completed',
        exit_code: 0,
        output: 'Tesla T4\n',
      }),
    });

    const getCmdRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'cslite_get_command', arguments: { command_id: runPayload.command_id } },
    });
    const cmdPayload = JSON.parse(
      (getCmdRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { status: string; execution_history: Array<{ device_results: Array<{ output: string; exit_code: number }> }> };
    expect(cmdPayload.status).toBe('completed');
    expect(cmdPayload.execution_history[0]?.device_results[0]?.output).toBe('Tesla T4\n');
    expect(cmdPayload.execution_history[0]?.device_results[0]?.exit_code).toBe(0);

    // Also test cslite_list_logs
    const logsRes = await mcp.handleRequest({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'cslite_list_logs', arguments: { type: 'device', device_id: deviceId, per_page: 5 } },
    });
    expect((logsRes?.result as { isError: boolean }).isError).toBe(false);
  });

  it('serves .well-known MCP discovery card and stateless Streamable HTTP POST /mcp on the server', async () => {
    const { app, deviceId, deviceApiKey, mgmtApiKey } = await setupServerWithKeys();

    // Well-known discovery endpoints return dynamic origin + streamable-http transport
    for (const wellKnownPath of [
      '/.well-known/mcp.json',
      '/.well-known/mcp',
      '/.well-known/mcp/server-card.json',
    ]) {
      const cardRes = await app.request(`https://cs.example.com${wellKnownPath}`);
      expect(cardRes.status).toBe(200);
      expect(cardRes.headers.get('access-control-allow-origin')).toBe('*');
      const card = (await cardRes.json()) as {
        transport: { type: string; endpoint: string };
        remotes: Array<{ type: string; url: string }>;
        tools: typeof MCP_TOOLS;
      };
      expect(card.transport).toEqual({
        type: 'streamable-http',
        endpoint: 'https://cs.example.com/mcp',
      });
      expect(card.remotes[0]).toEqual({
        type: 'streamable-http',
        url: 'https://cs.example.com/mcp',
      });
      expect(card.tools).toHaveLength(MCP_TOOLS.length);
    }

    // CORS preflight and method checks
    const optRes = await app.request('/mcp', { method: 'OPTIONS' });
    expect(optRes.status).toBe(204);

    const unauthRes = await app.request('/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauthRes.status).toBe(401);

    const scopedRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${deviceApiKey}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(scopedRes.status).toBe(403);

    const getRes = await app.request('/mcp', {
      method: 'GET',
      headers: { 'X-API-Key': mgmtApiKey },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toContain('POST');

    const delRes = await app.request('/mcp', {
      method: 'DELETE',
      headers: { 'X-API-Key': mgmtApiKey },
    });
    expect(delRes.status).toBe(405);

    // Malformed JSON -> 400 -32700
    const badJsonRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtApiKey}`,
      },
      body: '{bad',
    });
    expect(badJsonRes.status).toBe(400);
    const badJsonBody = (await badJsonRes.json()) as { error: { code: number } };
    expect(badJsonBody.error.code).toBe(-32700);

    // Initialize with modern protocol version via Bearer token
    const initRes = await app.request('https://cs.example.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtApiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { result: { protocolVersion: string } };
    expect(initBody.result.protocolVersion).toBe('2025-03-26');

    // Notification returns 202 Accepted with empty body
    const notifRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': mgmtApiKey,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // Batch request + real tool call through HTTP /mcp
    const batchRes = await app.request('https://cs.example.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${mgmtApiKey}`,
      },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'cslite_get_device', arguments: { device_id: deviceId } },
        },
      ]),
    });
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as Array<{
      id: number;
      result: { isError?: boolean; content?: Array<{ text: string }> };
    }>;
    expect(batchBody).toHaveLength(2);
    expect(batchBody[0]?.result).toEqual({});
    const devData = JSON.parse(batchBody[1]!.result.content![0]!.text) as { id: string };
    expect(devData.id).toBe(deviceId);
  });

  it('loads CSLITE_URL and CSLITE_API_KEY from config file when env vars are unset', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cslite-mcp-cfg-'));
    const cfgPath = path.join(tmpDir, 'remote.env');
    fs.writeFileSync(
      cfgPath,
      '# comment\nCSLITE_URL="https://cs.example.com"\nexport CSLITE_API_KEY=\'ak_live_from_file\'\n',
      'utf8',
    );

    const prevCfg = process.env.CSLITE_REMOTE_CONFIG;
    const prevUrl = process.env.CSLITE_URL;
    const prevSrv = process.env.CSLITE_SERVER;
    const prevKey = process.env.CSLITE_API_KEY;
    try {
      process.env.CSLITE_REMOTE_CONFIG = cfgPath;
      delete process.env.CSLITE_URL;
      delete process.env.CSLITE_SERVER;
      delete process.env.CSLITE_API_KEY;

      const loaded = loadRemoteCredentials();
      expect(loaded.baseUrl).toBe('https://cs.example.com');
      expect(loaded.apiKey).toBe('ak_live_from_file');

      // Env vars override config file
      process.env.CSLITE_URL = 'https://override.example.com';
      const overridden = loadRemoteCredentials();
      expect(overridden.baseUrl).toBe('https://override.example.com');
      expect(overridden.apiKey).toBe('ak_live_from_file');
    } finally {
      if (prevCfg === undefined) delete process.env.CSLITE_REMOTE_CONFIG;
      else process.env.CSLITE_REMOTE_CONFIG = prevCfg;
      if (prevUrl === undefined) delete process.env.CSLITE_URL;
      else process.env.CSLITE_URL = prevUrl;
      if (prevSrv === undefined) delete process.env.CSLITE_SERVER;
      else process.env.CSLITE_SERVER = prevSrv;
      if (prevKey === undefined) delete process.env.CSLITE_API_KEY;
      else process.env.CSLITE_API_KEY = prevKey;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('transfers files atomically with cslite_push_file / cslite_pull_file and cslite-remote.sh', async () => {
    const { app, deviceId, agentId, deviceApiKey, mgmtApiKey, appFetch } = await setupServerWithKeys();

    // Start a real in-process fake agent loop that executes commands with /bin/sh
    let stopAgent = false;
    const runAgentLoop = async () => {
      while (!stopAgent) {
        const pollRes = await app.request('/api/agent/commands', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': deviceApiKey },
          body: JSON.stringify({ agent_id: agentId, limit: 4, wait_ms: 500 }),
        });
        const pollBody = (await pollRes.json()) as {
          data?: { commands?: Array<{ result_id: string; execution_id: string; content: string }> };
        };
        for (const task of pollBody.data?.commands ?? []) {
          const proc = spawnSync('/bin/sh', ['-c', task.content], {
            encoding: 'utf8',
            maxBuffer: 1024 * 1024,
          });
          await app.request('/api/agent/result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': deviceApiKey },
            body: JSON.stringify({
              result_id: task.result_id,
              execution_id: task.execution_id,
              device_id: deviceId,
              status: proc.status === 0 ? 'completed' : 'failed',
              exit_code: proc.status ?? 1,
              output: `${proc.stdout || ''}${proc.stderr || ''}`,
            }),
          });
        }
      }
    };
    const agentLoopPromise = runAgentLoop();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cslite-xfer-'));
    const remoteTarget = path.join(tmpDir, 'remote-sub', 'hello.txt');
    const localSrc = path.join(tmpDir, 'local-src.txt');
    const localDst = path.join(tmpDir, 'local-dst.txt');
    const payloadText = 'Hello CSLite File Transfer!\nLine 2: 中文校验 12345\n';
    fs.writeFileSync(localSrc, payloadText, 'utf8');

    // Spin up ephemeral HTTP server wrapping Hono app to test cslite-remote.sh end-to-end
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const honoRes = await app.request(req.url || '/', {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      });
      res.statusCode = honoRes.status;
      honoRes.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await honoRes.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. MCP cslite_push_file & cslite_pull_file (content mode, portable Web-Standards)
      const client = new CsliteClient({ baseUrl: 'https://cslite.test', apiKey: mgmtApiKey, fetchFn: appFetch });
      const mcp = createMcpServer(client);

      const pushRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'cslite_push_file',
          arguments: {
            device_id: deviceId,
            remote_path: remoteTarget,
            content: payloadText,
            mode: '0644',
          },
        },
      });
      expect((pushRes?.result as { isError: boolean }).isError).toBe(false);
      expect(fs.readFileSync(remoteTarget, 'utf8')).toBe(payloadText);

      const pullRes = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: {
          name: 'cslite_pull_file',
          arguments: {
            device_id: deviceId,
            remote_path: remoteTarget,
          },
        },
      });
      expect((pullRes?.result as { isError: boolean }).isError).toBe(false);
      const pulled = JSON.parse(
        (pullRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { content: string; sha256: string; chunks: number };
      expect(pulled.content).toBe(payloadText);
      expect(pulled.chunks).toBe(1);

      // Remote HTTP MCP rejects local_path cleanly
      const remoteLocalPathErr = await mcp.handleRequest({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: {
          name: 'cslite_push_file',
          arguments: { device_id: deviceId, remote_path: remoteTarget, local_path: localSrc },
        },
      });
      expect((remoteLocalPathErr?.result as { isError: boolean }).isError).toBe(true);

      // 2. Test cslite-remote.sh (Node keep-alive fast path): run stdin + --output-only + push + pull
      const scriptPath = path.resolve(__dirname, '../../skills/cslite-remote/scripts/cslite-remote.sh');
      const env = { ...process.env, CSLITE_URL: baseUrl, CSLITE_API_KEY: mgmtApiKey };

      const runShAsync = (
        args: string[],
        opts: { env?: NodeJS.ProcessEnv; input?: string } = {},
      ): Promise<string> =>
        new Promise((resolve, reject) => {
          const child = spawn('/bin/sh', [scriptPath, ...args], {
            env: opts.env ?? env,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (d) => (stdout += String(d)));
          child.stderr.on('data', (d) => (stderr += String(d)));
          child.on('error', reject);
          child.on('close', (code) => {
            if (code === 0) resolve(stdout);
            else reject(new Error(`sh exited ${code}: ${stderr || stdout}`));
          });
          if (opts.input !== undefined) child.stdin.write(opts.input);
          child.stdin.end();
        });

      const stdinOut = await runShAsync(['run', deviceId, '-', '--timeout', '15', '-o'], {
        input: "printf 'quoted $HOME ok\\n'\n",
      });
      expect(stdinOut).toBe('quoted $HOME ok\n');

      const remoteCliTarget = path.join(tmpDir, 'cli-pushed.txt');
      const pushCliOut = await runShAsync([
        'push',
        deviceId,
        localSrc,
        remoteCliTarget,
        '--mode',
        '0644',
      ]);
      expect(JSON.parse(pushCliOut).ok).toBe(true);
      expect(fs.readFileSync(remoteCliTarget, 'utf8')).toBe(payloadText);

      const pullCliOut = await runShAsync(['pull', deviceId, remoteCliTarget, localDst]);
      expect(JSON.parse(pullCliOut).ok).toBe(true);
      expect(fs.readFileSync(localDst, 'utf8')).toBe(payloadText);

      // 3. Test POSIX sh + curl fallback (CSLITE_FORCE_SH=1)
      const shFallbackOut = await runShAsync(
        ['run', deviceId, 'echo posix-ok', '--timeout', '15'],
        { env: { ...env, CSLITE_FORCE_SH: '1' } },
      );
      const parsedFallback = JSON.parse(shFallbackOut) as {
        data: { status: string; execution_history: Array<{ device_results: Array<{ output: string }> }> };
      };
      expect(parsedFallback.data.status).toBe('completed');
      expect(parsedFallback.data.execution_history[0]?.device_results[0]?.output).toContain('posix-ok');
    } finally {
      stopAgent = true;
      await agentLoopPromise;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
