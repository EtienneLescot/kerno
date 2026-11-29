// Headless workspace, brique 3 : remplacement explicite, référence en vigueur seule servie par défaut,
// seuil de confirmation pour les gros changements d'un agent, annulation (memory_restore).
import { CONFIRM, PgConfigProvider, PgRevisionSource } from '@kerno/bus';
import { uuidv7 } from '@kerno/core';
import { createOrg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Persister } from '../../apps/worker/src/persister.ts';
import { codeOf, type Harness, harness } from '../helpers/bus.ts';
import { freshDb } from '../helpers/db.ts';
import { callTool, startApp } from '../helpers/http.ts';

let db: Awaited<ReturnType<typeof freshDb>>;
let h: Harness;
let persister: Persister;
let app: Awaited<ReturnType<typeof startApp>>;

beforeAll(async () => {
  db = await freshDb();
  const durable = new PgRevisionSource(db.pool, 'kerno_bus');
  h = harness({
    config: new PgConfigProvider(db.pool),
    bus: {
      revisions: durable,
      search: durable,
      afterMutation: async (org) => {
        await persister.drain(org);
      },
    },
  });
  persister = new Persister({ redis: h.redis, pool: db.pool, role: 'kerno_worker', claimIdleMs: 30_000 });
  app = await startApp(h);
});
afterAll(async () => {
  await app.close();
  await h.close();
  await db.drop();
});

async function pgKey() {
  const id = uuidv7();
  const slug = `s-${id.slice(-10)}`;
  await createOrg(db.pool, {
    id,
    slug,
    mode: 'payg',
    overrides: { rps: 1_000_000, burst: 1_000_000, key_rps: 1_000_000, key_burst: 1_000_000 },
  });
  h.auth.addOrg(id, slug);
  return h.key({ id, slug });
}

