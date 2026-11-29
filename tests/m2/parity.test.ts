// M2-CA-13 : un même scénario de 40 étapes via MCP et via REST produit des résultats équivalents.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';
import { callTool, startApp } from '../helpers/http.ts';

const h = harness();
let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  app = await startApp(h);
});
afterAll(async () => {
  await app.close();
  await h.close();
});

type Step = { tool: string; args: Record<string, any> };
type Out = { code: string; body: any };

const ctx = { token: '' };
const sub = (a: Record<string, any>) =>
  JSON.parse(JSON.stringify(a).replace('"$TOKEN"', JSON.stringify(ctx.token)));

async function viaMcp(key: string, s: Step): Promise<Out> {
  // Le seuil de confirmation ne vaut que pour les agents (MCP) : le scénario l'a déjà accordé.
  const args = s.tool === 'memory_delete' ? { ...sub(s.args), confirmed_by_user: true } : sub(s.args);
  const r = await callTool(app.base, key, s.tool, args);
  return r.isError
    ? { code: r.structuredContent.error.code, body: r.structuredContent.error.details ?? {} }
    : { code: 'OK', body: r.structuredContent };
}

async function viaRest(key: string, s: Step): Promise<Out> {
  const a = sub(s.args);
  const enc = (t: string) => t.split('/').map(encodeURIComponent).join('/');
  const H = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  let res: Response;
  switch (s.tool) {
    case 'memory_write': {
      const { topic, ...body } = a;
      res = await fetch(`${app.base}/v1/topics/${enc(topic)}`, {
        method: 'PUT',
        headers: H,
        body: JSON.stringify(body),
      });
      break;
    }
    case 'memory_read':
      res = await fetch(
        `${app.base}/v1/topics/${enc(a.topic)}${a.limit !== undefined ? `?limit=${a.limit}` : ''}`,
        { headers: H },
      );
      break;
    case 'memory_append':
      res = await fetch(`${app.base}/v1/topics/${enc(a.topic)}/events`, {
        method: 'POST',
        headers: { ...H, ...(a.idempotency_key ? { 'idempotency-key': a.idempotency_key } : {}) },
        body: JSON.stringify({ entry: a.entry }),
      });
      break;
    case 'memory_claim': {
      const { topic, ...body } = a;
      res = await fetch(`${app.base}/v1/topics/${enc(topic)}/claim`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify(body),
      });
      break;
    }
    case 'memory_release': {
      const { topic, ...body } = a;
      res = await fetch(`${app.base}/v1/topics/${enc(topic)}/claim`, {
        method: 'DELETE',
        headers: H,
        body: JSON.stringify(body),
      });
      break;
    }
    case 'memory_list': {
      const q = new URLSearchParams(Object.entries(a).map(([k, v]): [string, string] => [k, String(v)]));
      res = await fetch(`${app.base}/v1/topics?${q}`, { headers: H });
      break;
    }
    case 'memory_assemble': {
      const q = new URLSearchParams(Object.entries(a).map(([k, v]): [string, string] => [k, String(v)]));
      res = await fetch(`${app.base}/v1/assemble?${q}`, { headers: { ...H, accept: 'application/json' } });
      break;
    }
    case 'memory_delete': {
      const q = new URLSearchParams();
      if (a.claim_token) q.set('claim_token', a.claim_token);
      res = await fetch(`${app.base}/v1/topics/${enc(a.topic)}?${q}`, {
        method: 'DELETE',
        headers: {
          ...H,
          ...(a.expected_version !== undefined ? { 'if-match': `"v${a.expected_version}"` } : {}),
        },
      });
      break;
    }
    default:
      throw new Error(s.tool);
  }
  const j = (await res.json()) as any;
  if (res.status >= 400) {
    const {
      type: _t,
      title: _ti,
      status: _s,
      code,
      detail: _d,
      request_id: _r,
      retryable: _re,
      retry_after_ms: _ra,
      ...details
    } = j;
    return { code, body: details };
  }
  return { code: 'OK', body: j };
}

