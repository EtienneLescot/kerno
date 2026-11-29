// Headless workspace, brique 5 : ménage sans IA (memory_review, housekeeping de memory_list).
import { editDistance, minhash, pathKey, reviewTasks, similarity } from '@kerno/bus';
import { afterAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';

const long = (s: string) =>
  `${s} `.repeat(3) +
  'le projet avance bien et la livraison est prévue pour décembre avec une équipe de trois personnes';

describe('détecteurs déterministes', () => {
  it('normalise les chemins et mesure les écarts', () => {
    expect(pathKey('Acme/Décisions')).toBe(pathKey('acme/decision'));
    expect(pathKey('acme/road-map')).toBe(pathKey('acme/roadmap'));
    expect(editDistance('planning', 'planing')).toBe(1);
    expect(editDistance('abc', 'xyzabc', 2)).toBe(3);
  });

  it('estime la similarité des contenus', () => {
    const a = minhash(long('Kerno garde les données'))!;
    const b = minhash(long('Kerno garde les données'))!;
    const c = minhash(
      'Une tout autre histoire qui parle de cuisine, de recettes, de légumes et de saisons, sans aucun rapport avec le reste du texte ici présent.',
    )!;
    expect(similarity(a, b)).toBe(1);
    expect(similarity(a, c)).toBeLessThan(0.2);
    expect(minhash('trop court')).toBeNull();
  });

  it('produit les tâches attendues', () => {
    const now = new Date('2026-11-29T12:00:00Z');
    const t = (topic: string, o: Partial<Parameters<typeof reviewTasks>[0][number]> = {}) => ({
      topic,
      summary: null,
      body: '',
      meta: null,
      updated_at: '2026-11-28T00:00:00Z',
      pending_entries: 0,
      ...o,
    });
    const tasks = reviewTasks(
      [
        t('a/decision', { pending_entries: 2 }),
        t('a/decisions'),
        t('b/x', { body: long('même texte') }),
        t('b/y', { body: long('même texte') }),
        t('c/hebergement', { summary: 'Hébergement chez OVH', meta: { type: 'decision', status: 'active' } }),
        t('c/hebergement-cloud', {
          summary: 'Hébergement chez Scaleway',
          meta: { type: 'decision', status: 'active' },
        }),
        t('d/t', { meta: { type: 'task', status: 'todo', due: '2026-11-01' } }),
        t('e/old', { updated_at: '2026-01-01T00:00:00Z' }),
        t('f/gone', { meta: { type: 'note', status: 'superseded', superseded_by: 'f/missing' } }),
        t('g/replaced', {
          pending_entries: 5,
          meta: { type: 'note', status: 'superseded', superseded_by: 'a/decisions' },
        }),
      ],
      now,
      (x) => x !== 'f/missing',
    );
    const by = (k: string) => tasks.filter((x) => x.kind === k).map((x) => x.topics);
    expect(by('pending_log')).toEqual([['a/decision']]);
    expect(by('similar_paths')).toEqual([['a/decision', 'a/decisions']]);
    expect(by('similar_content')).toEqual([['b/x', 'b/y']]);
    expect(by('overlapping_decisions')).toEqual([['c/hebergement', 'c/hebergement-cloud']]);
    expect(by('overdue_task')).toEqual([['d/t']]);
    expect(by('stale')).toEqual([['e/old']]);
    expect(by('broken_link')).toEqual([['f/gone']]);
  });
});

const h = harness();
afterAll(() => h.close());

describe('memory_review et housekeeping', () => {
  it('signale le ménage au prochain agent, sans rien changer', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'p/notes', content: '# Notes' });
    await h.bus.append(p, { topic: 'p/notes', entry: 'à intégrer' });
    await h.bus.write(p, { topic: 'p/note', content: '# Note' });
    const l = await h.bus.list(p, {});
    expect(l.housekeeping).toMatchObject({ topics_with_pending: 1, pending_entries: 1 });
    expect((await h.bus.list(p, { prefix: 'p/*' })).housekeeping).toBeUndefined();
    const r = await h.bus.review(p, { prefix: 'p/*' });
    expect(r.topics_checked).toBe(2);
    expect(r.counts).toEqual({ pending_log: 1, similar_paths: 1 });
    expect((await h.bus.read(p, { topic: 'p/notes' })).version).toBe(1);
  });
});
