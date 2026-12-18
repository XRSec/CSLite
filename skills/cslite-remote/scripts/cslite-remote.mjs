#!/usr/bin/env node
// Purpose: Fast single-process Node.js (>=18) client for CSLite Remote Control.
// Context: Auto-invoked by skills/cslite-remote/scripts/cslite-remote.sh for HTTP keep-alive,
//          wall-clock deadlines, server-side long-polling (?wait_ms=), transient retries, and push/pull.
// Usage: node cslite-remote.mjs <check|devices|device|run|cmd|cancel|logs|push|pull|mcp-info> [options]
// Requires: Node.js >= 18 (zero external dependencies).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPull, runPush } from './cslite-transfer.mjs';

const TERMINAL = new Set(['completed', 'failed', 'timeout', 'cancelled']);
const SERVER_WAIT_SLICE_MS = 15_000;
const RETRY_BACKOFFS_MS = [400, 1000];

function usage() {
  console.log(`Usage: cslite-remote.sh <subcommand> [args]

Subcommands:
  check                              Verify credentials and API connectivity
  devices [--status online|offline] [--search kw] [--group grp] [--page N] [--per-page N]
  device <device_id>                 Get device details and latest metrics
  run <dev_id[,dev_id2]> <cmd|-> [--timeout SEC] [--queue-timeout SEC] [--name NAME] [--shell SH]
                                     [--no-wait] [--wait-timeout SEC] [--allow-offline] [--output-only|-o]
  cmd <command_id> [--wait-ms MS]    Get command status and execution outputs
  cancel <command_id> [cancel|pause|resume]
  push <dev_id> <local_path> <remote_path> [--mode OCTAL] [--timeout SEC] [--allow-offline]
  pull <dev_id> <remote_path> <local_path> [--max-bytes N] [--timeout SEC] [--allow-offline]
  logs [device|command|user] [device_id] [--level info|warn|error] [--page N] [--per-page N]
  mcp-info                           Probe /.well-known/mcp.json on CSLITE_URL`);
}

function defaultConfigPath() {
  const explicit = (process.env.CSLITE_REMOTE_CONFIG || '').trim();
  if (explicit) return explicit;
  const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
  return path.join(xdg || path.join(os.homedir(), '.config'), 'cslite', 'remote.env');
}

