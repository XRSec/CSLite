// Purpose: Atomic gzip + SHA-256 push/pull helpers for cslite-remote.mjs.
// Context: Imported by skills/cslite-remote/scripts/cslite-remote.mjs to keep each script < 500 lines.
// Requires: Node.js >= 18 (zero external dependencies).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const PUSH_CHUNK_B64 = 360_000;
const PULL_CHUNK_B64 = 180_000;
const DEFAULT_MAX_PULL_BYTES = 10 * 1024 * 1024;

export function shellQuote(s) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function assertSingleOk(resp, label) {
  const data = resp.json?.data || {};
  const dr = data.execution_history?.[0]?.device_results?.[0];
  if (data.status !== 'completed' || !dr || dr.status !== 'completed' || dr.exit_code !== 0) {
    const msg = dr?.output?.trim() || `status=${dr?.status ?? data.status} exit_code=${dr?.exit_code ?? -1}`;
    throw new Error(`${label} failed: ${msg}`);
  }
  return dr.output || '';
}

function buildDecodeVerify(b64Expr, remotePath, sha, mode) {
  const chmodLine = mode && /^[0-7]{3,4}$/.test(mode) ? `chmod ${mode} "$tmp"` : ':';
  return [
    'set -eu',
    `target=${shellQuote(remotePath)}`,
    'dir="$(dirname "$target")"',
    'mkdir -p "$dir"',
    'tmp="$(mktemp "${dir}/.cslite-push.XXXXXX")"',
    'trap \'rm -f "$tmp"\' EXIT',
    'if command -v python3 >/dev/null 2>&1; then',
    `  ${b64Expr} | python3 -c 'import base64,gzip,sys; sys.stdout.buffer.write(gzip.decompress(base64.b64decode(sys.stdin.read())))' > "$tmp"`,
    'else',
    `  (${b64Expr} | base64 -d 2>/dev/null || ${b64Expr} | base64 -D) | gzip -dc > "$tmp"`,
    'fi',
    'actual="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tmp" | awk \'{print $1}\'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$tmp" | awk \'{print $1}\'; else python3 -c \'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())\' "$tmp"; fi)"',
    `[ "$actual" = ${shellQuote(sha)} ] || { echo "SHA256 mismatch: expected=${sha} actual=$actual" >&2; exit 1; }`,
    chmodLine,
    'mv -f "$tmp" "$target"',
    'trap - EXIT',
    'printf "OK %s\\n" "$actual"',
  ].join('\n');
}

