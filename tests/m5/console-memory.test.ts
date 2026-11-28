/**
 * Explorateur de mémoire de la console (/api/cp/orgs/:id/memory/*) : la personne connectée voit et
 * corrige la mémoire avec ses droits exacts (ACL du bus, partages reçus à part), jamais plus.
 */
import { BusService, PgConfigProvider, PgRevisionSource } from '@kerno/bus';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Persister } from '../../apps/worker/src/persister.ts';
import { startControl } from '../helpers/control.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
let bus: BusService;
let srv: Awaited<ReturnType<typeof startControl>>;
let n = 0;
const email = () => `mem${Date.now()}${n++}@acme.test`;

beforeAll(async () => {
  h = await iamHarness();
  const revisions = new PgRevisionSource(h.db.pool, 'kerno_bus');
  const persister = new Persister({
    redis: h.redis,
    pool: h.db.pool,
    role: 'kerno_worker',
    claimIdleMs: 30_000,
  });
  bus = new BusService({
    redis: h.redis,
    auth: h.iam,
    config: new PgConfigProvider(h.db.pool, 'kerno_control'),
    revisions,
    search: revisions,
    afterMutation: async (org) => {
      await persister.drain(org);
    },
  });
  srv = await startControl(h, undefined, { memory: bus });
});
afterAll(async () => {
  await srv.close();
  await h.close();
});

async function space() {
  const owner = await srv.login(email());
  const org = await h.org({ owner: owner.userId });
  const key = await h.ownerKey(org);
  const write = (topic: string, content: string, expected_version?: number) =>
    bus.write(key.p, { topic, content, ...(expected_version !== undefined ? { expected_version } : {}) });
  return { owner, org, key, write, base: `/api/cp/orgs/${org.id}/memory` };
}