function loadCredentials() {
  const cfgPath = defaultConfigPath();
  const fileEnv = {};
  try {
    if (fs.existsSync(cfgPath)) {
      for (const raw of fs.readFileSync(cfgPath, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eq = cleaned.indexOf('=');
        if (eq <= 0) continue;
        const k = cleaned.slice(0, eq).trim();
        let v = cleaned.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (k) fileEnv[k] = v;
      }
    }
  } catch {
    // Fallback to env vars
  }
  const baseUrl = (
    process.env.CSLITE_URL ||
    process.env.CSLITE_SERVER ||
    fileEnv.CSLITE_URL ||
    fileEnv.CSLITE_SERVER ||
    ''
  )
    .trim()
    .replace(/\/+$/, '');
  const apiKey = (process.env.CSLITE_API_KEY || fileEnv.CSLITE_API_KEY || '').trim();
  if (!baseUrl || !apiKey) {
    console.error(
      `Error: CSLite credentials not found.\nConfigure env vars CSLITE_URL + CSLITE_API_KEY, or create ${cfgPath} (chmod 600).`,
    );
    process.exit(1);
  }
  return { baseUrl, apiKey, cfgPath };
}

function needArg(args, i, flag) {
  if (i + 1 >= args.length) {
    console.error(`Error: ${flag} requires a value`);
    process.exit(2);
  }
  return args[i + 1];
}

function parseIntFlag(val, flag, min = 1, max = 86400) {
  const n = Number.parseInt(val, 10);
  if (!Number.isFinite(n) || n < min || n > max) {
    console.error(`Error: ${flag} must be an integer between ${min} and ${max}`);
    process.exit(2);
  }
  return n;
}

function isRetryableStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

async function apiRequest(creds, method, reqPath, bodyObj, opts = {}) {
  const allowRetry = opts.retry ?? (method === 'GET' || method === 'PUT');
  const maxAttempts = allowRetry ? RETRY_BACKOFFS_MS.length + 1 : 1;
  const timeoutMs = Math.max(20_000, opts.timeoutMs ?? 20_000);
  const url = `${creds.baseUrl}${reqPath}`;
  const bodyStr = bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined;

  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        'X-API-Key': creds.apiKey,
        Accept: 'application/json',
      };
      if (bodyStr !== undefined) headers['Content-Type'] = 'application/json';

      const res = await fetch(url, {
        method,
        headers,
        body: bodyStr,
        signal: controller.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        if (attempt + 1 < maxAttempts && isRetryableStatus(res.status)) {
          await new Promise((r) => setTimeout(r, RETRY_BACKOFFS_MS[attempt]));
          continue;
        }
        const err = new Error(`HTTP ${res.status}: ${text}`);
        err.httpStatus = res.status;
        err.responseText = text;
        throw err;
      }
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`Invalid JSON (${res.status}): ${text.slice(0, 200)}`);
      }
      return { text, json };
    } catch (err) {
      lastErr = err;
      const retryableNetwork = !err?.httpStatus && err?.name !== 'AbortError';
      if (attempt + 1 < maxAttempts && retryableNetwork) {
        await new Promise((r) => setTimeout(r, RETRY_BACKOFFS_MS[attempt]));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

async function runAndWaitInternal(creds, params) {
  const timeout = params.timeout ?? 60;
  const shouldWait = params.wait !== false;
  const waitSec = params.waitTimeoutSec ?? Math.min(timeout + 10, 120);
  const waitMsTotal = Math.max(1000, waitSec * 1000);
  const deadline = Date.now() + waitMsTotal;
  const initialWaitMs = shouldWait ? Math.min(SERVER_WAIT_SLICE_MS, waitMsTotal) : 0;

  const payload = {
    name: params.name,
    type: 'immediate',
    target_type: 'devices',
    target_ids: params.targetIds,
    content: params.content,
    timeout,
    fail_if_offline: params.failIfOffline ?? true,
  };
  if (params.queueTimeout !== undefined) payload.queue_timeout = params.queueTimeout;
  if (params.shell) payload.shell = params.shell;

  const createPath = initialWaitMs > 0 ? `/api/commands?wait_ms=${initialWaitMs}` : '/api/commands';
  let latest = await apiRequest(creds, 'POST', createPath, payload, {
    timeoutMs: initialWaitMs > 0 ? initialWaitMs + 15_000 : 20_000,
    retry: false,
  });

  const data = latest.json?.data || {};
  const cmdId = data.id;
  if (!shouldWait || !cmdId) return latest;
  if (TERMINAL.has(data.status) && Array.isArray(data.execution_history)) return latest;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const sliceMs = Math.min(SERVER_WAIT_SLICE_MS, remaining);
    const t0 = Date.now();
    latest = await apiRequest(
      creds,
      'GET',
      `/api/commands/${encodeURIComponent(cmdId)}?wait_ms=${sliceMs}`,
      undefined,
      { timeoutMs: sliceMs + 15_000 },
    );
    const st = latest.json?.data?.status || '';
    if (TERMINAL.has(st)) return latest;
    const elapsed = Date.now() - t0;
    if (elapsed < 500) {
      const sleepMs = Math.min(1000, Math.max(100, deadline - Date.now()));
      if (sleepMs > 0) await new Promise((r) => setTimeout(r, sleepMs));
    }
  }
  return latest;
}

async function cmdRun(creds, args) {
  if (args.length < 2) {
    console.error('Usage: run <dev_id[,dev_id2]> <command|-> [options]');
    process.exit(2);
  }
  const targetsCsv = args[0];
  let content = args[1];
  let timeout = 60;
  let queueTimeout;
  let name = '';
  let shell = '';
  let wait = true;
  let waitTimeoutSec;
  let failIfOffline = true;
  let outputOnly = false;
  let readStdin = content === '-';

  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === '--timeout') {
      timeout = parseIntFlag(needArg(args, i, a), a);
      i++;
    } else if (a === '--queue-timeout') {
      queueTimeout = parseIntFlag(needArg(args, i, a), a);
      i++;
    } else if (a === '--name') {
      name = needArg(args, i, a);
      i++;
    } else if (a === '--shell') {
      shell = needArg(args, i, a);
      i++;
    } else if (a === '--no-wait') {
      wait = false;
    } else if (a === '--wait-timeout') {
      waitTimeoutSec = parseIntFlag(needArg(args, i, a), a, 1, 600);
      i++;
    } else if (a === '--allow-offline') {
      failIfOffline = false;
    } else if (a === '--fail-if-offline') {
      failIfOffline = true;
    } else if (a === '--stdin') {
      readStdin = true;
    } else if (a === '--output-only' || a === '-o') {
      outputOnly = true;
    } else {
      console.error(`Unknown flag: ${a}`);
      process.exit(2);
    }
  }

  if (readStdin) content = fs.readFileSync(0, 'utf8');
  const targetIds = targetsCsv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (targetIds.length === 0) {
    console.error('Error: target device IDs cannot be empty');
    process.exit(2);
  }
  if (!content.trim()) {
    console.error('Error: command content cannot be empty');
    process.exit(2);
  }
  if (!name) name = `skill: ${content.replace(/[\r\n\t]+/g, ' ').slice(0, 48)}`;

  const res = await runAndWaitInternal(creds, {
    targetIds,
    content,
    name,
    timeout,
    queueTimeout,
    shell,
    wait,
    waitTimeoutSec,
    failIfOffline,
  });

  if (outputOnly && wait) {
    const results = res.json?.data?.execution_history?.[0]?.device_results || [];
    if (results.length === 1) {
      const r = results[0];
      if (r.output) process.stdout.write(r.output);
      if (r.status !== 'completed') {
        console.error(`[cslite] status=${r.status} exit_code=${r.exit_code}`);
        process.exit(r.exit_code && r.exit_code > 0 ? r.exit_code : 1);
      }
      process.exit(r.exit_code || 0);
    }
    let exitCode = 0;
    for (const r of results) {
      process.stdout.write(`=== ${r.device_id} (${r.status}, exit=${r.exit_code}) ===\n${r.output || ''}\n`);
      if (r.status !== 'completed' || r.exit_code !== 0) exitCode = 1;
    }
    process.exit(exitCode);
  }

  console.log(res.text);
}

