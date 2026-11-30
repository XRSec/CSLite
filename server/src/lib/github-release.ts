import type { AppConfig } from '../config';

const CACHE_TTL_OK_MS = 10 * 60 * 1000;
const CACHE_TTL_MISS_MS = 60 * 1000;

interface ReleaseCacheEntry {
  fetchedAt: number;
  found: boolean;
  digests: Record<string, string>;
}

const releaseCache = new Map<string, ReleaseCacheEntry>();

export interface ReleaseDigestLookup {
  found: boolean;
  digests: Record<string, string>;
}

interface GitHubReleaseAsset {
  name?: unknown;
  digest?: unknown;
}

interface GitHubReleasePayload {
  assets?: unknown;
}

function isVitestDefaultOffline(config: AppConfig): boolean {
  return (
    typeof process !== 'undefined' &&
    Boolean(process.env?.VITEST) &&
    !config.githubToken &&
    config.githubRepo === 'XRSec/Cslite'
  );
}

/**
 * Fetches and caches native GitHub Release asset SHA-256 digests (`asset.digest`).
 * Uses `CSLITE_GITHUB_TOKEN` / `GITHUB_TOKEN` when configured for 5000 req/hr quota.
 */
export async function fetchReleaseAssetDigests(
  config: AppConfig,
  version: string,
): Promise<ReleaseDigestLookup> {
  const cleanVer = version.trim();
  if (!cleanVer || isVitestDefaultOffline(config)) {
    return { found: true, digests: {} };
  }

  const repo = config.githubRepo || 'XRSec/Cslite';
  const cacheKey = `${repo}|${cleanVer}|${config.githubToken ? 'auth' : 'anon'}`;
  const now = Date.now();
  const cached = releaseCache.get(cacheKey);
  if (cached) {
    const ttl = cached.found ? CACHE_TTL_OK_MS : CACHE_TTL_MISS_MS;
    if (now - cached.fetchedAt < ttl) {
      return { found: cached.found, digests: cached.digests };
    }
  }

  const apiPath =
    cleanVer === 'latest'
      ? `https://api.github.com/repos/${repo}/releases/latest`
      : `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(cleanVer)}`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `CSLite-Server/${config.version || '4.0.0'}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (config.githubToken) {
    headers.Authorization = `Bearer ${config.githubToken}`;
  }

  try {
    const res = await fetch(apiPath, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) {
      const miss: ReleaseCacheEntry = { fetchedAt: now, found: false, digests: {} };
      releaseCache.set(cacheKey, miss);
      return { found: false, digests: {} };
    }
    if (!res.ok) {
      return { found: true, digests: cached?.digests ?? {} };
    }
    const payload = (await res.json()) as GitHubReleasePayload;
    const digests: Record<string, string> = {};
    if (Array.isArray(payload.assets)) {
      for (const rawAsset of payload.assets as GitHubReleaseAsset[]) {
        const name = typeof rawAsset.name === 'string' ? rawAsset.name.trim() : '';
        const digest = typeof rawAsset.digest === 'string' ? rawAsset.digest.trim() : '';
        const m = /^sha256:([0-9a-f]{64})$/i.exec(digest);
        if (name && m && name.startsWith('cslite-agent-') && !name.endsWith('.ipk')) {
          digests[name] = m[1]!.toLowerCase();
        }
      }
    }
    releaseCache.set(cacheKey, { fetchedAt: now, found: true, digests });
    return { found: true, digests };
  } catch {
    return { found: true, digests: cached?.digests ?? {} };
  }
}

export function clearReleaseDigestCache(): void {
  releaseCache.clear();
}

export function clearReleaseDigestCacheForTest(): void {
  releaseCache.clear();
}
