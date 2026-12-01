import type { ReleaseStorageProvider } from '../../../shared/types';
import type {
  ReleaseObjectStore,
  ReleasePutMetadata,
  ReleaseStoredObject,
} from './release-storage';
import { buildCosAuthorization, createCosPresignedUrl } from './tencent-cos-demo';

export interface StoredReleaseStorageSettings {
  provider: ReleaseStorageProvider;
  bucket: string;
  region: string;
  endpoint: string;
  custom_host: string;
  scheme: 'auto' | 'http' | 'https';
  prefix: string;
  path_style: boolean;
  direct_redirect: boolean;
  access_key: string;
  secret_key: string;
  max_versions: number;
  rate_limit_key_hourly: number;
  rate_limit_global_daily: number;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

async function sha256HexBytes(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const digest = await crypto.subtle.digest('SHA-256', view as BufferSource);
  return toHex(digest);
}

async function sha256HexStr(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return toHex(digest);
}

async function hmacSha256Raw(
  key: Uint8Array | ArrayBuffer,
  data: string,
): Promise<ArrayBuffer> {
  const keyBytes = key instanceof Uint8Array ? key : new Uint8Array(key);
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data));
}

async function hmacSha1Base64(secret: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(data));
  return toBase64(sig);
}

function applyKeyPrefix(prefix: string, key: string): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '');
  const cleanKey = key.replace(/^\/+/, '');
  if (!cleanPrefix || cleanKey === cleanPrefix || cleanKey.startsWith(`${cleanPrefix}/`)) {
    return cleanKey;
  }
  return `${cleanPrefix}/${cleanKey}`;
}

