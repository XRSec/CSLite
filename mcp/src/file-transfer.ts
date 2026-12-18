import type { RunCommandParams, RunCommandResult } from './client';

export interface CommandRunner {
  runCommandAndWait(params: RunCommandParams): Promise<RunCommandResult>;
}

export interface PushFileOptions {
  device_id: string;
  remote_path: string;
  bytes: Uint8Array;
  mode?: string;
  timeout?: number;
  fail_if_offline?: boolean;
}

export interface PushFileResult {
  device_id: string;
  remote_path: string;
  size_bytes: number;
  compressed_bytes: number;
  sha256: string;
  chunks: number;
}

export interface PullFileOptions {
  device_id: string;
  remote_path: string;
  max_bytes?: number;
  timeout?: number;
  fail_if_offline?: boolean;
}

export interface PullFileResult {
  device_id: string;
  remote_path: string;
  size_bytes: number;
  sha256: string;
  bytes: Uint8Array;
  chunks: number;
}

const PUSH_CHUNK_B64_CHARS = 360_000;
const PULL_CHUNK_B64_CHARS = 180_000;
const DEFAULT_MAX_PULL_BYTES = 10 * 1024 * 1024;

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      parts.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

export async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writeDone = writer.write(copy).then(() => writer.close());
  const [out] = await Promise.all([readStreamBytes(cs.readable), writeDone]);
  return out;
}

export async function gunzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const writeDone = writer.write(copy).then(() => writer.close());
  const [out] = await Promise.all([readStreamBytes(ds.readable), writeDone]);
  return out;
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function assertSingleSuccess(res: RunCommandResult, label: string): string {
  if (res.timed_out_waiting) {
    throw new Error(`${label} timed out waiting for command ${res.command_id} (status=${res.status})`);
  }
  const dr = res.results[0];
  if (!dr || res.status !== 'completed' || dr.status !== 'completed' || dr.exit_code !== 0) {
    const msg = dr?.output?.trim() || `status=${dr?.status ?? res.status} exit_code=${dr?.exit_code ?? -1}`;
    throw new Error(`${label} failed: ${msg}`);
  }
  return dr.output;
}

function buildDecodeVerifySnippet(b64SourceExpr: string, remotePath: string, sha256: string, mode?: string): string {
  const qTarget = shellQuote(remotePath);
  const qSha = shellQuote(sha256);
  const chmodLine = mode && /^[0-7]{3,4}$/.test(mode) ? `chmod ${mode} "$tmp"` : ':';
  return [
    'set -eu',
    `target=${qTarget}`,
    'dir="$(dirname "$target")"',
    'mkdir -p "$dir"',
    'tmp="$(mktemp "${dir}/.cslite-push.XXXXXX")"',
    'cleanup() { rm -f "$tmp"; }',
    'trap cleanup EXIT',
    `if command -v python3 >/dev/null 2>&1; then`,
    `  ${b64SourceExpr} | python3 -c 'import base64,gzip,sys; sys.stdout.buffer.write(gzip.decompress(base64.b64decode(sys.stdin.read())))' > "$tmp"`,
    `else`,
    `  (${b64SourceExpr} | base64 -d 2>/dev/null || ${b64SourceExpr} | base64 -D) | gzip -dc > "$tmp"`,
    `fi`,
    `actual="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$tmp" | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$tmp" | awk '{print $1}'; else python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$tmp"; fi)"`,
    `[ "$actual" = ${qSha} ] || { echo "SHA256 mismatch: expected=${sha256} actual=$actual" >&2; exit 1; }`,
    chmodLine,
    'mv -f "$tmp" "$target"',
    'trap - EXIT',
    'printf "OK %s\\n" "$actual"',
  ].join('\n');
}

