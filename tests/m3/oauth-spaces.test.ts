/**
 * Connecteur OAuth multi-espaces : un seul connecteur accède à tous les espaces dont l'utilisateur
 * est membre. Sans préfixe : l'espace par défaut (choisi au consentement) ; '@<slug>/…' : un autre
 * espace de l'utilisateur, exécuté avec la clé de cet espace (droits, rôle, débit, audit de l'espace),
 * chemins renvoyés repréfixés. Synchronisation à l'échange et au rafraîchissement, départ = accès
 * coupé, révocation, priorité de l'appartenance sur un partage, isolation des espaces étrangers.
 */
import { createHash, randomBytes } from 'node:crypto';
import { prefixResult, routeSpace } from '@kerno/bus';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { slug } from '../helpers/bus.ts';
import { type Client, startControl } from '../helpers/control.ts';
import { rpc, startApp } from '../helpers/http.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

const RESOURCE = 'https://api.kerno.test/mcp';
const REDIRECT = 'https://client.example.test/callback';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let bus: Awaited<ReturnType<typeof startApp>>;
let user: Client & { userId: string };
let other: Client & { userId: string };
let A: { id: string; slug: string };
let B: { id: string; slug: string };
let C: { id: string; slug: string };
let S: { id: string; slug: string };

async function org(c: Client, name: string) {
  const o = await c.post('/api/cp/orgs', { name, slug: slug('osp'), accept_terms: true });
  expect(o.status).toBe(201);
  return { id: o.json.id as string, slug: o.json.slug as string };
}

/** Écrit directement dans un espace avec une clé classique de son propriétaire. */
async function seed(c: Client, orgId: string, topic: string, content: string) {
  const k = (
    await c.post(`/api/cp/orgs/${orgId}/api-keys`, { name: 'seed', scopes: [{ pattern: '*', perms: 31 }] })
  ).json.key as string;
  const p = await h.iam.authenticate(k);
  await h.bus.write(p, { topic, content });
  return p;
}

beforeAll(async () => {
  h = await iamHarness();
  srv = await startControl(h, undefined, { oauth: { resource: RESOURCE } });
  bus = await startApp(h as any);
  user = await srv.login(`ospaces${Date.now()}@kerno.test`);
  other = await srv.login(`ospaces-other${Date.now()}@kerno.test`);
  A = await org(user, 'Alpha');
  B = await org(user, 'Beta');
  C = await org(other, 'Gamma');
  S = await org(other, 'Secret');
  await seed(user, A.id, 'notes/a', 'dans Alpha');
  await seed(user, B.id, 'notes/b', 'dans Beta');
  await seed(other, C.id, 'notes/c', 'dans Gamma');
  await seed(other, S.id, 'notes/s', 'secret');
});
afterAll(async () => {
  await bus.close();
  await srv.close();
  await h.close();
});

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function token(body: Record<string, string>) {
  const r = await fetch(`${srv.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}

/** Enregistrement, consentement (espace par défaut `orgId`), échange du code. */
async function connect(clientName: string, orgId: string, access = 'write') {
  const reg = await fetch(`${srv.base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: clientName, redirect_uris: [REDIRECT] }),
  });
  const cid = ((await reg.json()) as { client_id: string }).client_id;
  const p = pkce();
  const u = new URL(`${srv.base}/oauth/authorize`);
  for (const [k, v] of Object.entries({
    response_type: 'code',
    client_id: cid,
    redirect_uri: REDIRECT,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  }))
    u.searchParams.set(k, v);
  const a = await fetch(u, { redirect: 'manual' });
  const id = /\/autoriser\/([A-Za-z0-9_-]+)$/.exec(a.headers.get('location')!)![1]!;
  const ok = await user.post(`/api/cp/oauth/requests/${id}/approve`, { org_id: orgId, access });
  expect(ok.status).toBe(200);
  const code = new URL(ok.json.redirect_to).searchParams.get('code')!;
  const t = await token({
    grant_type: 'authorization_code',
    client_id: cid,
    code,
    code_verifier: p.verifier,
    redirect_uri: REDIRECT,
  });
  expect(t.status).toBe(200);
  return { cid, access: t.json.access_token as string, refresh: t.json.refresh_token as string };
}

async function call(accessToken: string, name: string, args: Record<string, unknown>) {
  const r = await rpc(bus.base, accessToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    status: r.status,
    result: r.json?.result as { isError: boolean; structuredContent: any; content: any[] },
  };
}

