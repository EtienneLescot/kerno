// Headless workspace, brique 1 : types de base, statuts et métadonnées d'un topic (en-tête
// `<!-- kerno … -->` invisible, rendu à part dans `meta`, gardé d'une version à l'autre).
import { joinMeta, mergeMeta, normalizeMeta, splitMeta } from '@kerno/bus';
import { TOOLS } from '@kerno/mcp';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';

describe('en-tête de métadonnées', () => {
  it('fait l’aller-retour et ne se ferme jamais dans une valeur', () => {
    const meta = mergeMeta(null, normalizeMeta({ type: 'task', owner: 'a --> b', tags: ['Q4', 'q4'] }));
    expect(meta).toEqual({ type: 'task', status: 'todo', owner: 'a --> b', tags: ['q4'] });
    const stored = joinMeta(meta, '# Titre\n\ncorps');
    expect(stored.split('\n')[0]).not.toContain('a -->');
    expect(splitMeta(stored, 'text/markdown')).toEqual({ meta, body: '# Titre\n\ncorps' });
  });

  it('laisse le contenu intact sans en-tête, pour le JSON ou si l’en-tête est illisible', () => {
    expect(splitMeta('# a', 'text/markdown')).toEqual({ meta: null, body: '# a' });
    const j = '<!-- kerno {"type":"task"} -->\n{}';
    expect(splitMeta(j, 'application/json')).toEqual({ meta: null, body: j });
    const broken = '<!-- kerno {oops} -->\nx';
    expect(splitMeta(broken, 'text/markdown')).toEqual({ meta: null, body: broken });
  });

  it('valide type, statut, dates et champs', () => {
    expect(() => normalizeMeta({ type: 'epic' })).toThrow(/meta.type/);
    expect(() => mergeMeta(null, normalizeMeta({ type: 'task', status: 'active' }))).toThrow(/not valid/);
    expect(() => normalizeMeta({ due: '2026-02-30' })).toThrow(/date/);
    expect(() => normalizeMeta({ superseded_by: 'x' })).toThrow(/managed by Kerno/);
    expect(() => normalizeMeta({ colour: 'red' })).toThrow(/not a known field/);
    expect(mergeMeta(null, normalizeMeta({ status: 'archived' }))).toEqual({
      type: 'note',
      status: 'archived',
    });
    // changer de type remet un statut valide seulement si on le redonne
    const d = mergeMeta(null, normalizeMeta({ type: 'decision' }));
    expect(d).toEqual({ type: 'decision', status: 'active' });
    expect(mergeMeta(d, normalizeMeta({ type: null, status: null }))).toBeNull();
  });
});

const h = harness();
afterAll(() => h.close());

describe('memory_write / memory_read avec meta', () => {
  it('range les métadonnées à part et les garde d’une version à l’autre', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const w = await h.bus.write(p, {
      topic: 'acme/decisions/hebergement',
      content: '# Hébergement chez Scaleway\n\nServerless.',
      meta: { type: 'decision', decided_at: '2026-11-25' },
    });
    expect(w.meta).toEqual({ type: 'decision', status: 'active', decided_at: '2026-11-25' });
    const r1 = await h.bus.read(p, { topic: 'acme/decisions/hebergement' });
    expect(r1.content).toBe('# Hébergement chez Scaleway\n\nServerless.');
    expect(r1.meta).toEqual(w.meta);

    // une réécriture sans meta les garde ; un patch n'en change qu'une partie
    await h.bus.write(p, {
      topic: 'acme/decisions/hebergement',
      content: '# Hébergement chez Scaleway\n\nv2',
    });
    expect((await h.bus.read(p, { topic: 'acme/decisions/hebergement' })).meta?.type).toBe('decision');
    await h.bus.write(p, {
      topic: 'acme/decisions/hebergement',
      content: '# Hébergement chez Scaleway\n\nv3',
      meta: { tags: ['infra'] },
    });
    const r3 = await h.bus.read(p, { topic: 'acme/decisions/hebergement' });
    expect(r3.meta).toEqual({
      type: 'decision',
      status: 'active',
      decided_at: '2026-11-25',
      tags: ['infra'],
    });
    expect(r3.content).toBe('# Hébergement chez Scaleway\n\nv3');

    // un contenu relu brut (export, version ancienne) avec son en-tête est accepté tel quel
    await h.bus.write(p, {
      topic: 'acme/decisions/hebergement',
      content: '<!-- kerno {"type":"decision","status":"rejected"} -->\n# Abandonné',
    });
    const r4 = await h.bus.read(p, { topic: 'acme/decisions/hebergement' });
    expect(r4.meta).toEqual({ type: 'decision', status: 'rejected' });
    expect(r4.content).toBe('# Abandonné');

    // la lecture d'une version antérieure sépare aussi l'en-tête (quand l'historique est servi)
    expect(
      await codeOf(
        h.bus.write(p, {
          topic: 'j',
          content: '{}',
          content_type: 'application/json',
          meta: { type: 'task' },
        }),
      ),
    ).toBe('INVALID_ARGUMENT');
    expect(
      await codeOf(h.bus.write(p, { topic: 't', content: 'x', meta: { type: 'task', status: 'active' } })),
    ).toBe('INVALID_ARGUMENT');
  });

  it('memory_list renvoie meta et filtre par type et statut ; assemble et le résumé ignorent l’en-tête', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'x/t1', content: '# Écrire la doc', meta: { type: 'task', owner: 'Tom' } });
    await h.bus.write(p, { topic: 'x/t2', content: '# Livrer', meta: { type: 'task', status: 'done' } });
    await h.bus.write(p, { topic: 'x/d1', content: '# Choix du nom', meta: { type: 'decision' } });
    await h.bus.write(p, { topic: 'x/notes', content: '# Notes libres' });

    const all = await h.bus.list(p, { prefix: 'x/*' });
    expect(all.items.map((x) => [x.topic, x.summary, x.meta?.type ?? null])).toEqual([
      ['x/d1', 'Choix du nom', 'decision'],
      ['x/notes', 'Notes libres', null],
      ['x/t1', 'Écrire la doc', 'task'],
      ['x/t2', 'Livrer', 'task'],
    ]);
    expect((await h.bus.list(p, { prefix: 'x/*', type: 'task' })).items.map((x) => x.topic)).toEqual([
      'x/t1',
      'x/t2',
    ]);
    expect((await h.bus.list(p, { prefix: 'x/*', type: 'note' })).items.map((x) => x.topic)).toEqual([
      'x/notes',
    ]);
    expect((await h.bus.list(p, { prefix: 'x/*', status: 'todo' })).items[0]?.meta).toEqual({
      type: 'task',
      status: 'todo',
      owner: 'Tom',
    });
    expect(await codeOf(h.bus.list(p, { prefix: 'x/*', type: 'epic' }))).toBe('INVALID_ARGUMENT');

    const a = await h.bus.assemble(p, { prefix: 'x/*' });
    expect(a.markdown).not.toContain('<!-- kerno {');
    expect(a.markdown).toContain('path="x/t1" ');
    expect(a.markdown).toMatch(/path="x\/t1"[^\n]*type="task" status="todo"/);
  });

  it('le contrat MCP expose meta et les filtres', () => {
    const t = (n: string) =>
      TOOLS.find((x) => x.name === n) as { inputSchema: { properties: Record<string, unknown> } };
    expect(Object.keys(t('memory_write').inputSchema.properties)).toContain('meta');
    expect(Object.keys(t('memory_list').inputSchema.properties)).toEqual(
      expect.arrayContaining(['type', 'status']),
    );
  });
});

