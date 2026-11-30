import { Hono, type Context } from 'hono';
import { CsliteClient } from '../../../mcp/src/client';
import {
  createMcpServer,
  MCP_SERVER_INFO,
  MCP_TOOLS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from '../../../mcp/src/core';
import { ensureMigrated } from '../db/migrate';
import { getRequestOrigin } from '../lib/response';
import { requireAuth, type AppEnv } from '../middleware/auth';

const MCP_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version',
};

function buildServerCard(origin: string) {
  const endpoint = `${origin}/mcp`;
  return {
    version: '1.0',
    name: 'CSLite',
    description:
      'Operate remote Linux/Colab/OpenWrt/macOS/Windows hosts connected to CSLite without SSH or public ports.',
    serverInfo: MCP_SERVER_INFO,
    protocolVersions: SUPPORTED_MCP_PROTOCOL_VERSIONS,
    transport: {
      type: 'streamable-http',
      endpoint,
    },
    remotes: [
      {
        type: 'streamable-http',
        url: endpoint,
      },
    ],
    authentication: {
      required: true,
      type: 'api_key',
      schemes: ['bearer', 'api_key'],
      headers: ['Authorization', 'X-API-Key'],
      instructions:
        'Create an unbound management API key (device_id: null) in CSLite Settings -> API Keys.',
    },
    capabilities: {
      tools: {},
    },
    tools: MCP_TOOLS,
  };
}

function applyCorsHeaders(c: Context<AppEnv>): void {
  for (const [key, val] of Object.entries(MCP_CORS_HEADERS)) {
    c.header(key, val);
  }
}

function createInternalFetch(app: Hono<AppEnv>, outerContext: Context<AppEnv>): typeof fetch {
  const config = outerContext.get('config');
  const rawApiKey = outerContext.req.header('x-api-key')?.trim() || '';
  const rawAuth = outerContext.req.header('authorization')?.trim() || '';
  const rawCookie = outerContext.req.header('cookie') || '';
  const originSecretVal = config.originSecret
    ? outerContext.req.header(config.originSecretHeader) || ''
    : '';

  return async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const pathAndQuery = url.replace(/^https?:\/\/[^/]+/, '') || '/';
    const headers = new Headers(init?.headers);

    if (headers.get('X-API-Key') === '__forward_auth__') {
      headers.delete('X-API-Key');
    }
    if (!headers.has('X-API-Key') && rawApiKey) {
      headers.set('X-API-Key', rawApiKey);
    }
    if (!headers.has('Authorization') && rawAuth) {
      headers.set('Authorization', rawAuth);
    }
    if (!headers.has('Cookie') && rawCookie) {
      headers.set('Cookie', rawCookie);
    }
    if (originSecretVal && !headers.has(config.originSecretHeader)) {
      headers.set(config.originSecretHeader, originSecretVal);
    }

    return app.request(pathAndQuery, {
      ...init,
      headers,
    });
  };
}

export function registerMcpDiscoveryRoutes(app: Hono<AppEnv>): void {
  const serveDiscovery = (c: Context<AppEnv>) => {
    const origin = getRequestOrigin(c);
    return c.json(buildServerCard(origin), 200, {
      ...MCP_CORS_HEADERS,
      'Cache-Control': 'public, max-age=300, no-transform',
    });
  };

  for (const path of [
    '/.well-known/mcp.json',
    '/.well-known/mcp',
    '/.well-known/mcp/server-card.json',
  ]) {
    app.get(path, serveDiscovery);
    app.options(path, (c) => c.body(null, 204, MCP_CORS_HEADERS));
  }
}

export function createMcpHttpRoutes(app: Hono<AppEnv>): Hono<AppEnv> {
  const router = new Hono<AppEnv>();

  router.options('/', (c) => c.body(null, 204, MCP_CORS_HEADERS));

  router.use('*', async (c, next) => {
    applyCorsHeaders(c);
    c.header('Cache-Control', 'no-store');
    await ensureMigrated(c.get('driver'), c.get('config'));
    return next();
  });

  router.use('*', requireAuth);

  router.get('/', (c) => {
    c.header('Allow', 'POST, OPTIONS');
    return c.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32000,
          message: 'Method Not Allowed: send JSON-RPC requests via POST /mcp',
        },
      },
      405,
    );
  });

  router.delete('/', (c) => {
    c.header('Allow', 'POST, OPTIONS');
    return c.body(null, 405);
  });

  router.post('/', async (c) => {
    const rawBody = await c.req.text();
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      return c.json(errResp, 400);
    }

    const origin = getRequestOrigin(c);
    const apiKeyHeader = c.req.header('x-api-key')?.trim() || '';
    const authHeader = c.req.header('authorization')?.trim() || '';
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    const clientApiKey = apiKeyHeader || (bearer.startsWith('ak_') ? bearer : '__forward_auth__');

    const client = new CsliteClient({
      baseUrl: origin,
      apiKey: clientApiKey,
      fetchFn: createInternalFetch(app, c),
    });
    const mcpServer = createMcpServer(client);

    if (Array.isArray(payload)) {
      if (payload.length === 0) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request' },
          },
          400,
        );
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of payload) {
        const resp = await mcpServer.handleRequest(item as JsonRpcRequest);
        if (resp) responses.push(resp);
      }
      if (responses.length === 0) {
        return c.body(null, 202);
      }
      return c.json(responses, 200);
    }

    const resp = await mcpServer.handleRequest(payload as JsonRpcRequest);
    if (!resp) {
      return c.body(null, 202);
    }
    return c.json(resp, 200);
  });

  return router;
}
