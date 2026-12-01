import type { AppConfig } from '../config';
import type { ReleaseObjectStore } from './release-storage';

const MAX_RELEASE_ASSET_BYTES = 32 * 1024 * 1024;
const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ASSET_NAME_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function normalizeReleaseVersion(
  rawVersion: string,
  fallbackAgentVersion?: string,
): string | null {
  const v = rawVersion.trim();
  if (!v) return null;
  if (v === 'latest') {
    const fb = (fallbackAgentVersion ?? '').trim();
    if (fb && SEMVER_TAG_RE.test(fb)) {
      return fb.startsWith('v') ? fb : `v${fb}`;
    }
    return 'latest';
  }
  if (!SEMVER_TAG_RE.test(v)) return null;
  return v.startsWith('v') ? v : `v${v}`;
}

export function isAllowedReleaseAsset(rawAsset: string): boolean {
  const name = rawAsset.trim();
  if (!ASSET_NAME_RE.test(name)) return false;
  if (name.includes('..')) return false;
  return name.startsWith('cslite-') || name === 'SHA256SUMS.txt';
}

async function computeSha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export interface FetchOrFillReleaseResult {
  body?: ReadableStream<Uint8Array> | ArrayBuffer | Uint8Array;
  redirectUrl?: string;
  contentType: string;
  size?: number;
  sha256?: string;
  cacheStatus: 'HIT' | 'MISS' | 'BYPASS';
}

/**
 * Serves a release asset from `releaseStore` (Cloudflare R2 / COS / OSS / S3) when present.
 * When `directRedirect` is true and the store supports presigned URLs, returns a 60s
 * presigned `redirectUrl` (302) so binary traffic bypasses the backend/SCF.
 * On cache miss, downloads from GitHub Releases, computes SHA-256, stores it
 * back into the object store, and returns the payload or presigned URL.
 */
export async function fetchOrFillReleaseAsset(params: {
  config: AppConfig;
  releaseStore?: ReleaseObjectStore;
  version: string;
  asset: string;
  directRedirect?: boolean;
  preferredScheme?: 'http' | 'https';
}): Promise<FetchOrFillReleaseResult> {
  const { config, releaseStore, version, asset, directRedirect, preferredScheme } = params;
  const objectKey = `releases/${version}/${asset}`;
  const defaultContentType =
    asset === 'SHA256SUMS.txt' ? 'text/plain; charset=utf-8' : 'application/octet-stream';

  if (releaseStore) {
    if (directRedirect && releaseStore.getPresignedGetUrl) {
      try {
        const exists = releaseStore.head
          ? await releaseStore.head(objectKey)
          : Boolean(await releaseStore.get(objectKey));
        if (exists) {
          const redirectUrl = await releaseStore.getPresignedGetUrl(
            objectKey,
            60,
            preferredScheme,
          );
          if (redirectUrl) {
            return {
              redirectUrl,
              contentType: defaultContentType,
              cacheStatus: 'HIT',
            };
          }
        }
      } catch {
        // Fallback to backend proxy read if HEAD / presign fails
      }
    }
    const cached = await releaseStore.get(objectKey);
    if (cached) {
      return {
        body: cached.body,
        contentType: cached.contentType || defaultContentType,
        size: cached.size,
        sha256: cached.sha256,
        cacheStatus: 'HIT',
      };
    }
  }

  const repo = config.githubRepo || 'XRSec/Cslite';
  const upstreamUrl =
    version === 'latest'
      ? `https://github.com/${repo}/releases/latest/download/${encodeURIComponent(asset)}`
      : `https://github.com/${repo}/releases/download/${encodeURIComponent(version)}/${encodeURIComponent(asset)}`;

  const headers: Record<string, string> = {
    'User-Agent': `CSLite-Server/${config.version || '4.0.0'}`,
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }

  const upstream = await fetch(upstreamUrl, {
    headers,
    redirect: 'follow',
    signal: AbortSignal.timeout(30_000),
  });

  if (upstream.status === 404) {
    throw new ReleaseAssetError(404, `Release asset not found: ${version}/${asset}`);
  }
  if (!upstream.ok) {
    throw new ReleaseAssetError(
      502,
      `Upstream GitHub Release returned HTTP ${upstream.status} for ${version}/${asset}`,
    );
  }

  const declaredLen = upstream.headers.get('content-length');
  if (declaredLen) {
    const parsed = Number.parseInt(declaredLen, 10);
    if (Number.isFinite(parsed) && parsed > MAX_RELEASE_ASSET_BYTES) {
      throw new ReleaseAssetError(502, 'Upstream release asset exceeds size limit');
    }
  }

  const buf = await upstream.arrayBuffer();
  if (buf.byteLength === 0) {
    throw new ReleaseAssetError(502, 'Upstream release asset is empty');
  }
  if (buf.byteLength > MAX_RELEASE_ASSET_BYTES) {
    throw new ReleaseAssetError(502, 'Upstream release asset exceeds size limit');
  }

  const sha256 = await computeSha256Hex(buf);
  const contentType = upstream.headers.get('content-type') || defaultContentType;

  if (releaseStore) {
    await releaseStore.put(objectKey, buf, { contentType, sha256 });
    if (directRedirect && releaseStore.getPresignedGetUrl) {
      try {
        const redirectUrl = await releaseStore.getPresignedGetUrl(
          objectKey,
          60,
          preferredScheme,
        );
        if (redirectUrl) {
          return {
            redirectUrl,
            contentType,
            size: buf.byteLength,
            sha256,
            cacheStatus: 'MISS',
          };
        }
      } catch {
        // Fallback to returning downloaded buffer directly
      }
    }
    return {
      body: buf,
      contentType,
      size: buf.byteLength,
      sha256,
      cacheStatus: 'MISS',
    };
  }

  return {
    body: buf,
    contentType,
    size: buf.byteLength,
    sha256,
    cacheStatus: 'BYPASS',
  };
}

