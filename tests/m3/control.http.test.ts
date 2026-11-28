/**
 * Control plane HTTP : M3-CA-02 (Magic Link), M3-CA-03 (création d'org), M3-CA-10 (flux de
 * partage complet), M3-CA-13 (matrice RBAC), M3-CA-16 (explain), sécurité CSRF / en-têtes.
 */
import { OrgKeys } from '@kerno/bus';
import { TERMS_VERSION } from '@kerno/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, ORIGIN, startControl } from '../helpers/control.ts';
import { codeOf, type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let n = 0;
const email = () => `user${Date.now()}${n++}@acme.test`;
const slug = () => `org-${Date.now().toString(36)}${(n++).toString(36)}`;

beforeAll(async () => {
  h = await iamHarness();
  srv = await startControl(h);
});
afterAll(async () => {
  await srv.close();
  await h.close();
});

describe('Magic Link (M3-CA-02)', () => {
  it('inscription → e-mail → lien → session ; lien réutilisé ou expiré → refus', async () => {
    const e = email();
    const c = await srv.login(e);
    expect(c.userId).toMatch(/^[0-9a-f-]{36}$/);
    const me = await c.get('/api/cp/me');
    expect(me.status).toBe(200);
    expect(me.json.email).toBe(e);
    // cookie de session HttpOnly + SameSite=Lax
    const r = await new Client(srv.base).post('/api/auth/sign-in/magic-link', { email: e });
    expect(r.status).toBe(200);
    const url = /https?:\/\/\S+/.exec(srv.mailer.last(e)!.text)![0].replace(/^https?:\/\/[^/]+/, '');
    const fresh = new Client(srv.base);
    const ok = await fresh.req('GET', url);
    expect(ok.status).toBeLessThan(400);
    const sc = ok.headers.getSetCookie().find((x) => x.includes('session_token'))!;
    expect(sc).toMatch(/HttpOnly/i);
    expect(sc).toMatch(/SameSite=Lax/i);
    // réutilisation
    const again = new Client(srv.base);
    const re = await again.req('GET', url);
    expect(again.cookies.has('better-auth.session_token')).toBe(false);
    expect(re.status === 302 ? re.headers.get('location') : String(re.status)).toMatch(/error|40/i);
    // expiration (lien valable 2 s en test)
    await new Promise((r2) => setTimeout(r2, 50));
    await new Client(srv.base).post('/api/auth/sign-in/magic-link', { email: e });
    const url2 = /https?:\/\/\S+/.exec(srv.mailer.last(e)!.text)![0].replace(/^https?:\/\/[^/]+/, '');
    await new Promise((r2) => setTimeout(r2, 2200));
    const late = new Client(srv.base);
    const lr = await late.req('GET', url2);
    expect(late.cookies.has('better-auth.session_token')).toBe(false);
    expect(lr.headers.get('location') ?? '').toMatch(/error/i);
  });

  it('sans session → 401 ; sans jeton CSRF ou mauvaise origine → 403', async () => {
    const anon = new Client(srv.base);
    expect((await anon.get('/api/cp/me')).status).toBe(401);
    const c = await srv.login(email());
    const bad = await c.req(
      'POST',
      '/api/cp/orgs',
      { name: 'x', slug: slug(), accept_terms: true },
      { 'x-csrf-token': 'nope' },
    );
    expect(bad.status).toBe(403);
    const evil = await c.req(
      'POST',
      '/api/cp/orgs',
      { name: 'x', slug: slug(), accept_terms: true },
      { origin: 'https://evil.example' },
    );
    expect(evil.status).toBe(403);
    const r = await c.get('/api/cp/me');
    expect(r.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(r.headers.get('content-security-policy')).not.toContain('unsafe-inline');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
  });
});

describe('Création d’org (M3-CA-03)', () => {
  it('auth.organization + kerno.orgs + billing_configs(free) + cfg Valkey en une opération ; slug en conflit → 409', async () => {
    const em = email();
    const c = await srv.login(em);
    const s = slug();
    const r = await c.post('/api/cp/orgs', { name: 'Acme', slug: s, accept_terms: true, professional: true });
    expect(r.status).toBe(201);
    const id = r.json.id;
    const row = await h.db.pool.query(
      `SELECT a.slug::text, o.status, b.mode, b.stripe_customer_id FROM auth.organization a JOIN kerno.orgs o ON o.id = a.id
         JOIN kerno.billing_configs b ON b.org_id = a.id WHERE a.id = $1`,
      [id],
    );
    expect(row.rows[0]).toEqual({ slug: s, status: 'active', mode: 'free', stripe_customer_id: null });
    // Conclusion du contrat : version des CGU acceptée, date et auteur enregistrés, et tracés dans l'audit.
    const terms = await h.db.pool.query(
      'SELECT terms_version, terms_accepted_at, terms_accepted_by FROM kerno.orgs WHERE id = $1',
      [id],
    );
    expect(terms.rows[0].terms_version).toBe(TERMS_VERSION);
    expect(terms.rows[0].terms_accepted_at).toBeInstanceOf(Date);
    expect(terms.rows[0].terms_accepted_by).toBe(c.userId);
    const created = await h.db.pool.query(
      "SELECT details FROM kerno.audit_log WHERE org_id = $1 AND action = 'org.create'",
      [id],
    );
    expect(created.rows[0].details).toMatchObject({ terms_version: TERMS_VERSION, professional: true });
    expect(
      (await h.db.pool.query('SELECT customer_kind FROM kerno.orgs WHERE id = $1', [id])).rows[0],
    ).toEqual({
      customer_kind: 'business',
    });
    // Professionnel : pas de confirmation « consommateur » envoyée.
    expect(srv.mailer.sent.some((m) => m.to === em && m.subject.includes('Confirmation'))).toBe(false);
    expect(await h.redis.hget(new OrgKeys(id).cfg, 'mode')).toBe('free');
    const owner = await h.db.pool.query(
      'SELECT role FROM auth.member WHERE organization_id = $1 AND user_id = $2',
      [id, c.userId],
    );
    expect(owner.rows[0].role).toBe('owner');
    const dup = await c.post('/api/cp/orgs', { name: 'Autre', slug: s, accept_terms: true });
    expect(dup.status).toBe(409);
    expect(dup.headers.get('content-type')).toContain('application/problem+json');
    expect((await c.post('/api/cp/orgs', { name: 'x', slug: 'Bad_Slug', accept_terms: true })).status).toBe(
      400,
    );
  });

  it('sans la case « conditions » cochée → 400, aucun espace créé', async () => {
    const c = await srv.login(email());
    const s = slug();
    for (const body of [
      { name: 'Acme', slug: s },
      { name: 'Acme', slug: s, accept_terms: 'oui' },
    ]) {
      const r = await c.post('/api/cp/orgs', body);
      expect(r.status).toBe(400);
      expect(r.json.details).toMatchObject({ field: 'accept_terms', terms_version: TERMS_VERSION });
    }
    const n = await h.db.pool.query('SELECT 1 FROM auth.organization WHERE slug = $1', [s]);
    expect(n.rowCount).toBe(0);
  });

  it('renommage par le propriétaire : nom affiché changé, identifiant immuable, audit', async () => {
    const c = await srv.login(email());
    const s = slug();
    const { id } = (await c.post('/api/cp/orgs', { name: 'Acme', slug: s, accept_terms: true })).json;
    const r = await c.patch(`/api/cp/orgs/${id}`, { name: '  Acme Studio ' });
    expect(r.status).toBe(200);
    expect(r.json.name).toBe('Acme Studio');
    const g = (await c.get(`/api/cp/orgs/${id}`)).json;
    expect([g.name, g.slug]).toEqual(['Acme Studio', s]);
    expect((await c.patch(`/api/cp/orgs/${id}`, { name: '' })).status).toBe(400);
    expect((await c.patch(`/api/cp/orgs/${id}`, { name: 'x'.repeat(121) })).status).toBe(400);
    const a = await h.db.pool.query(
      "SELECT count(*)::int AS n FROM kerno.audit_log WHERE org_id = $1 AND action = 'org.update'",
      [id],
    );
    expect(a.rows[0].n).toBe(1);
  });
});

async function orgWith(owner: Client) {
  const r = await owner.post('/api/cp/orgs', { name: 'O', slug: slug(), accept_terms: true });
  return r.json as { id: string; slug: string };
}

describe('Matrice RBAC (M3-CA-13)', () => {
  it('owner / admin / member / non-membre / membre d’une autre org', async () => {
    const owner = await srv.login(email());
    const o = await orgWith(owner);
    const admin = await srv.login(email());
    const member = await srv.login(email());
    const stranger = await srv.login(email());
    const other = await srv.login(email());
    await orgWith(other);
    await owner.post(`/api/cp/orgs/${o.id}/members`, { user_id: admin.userId, role: 'admin' });
    await owner.post(`/api/cp/orgs/${o.id}/members`, { user_id: member.userId, role: 'member' });
    const sa = (await owner.post(`/api/cp/orgs/${o.id}/service-accounts`, { name: 'bot' })).json;
    const base = `/api/cp/orgs/${o.id}`;
    type Call = [string, string, unknown?];
    const routes: { name: string; call: () => Call; min: 'owner' | 'admin' | 'member' }[] = [
      { name: 'get org', call: () => ['GET', base], min: 'member' },
      { name: 'patch org', call: () => ['PATCH', base, { require_cas: false }], min: 'owner' },
      { name: 'members', call: () => ['GET', `${base}/members`], min: 'member' },
      { name: 'service accounts', call: () => ['GET', `${base}/service-accounts`], min: 'admin' },
      {
        name: 'create sa',
        call: () => ['POST', `${base}/service-accounts`, { name: `sa${n++}` }],
        min: 'admin',
      },
      { name: 'disable sa', call: () => ['POST', `${base}/service-accounts/${sa.id}/disable`], min: 'admin' },
      { name: 'list keys', call: () => ['GET', `${base}/api-keys`], min: 'member' },
      { name: 'grants', call: () => ['GET', `${base}/grants`], min: 'member' },
      {
        name: 'create grant',
        call: () => [
          'POST',
          `${base}/grants`,
          { pattern: `g${n++}/*`, perms: ['read'], grantee: { type: 'member_role', role: 'member' } },
        ],
        min: 'admin',
      },
      { name: 'shares', call: () => ['GET', `${base}/shares?direction=outbound`], min: 'admin' },
      {
        name: 'create share',
        call: () => [
          'POST',
          `${base}/shares`,
          { target: { token: true }, label: `l${n++}`, scopes: [{ pattern: 'x/*', perms: ['read'] }] },
        ],
        min: 'admin',
      },
      {
        name: 'domains add',
        call: () => ['POST', `${base}/domains`, { domain: `d${n++}.example.com` }],
        min: 'owner',
      },
      {
        name: 'explain',
        call: () => ['POST', `${base}/acl/explain`, { principal: { user_id: member.userId }, topic: 'x' }],
        min: 'admin',
      },
      { name: 'audit', call: () => ['GET', `${base}/audit`], min: 'admin' },
      { name: 'audit verify', call: () => ['GET', `${base}/audit/verify`], min: 'admin' },
      { name: 'audit export', call: () => ['GET', `${base}/audit/export`], min: 'owner' },
      { name: 'teams create', call: () => ['POST', `${base}/teams`, { name: `t${n++}` }], min: 'admin' },
    ];
    const rank = { member: 1, admin: 2, owner: 3 };
    const who: [Client, 'owner' | 'admin' | 'member' | null][] = [
      [owner, 'owner'],
      [admin, 'admin'],
      [member, 'member'],
      [stranger, null],
      [other, null],
    ];
    // disable sa en dernier (ressource consommée) : un nouvel SA pour chaque appelant autorisé
    for (const r of routes) {
      for (const [c, role] of who) {
        if (r.name === 'disable sa') {
          const fresh = (await owner.post(`${base}/service-accounts`, { name: `sa${n++}` })).json;
          r.call = () => ['POST', `${base}/service-accounts/${fresh.id}/disable`];
        }
        const [m, p, b] = r.call();
        const res = await c.req(m, p, b);
        const expected = role === null ? 404 : rank[role] >= rank[r.min] ? 'ok' : 403;
        const got = res.status < 300 ? 'ok' : res.status;
        expect(got, `${r.name} as ${role ?? 'non-member'}: ${JSON.stringify(res.json)}`).toBe(expected);
      }
    }
  });

  it('un member ne peut pas créer une clé excédant ses droits ; il ne voit que ses clés', async () => {
    const owner = await srv.login(email());
    const o = await orgWith(owner);
    const member = await srv.login(email());
    await owner.post(`/api/cp/orgs/${o.id}/members`, { user_id: member.userId, role: 'member' });
    const base = `/api/cp/orgs/${o.id}/api-keys`;
    expect(
      (await member.post(base, { name: 'x', scopes: [{ pattern: '*', perms: ['read', 'write'] }] })).status,
    ).toBe(403);
    const ok = await member.post(base, { name: 'x', scopes: [{ pattern: 'docs/*', perms: ['read'] }] });
    expect(ok.status).toBe(201);
    expect(ok.json.key).toMatch(/^mb_live_/);
    await owner.post(base, { name: 'owner-key', scopes: [{ pattern: '*', perms: 31 }] });
    const mine = await member.get(base);
    expect(mine.json.map((k: { name: string }) => k.name)).toEqual(['x']);
    expect(JSON.stringify(mine.json)).not.toContain('mb_live_'); // jamais réaffichée
    expect(
      (await member.post(base, { name: 'org', owner: { org: true }, scopes: [{ pattern: '*', perms: 1 }] }))
        .status,
    ).toBe(403);
    expect((await owner.get(base)).json.length).toBe(2);
  });
});

describe('Flux de partage complet (M3-CA-10)', () => {
  it('slug, domaine vérifié, jeton ; acceptation ; grant interne ; modification des scopes ; résiliation', async () => {
    const aOwner = await srv.login(email());
    const bOwner = await srv.login(email());
    const a = await orgWith(aOwner);
    const b = await orgWith(bOwner);
    const A = `/api/cp/orgs/${a.id}`;
    const B = `/api/cp/orgs/${b.id}`;
    // données de A
    const ka = (await aOwner.post(`${A}/api-keys`, { name: 'a', scopes: [{ pattern: '*', perms: 31 }] })).json
      .key;
    const pa = await h.iam.authenticate(ka);
    await h.bus.write(pa, { topic: 'proj/x', content: 'X' });
    await h.bus.write(pa, { topic: 'proj/y', content: 'Y' });
    // 1) par slug
    const s1 = (
      await aOwner.post(`${A}/shares`, {
        target: { org_slug: b.slug },
        label: 'slug',
        scopes: [{ pattern: 'proj/x', perms: ['read'] }],
      })
    ).json;
    const inbound = (await bOwner.get(`${B}/shares?direction=inbound`)).json;
    expect(inbound.find((s: { id: string }) => s.id === s1.id)?.status).toBe('pending');
    {
      const acc = await bOwner.post(`${B}/shares/accept`, { share_id: s1.id });
      expect(acc.status, JSON.stringify(acc.json)).toBe(200);
    }
    // membre de B sans grant interne : pas d'accès
    const bm = await srv.login(email());
    await bOwner.post(`${B}/members`, { user_id: bm.userId, role: 'member' });
    const kbm = (
      await bOwner.post(`${B}/api-keys`, {
        name: 'm',
        owner: { user: bm.userId },
        scopes: [{ pattern: `@${a.slug}/*`, perms: 15 }],
      })
    ).json.key;
    const pbm = await h.iam.authenticate(kbm);
    expect(await codeOf(h.bus.read(pbm, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND');
    // grant interne → accès borné au share
    await bOwner.post(`${B}/grants`, {
      pattern: `@${a.slug}/*`,
      perms: ['read', 'write'],
      grantee: { type: 'user', id: bm.userId },
    });
    expect((await h.bus.read(pbm, { topic: `@${a.slug}/proj/x` })).permissions).toEqual(['read']);
    expect(await codeOf(h.bus.read(pbm, { topic: `@${a.slug}/proj/y` }))).toBe('NOT_FOUND');
    // A modifie les scopes → effet immédiat
    await aOwner.put(`${A}/shares/${s1.id}/scopes`, {
      scopes: [{ pattern: 'proj/*', perms: ['read', 'write'] }],
    });
    expect((await h.bus.read(pbm, { topic: `@${a.slug}/proj/y` })).permissions).toEqual(['read', 'write']);
    // B résilie → effet immédiat
    expect((await bOwner.del(`${B}/shares/${s1.id}`)).status).toBe(200);
    expect(await codeOf(h.bus.read(pbm, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND');

    // 2) par jeton : usage unique
    const s2 = (
      await aOwner.post(`${A}/shares`, {
        target: { token: true },
        label: 'jeton',
        scopes: [{ pattern: 'proj/*', perms: ['read'] }],
      })
    ).json;
    expect(s2.token).toMatch(/^mbs_[0-9A-Za-z]{43}$/);
    expect((await bOwner.post(`${B}/shares/accept`, { token: s2.token })).status).toBe(200);
    const cOwner = await srv.login(email());
    const c = await orgWith(cOwner);
    expect((await cOwner.post(`/api/cp/orgs/${c.id}/shares/accept`, { token: s2.token })).status).toBe(404);
    const kb = (
      await bOwner.post(`${B}/api-keys`, { name: 'b', scopes: [{ pattern: `@${a.slug}/*`, perms: 15 }] })
    ).json.key;
    expect((await h.bus.read(await h.iam.authenticate(kb), { topic: `@${a.slug}/proj/y` })).content).toBe(
      'Y',
    );
    // A révoque
    await aOwner.del(`${A}/shares/${s2.id}`);
    expect(await codeOf(h.bus.read(await h.iam.authenticate(kb), { topic: `@${a.slug}/proj/y` }))).toBe(
      'NOT_FOUND',
    );

    // 3) par domaine : non vérifié → refus ; vérifié → acceptation
    const dom = `partner${n++}.example.org`;
    const s3 = (
      await aOwner.post(`${A}/shares`, {
        target: { domain: dom },
        label: 'domaine',
        scopes: [{ pattern: 'proj/*', perms: ['read'] }],
      })
    ).json;
    expect((await bOwner.post(`${B}/shares/accept`, { share_id: s3.id })).status).toBe(404);
    const d = (await bOwner.post(`${B}/domains`, { domain: dom })).json;
    expect((await bOwner.post(`${B}/domains/${dom}/verify`)).status).toBe(400); // TXT absent
    h.txt.set(d.txt_name, [[d.txt_value]]);
    expect((await bOwner.post(`${B}/domains/${dom}/verify`)).json.verified).toBe(true);
    expect(
      (await bOwner.get(`${B}/shares?direction=inbound`)).json.some((s: { id: string }) => s.id === s3.id),
    ).toBe(true);
    expect((await bOwner.post(`${B}/shares/accept`, { share_id: s3.id })).status).toBe(200);
    expect((await h.bus.read(await h.iam.authenticate(kb), { topic: `@${a.slug}/proj/x` })).content).toBe(
      'X',
    );
    // refus d'un share en attente
    const s4 = (
      await aOwner.post(`${A}/shares`, {
        target: { org_slug: b.slug },
        label: 'refus',
        scopes: [{ pattern: 'z/*', perms: ['read'] }],
      })
    ).json;
    expect((await bOwner.post(`${B}/shares/${s4.id}/decline`)).status).toBe(200);
    expect((await bOwner.post(`${B}/shares/accept`, { share_id: s4.id })).status).toBe(404);
    // audit des deux côtés
    const auditA = (await aOwner.get(`${A}/audit?action=share.accept`)).json.items;
    expect(auditA.length).toBeGreaterThanOrEqual(3);
    expect(auditA.every((x: { actor_org_id: string }) => x.actor_org_id === b.id)).toBe(true);
    expect((await aOwner.get(`${A}/audit/verify`)).json.ok).toBe(true);
  });
});

describe('acl/explain (M3-CA-16)', () => {
  it('trace cohérente avec resolve, côté émetteur masqué', async () => {
    const aOwner = await srv.login(email());
    const bOwner = await srv.login(email());
    const a = await orgWith(aOwner);
    const b = await orgWith(bOwner);
    const s = (
      await aOwner.post(`/api/cp/orgs/${a.id}/shares`, {
        target: { org_slug: b.slug },
        label: 'e',
        scopes: [
          { pattern: 'proj/*', perms: ['read', 'write'] },
          { pattern: 'proj/legal/*', perms: ['write'], effect: 'deny' },
        ],
      })
    ).json;
    await bOwner.post(`/api/cp/orgs/${b.id}/shares/accept`, { share_id: s.id });
    const r = await bOwner.post(`/api/cp/orgs/${b.id}/acl/explain`, {
      principal: { user_id: bOwner.userId },
      topic: `@${a.slug}/proj/legal/y`,
    });
    expect(r.status).toBe(200);
    expect(r.json.permissions).toEqual(['read']);
    expect(JSON.stringify(r.json.trace)).not.toContain('legal');
    const r2 = await bOwner.post(`/api/cp/orgs/${b.id}/acl/explain`, {
      principal: { user_id: bOwner.userId },
      topic: 'mine/x',
    });
    expect(r2.json.permissions).toEqual(['read', 'write', 'append', 'claim', 'admin']);
    expect(r2.json.trace[0].step).toBe('baseline');
    void ORIGIN;
  });
});
