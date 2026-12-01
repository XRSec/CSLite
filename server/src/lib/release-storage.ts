import type { R2Bucket } from '@cloudflare/workers-types';

export interface ReleaseStoredObject {
  body: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array;
  size?: number;
  etag?: string;
  sha256?: string;
  contentType?: string;
}

export interface ReleasePutMetadata {
  contentType?: string;
  sha256?: string;
}

export interface ReleaseObjectStore {
  readonly kind: 'r2' | 'memory' | 'tencent-cos-demo' | 'tencent-cos' | 'aliyun-oss' | 'aws-s3';
  get(key: string): Promise<ReleaseStoredObject | null>;
  put(key: string, data: ArrayBuffer | Uint8Array, meta?: ReleasePutMetadata): Promise<void>;
  head?(key: string): Promise<boolean>;
  getPresignedGetUrl?(
    key: string,
    expiresSeconds?: number,
    scheme?: 'http' | 'https',
  ): Promise<string | null>;
  listKeys?(prefix: string): Promise<string[]>;
  deleteKeys?(keys: string[]): Promise<number>;
}

/**
 * Cloudflare R2 adapter for agent release artifact distribution.
 * Zero-egress-fee object storage bound via `env.RELEASES_BUCKET`.
 */
export function createR2ReleaseStore(bucket: R2Bucket): ReleaseObjectStore {
  return {
    kind: 'r2',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const obj = await bucket.get(key);
      if (!obj) return null;
      return {
        body: obj.body as unknown as ReadableStream<Uint8Array>,
        size: obj.size,
        etag: obj.httpEtag,
        sha256: obj.customMetadata?.sha256,
        contentType: obj.httpMetadata?.contentType,
      };
    },
    async put(
      key: string,
      data: ArrayBuffer | Uint8Array,
      meta?: ReleasePutMetadata,
    ): Promise<void> {
      await bucket.put(key, data, {
        httpMetadata: {
          contentType: meta?.contentType ?? 'application/octet-stream',
        },
        customMetadata: meta?.sha256 ? { sha256: meta.sha256 } : undefined,
      });
    },
    async listKeys(prefix: string): Promise<string[]> {
      const keys: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const listed = await bucket.list({ prefix, cursor, limit: 1000 });
        for (const obj of listed.objects) {
          keys.push(obj.key);
        }
        if (!listed.truncated || !listed.cursor) break;
        cursor = listed.cursor;
      }
      return keys;
    },
    async deleteKeys(keys: string[]): Promise<number> {
      if (keys.length === 0) return 0;
      for (let i = 0; i < keys.length; i += 1000) {
        await bucket.delete(keys.slice(i, i + 1000));
      }
      return keys.length;
    },
  };
}

/**
 * In-memory release store for unit tests and local fallback verification.
 */
export function createMemoryReleaseStore(): ReleaseObjectStore & {
  keys(): string[];
} {
  const map = new Map<string, { data: Uint8Array; sha256?: string; contentType?: string }>();
  return {
    kind: 'memory',
    async get(key: string): Promise<ReleaseStoredObject | null> {
      const entry = map.get(key);
      if (!entry) return null;
      return {
        body: entry.data.slice().buffer,
        size: entry.data.byteLength,
        sha256: entry.sha256,
        contentType: entry.contentType,
      };
    },
    async put(
      key: string,
      data: ArrayBuffer | Uint8Array,
      meta?: ReleasePutMetadata,
    ): Promise<void> {
      const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
      map.set(key, {
        data: bytes,
        sha256: meta?.sha256,
        contentType: meta?.contentType,
      });
    },
    async listKeys(prefix: string): Promise<string[]> {
      return [...map.keys()].filter((k) => k.startsWith(prefix));
    },
    async deleteKeys(keys: string[]): Promise<number> {
      let count = 0;
      for (const k of keys) {
        if (map.delete(k)) count += 1;
      }
      return count;
    },
    keys(): string[] {
      return [...map.keys()];
    },
  };
}
