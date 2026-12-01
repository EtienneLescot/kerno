// Fonctions de workspace, brique « import » : l'agent lit la source avec ses propres connecteurs,
// Kerno verse en lot sans doubler (memory_import, meta.source).
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';
import { callTool, startApp } from '../helpers/http.ts';

const h = harness();
const appP = startApp(h);
afterAll(async () => {
  await (await appP).close();
  await h.close();
});

describe('memory_import', () => {
  it('crée, reconnaît par la source, ne réécrit pas l’identique et ne marche pas sur un autre document', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'notion/clients/acme', content: '# Note écrite à la main' });
    const first = await h.bus.importTopics(p, {
      prefix: 'notion',
      items: [
        {
          topic: 'clients/globex',
          content: '# Globex\n\nClient depuis 2024.',
          source: 'https://notion.so/globex-1',
        },
        {
          topic: 'clients/acme',
          content: '# Acme\n\nImporté.',
          source: 'https://notion.so/acme-2',
        },
        {
          topic: 'reunions/kickoff',
          content: '# Kickoff Globex',
          source: 'https://notion.so/kickoff-3',
          meta: { event_on: '2026-11-02' },
        },
        { topic: 'Bad Path!', content: 'x', source: 'https://notion.so/bad' },
      ],
    });
    expect(first.counts).toEqual({ created: 2, updated: 0, unchanged: 0, skipped: 1, error: 1 });
    expect(first.results.map((x) => [x.topic, x.status, x.reason])).toEqual([
      ['notion/clients/globex', 'created', undefined],
      ['notion/clients/acme', 'skipped', 'path_taken'],
      ['notion/reunions/kickoff', 'created', undefined],
      ['notion/Bad Path!', 'error', undefined],
    ]);
    const k = await h.bus.read(p, { topic: 'notion/reunions/kickoff' });
    expect(k.meta).toEqual({ event_on: '2026-11-02', source: 'https://notion.so/kickoff-3' });
    expect((await h.bus.read(p, { topic: 'notion/clients/acme' })).content).toBe('# Note écrite à la main');

    // l'utilisateur a déplacé Globex : le second passage le retrouve par sa source
    const g = await h.bus.read(p, { topic: 'notion/clients/globex' });
    await h.bus.write(p, { topic: 'notion/archives/globex', content: g.content!, meta: g.meta as never });
    await h.bus.delete(p, { topic: 'notion/clients/globex' });
    const second = await h.bus.importTopics(p, {
      prefix: 'notion',
      items: [
        {
          topic: 'clients/globex',
          content: '# Globex\n\nClient depuis 2024. Contrat renouvelé.',
          source: 'https://notion.so/globex-1',
        },
        { topic: 'reunions/kickoff', content: '# Kickoff Globex', source: 'https://notion.so/kickoff-3' },
      ],
    });
    expect(second.results.map((x) => [x.topic, x.status])).toEqual([
      ['notion/archives/globex', 'updated'],
      ['notion/reunions/kickoff', 'unchanged'],
    ]);
    expect((await h.bus.list(p, { prefix: 'notion/*' })).items.map((x) => x.topic)).toEqual([
      'notion/archives/globex',
      'notion/clients/acme',
      'notion/reunions/kickoff',
    ]);

    // écraser un chemin pris : seulement sur demande
    const over = await h.bus.importTopics(p, {
      prefix: 'notion',
      on_conflict: 'overwrite',
      items: [{ topic: 'clients/acme', content: '# Acme\n\nImporté.', source: 'https://notion.so/acme-2' }],
    });
    expect(over.results[0]).toMatchObject({ status: 'updated', topic: 'notion/clients/acme' });
  });

  it('refuse un lot vide, trop gros ou un préfixe invalide', async () => {
    const { p } = await h.key(h.org());
    expect(await codeOf(h.bus.importTopics(p, { prefix: 'x', items: [] }))).toBe('INVALID_ARGUMENT');
    const many = Array.from({ length: 51 }, (_, n) => ({ topic: `d${n}`, content: 'x' }));
    expect(await codeOf(h.bus.importTopics(p, { prefix: 'x', items: many }))).toBe('INVALID_ARGUMENT');
    expect(await codeOf(h.bus.importTopics(p, { prefix: '/x', items: [{ topic: 'a', content: 'x' }] }))).toBe(
      'INVALID_ARGUMENT',
    );
  });

  it('passe par MCP, avec le seuil de confirmation de l’agent', async () => {
    const app = await appP;
    const { p, key } = await h.key(h.org());
    const r = await callTool(app.base, key, 'memory_import', {
      prefix: 'drive',
      items: [{ topic: 'spec', content: `# Spec\n\n${'ligne\n'.repeat(60)}`, source: 'drive:abc' }],
    });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.counts.created).toBe(1);
    expect(r.content[0]!.text).toContain('1 created');
    // réimport qui retire presque tout : refusé sans l'accord de l'utilisateur
    const shrink = await callTool(app.base, key, 'memory_import', {
      prefix: 'drive',
      items: [{ topic: 'spec', content: '# Spec', source: 'drive:abc' }],
    });
    expect(shrink.structuredContent.results[0].error.code).toBe('CONFIRMATION_REQUIRED');
    expect((await h.bus.read(p, { topic: 'drive/spec' })).version).toBe(1);
  });
});
