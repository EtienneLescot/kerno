// M2-CA-10 (contrat), M2-CA-11 (conformité SDK officiel TypeScript), M2-CA-12 (protocole).

import { INSTRUCTIONS, LISTED_TOOLS, TOOLS } from '@kerno/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';
import { callTool, rpc, startApp } from '../helpers/http.ts';

type Json = Record<string, unknown>;

const h = harness();
let app: Awaited<ReturnType<typeof startApp>>;
let key: string;
beforeAll(async () => {
  app = await startApp(h);
  const org = h.org({ mtb: '1000', meb: '100' }, 'acme-mcp');
  key = (await h.key(org)).key;
});
afterAll(async () => {
  await app.close();
  await h.close();
});

describe('MCP contract (M2-CA-10)', () => {
  it('tools/list is the contract, compacted: no outputSchema, no length bounds (22 tools)', async () => {
    const r = await rpc(app.base, key, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(r.status).toBe(200);
    expect(r.json.result.tools).toEqual(LISTED_TOOLS);
    for (const [i, t] of r.json.result.tools.entries()) {
      const full = TOOLS[i]!;
      expect(t.name).toBe(full.name);
      expect(t.description).toBe(full.description);
      expect(t.annotations).toEqual(full.annotations);
      expect(t.outputSchema).toBeUndefined();
      // Mêmes arguments, mêmes obligatoires : seul le texte payé en tokens change.
      const props = (s: Json) => Object.keys((s.inputSchema as Json).properties as Json);
      expect(props(t)).toEqual(props(full));
      expect(t.inputSchema.required).toEqual((full.inputSchema as Json).required);
    }
    expect(r.json.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'memory_write',
      'memory_read',
      'memory_append',
      'memory_comment',
      'memory_claim',
      'memory_release',
      'memory_list',
      'memory_search',
      'memory_assemble',
      'memory_history',
      'memory_diff',
      'memory_restore',
      'memory_review',
      'memory_changes',
      'memory_timeline',
      'memory_import',
      'memory_delete',
      'memory_export',
      'memory_share',
      'memory_shares',
      'memory_share_update',
      'memory_unshare',
    ]);
    expect(JSON.stringify(r.json.result.tools)).not.toContain('$ref');
  });

  it('every inputSchema and outputSchema compiles as JSON Schema 2020-12', () => {
    const ajv = new Ajv2020({ strict: false });
    for (const t of TOOLS) {
      expect(() => ajv.compile(t.inputSchema as object), String(t.name)).not.toThrow();
      expect(() => ajv.compile(t.outputSchema as object), String(t.name)).not.toThrow();
    }
  });

  it('successful structuredContent validates against outputSchema', async () => {
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const v = (name: string) => ajv.compile(TOOLS.find((t) => t.name === name)!.outputSchema as object);
    const w = await callTool(app.base, key, 'memory_write', { topic: 'c/a', content: 'hi' });
    expect(v('memory_write')(w.structuredContent)).toBe(true);
    const rd = await callTool(app.base, key, 'memory_read', { topic: 'c/a' });
    expect(v('memory_read')(rd.structuredContent), JSON.stringify(v('memory_read').errors)).toBe(true);
    const l = await callTool(app.base, key, 'memory_list', {});
    expect(v('memory_list')(l.structuredContent), JSON.stringify(v('memory_list').errors)).toBe(true);
  });
});