async function main() {
  const [subcmd = 'help', ...args] = process.argv.slice(2);
  if (subcmd === '-h' || subcmd === '--help' || subcmd === 'help') {
    usage();
    return;
  }
  const creds = loadCredentials();

  if (subcmd === 'check') {
    const res = await apiRequest(creds, 'GET', '/api/devices?per_page=1');
    console.log(`OK: authenticated against ${creds.baseUrl} (config: ${creds.cfgPath})`);
    console.log(res.text);
  } else if (subcmd === 'devices') {
    const q = new URLSearchParams();
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (['--status', '--search', '--group', '--page', '--per-page'].includes(a)) {
        q.set(a.slice(2).replace('-', '_'), needArg(args, i, a));
        i++;
      } else {
        console.error(`Unknown flag: ${a}`);
        process.exit(2);
      }
    }
    const qs = q.toString();
    console.log((await apiRequest(creds, 'GET', `/api/devices${qs ? `?${qs}` : ''}`)).text);
  } else if (subcmd === 'device') {
    if (!args[0]) {
      console.error('Usage: device <device_id>');
      process.exit(2);
    }
    console.log((await apiRequest(creds, 'GET', `/api/devices/${encodeURIComponent(args[0])}`)).text);
  } else if (subcmd === 'run') {
    await cmdRun(creds, args);
  } else if (subcmd === 'cmd') {
    if (!args[0]) {
      console.error('Usage: cmd <command_id> [--wait-ms MS]');
      process.exit(2);
    }
    let waitMs = 0;
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--wait-ms') {
        waitMs = parseIntFlag(needArg(args, i, args[i]), args[i], 0, 25_000);
        i++;
      } else {
        console.error(`Unknown flag: ${args[i]}`);
        process.exit(2);
      }
    }
    const qs = waitMs > 0 ? `?wait_ms=${waitMs}` : '';
    console.log(
      (
        await apiRequest(creds, 'GET', `/api/commands/${encodeURIComponent(args[0])}${qs}`, undefined, {
          timeoutMs: waitMs > 0 ? waitMs + 15_000 : 20_000,
        })
      ).text,
    );
  } else if (subcmd === 'cancel') {
    if (!args[0]) {
      console.error('Usage: cancel <command_id> [cancel|pause|resume]');
      process.exit(2);
    }
    const action = args[1] || 'cancel';
    console.log((await apiRequest(creds, 'PUT', `/api/commands/${encodeURIComponent(args[0])}`, { action })).text);
  } else if (subcmd === 'logs') {
    const logType = args[0] || 'device';
    let i = args.length > 0 ? 1 : 0;
    const q = new URLSearchParams();
    if (i < args.length && !args[i].startsWith('--')) {
      q.set('device_id', args[i]);
      i++;
    }
    for (; i < args.length; i++) {
      const a = args[i];
      if (['--level', '--page', '--per-page'].includes(a)) {
        q.set(a.slice(2).replace('-', '_'), needArg(args, i, a));
        i++;
      } else {
        console.error(`Unknown flag: ${a}`);
        process.exit(2);
      }
    }
    const qs = q.toString();
    console.log((await apiRequest(creds, 'GET', `/api/logs/${encodeURIComponent(logType)}${qs ? `?${qs}` : ''}`)).text);
  } else if (subcmd === 'push') {
    await runPush(creds, runAndWaitInternal, args, needArg, parseIntFlag);
  } else if (subcmd === 'pull') {
    await runPull(creds, runAndWaitInternal, args, needArg, parseIntFlag);
  } else if (subcmd === 'mcp-info') {
    const res = await fetch(`${creds.baseUrl}/.well-known/mcp.json`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    console.log(await res.text());
  } else {
    console.error(`Unknown subcommand: ${subcmd}`);
    usage();
    process.exit(2);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