export async function pushFileBytes(
  runner: CommandRunner,
  opts: PushFileOptions,
): Promise<PushFileResult> {
  const deviceId = opts.device_id.trim();
  const remotePath = opts.remote_path.trim();
  if (!deviceId) throw new Error('device_id is required');
  if (!remotePath) throw new Error('remote_path is required');

  const timeout = opts.timeout ?? 60;
  const failIfOffline = opts.fail_if_offline ?? true;
  const [compressed, sha256] = await Promise.all([
    gzipBytes(opts.bytes),
    sha256HexBytes(opts.bytes),
  ]);
  const b64 = bytesToBase64(compressed);

  if (b64.length <= PUSH_CHUNK_B64_CHARS) {
    const script = [
      'set -eu',
      'b64file="$(mktemp "${TMPDIR:-/tmp}/cslite-b64.XXXXXX")"',
      'cat <<\'__CSLITE_B64_EOF__\' > "$b64file"',
      b64,
      '__CSLITE_B64_EOF__',
      'trap \'rm -f "$b64file"\' EXIT',
      buildDecodeVerifySnippet('cat "$b64file"', remotePath, sha256, opts.mode).replace(
        'trap cleanup EXIT',
        'trap \'rm -f "$tmp" "$b64file"\' EXIT',
      ).replace('trap - EXIT', 'rm -f "$b64file"; trap - EXIT'),
    ].join('\n');

    const res = await runner.runCommandAndWait({
      target_ids: [deviceId],
      content: script,
      name: `push: ${remotePath}`,
      timeout,
      fail_if_offline: failIfOffline,
      wait: true,
    });
    assertSingleSuccess(res, `push ${remotePath}`);
    return {
      device_id: deviceId,
      remote_path: remotePath,
      size_bytes: opts.bytes.byteLength,
      compressed_bytes: compressed.byteLength,
      sha256,
      chunks: 1,
    };
  }

  const totalChunks = Math.ceil(b64.length / PUSH_CHUNK_B64_CHARS);
  const initRes = await runner.runCommandAndWait({
    target_ids: [deviceId],
    content: 'mktemp "${TMPDIR:-/tmp}/cslite-push-b64.XXXXXX"',
    name: `push-init: ${remotePath}`,
    timeout: Math.min(timeout, 30),
    fail_if_offline: failIfOffline,
    wait: true,
  });
  const stageFile = assertSingleSuccess(initRes, `push init ${remotePath}`).trim();
  if (!stageFile) throw new Error('push init failed: empty staging file path');

  try {
    for (let i = 0; i < totalChunks; i++) {
      const slice = b64.slice(i * PUSH_CHUNK_B64_CHARS, (i + 1) * PUSH_CHUNK_B64_CHARS);
      const chunkScript = [
        'set -eu',
        `cat <<'__CSLITE_B64_EOF__' >> ${shellQuote(stageFile)}`,
        slice,
        '__CSLITE_B64_EOF__',
      ].join('\n');
      const chunkRes = await runner.runCommandAndWait({
        target_ids: [deviceId],
        content: chunkScript,
        name: `push-chunk ${i + 1}/${totalChunks}: ${remotePath}`,
        timeout,
        fail_if_offline: failIfOffline,
        wait: true,
      });
      assertSingleSuccess(chunkRes, `push chunk ${i + 1}/${totalChunks}`);
    }

    const finalizeScript = [
      buildDecodeVerifySnippet(`cat ${shellQuote(stageFile)}`, remotePath, sha256, opts.mode),
      `rm -f ${shellQuote(stageFile)}`,
    ].join('\n');
    const finRes = await runner.runCommandAndWait({
      target_ids: [deviceId],
      content: finalizeScript,
      name: `push-finalize: ${remotePath}`,
      timeout,
      fail_if_offline: failIfOffline,
      wait: true,
    });
    assertSingleSuccess(finRes, `push finalize ${remotePath}`);
  } catch (err) {
    await runner
      .runCommandAndWait({
        target_ids: [deviceId],
        content: `rm -f ${shellQuote(stageFile)}`,
        name: `push-cleanup: ${remotePath}`,
        timeout: 15,
        fail_if_offline: false,
        wait: false,
      })
      .catch(() => {});
    throw err;
  }

  return {
    device_id: deviceId,
    remote_path: remotePath,
    size_bytes: opts.bytes.byteLength,
    compressed_bytes: compressed.byteLength,
    sha256,
    chunks: totalChunks,
  };
}