function encodeUriPathSegments(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function stripHostScheme(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

function resolveBackendScheme(scheme: 'auto' | 'http' | 'https'): 'http' | 'https' {
  return scheme === 'http' ? 'http' : 'https';
}

function resolveClientScheme(
  configured: 'auto' | 'http' | 'https',
  requestScheme?: 'http' | 'https',
): 'http' | 'https' {
  if (configured === 'http' || configured === 'https') return configured;
  return requestScheme ?? 'https';
}

// ============================================================================
// 1. Tencent Cloud COS (V5 Signature)
// ============================================================================

export function createTencentCosStore(cfg: StoredReleaseStorageSettings): ReleaseObjectStore {
  const host =
    stripHostScheme(cfg.custom_host) ||
    stripHostScheme(cfg.endpoint) ||
    `${cfg.bucket}.cos.${cfg.region}.myqcloud.com`;
  const scheme = resolveBackendScheme(cfg.scheme);

  return {
    kind: 'tencent-cos',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const auth = await buildCosAuthorization({
        secretId: cfg.access_key,
        secretKey: cfg.secret_key,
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
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const headers: Record<string, string> = {
        host,
        'content-type': meta?.contentType ?? 'application/octet-stream',
      };
      if (meta?.sha256) {
        headers['x-cos-meta-sha256'] = meta.sha256;
      }
      const auth = await buildCosAuthorization({
        secretId: cfg.access_key,
        secretKey: cfg.secret_key,
        method: 'PUT',
        pathname,
        headers,
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'PUT',
        headers: { ...headers, Authorization: auth },
        body: data,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`Tencent COS PUT ${pathname} failed: HTTP ${res.status}`);
      }
    },
    async head(key: string): Promise<boolean> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const auth = await buildCosAuthorization({
        secretId: cfg.access_key,
        secretKey: cfg.secret_key,
        method: 'HEAD',
        pathname,
        headers: { host },
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'HEAD',
        headers: { Host: host, Authorization: auth },
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    },
    async getPresignedGetUrl(
      key: string,
      expiresSeconds: number = 60,
      requestScheme?: 'http' | 'https',
    ): Promise<string> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      return createCosPresignedUrl(
        {
          bucket: cfg.bucket,
          region: cfg.region,
          secretId: cfg.access_key,
          secretKey: cfg.secret_key,
          scheme: resolveClientScheme(cfg.scheme, requestScheme),
          customHost: host,
        },
        fullKey,
        expiresSeconds,
      );
    },
  };
}

// ============================================================================
// 2. Aliyun OSS (OSS V1 HMAC-SHA1 Signature)
// ============================================================================

export async function buildAliyunOssAuthorization(params: {
  accessKeyId: string;
  accessKeySecret: string;
  method: 'GET' | 'PUT' | 'HEAD';
  bucket: string;
  objectKey: string;
  date: string;
  contentType?: string;
  ossHeaders?: Record<string, string>;
}): Promise<string> {
  const canonicalOssHeaders = Object.entries(params.ossHeaders ?? {})
    .map(([k, v]) => [k.toLowerCase(), v.trim()] as const)
    .filter(([k]) => k.startsWith('x-oss-'))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${v}\n`)
    .join('');

  const cleanKey = params.objectKey.replace(/^\/+/, '');
  const canonicalResource = `/${params.bucket}/${cleanKey}`;
  const stringToSign = [
    params.method,
    '', // Content-MD5
    params.contentType ?? '',
    params.date,
    `${canonicalOssHeaders}${canonicalResource}`,
  ].join('\n');

  const sig = await hmacSha1Base64(params.accessKeySecret, stringToSign);
  return `OSS ${params.accessKeyId}:${sig}`;
}

export function createAliyunOssStore(cfg: StoredReleaseStorageSettings): ReleaseObjectStore {
  const rawEndpoint = stripHostScheme(cfg.endpoint);
  const regionHost = cfg.region ? `oss-${cfg.region}.aliyuncs.com` : 'oss-cn-hangzhou.aliyuncs.com';
  const host =
    stripHostScheme(cfg.custom_host) ||
    (rawEndpoint
      ? rawEndpoint.startsWith(`${cfg.bucket}.`)
        ? rawEndpoint
        : `${cfg.bucket}.${rawEndpoint}`
      : `${cfg.bucket}.${regionHost}`);
  const scheme = resolveBackendScheme(cfg.scheme);

  return {
    kind: 'aliyun-oss',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const date = new Date().toUTCString();
      const auth = await buildAliyunOssAuthorization({
        accessKeyId: cfg.access_key,
        accessKeySecret: cfg.secret_key,
        method: 'GET',
        bucket: cfg.bucket,
        objectKey: fullKey,
        date,
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'GET',
        headers: {
          Host: host,
          Date: date,
          Authorization: auth,
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return null;
      if (!res.ok || !res.body) {
        throw new Error(`Aliyun OSS GET ${pathname} failed: HTTP ${res.status}`);
      }
      const sizeHdr = res.headers.get('content-length');
      const parsedSize = sizeHdr ? Number.parseInt(sizeHdr, 10) : undefined;
      return {
        body: res.body as ReadableStream<Uint8Array>,
        size: Number.isFinite(parsedSize) ? parsedSize : undefined,
        etag: res.headers.get('etag') ?? undefined,
        sha256: res.headers.get('x-oss-meta-sha256') ?? undefined,
        contentType: res.headers.get('content-type') ?? undefined,
      };
    },
    async put(
      key: string,
      data: ArrayBuffer | Uint8Array,
      meta?: ReleasePutMetadata,
    ): Promise<void> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const date = new Date().toUTCString();
      const contentType = meta?.contentType ?? 'application/octet-stream';
      const ossHeaders: Record<string, string> = {};
      if (meta?.sha256) {
        ossHeaders['x-oss-meta-sha256'] = meta.sha256;
      }
      const auth = await buildAliyunOssAuthorization({
        accessKeyId: cfg.access_key,
        accessKeySecret: cfg.secret_key,
        method: 'PUT',
        bucket: cfg.bucket,
        objectKey: fullKey,
        date,
        contentType,
        ossHeaders,
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'PUT',
        headers: {
          Host: host,
          Date: date,
          'Content-Type': contentType,
          ...ossHeaders,
          Authorization: auth,
        },
        body: data,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`Aliyun OSS PUT ${pathname} failed: HTTP ${res.status}`);
      }
    },
    async head(key: string): Promise<boolean> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const pathname = `/${fullKey}`;
      const date = new Date().toUTCString();
      const auth = await buildAliyunOssAuthorization({
        accessKeyId: cfg.access_key,
        accessKeySecret: cfg.secret_key,
        method: 'HEAD',
        bucket: cfg.bucket,
        objectKey: fullKey,
        date,
      });
      const res = await fetch(`${scheme}://${host}${pathname}`, {
        method: 'HEAD',
        headers: { Host: host, Date: date, Authorization: auth },
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    },
    async getPresignedGetUrl(
      key: string,
      expiresSeconds: number = 60,
      requestScheme?: 'http' | 'https',
    ): Promise<string> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const cleanKey = fullKey.replace(/^\/+/, '');
      const expires = Math.floor(Date.now() / 1000) + expiresSeconds;
      const canonicalResource = `/${cfg.bucket}/${cleanKey}`;
      const stringToSign = `GET\n\n\n${expires}\n${canonicalResource}`;
      const signature = await hmacSha1Base64(cfg.secret_key, stringToSign);
      const qs = new URLSearchParams({
        OSSAccessKeyId: cfg.access_key,
        Expires: String(expires),
        Signature: signature,
      });
      const outScheme = resolveClientScheme(cfg.scheme, requestScheme);
      return `${outScheme}://${host}/${cleanKey}?${qs.toString()}`;
    },
  };
}