describe('remplacement explicite (supersedes)', () => {
  it('cache l’ancien topic des listes, de la recherche et de l’assemblage, et le signale à la lecture', async () => {
    const { p } = await pgKey();
    await h.bus.write(p, {
      topic: 'acme/decisions/hebergement-ovh',
      content: '# Hébergement chez OVH\n\nchoix initial',
      meta: { type: 'decision' },
    });
    await h.bus.write(p, { topic: 'acme/notes', content: '# Notes sur l’hébergement' });
    const w = await h.bus.write(p, {
      topic: 'acme/decisions/hebergement',
      content: '# Hébergement chez Scaleway\n\nServerless',
      meta: { type: 'decision' },
      supersedes: ['acme/decisions/hebergement-ovh'],
    });
    expect(w.superseded).toEqual([
      { topic: 'acme/decisions/hebergement-ovh', version: expect.any(Number), status: 'superseded' },
    ]);
    expect(w.meta?.supersedes).toEqual(['acme/decisions/hebergement-ovh']);

    const list = await h.bus.list(p, { prefix: 'acme/*' });
    expect(list.items.map((x) => x.topic)).toEqual(['acme/decisions/hebergement', 'acme/notes']);
    const all = await h.bus.list(p, { prefix: 'acme/*', include_superseded: true });
    expect(all.items).toHaveLength(3);
    expect(
      (await h.bus.list(p, { prefix: 'acme/*', status: 'superseded' })).items.map((x) => x.topic),
    ).toEqual(['acme/decisions/hebergement-ovh']);

    const s = await h.bus.search(p, { query: 'hébergement', prefix: 'acme/*' });
    expect(s.results.map((x) => x.topic)).not.toContain('acme/decisions/hebergement-ovh');
    expect((await h.bus.assemble(p, { prefix: 'acme/*' })).markdown).not.toContain('OVH');

    const old = await h.bus.read(p, { topic: 'acme/decisions/hebergement-ovh' });
    expect(old.content).toBe('# Hébergement chez OVH\n\nchoix initial');
    expect(old.out_of_force).toMatchObject({
      status: 'superseded',
      superseded_by: 'acme/decisions/hebergement',
      successor_summary: 'Hébergement chez Scaleway',
    });

    // une tâche remplacée est annulée, une personne archivée
    await h.bus.write(p, { topic: 't/a', content: '# A', meta: { type: 'task' } });
    const t = await h.bus.write(p, { topic: 't/b', content: '# B', supersedes: ['t/a'] });
    expect(t.superseded?.[0]?.status).toBe('cancelled');
  });

  it('refuse un topic inexistant, soi-même ou du JSON, sans rien écrire', async () => {
    const { p } = await pgKey();
    expect(await codeOf(h.bus.write(p, { topic: 'x', content: 'a', supersedes: ['nope'] }))).toBe(
      'NOT_FOUND',
    );
    expect(await codeOf(h.bus.read(p, { topic: 'x' }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.write(p, { topic: 'x', content: 'a', supersedes: ['x'] }))).toBe(
      'INVALID_ARGUMENT',
    );
    await h.bus.write(p, { topic: 'j', content: '{}', content_type: 'application/json' });
    expect(await codeOf(h.bus.write(p, { topic: 'x', content: 'a', supersedes: ['j'] }))).toBe(
      'INVALID_ARGUMENT',
    );
  });
});

describe('seuil de confirmation (écritures d’un agent)', () => {
  it('exige confirmed_by_user pour une suppression, un gros retrait ou plus de 3 remplacements', async () => {
    const { p } = await pgKey();
    const big = Array.from({ length: CONFIRM.shrinkMinLines }, (_, i) => `ligne ${i}`).join('\n');
    await h.bus.write(p, { topic: 'doc', content: big });
    expect(await codeOf(h.bus.write(p, { topic: 'doc', content: 'ligne 0', guard: true }))).toBe(
      'CONFIRMATION_REQUIRED',
    );
    // ajouter ou retirer un peu passe sans demander
    await h.bus.write(p, { topic: 'doc', content: `${big}\nligne de plus`, guard: true });
    await h.bus.write(p, {
      topic: 'doc',
      content: 'ligne 0',
      guard: true,
      confirmed_by_user: true,
    });

    expect(await codeOf(h.bus.delete(p, { topic: 'doc', guard: true }))).toBe('CONFIRMATION_REQUIRED');
    expect(
      (await h.bus.delete(p, { topic: 'doc', guard: true, confirmed_by_user: true })).deleted_version,
    ).toBeGreaterThan(0);

    for (const n of ['a', 'b', 'c', 'd']) await h.bus.write(p, { topic: `o/${n}`, content: n });
    const four = ['o/a', 'o/b', 'o/c', 'o/d'];
    expect(
      await codeOf(h.bus.write(p, { topic: 'o/all', content: 'x', supersedes: four, guard: true })),
    ).toBe('CONFIRMATION_REQUIRED');
    expect(await codeOf(h.bus.read(p, { topic: 'o/all' }))).toBe('NOT_FOUND');
    await h.bus.write(p, { topic: 'o/all', content: 'x', supersedes: four.slice(0, 3), guard: true });
  });

  it('s’applique par MCP, avec un message qui dit quoi faire', async () => {
    const { key } = await pgKey();
    await callTool(app.base, key, 'memory_write', { topic: 'n', content: 'x' });
    const r = await callTool(app.base, key, 'memory_delete', { topic: 'n' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent.error.code).toBe('CONFIRMATION_REQUIRED');
    expect((r.content as { text: string }[])[0]?.text).toContain("meta.status 'archived'");
    const ok = await callTool(app.base, key, 'memory_delete', { topic: 'n', confirmed_by_user: true });
    expect(ok.isError).toBe(false);
  });
});

describe('annulation (memory_restore)', () => {
  it('remet une version, y compris le statut d’avant un remplacement et un topic supprimé', async () => {
    const { p, key } = await pgKey();
    const v1 = await h.bus.write(p, { topic: 'd/old', content: '# Ancienne' });
    await h.bus.write(p, { topic: 'd/new', content: '# Nouvelle', supersedes: ['d/old'] });
    expect((await h.bus.read(p, { topic: 'd/old' })).out_of_force).toBeDefined();
    const r = await callTool(app.base, key, 'memory_restore', { topic: 'd/old', version: v1.version });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.restored_from).toBe(v1.version);
    const back = await h.bus.read(p, { topic: 'd/old' });
    expect(back.out_of_force).toBeUndefined();
    expect(back.meta).toBeNull();
    expect((await h.bus.list(p, { prefix: 'd/*' })).items.map((x) => x.topic)).toContain('d/old');

    // archiver puis restaurer ; une suppression, elle, efface les versions (droit à l'effacement)
    const kept = await h.bus.write(p, { topic: 'd/kept', content: '# Gardé', meta: { type: 'task' } });
    await h.bus.write(p, { topic: 'd/kept', content: '# Gardé', meta: { status: 'cancelled' } });
    expect((await h.bus.list(p, { prefix: 'd/*' })).items.map((x) => x.topic)).not.toContain('d/kept');
    const again = await h.bus.restore(p, { topic: 'd/kept', version: kept.version });
    expect(again.meta).toEqual({ type: 'task', status: 'todo' });
    expect(await codeOf(h.bus.restore(p, { topic: 'd/kept', version: again.version }))).toBe(
      'INVALID_ARGUMENT',
    );
    await h.bus.delete(p, { topic: 'd/kept' });
    expect(await codeOf(h.bus.restore(p, { topic: 'd/kept', version: kept.version }))).toBe('NOT_FOUND');
  });
});
