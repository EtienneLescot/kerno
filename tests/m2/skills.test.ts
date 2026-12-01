// Skills servies par MCP (extension io.modelcontextprotocol/skills) et protocole 2026-07-28 (dual-era).

import { createHash } from 'node:crypto';
import { CONTRACT, decodeHeaderValue, SHOW_METHOD, SKILLS } from '@kerno/mcp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';
import { rpc, startApp } from '../helpers/http.ts';

const V = '2026-07-28';
const SKILLS_EXT = 'io.modelcontextprotocol/skills';
const h = harness();
let app: Awaited<ReturnType<typeof startApp>>;
let key: string;
let n = 0;

/** Requête moderne : _meta par requête et en-têtes MCP-Protocol-Version / Mcp-Method / Mcp-Name. */
function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const name = (params.uri ?? params.name) as string | undefined;
  return rpc(
    app.base,
    key,
    {
      jsonrpc: '2.0',
      id: ++n,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': V,
          'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    },
    {
      'mcp-protocol-version': V,
      'mcp-method': method,
      ...(name !== undefined ? { 'mcp-name': name } : {}),
      ...headers,
    },
  );
}

beforeAll(async () => {
  app = await startApp(h);
  key = (await h.key(h.org({}, 'acme-skills'))).key;
});
afterAll(async () => {
  await app.close();
  await h.close();
});