// ============================================================================
// 3. Generic AWS S3 / Bitiful / MinIO / R2 S3 API (Signature V4)
// ============================================================================

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

export async function buildAwsS3V4Headers(params: {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  method: 'GET' | 'PUT' | 'HEAD';
  host: string;
  canonicalUri: string;
  payloadHash: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Promise<Record<string, string>> {
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const region = params.region.trim() || 'us-east-1';

  const hdrs: Record<string, string> = {
    host: params.host,
    'x-amz-content-sha256': params.payloadHash,
    'x-amz-date': amzDate,
  };
  for (const [k, v] of Object.entries(params.extraHeaders ?? {})) {
    hdrs[k.toLowerCase()] = v.trim();
  }

  const sortedKeys = Object.keys(hdrs).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${hdrs[k]}\n`).join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    params.method,
    encodeUriPathSegments(params.canonicalUri),
    '',
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256HexStr(canonicalRequest),
  ].join('\n');

  const enc = new TextEncoder();
  const kDate = await hmacSha256Raw(enc.encode(`AWS4${params.secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256Raw(kDate, region);
  const kService = await hmacSha256Raw(kRegion, 's3');
  const kSigning = await hmacSha256Raw(kService, 'aws4_request');
  const signature = toHex(await hmacSha256Raw(kSigning, stringToSign));

  return {
    ...hdrs,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function createAwsS3Store(cfg: StoredReleaseStorageSettings): ReleaseObjectStore {
  const region = cfg.region.trim() || 'us-east-1';
  const rawEndpoint = stripHostScheme(cfg.endpoint);
  const baseHost = rawEndpoint || `s3.${region}.amazonaws.com`;
  const customHost = stripHostScheme(cfg.custom_host);
  const scheme = resolveBackendScheme(cfg.scheme);

  const resolveHostAndUri = (fullKey: string): { host: string; uri: string } => {
    const cleanKey = fullKey.replace(/^\/+/, '');
    if (customHost) {
      return {
        host: customHost,
        uri: cfg.path_style ? `/${cfg.bucket}/${cleanKey}` : `/${cleanKey}`,
      };
    }
    if (cfg.path_style) {
      return {
        host: baseHost,
        uri: `/${cfg.bucket}/${cleanKey}`,
      };
    }
    const host = baseHost.startsWith(`${cfg.bucket}.`) ? baseHost : `${cfg.bucket}.${baseHost}`;
    return {
      host,
      uri: `/${cleanKey}`,
    };
  };

  return {
    kind: 'aws-s3',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const { host, uri } = resolveHostAndUri(fullKey);
      const signed = await buildAwsS3V4Headers({
        accessKeyId: cfg.access_key,
        secretAccessKey: cfg.secret_key,
        region,
        method: 'GET',
        host,
        canonicalUri: uri,
        payloadHash: 'UNSIGNED-PAYLOAD',
      });
      const res = await fetch(`${scheme}://${host}${uri}`, {
        method: 'GET',
        headers: signed,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return null;
      if (!res.ok || !res.body) {
        throw new Error(`S3 GET ${uri} failed: HTTP ${res.status}`);
      }
      const sizeHdr = res.headers.get('content-length');
      const parsedSize = sizeHdr ? Number.parseInt(sizeHdr, 10) : undefined;
      return {
        body: res.body as ReadableStream<Uint8Array>,
        size: Number.isFinite(parsedSize) ? parsedSize : undefined,
        etag: res.headers.get('etag') ?? undefined,
        sha256: res.headers.get('x-amz-meta-sha256') ?? undefined,
        contentType: res.headers.get('content-type') ?? undefined,
      };
    },
    async put(
      key: string,
      data: ArrayBuffer | Uint8Array,
      meta?: ReleasePutMetadata,
    ): Promise<void> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const { host, uri } = resolveHostAndUri(fullKey);
      const payloadHash = await sha256HexBytes(data);
      const extraHeaders: Record<string, string> = {
        'content-type': meta?.contentType ?? 'application/octet-stream',
      };
      if (meta?.sha256) {
        extraHeaders['x-amz-meta-sha256'] = meta.sha256;
      }
      const signed = await buildAwsS3V4Headers({
        accessKeyId: cfg.access_key,
        secretAccessKey: cfg.secret_key,
        region,
        method: 'PUT',
        host,
        canonicalUri: uri,
        payloadHash,
        extraHeaders,
      });
      const res = await fetch(`${scheme}://${host}${uri}`, {
        method: 'PUT',
        headers: signed,
        body: data,
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`S3 PUT ${uri} failed: HTTP ${res.status}`);
      }
    },
    async head(key: string): Promise<boolean> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const { host, uri } = resolveHostAndUri(fullKey);
      const signed = await buildAwsS3V4Headers({
        accessKeyId: cfg.access_key,
        secretAccessKey: cfg.secret_key,
        region,
        method: 'HEAD',
        host,
        canonicalUri: uri,
        payloadHash: 'UNSIGNED-PAYLOAD',
      });
      const res = await fetch(`${scheme}://${host}${uri}`, {
        method: 'HEAD',
        headers: signed,
        signal: AbortSignal.timeout(10_000),
      });
      return res.ok;
    },
    async getPresignedGetUrl(
      key: string,
      expiresSeconds: number = 60,
      requestScheme?: 'http' | 'https',
    ): Promise<string> {
      const fullKey = applyKeyPrefix(cfg.prefix, key);
      const { host, uri } = resolveHostAndUri(fullKey);
      const { amzDate, dateStamp } = formatAmzDate(new Date());
      const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
      const queryParams: Array<[string, string]> = [
        ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
        ['X-Amz-Credential', `${cfg.access_key}/${credentialScope}`],
        ['X-Amz-Date', amzDate],
        ['X-Amz-Expires', String(expiresSeconds)],
        ['X-Amz-SignedHeaders', 'host'],
      ];
      const canonicalQuery = queryParams
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&');
      const canonicalRequest = [
        'GET',
        encodeUriPathSegments(uri),
        canonicalQuery,
        `host:${host}\n`,
        'host',
        'UNSIGNED-PAYLOAD',
      ].join('\n');
      const stringToSign = [
        'AWS4-HMAC-SHA256',
        amzDate,
        credentialScope,
        await sha256HexStr(canonicalRequest),
      ].join('\n');
      const enc = new TextEncoder();
      const kDate = await hmacSha256Raw(enc.encode(`AWS4${cfg.secret_key}`), dateStamp);
      const kRegion = await hmacSha256Raw(kDate, region);
      const kService = await hmacSha256Raw(kRegion, 's3');
      const kSigning = await hmacSha256Raw(kService, 'aws4_request');
      const signature = toHex(await hmacSha256Raw(kSigning, stringToSign));
      const outScheme = resolveClientScheme(cfg.scheme, requestScheme);
      return `${outScheme}://${host}${uri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
    },
  };
}

// ============================================================================
// Resolver
// ============================================================================

export function resolveActiveReleaseStore(
  storageCfg: StoredReleaseStorageSettings,
  fallbackR2Store?: ReleaseObjectStore,
): ReleaseObjectStore | undefined {
  switch (storageCfg.provider) {
    case 'github':
      return undefined;
    case 'r2':
      return fallbackR2Store;
    case 'tencent_cos':
      if (!storageCfg.bucket || !storageCfg.access_key || !storageCfg.secret_key) {
        return undefined;
      }
      return createTencentCosStore(storageCfg);
    case 'aliyun_oss':
      if (!storageCfg.bucket || !storageCfg.access_key || !storageCfg.secret_key) {
        return undefined;
      }
      return createAliyunOssStore(storageCfg);
    case 's3':
      if (!storageCfg.bucket || !storageCfg.access_key || !storageCfg.secret_key) {
        return undefined;
      }
      return createAwsS3Store(storageCfg);
    default:
      return fallbackR2Store;
  }
}
