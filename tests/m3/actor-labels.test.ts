/**
 * Auteurs lisibles (PrincipalRef.label) : « Etienne via Claude » dans l'org de l'appelant, « @acme
 * via Claude » ou « @acme via API key » pour une écriture d'une autre org (partage), sans jamais
 * laisser passer le nom, l'e-mail ou le nom libre de la clé d'une autre org ; « Kerno » pour le
 * système ; l'identifiant quand rien n'est connu, sans faire échouer l'opération.
 */
import { BusService, PgConfigProvider, PgRevisionSource, type Principal, toolOfKeyName } from '@kerno/bus';
import { type ExportedEvent, type ExportedTopic, exportRecords } from '@kerno/export';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
let bus: BusService;
let src: PgRevisionSource;
let calls: { own: boolean; keys: number }[] = [];
beforeAll(async () => {
  h = await iamHarness();
  src = new PgRevisionSource(h.db.pool, 'kerno_bus');
  const spy = Object.create(src) as PgRevisionSource;
  spy.actorInfos = (orgId, ids, own) => {
    calls.push({ own, keys: ids.keys.length });
    return src.actorInfos(orgId, ids, own);
  };
  bus = new BusService({
    redis: h.redis,
    auth: h.iam,
    config: new PgConfigProvider(h.db.pool, 'kerno_control'),
    revisions: spy,
  });
});
afterAll(async () => {
  await h.close();
});

let n = 0;
async function person(name: string) {
  const email = `${name.toLowerCase().replace(/\W+/g, '.')}.${n++}@example.test`;
  const id = await h.user(email);
  await h.db.pool.query('UPDATE auth."user" SET name = $2 WHERE id = $1', [id, name]);
  return { id, email };
}

/** Org dont l'owner a un vrai nom, et sa clé (nommée `keyName`) à tous droits sur l'org et les montages. */
async function orgOf(ownerName: string, keyName: string, ...mounts: string[]) {
  const u = await person(ownerName);
  const o = await h.org({ owner: u.id });
  const k = await h.key(o, o.owner, {
    name: keyName,
    scopes: [{ pattern: '*', perms: 31 }, ...mounts.map((m) => ({ pattern: `@${m}/*`, perms: 15 }))],
  });
  return { o, k, u };
}

/** Adosse une clé à une autorisation OAuth du client `clientName` (comme exchangeCode). */
async function oauthBacked(keyUuid: string, userId: string, orgId: string, clientName: string) {
  const cid = `mcp_test_${n++}`;
  await h.db.pool.query(
    `INSERT INTO kerno.oauth_clients (client_id, kind, client_name, redirect_uris, auth_method)
     VALUES ($1, 'dcr', $2, ARRAY['https://client.example.test/cb'], 'none')`,
    [cid, clientName],
  );
  await h.db.pool.query(
    `INSERT INTO kerno.oauth_grants (client_id, user_id, org_id, api_key_id, scopes, resource, code_challenge,
                                     redirect_uri, code_expires_at)
     VALUES ($1, $2, $3, $4, '[]'::jsonb, 'https://kerno.example.test/mcp', $5, 'https://client.example.test/cb', now())`,
    [cid, userId, orgId, keyUuid, 'x'.repeat(43)],
  );
}

