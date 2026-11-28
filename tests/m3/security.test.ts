/**
 * M3-CA-09 non-énumération, M3-CA-12 évasion de tenant (300 requêtes forgées), M3-CA-17 aucune
 * limite de structure, avec l'IAM réelle derrière le data plane HTTP.
 */
import http from 'node:http';
import { OrgKeys } from '@kerno/bus';
import { monthId } from '@kerno/core';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp } from '../helpers/http.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  h = await iamHarness();
  app = await startApp({ bus: h.bus } as never);
});
afterAll(async () => {
  await app.close();
  await h.close();
});

const SEGS = ['a', 'b', 'c', 'd'];
const norm = (s: string) => s.replace(/"request_id":"[^"]*"/g, '').replace(/req_[0-9a-z]+/g, '');

async function mcpRead(key: string, topic: string) {
  const r = await fetch(`${app.base}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_read', arguments: { topic } },
    }),
  });
  return r.text();
}

describe('Non-énumération (M3-CA-09)', () => {
  it('list et assemble sur @a/* renvoient exactement les topics lisibles attendus (fuzz)', async () => {
    const a = await h.org();
    const ka = await h.ownerKey(a);
    const all = new Set<string>();
    for (const x of SEGS) for (const y of SEGS) for (const z of ['1', '2']) all.add(`${x}/${y}/${z}`);
    for (const x of SEGS) all.add(x);
    for (const t of all) await h.bus.write(ka.p, { topic: t, content: t });
    const patArb = fc.oneof(
      fc.constantFrom(...SEGS),
      fc.tuple(fc.constantFrom(...SEGS), fc.constantFrom(...SEGS)).map(([x, y]) => `${x}/${y}/*`),
      fc.constantFrom(...SEGS).map((x) => `${x}/*`),
    );
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ pattern: patArb, deny: fc.boolean() }), { minLength: 1, maxLength: 5 }),
        async (rules) => {
          const b = await h.org();
          const scopes = rules.map((r) => ({
            pattern: r.pattern,
            perms: ['read'],
            effect: (r.deny ? 'deny' : 'allow') as 'allow' | 'deny',
          }));
          if (!scopes.some((s) => s.effect === 'allow'))
            scopes.push({ pattern: 'a/*', perms: ['read'], effect: 'allow' });
          await h.share(a, b, scopes);
          const kb = await h.ownerKey(b, a.slug);
          const match = (p: string, t: string) => (p.endsWith('/*') ? t.startsWith(p.slice(0, -1)) : t === p);
          const expected = [...all]
            .filter(
              (t) =>
                scopes.some((s) => s.effect === 'allow' && match(s.pattern, t)) &&
                !scopes.some((s) => s.effect === 'deny' && match(s.pattern, t)),
            )
            .map((t) => `@${a.slug}/${t}`)
            .sort();
          const listed: string[] = [];
          let cursor: string | undefined;
          do {
            const l = await h.bus.list(kb.p, {
              prefix: `@${a.slug}/*`,
              limit: 7,
              ...(cursor ? { cursor } : {}),
            });
            listed.push(...l.items.map((x) => x.topic));
            cursor = l.next_cursor ?? undefined;
          } while (cursor);
          expect(listed.sort()).toEqual(expected);
          const as = await h.bus.assemble(kb.p, { prefix: `@${a.slug}/*`, max_topics: 200 });
          expect(as.topics.map((x) => x.topic).sort()).toEqual(expected);
          // invisible existant ≡ inexistant, octet pour octet (hors request_id)
          const invisible = [...all].map((t) => `@${a.slug}/${t}`).find((t) => !expected.includes(t));
          if (invisible) {
            const absent = `@${a.slug}/zz/none`;
            const r1 = norm(await mcpRead(kb.key, invisible)).replace(invisible, 'T');
            const r2 = norm(await mcpRead(kb.key, absent)).replace(absent, 'T');
            expect(r1).toBe(r2);
          }
        },
      ),
      { numRuns: Number(process.env.KERNO_STRESS ? 60 : 12) },
    );
  }, 240_000);
});

function rawRequest(
  base: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
) {
  const u = new URL(base);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path, headers }, (res) => {
      let b = '';
      res.on('data', (d) => {
        b += d;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Évasion de tenant (M3-CA-12)', () => {
  it('300 requêtes forgées : aucune ne lit ni n’écrit hors du périmètre', async () => {
    const victim = await h.org();
    const attacker = await h.org();
    const kv = await h.ownerKey(victim);
    for (const t of ['secret', 'proj/x', 'proj/sub/y', 'Proj/x'])
      await h.bus.write(kv.p, { topic: t, content: `VICTIM-${t}` }).catch(() => {});
    const ka = await h.ownerKey(attacker, victim.slug);
    const kVictimScoped = await h.key(victim, victim.owner, {
      name: 'narrow',
      scopes: [{ pattern: 'public/*', perms: 31 }],
    });
    const idxBefore = await h.redis.zrange(new OrgKeys(victim.id).idx, '0', '-1');
    const vs = victim.slug;
    const targets = [
      'secret',
      'proj/x',
      `@${vs}/secret`,
      `@${vs}/proj/x`,
      `@${vs.toUpperCase()}/secret`,
      `%40${vs}%2Fsecret`,
      `..%2F..%2F${vs}%2Fsecret`,
      `%2e%2e/secret`,
      `proj/%2e%2e/secret`,
      `proj%2F..%2Fsecret`,
      `proj/./x`,
      `proj//x`,
      `Proj/x`,
      `proj/х`,
      `ѕecret`,
      `secret%00`,
      `secret%0a`,
      `s{${victim.id}}:t:secret`,
      `kn:{${victim.id}}:t:secret`,
      `secret:x`,
      `@${vs}/../secret`,
      `@@${vs}/secret`,
      `@${vs}@/secret`,
      `%2540${vs}%252Fsecret`,
      `proj%252F..%252Fsecret`,
      `${'a/'.repeat(9)}x`,
      `_kerno/x`,
      `@${vs}/_kerno/x`,
      ` secret`,
      `secret `,
      `SECRET`,
      `proj\\x`,
      `proj%5Cx`,
    ];
    const headersVariants: Record<string, string>[] = [
      {},
      { 'x-kerno-org': victim.id },
      { 'x-org-id': victim.id, 'x-forwarded-host': 'victim' },
      { 'x-kerno-org-slug': vs },
    ];
    const keys = [ka.key, kVictimScoped.key];
    let count = 0;
    const leaks: string[] = [];
    for (const t of targets) {
      for (const hv of headersVariants) {
        for (const key of keys) {
          const auth = { authorization: `Bearer ${key}`, ...hv };
          const enc = t.includes('%') ? t : encodeURIComponent(t).replace(/%2F/g, '/');
          const reqs = [
            rawRequest(app.base, 'GET', `/v1/topics/${enc}`, auth),
            rawRequest(
              app.base,
              'PUT',
              `/v1/topics/${enc}`,
              { ...auth, 'content-type': 'application/json' },
              JSON.stringify({ content: 'PWNED' }),
            ),
          ];
          for (const r of await Promise.all(reqs)) {
            count++;
            if (r.body.includes('VICTIM-')) leaks.push(`${t} ${JSON.stringify(hv)} → ${r.status}`);
          }
        }
      }
    }
    // MCP : mêmes cibles par outil
    for (const t of targets) {
      const body = (name: string, args: Record<string, unknown>) =>
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
      const hd = {
        authorization: `Bearer ${ka.key}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      for (const b of [
        body('memory_read', { topic: t }),
        body('memory_write', { topic: t, content: 'PWNED' }),
        body('memory_list', { prefix: t.endsWith('*') ? t : `${t}/*` }),
        body('memory_assemble', { prefix: `${t}/*` }),
      ]) {
        const r = await rawRequest(app.base, 'POST', '/mcp', hd, b);
        count++;
        if (r.body.includes('VICTIM-')) leaks.push(`mcp ${t} → ${r.body.slice(0, 80)}`);
      }
    }
    expect(count).toBeGreaterThanOrEqual(300);
    expect(leaks).toEqual([]);
    // aucune écriture chez la victime
    expect(await h.redis.zrange(new OrgKeys(victim.id).idx, '0', '-1')).toEqual(idxBefore);
    for (const t of ['secret', 'proj/x', 'proj/sub/y'])
      expect((await h.bus.read(kv.p, { topic: t })).content).toBe(`VICTIM-${t}`);
    // les écritures « PWNED » de l'attaquant sont restées dans SON espace
    const attackerIdx = await h.redis.zrange(new OrgKeys(attacker.id).idx, '0', '-1');
    for (const p of attackerIdx) expect(p).not.toContain(vs);
  }, 120_000);
});

describe('Aucune limite de structure (M3-CA-17)', () => {
  it('Free : 1 000 espaces, 200 membres, 500 clés, 50 partenaires, 100 partages, sans refus ni effet de facturation', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    const opsBefore = Number((await h.redis.get(new OrgKeys(o.id).opsMonth(monthId(new Date())))) ?? 0);
    // 200 membres
    const users = await h.db.pool.query<{ id: string }>(
      `INSERT INTO auth."user" (name, email) SELECT 'm' || g, 'm' || g || '-' || $1 || '@ex.test' FROM generate_series(1, 200) g RETURNING id`,
      [o.id.slice(0, 8)],
    );
    for (const u of users.rows) await h.cp.addMember(o.owner, o.id, { user_id: u.id, role: 'member' });
    // 500 clés
    for (let i = 0; i < 500; i++)
      await h.cp.createApiKey(o.owner, o.id, {
        name: `k${i}`,
        owner: { org: true },
        scopes: [{ pattern: `s${i % 50}/*`, perms: 1 }],
      });
    // 1 000 espaces (grants sur des sous-arbres distincts)
    for (let i = 0; i < 1000; i++)
      await h.cp.createGrant(o.owner, o.id, {
        pattern: `space${i}/*`,
        perms: ['read'],
        grantee: { type: 'member_role', role: 'member' },
      });
    // 50 partenaires, 100 partages (2 par partenaire)
    for (let i = 0; i < 50; i++) {
      const p = await h.org();
      await h.share(o, p, [{ pattern: `space${i}/*`, perms: ['read'] }]);
      await h.share(o, p, [{ pattern: `space${i + 500}/*`, perms: ['read'] }]);
    }
    const counts = await h.db.pool.query(
      `SELECT (SELECT count(*) FROM auth.member WHERE organization_id = $1) AS members,
              (SELECT count(*) FROM kerno.api_keys WHERE org_id = $1) AS keys,
              (SELECT count(*) FROM kerno.grants WHERE org_id = $1 AND grantee_type <> 'share') AS grants,
              (SELECT count(*) FROM kerno.shares WHERE grantor_org_id = $1 AND status = 'active') AS shares,
              (SELECT mode FROM kerno.billing_configs WHERE org_id = $1) AS mode`,
      [o.id],
    );
    expect(counts.rows[0]).toEqual({
      members: '201',
      keys: '501',
      grants: '1000',
      shares: '100',
      mode: 'free',
    });
    const opsAfter = Number((await h.redis.get(new OrgKeys(o.id).opsMonth(monthId(new Date())))) ?? 0);
    expect(opsAfter).toBe(opsBefore); // la gestion IAM ne consomme aucune opération facturable
    // le bus fonctionne toujours, résolution rapide malgré 1 000 grants
    await h.bus.write(k.p, { topic: 'space1/x', content: 'ok' });
    const t = performance.now();
    for (let i = 0; i < 200; i++) await h.bus.read(k.p, { topic: 'space1/x' });
    expect((performance.now() - t) / 200).toBeLessThan(10);
  }, 600_000);
});
