// M2-CA-18g : export jsonl/zip, réimport, gratuité, politique (statuts, plafond, jetons, concurrence).
import { createHash } from 'node:crypto';
import { OrgKeys } from '@kerno/bus';
import { monthId } from '@kerno/core';
import { acquireExportSlot, exportJsonl } from '@kerno/export';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import yauzl from 'yauzl';
import { harness } from '../helpers/bus.ts';
import { callTool, startApp } from '../helpers/http.ts';

const h = harness();
let app: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => {
  app = await startApp(h);
});
afterAll(async () => {
  await app.close();
  await h.close();
});

async function seed(key: string) {
  const { p } = { p: await h.auth.authenticate(key) };
  await h.bus.write(p, { topic: 'doc/spec/01-intro', content: '# Intro\nété ✓' });
  await h.bus.write(p, {
    topic: 'doc/spec/02-data',
    content: '{"a":[1,2]}',
    content_type: 'application/json',
  });
  await h.bus.write(p, { topic: 'doc/raw', content: 'plain text', content_type: 'text/plain' });
  for (const e of ['one', 'two', 'three']) await h.bus.append(p, { topic: 'doc/spec/01-intro', entry: e });
  await h.bus.append(p, { topic: 'logs/run', entry: 'log only' });
  return p;
}

const get = (url: string, key?: string) =>
  fetch(url, { headers: key ? { authorization: `Bearer ${key}` } : {} });

async function snapshot(key: string) {
  const p = await h.auth.authenticate(key);
  const out: Record<string, unknown> = {};
  for (const t of ['doc/spec/01-intro', 'doc/spec/02-data', 'doc/raw', 'logs/run']) {
    const r = await h.bus.read(p, { topic: t, limit: 100 });
    out[t] = {
      content: r.content,
      content_type: r.content_type,
      appends: r.history
        .filter((x) => x.kind === 'append')
        .map((x) => x.data)
        .reverse(),
    };
  }
  return out;
}

