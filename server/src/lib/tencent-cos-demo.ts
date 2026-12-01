/**
 * Tencent Cloud COS (Object Storage) Demo — NOT wired into active routes yet.
 *
 * Pure Web-Standards implementation (uses `crypto.subtle` HMAC-SHA1 and `fetch`),
 * compatible with Cloudflare Workers, Tencent SCF, and Node >= 20.
 *
 * When ready to enable:
 * 1. Create a private COS bucket in Tencent Cloud (e.g. `cslite-releases-1250000000` in `ap-guangzhou`).
 * 2. Configure `TENCENT_COS_BUCKET`, `TENCENT_COS_REGION`, `TENCENT_COS_SECRET_ID`, `TENCENT_COS_SECRET_KEY`.
 * 3. Either stream via `createTencentCosDemoStore(cfg)` or issue a short-lived presigned URL
 *    with `createCosPresignedUrl(cfg, key, 60)` to avoid proxying binary traffic through SCF.
 */

import type {
  ReleaseObjectStore,
  ReleasePutMetadata,
  ReleaseStoredObject,
} from './release-storage';

export interface TencentCosDemoConfig {
  /** COS bucket name with APPID suffix, e.g. `cslite-releases-1250000000` */
  bucket: string;
  /** COS region, e.g. `ap-guangzhou`, `ap-shanghai` */
  region: string;
  secretId: string;
  secretKey: string;
  /** Optional custom scheme (`http` or `https`), defaults to `https` */
  scheme?: 'http' | 'https';
  /** Optional custom domain, defaults to `<bucket>.cos.<region>.myqcloud.com` */
  customHost?: string;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha1Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(input));
  return toHex(digest);
}

async function hmacSha1Hex(key: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(key),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
  return toHex(sig);
}

function encodeCosPath(key: string): string {
  return `/${key.replace(/^\/+/, '')}`;
}

/**
 * Generates a Tencent Cloud COS V5 Authorization signature string.
 * Spec: https://cloud.tencent.com/document/product/436/7778
 */
export async function buildCosAuthorization(params: {
  secretId: string;
  secretKey: string;
  method: 'GET' | 'PUT' | 'HEAD';
  pathname: string;
  headers: Record<string, string>;
  nowSeconds?: number;
  ttlSeconds?: number;
}): Promise<string> {
  const start = Math.floor(params.nowSeconds ?? Date.now() / 1000);
  const end = start + (params.ttlSeconds ?? 120);
  const keyTime = `${start};${end}`;

  const signKey = await hmacSha1Hex(params.secretKey, keyTime);

  const normalizedHeaders = Object.entries(params.headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const headerList = normalizedHeaders.map(([k]) => encodeURIComponent(k).toLowerCase()).join(';');
  const httpHeaders = normalizedHeaders
    .map(([k, v]) => `${encodeURIComponent(k).toLowerCase()}=${encodeURIComponent(v)}`)
    .join('&');

  const httpString = `${params.method.toLowerCase()}\n${params.pathname}\n\n${httpHeaders}\n`;
  const stringToSign = `sha1\n${keyTime}\n${await sha1Hex(httpString)}\n`;
  const signature = await hmacSha1Hex(signKey, stringToSign);

  return [
    'q-sign-algorithm=sha1',
    `q-ak=${params.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList}`,
    'q-url-param-list=',
    `q-signature=${signature}`,
  ].join('&');
}

/**
 * Generates a short-lived presigned GET URL (useful when SCF returns a 302 redirect
 * to avoid SCF outbound bandwidth charges).
 */
export async function createCosPresignedUrl(
  cfg: TencentCosDemoConfig,
  key: string,
  expiresSeconds: number = 60,
): Promise<string> {
  const host = cfg.customHost || `${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
  const scheme = cfg.scheme ?? 'https';
  const pathname = encodeCosPath(key);
  const auth = await buildCosAuthorization({
    secretId: cfg.secretId,
    secretKey: cfg.secretKey,
    method: 'GET',
    pathname,
    headers: { host },
    ttlSeconds: expiresSeconds,
  });
  return `${scheme}://${host}${pathname}?${auth}`;
}

/**
 * Demo `ReleaseObjectStore` backed by Tencent Cloud COS REST API.
 * Not registered in production routes yet.
 */
export function createTencentCosDemoStore(cfg: TencentCosDemoConfig): ReleaseObjectStore {
  const host = cfg.customHost || `${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
  const scheme = cfg.scheme ?? 'https';

  return {
    kind: 'tencent-cos-demo',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const pathname = encodeCosPath(key);
      const auth = await buildCosAuthorization({
        secretId: cfg.secretId,
        secretKey: cfg.secretKey,
        method: 'GET',
        pathname,
        headers: { host },
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'GET',
        headers: { Host: host, Authorization: auth },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return null;
      if (!res.ok || !res.body) {
        throw new Error(`Tencent COS GET ${pathname} failed: HTTP ${res.status}`);
      }
      const sizeHdr = res.headers.get('content-length');
      const parsedSize = sizeHdr ? Number.parseInt(sizeHdr, 10) : undefined;
      return {
        body: res.body as ReadableStream<Uint8Array>,
        size: Number.isFinite(parsedSize) ? parsedSize : undefined,
        etag: res.headers.get('etag') ?? undefined,
        sha256: res.headers.get('x-cos-meta-sha256') ?? undefined,
        contentType: res.headers.get('content-type') ?? undefined,
      };
    },
    async put(
      key: string,
      data: ArrayBuffer | Uint8Array,
      meta?: ReleasePutMetadata,
    ): Promise<void> {
      const pathname = encodeCosPath(key);
      const headers: Record<string, string> = {
        host,
        'content-type': meta?.contentType ?? 'application/octet-stream',
      };
      if (meta?.sha256) {
        headers['x-cos-meta-sha256'] = meta.sha256;
      }
      const auth = await buildCosAuthorization({
        secretId: cfg.secretId,
        secretKey: cfg.secretKey,
        method: 'PUT',
        pathname,
        headers,
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'PUT',
        headers: {
          ...headers,
          Authorization: auth,
        },
        body: data,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`Tencent COS PUT ${pathname} failed: HTTP ${res.status}`);
      }
    },
  };
}
