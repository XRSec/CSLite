import readline from 'node:readline';
import { createMcpServer, type JsonRpcRequest, type JsonRpcResponse } from './core';

export * from './core';

export function startStdioServer(
  server: ReturnType<typeof createMcpServer>,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): void {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      output.write(`${JSON.stringify(errResp)}\n`);
      return;
    }
    const resp = await server.handleRequest(req);
    if (resp) {
      output.write(`${JSON.stringify(resp)}\n`);
    }
  });
}