const keysNamed = async (c: Client, orgId: string, name: string) =>
  ((await c.get(`/api/cp/orgs/${orgId}/api-keys`)).json as any[]).filter((k) => k.name === name);

describe('connecteur OAuth multi-espaces', () => {
  let conn: { cid: string; access: string; refresh: string };

  it('un seul connecteur : espace par défaut sans préfixe, autre espace en @slug, découverte par memory_list', async () => {
    conn = await connect('Claude', A.id);
    const l = await call(conn.access, 'memory_list', { prefix: '*' });
    expect(l.result.isError).toBe(false);
    const sc = l.result.structuredContent;
    expect(sc.spaces).toEqual([
      { slug: A.slug, name: 'Alpha', default: true, prefix: '' },
      { slug: B.slug, name: 'Beta', default: false, prefix: `@${B.slug}/` },
    ]);
    // L'espace par défaut est listé sans préfixe ; l'autre espace n'y est pas mélangé.
    expect(sc.items.map((x: any) => x.topic)).toContain('notes/a');
    expect(sc.items.map((x: any) => x.topic)).not.toContain('notes/b');
    // Une clé « Connecteur Claude » dans chaque espace, avec le niveau choisi.
    for (const o of [A, B]) {
      const k = await keysNamed(user, o.id, 'Connecteur Claude');
      expect(k).toHaveLength(1);
      expect(k[0].scopes).toEqual([{ pattern: '*', permissions: ['read', 'write', 'append', 'claim'] }]);
    }
  });

  it('lecture et écriture dans les deux espaces, chemins repréfixés', async () => {
    const r = await call(conn.access, 'memory_read', { topic: `@${B.slug}/notes/b` });
    expect(r.result.isError).toBe(false);
    expect(r.result.structuredContent.topic).toBe(`@${B.slug}/notes/b`);
    expect(r.result.structuredContent.content).toBe('dans Beta');
    expect(r.result.content[0].text).toContain(`@${B.slug}/notes/b`);

    const w = await call(conn.access, 'memory_write', {
      topic: `@${B.slug}/proj/new`,
      content: '# Nouveau\nB',
    });
    expect(w.result.isError).toBe(false);
    expect(w.result.structuredContent.topic).toBe(`@${B.slug}/proj/new`);
    // Écrit dans Beta avec la clé de Beta (vérifié par une clé classique de Beta).
    const pb = await seed(user, B.id, 'tmp/x', 'x');
    expect((await h.bus.read(pb, { topic: 'proj/new' })).content).toBe('# Nouveau\nB');
    expect((await h.bus.read(pb, { topic: 'proj/new' })).updated_by?.org).toBe(B.slug);
    const pa = await seed(user, A.id, 'tmp/x', 'x');
    await expect(h.bus.read(pa, { topic: 'proj/new' })).rejects.toThrow(/not found/);

    const wa = await call(conn.access, 'memory_write', { topic: 'proj/a', content: 'A' });
    expect(wa.result.structuredContent.topic).toBe('proj/a');
    // '@<slug-par-défaut>/x' = 'x'.
    const ra = await call(conn.access, 'memory_read', { topic: `@${A.slug}/proj/a` });
    expect(ra.result.structuredContent.content).toBe('A');
    expect(ra.result.structuredContent.topic).toBe('proj/a');

    const ap = await call(conn.access, 'memory_append', { topic: `@${B.slug}/proj/log`, entry: 'jour 1' });
    expect(ap.result.structuredContent.topic).toBe(`@${B.slug}/proj/log`);
    const cl = await call(conn.access, 'memory_claim', { topic: `@${B.slug}/proj/new`, ttl_seconds: 60 });
    expect(cl.result.structuredContent.topic).toBe(`@${B.slug}/proj/new`);
    const rel = await call(conn.access, 'memory_release', {
      topic: `@${B.slug}/proj/new`,
      claim_token: cl.result.structuredContent.claim_token,
    });
    expect(rel.result.structuredContent.released).toBe(true);
    await call(conn.access, 'memory_write', { topic: `@${B.slug}/proj/new`, content: '# Nouveau\nB2' });
    const hi = await call(conn.access, 'memory_history', { topic: `@${B.slug}/proj/new` });
    expect(hi.result.structuredContent.topic).toBe(`@${B.slug}/proj/new`);
    expect(hi.result.structuredContent.revisions.length).toBeGreaterThanOrEqual(1);
    const di = await call(conn.access, 'memory_diff', { topic: `@${B.slug}/proj/new` });
    // Historique des versions : selon le serveur de test (UNAVAILABLE sans source de révisions).
    if (!di.result.isError) expect(di.result.structuredContent.topic).toBe(`@${B.slug}/proj/new`);

    const lb = await call(conn.access, 'memory_list', { prefix: `@${B.slug}/*` });
    const topics = lb.result.structuredContent.items.map((x: any) => x.topic);
    expect(topics).toEqual(expect.arrayContaining([`@${B.slug}/notes/b`, `@${B.slug}/proj/new`]));
    expect(topics.every((t: string) => t.startsWith(`@${B.slug}/`))).toBe(true);
    expect(lb.result.structuredContent.shared_with_me).toBeUndefined();

    const as = await call(conn.access, 'memory_assemble', { prefix: `@${B.slug}/proj/*` });
    expect(as.result.structuredContent.topics.map((x: any) => x.topic)).toContain(`@${B.slug}/proj/new`);
    expect(as.result.structuredContent.markdown).toContain(`path="@${B.slug}/proj/new"`);

    const se = await call(conn.access, 'memory_search', { query: 'Nouveau', prefix: `@${B.slug}/*` });
    if (!se.result.isError) {
      expect(se.result.structuredContent.prefix).toBe(`@${B.slug}/*`);
      for (const x of se.result.structuredContent.results)
        expect(x.topic.startsWith(`@${B.slug}/`)).toBe(true);
    }

    const ex = await call(conn.access, 'memory_export', { prefix: `@${B.slug}/proj/*` });
    expect(ex.result.isError).toBe(false);
    expect(ex.result.structuredContent.estimated_topics).toBeGreaterThanOrEqual(2);

    const del = await call(conn.access, 'memory_delete', { topic: `@${B.slug}/proj/log` });
    expect(del.result.structuredContent.topic).toBe(`@${B.slug}/proj/log`);
  });

  it('isolation : un espace dont l’utilisateur n’est pas membre reste inaccessible, même en @slug', async () => {
    const r = await call(conn.access, 'memory_read', { topic: `@${S.slug}/notes/s` });
    expect(r.result.isError).toBe(true);
    expect(JSON.stringify(r.result)).not.toContain('secret');
    const w = await call(conn.access, 'memory_write', { topic: `@${S.slug}/notes/x`, content: 'non' });
    expect(w.result.isError).toBe(true);
    const l = await call(conn.access, 'memory_list', { prefix: `@${S.slug}/*` });
    expect(l.result.isError ? [] : l.result.structuredContent.items).toEqual([]);
  });

  it('espace rejoint après le consentement : visible après rafraîchissement, rôle membre en lecture seule', async () => {
    expect(
      (await other.post(`/api/cp/orgs/${C.id}/members`, { user_id: user.userId, role: 'member' })).status,
    ).toBe(201);
    // Avant le rafraîchissement : pas encore un espace du connecteur.
    h.iam.flush();
    expect((await call(conn.access, 'memory_read', { topic: `@${C.slug}/notes/c` })).result.isError).toBe(
      true,
    );
    const t = await token({ grant_type: 'refresh_token', client_id: conn.cid, refresh_token: conn.refresh });
    expect(t.status).toBe(200);
    conn = { ...conn, access: t.json.access_token, refresh: t.json.refresh_token };
    const l = await call(conn.access, 'memory_list', {});
    expect(l.result.structuredContent.spaces.map((s: any) => s.slug)).toEqual(
      expect.arrayContaining([A.slug, B.slug, C.slug]),
    );
    const r = await call(conn.access, 'memory_read', { topic: `@${C.slug}/notes/c` });
    expect(r.result.isError).toBe(false);
    expect(r.result.structuredContent.content).toBe('dans Gamma');
    // Le rôle « member » de Gamma ne permet que la lecture : la clé y est en lecture seule.
    const w = await call(conn.access, 'memory_write', { topic: `@${C.slug}/notes/x`, content: 'non' });
    expect(w.result.isError).toBe(true);
    const k = await keysNamed(other, C.id, 'Connecteur Claude');
    expect(k).toHaveLength(1);
    expect(k[0].scopes).toEqual([{ pattern: '*', permissions: ['read'] }]);
    // Un second rafraîchissement ne crée pas de clé en double.
    const t2 = await token({ grant_type: 'refresh_token', client_id: conn.cid, refresh_token: conn.refresh });
    conn = { ...conn, access: t2.json.access_token, refresh: t2.json.refresh_token };
    expect(await keysNamed(other, C.id, 'Connecteur Claude')).toHaveLength(1);
    expect(await keysNamed(user, B.id, 'Connecteur Claude')).toHaveLength(1);
  });

  it('départ de l’espace : accès coupé', async () => {
    expect((await other.del(`/api/cp/orgs/${C.id}/members/${user.userId}`)).status).toBe(200);
    h.iam.flush();
    const r = await call(conn.access, 'memory_read', { topic: `@${C.slug}/notes/c` });
    expect(r.result.isError).toBe(true);
    const l = await call(conn.access, 'memory_list', {});
    expect(l.result.structuredContent.spaces.map((s: any) => s.slug)).not.toContain(C.slug);
    // L'espace par défaut et Beta restent accessibles.
    expect((await call(conn.access, 'memory_read', { topic: `@${B.slug}/notes/b` })).result.isError).toBe(
      false,
    );
  });

  it('priorité de l’appartenance sur un partage du même slug', async () => {
    // Beta partage notes/* en lecture avec Alpha : en tant que membre de Beta, l'écriture reste permise.
    const s = (
      await user.post(`/api/cp/orgs/${B.id}/shares`, {
        target: { org_slug: A.slug },
        label: 'notes',
        scopes: [{ pattern: 'notes/*', perms: ['read'] }],
      })
    ).json;
    expect((await user.post(`/api/cp/orgs/${A.id}/shares/accept`, { share_id: s.id })).status).toBe(200);
    h.iam.flush();
    const w = await call(conn.access, 'memory_write', { topic: `@${B.slug}/notes/b`, content: 'membre' });
    expect(w.result.isError).toBe(false);
    expect(w.result.structuredContent.topic).toBe(`@${B.slug}/notes/b`);
  });

  it('révoquer dans la console la clé d’un espace secondaire retire seulement cet espace', async () => {
    const [k] = await keysNamed(user, B.id, 'Connecteur Claude');
    expect((await user.del(`/api/cp/orgs/${B.id}/api-keys/${k.id}`)).status).toBe(200);
    h.iam.flush();
    // Le partage notes/* (lecture) reprend la main : lecture oui, écriture non.
    const r = await call(conn.access, 'memory_read', { topic: `@${B.slug}/notes/b` });
    expect(r.result.isError).toBe(false);
    expect(r.result.structuredContent.content).toBe('membre');
    const w = await call(conn.access, 'memory_write', { topic: `@${B.slug}/notes/b`, content: 'non' });
    expect(w.result.isError).toBe(true);
    expect((await call(conn.access, 'memory_read', { topic: `@${B.slug}/proj/new` })).result.isError).toBe(
      true,
    );
    // L'espace par défaut fonctionne ; le rafraîchissement ne recrée pas la clé révoquée.
    expect((await call(conn.access, 'memory_read', { topic: 'proj/a' })).result.isError).toBe(false);
    const t = await token({ grant_type: 'refresh_token', client_id: conn.cid, refresh_token: conn.refresh });
    expect(t.status).toBe(200);
    conn = { ...conn, access: t.json.access_token, refresh: t.json.refresh_token };
    const live = (await keysNamed(user, B.id, 'Connecteur Claude')).filter((x) => !x.revoked_at);
    expect(live).toHaveLength(0);
    const l = await call(conn.access, 'memory_list', {});
    expect(l.result.structuredContent.spaces.map((s: any) => s.slug)).toEqual([A.slug]);
  });

  it('révoquer l’autorisation révoque les clés de tous ses espaces', async () => {
    const c2 = await connect('Codex', B.id, 'read');
    expect(
      (await call(c2.access, 'memory_read', { topic: `@${A.slug}/proj/a` })).result.structuredContent.content,
    ).toBe('A');
    // Lecture seule partout : le niveau choisi s'applique à tous les espaces.
    expect(
      (await call(c2.access, 'memory_write', { topic: `@${A.slug}/proj/z`, content: 'non' })).result.isError,
    ).toBe(true);
    const r = await fetch(`${srv.base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c2.cid, token: c2.refresh }).toString(),
    });
    expect(r.status).toBe(200);
    for (const o of [A, B]) {
      const k = await keysNamed(user, o.id, 'Connecteur Codex');
      expect(k).toHaveLength(1);
      expect(k[0].revoked_at).toBeTruthy();
    }
    h.iam.flush();
    expect((await call(c2.access, 'memory_list', {})).status).toBe(401);
  });

  it('révoquer la clé de l’espace par défaut coupe le connecteur et ses autres clés', async () => {
    const c3 = await connect('Cursor', A.id);
    const [k] = await keysNamed(user, A.id, 'Connecteur Cursor');
    expect((await user.del(`/api/cp/orgs/${A.id}/api-keys/${k.id}`)).status).toBe(200);
    h.iam.flush();
    expect((await call(c3.access, 'memory_read', { topic: `@${B.slug}/notes/b` })).status).toBe(401);
    const t = await token({ grant_type: 'refresh_token', client_id: c3.cid, refresh_token: c3.refresh });
    expect(t.status).toBe(400);
    const [kb] = await keysNamed(user, B.id, 'Connecteur Cursor');
    expect(kb.revoked_at).toBeTruthy();
  });

  it('clé API classique : un seul espace, @slug d’un autre espace de l’utilisateur inaccessible', async () => {
    const k = (
      await user.post(`/api/cp/orgs/${A.id}/api-keys`, { name: 'cli', scopes: [{ pattern: '*', perms: 15 }] })
    ).json.key as string;
    const r = await rpc(bus.base, k, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_read', arguments: { topic: `@${B.slug}/proj/new` } },
    });
    expect(r.json.result.isError).toBe(true);
    const l = await rpc(bus.base, k, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'memory_list', arguments: {} },
    });
    expect(l.json.result.structuredContent.spaces).toBeUndefined();
  });
});

describe('adressage des espaces (unitaire)', () => {
  const p = {
    orgId: 'o-a',
    orgSlug: 'alpha',
    actor: 'k:a',
    actorType: 'api_key' as const,
    actorId: 'a',
    keyId: 'a',
    spaces: [
      { slug: 'alpha', name: 'Alpha', keyId: 'a', default: true },
      { slug: 'beta', name: 'Beta', keyId: 'b', default: false },
    ],
  };
  const { spaces: _s, ...classicP } = p;
  const q = { ...classicP, orgId: 'o-b', orgSlug: 'beta', actor: 'k:b', actorId: 'b', keyId: 'b' };
  const auth = { principalByKeyId: async (k: string) => (k === 'b' ? q : null) } as any;

  it('route, retire le préfixe, laisse les partages et le défaut', async () => {
    expect(await routeSpace(auth, p, 'topic', { topic: '@beta/x/y' })).toEqual({
      principal: q,
      args: { topic: 'x/y' },
      prefix: '@beta/',
    });
    expect(await routeSpace(auth, p, 'prefix', { prefix: '@beta/*' })).toMatchObject({
      args: { prefix: '*' },
    });
    expect(await routeSpace(auth, p, 'topic', { topic: '@alpha/x' })).toEqual({
      principal: p,
      args: { topic: 'x' },
      prefix: null,
    });
    const share = await routeSpace(auth, p, 'topic', { topic: '@partner/x' });
    expect(share.principal).toBe(p);
    expect(share.args).toEqual({ topic: '@partner/x' });
    // Clé classique (sans espaces) : inchangé.
    const classic = await routeSpace(auth, classicP, 'topic', { topic: '@beta/x' });
    expect(classic.args).toEqual({ topic: '@beta/x' });
  });

  it('repréfixe les chemins (recherche, diff, assemble) sans toucher les chemins déjà adressés', () => {
    expect(
      prefixResult(
        { query: 'x', prefix: '*', results: [{ topic: 'a/b' }, { topic: '@partner/c' }] },
        '@beta/',
      ),
    ).toEqual({ query: 'x', prefix: '@beta/*', results: [{ topic: '@beta/a/b' }, { topic: '@partner/c' }] });
    expect(prefixResult({ topic: 'a', from: null }, '@beta/')).toEqual({ topic: '@beta/a', from: null });
    expect(
      prefixResult(
        {
          markdown: '<!-- kerno:assemble prefix="p/*" org="beta" -->\n<!-- kerno:topic path="p/x" -->',
          topics: [],
        },
        '@beta/',
      ).markdown,
    ).toBe('<!-- kerno:assemble prefix="@beta/p/*" org="beta" -->\n<!-- kerno:topic path="@beta/p/x" -->');
    expect(prefixResult({ items: [], next_cursor: null, shared_with_me: [] }, '@beta/')).toEqual({
      items: [],
      next_cursor: null,
    });
  });
});