describe('MCP protocol (M2-CA-12)', () => {
  it('GET and DELETE /mcp → 405', async () => {
    expect((await fetch(`${app.base}/mcp`)).status).toBe(405);
    expect((await fetch(`${app.base}/mcp`, { method: 'DELETE' })).status).toBe(405);
  });
  it('notification → 202 without body', async () => {
    const r = await rpc(app.base, key, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(r.status).toBe(202);
    expect(r.json).toBeNull();
  });
  it('unknown method → -32601; invalid JSON → -32700; batch → -32600; unknown tool → -32602', async () => {
    expect((await rpc(app.base, key, { jsonrpc: '2.0', id: 1, method: 'nope/nope' })).json.error.code).toBe(
      -32601,
    );
    const bad = await rpc(app.base, key, '{not json');
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe(-32700);
    expect((await rpc(app.base, key, [{ jsonrpc: '2.0', id: 1, method: 'ping' }])).json.error.code).toBe(
      -32600,
    );
    expect(
      (await rpc(app.base, key, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'nope' } }))
        .json.error.code,
    ).toBe(-32602);
  });
  it('unknown MCP-Protocol-Version → 400; supported ones accepted', async () => {
    expect(
      (
        await rpc(
          app.base,
          key,
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { 'mcp-protocol-version': '1999-01-01' },
        )
      ).status,
    ).toBe(400);
    for (const v of ['2025-11-25', '2025-06-18', '2025-03-26']) {
      expect(
        (await rpc(app.base, key, { jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': v }))
          .status,
      ).toBe(200);
    }
  });
  it('disallowed Origin → 403; allowed Origin → 200', async () => {
    expect(
      (
        await rpc(
          app.base,
          key,
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { origin: 'https://evil.example' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await rpc(
          app.base,
          key,
          { jsonrpc: '2.0', id: 1, method: 'ping' },
          { origin: 'https://console.kerno.md' },
        )
      ).status,
    ).toBe(200);
  });
  it('body above max_topic_bytes + 64 KiB → 413', async () => {
    const big = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_write', arguments: { topic: 'x', content: 'y'.repeat(70 * 1024) } },
    };
    expect((await rpc(app.base, key, big)).status).toBe(413);
  });
  it('missing or invalid key → 401 with WWW-Authenticate resource_metadata', async () => {
    const r = await rpc(app.base, 'mb_test_aaaaaaaaaaaaaaaa_bad', { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toMatch(/^Bearer resource_metadata="/);
  });
  it('tools/list without a token is public (directories list tools), other methods stay 401', async () => {
    const res = await fetch(`${app.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
    });
    expect(res.status).toBe(200);
    const j = (await res.json()) as { id: number; result: { tools: unknown[] } };
    expect(j.id).toBe(7);
    expect(j.result.tools).toEqual(LISTED_TOOLS);
    for (const method of ['initialize', 'ping', 'tools/call', 'prompts/list']) {
      const r = await fetch(`${app.base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: { name: 'memory_list', arguments: {} },
        }),
      });
      expect(r.status, method).toBe(401);
      expect(r.headers.get('www-authenticate')).toMatch(/^Bearer resource_metadata="/);
    }
    const bad = await fetch(`${app.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
    });
    expect(bad.status).toBe(401);
  });
  it('every tool argument has a description (directories score it, models need it)', () => {
    const missing: string[] = [];
    for (const t of TOOLS) {
      const props = ((t.inputSchema as { properties?: Record<string, { description?: string }> })
        .properties ?? {}) as Record<string, { description?: string }>;
      for (const [k, v] of Object.entries(props)) if (!v.description) missing.push(`${t.name}.${k}`);
    }
    expect(missing).toEqual([]);
  });
  it('what every conversation pays stays small (tools/list + instructions)', () => {
    // Chaque client charge tools/list et les consignes dans le contexte du modèle à chaque
    // conversation (retour Reddit du 2/12/2026). Mesuré : ~5 700 tokens au lieu de ~11 100
    // (~23 400 avec les outputSchema). Garde-fous en caractères, sans dépendance de tokenizer.
    expect(JSON.stringify(LISTED_TOOLS).length).toBeLessThan(25_000);
    // Claude Code coupe les consignes du serveur vers 4 096 caractères : tout doit tenir avant.
    expect(INSTRUCTIONS.length).toBeLessThan(3_800);
    for (const t of LISTED_TOOLS) expect(String(t.description).length, String(t.name)).toBeLessThan(750);
  });
  it('initialize negotiates the version and returns no session id', async () => {
    const res = await fetch(`${app.base}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      }),
    });
    expect(res.headers.get('mcp-session-id')).toBeNull();
    const j = (await res.json()) as {
      result: {
        protocolVersion: string;
        serverInfo: { name: string };
        capabilities: unknown;
        instructions: string;
      };
    };
    expect(j.result.protocolVersion).toBe('2025-06-18');
    expect(j.result.serverInfo.name).toBe('kerno');
    expect(j.result.capabilities).toEqual({
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { listChanged: false },
      extensions: { 'io.modelcontextprotocol/skills': {} },
    });
    // Mémoire par défaut : le client n'a pas à nommer Kerno pour qu'il serve de mémoire.
    expect(j.result.instructions).toMatch(/memory by default/);
    expect(j.result.instructions).toMatch(/Never answer that nothing is remembered before checking Kerno/);
    const unknown = await rpc(app.base, key, {
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2030-01-01' },
    });
    expect(unknown.json.result.protocolVersion).toBe('2025-11-25');
  });
  it('pre-1.0.7 tool names (bus_*, kerno_export) are still accepted by tools/call but not listed', async () => {
    const w = await callTool(app.base, key, 'bus_write', { topic: 'legacy/a', content: 'old name' });
    expect(w.isError).toBe(false);
    const rd = await callTool(app.base, key, 'memory_read', { topic: 'legacy/a' });
    expect(rd.structuredContent.content).toBe('old name');
    const l = await callTool(app.base, key, 'bus_list', { prefix: 'legacy/*' });
    expect(l.structuredContent.items.map((i: { topic: string }) => i.topic)).toEqual(['legacy/a']);
    const listed = (await rpc(app.base, key, { jsonrpc: '2.0', id: 9, method: 'tools/list' })).json.result
      .tools;
    expect(JSON.stringify(listed)).not.toMatch(/bus_|kerno_export/);
  });
  it('schema validation errors are tool errors (isError) for self-correction', async () => {
    const r = await callTool(app.base, key, 'memory_write', { topic: 'Bad Topic', content: 'x' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error.code).toBe('INVALID_ARGUMENT');
    const r2 = await callTool(app.base, key, 'memory_read', { topic: 'x', unexpected: 1 });
    expect(r2.isError).toBe(true);
  });
});

describe('official SDK conformance (M2-CA-11, TypeScript)', () => {
  it('connects over Streamable HTTP, lists tools and calls every tool (success and isError)', async () => {
    const client = new Client({ name: 'conformance', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${app.base}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    });
    await client.connect(transport as never);
    expect(client.getServerVersion()?.name).toBe('kerno');
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(22);
    const ok = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, `${name}: ${JSON.stringify(r.content)}`).toBe(false);
      return r.structuredContent as Record<string, any>;
    };
    const err = async (name: string, args: Record<string, unknown>, code: string) => {
      const r = await client.callTool({ name, arguments: args });
      expect(r.isError, name).toBe(true);
      expect((r.structuredContent as { error: { code: string } }).error.code).toBe(code);
      return r;
    };
    const w = await ok('memory_write', { topic: 'sdk/a', content: '# A' });
    const vc = await err(
      'memory_write',
      { topic: 'sdk/a', content: 'x', expected_version: w.version + 5 },
      'VERSION_CONFLICT',
    );
    const vcErr = (vc.structuredContent as { error: Record<string, any> }).error;
    expect(vcErr.details).toMatchObject({
      current_version: w.version,
      current: { content: '# A', truncated: false },
    });
    const vcText = (vc.content as { text: string }[])[0]!.text;
    expect(vcText).toContain(`retry with expected_version ${w.version}`);
    expect(vcText).toContain('"content":"# A"');
    const rd = await ok('memory_read', { topic: 'sdk/a' });
    expect(rd.content).toBe('# A');
    await err('memory_read', { topic: 'sdk/missing' }, 'NOT_FOUND');
    await ok('memory_append', { topic: 'sdk/log', entry: 'hello', idempotency_key: 'idem-0001' });
    await err('memory_append', { topic: 'sdk/log', entry: 'x'.repeat(200) }, 'PAYLOAD_TOO_LARGE');
    const c = await ok('memory_claim', { topic: 'sdk/a', ttl_seconds: 30 });
    await err('memory_write', { topic: 'sdk/a', content: 'x' }, 'CLAIMED');
    await ok('memory_release', { topic: 'sdk/a', claim_token: c.claim_token });
    await err('memory_release', { topic: 'sdk/a' }, 'NOT_CLAIMED');
    const l = await ok('memory_list', { prefix: 'sdk/*' });
    expect(l.items.map((x: { topic: string }) => x.topic)).toEqual(['sdk/a', 'sdk/log']);
    await err('memory_list', { cursor: 'bad' }, 'INVALID_ARGUMENT');
    const a = await ok('memory_assemble', { prefix: 'sdk/*' });
    expect(a.markdown).toContain('# A');
    const x = await ok('memory_export', { prefix: 'sdk/*' });
    expect(x.download_url).toMatch(/\/v1\/export\/download\//);
    await err('memory_export', { format: 'tar' }, 'INVALID_ARGUMENT');
    await err('memory_delete', { topic: 'sdk/a' }, 'CONFIRMATION_REQUIRED');
    await ok('memory_delete', { topic: 'sdk/a', confirmed_by_user: true });
    await err('memory_delete', { topic: 'sdk/a', confirmed_by_user: true }, 'NOT_FOUND');
    // Partages : sans control plane, UNAVAILABLE (succès couverts par tests/m3/agent-shares.test.ts).
    await err('memory_share', { path: 'sdk', email: 'a@b.test' }, 'INVALID_ARGUMENT');
    await err('memory_share', { path: 'sdk', email: 'a@b.test', confirmed_by_user: true }, 'UNAVAILABLE');
    await err('memory_shares', {}, 'UNAVAILABLE');
    const sid = '00000000-0000-4000-8000-000000000000';
    await err(
      'memory_share_update',
      { share_id: sid, access: 'write', confirmed_by_user: true },
      'UNAVAILABLE',
    );
    await err('memory_unshare', { share_id: sid, confirmed_by_user: true }, 'UNAVAILABLE');
    await client.close();
  });
});
