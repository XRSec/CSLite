import { Hono, type Context } from 'hono';
import { ErrorCode } from '../../shared/types';
import { buildConfig, type AppConfig, type RuntimeKind } from './config';
import type { SqlDriver } from './db/driver';
import { ensureMigrated } from './db/migrate';
import { renderAuthCodeErrorHtml, renderAuthCodeResultHtml } from './lib/auth-code-page';
import { redeemAuthCode } from './lib/auth-codes';
import { constantTimeEqual } from './lib/crypto';
import type { ReleaseObjectStore } from './lib/release-storage';
import { fail, getAgentOrigin, getRequestOrigin, HttpApiError, ok } from './lib/response';
import type { AppEnv } from './middleware/auth';
import { createAgentRoutes } from './routes/agent';
import { createAuthRoutes } from './routes/auth';
import { createCommandRoutes } from './routes/commands';
import { createDeviceRoutes } from './routes/devices';
import { createGroupRoutes } from './routes/groups';
import { createLogRoutes } from './routes/logs';
import { createMcpHttpRoutes, registerMcpDiscoveryRoutes } from './routes/mcp';
import { createSystemRoutes } from './routes/system';
import {
  AGENT_LITE_PS1,
  AGENT_LITE_SH,
  INSTALL_ANDROID_SH,
  INSTALL_UNIX_SH,
  INSTALL_WINDOWS_PS1,
  OPENWRT_INIT_SH,
  UPGRADE_UNIX_SH,
  UPGRADE_WINDOWS_PS1,
} from './scripts-bundle';
import { UI_CSS, UI_CSS_NAME, UI_HTML, UI_JS, UI_JS_NAME } from './ui-bundle';

export { buildConfig, type AppConfig, type RuntimeKind };

const UI_CACHE_CONTROL = 'public, max-age=60, must-revalidate, no-transform';
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable, no-transform';

/** Computes a deterministic quoted ETag for static text without Node-only crypto APIs. */
function computeStaticEtag(content: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return `W/"${content.length.toString(16)}-${h1.toString(16)}${h2.toString(16)}"`;
}

