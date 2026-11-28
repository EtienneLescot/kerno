/**
 * M3-CA-07 / M3-CA-18 : cas limites SPEC §3.6 de bout en bout (control plane → PostgreSQL →
 * autorisateur → bus Valkey). Assertions sur le code d'erreur, les permissions effectives,
 * l'absence de fuite dans le message et le compteur d'opérations incrémenté.
 */
import { OrgKeys } from '@kerno/bus';
import { monthId } from '@kerno/core';
import { applySync } from '@kerno/iam';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
beforeAll(async () => {
  h = await iamHarness();
});
afterAll(async () => {
  await h.close();
});

const errOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e as { code: string; message: string; details: Record<string, unknown> };
  }
};

async function setStatus(orgId: string, status: string) {
  await h.db.pool.query('UPDATE kerno.orgs SET status = $2 WHERE id = $1', [orgId, status]);
  await h.db.pool.query(
    "INSERT INTO kerno.valkey_sync_outbox (org_id, kind) VALUES ($1, 'cfg_sync'), ($1, 'aclv_bump')",
    [orgId],
  );
  await applySync(h.redis, h.db.pool);
  h.bus.invalidateConfig(orgId);
}

const ops = async (orgId: string) =>
  Number((await h.redis.get(new OrgKeys(orgId).opsMonth(monthId(new Date())))) ?? 0);

async function memberKey(
  org: { id: string; owner: string },
  perms: number,
  pattern = '*',
  teams: string[] = [],
) {
  const m = await h.member(org, 'member');
  for (const t of teams) await h.cp.setTeamMember(org.owner, org.id, t, m, true);
  // clé créée par l'owner pour le member : l'intersection avec ses droits s'applique à l'usage
  return {
    m,
    ...(await h.key(org, org.owner, { name: 'k', owner: { user: m }, scopes: [{ pattern, perms }] })),
  };
}

