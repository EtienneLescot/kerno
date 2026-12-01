/**
 * Serveur d'autorisation OAuth 2.1 des connecteurs MCP : découverte, enregistrement dynamique et
 * CIMD, consentement, PKCE, jetons adossés à une clé API, rotation et détection de réutilisation,
 * révocation, refus des redirections non déclarées, garde anti-SSRF.
 */
import { createHash, sign as cryptoSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  isCimdClientId,
  isPublicAddress,
  pinnedLookup,
  redirectMatches,
  validRedirectUri,
} from '../../apps/control/src/oauth.ts';
import { slug } from '../helpers/bus.ts';
import { type Client, startControl } from '../helpers/control.ts';
import { rpc, startApp } from '../helpers/http.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

const RESOURCE = 'https://api.kerno.test/mcp';
const CIMD_ID = 'https://client.example.test/oauth/metadata.json';
const REDIRECT = 'https://client.example.test/callback';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let bus: Awaited<ReturnType<typeof startApp>>;
let user: Client & { userId: string };
let orgId: string;
let orgSlug: string;
const cimdDocs = new Map<string, unknown>();
let cimdFetches = 0;

beforeAll(async () => {
  h = await iamHarness();
  srv = await startControl(h, undefined, {
    oauth: {
      resource: RESOURCE,
      fetchClientMetadata: async (url) => {
        cimdFetches++;
        const d = cimdDocs.get(url);
        if (!d) throw new Error('not found');
        return d;
      },
    },
  });
  bus = await startApp(h as any);
  user = await srv.login(`oauth${Date.now()}@kerno.test`);
  const o = await user.post('/api/cp/orgs', { name: 'Acme', slug: slug('oauth'), accept_terms: true });
  expect(o.status).toBe(201);
  orgId = o.json.id;
  orgSlug = o.json.slug;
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

async function register(body: Record<string, unknown> = {}) {
  const r = await fetch(`${srv.base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT], ...body }),
  });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}

async function authorizeUrl(params: Record<string, string>) {
  const u = new URL(`${srv.base}/oauth/authorize`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { redirect: 'manual' });
  return { status: r.status, location: r.headers.get('location'), text: await r.text() };
}

/** Parcours complet jusqu'au code : autorisation, consentement dans la console, retour. */
async function getCode(
  clientId: string,
  p = pkce(),
  extra: Record<string, string> = {},
  access = 'write',
  who: { user: Client; orgId: string } = { user, orgId },
) {
  const a = await authorizeUrl({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    state: 'st-123',
    resource: RESOURCE,
    ...extra,
  });
  expect(a.status).toBe(302);
  const id = /\/autoriser\/([A-Za-z0-9_-]+)$/.exec(a.location!)![1]!;
  const d = await who.user.get(`/api/cp/oauth/requests/${id}`);
  expect(d.status).toBe(200);
  const ok = await who.user.post(`/api/cp/oauth/requests/${id}/approve`, { org_id: who.orgId, access });
  expect(ok.status).toBe(200);
  const back = new URL(ok.json.redirect_to);
  expect(back.searchParams.get('state')).toBe('st-123');
  expect(back.searchParams.get('iss')).toBe(srv.base);
  return { code: back.searchParams.get('code')!, verifier: p.verifier, describe: d.json };
}

async function token(body: Record<string, string>, headers: Record<string, string> = {}) {
  const r = await fetch(`${srv.base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
  });
  return { status: r.status, json: (await r.json()) as Record<string, any>, headers: r.headers };
}

const exchange = (clientId: string, code: string, verifier: string) =>
  token({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    resource: RESOURCE,
  });

const tool = (accessToken: string, name: string, args: Record<string, unknown>) =>
  rpc(bus.base, accessToken, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });

describe('découverte', () => {
  it('métadonnées du serveur d’autorisation (RFC 8414)', async () => {
    const r = await fetch(`${srv.base}/.well-known/oauth-authorization-server`);
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    const m = (await r.json()) as Record<string, any>;
    expect(m.issuer).toBe(srv.base);
    expect(m.authorization_endpoint).toBe(`${srv.base}/oauth/authorize`);
    expect(m.code_challenge_methods_supported).toEqual(['S256']);
    expect(m.client_id_metadata_document_supported).toBe(true);
    expect(m.registration_endpoint).toBe(`${srv.base}/oauth/register`);
  });

  it('la ressource MCP publie le serveur d’autorisation et l’annonce sur 401', async () => {
    const { createApp } = await import('../../apps/bus/src/app.ts');
    const { ExportTokens } = await import('@kerno/export');
    const app = createApp({
      bus: h.bus,
      exportTokens: new ExportTokens('x'.repeat(40)),
      publicBaseUrl: 'https://api.kerno.test',
      authorizationServers: ['https://console.kerno.test'],
    });
    for (const p of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await app.request(p);
      const j = (await r.json()) as Record<string, any>;
      expect(j.resource).toBe(RESOURCE);
      expect(j.authorization_servers).toEqual(['https://console.kerno.test']);
    }
    const r = await app.request('/mcp', { method: 'POST', body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toBe(
      'Bearer resource_metadata="https://api.kerno.test/.well-known/oauth-protected-resource/mcp"',
    );
  });
});

describe('parcours complet (client enregistré dynamiquement)', () => {
  it('code → jetons → appel MCP → rafraîchissement → révocation', async () => {
    const reg = await register();
    expect(reg.status).toBe(201);
    expect(reg.json.token_endpoint_auth_method).toBe('none');
    expect(reg.json.client_secret).toBeUndefined();
    const cid = reg.json.client_id as string;

    const { code, verifier, describe: d } = await getCode(cid);
    expect(d.client.name).toBe('Claude');
    expect(d.client.verified_domain).toBeNull();
    expect(d.redirect_host).toBe('client.example.test');

    const t = await exchange(cid, code, verifier);
    expect(t.status).toBe(200);
    expect(t.headers.get('cache-control')).toBe('no-store');
    expect(t.json.token_type).toBe('Bearer');
    expect(t.json.expires_in).toBe(3600);
    expect(t.json.access_token).toMatch(/^mb_oat_/);
    expect(t.json.refresh_token).toMatch(/^mb_ort_/);

    // Le jeton d'accès vaut la clé API créée à l'échange : écriture et lecture dans l'espace.
    const w = await tool(t.json.access_token, 'memory_write', {
      topic: 'demo/decisions',
      content: 'OAuth OK',
    });
    expect(w.status).toBe(200);
    expect(w.json.result.isError).toBe(false);
    const keys = await user.get(`/api/cp/orgs/${orgId}/api-keys`);
    const k = keys.json.find((x: { name: string }) => x.name === 'Connecteur Claude');
    expect(k).toBeTruthy();
    expect(k.scopes).toEqual([{ pattern: '*', permissions: ['read', 'write', 'append', 'claim'] }]);

    // Code à usage unique : rejoué, il révoque tout ce qu'il a émis.
    const again = await exchange(cid, code, verifier);
    expect(again.status).toBe(400);
    expect(again.json.error).toBe('invalid_grant');
    h.iam.flush();
    expect((await tool(t.json.access_token, 'memory_read', { topic: 'demo/decisions' })).status).toBe(401);
  });

  it('rotation du jeton de rafraîchissement ; réutilisation = autorisation révoquée', async () => {
    const cid = (await register()).json.client_id as string;
    const { code, verifier } = await getCode(cid);
    const t1 = (await exchange(cid, code, verifier)).json;
    const t2 = await token({ grant_type: 'refresh_token', client_id: cid, refresh_token: t1.refresh_token });
    expect(t2.status).toBe(200);
    expect(t2.json.refresh_token).not.toBe(t1.refresh_token);
    const r = await tool(t2.json.access_token, 'memory_read', { topic: 'demo/decisions' });
    expect(r.status).toBe(200);
    expect(r.json.result.structuredContent.content).toBe('OAuth OK');

    const reuse = await token({
      grant_type: 'refresh_token',
      client_id: cid,
      refresh_token: t1.refresh_token,
    });
    expect(reuse.status).toBe(400);
    expect(reuse.json.error).toBe('invalid_grant');
    const after = await token({
      grant_type: 'refresh_token',
      client_id: cid,
      refresh_token: t2.json.refresh_token,
    });
    expect(after.status).toBe(400);
    h.iam.flush();
    expect((await tool(t2.json.access_token, 'memory_read', { topic: 'demo/decisions' })).status).toBe(401);
  });

  it('révocation RFC 7009 par le client ; la clé disparaît de la console', async () => {
    const cid = (await register({ client_name: 'Codex' })).json.client_id as string;
    const { code, verifier } = await getCode(cid);
    const t = (await exchange(cid, code, verifier)).json;
    const other = (await register()).json.client_id as string;
    // Un autre client ne peut pas révoquer ce jeton (réponse 200, sans effet).
    const r0 = await fetch(`${srv.base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: other, token: t.access_token }).toString(),
    });
    expect(r0.status).toBe(200);
    expect((await tool(t.access_token, 'memory_list', {})).status).toBe(200);
    const r = await fetch(`${srv.base}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, token: t.refresh_token }).toString(),
    });
    expect(r.status).toBe(200);
    h.iam.flush();
    expect((await tool(t.access_token, 'memory_list', {})).status).toBe(401);
    const keys = await user.get(`/api/cp/orgs/${orgId}/api-keys`);
    expect(keys.json.find((x: { name: string }) => x.name === 'Connecteur Codex').revoked_at).toBeTruthy();
  });

  it('révoquer la clé dans la console coupe la connexion et le rafraîchissement', async () => {
    const cid = (await register({ client_name: 'Cursor' })).json.client_id as string;
    const { code, verifier } = await getCode(cid);
    const t = (await exchange(cid, code, verifier)).json;
    const keys = await user.get(`/api/cp/orgs/${orgId}/api-keys`);
    const k = keys.json.find(
      (x: { name: string; revoked_at: string | null }) => x.name === 'Connecteur Cursor',
    );
    expect((await user.del(`/api/cp/orgs/${orgId}/api-keys/${k.id}`)).status).toBe(200);
    h.iam.flush();
    expect((await tool(t.access_token, 'memory_list', {})).status).toBe(401);
    const r = await token({ grant_type: 'refresh_token', client_id: cid, refresh_token: t.refresh_token });
    expect(r.status).toBe(400);
  });

  it('accès en lecture seule : l’écriture est refusée', async () => {
    const cid = (await register({ client_name: 'Lecteur' })).json.client_id as string;
    const { code, verifier } = await getCode(cid, pkce(), {}, 'read');
    const t = (await exchange(cid, code, verifier)).json;
    expect((await tool(t.access_token, 'memory_read', { topic: 'demo/decisions' })).json.result.isError).toBe(
      false,
    );
    const w = await tool(t.access_token, 'memory_write', { topic: 'demo/x', content: 'non' });
    expect(w.json.result.isError).toBe(true);
  });

  it('dossiers partagés par une autre org : visibles du connecteur, dans les limites du partage', async () => {
    const cid = (await register({ client_name: 'Partage' })).json.client_id as string;
    const { code, verifier } = await getCode(cid);
    const t = (await exchange(cid, code, verifier)).json;
    // Une org partenaire écrit puis partage proj/* en lecture avec l'espace du connecteur.
    const p = await user.post('/api/cp/orgs', {
      name: 'Partenaire',
      slug: slug('oapart'),
      accept_terms: true,
    });
    expect(p.status).toBe(201);
    const P = `/api/cp/orgs/${p.json.id}`;
    const kp = (await user.post(`${P}/api-keys`, { name: 'p', scopes: [{ pattern: '*', perms: 31 }] })).json
      .key;
    await h.bus.write(await h.iam.authenticate(kp), { topic: 'proj/x', content: 'partagé' });
    const s = (
      await user.post(`${P}/shares`, {
        target: { org_slug: orgSlug },
        label: 'proj',
        scopes: [{ pattern: 'proj/*', perms: ['read'] }],
      })
    ).json;
    // Avant d'accepter, l'org invitée voit ce que le partage lui ouvrira.
    const inbound = (await user.get(`/api/cp/orgs/${orgId}/shares?direction=inbound`)).json as any[];
    expect(inbound.find((x) => x.id === s.id)?.scopes).toEqual([
      { pattern: 'proj/*', perms: 1, effect: 'allow' },
    ]);
    // Le formulaire de partage propose les dossiers existants (miroir PostgreSQL tenu par le worker,
    // absent de ce banc : la ligne est posée à la main).
    await h.db.pool.query(
      `INSERT INTO kerno.topics (org_id, path, version, content, content_type, size_bytes, content_sha256,
         created_at, updated_at, updated_by, updated_by_org)
       VALUES ($1, 'proj/x', 1, 'partagé', 'text/plain', 8, $2, now(), now(), 'k:x', $1) ON CONFLICT DO NOTHING`,
      [p.json.id, Buffer.alloc(32)],
    );
    expect((await user.get(`${P}/folders`)).json).toEqual([{ folder: 'proj', topics: 1 }]);
    expect((await user.post(`/api/cp/orgs/${orgId}/shares/accept`, { share_id: s.id })).status).toBe(200);
    h.iam.flush();
    const ref = `@${p.json.slug}/proj/x`;
    const l = await tool(t.access_token, 'memory_list', { prefix: '*' });
    expect(l.json.result.structuredContent.shared_with_me).toEqual([
      { org: p.json.slug, patterns: [{ pattern: 'proj/*', permissions: ['read'] }] },
    ]);
    const r = await tool(t.access_token, 'memory_read', { topic: ref });
    expect(r.json.result.isError).toBe(false);
    expect(r.json.result.structuredContent.content).toBe('partagé');
    // Le voyant « Premier pas » de la console s'allume aussi pour un connecteur OAuth.
    await h.iam.settleLastUsed();
    const keys = (await user.get(`/api/cp/orgs/${orgId}/api-keys`)).json as any[];
    expect(keys.some((k) => k.name === 'Connecteur Partage' && k.last_used_at)).toBe(true);
    // Le partage est en lecture : l'écriture reste refusée malgré l'accès « Lire et enregistrer ».
    expect(
      (await tool(t.access_token, 'memory_write', { topic: ref, content: 'non' })).json.result.isError,
    ).toBe(true);
    // Passage du partage existant en écriture, sans nouvelle invitation ni réacceptation.
    expect(
      (
        await user.put(`${P}/shares/${s.id}/scopes`, {
          scopes: [{ pattern: 'proj/*', perms: ['read', 'append', 'write'] }],
        })
      ).status,
    ).toBe(200);
    h.iam.flush();
    expect(
      (await tool(t.access_token, 'memory_write', { topic: ref, content: 'oui' })).json.result.isError,
    ).toBe(false);
    // Fin du partage : l'accès tombe, avec un refus qui dit pourquoi (et non « introuvable »).
    expect((await user.del(`${P}/shares/${s.id}`)).status).toBe(200);
    h.iam.flush();
    const gone = await tool(t.access_token, 'memory_read', { topic: ref });
    expect(gone.json.result.isError).toBe(true);
    const msg = JSON.stringify(gone.json.result);
    expect(msg).toContain('has ended');
    expect(msg).toContain('share_ended');
    expect(msg).toContain(`@${p.json.slug} revoked it`);
    // Un sujet qui n'a jamais été partagé reste « introuvable ».
    const never = await tool(t.access_token, 'memory_read', { topic: `@${p.json.slug}/prive/x` });
    expect(JSON.stringify(never.json.result)).toContain('NOT_FOUND');
    expect(JSON.stringify(never.json.result)).not.toContain('share_ended');
  });

  it('espace en suppression programmée : ses partages prennent fin, il ne partage ni n’accepte plus', async () => {
    const mk = async (n: string) => {
      const o = await user.post('/api/cp/orgs', { name: n, slug: slug(n.slice(0, 6)), accept_terms: true });
      expect(o.status).toBe(201);
      const k = (
        await user.post(`/api/cp/orgs/${o.json.id}/api-keys`, {
          name: 'k',
          scopes: [{ pattern: '*', perms: 31 }],
        })
      ).json.key as string;
      return { id: o.json.id as string, slug: o.json.slug as string, key: k };
    };
    const share = async (from: { id: string }, to: { slug: string }) =>
      user.post(`/api/cp/orgs/${from.id}/shares`, {
        target: { org_slug: to.slug },
        label: 'doc',
        scopes: [{ pattern: 'doc/*', perms: ['read'] }],
      });
    const x = await mk('xsupp');
    const y = await mk('ysupp');
    const z = await mk('zsupp');
    // Une clé API (hors connecteur OAuth) ne voit un partage que si ses scopes le nomment.
    const zk = (
      await user.post(`/api/cp/orgs/${z.id}/api-keys`, {
        name: 'zy',
        scopes: [{ pattern: `@${y.slug}/*`, perms: 1 }],
      })
    ).json.key as string;
    await h.bus.write(await h.iam.authenticate(x.key), { topic: 'doc/a', content: 'x' });
    // x → y et y → z, acceptés.
    const s1 = (await share(x, y)).json;
    expect((await user.post(`/api/cp/orgs/${y.id}/shares/accept`, { share_id: s1.id })).status).toBe(200);
    await h.bus.write(await h.iam.authenticate(y.key), { topic: 'doc/b', content: 'y' });
    const s2 = (await share(y, z)).json;
    expect((await user.post(`/api/cp/orgs/${z.id}/shares/accept`, { share_id: s2.id })).status).toBe(200);
    // Invitation en attente de x vers z.
    const s3 = (await share(x, z)).json;
    h.iam.flush();
    expect((await h.bus.read(await h.iam.authenticate(zk), { topic: `@${y.slug}/doc/b` })).content).toBe('y');
    // y demande la suppression : le partage reçu de x et celui envoyé à z prennent fin.
    expect((await user.post(`/api/cp/orgs/${y.id}/delete`, {})).status).toBe(200);
    h.iam.flush();
    const out = (await user.get(`/api/cp/orgs/${x.id}/shares`)).json as any[];
    expect(out.find((s) => s.id === s1.id)?.status).toBe('revoked');
    const err = await h.bus.read(await h.iam.authenticate(zk), { topic: `@${y.slug}/doc/b` }).catch((e) => e);
    expect(err.code).toBe('NOT_FOUND');
    expect(err.details.reason).toBe('share_ended');
    // y ne crée ni n'accepte plus de partage.
    const again = await share(y, z);
    expect(again.status).toBe(403);
    expect(again.json.code).toBe('ORG_SUSPENDED');
    const s4 = (await share(x, y)).json;
    const acc = await user.post(`/api/cp/orgs/${y.id}/shares/accept`, { share_id: s4.id });
    expect(acc.json.code).toBe('ORG_SUSPENDED');
    // Une autre org n'est pas touchée : l'invitation de x vers z reste acceptable.
    expect((await user.post(`/api/cp/orgs/${z.id}/shares/accept`, { share_id: s3.id })).status).toBe(200);
  });

  it('refus du consentement : retour avec access_denied', async () => {
    const cid = (await register()).json.client_id as string;
    const a = await authorizeUrl({
      response_type: 'code',
      client_id: cid,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
      state: 's',
    });
    const id = /\/autoriser\/([A-Za-z0-9_-]+)$/.exec(a.location!)![1]!;
    const r = await user.post(`/api/cp/oauth/requests/${id}/deny`);
    const back = new URL(r.json.redirect_to);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect((await user.get(`/api/cp/oauth/requests/${id}`)).status).toBe(404);
  });
});