describe('explorateur de mémoire', () => {
  it('liste, lit, historique, diff : version, auteur, date, signaux', async () => {
    const s = await space();
    await s.write('proj/status', '# Statut\nEn cours\n');
    await s.write('proj/status', '# Statut\nLivré\n', 1);
    await s.write('proj/decisions', '# Décisions\n- PostgreSQL\n');

    const l = await s.owner.get(`${s.base}/topics`);
    expect(l.status).toBe(200);
    expect(l.json.items.map((x: { topic: string }) => x.topic).sort()).toEqual([
      'proj/decisions',
      'proj/status',
    ]);
    const st = l.json.items.find((x: { topic: string }) => x.topic === 'proj/status');
    expect(st).toMatchObject({ version: 2, summary: 'Statut' });
    expect(l.json.shared_with_me).toEqual([]);

    const r = await s.owner.get(`${s.base}/topic?path=${encodeURIComponent('proj/status')}`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ version: 2, content: '# Statut\nLivré\n', exists: true });
    expect(r.json.updated_by).toMatchObject({ type: 'api_key' });
    expect(r.json.updated_at).toBeTruthy();

    const old = await s.owner.get(`${s.base}/topic?path=proj%2Fstatus&version=1`);
    expect(old.json).toMatchObject({ version: 1, current_version: 2, content: '# Statut\nEn cours\n' });

    const hi = await s.owner.get(`${s.base}/history?path=proj%2Fstatus`);
    expect(hi.status).toBe(200);
    expect(hi.json.revisions.map((x: { version: number }) => x.version)).toEqual([2, 1]);
    expect(Array.isArray(hi.json.flags)).toBe(true);

    const d = await s.owner.get(`${s.base}/diff?path=proj%2Fstatus&from_version=1&to_version=2`);
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ added_lines: 1, removed_lines: 1 });
    expect(d.json.unified).toContain('-En cours');
    expect(d.json.unified).toContain('+Livré');

    const q = await s.owner.get(`${s.base}/search?q=${encodeURIComponent('PostgreSQL')}`);
    expect(q.status).toBe(200);
    expect(q.json.results.map((x: { topic: string }) => x.topic)).toEqual(['proj/decisions']);

    // Signal : réservation en cours.
    await bus.claim(s.key.p, { topic: 'proj/decisions', ttl_seconds: 120 });
    const fl = await s.owner.get(`${s.base}/history?path=proj%2Fdecisions`);
    expect(fl.json.flags.map((f: { code: string }) => f.code)).toContain('claimed');
  });

  it('correction et restauration avec expected_version, réservées aux droits d’écriture', async () => {
    const s = await space();
    await s.write('notes/a', 'v1\n');
    await s.write('notes/a', 'v2\n', 1);

    const ok = await s.owner.put(`${s.base}/topic`, {
      path: 'notes/a',
      content: 'v3\n',
      expected_version: 2,
    });
    expect(ok.status).toBe(200);
    expect(ok.json.version).toBe(3);
    const by = await s.owner.get(`${s.base}/topic?path=notes%2Fa`);
    expect(by.json.updated_by).toMatchObject({ type: 'user', id: s.owner.userId });

    const stale = await s.owner.put(`${s.base}/topic`, {
      path: 'notes/a',
      content: 'x',
      expected_version: 2,
    });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe('VERSION_CONFLICT');

    const noVersion = await s.owner.put(`${s.base}/topic`, { path: 'notes/a', content: 'x' });
    expect(noVersion.status).toBe(400);

    const back = await s.owner.post(`${s.base}/restore`, {
      path: 'notes/a',
      version: 1,
      expected_version: 3,
    });
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ version: 4, restored_from: 1 });
    const now = await s.owner.get(`${s.base}/topic?path=notes%2Fa`);
    expect(now.json.content).toBe('v1\n');

    // Membre en lecture seule (socle par défaut) : il lit, mais ne corrige rien.
    const m = await srv.login(email());
    await h.cp.addMember(s.org.owner, s.org.id, { user_id: m.userId, role: 'member' });
    expect((await m.get(`${s.base}/topic?path=notes%2Fa`)).status).toBe(200);
    const denied = await m.put(`${s.base}/topic`, { path: 'notes/a', content: 'x', expected_version: 4 });
    expect(denied.status).toBe(403);
    const denied2 = await m.post(`${s.base}/restore`, { path: 'notes/a', version: 2, expected_version: 4 });
    expect(denied2.status).toBe(403);
  });

  it('un membre ne voit que ce à quoi il a accès ; un inconnu rien', async () => {
    const s = await space();
    await s.write('pub/x', 'public');
    await s.write('rh/salaires', 'secret');
    const m = await srv.login(email());
    await h.cp.addMember(s.org.owner, s.org.id, { user_id: m.userId, role: 'member' });
    await h.cp.createGrant(s.org.owner, s.org.id, {
      pattern: 'rh/*',
      effect: 'deny',
      perms: ['read'],
      grantee: { type: 'user', id: m.userId },
    });
    const l = await m.get(`${s.base}/topics`);
    expect(l.status).toBe(200);
    expect(l.json.items.map((x: { topic: string }) => x.topic)).toEqual(['pub/x']);
    const hidden = await m.get(`${s.base}/topic?path=rh%2Fsalaires`);
    expect(hidden.status).toBe(404); // existence masquée, comme sur le bus
    expect(JSON.stringify(hidden.json)).not.toContain('secret');
    const q = await m.get(`${s.base}/search?q=secret`);
    expect(q.json.results).toEqual([]);

    const stranger = await srv.login(email());
    expect((await stranger.get(`${s.base}/topics`)).status).toBe(403);
    expect((await stranger.get('/api/cp/orgs/not-a-uuid/memory/topics')).status).toBe(404);
  });

  it('les topics partagés par une autre org apparaissent à part (@org)', async () => {
    const a = await space();
    const b = await space();
    await b.write('offre/tarifs', '# Tarifs partenaires\n');
    await b.write('interne/x', 'non partagé');
    await h.share(b.org, a.org, [{ pattern: 'offre/*', perms: ['read'] }]);
    h.iam.flush();

    const l = await a.owner.get(`${a.base}/topics`);
    expect(l.json.items).toEqual([]);
    expect(l.json.shared_with_me).toEqual([
      { org: b.org.slug, patterns: [{ pattern: 'offre/*', permissions: ['read'] }] },
    ]);
    const sh = await a.owner.get(`${a.base}/topics?prefix=${encodeURIComponent(`@${b.org.slug}/*`)}`);
    expect(sh.status).toBe(200);
    expect(sh.json.items.map((x: { topic: string }) => x.topic)).toEqual([`@${b.org.slug}/offre/tarifs`]);
    const r = await a.owner.get(`${a.base}/topic?path=${encodeURIComponent(`@${b.org.slug}/offre/tarifs`)}`);
    expect(r.json).toMatchObject({ content: '# Tarifs partenaires\n', permissions: ['read'] });
    const w = await a.owner.put(`${a.base}/topic`, {
      path: `@${b.org.slug}/offre/tarifs`,
      content: 'x',
      expected_version: 1,
    });
    expect(w.status).toBe(403);
  });
});