describe('Cas limites de bout en bout (SPEC §3.6)', () => {
  it('C-01 / C-02 : alignement des motifs', async () => {
    const o = await h.org();
    const own = await h.ownerKey(o);
    for (const t of ['proj', 'proj/a', 'project-secret/a'])
      await h.bus.write(own.p, { topic: t, content: t });
    await h.cp.updateOrg(o.owner, o.id, { member_baseline_perms: 0 });
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'proj/*',
      perms: ['read'],
      grantee: { type: 'member_role', role: 'member' },
    });
    const k = await memberKey(o, 1);
    expect(await codeOf(h.bus.read(k.p, { topic: 'proj' }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.read(k.p, { topic: 'project-secret/a' }))).toBe('NOT_FOUND');
    expect((await h.bus.read(k.p, { topic: 'proj/a' })).content).toBe('proj/a');
  });

  it('C-03 : baseline read + deny read hr/* pour role:member', async () => {
    const o = await h.org();
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'hr/x', content: 'salaire' });
    await h.bus.write(own.p, { topic: 'eng/x', content: 'code' });
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'hr/*',
      perms: ['read'],
      effect: 'deny',
      grantee: { type: 'member_role', role: 'member' },
    });
    const k = await memberKey(o, 31);
    const e = await errOf(h.bus.read(k.p, { topic: 'hr/x' }));
    expect(e?.code).toBe('NOT_FOUND');
    expect(JSON.stringify(e)).not.toContain('salaire');
    expect((await h.bus.read(k.p, { topic: 'eng/x' })).permissions).toEqual(['read']);
  });

  it('C-04 : un deny visant l’owner est ignoré en interne', async () => {
    const o = await h.org();
    await h.cp.createGrant(o.owner, o.id, {
      pattern: '*',
      perms: 31,
      effect: 'deny',
      grantee: { type: 'user', id: o.owner },
    });
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'a', content: '1' });
    expect((await h.bus.read(own.p, { topic: 'a' })).permissions).toEqual([
      'read',
      'write',
      'append',
      'claim',
      'admin',
    ]);
  });

  it('C-05 : clé docs/*:read+write d’un member baseline read → refus de création, puis read seul', async () => {
    const o = await h.org();
    const m = await h.member(o, 'member');
    // un member ne peut pas créer de scope excédant ses droits (M3-CA-13)
    expect(
      await codeOf(h.cp.createApiKey(m, o.id, { name: 'x', scopes: [{ pattern: 'docs/*', perms: 3 }] })),
    ).toBe('FORBIDDEN');
    // créée par un admin pour lui : l'intersection s'applique à l'usage
    const k = await h.key(o, o.owner, {
      name: 'x',
      owner: { user: m },
      scopes: [{ pattern: 'docs/*', perms: 3 }],
    });
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'docs/a', content: '1' });
    expect((await h.bus.read(k.p, { topic: 'docs/a' })).permissions).toEqual(['read']);
    expect(await codeOf(h.bus.write(k.p, { topic: 'docs/a', content: '2' }))).toBe('FORBIDDEN');
  });

  it('C-08 : share read,write sur proj/* + deny write sur proj/legal/*', async () => {
    const a = await h.org();
    const b = await h.org();
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'proj/legal/y', content: 'contrat' });
    await h.share(a, b, [
      { pattern: 'proj/*', perms: ['read', 'write'] },
      { pattern: 'proj/legal/*', perms: ['write'], effect: 'deny' },
    ]);
    const kb = await h.ownerKey(b, a.slug);
    await h.bus.write(kb.p, { topic: `@${a.slug}/proj/x`, content: 'de B' });
    expect((await h.bus.read(ka.p, { topic: 'proj/x' })).content).toBe('de B');
    expect((await h.bus.read(kb.p, { topic: `@${a.slug}/proj/legal/y` })).content).toBe('contrat');
    expect(await codeOf(h.bus.write(kb.p, { topic: `@${a.slug}/proj/legal/y`, content: 'x' }))).toBe(
      'FORBIDDEN',
    );
  });

  it('C-09 / C-10 : member de B sans grant interne → NOT_FOUND ; grant d’équipe @a/proj/* → lecture bornée', async () => {
    const a = await h.org();
    const b = await h.org();
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'proj/x', content: 'p' });
    await h.share(a, b, [{ pattern: 'proj/*', perms: ['read'] }]);
    const team = await h.cp.createTeam(b.owner, b.id, { name: 'partenaires' });
    const mk = await memberKey(b, 31, '*');
    // la clé du member porte un scope '*' (chemins de B) : rien sur les montages
    expect(await codeOf(h.bus.read(mk.p, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND');
    const mk2 = await h.key(b, b.owner, {
      name: 'm',
      owner: { user: mk.m },
      scopes: [{ pattern: `@${a.slug}/*`, perms: 31 }],
    });
    expect(await codeOf(h.bus.read(mk2.p, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND'); // pas de baseline sur les montages
    await h.cp.createGrant(b.owner, b.id, {
      pattern: `@${a.slug}/proj/*`,
      perms: ['read', 'write'],
      grantee: { type: 'team', id: team.id },
    });
    await h.cp.setTeamMember(b.owner, b.id, team.id, mk.m, true);
    const r = await h.bus.read(mk2.p, { topic: `@${a.slug}/proj/x` });
    expect(r.permissions).toEqual(['read']); // jamais plus que le share
    // admin de B : droits du share
    const kb = await h.ownerKey(b, a.slug);
    expect((await h.bus.read(kb.p, { topic: `@${a.slug}/proj/x` })).permissions).toEqual(['read']);
  });

  it('C-11 : pas de re-partage (grant share sur @…, admin dans un share)', async () => {
    const a = await h.org();
    const b = await h.org();
    const c = await h.org();
    await h.share(a, b, [{ pattern: 'proj/*', perms: ['read'] }]);
    expect(
      await codeOf(
        h.cp.createShare(b.owner, b.id, {
          target: { org_slug: c.slug },
          label: 'x',
          scopes: [{ pattern: `@${a.slug}/proj/*`, perms: ['read'] }],
        }),
      ),
    ).toBe('INVALID_ARGUMENT');
    expect(
      await codeOf(
        h.cp.createShare(a.owner, a.id, {
          target: { org_slug: c.slug },
          label: 'y',
          scopes: [{ pattern: 'proj/*', perms: 31 }],
        }),
      ),
    ).toBe('INVALID_ARGUMENT');
    // SQL direct : la contrainte grants_share_rules refuse
    const sid = await h.db.pool.query<{ id: string }>(
      `INSERT INTO kerno.shares (grantor_org_id, grantee_org_id, target_kind, label, invite_expires_at)
       VALUES ($1, $2, 'org', 'z', now() + interval '1 day') RETURNING id`,
      [b.id, c.id],
    );
    await expect(
      h.db.pool.query(
        `INSERT INTO kerno.grants (org_id, pattern, perms, grantee_type, grantee_share_id, ops_billed_to)
         VALUES ($1, $2, 1, 'share', $3, 'consumer')`,
        [b.id, `@${a.slug}/proj/*`, sid.rows[0]!.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      h.db.pool.query(
        `INSERT INTO kerno.grants (org_id, pattern, perms, grantee_type, grantee_share_id, ops_billed_to)
         VALUES ($1, 'proj/*', 17, 'share', $2, 'consumer')`,
        [b.id, sid.rows[0]!.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    const kc = await h.ownerKey(c, a.slug);
    expect(await codeOf(h.bus.read(kc.p, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND');
  });

  it('C-12 : share révoqué pendant un claim actif → NOT_FOUND ; A libère par override', async () => {
    const a = await h.org();
    const b = await h.org();
    const sid = await h.share(a, b, [{ pattern: 'proj/*', perms: ['read', 'write', 'claim'] }]);
    const kb = await h.ownerKey(b, a.slug);
    const ka = await h.ownerKey(a);
    await h.bus.claim(kb.p, { topic: `@${a.slug}/proj/x`, ttl_seconds: 60 });
    await h.cp.endShare(a.owner, a.id, sid);
    expect(await codeOf(h.bus.read(kb.p, { topic: `@${a.slug}/proj/x` }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.write(ka.p, { topic: 'proj/x', content: 'a' }))).toBe('CLAIMED');
    await h.bus.release(ka.p, { topic: 'proj/x', override: true });
    await h.bus.write(ka.p, { topic: 'proj/x', content: 'a' });
  });

  it('C-13 : access_expires_at dépassé → comme une révocation', async () => {
    const a = await h.org();
    const b = await h.org();
    // Marge large : sur une CI chargée, la mise en place peut dépasser 1,5 s et la lecture
    // « avant expiration » échouait déjà en NOT_FOUND.
    const expiresAt = Date.now() + 8000;
    const s = await h.cp.createShare(a.owner, a.id, {
      target: { org_slug: b.slug },
      label: 'court',
      scopes: [{ pattern: '*', perms: ['read'] }],
      access_expires_at: new Date(expiresAt).toISOString(),
    });
    await h.cp.acceptShare(b.owner, b.id, { share_id: s.id });
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'x', content: '1' });
    const kb = await h.ownerKey(b, a.slug);
    await h.bus.read(kb.p, { topic: `@${a.slug}/x` });
    await new Promise((r) => setTimeout(r, Math.max(0, expiresAt - Date.now()) + 200));
    expect(await codeOf(h.bus.read(kb.p, { topic: `@${a.slug}/x` }))).toBe('NOT_FOUND');
  });

  it('C-14 : write sans read en conflit → VERSION_CONFLICT sans contenu', async () => {
    const o = await h.org();
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'w/x', content: 'secret' });
    await h.cp.updateOrg(o.owner, o.id, { member_baseline_perms: 0 });
    const m = await h.member(o);
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'w/*',
      perms: ['write'],
      grantee: { type: 'user', id: m },
    });
    const k = await h.key(o, m, { name: 'w', scopes: [{ pattern: 'w/*', perms: 2 }] });
    const e = await errOf(h.bus.write(k.p, { topic: 'w/x', content: 'y', expected_version: 0 }));
    expect(e?.code).toBe('VERSION_CONFLICT');
    expect(e?.details).toEqual({ current_version: expect.any(Number) });
    expect(JSON.stringify(e)).not.toContain('secret');
  });

  it('C-15 / C-16 : append seul → FORBIDDEN sur read ; aucune permission → NOT_FOUND', async () => {
    const o = await h.org();
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'l/x', content: 'c' });
    await h.cp.updateOrg(o.owner, o.id, { member_baseline_perms: 4 });
    const k = await memberKey(o, 4);
    expect(await codeOf(h.bus.read(k.p, { topic: 'l/x' }))).toBe('FORBIDDEN');
    const z = await h.key(o, o.owner, { name: 'z', scopes: [{ pattern: 'other/*', perms: 1 }] });
    const e1 = await errOf(h.bus.read(z.p, { topic: 'l/x' }));
    const e2 = await errOf(h.bus.read(z.p, { topic: 'l/absent' }));
    expect(e1?.code).toBe('NOT_FOUND');
    expect(e1?.message.replace('l/x', 'T')).toBe(e2?.message.replace('l/absent', 'T'));
  });

  it('C-17 / C-18 : list et assemble sur @a/* bornés au partage, deny omis sans compter', async () => {
    const a = await h.org();
    const b = await h.org();
    const ka = await h.ownerKey(a);
    for (const t of ['proj/a', 'proj/secret/s', 'hidden/h', 'projx/y'])
      await h.bus.write(ka.p, { topic: t, content: t });
    await h.share(a, b, [
      { pattern: 'proj/*', perms: ['read'] },
      { pattern: 'proj/secret/*', perms: ['read'], effect: 'deny' },
    ]);
    const kb = await h.ownerKey(b, a.slug);
    const l = await h.bus.list(kb.p, { prefix: `@${a.slug}/*` });
    expect(l.items.map((x) => x.topic)).toEqual([`@${a.slug}/proj/a`]);
    const as = await h.bus.assemble(kb.p, { prefix: `@${a.slug}/proj/*` });
    expect(as.topics.map((x) => x.topic)).toEqual([`@${a.slug}/proj/a`]);
    expect(as.markdown).not.toContain('secret');
  });

  it('C-19 : chemins piégés → INVALID_ARGUMENT', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    for (const t of ['Proj/x', 'proj//x', 'proj/../x', 'proj/%2e%2e/x', 'proj/x/', 'proj/х']) {
      expect(await codeOf(h.bus.read(k.p, { topic: t })), t).toBe('INVALID_ARGUMENT');
    }
  });

  it('C-20 / C-21 : auto-référence interne ; org inconnue = org sans share', async () => {
    const a = await h.org();
    const b = await h.org();
    const kb = await h.ownerKey(b, a.slug);
    await h.bus.write(kb.p, { topic: `@${b.slug}/x`, content: 'self' });
    expect((await h.bus.read(kb.p, { topic: 'x' })).content).toBe('self');
    const e1 = await errOf(h.bus.read(kb.p, { topic: `@${a.slug}/x` }));
    const e2 = await errOf(h.bus.read(kb.p, { topic: '@inconnu-zz/x' }));
    expect(e1?.code).toBe('NOT_FOUND');
    expect(e2?.code).toBe('NOT_FOUND');
    expect(e1?.message.replace(`@${a.slug}`, 'S')).toBe(e2?.message.replace('@inconnu-zz', 'S'));
  });

  it('C-22 / C-34 : org suspendue → ORG_SUSPENDED pour elle, NOT_FOUND pour les partenaires', async () => {
    const a = await h.org();
    const b = await h.org();
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'x', content: '1' });
    await h.share(a, b, [{ pattern: '*', perms: ['read'] }]);
    const kb = await h.ownerKey(b, a.slug);
    await h.bus.read(kb.p, { topic: `@${a.slug}/x` });
    await setStatus(a.id, 'suspended');
    expect(await codeOf(h.bus.read(ka.p, { topic: 'x' }))).toBe('ORG_SUSPENDED');
    expect(await codeOf(h.bus.read(kb.p, { topic: `@${a.slug}/x` }))).toBe('NOT_FOUND');
    await setStatus(a.id, 'active');
  });

  it('C-23 : org restricted → lectures OK, écritures de A et des partenaires 402', async () => {
    const a = await h.org();
    const b = await h.org();
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'x', content: '1' });
    await h.share(a, b, [{ pattern: '*', perms: ['read', 'write'] }]);
    const kb = await h.ownerKey(b, a.slug);
    await setStatus(a.id, 'restricted');
    expect((await h.bus.read(ka.p, { topic: 'x' })).content).toBe('1');
    expect(await codeOf(h.bus.write(ka.p, { topic: 'x', content: '2' }))).toBe('PAYMENT_REQUIRED');
    const e = await errOf(h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '3' }));
    expect(e?.code).toBe('PAYMENT_REQUIRED');
    expect(JSON.stringify(e)).not.toMatch(/cap|cent|amount|€/);
    expect((await h.bus.read(kb.p, { topic: `@${a.slug}/x` })).content).toBe('1');
    await h.bus.delete(ka.p, { topic: 'x' }); // suppression toujours possible
  });

  it('C-25 : grant expiré ignoré à l’évaluation, sans bump', async () => {
    const o = await h.org();
    await h.cp.updateOrg(o.owner, o.id, { member_baseline_perms: 0 });
    const own = await h.ownerKey(o);
    await h.bus.write(own.p, { topic: 'p/x', content: '1' });
    const m = await h.member(o);
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'p/*',
      perms: ['read'],
      grantee: { type: 'user', id: m },
      expires_at: new Date(Date.now() + 1200).toISOString(),
    });
    const k = await h.key(o, o.owner, {
      name: 'k',
      owner: { user: m },
      scopes: [{ pattern: '*', perms: 1 }],
    });
    await h.bus.read(k.p, { topic: 'p/x' });
    await new Promise((r) => setTimeout(r, 1300));
    expect(await codeOf(h.bus.read(k.p, { topic: 'p/x' }))).toBe('NOT_FOUND');
  });

  it('C-26 : deny admin sur proj/* pour un member admin par équipe → tout sauf admin', async () => {
    const o = await h.org();
    await h.cp.updateOrg(o.owner, o.id, { member_baseline_perms: 0 });
    const t = await h.cp.createTeam(o.owner, o.id, { name: 'leads' });
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'proj/*',
      perms: ['admin'],
      grantee: { type: 'team', id: t.id },
    });
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'proj/*',
      perms: ['admin'],
      effect: 'deny',
      grantee: { type: 'member_role', role: 'member' },
    });
    const k = await memberKey(o, 31, 'proj/*', [t.id]);
    await h.bus.write(k.p, { topic: 'proj/x', content: '1' });
    expect((await h.bus.read(k.p, { topic: 'proj/x' })).permissions).toEqual([
      'read',
      'write',
      'append',
      'claim',
    ]);
  });

  it('C-27 / C-29 : imputation consumer puis owner, exactement une fois, débit sur l’acteur', async () => {
    const a = await h.org({ mode: 'payg' });
    const b = await h.org({ mode: 'payg' });
    await h.share(a, b, [
      { pattern: 'cons/*', perms: ['read', 'write'], ops_billed_to: 'consumer' },
      { pattern: 'own/*', perms: ['read', 'write'], ops_billed_to: 'owner' },
    ]);
    const kb = await h.ownerKey(b, a.slug);
    let [oa, ob] = [await ops(a.id), await ops(b.id)];
    await h.bus.write(kb.p, { topic: `@${a.slug}/cons/x`, content: '1' });
    expect([(await ops(a.id)) - oa, (await ops(b.id)) - ob]).toEqual([0, 1]);
    [oa, ob] = [await ops(a.id), await ops(b.id)];
    await h.bus.write(kb.p, { topic: `@${a.slug}/own/x`, content: '1' });
    expect([(await ops(a.id)) - oa, (await ops(b.id)) - ob]).toEqual([1, 0]);
    // stockage imputé à A
    const sa = Number(await h.redis.hget(new OrgKeys(a.id).mst, 'b'));
    const sb = Number((await h.redis.hget(new OrgKeys(b.id).mst, 'b')) ?? 0);
    expect(sa).toBe(2);
    expect(sb).toBe(0);
    // audit côté A avec actor_org_id = B (après drainage du persister, M4) : vérifié en M4-CA-16
  });

  it('C-28 : override de claim impossible pour un partenaire', async () => {
    const a = await h.org();
    const b = await h.org();
    await h.share(a, b, [{ pattern: '*', perms: ['read', 'write', 'append', 'claim'] }]);
    const ka = await h.ownerKey(a);
    await h.bus.claim(ka.p, { topic: 'x', ttl_seconds: 30 });
    const kb = await h.ownerKey(b, a.slug);
    expect(await codeOf(h.bus.release(kb.p, { topic: `@${a.slug}/x`, override: true }))).toBe('FORBIDDEN');
    expect(
      await codeOf(h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '1', override_claim: true })),
    ).toBe('FORBIDDEN');
  });

  it('C-30 / C-31 : spécificité et bit requis décident l’imputation', async () => {
    const a = await h.org({ mode: 'payg' });
    const b = await h.org({ mode: 'payg' });
    await h.share(a, b, [
      { pattern: 'proj/*', perms: ['read'], ops_billed_to: 'owner' },
      { pattern: 'proj/x/*', perms: ['write'], ops_billed_to: 'consumer' },
    ]);
    const ka = await h.ownerKey(a);
    await h.bus.write(ka.p, { topic: 'proj/x/y', content: '1' });
    const kb = await h.ownerKey(b, a.slug);
    let [oa, ob] = [await ops(a.id), await ops(b.id)];
    await h.bus.read(kb.p, { topic: `@${a.slug}/proj/x/y` });
    expect([(await ops(a.id)) - oa, (await ops(b.id)) - ob]).toEqual([1, 0]); // C-31 : seul proj/* contient read
    [oa, ob] = [await ops(a.id), await ops(b.id)];
    await h.bus.write(kb.p, { topic: `@${a.slug}/proj/x/y`, content: '2' });
    expect([(await ops(a.id)) - oa, (await ops(b.id)) - ob]).toEqual([0, 1]); // C-30 : le plus spécifique
  });

  it('C-32 : imputation owner, plafond de A atteint → SPEND_CAP_REACHED owner sans montant', async () => {
    const a = await h.org({ mode: 'payg' });
    const b = await h.org({ mode: 'payg' });
    await h.share(a, b, [{ pattern: '*', perms: ['read', 'write'], ops_billed_to: 'owner' }]);
    await h.redis.set(new OrgKeys(a.id).capx, 'cap');
    const kb = await h.ownerKey(b, a.slug);
    const e = await errOf(h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '1' }));
    expect(e?.code).toBe('SPEND_CAP_REACHED');
    expect(e?.details.billed_account).toBe('owner');
    expect(e?.details.cap_cents).toBeUndefined();
    expect(JSON.stringify(e)).not.toMatch(/cents|amount|threshold/);
    // B peut toujours écrire chez lui
    await h.bus.write(kb.p, { topic: 'mine', content: '1' });
  });

  it('C-33 : imputation consumer, enveloppe Free de B épuisée → free_tier/self, autres consommateurs intacts', async () => {
    const a = await h.org({ mode: 'payg' });
    const b = await h.org();
    const c = await h.org();
    await h.share(a, b, [{ pattern: '*', perms: ['read', 'write'] }]);
    await h.share(a, c, [{ pattern: '*', perms: ['read', 'write'] }]);
    await h.redis.set(new OrgKeys(b.id).opsMonth(monthId(new Date())), 25_000);
    const kb = await h.ownerKey(b, a.slug);
    const kc = await h.ownerKey(c, a.slug);
    const e = await errOf(h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '1' }));
    expect(e?.code).toBe('SPEND_CAP_REACHED');
    expect(e?.details).toMatchObject({ reason: 'free_tier', billed_account: 'self' });
    await h.bus.write(kc.p, { topic: `@${a.slug}/x`, content: '1' });
  });

  it('C-35 : partage en Free, opérations owner décomptées de l’enveloppe gratuite de A', async () => {
    const a = await h.org();
    const b = await h.org();
    await h.share(a, b, [{ pattern: '*', perms: ['read', 'write'], ops_billed_to: 'owner' }]);
    const kb = await h.ownerKey(b, a.slug);
    const oa = await ops(a.id);
    await h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '1' });
    expect((await ops(a.id)) - oa).toBe(1);
    await h.redis.set(new OrgKeys(a.id).opsMonth(monthId(new Date())), 25_000);
    const e = await errOf(h.bus.write(kb.p, { topic: `@${a.slug}/x`, content: '2' }));
    expect(e?.code).toBe('SPEND_CAP_REACHED');
    expect(e?.details.billed_account).toBe('owner');
  });
});
