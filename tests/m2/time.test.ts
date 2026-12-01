// Fonctions de workspace, brique « temps » : dates de validité, rappels, agenda servi par
// memory_list, lecture « au » (as_of), chronologie (memory_timeline).
import { agendaOf, ownedBy, PgConfigProvider, PgRevisionSource, timelineOf } from '@kerno/bus';
import { uuidv7 } from '@kerno/core';
import { createOrg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Persister } from '../../apps/worker/src/persister.ts';
import { codeOf, type Harness, harness } from '../helpers/bus.ts';
import { freshDb } from '../helpers/db.ts';
import { callTool, startApp } from '../helpers/http.ts';

const NOW = new Date('2026-11-29T12:00:00Z');

describe('agenda et chronologie (fonctions pures)', () => {
  const t = (topic: string, meta: Record<string, unknown> | null, summary: string | null = null) => ({
    topic,
    summary,
    meta: meta as never,
  });

  it('reconnaît l’utilisateur dans meta.owner', () => {
    expect(ownedBy('Étienne', ['Etienne'])).toBe(true);
    expect(ownedBy('etienne@exemple.fr', ['Etienne'])).toBe(true);
    expect(ownedBy('Etienne Lescot', ['etienne'])).toBe(true);
    expect(ownedBy('@tom', ['Tom'])).toBe(true);
    expect(ownedBy('Tom', ['Etienne'])).toBe(false);
    expect(ownedBy(undefined, ['Etienne'])).toBe(false);
  });

  it('liste retards, rappels, validités et événements, ce qui me concerne d’abord', () => {
    const ag = agendaOf(
      [
        t('a/late', { type: 'task', status: 'todo', due: '2026-11-20', owner: 'Tom' }),
        t('a/mine', { type: 'task', status: 'doing', due: '2026-12-02', owner: 'Etienne' }),
        t('a/done', { type: 'task', status: 'done', due: '2026-11-01' }),
        t('a/far', { type: 'task', status: 'todo', due: '2027-01-15' }),
        t('a/remind', { type: 'note', status: 'active', remind_on: '2026-11-29' }),
        t('a/later', { type: 'note', status: 'active', remind_on: '2026-12-10' }),
        t('a/price', { type: 'note', status: 'active', valid_until: '2026-10-31' }),
        t('a/policy', { type: 'document', status: 'active', valid_until: '2026-12-03' }),
        t('a/meeting', { type: 'note', status: 'active', event_on: '2026-12-01' }),
        t('a/past', { type: 'note', status: 'active', event_on: '2026-11-01' }),
        t('a/archived', { type: 'task', status: 'cancelled', due: '2026-11-01' }),
        t('a/handled', { type: 'task', status: 'done', due: '2026-12-02', remind_on: '2026-11-28' }),
        t('a/plain', null),
      ],
      NOW,
      ['Etienne'],
    );
    expect(ag.map((x) => [x.topic, x.kind])).toEqual([
      ['a/mine', 'due_soon'],
      ['a/late', 'overdue'],
      ['a/remind', 'reminder'],
      ['a/price', 'validity_ended'],
      ['a/meeting', 'event_soon'],
      ['a/policy', 'validity_ends_soon'],
    ]);
    expect(ag[0]).toMatchObject({ mine: true, owner: 'Etienne', date: '2026-12-02', status: 'doing' });
  });

  it('ordonne les dates d’un projet et respecte les bornes', () => {
    const ev = timelineOf(
      [
        {
          ...t('p/decision', { type: 'decision', status: 'active', decided_at: '2026-10-01' }),
          updated_at: '2026-10-02T08:00:00Z',
        },
        {
          ...t('p/livraison', { type: 'task', status: 'todo', due: '2026-12-15', event_on: '2026-12-16' }),
          updated_at: '2026-11-20T08:00:00Z',
        },
      ],
      { from: '2026-10-02' },
    );
    expect(ev.map((x) => [x.date, x.kind, x.topic])).toEqual([
      ['2026-10-02', 'updated', 'p/decision'],
      ['2026-11-20', 'updated', 'p/livraison'],
      ['2026-12-15', 'due', 'p/livraison'],
      ['2026-12-16', 'event', 'p/livraison'],
    ]);
    expect(
      timelineOf([{ ...t('x', { decided_at: '2026-01-01' }), updated_at: null }], { include_updates: false }),
    ).toHaveLength(1);
  });
});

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
  const slug = `t-${id.slice(-10)}`;
  await createOrg(db.pool, {
    id,
    slug,
    mode: 'payg',
    overrides: { rps: 1_000_000, burst: 1_000_000, key_rps: 1_000_000, key_burst: 1_000_000 },
  });
  h.auth.addOrg(id, slug);
  return h.key({ id, slug });
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('le temps de bout en bout', () => {
  it('accepte les nouvelles dates dans meta et signale une validité passée', async () => {
    const { p, key } = await pgKey();
    const w = await h.bus.write(p, {
      topic: 'acme/tarifs',
      content: '# Tarifs fournisseur\n\n12 € le lot.',
      meta: { valid_until: day(-3), remind_on: day(0), event_on: day(2) },
    });
    expect(w.meta).toEqual({ valid_until: day(-3), remind_on: day(0), event_on: day(2) });
    expect(
      await codeOf(h.bus.write(p, { topic: 'acme/x', content: 'x', meta: { remind_on: 'demain' } })),
    ).toBe('INVALID_ARGUMENT');
    const r = await h.bus.read(p, { topic: 'acme/tarifs' });
    expect(r.validity_ended?.valid_until).toBe(day(-3));
    const mcp = await callTool(app.base, key, 'memory_read', { topic: 'acme/tarifs' });
    expect(mcp.isError).toBe(false);
    expect(mcp.content[0]!.text).toContain(`valid until ${day(-3)}`);
  });

  it('retire un rappel, une validité ou une date par MCP (null)', async () => {
    const { key } = await pgKey();
    const meta = { type: 'task', due: day(5), remind_on: day(0), valid_until: day(9), event_on: day(3) };
    await callTool(app.base, key, 'memory_write', { topic: 'acme/rappel', content: '# Relancer', meta });
    const w = await callTool(app.base, key, 'memory_write', {
      topic: 'acme/rappel',
      content: '# Relancé',
      meta: { status: 'done', remind_on: null, valid_until: null, event_on: null, source: null },
    });
    expect(w.isError).toBe(false);
    expect(w.structuredContent.meta).toEqual({ type: 'task', status: 'done', due: day(5) });
  });

  it('sert l’agenda dans memory_list, sans rien demander', async () => {
    const { p } = await pgKey();
    await h.bus.write(p, {
      topic: 'acme/livraison',
      content: '# Livrer la maquette',
      meta: { type: 'task', due: day(-1) },
    });
    await h.bus.write(p, { topic: 'acme/notes', content: '# Notes' });
    const l = await h.bus.list(p, {});
    expect(l.agenda?.items).toEqual([
      expect.objectContaining({ topic: 'acme/livraison', kind: 'overdue', summary: 'Livrer la maquette' }),
    ]);
    // pas d'agenda quand rien n'est daté, ni sur une liste filtrée
    expect((await h.bus.list(p, { type: 'task' })).agenda).toBeUndefined();
    await h.bus.write(p, { topic: 'acme/livraison', content: '# Livrée', meta: { status: 'done' } });
    expect((await h.bus.list(p, {})).agenda).toBeUndefined();
  });

  it('lit l’état en vigueur à une date passée (as_of)', async () => {
    const { p, key } = await pgKey();
    await h.bus.write(p, { topic: 'acme/decision', content: '# Hébergement chez OVH' });
    await sleep(30);
    const between = new Date().toISOString();
    await sleep(30);
    await h.bus.write(p, { topic: 'acme/decision', content: '# Hébergement chez Scaleway' });
    const then = await h.bus.read(p, { topic: 'acme/decision', as_of: between });
    expect(then.content).toBe('# Hébergement chez OVH');
    expect(then.version).toBeLessThan(then.current_version!);
    expect(then.as_of).toBe(between);
    const now = await h.bus.read(p, { topic: 'acme/decision', as_of: day(1) });
    expect(now.content).toBe('# Hébergement chez Scaleway');
    expect(await codeOf(h.bus.read(p, { topic: 'acme/decision', as_of: '2020-01-01' }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.read(p, { topic: 'acme/decision', as_of: 'hier' }))).toBe('INVALID_ARGUMENT');
    const mcp = await callTool(app.base, key, 'memory_read', { topic: 'acme/decision', as_of: between });
    expect(mcp.content[0]!.text).toContain('Hébergement chez OVH');
  });

  it('donne la chronologie d’un projet (memory_timeline)', async () => {
    const { p, key } = await pgKey();
    await h.bus.write(p, {
      topic: 'proj/decisions/stack',
      content: '# Stack',
      meta: { type: 'decision', decided_at: '2026-10-01' },
    });
    await h.bus.write(p, {
      topic: 'proj/jalons/beta',
      content: '# Bêta',
      meta: { type: 'task', due: '2026-12-15', owner: 'Tom' },
    });
    await h.bus.write(p, { topic: 'proj/old', content: '# Ancien', meta: { status: 'archived' } });
    await h.bus.write(p, { topic: 'other/x', content: '# Autre', meta: { decided_at: '2026-10-05' } });
    const r = await h.bus.timeline(p, { prefix: 'proj/*', include_updates: false });
    expect(r.events.map((x) => [x.date, x.kind, x.topic])).toEqual([
      ['2026-10-01', 'decided', 'proj/decisions/stack'],
      ['2026-12-15', 'due', 'proj/jalons/beta'],
    ]);
    const all = await h.bus.timeline(p, { prefix: 'proj/*', include_superseded: true });
    expect(all.events.some((x) => x.topic === 'proj/old' && !x.in_force)).toBe(true);
    expect(await codeOf(h.bus.timeline(p, { from: '1/10/2026' }))).toBe('INVALID_ARGUMENT');
    const mcp = await callTool(app.base, key, 'memory_timeline', { prefix: 'proj/*', from: '2026-12-01' });
    expect(mcp.isError).toBe(false);
    // Les mises à jour du jour (« updated ») tombent aussi après le 1er décembre selon la date du test.
    expect(
      mcp.structuredContent.events
        .filter((x: { kind: string }) => x.kind !== 'updated')
        .map((x: { topic: string }) => x.topic),
    ).toEqual(['proj/jalons/beta']);
    expect(mcp.content[0]!.text).toContain('2026-12-15 · due · proj/jalons/beta');
  });
});
