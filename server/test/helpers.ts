import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { createApp } from '../src/app';
import { buildConfig } from '../src/config';
import type { SqlDriver } from '../src/db/driver';
import { createNodeSqliteDriver } from '../src/db/node-sqlite';

const testDir = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(testDir, '..', '..');

export interface Envelope<T = unknown> {
  code: number;
  message: string;
  data: T;
}

const driversToClose: SqlDriver[] = [];

export function trackDriver(driver: SqlDriver): void {
  driversToClose.push(driver);
}

export async function setupTestApp(overrides: Record<string, string | undefined> = {}) {
  const driver = await createNodeSqliteDriver(':memory:');
  driversToClose.push(driver);
  const config = buildConfig(
    {
      CSLITE_ADMIN_USERNAME: 'admin',
      CSLITE_ADMIN_PASSWORD: 'admin',
      CSLITE_HEARTBEAT_INTERVAL: '60',
      CSLITE_POLL_INTERVAL: '10',
      ...overrides,
    },
    'node',
  );
  const app = createApp(driver, config);
  return { app, driver, config };
}

export async function reqJson<T = unknown>(
  app: ReturnType<typeof createApp>,
  reqPath: string,
  init: RequestInit = {},
): Promise<{ res: Response; body: Envelope<T> }> {
  const res = await app.request(reqPath, init);
  const body = (await res.json()) as Envelope<T>;
  return { res, body };
}

export function extractCookieValue(setCookie: string | null, name = 'cslite_session'): string {
  if (!setCookie) return '';
  const match = new RegExp(`${name}=([^;]+)`).exec(setCookie);
  return match?.[1] ?? '';
}

export function registerTestCleanup(): void {
  afterEach(async () => {
    while (driversToClose.length > 0) {
      const d = driversToClose.pop()!;
      await d.close?.();
    }
  });
}