export async function runPush(creds, runAndWait, args, needArg, parseIntFlag) {
  if (args.length < 3) {
    console.error('Usage: push <device_id> <local_path> <remote_path> [--mode OCTAL] [--timeout SEC] [--allow-offline]');
    process.exit(2);
  }
  const [deviceId, localPath, remotePath] = args;
  let mode = '';
  let timeout = 60;
  let failIfOffline = true;
  for (let i = 3; i < args.length; i++) {
    const a = args[i];
    if (a === '--mode') {
      mode = needArg(args, i, a);
      i++;
    } else if (a === '--timeout') {
      timeout = parseIntFlag(needArg(args, i, a), a, 5, 600);
      i++;
    } else if (a === '--allow-offline') {
      failIfOffline = false;
    } else {
      console.error(`Unknown flag: ${a}`);
      process.exit(2);
    }
  }

  const raw = fs.readFileSync(localPath);
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const gz = zlib.gzipSync(raw, { level: 6 });
  const b64 = gz.toString('base64');

  if (b64.length <= PUSH_CHUNK_B64) {
    const script = [
      'set -eu',
      'b64file="$(mktemp "${TMPDIR:-/tmp}/cslite-b64.XXXXXX")"',
      "cat <<'__CSLITE_B64_EOF__' > \"$b64file\"",
      b64,
      '__CSLITE_B64_EOF__',
      buildDecodeVerify('cat "$b64file"', remotePath, sha, mode)
        .replace('trap \'rm -f "$tmp"\' EXIT', 'trap \'rm -f "$tmp" "$b64file"\' EXIT')
        .replace('trap - EXIT', 'rm -f "$b64file"; trap - EXIT'),
    ].join('\n');
    const res = await runAndWait(creds, {
      targetIds: [deviceId],
      content: script,
      name: `push: ${remotePath}`,
      timeout,
      failIfOffline,
    });
    assertSingleOk(res, `push ${remotePath}`);
    console.log(JSON.stringify({ ok: true, device_id: deviceId, remote_path: remotePath, size_bytes: raw.length, compressed_bytes: gz.length, sha256: sha, chunks: 1 }));
    return;
  }

  const chunks = Math.ceil(b64.length / PUSH_CHUNK_B64);
  const initRes = await runAndWait(creds, {
    targetIds: [deviceId],
    content: 'mktemp "${TMPDIR:-/tmp}/cslite-push-b64.XXXXXX"',
    name: `push-init: ${remotePath}`,
    timeout: Math.min(timeout, 30),
    failIfOffline,
  });
  const stageFile = assertSingleOk(initRes, `push init ${remotePath}`).trim();
  try {
    for (let i = 0; i < chunks; i++) {
      const slice = b64.slice(i * PUSH_CHUNK_B64, (i + 1) * PUSH_CHUNK_B64);
      const res = await runAndWait(creds, {
        targetIds: [deviceId],
        content: `set -eu\ncat <<'__CSLITE_B64_EOF__' >> ${shellQuote(stageFile)}\n${slice}\n__CSLITE_B64_EOF__`,
        name: `push-chunk ${i + 1}/${chunks}: ${remotePath}`,
        timeout,
        failIfOffline,
      });
      assertSingleOk(res, `push chunk ${i + 1}/${chunks}`);
    }
    const finRes = await runAndWait(creds, {
      targetIds: [deviceId],
      content: `${buildDecodeVerify(`cat ${shellQuote(stageFile)}`, remotePath, sha, mode)}\nrm -f ${shellQuote(stageFile)}`,
      name: `push-finalize: ${remotePath}`,
      timeout,
      failIfOffline,
    });
    assertSingleOk(finRes, `push finalize ${remotePath}`);
  } catch (err) {
    await runAndWait(creds, {
      targetIds: [deviceId],
      content: `rm -f ${shellQuote(stageFile)}`,
      name: `push-cleanup: ${remotePath}`,
      timeout: 15,
      wait: false,
      failIfOffline: false,
    }).catch(() => {});
    throw err;
  }
  console.log(JSON.stringify({ ok: true, device_id: deviceId, remote_path: remotePath, size_bytes: raw.length, compressed_bytes: gz.length, sha256: sha, chunks }));
}