describe('mesure d’usage', () => {
  it('agent_connected : famille de l’assistant, premier branchement de la personne, sans nom du client', async () => {
    const who = await srv.login(`oauth-ph-${Date.now()}@kerno.test`);
    const o = await who.post('/api/cp/orgs', { name: 'Mesure', slug: slug('oauthph'), accept_terms: true });
    const spy = vi.spyOn(h.cp, 'emit');
    try {
      const a = (await register({ client_name: 'Claude Desktop (perso)' })).json.client_id as string;
      const c1 = await getCode(a, pkce(), {}, 'read', { user: who, orgId: o.json.id });
      expect((await exchange(a, c1.code, c1.verifier)).status).toBe(200);
      const b = (await register({ client_name: 'Mon outil maison' })).json.client_id as string;
      const c2 = await getCode(b, pkce(), {}, 'write', { user: who, orgId: o.json.id });
      expect((await exchange(b, c2.code, c2.verifier)).status).toBe(200);
      const calls = spy.mock.calls.filter((x) => x[0] === 'agent_connected');
      expect(calls).toEqual([
        ['agent_connected', o.json.id, { agent: 'claude', first: true, access: 'read' }, who.userId],
        ['agent_connected', o.json.id, { agent: 'other', first: false, access: 'write' }, who.userId],
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('client confidentiel', () => {
  it('secret exigé au point de jeton (basic ou post)', async () => {
    const reg = await register({ token_endpoint_auth_method: 'client_secret_basic' });
    const { client_id: cid, client_secret: secret } = reg.json;
    expect(secret).toMatch(/^mb_ocs_/);
    const { code, verifier } = await getCode(cid);
    const noSecret = await exchange(cid, code, verifier);
    expect(noSecret.status).toBe(401);
    expect(noSecret.json.error).toBe('invalid_client');
    const { code: code2, verifier: v2 } = await getCode(cid);
    const basic = Buffer.from(`${cid}:${secret}`).toString('base64');
    const ok = await token(
      { grant_type: 'authorization_code', code: code2, code_verifier: v2, redirect_uri: REDIRECT },
      { authorization: `Basic ${basic}` },
    );
    expect(ok.status).toBe(200);
  });
});

describe('document de métadonnées de client (CIMD)', () => {
  it('client_id = URL https : document lu, mis en cache, domaine affiché', async () => {
    cimdDocs.set(CIMD_ID, { client_id: CIMD_ID, client_name: 'Claude', redirect_uris: [REDIRECT] });
    const before = cimdFetches;
    const { code, verifier, describe: d } = await getCode(CIMD_ID);
    expect(d.client.verified_domain).toBe('client.example.test');
    const t = await exchange(CIMD_ID, code, verifier);
    expect(t.status).toBe(200);
    expect(cimdFetches - before).toBe(1);
  });

  it('document incohérent ou introuvable : page d’erreur, aucune redirection', async () => {
    const bad = 'https://evil.example.test/meta.json';
    cimdDocs.set(bad, { client_id: 'https://other.example.test/meta.json', redirect_uris: [REDIRECT] });
    const p = pkce();
    for (const id of [bad, 'https://missing.example.test/meta.json', 'http://insecure.example.test/m']) {
      const a = await authorizeUrl({
        response_type: 'code',
        client_id: id,
        redirect_uri: REDIRECT,
        code_challenge: p.challenge,
        code_challenge_method: 'S256',
      });
      expect(a.status).toBe(400);
      expect(a.location).toBeNull();
    }
  });
});

describe('CIMD avec assertion signée (private_key_jwt, comme ChatGPT)', () => {
  const GPT_ID = 'https://gpt.example.test/oauth/client.json';
  const JWKS = 'https://gpt.example.test/oauth/jwks.json';
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(rsa.publicKey.export({ format: 'jwk' }) as object), kid: 'k1', use: 'sig', alg: 'RS256' };
  const doc = (extra: Record<string, unknown> = {}) => ({
    client_id: GPT_ID,
    client_name: 'ChatGPT',
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'private_key_jwt',
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
    token_endpoint_auth_signing_alg: 'RS256',
    jwks_uri: JWKS,
    grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    ...extra,
  });
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const assertion = (claims: Record<string, unknown> = {}, key = rsa.privateKey, kid = 'k1') => {
    const now = Math.floor(Date.now() / 1000);
    const head = `${b64({ alg: 'RS256', typ: 'JWT', kid })}.${b64({
      iss: GPT_ID,
      sub: GPT_ID,
      aud: `${srv.base}/oauth/token`,
      iat: now,
      exp: now + 300,
      jti: randomBytes(12).toString('hex'),
      ...claims,
    })}`;
    return `${head}.${cryptoSign('sha256', Buffer.from(head), key).toString('base64url')}`;
  };
  const withAssertion = (body: Record<string, string>, a = assertion()) =>
    token({
      ...body,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: a,
    });

  it('métadonnées : private_key_jwt annoncé', async () => {
    const m = (await (await fetch(`${srv.base}/.well-known/oauth-authorization-server`)).json()) as any;
    expect(m.token_endpoint_auth_methods_supported).toContain('private_key_jwt');
    expect(m.token_endpoint_auth_signing_alg_values_supported).toContain('RS256');
  });

  it('autorisation, échange et rafraîchissement avec assertion valide', async () => {
    cimdDocs.set(GPT_ID, doc());
    cimdDocs.set(JWKS, { keys: [jwk] });
    const { code, verifier, describe: d } = await getCode(GPT_ID);
    expect(d.client.verified_domain).toBe('gpt.example.test');
    const t = await withAssertion({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    expect(t.status).toBe(200);
    expect(t.json.access_token).toMatch(/^mb_oat_/);
    const r = await withAssertion({ grant_type: 'refresh_token', refresh_token: t.json.refresh_token });
    expect(r.status).toBe(200);
  });

  it('assertion refusée : mauvaise clé, mauvaise audience, expirée, rejouée, client différent', async () => {
    cimdDocs.set(GPT_ID, doc());
    cimdDocs.set(JWKS, { keys: [jwk] });
    const now = Math.floor(Date.now() / 1000);
    const bad = [
      assertion({}, other.privateKey),
      assertion({ aud: 'https://elsewhere.example.test/token' }),
      assertion({ exp: now - 120 }),
      assertion({ exp: now + 3600 }),
      assertion({ iss: 'https://evil.example.test/c.json' }),
      assertion({ jti: undefined }),
    ];
    for (const a of bad) {
      const { code, verifier } = await getCode(GPT_ID);
      const t = await withAssertion(
        { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT },
        a,
      );
      expect(t.status).toBe(401);
      expect(t.json.error).toBe('invalid_client');
    }
    const once = assertion();
    const { code, verifier } = await getCode(GPT_ID);
    const ok = await withAssertion(
      { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT },
      once,
    );
    expect(ok.status).toBe(200);
    const again = await withAssertion(
      { grant_type: 'refresh_token', refresh_token: ok.json.refresh_token },
      once,
    );
    expect(again.status).toBe(401);
  });

  it('sans assertion : accepté en client public seulement si le document accepte none', async () => {
    const pub = 'https://gpt.example.test/oauth/public.json';
    cimdDocs.set(pub, { ...doc(), client_id: pub });
    cimdDocs.set(JWKS, { keys: [jwk] });
    const a = await getCode(pub);
    expect((await exchange(pub, a.code, a.verifier)).status).toBe(200);
    const strict = 'https://gpt.example.test/oauth/strict.json';
    cimdDocs.set(strict, {
      ...doc({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }),
      client_id: strict,
    });
    const b = await getCode(strict);
    const t = await exchange(strict, b.code, b.verifier);
    expect(t.status).toBe(401);
  });

  it('document private_key_jwt sans jwks_uri https : refusé', async () => {
    const nojwks = 'https://gpt.example.test/oauth/nojwks.json';
    cimdDocs.set(nojwks, { ...doc({ jwks_uri: 'http://gpt.example.test/jwks' }), client_id: nojwks });
    const a = await authorizeUrl({
      response_type: 'code',
      client_id: nojwks,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    });
    expect(a.status).toBe(400);
  });
});

describe('sécurité', () => {
  it('redirection non déclarée : page d’erreur, jamais de redirection', async () => {
    const cid = (await register()).json.client_id as string;
    const a = await authorizeUrl({
      response_type: 'code',
      client_id: cid,
      redirect_uri: 'https://attacker.example.test/cb',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    });
    expect(a.status).toBe(400);
    expect(a.location).toBeNull();
    expect(a.text).toContain('Autorisation impossible');
  });

  it('PKCE obligatoire en S256 ; ressource inconnue refusée', async () => {
    const cid = (await register()).json.client_id as string;
    const base = { response_type: 'code', client_id: cid, redirect_uri: REDIRECT, state: 'z' };
    const noPkce = new URL((await authorizeUrl(base)).location!);
    expect(noPkce.origin).toBe('https://client.example.test');
    expect(noPkce.searchParams.get('error')).toBe('invalid_request');
    const plain = new URL(
      (await authorizeUrl({ ...base, code_challenge: pkce().challenge, code_challenge_method: 'plain' }))
        .location!,
    );
    expect(plain.searchParams.get('error')).toBe('invalid_request');
    const res = new URL(
      (
        await authorizeUrl({
          ...base,
          code_challenge: pkce().challenge,
          code_challenge_method: 'S256',
          resource: 'https://other.example.test/mcp',
        })
      ).location!,
    );
    expect(res.searchParams.get('error')).toBe('invalid_target');
  });

  it('mauvais code_verifier, mauvais client, mauvaise redirection : invalid_grant', async () => {
    const cid = (await register()).json.client_id as string;
    const other = (await register()).json.client_id as string;
    const { code, verifier } = await getCode(cid);
    expect((await exchange(cid, code, pkce().verifier)).json.error).toBe('invalid_grant');
    expect((await exchange(other, code, verifier)).json.error).toBe('invalid_grant');
    const wrongRedirect = await token({
      grant_type: 'authorization_code',
      client_id: cid,
      code,
      code_verifier: verifier,
      redirect_uri: 'https://client.example.test/other',
    });
    expect(wrongRedirect.json.error).toBe('invalid_grant');
    // Les échecs ci-dessus n'ont pas consommé le code.
    expect((await exchange(cid, code, verifier)).status).toBe(200);
  });

  it('jetons inconnus ou falsifiés : 401 sur le serveur MCP', async () => {
    for (const bad of [`mb_oat_${'A'.repeat(43)}`, 'mb_oat_short', `mb_ort_${'A'.repeat(43)}`])
      expect((await tool(bad, 'memory_list', {})).status).toBe(401);
  });

  it('consentement : session requise, espace d’un autre refusé', async () => {
    const cid = (await register()).json.client_id as string;
    const a = await authorizeUrl({
      response_type: 'code',
      client_id: cid,
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    });
    const id = /\/autoriser\/([A-Za-z0-9_-]+)$/.exec(a.location!)![1]!;
    const anon = await fetch(`${srv.base}/api/cp/oauth/requests/${id}`);
    expect(anon.status).toBe(401);
    const stranger = await h.org();
    const r = await user.post(`/api/cp/oauth/requests/${id}/approve`, {
      org_id: stranger.id,
      access: 'write',
    });
    expect(r.status).toBe(404);
  });

  it('enregistrement : redirections dangereuses refusées', async () => {
    for (const uri of [
      'javascript:alert(1)',
      'http://example.test/cb',
      'https://x.test/cb#frag',
      'data:text/html,x',
    ])
      expect((await register({ redirect_uris: [uri] })).json.error).toBe('invalid_redirect_uri');
    expect(
      (await register({ redirect_uris: ['cursor://anysphere.cursor-retrieval/oauth/callback'] })).status,
    ).toBe(201);
    expect((await register({ redirect_uris: ['http://127.0.0.1:33418/callback'] })).status).toBe(201);
  });

  it('lecture CIMD : résolution épinglée compatible avec { all: true } (Node ≥ 20)', () => {
    const lookup = pinnedLookup('160.79.104.10', 4);
    const one: unknown[] = [];
    lookup('claude.ai', {}, (...a) => one.push(...a));
    expect(one).toEqual([null, '160.79.104.10', 4]);
    const all: unknown[] = [];
    lookup('claude.ai', { all: true }, (...a) => all.push(...a));
    expect(all).toEqual([null, [{ address: '160.79.104.10', family: 4 }]]);
  });

  it('règles de redirection, CIMD et adresses publiques', () => {
    expect(validRedirectUri('http://localhost:3118/callback')).toBe(true);
    expect(validRedirectUri('http://[::1]:3118/callback')).toBe(true);
    expect(validRedirectUri('vbscript:x')).toBe(false);
    expect(redirectMatches('http://127.0.0.1/callback', 'http://127.0.0.1:51234/callback')).toBe(true);
    expect(redirectMatches('http://127.0.0.1/callback', 'http://127.0.0.1:51234/other')).toBe(false);
    expect(redirectMatches('https://a.test/cb', 'https://a.test:444/cb')).toBe(false);
    expect(redirectMatches('http://localhost:3118/callback', 'http://127.0.0.1:40000/callback')).toBe(true);
    expect(redirectMatches('http://localhost/callback', 'http://evil.test/callback')).toBe(false);
    expect(isCimdClientId('https://claude.ai/oauth/claude-code-client-metadata')).toBe(true);
    expect(isCimdClientId('https://claude.ai/')).toBe(false);
    expect(isCimdClientId('https://u:p@claude.ai/x')).toBe(false);
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '0.0.0.0',
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    for (const ip of ['160.79.104.10', '51.159.25.52', '2001:bc8:710:2645::'])
      expect(isPublicAddress(ip), ip).toBe(true);
  });
});