describe('export roundtrip (M2-CA-18g)', () => {
  it('jsonl conforms to kerno-export/1, end sha256 is correct, and re-import reproduces contents', async () => {
    const src = h.org({}, 'exp-src');
    const { key } = await h.key(src);
    await seed(key);
    const k = new OrgKeys(src.id);
    const opsBefore = await h.redis.get(k.opsMonth(monthId(new Date())));
    const res = await get(`${app.base}/v1/export?format=jsonl`, key);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-ndjson');
    expect(res.headers.get('content-disposition')).toMatch(
      /attachment; filename="kerno-exp-src-\d{4}-\d\d-\d\d\.jsonl"/,
    );
    const body = await res.text();
    const lines = body.trimEnd().split('\n');
    const recs = lines.map((l) => JSON.parse(l));
    expect(recs[0]).toMatchObject({
      type: 'manifest',
      format: 'kerno-export/1',
      org: 'exp-src',
      prefix: '*',
      snapshot: 'per-topic',
    });
    const end = recs.at(-1);
    expect(end.type).toBe('end');
    expect(end.sha256).toBe(
      createHash('sha256')
        .update(
          lines
            .slice(0, -1)
            .map((l) => `${l}\n`)
            .join(''),
        )
        .digest('hex'),
    );
    expect(end.topics).toBe(3);
    expect(end.events).toBe(3 + 3 + 1); // 3 événements write + 3 appends (intro) + 1 append (logs/run)
    for (const r of recs.filter((x) => x.type === 'topic')) {
      expect(Object.keys(r).sort()).toEqual([
        'content',
        'content_type',
        'created_at',
        'expires_at',
        'path',
        'type',
        'updated_at',
        'updated_by',
        'version',
      ]);
    }
    // Export gratuit : aucun compteur incrémenté
    expect(await h.redis.get(k.opsMonth(monthId(new Date())))).toBe(opsBefore);

    const dst = h.org({}, 'exp-dst');
    const { key: dkey } = await h.key(dst);
    const imp = await fetch(`${app.base}/v1/import?mode=create_only`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dkey}`, 'content-type': 'application/x-ndjson' },
      body,
    });
    const rep = (await imp.json()) as Record<string, unknown>;
    expect(rep).toEqual({
      topics_created: 3,
      topics_updated: 0,
      topics_skipped: 0,
      events_imported: 4,
      errors: [],
    });
    // Import compté comme écritures (1 par ligne topic/event importée)
    expect(Number(await h.redis.get(new OrgKeys(dst.id).opsMonth(monthId(new Date()))))).toBe(7);
    expect(await snapshot(dkey)).toEqual(await snapshot(key));
    // Ré-import en create_only : tout est ignoré ; en overwrite : mis à jour
    const again = await fetch(`${app.base}/v1/import`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dkey}` },
      body,
    });
    expect(((await again.json()) as { topics_skipped: number }).topics_skipped).toBe(3);
    const over = await fetch(`${app.base}/v1/import?mode=overwrite`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dkey}` },
      body,
    });
    expect(((await over.json()) as { topics_updated: number }).topics_updated).toBe(3);
    // Empreinte altérée → signalée
    const tampered = body.replace('plain text', 'PLAIN TEXT');
    const bad = await fetch(`${app.base}/v1/import?mode=overwrite`, {
      method: 'POST',
      headers: { authorization: `Bearer ${dkey}` },
      body: tampered,
    });
    expect(((await bad.json()) as { errors: { code: string }[] }).errors.map((e) => e.code)).toContain(
      'CHECKSUM_MISMATCH',
    );
  });

  it('zip contains manifest, topic files by content type, meta and event logs', async () => {
    const src = h.org({}, 'exp-zip');
    const { key } = await h.key(src);
    await seed(key);
    const res = await get(`${app.base}/v1/export?format=zip&prefix=doc/*`, key);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    const buf = Buffer.from(await res.arrayBuffer());
    const files = await new Promise<Map<string, string>>((resolve, reject) => {
      const m = new Map<string, string>();
      yauzl.fromBuffer(buf, { lazyEntries: true }, (err, zip) => {
        if (err || !zip) return reject(err);
        zip.readEntry();
        zip.on('entry', (e: yauzl.Entry) => {
          zip.openReadStream(e, (er, s) => {
            if (er || !s) return reject(er);
            const chunks: Buffer[] = [];
            s.on('data', (c: Buffer) => chunks.push(c));
            s.on('end', () => {
              m.set(e.fileName, Buffer.concat(chunks).toString('utf8'));
              zip.readEntry();
            });
          });
        });
        zip.on('end', () => resolve(m));
      });
    });
    const root = [...files.keys()][0]!.split('/')[0]!;
    expect(root).toMatch(/^kerno-exp-zip-\d{4}-\d\d-\d\d$/);
    expect(files.get(`${root}/topics/doc/spec/01-intro.md`)).toBe('# Intro\nété ✓');
    expect(files.get(`${root}/topics/doc/spec/02-data.json`)).toBe('{"a":[1,2]}');
    expect(files.get(`${root}/topics/doc/raw.txt`)).toBe('plain text');
    expect(JSON.parse(files.get(`${root}/topics/doc/raw.meta.json`)!)).toMatchObject({
      path: 'doc/raw',
      content_type: 'text/plain',
    });
    const ev = files
      .get(`${root}/events/doc/spec/01-intro.jsonl`)!
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(ev.filter((e) => e.kind === 'append').map((e) => e.data)).toEqual(['one', 'two', 'three']);
    expect(JSON.parse(files.get(`${root}/manifest.json`)!)).toMatchObject({
      format: 'kerno-export/1',
      topics: 3,
      prefix: 'doc/*',
    });
    expect(files.has(`${root}/topics/logs/run.md`)).toBe(false);
  });
});

describe('export policy (M2-CA-18g)', () => {
  it('allowed when suspended and when the spend cap is reached; refused when deleting', async () => {
    const org = h.org({}, 'exp-susp');
    const { key, p } = await h.key(org);
    await h.bus.write(p, { topic: 'a', content: 'x' });
    await h.redis.hset(new OrgKeys(org.id).cfg, 'st', 'suspended');
    expect((await get(`${app.base}/v1/topics/a`, key)).status).toBe(403);
    expect((await get(`${app.base}/v1/export`, key)).status).toBe(200);
    await h.redis.set(new OrgKeys(org.id).capx, 'cap');
    expect((await get(`${app.base}/v1/export`, key)).status).toBe(200);
    await h.redis.hset(new OrgKeys(org.id).cfg, 'st', 'deleting');
    expect((await get(`${app.base}/v1/export`, key)).status).toBe(403);
  });

  it('memory_export returns a single-use download URL; tokens expire after 15 min', async () => {
    const org = h.org({}, 'exp-tok');
    const { key, p } = await h.key(org);
    await h.bus.write(p, { topic: 'a', content: 'x' });
    const r = await callTool(app.base, key, 'memory_export', { prefix: '*', format: 'jsonl' });
    expect(r.isError).toBe(false);
    expect(r.structuredContent.estimated_topics).toBe(1);
    const path = new URL(r.structuredContent.download_url).pathname;
    const first = await get(`${app.base}${path}`);
    expect(first.status).toBe(200);
    expect((await first.text()).split('\n')[0]).toContain('kerno-export/1');
    expect((await get(`${app.base}${path}`)).status).toBe(404); // usage unique
    const token = path.split('/').pop()!;
    expect(() => app.tokens.verify(token, Date.now() + 14 * 60_000)).not.toThrow();
    expect(() => app.tokens.verify(token, Date.now() + 16 * 60_000)).toThrow(/expired/);
    expect(() => app.tokens.verify(`${token.slice(0, -2)}xx`)).toThrow();
    // Clé révoquée entre-temps : le jeton est invalidé
    const r2 = await callTool(app.base, key, 'memory_export', {});
    h.auth.revoke(p.keyId);
    expect((await get(`${app.base}${new URL(r2.structuredContent.download_url).pathname}`)).status).toBe(401);
  });

  it('a second concurrent export is refused; 12 per hour', async () => {
    const org = h.org({}, 'exp-conc');
    const { p } = await h.key(org);
    const release = await acquireExportSlot(h.bus, org.id);
    const e = await acquireExportSlot(h.bus, org.id).catch((x) => x);
    expect(e.code).toBe('RATE_LIMITED');
    expect(e.details.scope).toBe('export_concurrency');
    await release();
    for (let i = 1; i < 12; i++) await (await acquireExportSlot(h.bus, org.id))();
    const e2 = await acquireExportSlot(h.bus, org.id).catch((x) => x);
    expect(e2.details.scope).toBe('export_hourly');
    // Le générateur lui-même ne compte rien
    for await (const _ of exportJsonl(h.bus, p, {})) void _;
  });
});