describe('auteur lisible (label)', () => {
  it('outil = nom de la clé sans « Connecteur »', () => {
    expect(toolOfKeyName('Connecteur Claude')).toBe('Claude');
    expect(toolOfKeyName('connecteur  ChatGPT ')).toBe('ChatGPT');
    expect(toolOfKeyName('Codex')).toBe('Codex');
    expect(toolOfKeyName('Connecteur')).toBe('Connecteur');
    expect(toolOfKeyName('')).toBeUndefined();
  });

  it('même org : « <nom> via <outil> » partout (read, list, history), une requête par org', async () => {
    const { k } = await orgOf('Etienne Martin', 'Connecteur Claude');
    for (const t of ['a/un', 'a/deux', 'a/trois']) await bus.write(k.p, { topic: t, content: `# ${t}\n` });
    await bus.append(k.p, { topic: 'a/un', entry: 'note' });
    await bus.claim(k.p, { topic: 'a/deux', ttl_seconds: 60 });

    const r = await bus.read(k.p, { topic: 'a/un' });
    expect(r.updated_by).toMatchObject({
      type: 'api_key',
      id: k.keyId,
      name: 'Connecteur Claude',
      label: 'Etienne Martin via Claude',
      user: 'Etienne Martin',
      tool: 'Claude',
    });
    expect(r.history.map((x) => x.by.label)).toEqual(r.history.map(() => 'Etienne Martin via Claude'));

    calls = [];
    const l = await bus.list(k.p, { prefix: 'a/*' });
    expect(l.items.map((x) => x.updated_by?.label)).toEqual([
      'Etienne Martin via Claude',
      'Etienne Martin via Claude',
      'Etienne Martin via Claude',
    ]);
    expect(calls).toEqual([{ own: true, keys: 1 }]); // pas de N+1

    calls = [];
    const recs: (ExportedTopic | ExportedEvent)[] = [];
    for await (const x of exportRecords(bus, k.p, { prefix: 'a/*' })) recs.push(x);
    expect(recs.length).toBeGreaterThan(3);
    for (const x of recs)
      expect((x.type === 'topic' ? x.updated_by : x.by)?.label).toBe('Etienne Martin via Claude');
    expect(calls).toHaveLength(1); // export : un auteur résolu une fois pour tout l'export

    const hist = await bus.history(k.p, { topic: 'a/deux' });
    expect(hist.revisions[0]!.written_by.label).toBe('Etienne Martin via Claude');
    expect(hist.flags.find((f) => f.code === 'claimed')?.message).toContain('Etienne Martin via Claude');
  });

  it('même org : nom vide → partie locale de l’e-mail ; clé sans propriétaire → l’outil seul', async () => {
    const { o, k, u } = await orgOf('Zoé', 'Codex');
    await h.db.pool.query('UPDATE auth."user" SET name = \'\' WHERE id = $1', [u.id]);
    await bus.write(k.p, { topic: 'b/x', content: 'x' });
    expect((await bus.read(k.p, { topic: 'b/x' })).updated_by?.label).toBe(
      `${u.email.split('@')[0]} via Codex`,
    );

    // Clé d'organisation (sans propriétaire) : l'outil seul.
    const orgKey = await h.key(o, o.owner, { name: 'Cursor', scopes: [{ pattern: '*', perms: 31 }] });
    await bus.write(orgKey.p, { topic: 'b/y', content: 'y' });
    await h.db.pool.query(
      "UPDATE kerno.api_keys SET owner_user_id = NULL, name = 'Connecteur Cursor' WHERE id = $1",
      [orgKey.id],
    );
    const by = (await bus.read(k.p, { topic: 'b/y' })).updated_by!;
    expect(by.label).toBe('Cursor');
    expect(by.user).toBeUndefined();
  });

  it('compte de service : « <compte> via <outil> »', async () => {
    const { o, k } = await orgOf('Alice', 'Admin');
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'ci/*',
      perms: 31,
      grantee: { type: 'member_role', role: 'agent-service' },
    });
    const sa = await h.cp.createServiceAccount(o.owner, o.id, { name: 'ci-nightly' });
    const sk = await h.key(o, o.owner, {
      name: 'GitHub Actions',
      owner: { service_account: sa.id },
      scopes: [{ pattern: 'ci/*', perms: 31 }],
    });
    await bus.write(sk.p, { topic: 'ci/status', content: 'vert' });
    expect((await bus.read(k.p, { topic: 'ci/status' })).updated_by).toMatchObject({
      label: 'ci-nightly via GitHub Actions',
      user: 'ci-nightly',
      tool: 'GitHub Actions',
    });
  });

  it('acteur console (user) de l’org : son nom ; système : « Kerno »', async () => {
    const { o, k } = await orgOf('Bertrand Morel', 'Admin');
    const p = k.p as Principal;
    const u = await bus.principalRef(`u:${o.owner}`, o.id);
    const s = await bus.principalRef('s:system', null);
    await bus.labelRefs(p, [u, s]);
    expect(u).toMatchObject({ type: 'user', label: 'Bertrand Morel', user: 'Bertrand Morel' });
    expect(s?.label).toBe('Kerno');
  });

  it('autre org (partage) : « @slug via <client OAuth> » ou « @slug via API key », sans nom ni e-mail', async () => {
    const a = await orgOf('Etienne Secret', 'Connecteur Claude du portable d’Etienne');
    const b = await orgOf('Bruno Partenaire', 'Clé de Bruno');
    await h.share(a.o, b.o, [{ pattern: 'proj/*', perms: ['read', 'write'] }]);
    const kb = await h.key(b.o, b.o.owner, {
      name: 'Connecteur ChatGPT',
      scopes: [{ pattern: `@${a.o.slug}/*`, perms: 15 }],
    });
    await oauthBacked(a.k.id, a.u.id, a.o.id, 'Claude');

    await bus.write(a.k.p, { topic: 'proj/x', content: 'v1' });
    calls = [];
    const r = await bus.read(kb.p, { topic: `@${a.o.slug}/proj/x` });
    expect(r.updated_by).toMatchObject({ org: a.o.slug, label: `@${a.o.slug} via Claude`, tool: 'Claude' });
    expect(r.updated_by?.name).toBeUndefined();
    expect(r.updated_by?.user).toBeUndefined();
    expect(calls).toEqual([{ own: false, keys: 1 }]);
    const l = await bus.list(kb.p, { prefix: `@${a.o.slug}/*` });
    const hist = await bus.history(kb.p, { topic: `@${a.o.slug}/proj/x` });
    for (const dump of [JSON.stringify(r), JSON.stringify(l), JSON.stringify(hist)]) {
      expect(dump).not.toContain('Etienne');
      expect(dump).not.toContain(a.u.email);
      expect(dump).not.toContain('portable');
    }

    // Écriture du partenaire par une clé ordinaire : l'org propriétaire voit « @b via API key ».
    const plain = await h.key(b.o, b.o.owner, {
      name: 'Script de Bruno',
      scopes: [{ pattern: `@${a.o.slug}/*`, perms: 15 }],
    });
    await bus.write(plain.p, { topic: `@${a.o.slug}/proj/x`, content: 'v2', expected_version: r.version });
    const seen = await bus.read(a.k.p, { topic: 'proj/x' });
    expect(seen.updated_by).toMatchObject({
      org: b.o.slug,
      label: `@${b.o.slug} via API key`,
      tool: 'API key',
    });
    const dump = JSON.stringify(seen);
    for (const leak of ['Bruno', b.u.email]) expect(dump).not.toContain(leak);
    // Historique côté A : l'auteur partenaire reste anonyme.
    const ah = await bus.history(a.k.p, { topic: 'proj/x' });
    expect(ah.revisions[0]!.written_by.label).toBe(`@${b.o.slug} via API key`);
  });

  it('autre org : clé d’un espace secondaire d’une autorisation OAuth (oauth_grant_spaces) → outil OAuth', async () => {
    const a = await orgOf('Alice Proprio', 'Connecteur Claude');
    const b = await orgOf('Bruno Partenaire', 'Connecteur Claude');
    await h.share(a.o, b.o, [{ pattern: 'proj/*', perms: ['read', 'write'] }]);
    // Autorisation dont l'espace par défaut est un tiers ; b n'en est qu'un espace secondaire.
    const c = await orgOf('Bruno Ailleurs', 'Connecteur Claude');
    await oauthBacked(c.k.id, c.u.id, c.o.id, 'Claude');
    const sec = await h.key(b.o, b.o.owner, {
      name: 'Connecteur Claude',
      scopes: [{ pattern: `@${a.o.slug}/*`, perms: 15 }],
    });
    await h.db.pool.query(
      `INSERT INTO kerno.oauth_grant_spaces (grant_id, org_id, api_key_id)
       SELECT id, $2, $3 FROM kerno.oauth_grants WHERE api_key_id = $1`,
      [c.k.id, b.o.id, sec.id],
    );
    await bus.write(sec.p, { topic: `@${a.o.slug}/proj/y`, content: 'v1' });
    const seen = await bus.read(a.k.p, { topic: 'proj/y' });
    expect(seen.updated_by).toMatchObject({ label: `@${b.o.slug} via Claude`, tool: 'Claude' });
  });

  it('échec de lecture des noms : identifiant de repli, opération réussie', async () => {
    const { k } = await orgOf('Carla', 'Connecteur Claude');
    const broken = Object.create(src) as PgRevisionSource;
    broken.actorInfos = async () => {
      throw new Error('panne');
    };
    const b2 = new BusService({
      redis: h.redis,
      auth: h.iam,
      config: new PgConfigProvider(h.db.pool, 'kerno_control'),
      revisions: broken,
    });
    await b2.write(k.p, { topic: 'c/x', content: 'x' });
    const r = await b2.read(k.p, { topic: 'c/x' });
    expect(r.updated_by?.label).toBe(`${k.p.orgSlug}/api_key:${k.keyId}`);
    // Sans source durable du tout (bus du harnais) : même repli.
    expect((await h.bus.read(k.p, { topic: 'c/x' })).updated_by?.label).toBe(
      `${k.p.orgSlug}/api_key:${k.keyId}`,
    );
  });
});