describe('journal et référence unique (brique 2)', () => {
  it('sert à part les entrées à consolider, puis plus du tout une fois consolidées', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const t = 'acme/decisions';
    await h.bus.write(p, { topic: t, content: '# Décisions\n\n- Hébergement : OVH' });
    const e1 = await h.bus.append(p, { topic: t, entry: 'Finalement on passe chez Scaleway' });
    await h.bus.append(p, { topic: t, entry: 'Budget plafonné à 15 €' });

    const r1 = await h.bus.read(p, { topic: t, include_log: false });
    expect(r1.history).toEqual([]);
    expect(r1.pending.map((x) => x.data)).toEqual([
      'Finalement on passe chez Scaleway',
      'Budget plafonné à 15 €',
    ]);
    expect(r1.pending_count).toBe(2);
    expect((await h.bus.list(p, { prefix: 'acme/*' })).items[0]?.pending_entries).toBe(2);

    // consolidation partielle jusqu'à la première entrée
    await h.bus.write(p, {
      topic: t,
      content: '# Décisions\n\n- Hébergement : Scaleway',
      consolidated_through: e1.id,
    });
    const r2 = await h.bus.read(p, { topic: t, include_log: false });
    expect(r2.pending.map((x) => x.data)).toEqual(['Budget plafonné à 15 €']);
    expect(r2.meta?.consolidated_through).toBe(e1.id);

    // 'latest' : tout est intégré ; la marque survit à une réécriture sans consolidated_through
    await h.bus.write(p, {
      topic: t,
      content: '# Décisions\n\n- Hébergement : Scaleway\n- Budget : 15 €',
      consolidated_through: 'latest',
    });
    await h.bus.write(p, {
      topic: t,
      content: '# Décisions\n\n- Hébergement : Scaleway\n- Budget : 15 € HT',
    });
    const r3 = await h.bus.read(p, { topic: t, include_log: false });
    expect(r3.pending).toEqual([]);
    expect((await h.bus.list(p, { prefix: 'acme/*' })).items[0]?.pending_entries).toBe(0);
    // le brut reste disponible sur demande
    const raw = await h.bus.read(p, { topic: t, include_log: true });
    expect(raw.history.some((x) => x.data === 'Finalement on passe chez Scaleway')).toBe(true);

    expect(await codeOf(h.bus.write(p, { topic: t, content: 'x', consolidated_through: 'hier' }))).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('un topic « journal seul » sert toutes ses entrées comme à consolider', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.append(p, { topic: 'inbox', entry: 'Appeler Tom' });
    const r = await h.bus.read(p, { topic: 'inbox', include_log: false });
    expect(r.exists).toBe(false);
    expect(r.pending.map((x) => x.data)).toEqual(['Appeler Tom']);
  });
});
