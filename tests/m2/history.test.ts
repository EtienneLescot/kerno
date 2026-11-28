// Historique des versions et diff (memory_history, memory_diff, memory_read version=N) : de quoi
// montrer à un humain ce que Kerno sait, ce qui a changé et qui l'a écrit, puis corriger.
import { randomBytes } from 'node:crypto';
import {
  diffLines,
  PgConfigProvider,
  PgRevisionSource,
  searchFold,
  searchSnippet,
  splitLines,
  topicSummary,
  unifiedDiff,
} from '@kerno/bus';
import { uuidv7 } from '@kerno/core';
import { createOrg } from '@kerno/db';
import { PROMPTS, SHOW_METHOD, TOOLS } from '@kerno/mcp';
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Persister } from '../../apps/worker/src/persister.ts';
import { codeOf, type Harness, harness } from '../helpers/bus.ts';
import { freshDb } from '../helpers/db.ts';
import { callTool, rpc, startApp } from '../helpers/http.ts';

describe('diff par lignes', () => {
  const apply = (ops: ReturnType<typeof diffLines>) => ({
    a: ops.filter((o) => o.t !== '+').map((o) => o.line),
    b: ops.filter((o) => o.t !== '-').map((o) => o.line),
  });

  it('reconstruit exactement les deux côtés (propriété)', () => {
    const lines = fc.array(fc.constantFrom('a', 'b', 'c', 'd', ''), { maxLength: 40 });
    fc.assert(
      fc.property(lines, lines, (a, b) => {
        const ops = diffLines(a, b);
        expect(apply(ops)).toEqual({ a, b });
      }),
      { numRuns: 300 },
    );
  });

  it('est minimal sur un cas simple et produit un diff unifié standard', () => {
    const d = unifiedDiff('un\ndeux\ntrois\n', 'un\n2\ntrois\nquatre\n', {
      fromLabel: 'x@v1',
      toLabel: 'x@v2',
    });
    expect(d.added).toBe(2);
    expect(d.removed).toBe(1);
    expect(d.unified).toBe('--- x@v1\n+++ x@v2\n@@ -1,3 +1,4 @@\n un\n-deux\n+2\n trois\n+quatre\n');
    expect(unifiedDiff('a\n', 'a\n', { fromLabel: 'a', toLabel: 'b' }).unified).toBe('');
    expect(unifiedDiff('', 'a\nb', { fromLabel: 'a', toLabel: 'b' }).unified).toBe(
      '--- a\n+++ b\n@@ -0,0 +1,2 @@\n+a\n+b\n',
    );
    expect(splitLines('a\n\nb\n')).toEqual(['a', '', 'b']);
  });

  it('sépare les blocs éloignés et respecte le contexte', () => {
    const a = Array.from({ length: 30 }, (_, i) => `l${i}`);
    const b = [...a];
    b[2] = 'X';
    b[25] = 'Y';
    const d = unifiedDiff(`${a.join('\n')}\n`, `${b.join('\n')}\n`, {
      fromLabel: 'a',
      toLabel: 'b',
      context: 1,
    });
    expect(d.hunks).toBe(2);
    expect(d.unified).toContain('@@ -2,3 +2,3 @@\n l1\n-l2\n+X\n l3\n');
  });

  it('reste borné sur un gros contenu entièrement différent', () => {
    const a = Array.from({ length: 20_000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 20_000 }, (_, i) => `b${i}`).join('\n');
    const t = Date.now();
    const d = unifiedDiff(a, b, { fromLabel: 'a', toLabel: 'b', maxBytes: 10_000 });
    expect(Date.now() - t).toBeLessThan(5_000);
    expect(d.added).toBe(20_000);
    expect(d.removed).toBe(20_000);
    expect(d.truncated).toBe(true);
  });
});

let db: Awaited<ReturnType<typeof freshDb>>;
let h: Harness;
let persister: Persister;
let app: Awaited<ReturnType<typeof startApp>>;

