function shSingleQuote(v: string): string {
  return `'${v.replace(/'/g, "'\\''")}'`;
}

function psSingleQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export function buildUpgradeCommand(
  origin: string,
  platform: string,
  version: string,
  binUrl?: string,
  lite?: boolean,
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
