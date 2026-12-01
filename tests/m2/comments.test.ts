// Fonctions de workspace, brique « commentaires » : discuter d'un document sans le réécrire
// (memory_comment), à part du contenu et de ses versions, effacés avec le topic.
import { Perm } from '@kerno/core';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';
import { callTool, startApp } from '../helpers/http.ts';

const h = harness();
const appP = startApp(h);
afterAll(async () => {
  await (await appP).close();
  await h.close();
});

const DOC = '# Offre Acme\n\nPrix : 12 € par poste et par mois.\n\nLivraison en janvier.';

describe('memory_comment', () => {
  it('ouvre un fil sur une citation, répond, résout, sans créer de version', async () => {
    const { p } = await h.key(h.org());
    const w = await h.bus.write(p, { topic: 'acme/offre', content: DOC, meta: { type: 'document' } });
    const a = await h.bus.comment(p, {
      topic: 'acme/offre',
      action: 'add',
      quote: '12 € par poste',
      body: 'On garde ce prix pour 2027 ?',
    });
    expect(a.open_threads).toBe(1);
    const t = a.threads[0]!;
    expect(t).toMatchObject({
      quote: '12 € par poste',
      quote_found: true,
      status: 'open',
      version: w.version,
    });
    const reply = await h.bus.comment(p, {
      topic: 'acme/offre',
      action: 'reply',
      comment_id: t.id,
      body: 'Oui, validé avec Tom.',
    });
    expect(reply.threads[0]!.comments.map((c) => c.body)).toEqual([
      'On garde ce prix pour 2027 ?',
      'Oui, validé avec Tom.',
    ]);
    // une réponse à une réponse reste dans le même fil
    const again = await h.bus.comment(p, {
      topic: 'acme/offre',
      action: 'reply',
      comment_id: reply.threads[0]!.comments[1]!.id,
      body: 'Noté.',
    });
    expect(again.threads[0]!.id).toBe(t.id);
    await h.bus.comment(p, { topic: 'acme/offre', action: 'add', body: 'Relire avant envoi.' });

    const r = await h.bus.read(p, { topic: 'acme/offre' });
    expect(r.version).toBe(w.version);
    expect(r.content).toBe(DOC);
    expect(r.open_comments).toBe(2);

    const res = await h.bus.comment(p, { topic: 'acme/offre', action: 'resolve', comment_id: t.id });
    expect(res.threads[0]).toMatchObject({ status: 'resolved' });
    expect(res.open_threads).toBe(1);
    const listed = await h.bus.comment(p, { topic: 'acme/offre', action: 'list' });
    expect(listed.threads.map((x) => x.quote)).toEqual([null]);
    expect(
      (await h.bus.comment(p, { topic: 'acme/offre', action: 'list', include_resolved: true })).threads,
    ).toHaveLength(2);
    await h.bus.comment(p, { topic: 'acme/offre', action: 'reopen', comment_id: t.id });
    expect((await h.bus.read(p, { topic: 'acme/offre' })).open_comments).toBe(2);

    // la citation n'est plus dans le texte après une réécriture : signalé, pas perdu
    await h.bus.write(p, { topic: 'acme/offre', content: '# Offre Acme\n\nPrix : 14 €.' });
    const after = await h.bus.comment(p, { topic: 'acme/offre', action: 'list' });
    expect(after.threads.find((x) => x.id === t.id)?.quote_found).toBe(false);
  });

  it('refuse une citation absente, un fil inconnu, un topic sans état, et efface avec le topic', async () => {
    const { p } = await h.key(h.org());
    await h.bus.write(p, { topic: 'x/doc', content: DOC });
    expect(
      await codeOf(h.bus.comment(p, { topic: 'x/doc', action: 'add', quote: '13 €', body: 'faux' })),
    ).toBe('INVALID_ARGUMENT');
    expect(await codeOf(h.bus.comment(p, { topic: 'x/doc', action: 'add', body: '  ' }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      await codeOf(h.bus.comment(p, { topic: 'x/doc', action: 'reply', comment_id: 'cnope', body: 'x' })),
    ).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.comment(p, { topic: 'x/none', action: 'add', body: 'x' }))).toBe('NOT_FOUND');
    await h.bus.comment(p, { topic: 'x/doc', action: 'add', body: 'à effacer' });
    await h.bus.delete(p, { topic: 'x/doc' });
    await h.bus.write(p, { topic: 'x/doc', content: DOC });
    expect((await h.bus.read(p, { topic: 'x/doc' })).open_comments).toBeUndefined();
  });

  it('suit les droits : lecture pour lister, ajout pour commenter', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'y/doc', content: DOC });
    const { p: reader } = await h.key(org, [{ pattern: 'y/*', perms: Perm.read }]);
    expect((await h.bus.comment(reader, { topic: 'y/doc', action: 'list' })).threads).toEqual([]);
    expect(await codeOf(h.bus.comment(reader, { topic: 'y/doc', action: 'add', body: 'x' }))).toBe(
      'FORBIDDEN',
    );
  });

  it('passe par MCP et memory_read l’annonce', async () => {
    const app = await appP;
    const { key } = await h.key(h.org());
    await callTool(app.base, key, 'memory_write', { topic: 'z/doc', content: DOC });
    const add = await callTool(app.base, key, 'memory_comment', {
      topic: 'z/doc',
      action: 'add',
      quote: 'Livraison en janvier',
      body: 'Plutôt février ?',
    });
    expect(add.isError).toBe(false);
    expect(add.content[0]!.text).toContain('on "Livraison en janvier"');
    const read = await callTool(app.base, key, 'memory_read', { topic: 'z/doc' });
    expect(read.content[0]!.text).toContain('1 open comment thread');
    // l'agent suivant voit qui demande quoi, sans appel de plus
    expect(read.content[0]!.text).toContain('on «Livraison en janvier»: Plutôt février ?');
    expect(read.structuredContent.open_comment_threads).toEqual([
      expect.objectContaining({ quote: 'Livraison en janvier', body: 'Plutôt février ?', replies: 0 }),
    ]);
  });

  it('rappelle les fils ouverts à l’agent qui modifie le document', async () => {
    const app = await appP;
    const { key, p } = await h.key(h.org());
    await callTool(app.base, key, 'memory_write', { topic: 'w/doc', content: DOC });
    await h.bus.comment(p, {
      topic: 'w/doc',
      action: 'add',
      quote: 'Livraison en janvier',
      body: '@Paul vérifie',
    });
    const w = await callTool(app.base, key, 'memory_write', {
      topic: 'w/doc',
      content: `${DOC}\n\nDélai : 3 mois.`,
    });
    expect(w.isError).toBe(false);
    expect(w.structuredContent).toMatchObject({
      open_comments: 1,
      open_comment_threads: [expect.objectContaining({ body: '@Paul vérifie', quote_found: true })],
    });
    expect(w.structuredContent.comments_hint).toContain('tell the user');
    // écriture directe (REST, import) : pas de rappel ; plus rien une fois le fil résolu
    expect((await h.bus.write(p, { topic: 'w/doc', content: DOC })).open_comments).toBeUndefined();
    const id = (await h.bus.comment(p, { topic: 'w/doc', action: 'list' })).threads[0]!.id;
    await h.bus.comment(p, { topic: 'w/doc', action: 'resolve', comment_id: id });
    const again = await callTool(app.base, key, 'memory_write', {
      topic: 'w/doc',
      content: `${DOC}\n\nFin.`,
    });
    expect(again.structuredContent.open_comments).toBeUndefined();
  });
});