export class ReleaseAssetError extends Error {
  constructor(
    public readonly httpStatus: 404 | 502,
    message: string,
  ) {
    super(message);
  }
}

export interface PruneReleaseSummary {
  deleted_versions: string[];
  deleted_keys: number;
}

function parseSemverTuple(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(ver.trim());
  if (!m) return null;
  return [
    Number.parseInt(m[1]!, 10),
    Number.parseInt(m[2]!, 10),
    Number.parseInt(m[3]!, 10),
  ];
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = parseSemverTuple(a);
  const pb = parseSemverTuple(b);
  if (pa && pb) {
    for (let i = 0; i < 3; i++) {
      if (pa[i]! !== pb[i]!) return pb[i]! - pa[i]!;
    }
    return b.localeCompare(a);
  }
  if (pa) return -1;
  if (pb) return 1;
  return b.localeCompare(a);
}

/**
 * Keeps only the newest `maxVersions` under `releases/<version>/...` when the
 * underlying store supports `listKeys` and `deleteKeys` (e.g. Cloudflare R2).
 */
export async function pruneOldReleaseVersions(
  releaseStore: ReleaseObjectStore | undefined,
  maxVersions: number,
): Promise<PruneReleaseSummary> {
  if (!releaseStore || maxVersions <= 0 || !releaseStore.listKeys || !releaseStore.deleteKeys) {
    return { deleted_versions: [], deleted_keys: 0 };
  }

  const allKeys = await releaseStore.listKeys('releases/');
  const byVersion = new Map<string, string[]>();
  for (const key of allKeys) {
    const rest = key.slice('releases/'.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const ver = rest.slice(0, slash);
    const arr = byVersion.get(ver) ?? [];
    arr.push(key);
    byVersion.set(ver, arr);
  }

  const versions = [...byVersion.keys()].sort(compareVersionsDesc);
  if (versions.length <= maxVersions) {
    return { deleted_versions: [], deleted_keys: 0 };
  }

  const staleVersions = versions.slice(maxVersions);
  const keysToDelete: string[] = [];
  for (const v of staleVersions) {
    keysToDelete.push(...(byVersion.get(v) ?? []));
  }
  const deleted_keys = await releaseStore.deleteKeys(keysToDelete);
  return { deleted_versions: staleVersions, deleted_keys };
}

export interface SyncReleaseSummary {
  version: string;
  total: number;
  synced: string[];
  skipped: string[];
  failed: Array<{ asset: string; error: string }>;
  pruned?: PruneReleaseSummary;
}

/**
 * Fetches the release asset list from GitHub and populates any missing objects
 * into `releaseStore` (Cloudflare R2).
 */
export async function syncReleaseAssetsToStore(params: {
  config: AppConfig;
  releaseStore: ReleaseObjectStore;
  rawVersion?: string;
  maxVersions?: number;
}): Promise<SyncReleaseSummary> {
  const { config, releaseStore, rawVersion, maxVersions } = params;
  const requested = (rawVersion ?? '').trim() || 'latest';
  if (requested !== 'latest' && !SEMVER_TAG_RE.test(requested)) {
    throw new ReleaseAssetError(404, `Invalid release version: ${requested}`);
  }

  const repo = config.githubRepo || 'XRSec/Cslite';
  const apiUrl =
    requested === 'latest'
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(requested.startsWith('v') ? requested : `v${requested}`)}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `CSLite-Server/${config.version || '4.0.0'}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }

  const metaRes = await fetch(apiUrl, {
    headers,
    signal: AbortSignal.timeout(10_000),
  });
  if (metaRes.status === 404) {
    throw new ReleaseAssetError(404, `GitHub release not found: ${requested}`);
  }
  if (!metaRes.ok) {
    throw new ReleaseAssetError(502, `GitHub release API returned HTTP ${metaRes.status}`);
  }

  const payload = (await metaRes.json()) as {
    tag_name?: unknown;
    assets?: Array<{ name?: unknown }>;
  };
  const tagName =
    typeof payload.tag_name === 'string' && payload.tag_name.trim()
      ? payload.tag_name.trim()
      : requested;
  const resolvedVersion = normalizeReleaseVersion(tagName) ?? tagName;

  const assetNames: string[] = [];
  if (Array.isArray(payload.assets)) {
    for (const item of payload.assets) {
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (name && isAllowedReleaseAsset(name)) {
        assetNames.push(name);
      }
    }
  }

  const synced: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ asset: string; error: string }> = [];

  for (const asset of assetNames) {
    const objectKey = `releases/${resolvedVersion}/${asset}`;
    try {
      const existing = await releaseStore.get(objectKey);
      if (existing) {
        skipped.push(asset);
        continue;
      }
      await fetchOrFillReleaseAsset({
        config,
        releaseStore,
        version: resolvedVersion,
        asset,
      });
      synced.push(asset);
    } catch (err) {
      failed.push({
        asset,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const pruned =
    typeof maxVersions === 'number' && maxVersions > 0
      ? await pruneOldReleaseVersions(releaseStore, maxVersions)
      : undefined;

  return {
    version: resolvedVersion,
    total: assetNames.length,
    synced,
    skipped,
    failed,
    ...(pruned && pruned.deleted_keys > 0 ? { pruned } : {}),
  };
}