describe('skills servies par le serveur MCP', () => {
  it('trois skills, frontmatter valide, ne citant que des outils du contrat', () => {
    expect(SKILLS.map((s) => s.name)).toEqual([
      'kerno-memory',
      'kerno-show',
      'kerno-review',
      'kerno-consolidate',
      'kerno-import',
      'kerno-templates',
    ]);
    const tools = new Set(CONTRACT.tools.map((t) => t.name as string));
    for (const s of SKILLS) {
      expect(s.uri).toBe(`skill://${s.name}/SKILL.md`);
      expect(s.text.startsWith(`---\nname: ${s.name}\ndescription: `)).toBe(true);
      expect(s.description.length).toBeGreaterThan(40);
      expect(s.description.length).toBeLessThanOrEqual(1024);
      for (const t of s.text.match(/\bmemory_[a-z_]+/g) ?? [])
        expect(tools.has(t), `${s.name}: ${t}`).toBe(true);
    }
    expect(SKILLS[1]?.text).toContain(SHOW_METHOD);
  });

  it('server/discover annonce 2026-07-28, l’extension skills et les consignes', async () => {
    const r = await modern('server/discover');
    expect(r.status).toBe(200);
    const res = r.json.result;
    expect(res.resultType).toBe('complete');
    expect(res.supportedVersions).toContain(V);
    expect(res.supportedVersions).toContain('2025-11-25');
    expect(res.capabilities.resources).toBeDefined();
    expect(res.capabilities.extensions[SKILLS_EXT]).toEqual({});
    expect(res.instructions).toMatch(/memory by default/);
    expect(res.instructions).toContain('skill://kerno-memory/SKILL.md');
    expect(res.ttlMs).toBeGreaterThan(0);
    expect(res.cacheScope).toBe('public');
    expect(res._meta['io.modelcontextprotocol/serverInfo'].name).toBe('kerno');
  });

  it('skills/list : manifeste complet dont le condensé correspond au contenu lu', async () => {
    const r = await modern('skills/list');
    expect(r.status).toBe(200);
    const { skills, resultType, ttlMs, cacheScope } = r.json.result;
    expect(resultType).toBe('complete');
    expect(ttlMs).toBeGreaterThan(0);
    expect(cacheScope).toBe('public');
    expect(skills).toHaveLength(6);
    for (const s of skills) {
      expect(s.uri.split('/').at(-2)).toBe(s.frontmatter.name);
      expect(s.resources).toHaveLength(1);
      const [file] = s.resources;
      expect(file.uri).toBe(s.uri);
      const read = await modern('resources/read', { uri: s.uri });
      expect(read.status).toBe(200);
      const [c] = read.json.result.contents;
      expect(c.mimeType).toBe('text/markdown');
      const bytes = Buffer.from(c.text, 'utf8');
      expect(file.size).toBe(bytes.length);
      expect(file.digest).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`);
      expect(read.json.result.ttlMs).toBeGreaterThan(0);
    }
  });

  it('skills/get : connue → entrée ; inconnue → -32602', async () => {
    const ok = await modern('skills/get', { uri: 'skill://kerno-show/SKILL.md' });
    expect(ok.json.result.skill.frontmatter.name).toBe('kerno-show');
    const ko = await modern('skills/get', { uri: 'skill://nope/SKILL.md' });
    expect(ko.json.error.code).toBe(-32602);
    const missing = await modern('resources/read', { uri: 'skill://nope/SKILL.md' });
    expect(missing.json.error.code).toBe(-32602);
  });

  it('resources/list les expose aussi en ressources ordinaires', async () => {
    const r = await modern('resources/list');
    expect(r.json.result.resources.map((x: { uri: string }) => x.uri)).toEqual(SKILLS.map((s) => s.uri));
  });
});

describe('positionnement : base partagée et versionnée, mémoire par défaut', () => {
  it('consignes et descriptions présentent une base d’équipe partagée sans perdre les déclencheurs spontanés', async () => {
    const r = await modern('server/discover');
    const ins: string = r.json.result.instructions;
    expect(ins).toMatch(/^Kerno is the headless workspace/);
    expect(ins).toMatch(/partner organizations/);
    expect(ins).toMatch(/memory by default, without being asked/);
    expect(ins).toMatch(/Recall: at the start of a task/);
    expect(ins).toMatch(/Never answer that nothing is remembered before checking Kerno/);
    expect(ins).toMatch(/Remember: when the user says 'remember', 'note', 'keep in mind'/);
    expect(ins).toMatch(/me\/<user>\/preferences/);
    const d = (n: string) => CONTRACT.tools.find((t) => t.name === n)?.description as string;
    expect(d('memory_write')).toMatch(/^Save to Kerno, the shared, versioned knowledge base/);
    expect(d('memory_write')).toMatch(/visible to everyone with access/);
    expect(d('memory_read')).toMatch(/^Recall from Kerno/);
    for (const n of ['memory_list', 'memory_search', 'memory_assemble'])
      expect(d(n), n).toMatch(/shared knowledge base of the user's team/);
  });
});

describe('protocole 2026-07-28 (sans état)', () => {
  it('tools/list et tools/call portent resultType ; outils inchangés', async () => {
    const list = await modern('tools/list');
    expect(list.json.result.resultType).toBe('complete');
    expect(list.json.result.tools).toHaveLength(CONTRACT.tools.length);
    const w = await modern('tools/call', {
      name: 'memory_write',
      arguments: { topic: 'notes/modern', content: 'hello' },
    });
    expect(w.status).toBe(200);
    expect(w.json.result.resultType).toBe('complete');
    expect(w.json.result.isError).toBe(false);
    expect(w.json.result.structuredContent.version).toBe(1);
  });

  it('en-têtes absents ou incohérents → 400 HeaderMismatch (-32020)', async () => {
    const noName = await rpc(
      app.base,
      key,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri: 'skill://kerno-memory/SKILL.md',
          _meta: {
            'io.modelcontextprotocol/protocolVersion': V,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
      { 'mcp-protocol-version': V, 'mcp-method': 'resources/read' },
    );
    expect(noName.status).toBe(400);
    expect(noName.json.error.code).toBe(-32020);
    const wrongMethod = await modern('tools/list', {}, { 'mcp-method': 'prompts/list' });
    expect(wrongMethod.status).toBe(400);
    expect(wrongMethod.json.error.code).toBe(-32020);
    const wrongName = await modern('tools/call', { name: 'memory_list', arguments: {} }, { 'mcp-name': 'x' });
    expect(wrongName.status).toBe(400);
    const noMeta = await rpc(
      app.base,
      key,
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      {
        'mcp-protocol-version': V,
        'mcp-method': 'tools/list',
      },
    );
    expect(noMeta.status).toBe(400);
    expect(noMeta.json.error.code).toBe(-32020);
    const b64 = await modern(
      'resources/read',
      { uri: 'skill://kerno-memory/SKILL.md' },
      { 'mcp-name': `=?base64?${Buffer.from('skill://kerno-memory/SKILL.md').toString('base64')}?=` },
    );
    expect(b64.status).toBe(200);
  });

  it('version inconnue dans _meta → 400 UnsupportedProtocolVersion (-32022) ; méthode inconnue → 404', async () => {
    const r = await rpc(
      app.base,
      key,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
      },
      { 'mcp-method': 'tools/list' },
    );
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe(-32022);
    expect(r.json.error.data.supported).toContain(V);
    expect(r.json.error.data.requested).toBe('2099-01-01');
    const unknown = await modern('nope/nope');
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.code).toBe(-32601);
  });

  it('clients legacy : initialize annonce les ressources et l’extension, resources/read et skills/list répondent', async () => {
    const init = await rpc(app.base, key, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect(init.json.result.protocolVersion).toBe('2025-11-25');
    expect(init.json.result.capabilities.resources).toEqual({ listChanged: false });
    expect(init.json.result.capabilities.extensions[SKILLS_EXT]).toEqual({});
    const read = await rpc(app.base, key, {
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: 'skill://kerno-memory/SKILL.md' },
    });
    expect(read.json.result.contents[0].text).toBe(SKILLS[0]?.text);
    expect(read.json.result.resultType).toBeUndefined();
    const missing = await rpc(app.base, key, {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: 'skill://nope/SKILL.md' },
    });
    expect(missing.json.error.code).toBe(-32002);
    const list = await rpc(app.base, key, { jsonrpc: '2.0', id: 4, method: 'skills/list' });
    expect(list.json.result.skills).toHaveLength(6);
  });

  it('décodage de la sentinelle base64 de Mcp-Name', () => {
    expect(decodeHeaderValue('plain')).toBe('plain');
    expect(decodeHeaderValue('=?base64?SGVsbG8sIOS4lueVjA==?=')).toBe('Hello, 世界');
    expect(decodeHeaderValue('=?base64?!!?=')).toBe('=?base64?!!?=');
    expect(decodeHeaderValue(undefined)).toBeUndefined();
  });
});

describe('trace MCP dans les journaux', () => {
  it('relève méthode, versions, client et capacités, sans argument ni contenu', async () => {
    const { mcpTrace } = await import('../../apps/bus/src/app.ts');
    const t = mcpTrace(
      {
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          clientInfo: { name: 'claude-ai', version: '0.1.0' },
          capabilities: { roots: {}, extensions: { 'io.modelcontextprotocol/skills': {} } },
        },
      },
      undefined,
      'Claude-User',
      200,
      'rid1',
    );
    expect(t).toMatchObject({ method: 'initialize', init_version: '2025-11-25', client: 'claude-ai/0.1.0' });
    expect(t.caps).toEqual(['roots', 'extensions']);
    expect(t.ext).toEqual([SKILLS_EXT]);
    const w = mcpTrace(
      {
        method: 'tools/call',
        params: { name: 'memory_write', arguments: { topic: 'secret/x', content: 'zzz' } },
      },
      V,
      undefined,
      200,
      'rid2',
    );
    expect(w.tool).toBe('memory_write');
    expect(JSON.stringify(w)).not.toMatch(/secret|zzz/);
  });
});