const UI_ETAG = computeStaticEtag(UI_HTML);
const UI_JS_ETAG = computeStaticEtag(UI_JS);
const UI_CSS_ETAG = computeStaticEtag(UI_CSS);

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === '*') return true;
  const normalizedTarget = etag.replace(/^W\//i, '');
  return trimmed.split(',').some((candidate) => {
    const token = candidate.trim().replace(/^W\//i, '');
    return token === normalizedTarget;
  });
}

const AGENT_PLAIN_HTTP_EXACT = new Set([
  '/health',
  '/i',
  '/install.sh',
  '/u',
  '/upgrade.sh',
  '/i.ps1',
  '/install.ps1',
  '/u.ps1',
  '/upgrade.ps1',
  '/ia',
  '/install-android.sh',
  '/agent-lite.sh',
  '/agent-lite.ps1',
]);

function isAgentPlainHttpPath(pathname: string): boolean {
  if (AGENT_PLAIN_HTTP_EXACT.has(pathname)) return true;
  if (pathname.startsWith('/api/agent/')) return true;
  if (pathname.startsWith('/openwrt/')) return true;
  if (/^\/t-\d{6}$/i.test(pathname)) return true;
  return false;
}

function isPlainHttpRequest(c: Context): boolean {
  const xfp = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (xfp === 'http') return true;
  if (xfp === 'https') return false;
  return c.req.url.startsWith('http://');
}

export interface AppDependencies {
  releaseStore?: ReleaseObjectStore;
}

/**
 * Creates the portable Web-Standards Hono application.
 * Zero Node-only or MySQL imports are permitted here so Cloudflare Workers bundle cleanly.
 */
export function createApp(
  driver: SqlDriver,
  config: AppConfig,
  deps?: AppDependencies,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use('*', async (c, next) => {
    c.set('driver', driver);
    c.set('config', config);
    if (deps?.releaseStore) {
      c.set('releaseStore', deps.releaseStore);
    }
    if (config.originSecret) {
      const supplied = c.req.header(config.originSecretHeader) ?? '';
      if (!supplied || !constantTimeEqual(supplied, config.originSecret)) {
        return new Response(null, {
          status: 403,
          headers: { 'Cache-Control': 'no-store' },
        });
      }
    }
    if (config.forceWebHttps && isPlainHttpRequest(c)) {
      try {
        const reqUrl = new URL(c.req.url);
        if (!isAgentPlainHttpPath(reqUrl.pathname)) {
          const targetBase = config.publicBaseUrl?.startsWith('https://')
            ? config.publicBaseUrl
            : `https://${reqUrl.host}`;
          return c.redirect(`${targetBase}${reqUrl.pathname}${reqUrl.search}`, 301);
        }
      } catch {
        // ignore malformed request URL
      }
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  });

  // Zero-CPU, zero-DB health check
  app.get('/health', (c) => {
    return ok(c, {
      status: 'ok',
      runtime: config.runtime,
      timestamp: new Date().toISOString(),
    });
  });

  // Ensure schema & admin seed once per driver ONLY on /api/*
  app.use('/api/*', async (c, next) => {
    await ensureMigrated(driver, config);
    await next();
    c.header('Cache-Control', 'no-store');
  });

  app.route('/api/auth', createAuthRoutes());
  app.route('/api/devices', createDeviceRoutes());
  app.route('/api/groups', createGroupRoutes());
  app.route('/api/commands', createCommandRoutes());
  app.route('/api/agent', createAgentRoutes());
  app.route('/api/logs', createLogRoutes());
  app.route('/api/system', createSystemRoutes());

  registerMcpDiscoveryRoutes(app);
  app.route('/mcp', createMcpHttpRoutes(app));

  app.all('/api/*', (c) => {
    return fail(c, ErrorCode.NOT_FOUND, 'API endpoint not found', 404);
  });

  const serveUi = (c: Context<AppEnv>) => {
    const headers = {
      'Cache-Control': UI_CACHE_CONTROL,
      ETag: UI_ETAG,
    };
    if (matchesIfNoneMatch(c.req.header('if-none-match'), UI_ETAG)) {
      return c.body(null, 304, headers);
    }
    return c.html(UI_HTML, 200, headers);
  };

  app.get('/', serveUi);
  app.get('/index.html', serveUi);
  app.get('/assets/:file', (c) => {
    const file = c.req.param('file') || '';
    const asset =
      file === UI_JS_NAME
        ? { body: UI_JS, type: 'application/javascript; charset=utf-8', etag: UI_JS_ETAG }
        : file === UI_CSS_NAME
          ? { body: UI_CSS, type: 'text/css; charset=utf-8', etag: UI_CSS_ETAG }
          : null;
    if (!asset) {
      return c.text('Not found', 404, { 'Cache-Control': 'no-store' });
    }
    const headers = {
      'Content-Type': asset.type,
      'Cache-Control': ASSET_CACHE_CONTROL,
      ETag: asset.etag,
    };
    if (matchesIfNoneMatch(c.req.header('if-none-match'), asset.etag)) {
      return c.body(null, 304, headers);
    }
    return c.body(asset.body, 200, headers);
  });

  const scriptRoutes: ReadonlyArray<readonly [string, string, string, boolean]> = [
    ['/i', INSTALL_UNIX_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/install.sh', INSTALL_UNIX_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/u', UPGRADE_UNIX_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/upgrade.sh', UPGRADE_UNIX_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/i.ps1', INSTALL_WINDOWS_PS1, 'text/plain; charset=utf-8', true],
    ['/install.ps1', INSTALL_WINDOWS_PS1, 'text/plain; charset=utf-8', true],
    ['/u.ps1', UPGRADE_WINDOWS_PS1, 'text/plain; charset=utf-8', true],
    ['/upgrade.ps1', UPGRADE_WINDOWS_PS1, 'text/plain; charset=utf-8', true],
    ['/ia', INSTALL_ANDROID_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/install-android.sh', INSTALL_ANDROID_SH, 'text/x-shellscript; charset=utf-8', true],
    ['/agent-lite.sh', AGENT_LITE_SH, 'text/x-shellscript; charset=utf-8', false],
    ['/agent-lite.ps1', AGENT_LITE_PS1, 'text/plain; charset=utf-8', false],
    ['/openwrt/cslite-agent.init', OPENWRT_INIT_SH, 'text/x-shellscript; charset=utf-8', false],
  ];

  for (const [routePath, template, contentType, bakeOrigin] of scriptRoutes) {
    app.get(routePath, (c) => {
      const origin = bakeOrigin ? getAgentOrigin(c) : '';
      const body = bakeOrigin
        ? template.replaceAll('__CSLITE_DEFAULT_SERVER__', () => origin)
        : template;
      return c.text(body, 200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      });
    });
  }

  app.get('/:slug', async (c, next) => {
    const slug = c.req.param('slug') || '';
    const m = /^t-(\d{6})$/i.exec(slug);
    if (!m) {
      return next();
    }
    if (c.req.method === 'HEAD') {
      return c.body(null, 405, { 'Cache-Control': 'no-store' });
    }

    await ensureMigrated(driver, config);
    const origin = getAgentOrigin(c);
    const res = await redeemAuthCode(driver, config, m[1]!, origin);

    const accept = (c.req.header('accept') || '').toLowerCase();
    const ua = (c.req.header('user-agent') || '').toLowerCase();
    const format = c.req.query('format') || '';
    const isCliUa = /\b(curl|wget|uclient-fetch|fetch|powershell|pwsh|httpie|libwww-perl)\b/.test(ua);
    const wantsHtml = format !== 'sh' && format !== 'env' && accept.includes('text/html') && !isCliUa;
    const secHeaders = {
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
    };

    if (!res.ok) {
      const status = res.reason === 'invalid_format' ? 400 : res.reason === 'mismatch' ? 401 : 410;
      if (format === 'env') {
        return c.text(`ERROR=${res.reason}\n`, status, secHeaders);
      }
      if (wantsHtml) {
        return c.html(renderAuthCodeErrorHtml(res.reason, res.remainingAttempts, origin), status, secHeaders);
      }
      return c.text('#!/bin/sh\necho "Error: auth code invalid, expired, or burned." >&2\nexit 1\n', status, {
        ...secHeaders,
        'Content-Type': 'text/x-shellscript; charset=utf-8',
      });
    }

    if (format === 'env') {
      return c.text(
        `CSLITE_API_KEY=${res.data.api_key}\nCSLITE_DEVICE_ID=${res.data.device_id}\n`,
        200,
        secHeaders,
      );
    }
    if (wantsHtml) {
      return c.html(renderAuthCodeResultHtml(res.data, origin), 200, secHeaders);
    }
    const body = INSTALL_UNIX_SH
      .replaceAll('__CSLITE_DEFAULT_SERVER__', () => origin)
      .replace('API_KEY=""', () => `API_KEY="${res.data.api_key}"`)
      .replace('DEVICE_ID=""', () => `DEVICE_ID="${res.data.device_id}"`);
    return c.text(body, 200, {
      ...secHeaders,
      'Content-Type': 'text/x-shellscript; charset=utf-8',
    });
  });

  app.onError((err, c) => {
    if (err instanceof HttpApiError) {
      return fail(c, err.code, err.message, err.status);
    }
    console.error('[cslite] Unhandled request error:', err);
    return fail(c, ErrorCode.INTERNAL_ERROR, 'Internal server error', 500);
  });

  app.notFound((c) => {
    if (c.req.path.startsWith('/api/')) {
      return fail(c, ErrorCode.NOT_FOUND, 'Not found', 404);
    }
    return serveUi(c);
  });

  return app;
}
