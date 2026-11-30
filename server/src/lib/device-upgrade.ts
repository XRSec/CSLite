import type { SqlDriver } from '../db/driver';
import { generateId } from './crypto';

function shSingleQuote(v: string): string {
  return `'${v.replace(/'/g, "'\\''")}'`;
}

function psSingleQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

function formatSha256MapArg(
  sha256Map: Record<string, string> | undefined,
  platform: string,
): string {
  if (!sha256Map) return '';
  const p = platform.toLowerCase();
  const prefix = p.includes('mac') || p.includes('darwin')
    ? 'cslite-agent-darwin-'
    : p.includes('win')
      ? 'cslite-agent-windows-'
      : 'cslite-agent-linux-';

  const entries = Object.entries(sha256Map).filter(
    ([name, hex]) => /^[A-Za-z0-9._-]+$/.test(name) && /^[0-9a-f]{64}$/i.test(hex),
  );
  if (entries.length === 0) return '';
  const filtered = entries.filter(([name]) => name.startsWith(prefix));
  const chosen = filtered.length > 0 ? filtered : entries;
  return chosen.map(([name, hex]) => `${name}=${hex.toLowerCase()}`).join(',');
}

export function buildUpgradeCommand(
  origin: string,
  platform: string,
  version: string,
  binUrl?: string,
  lite?: boolean,
  auto?: boolean,
  sha256Map?: Record<string, string>,
): { shell: string; content: string } {
  if (platform.toLowerCase().includes('win')) {
    const psArgs = [`-Server ${psSingleQuote(origin)}`, `-Version ${psSingleQuote(version)}`];
    if (binUrl) psArgs.push(`-BinUrl ${psSingleQuote(binUrl)}`);
    if (lite) psArgs.push('-Lite');
    const url = `${origin}/u.ps1`;
    return {
      shell: 'powershell',
      content:
        `$u=${psSingleQuote(url)}; $p=Join-Path $env:TEMP "cslite-upg-$PID.ps1"; ` +
        `Invoke-WebRequest -Uri $u -OutFile $p -UserAgent "CSLite-Installer/1.1" -UseBasicParsing; ` +
        `$cmd="Start-Sleep 2; & '" + $p.Replace("'","''") + "' ${psArgs.join(' ')}; Remove-Item -Force '" + $p.Replace("'","''") + "' -ErrorAction SilentlyContinue"; ` +
        `Start-Process powershell.exe -WindowStyle Hidden -ArgumentList "-NoProfile -ExecutionPolicy Bypass -Command $cmd"; ` +
        `Write-Output "Upgrade scheduled (version: ${version})"`,
    };
  }

  const args = [`--server ${shSingleQuote(origin)}`, `--version ${shSingleQuote(version)}`];
  if (binUrl) args.push(`--bin-url ${shSingleQuote(binUrl)}`);
  if (lite) args.push('--lite');
  if (auto) args.push('--auto');
  const mapArg = !binUrl && !lite ? formatSha256MapArg(sha256Map, platform) : '';
  if (mapArg) args.push(`--sha256-map ${shSingleQuote(mapArg)}`);
  const url = `${origin}/u`;
  const qUrl = shSingleQuote(url);
  let parsedHost = 'localhost';
  let parsedPort = '443';
  let isHttps = true;
  try {
    const u = new URL(origin);
    isHttps = u.protocol === 'https:';
    parsedHost = u.hostname.replace(/^\[|\]$/g, '');
    parsedPort = u.port || (isHttps ? '443' : '80');
  } catch {
    const rawHost = origin.replace(/^https?:\/\//i, '').split('/')[0] || 'localhost';
    isHttps = /^https:/i.test(origin);
    parsedHost = rawHost.split(':')[0] || 'localhost';
    parsedPort = isHttps ? '443' : '80';
  }
  const connectTarget = `${parsedHost.includes(':') ? `[${parsedHost}]` : parsedHost}:${parsedPort}`;
  const osslFallback = isHttps
    ? `if [ ! -s "$tmp" ] && command -v openssl >/dev/null 2>&1; then ` +
      `printf 'GET /u HTTP/1.0\\r\\nHost: %s\\r\\nUser-Agent: CSLite-Installer/1.1\\r\\nReferer: %s\\r\\nConnection: close\\r\\n\\r\\n' ${shSingleQuote(parsedHost)} ${shSingleQuote(`${origin}/upgrade`)} | ` +
      `openssl s_client -quiet -ign_eof -connect ${shSingleQuote(connectTarget)} -servername ${shSingleQuote(parsedHost)} 2>/dev/null | ` +
      `awk 'BEGIN{b=0} b{print} !b{c=$0; sub(/\\r$/,"",c); if(c=="")b=1}' >"$tmp" 2>/dev/null || rm -f "$tmp"; fi; `
    : '';
  return {
    shell: 'sh',
    content:
      `set -eu; tmp="/tmp/cslite-upg-$$.sh"; rm -f "$tmp"; ` +
      `if [ ! -s "$tmp" ] && command -v curl >/dev/null 2>&1; then curl -fsSL -A "CSLite-Installer/1.1" -H ${shSingleQuote(`Referer: ${origin}/upgrade`)} ${qUrl} -o "$tmp" 2>/dev/null || rm -f "$tmp"; fi; ` +
      `if [ ! -s "$tmp" ] && command -v uclient-fetch >/dev/null 2>&1; then uclient-fetch -q -O "$tmp" ${qUrl} 2>/dev/null || rm -f "$tmp"; fi; ` +
      `if [ ! -s "$tmp" ] && command -v wget >/dev/null 2>&1; then wget -q -O "$tmp" ${qUrl} 2>/dev/null || rm -f "$tmp"; fi; ` +
      osslFallback +
      `[ -s "$tmp" ] && head -n 1 "$tmp" | grep -q '^#!' || { echo "Failed to download valid upgrade script from ${url}" >&2; rm -f "$tmp"; exit 1; }; ` +
      `if command -v setsid >/dev/null 2>&1; then ` +
        `setsid sh -c 'trap "" HUP TERM; sleep 2; tmp="$1"; shift; sh "$tmp" "$@"; rc=$?; rm -f "$tmp"; exit $rc' _ "$tmp" ${args.join(' ')} >/tmp/cslite-upgrade.log 2>&1 </dev/null & ` +
      `elif command -v nohup >/dev/null 2>&1; then ` +
        `nohup sh -c 'trap "" HUP TERM; sleep 2; tmp="$1"; shift; sh "$tmp" "$@"; rc=$?; rm -f "$tmp"; exit $rc' _ "$tmp" ${args.join(' ')} >/tmp/cslite-upgrade.log 2>&1 </dev/null & ` +
      `else ` +
        `( trap '' HUP TERM; sleep 2; sh "$tmp" ${args.join(' ')}; rc=$?; rm -f "$tmp"; exit $rc ) >/tmp/cslite-upgrade.log 2>&1 </dev/null & ` +
      `fi; ` +
      `echo "Upgrade scheduled (version: ${version}); log: /tmp/cslite-upgrade.log"`,
  };
}

export interface EnqueueUpgradeInput {
  driver: SqlDriver;
  origin: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  userId: number;
  version: string;
  binUrl?: string;
  lite?: boolean;
  auto?: boolean;
  sha256Map?: Record<string, string>;
  nowIso: string;
}

/**
 * Builds and persists an immediate agent-upgrade command + queued execution for a device.
 */
export async function enqueueDeviceUpgradeCommand(
  input: EnqueueUpgradeInput,
): Promise<{ commandId: string; executionId: string; resultId: string }> {
  const { shell, content } = buildUpgradeCommand(
    input.origin,
    input.platform,
    input.version,
    input.binUrl,
    input.lite,
    input.auto,
    input.sha256Map,
  );
  const commandId = generateId('cmd');
  const executionId = generateId('exec');
  const resultId = generateId('res');
  const cmdName = `agent-upgrade: ${input.deviceName} (${input.version})`;

  await input.driver.batch([
    {
      sql: "INSERT INTO commands (id, name, type, schedule, content, target_type, target_ids_json, timeout, shell, env_vars_json, status, next_run_at, created_by, created_at, updated_at) VALUES (?, ?, 'immediate', '', ?, 'devices', ?, 120, ?, NULL, 'pending', NULL, ?, ?, ?)",
      params: [
        commandId,
        cmdName,
        content,
        JSON.stringify([input.deviceId]),
        shell,
        input.userId,
        input.nowIso,
        input.nowIso,
      ],
    },
    {
      sql: "INSERT INTO command_targets (command_id, target_type, target_id) VALUES (?, 'devices', ?)",
      params: [commandId, input.deviceId],
    },
    {
      sql: "INSERT INTO executions (id, command_id, status, scheduled_for, started_at, completed_at, created_at) VALUES (?, ?, 'queued', NULL, ?, NULL, ?)",
      params: [executionId, commandId, input.nowIso, input.nowIso],
    },
    {
      sql: "INSERT INTO execution_results (id, execution_id, command_id, device_id, status, exit_code, output, log_content, timeout_at, started_at, completed_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, '', NULL, NULL, NULL, NULL, ?, ?)",
      params: [resultId, executionId, commandId, input.deviceId, input.nowIso, input.nowIso],
    },
  ]);

  return { commandId, executionId, resultId };
}