const STEPS: Step[] = [
  { tool: 'memory_write', args: { topic: 'p/spec', content: '# v1' } },
  { tool: 'memory_read', args: { topic: 'p/spec' } },
  { tool: 'memory_write', args: { topic: 'p/spec', content: '# v2', expected_version: 1 } },
  { tool: 'memory_write', args: { topic: 'p/spec', content: '# lost', expected_version: 1 } },
  { tool: 'memory_write', args: { topic: 'p/new', content: 'n', expected_version: 0 } },
  { tool: 'memory_write', args: { topic: 'p/new', content: 'n2', expected_version: 0 } },
  { tool: 'memory_write', args: { topic: 'p/data', content: '{"a":1}', content_type: 'application/json' } },
  { tool: 'memory_write', args: { topic: 'p/bad', content: '{', content_type: 'application/json' } },
  {
    tool: 'memory_write',
    args: { topic: 'p/txt', content: 'plain', content_type: 'text/plain', ttl_seconds: 3600 },
  },
  { tool: 'memory_read', args: { topic: 'p/missing' } },
  { tool: 'memory_read', args: { topic: 'P/Upper' } },
  { tool: 'memory_claim', args: { topic: 'p/spec', ttl_seconds: 60 } },
  { tool: 'memory_write', args: { topic: 'p/spec', content: 'no token' } },
  { tool: 'memory_write', args: { topic: 'p/spec', content: '# v3', claim_token: '$TOKEN' } },
  { tool: 'memory_claim', args: { topic: 'p/spec', ttl_seconds: 60, claim_token: '$TOKEN' } },
  { tool: 'memory_claim', args: { topic: 'p/spec', ttl_seconds: 60 } },
  { tool: 'memory_delete', args: { topic: 'p/spec' } },
  { tool: 'memory_release', args: { topic: 'p/spec', claim_token: '$TOKEN' } },
  { tool: 'memory_release', args: { topic: 'p/spec' } },
  { tool: 'memory_append', args: { topic: 'p/log', entry: 'first' } },
  { tool: 'memory_append', args: { topic: 'p/log', entry: 'second', idempotency_key: 'parity-01' } },
  { tool: 'memory_append', args: { topic: 'p/log', entry: 'second', idempotency_key: 'parity-01' } },
  { tool: 'memory_read', args: { topic: 'p/log', limit: 10 } },
  { tool: 'memory_read', args: { topic: 'p/spec', limit: 0 } },
  { tool: 'memory_list', args: { prefix: 'p/*' } },
  { tool: 'memory_list', args: { prefix: 'p/*', limit: 2 } },
  { tool: 'memory_list', args: { prefix: 'nothing/*' } },
  { tool: 'memory_list', args: { prefix: 'p*' } },
  { tool: 'memory_assemble', args: { prefix: 'p/*' } },
  { tool: 'memory_assemble', args: { prefix: 'p/*', include_metadata: false, headings: true } },
  { tool: 'memory_assemble', args: { prefix: 'p/*', max_topics: 1 } },
  { tool: 'memory_delete', args: { topic: 'p/new', expected_version: 1 } },
  { tool: 'memory_delete', args: { topic: 'p/new' } },
  { tool: 'memory_delete', args: { topic: 'p/new' } },
  { tool: 'memory_write', args: { topic: 'p/new', content: 'again', expected_version: 0 } },
  { tool: 'memory_read', args: { topic: 'p/new' } },
  { tool: 'memory_write', args: { topic: '_kerno/x', content: 'x' } },
  { tool: 'memory_write', args: { topic: 'p/big', content: 'x'.repeat(2000) } },
  { tool: 'memory_list', args: {} },
  { tool: 'memory_delete', args: { topic: 'p/data' } },
];

/** Neutralise ce qui diffère légitimement entre deux orgs (instants, ids, jetons, versions absolues). */
function normalize(o: any): any {
  return JSON.parse(JSON.stringify(o), (k, v) => {
    if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v)) return 'T';
    if (typeof v === 'string' && /^\d+-\d+$/.test(v)) return 'ID';
    if (k === 'claim_token' || k === 'next_cursor') return v ? 'X' : v;
    if (k === 'errors') return undefined; // diagnostic de schéma JSON propre à MCP
    if (k === 'id' || k === 'org' || k === 'label' || k === 'generated_at') return 'X';
    if (k === 'markdown')
      return String(v)
        .replace(/"[^"]*T[^"]*"/g, '"T"')
        .replace(/org="[^"]+"/, 'org="X"')
        .replace(/generated_at="[^"]+"/, '');
    return v;
  });
}

describe('REST / MCP parity (M2-CA-13)', () => {
  it(`${STEPS.length}-step scenario gives equivalent results and codes`, async () => {
    expect(STEPS.length).toBe(40);
    const a = h.org({ mtb: '1000' }, 'parity-mcp');
    const b = h.org({ mtb: '1000' }, 'parity-rest');
    const ka = (await h.key(a)).key;
    const kb = (await h.key(b)).key;
    const tokens = { a: '', b: '' };
    for (const [i, s] of STEPS.entries()) {
      ctx.token = tokens.a;
      const m = await viaMcp(ka, s);
      if (s.tool === 'memory_claim' && m.code === 'OK') tokens.a = m.body.claim_token;
      ctx.token = tokens.b;
      const r = await viaRest(kb, s);
      if (s.tool === 'memory_claim' && r.code === 'OK') tokens.b = r.body.claim_token;
      expect(r.code, `step ${i + 1} ${s.tool} ${JSON.stringify(s.args).slice(0, 80)}`).toBe(m.code);
      expect(normalize(r.body), `step ${i + 1}`).toEqual(normalize(m.body));
    }
  });
});