let durable: PgRevisionSource;
beforeAll(async () => {
  db = await freshDb();
  durable = new PgRevisionSource(db.pool, 'kerno_bus');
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

async function pgOrg() {
  const id = uuidv7();
  const slug = `h-${id.slice(-10)}`;
  await createOrg(db.pool, {
    id,
    slug,
    mode: 'payg',
    overrides: { rps: 1_000_000, burst: 1_000_000, key_rps: 1_000_000, key_burst: 1_000_000 },
  });
  h.auth.addOrg(id, slug);
  const org = { id, slug };
  const named = async (name: string) => {
    const k = await h.key(org);
    await db.pool.query(
      `INSERT INTO kerno.api_keys (org_id, key_id, environment, secret_hash, pepper_version, name)
       VALUES ($1, $2, 'test', $3, 1, $4)`,
      [id, k.p.keyId, randomBytes(32), name],
    );
    return k;
  };
  return { org, named };
}

describe('memory_history / memory_diff / memory_read version', () => {
  it('liste les versions avec auteur nommé, montre les écarts et relit une version passée', async () => {
    const { named } = await pgOrg();
    const claude = await named('Connecteur Claude');
    const codex = await named('Codex');
    const w1 = await h.bus.write(claude.p, {
      topic: 'maison/travaux',
      content: 'Toiture : devis A\nCuisine : à faire\n',
    });
    const w2 = await h.bus.write(codex.p, {
      topic: 'maison/travaux',
      content: 'Toiture : devis B retenu\nCuisine : à faire\n',
      expected_version: w1.version,
    });

    const hist = await callTool(app.base, claude.key, 'memory_history', { topic: 'maison/travaux' });
    expect(hist.isError).toBe(false);
    const s = hist.structuredContent;
    expect(s.current_version).toBe(w2.version);
    expect(s.revisions.map((r: { version: number }) => r.version)).toEqual([w2.version, w1.version]);
    expect(s.revisions[0]).toMatchObject({ current: true, previous_version: w1.version });
    expect(s.revisions[0].written_by.name).toBe('Codex');
    expect(s.revisions[1].written_by.name).toBe('Connecteur Claude');
    // Clés sans propriétaire : l'outil seul, sans le préfixe « Connecteur ».
    expect(s.revisions[0].written_by).toMatchObject({ label: 'Codex', tool: 'Codex' });
    expect(s.revisions[1].written_by).toMatchObject({ label: 'Claude', tool: 'Claude' });
    expect(s.revisions[1].previous_version).toBe(0);
    expect(s.flags.map((f: { code: string }) => f.code)).toContain('concurrent_writers');
    expect(s.flags.map((f: { code: string }) => f.code)).not.toContain('history_truncated');
    expect(s.retention_days).toBeGreaterThan(0);
    expect(hist.content[0]!.text).toContain('| v');
    expect(hist.content[0]!.text).toContain('| Codex |');
    expect(hist.content[0]!.text).toContain('| Claude |');

    const d = await callTool(app.base, claude.key, 'memory_diff', { topic: 'maison/travaux' });
    expect(d.isError).toBe(false);
    expect(d.structuredContent).toMatchObject({
      from_version: w1.version,
      to_version: w2.version,
      added_lines: 1,
      removed_lines: 1,
      identical: false,
    });
    expect(d.structuredContent.unified).toContain('-Toiture : devis A\n+Toiture : devis B retenu\n');
    expect(d.content[0]!.text).toContain('```diff');
    expect(d.content[0]!.text).toContain(', Claude) → v');

    const created = await callTool(app.base, claude.key, 'memory_diff', {
      topic: 'maison/travaux',
      from_version: 0,
    });
    expect(created.structuredContent.added_lines).toBe(2);
    expect(created.structuredContent.from).toBeNull();

    const old = await callTool(app.base, claude.key, 'memory_read', {
      topic: 'maison/travaux',
      version: w1.version,
    });
    expect(old.isError).toBe(false);
    expect(old.structuredContent).toMatchObject({
      version: w1.version,
      current_version: w2.version,
      content: 'Toiture : devis A\nCuisine : à faire\n',
    });
    expect(old.structuredContent.updated_by.name).toBe('Connecteur Claude');
    expect(old.content[0]!.text).toContain(`current is ${w2.version}`);
    expect(old.content[0]!.text).toContain(' by Claude');

    // Restauration : contenu de v1 réécrit avec expected_version = version courante.
    const back = await h.bus.write(claude.p, {
      topic: 'maison/travaux',
      content: old.structuredContent.content,
      expected_version: w2.version,
    });
    const after = await callTool(app.base, claude.key, 'memory_diff', {
      topic: 'maison/travaux',
      from_version: w1.version,
    });
    expect(after.structuredContent).toMatchObject({ to_version: back.version, identical: true });
  });

  it('signale le journal plus récent que l’état, la réservation et la rétention dépassée ; pagine', async () => {
    const { named } = await pgOrg();
    const k = await named('Claude Code');
    let v = 0;
    for (let i = 1; i <= 5; i++)
      v = (
        await h.bus.write(k.p, {
          topic: 'p/status',
          content: `étape ${i}\n`,
          ...(v ? { expected_version: v } : {}),
        })
      ).version;
    await h.bus.append(k.p, { topic: 'p/status', entry: 'étape 6 commencée' });
    await h.bus.claim(k.p, { topic: 'p/status', ttl_seconds: 60 });
    const page1 = await h.bus.history(k.p, { topic: 'p/status', limit: 2 });
    expect(page1.revisions).toHaveLength(2);
    expect(page1.next_before_version).toBe(page1.revisions[1]!.version);
    const codes = page1.flags.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['log_newer_than_state', 'claimed']));
    expect(codes).not.toContain('concurrent_writers');
    expect(page1.log.entries_since_last_write).toBe(1);
    const page2 = await h.bus.history(k.p, {
      topic: 'p/status',
      limit: 10,
      before_version: page1.next_before_version!,
    });
    expect(page2.revisions).toHaveLength(3);
    expect(page2.next_before_version).toBeNull();

    // Révision la plus ancienne purgée (rétention) : l'historique le dit.
    const first = page2.revisions[2]!.version;
    await db.pool.query('DELETE FROM kerno.topic_revisions WHERE version = $1', [first]);
    const trunc = await h.bus.history(k.p, { topic: 'p/status', limit: 10 });
    expect(trunc.flags.map((f) => f.code)).toContain('history_truncated');
    expect(await codeOf(h.bus.read(k.p, { topic: 'p/status', version: first }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.diff(k.p, { topic: 'p/status', from_version: first }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.read(k.p, { topic: 'p/status', version: v + 100 }))).toBe('NOT_FOUND');
  });

  it('respecte les droits : pas de lecture, pas d’historique', async () => {
    const { org, named } = await pgOrg();
    const owner = await named('Claude');
    await h.bus.write(owner.p, { topic: 'secret/a', content: 'x' });
    const other = await h.key(org, [{ pattern: 'public/*', perms: 1 }]);
    expect(await codeOf(h.bus.history(other.p, { topic: 'secret/a' }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.diff(other.p, { topic: 'secret/a' }))).toBe('NOT_FOUND');
  });

  it('REST : /v1/history, /v1/diff (text/x-diff) et ?version=', async () => {
    const { named } = await pgOrg();
    const k = await named('Script');
    const a = await h.bus.write(k.p, { topic: 'r/x', content: 'a\n' });
    const b = await h.bus.write(k.p, { topic: 'r/x', content: 'b\n', expected_version: a.version });
    const H = { authorization: `Bearer ${k.key}` };
    const hist = (await (await fetch(`${app.base}/v1/history/r/x`, { headers: H })).json()) as {
      revisions: unknown[];
    };
    expect(hist.revisions).toHaveLength(2);
    const diff = await fetch(`${app.base}/v1/diff/r/x`, { headers: { ...H, accept: 'text/x-diff' } });
    expect(await diff.text()).toContain('-a\n+b\n');
    const old = await fetch(`${app.base}/v1/topics/r/x?version=${a.version}`, { headers: H });
    expect(old.headers.get('etag')).toBe(`"v${b.version}"`);
    expect(((await old.json()) as { content: string }).content).toBe('a\n');
  });
});

describe('méthode de visualisation (prompts MCP)', () => {
  it('prompts/list et prompts/get servent la méthode, qui ne cite que des outils existants', async () => {
    const { named } = await pgOrg();
    const k = await named('Claude');
    const init = await rpc(app.base, k.key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init.json.result.capabilities.prompts).toEqual({ listChanged: false });
    expect(init.json.result.instructions).toContain('memory_diff');
    const list = await rpc(app.base, k.key, { jsonrpc: '2.0', id: 2, method: 'prompts/list' });
    expect(list.json.result.prompts.map((x: { name: string }) => x.name)).toEqual(PROMPTS.map((x) => x.name));
    const got = await rpc(app.base, k.key, {
      jsonrpc: '2.0',
      id: 3,
      method: 'prompts/get',
      params: { name: 'kerno-history', arguments: { topic: 'acme/decisions' } },
    });
    const text = got.json.result.messages[0].content.text as string;
    expect(text).toContain('acme/decisions');
    expect(text).toContain(SHOW_METHOD);
    const missing = await rpc(app.base, k.key, {
      jsonrpc: '2.0',
      id: 4,
      method: 'prompts/get',
      params: { name: 'kerno-history', arguments: {} },
    });
    expect(missing.json.error.code).toBe(-32602);
    const names = new Set(TOOLS.map((t) => t.name as string));
    for (const n of new Set(SHOW_METHOD.match(/\bmemory_[a-z_]+/g))) expect(names.has(n), n).toBe(true);
  });
});

describe('résumés et extraits', () => {
  it('résume par la première ligne utile', () => {
    expect(topicSummary('# Travaux maison\n\nToiture…', 'text/markdown')).toBe('Travaux maison');
    expect(topicSummary('---\ntags: x\n---\n\n- **Décision** : devis B', 'text/markdown')).toBe(
      'Décision : devis B',
    );
    expect(topicSummary('{"title":"Plan","x":1}', 'application/json')).toBe('Plan');
    expect(topicSummary('', 'text/plain')).toBeNull();
    expect(topicSummary('a'.repeat(500), 'text/plain')).toHaveLength(160);
  });

  it('replie les accents comme kerno.search_fold et trouve l’extrait', async () => {
    const s = 'Écrit À Noël : œuvre, garçon, ÇA';
    const r = await db.pool.query<{ f: string }>('SELECT kerno.search_fold($1) AS f', [s]);
    expect(r.rows[0]!.f).toBe(searchFold(s));
    expect(searchFold(s)).toHaveLength(s.length);
    const sn = searchSnippet(
      `${'x '.repeat(200)}La toiture sera refaite en mars.${' y'.repeat(200)}`,
      'toitures',
      60,
    );
    expect(sn).toContain('toiture sera refaite');
    expect(sn!.startsWith('…')).toBe(true);
    expect(searchSnippet('rien', 'toiture')).toBeNull();
  });
});

describe('memory_search, résumé du listing, journal complet', () => {
  it('trouve par le contenu (racines FR, accents), classe, filtre par motif et par droits', async () => {
    const { org, named } = await pgOrg();
    const k = await named('Connecteur Claude');
    await h.bus.write(k.p, {
      topic: 'maison/travaux',
      content: '# Travaux\n\nLes décisions sur la toiture : devis B retenu.\n',
    });
    await h.bus.write(k.p, { topic: 'maison/budget', content: 'Budget global 2027, hors toiture.\n' });
    await h.bus.write(k.p, { topic: 'boulot/notes', content: 'Réunion sur la décision de lancement.\n' });
    await h.bus.write(k.p, { topic: 'secret/x', content: 'toiture confidentielle\n' });

    const r = await callTool(app.base, k.key, 'memory_search', { query: 'decision toiture' });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.results.map((x: { topic: string }) => x.topic)).toEqual(['maison/travaux']);
    const hit = r.structuredContent.results[0];
    expect(hit.summary).toBe('Travaux');
    expect(hit.snippet).toContain('décisions sur la toiture');
    expect(hit.updated_by.name).toBe('Connecteur Claude');
    expect(r.content[0]!.text).toContain('maison/travaux');

    const all = await h.bus.search(k.p, { query: 'toiture' });
    expect(all.results.map((x) => x.topic).sort()).toEqual(['maison/budget', 'maison/travaux', 'secret/x']);
    const scoped = await h.bus.search(k.p, { query: 'toiture', prefix: 'maison/*' });
    expect(scoped.results.map((x) => x.topic).sort()).toEqual(['maison/budget', 'maison/travaux']);
    const path = await h.bus.search(k.p, { query: 'budget' });
    expect(path.results[0]!.topic).toBe('maison/budget');
    expect((await h.bus.search(k.p, { query: 'lancement -decision' })).results).toHaveLength(0);

    const limited = await h.key(org, [{ pattern: 'maison/*', perms: 1 }]);
    const seen = await h.bus.search(limited.p, { query: 'toiture' });
    expect(seen.results.map((x) => x.topic)).not.toContain('secret/x');

    const rest = await fetch(`${app.base}/v1/search?q=${encodeURIComponent('toiture')}&prefix=maison/*`, {
      headers: { authorization: `Bearer ${k.key}` },
    });
    expect(((await rest.json()) as { results: unknown[] }).results).toHaveLength(2);
    expect(await codeOf(h.bus.search(k.p, { query: '   ' }))).toBe('INVALID_ARGUMENT');
  });

  it('memory_list donne le résumé et le dernier auteur', async () => {
    const { named } = await pgOrg();
    const k = await named('Codex');
    await h.bus.write(k.p, { topic: 'p/status', content: '## Statut : en recette\n\nDétails…' });
    const l = await callTool(app.base, k.key, 'memory_list', { prefix: 'p/*' });
    expect(l.structuredContent.items[0]).toMatchObject({
      topic: 'p/status',
      summary: 'Statut : en recette',
      updated_by: { type: 'api_key', name: 'Codex' },
    });
  });

  it('le journal se lit en entier au-delà du stockage chaud (history_before)', async () => {
    const { named } = await pgOrg();
    const k = await named('Script');
    for (let i = 1; i <= 8; i++) await h.bus.append(k.p, { topic: 'j/log', entry: `entrée ${i}` });
    // Le stockage chaud ne garde plus que les 3 dernières entrées (comme après un rognage).
    const hot = await h.bus.read(k.p, { topic: 'j/log', limit: 50 });
    const ids = hot.history.map((x) => x.id);
    const { OrgKeys } = await import('@kerno/bus');
    const ok = new OrgKeys(k.p.orgId);
    await h.redis.xtrim(ok.e('j/log'), 'MINID', ids[2]!);
    const first = await callTool(app.base, k.key, 'memory_read', { topic: 'j/log', limit: 3 });
    expect(first.structuredContent.history.map((x: { data: string }) => x.data)).toEqual([
      'entrée 8',
      'entrée 7',
      'entrée 6',
    ]);
    const next = first.structuredContent.history_next_before;
    expect(next).toBe(ids[2]);
    const older = await callTool(app.base, k.key, 'memory_read', {
      topic: 'j/log',
      limit: 10,
      history_before: next,
    });
    expect(older.structuredContent.history.map((x: { data: string }) => x.data)).toEqual([
      'entrée 5',
      'entrée 4',
      'entrée 3',
      'entrée 2',
      'entrée 1',
    ]);
    expect(older.structuredContent.history_next_before).toBeNull();
    const ev = await h.bus.events(k.p, { topic: 'j/log', limit: 4 });
    expect(ev.items).toHaveLength(4);
    const ev2 = await h.bus.events(k.p, { topic: 'j/log', limit: 10, before: ev.next_before! });
    expect(ev2.items.map((x) => x.data)).toEqual(['entrée 4', 'entrée 3', 'entrée 2', 'entrée 1']);
  });
});