export async function runPull(creds, runAndWait, args, needArg, parseIntFlag) {
  if (args.length < 3) {
    console.error('Usage: pull <device_id> <remote_path> <local_path> [--max-bytes N] [--timeout SEC] [--allow-offline]');
    process.exit(2);
  }
  const [deviceId, remotePath, localPath] = args;
  let maxBytes = DEFAULT_MAX_PULL_BYTES;
  let timeout = 60;
  let failIfOffline = true;
  for (let i = 3; i < args.length; i++) {
    const a = args[i];
    if (a === '--max-bytes') {
      maxBytes = parseIntFlag(needArg(args, i, a), a, 1, 52_428_800);
      i++;
    } else if (a === '--timeout') {
      timeout = parseIntFlag(needArg(args, i, a), a, 5, 600);
      i++;
    } else if (a === '--allow-offline') {
      failIfOffline = false;
    } else {
      console.error(`Unknown flag: ${a}`);
      process.exit(2);
    }
  }

  const probe = [
    'set -eu',
    `target=${shellQuote(remotePath)}`,
    '[ -f "$target" ] || { echo "File not found: $target" >&2; exit 2; }',
    'size="$(wc -c < "$target" | tr -d \'[:space:]\')"',
    `[ "$size" -le ${maxBytes} ] || { echo "File exceeds max_bytes ($size > ${maxBytes})" >&2; exit 3; }`,
    'sha="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$target" | awk \'{print $1}\'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$target" | awk \'{print $1}\'; else python3 -c \'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())\' "$target"; fi)"',
    'b64file="$(mktemp "${TMPDIR:-/tmp}/cslite-pull.XXXXXX")"',
    'if command -v python3 >/dev/null 2>&1; then',
    '  python3 -c \'import base64,gzip,sys; sys.stdout.write(base64.b64encode(gzip.compress(open(sys.argv[1],"rb").read())).decode())\' "$target" > "$b64file"',
    'else',
    '  gzip -c "$target" | base64 | tr -d \'\\r\\n\' > "$b64file"',
    'fi',
    'b64len="$(wc -c < "$b64file" | tr -d \'[:space:]\')"',
    `if [ "$b64len" -le ${PULL_CHUNK_B64} ]; then`,
    '  printf "INLINE\\n%s\\n%s\\n" "$size" "$sha"',
    '  cat "$b64file"; rm -f "$b64file"',
    'else',
    '  printf "CHUNKED\\n%s\\n%s\\n%s\\n%s\\n" "$size" "$sha" "$b64len" "$b64file"',
    'fi',
  ].join('\n');

  const probeRes = await runAndWait(creds, {
    targetIds: [deviceId],
    content: probe,
    name: `pull: ${remotePath}`,
    timeout,
    failIfOffline,
  });
  const lines = assertSingleOk(probeRes, `pull ${remotePath}`).split(/\r?\n/);
  const mode = lines[0]?.trim();
  const expectedSha = lines[2]?.trim() || '';
  let b64 = '';
  let chunks = 1;

  if (mode === 'INLINE') {
    b64 = lines.slice(3).join('').trim();
  } else if (mode === 'CHUNKED') {
    const totalLen = Number.parseInt(lines[3]?.trim() || '0', 10);
    const stageFile = lines[4]?.trim() || '';
    chunks = Math.ceil(totalLen / PULL_CHUNK_B64);
    const parts = [];
    try {
      for (let i = 0; i < chunks; i++) {
        const off = i * PULL_CHUNK_B64;
        const len = Math.min(PULL_CHUNK_B64, totalLen - off);
        const sliceCmd = `set -eu\nif command -v python3 >/dev/null 2>&1; then python3 -c 'import sys; f=open(sys.argv[1],"rb"); f.seek(int(sys.argv[2])); sys.stdout.buffer.write(f.read(int(sys.argv[3])))' ${shellQuote(stageFile)} ${off} ${len}; else dd if=${shellQuote(stageFile)} bs=1 skip=${off} count=${len} 2>/dev/null; fi`;
        const sliceRes = await runAndWait(creds, {
          targetIds: [deviceId],
          content: sliceCmd,
          name: `pull-chunk ${i + 1}/${chunks}: ${remotePath}`,
          timeout,
          failIfOffline,
        });
        parts.push(assertSingleOk(sliceRes, `pull chunk ${i + 1}/${chunks}`).trim());
      }
    } finally {
      await runAndWait(creds, {
        targetIds: [deviceId],
        content: `rm -f ${shellQuote(stageFile)}`,
        name: `pull-cleanup: ${remotePath}`,
        timeout: 15,
        wait: false,
        failIfOffline: false,
      }).catch(() => {});
    }
    b64 = parts.join('');
  } else {
    throw new Error(`Unexpected pull header: ${mode || ''}`);
  }

  const raw = zlib.gunzipSync(Buffer.from(b64, 'base64'));
  const actualSha = crypto.createHash('sha256').update(raw).digest('hex');
  if (expectedSha && actualSha !== expectedSha) {
    throw new Error(`SHA256 mismatch: expected=${expectedSha} actual=${actualSha}`);
  }
  fs.mkdirSync(path.dirname(path.resolve(localPath)), { recursive: true });
  fs.writeFileSync(localPath, raw);
  console.log(JSON.stringify({ ok: true, device_id: deviceId, remote_path: remotePath, local_path: localPath, size_bytes: raw.length, sha256: actualSha, chunks }));
}