export async function pullFileBytes(
  runner: CommandRunner,
  opts: PullFileOptions,
): Promise<PullFileResult> {
  const deviceId = opts.device_id.trim();
  const remotePath = opts.remote_path.trim();
  if (!deviceId) throw new Error('device_id is required');
  if (!remotePath) throw new Error('remote_path is required');

  const timeout = opts.timeout ?? 60;
  const maxBytes = Math.max(1, opts.max_bytes ?? DEFAULT_MAX_PULL_BYTES);
  const failIfOffline = opts.fail_if_offline ?? true;

  const probeScript = [
    'set -eu',
    `target=${shellQuote(remotePath)}`,
    '[ -f "$target" ] || { echo "File not found: $target" >&2; exit 2; }',
    `max_bytes=${maxBytes}`,
    `size="$(wc -c < "$target" | tr -d '[:space:]')"`,
    '[ "$size" -le "$max_bytes" ] || { echo "File exceeds max_bytes ($size > $max_bytes)" >&2; exit 3; }',
    `sha="$(if command -v sha256sum >/dev/null 2>&1; then sha256sum "$target" | awk '{print $1}'; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$target" | awk '{print $1}'; else python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$target"; fi)"`,
    'b64file="$(mktemp "${TMPDIR:-/tmp}/cslite-pull.XXXXXX")"',
    `if command -v python3 >/dev/null 2>&1; then`,
    `  python3 -c 'import base64,gzip,sys; sys.stdout.write(base64.b64encode(gzip.compress(open(sys.argv[1],"rb").read())).decode())' "$target" > "$b64file"`,
    `else`,
    `  gzip -c "$target" | base64 | tr -d '\\r\\n' > "$b64file"`,
    `fi`,
    `b64len="$(wc -c < "$b64file" | tr -d '[:space:]')"`,
    `if [ "$b64len" -le ${PULL_CHUNK_B64_CHARS} ]; then`,
    '  printf "INLINE\\n%s\\n%s\\n" "$size" "$sha"',
    '  cat "$b64file"',
    '  rm -f "$b64file"',
    'else',
    '  printf "CHUNKED\\n%s\\n%s\\n%s\\n%s\\n" "$size" "$sha" "$b64len" "$b64file"',
    'fi',
  ].join('\n');

  const probeRes = await runner.runCommandAndWait({
    target_ids: [deviceId],
    content: probeScript,
    name: `pull: ${remotePath}`,
    timeout,
    fail_if_offline: failIfOffline,
    wait: true,
  });
  const out = assertSingleSuccess(probeRes, `pull ${remotePath}`);
  const lines = out.split(/\r?\n/);
  const mode = lines[0]?.trim();
  const sizeBytes = Number.parseInt(lines[1]?.trim() || '0', 10);
  const expectedSha = lines[2]?.trim() || '';

  let b64 = '';
  let chunks = 1;

  if (mode === 'INLINE') {
    b64 = lines.slice(3).join('').trim();
  } else if (mode === 'CHUNKED') {
    const totalLen = Number.parseInt(lines[3]?.trim() || '0', 10);
    const stageFile = lines[4]?.trim() || '';
    if (!stageFile || !Number.isFinite(totalLen) || totalLen <= 0) {
      throw new Error(`pull ${remotePath}: invalid chunked header`);
    }
    chunks = Math.ceil(totalLen / PULL_CHUNK_B64_CHARS);
    const parts: string[] = [];
    try {
      for (let i = 0; i < chunks; i++) {
        const offset = i * PULL_CHUNK_B64_CHARS;
        const len = Math.min(PULL_CHUNK_B64_CHARS, totalLen - offset);
        const sliceScript = [
          'set -eu',
          `if command -v python3 >/dev/null 2>&1; then`,
          `  python3 -c 'import sys; f=open(sys.argv[1],"rb"); f.seek(int(sys.argv[2])); sys.stdout.buffer.write(f.read(int(sys.argv[3])))' ${shellQuote(stageFile)} ${offset} ${len}`,
          `else`,
          `  dd if=${shellQuote(stageFile)} bs=1 skip=${offset} count=${len} 2>/dev/null`,
          `fi`,
        ].join('\n');
        const sliceRes = await runner.runCommandAndWait({
          target_ids: [deviceId],
          content: sliceScript,
          name: `pull-chunk ${i + 1}/${chunks}: ${remotePath}`,
          timeout,
          fail_if_offline: failIfOffline,
          wait: true,
        });
        parts.push(assertSingleSuccess(sliceRes, `pull chunk ${i + 1}/${chunks}`).trim());
      }
    } finally {
      await runner
        .runCommandAndWait({
          target_ids: [deviceId],
          content: `rm -f ${shellQuote(stageFile)}`,
          name: `pull-cleanup: ${remotePath}`,
          timeout: 15,
          fail_if_offline: false,
          wait: false,
        })
        .catch(() => {});
    }
    b64 = parts.join('');
  } else {
    throw new Error(`pull ${remotePath}: unexpected remote header "${mode || ''}"`);
  }

  const compressed = base64ToBytes(b64);
  const bytes = await gunzipBytes(compressed);
  const actualSha = await sha256HexBytes(bytes);
  if (expectedSha && actualSha !== expectedSha) {
    throw new Error(`pull ${remotePath}: SHA256 mismatch (expected=${expectedSha}, actual=${actualSha})`);
  }

  return {
    device_id: deviceId,
    remote_path: remotePath,
    size_bytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : bytes.byteLength,
    sha256: actualSha,
    bytes,
    chunks,
  };
}
