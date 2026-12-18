import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CsliteClient } from './client';
import { createMcpServer, startStdioServer } from './server';

export function resolveDefaultConfigPath(): string {
  const explicit = (process.env.CSLITE_REMOTE_CONFIG || '').trim();
  if (explicit) return explicit;
  const xdg = (process.env.XDG_CONFIG_HOME || '').trim();
  const baseDir = xdg || path.join(os.homedir(), '.config');
  return path.join(baseDir, 'cslite', 'remote.env');
}

export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = cleaned.indexOf('=');
    if (eq <= 0) continue;
    const key = cleaned.slice(0, eq).trim();
    let val = cleaned.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function loadRemoteCredentials(): { baseUrl: string; apiKey: string; configPath: string } {
  const configPath = resolveDefaultConfigPath();
  let fileEnv: Record<string, string> = {};
  try {
    if (fs.existsSync(configPath)) {
      fileEnv = parseEnvFile(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    // Ignore unreadable config file and fall back to env vars
  }

  const baseUrl = (
    process.env.CSLITE_URL ||
    process.env.CSLITE_SERVER ||
    fileEnv.CSLITE_URL ||
    fileEnv.CSLITE_SERVER ||
    ''
  ).trim();
  const apiKey = (process.env.CSLITE_API_KEY || fileEnv.CSLITE_API_KEY || '').trim();
  return { baseUrl, apiKey, configPath };
}

function main(): void {
  const { baseUrl, apiKey, configPath } = loadRemoteCredentials();

  if (!baseUrl || !apiKey) {
    process.stderr.write(
      `cslite-mcp error: CSLITE_URL and CSLITE_API_KEY are required (set env vars or ${configPath}).\n`,
    );
    process.exit(1);
  }

  const client = new CsliteClient({ baseUrl, apiKey });
  const localFs = {
    async readFile(localPath: string): Promise<Uint8Array> {
      const buf = await fs.promises.readFile(localPath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    },
    async writeFile(localPath: string, data: Uint8Array): Promise<void> {
      await fs.promises.mkdir(path.dirname(path.resolve(localPath)), { recursive: true });
      await fs.promises.writeFile(localPath, data);
    },
  };
  const server = createMcpServer(client, { localFs });
  startStdioServer(server);
}

const isMain =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  (process.argv[1].endsWith('index.ts') || process.argv[1].endsWith('cslite-mcp.mjs'));

if (isMain) {
  main();
}
