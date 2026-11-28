import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { ExportTokens } from '@kerno/export';
import type { ShareGateway } from '@kerno/mcp';
import { createApp } from '../../apps/bus/src/app.ts';
import type { Harness } from './bus.ts';

export const TOKEN_SECRET = 'test-export-secret-test-export-secret-00';

/** Démarre le data plane HTTP sur un port libre. */
export async function startApp(h: Harness, opts: { allowedOrigins?: string[]; shares?: ShareGateway } = {}) {
  let base = '';
  const tokens = new ExportTokens(TOKEN_SECRET);
  const app = createApp({
    bus: h.bus,
    exportTokens: tokens,
    publicBaseUrl: 'http://placeholder',
    allowedOrigins: opts.allowedOrigins ?? ['https://console.kerno.md'],
    ...(opts.shares ? { shares: opts.shares } : {}),
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: (req, env) => app.fetch(req, env), port: 0, hostname: '127.0.0.1' }, () =>
      resolve(s),
    );
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    app,
    tokens,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

/** Appel JSON-RPC brut sur /mcp. */
export async function rpc(base: string, key: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

let id = 0;
export async function callTool(base: string, key: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(base, key, {
    jsonrpc: '2.0',
    id: ++id,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return r.json.result as {
    isError: boolean;
    structuredContent: Record<string, any>;
    content: { type: string; text: string }[];
  };
}
