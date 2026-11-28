// M2-CA-06 (TTL de bout en bout), M2-CA-14 (persister, crash), M2-CA-16 (réhydratation),
// M2-CA-18c (roulement persistant, crash), audit chaîné.
import { createHash } from 'node:crypto';
import { OrgKeys, PgConfigProvider } from '@kerno/bus';
import { uuidv7 } from '@kerno/core';
import { createOrg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyAudit } from '../../apps/worker/src/audit.ts';
import { rehydrateOrg, StorageRoller, Sweeper } from '../../apps/worker/src/jobs.ts';
import { GROUP, Persister } from '../../apps/worker/src/persister.ts';
import { codeOf, type Harness, harness } from '../helpers/bus.ts';
import { freshDb } from '../helpers/db.ts';

const STRESS = process.env.KERNO_STRESS === '1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let db: Awaited<ReturnType<typeof freshDb>>;
let h: Harness;
let persister: Persister;

beforeAll(async () => {
  db = await freshDb();
  h = harness({ config: new PgConfigProvider(db.pool) });
  persister = new Persister({ redis: h.redis, pool: db.pool, role: 'kerno_worker', claimIdleMs: 30_000 });
});
afterAll(async () => {
  await h.close();
  await db.drop();
});

/** Org réelle (PostgreSQL) + clé de dev. */
async function pgOrg(mode: 'free' | 'payg' = 'payg') {
  const id = uuidv7();
  const slug = `p-${id.slice(-10)}`;
  await createOrg(db.pool, {
    id,
    slug,
    mode,
    overrides: {
      rps: 1_000_000,
      burst: 1_000_000,
      key_rps: 1_000_000,
      key_burst: 1_000_000,
      history_maxlen: 50,
    },
  });
  h.auth.addOrg(id, slug);
  const { p } = await h.key({ id, slug });
  return { id, slug, p };
}

/** Empreinte de l'état Valkey (topics vivants + journaux) comparée au miroir PostgreSQL. */
async function valkeyPrint(orgId: string) {
  const k = new OrgKeys(orgId);
  const out: string[] = [];
  for (const path of (await h.redis.zrange(k.idx, '0', '-1')).sort()) {
    const [v, c, ct] = await h.redis.hmget(k.t(path), 'v', 'c', 'ct');
    if (Number(v ?? 0) > 0) out.push(`T|${path}|${v}|${ct}|${c}`);
    for (const [id, f] of await h.redis.xrange(k.e(path), '-', '+')) {
      const m: Record<string, string> = {};
      for (let i = 0; i < f.length; i += 2) m[f[i]!] = f[i + 1]!;
      if (m.k === 'append') out.push(`E|${path}|${id}|${m.d}`);
    }
  }
  return createHash('sha256').update(out.sort().join('\n')).digest('hex');
}
async function pgPrint(orgId: string) {
  const t = await db.pool.query(
    'SELECT path, version, content_type, content FROM kerno.topics WHERE org_id = $1',
    [orgId],
  );
  // PostgreSQL conserve tout le journal (rétention) ; Valkey n'en garde que les history_maxlen (50) derniers.
  const e = await db.pool.query(
    `SELECT path, stream_id, entry FROM (
       SELECT *, row_number() OVER (PARTITION BY path ORDER BY split_part(stream_id, '-', 1)::bigint DESC,
                                    split_part(stream_id, '-', 2)::bigint DESC) AS rn
         FROM kerno.topic_events WHERE org_id = $1) x WHERE rn <= 50`,
    [orgId],
  );
  const out = [
    ...t.rows.map((r) => `T|${r.path}|${r.version}|${r.content_type}|${r.content}`),
    ...e.rows.map((r) => `E|${r.path}|${r.stream_id}|${r.entry}`),
  ];
  return createHash('sha256').update(out.sort().join('\n')).digest('hex');
}

describe('persister (M2-CA-14)', () => {
  const N = STRESS ? 10_000 : 2_000;
  it(`${N} mixed operations are mirrored; a crash mid-way loses and duplicates nothing`, async () => {
    const o = await pgOrg();
    const k = new OrgKeys(o.id);
    let n = 0;
    const run = async (count: number) => {
      for (let i = 0; i < count; i++, n++) {
        const t = `d/${n % 40}`;
        const r = n % 10;
        if (r < 5) await codeOf(h.bus.write(o.p, { topic: t, content: `c${n}` }));
        else if (r < 9) await codeOf(h.bus.append(o.p, { topic: `l/${n % 25}`, entry: `e${n}` }));
        else await codeOf(h.bus.delete(o.p, { topic: t }));
      }
    };
    await run(N / 2);
    // « Crash » : un consommateur lit un lot sans l'acquitter puis disparaît.
    await h.redis.xgroup('CREATE', k.ob, GROUP, '0', 'MKSTREAM').catch(() => {});
    await h.redis.xreadgroup('GROUP', GROUP, 'dead-pod', 'COUNT', 300, 'STREAMS', k.ob, '>');
    await run(N / 2);
    const t0 = Date.now();
    await persister.drain(o.id);
    // Le lot en souffrance est repris (XAUTOCLAIM) par un autre consommateur
    const rescuer = new Persister({
      redis: h.redis,
      pool: db.pool,
      role: 'kerno_worker',
      claimIdleMs: 0,
      consumer: 'rescuer',
    });
    await rescuer.drain(o.id);
    expect(Date.now() - t0).toBeLessThan(STRESS ? 10_000 : 5_000);
    expect(await pgPrint(o.id)).toBe(await valkeyPrint(o.id));
    const pend = (await h.redis.xpending(k.ob, GROUP)) as [number];
    expect(pend[0]).toBe(0);
    expect(await h.redis.xlen(k.ob)).toBe(0); // élagué (XTRIM MINID)
    // Rejouer des entrées déjà appliquées est sans effet (idempotence)
    const revs = (
      await db.pool.query('SELECT count(*)::int AS n FROM kerno.topic_revisions WHERE org_id = $1', [o.id])
    ).rows[0].n;
    const audits = (
      await db.pool.query('SELECT count(*)::int AS n FROM kerno.audit_log WHERE org_id = $1', [o.id])
    ).rows[0].n;
    expect(revs).toBeGreaterThan(0);
    expect(audits).toBeGreaterThanOrEqual(N * 0.9);
    expect(await verifyAudit(db.pool, o.id)).toBeNull();
    const floor = (
      await db.pool.query('SELECT max_version FROM kerno.org_seq_floor WHERE org_id = $1', [o.id])
    ).rows[0].max_version;
    expect(Number(floor)).toBe(Number(await h.redis.get(k.seq)));
  }, 180_000);

  it('replaying an already-applied batch creates no duplicate (topics, revisions, events, audit)', async () => {
    const o = await pgOrg();
    const k = new OrgKeys(o.id);
    await h.bus.write(o.p, { topic: 'a', content: '1' });
    await h.bus.append(o.p, { topic: 'a', entry: 'x' });
    // Copie l'outbox, applique, puis réinjecte les mêmes entrées (mêmes rid) et réapplique.
    const entries = await h.redis.xrange(k.ob, '-', '+');
    await persister.drain(o.id);
    const count = async () =>
      (
        await db.pool.query(
          `SELECT (SELECT count(*) FROM kerno.topic_revisions WHERE org_id = $1)::int AS r,
              (SELECT count(*) FROM kerno.topic_events WHERE org_id = $1)::int AS e,
              (SELECT count(*) FROM kerno.audit_log WHERE org_id = $1)::int AS a`,
          [o.id],
        )
      ).rows[0];
    const before = await count();
    for (const [, f] of entries) await h.redis.xadd(k.ob, '*', ...f);
    await persister.drain(o.id);
    expect(await count()).toEqual(before);
    expect(await verifyAudit(db.pool, o.id)).toBeNull();
  });

  it('audit chain detects tampering', async () => {
    const o = await pgOrg();
    await h.bus.write(o.p, { topic: 'a', content: '1' });
    await h.bus.write(o.p, { topic: 'a', content: '2' });
    await persister.drain(o.id);
    expect(await verifyAudit(db.pool, o.id)).toBeNull();
    await db.pool.query(`UPDATE kerno.audit_log SET resource = 'tampered' WHERE org_id = $1 AND seq = 1`, [
      o.id,
    ]);
    expect(await verifyAudit(db.pool, o.id)).toBe(1);
  });
});

describe('TTL end-to-end (M2-CA-06)', () => {
  it('expired topic is NOT_FOUND before the sweeper; sweeper removes keys, bytes, PG row', async () => {
    const o = await pgOrg();
    const k = new OrgKeys(o.id);
    const b0 = Number((await h.redis.hget(k.mst, 'b')) ?? 0);
    await h.bus.write(o.p, { topic: 'tmp', content: 'temporary', ttl_seconds: 1 });
    await persister.drain(o.id);
    expect(
      (await db.pool.query('SELECT count(*)::int AS n FROM kerno.topics WHERE org_id = $1', [o.id])).rows[0]
        .n,
    ).toBe(1);
    await sleep(1100);
    expect(await codeOf(h.bus.read(o.p, { topic: 'tmp' }))).toBe('NOT_FOUND');
    expect((await h.bus.list(o.p, {})).items).toHaveLength(0);
    const sweeper = new Sweeper(h.redis, (n, ks, a) => h.bus.run(n, ks, a));
    expect(await sweeper.tick()).toBeGreaterThanOrEqual(1);
    expect(await h.redis.exists(k.t('tmp'), k.e('tmp'))).toBe(0);
    expect(await h.redis.zscore(k.idx, 'tmp')).toBeNull();
    expect(Number(await h.redis.hget(k.mst, 'b'))).toBe(b0);
    const ob = await h.redis.xrange(k.ob, '-', '+');
    expect(ob.some(([, f]) => f[1] === 'expire')).toBe(true);
    await persister.drain(o.id);
    expect(
      (await db.pool.query('SELECT count(*)::int AS n FROM kerno.topics WHERE org_id = $1', [o.id])).rows[0]
        .n,
    ).toBe(0);
  });
});

describe('rehydration (M2-CA-16)', () => {
  it('after losing all org keys, rehydrate restores identical reads and bumps seq', async () => {
    const o = await pgOrg();
    const k = new OrgKeys(o.id);
    for (let i = 0; i < 30; i++)
      await h.bus.write(o.p, { topic: `r/${i % 10}`, content: `v${i}`, content_type: 'text/plain' });
    for (let i = 0; i < 20; i++) await h.bus.append(o.p, { topic: `r/${i % 5}`, entry: `e${i}` });
    await h.bus.append(o.p, { topic: 'logonly', entry: 'only' });
    await persister.drain(o.id);
    const reads = async () =>
      Promise.all(
        [...Array.from({ length: 10 }, (_, i) => `r/${i}`), 'logonly'].map(async (t) => {
          const r = await h.bus.read(o.p, { topic: t, limit: 100 });
          return {
            ...r,
            history: r.history.filter((x) => x.kind === 'append').map((x) => [x.id, x.data]),
            claim: null,
          };
        }),
      );
    const before = await reads();
    const bytesBefore = Number(await h.redis.hget(k.mst, 'b'));
    const oldSeq = Number(await h.redis.get(k.seq));
    // Perte de données : suppression de toutes les clés de l'org (équivalent FLUSHALL pour cette org)
    const all = await h.redis.keys(`kn:{${o.id}}:*`);
    await h.redis.del(...all);
    // Pendant la réhydratation, les écritures sont refusées
    await h.redis.set(k.ro, '1');
    await h.bus.pushConfig(o.id);
    expect(await codeOf(h.bus.write(o.p, { topic: 'x', content: 'x' }))).toBe('UNAVAILABLE');
    const res = await rehydrateOrg(h.redis, db.pool, o.id, { role: 'kerno_worker' });
    expect(await h.redis.exists(k.ro)).toBe(0);
    expect(res.seq).toBeGreaterThan(oldSeq + 1_000_000 - 1);
    expect(Number(await h.redis.get(k.seq))).toBe(res.seq);
    expect(await reads()).toEqual(before);
    expect(Number(await h.redis.hget(k.mst, 'b'))).toBe(bytesBefore);
    const w = await h.bus.write(o.p, { topic: 'r/0', content: 'after' });
    expect(w.version).toBeGreaterThan(oldSeq + 1_000_000);
  });
});

describe('storage roll persistence (M2-CA-18c)', () => {
  it('roll → usage_rollups, replay is a no-op, crash between roll and insert loses nothing', async () => {
    const o = await pgOrg();
    const k = new OrgKeys(o.id);
    const roller = new StorageRoller(h.redis, (n, ks, a) => h.bus.run(n, ks, a), db.pool, 'kerno_worker');
    await h.bus.write(o.p, { topic: 's', content: 'x'.repeat(1000) });
    await sleep(300);
    await roller.rollOrg(o.id, new Date('2026-11-25T14:16:00Z'));
    await roller.rollOrg(o.id, new Date('2026-11-25T14:17:00Z')); // même roll_id : sans effet
    const rows = await db.pool.query(
      `SELECT window_id, quantity, avg_bytes, peak_bytes FROM kerno.usage_rollups WHERE org_id = $1`,
      [o.id],
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].window_id).toBe('20261125T1415');
    expect(Number(rows.rows[0].avg_bytes)).toBeGreaterThan(0);
    expect(Number(rows.rows[0].peak_bytes)).toBe(1000);
    // Crash simulé : meter_roll effectué, insertion PostgreSQL jamais faite
    await sleep(100);
    await h.bus.run('meter_roll', [k.mst], ['20261125T1430']);
    expect(await h.redis.hexists(k.mst, 'pend:20261125T1430')).toBe(1);
    expect(await roller.persistPending(o.id)).toBe(1); // reprise au démarrage
    expect(await h.redis.hexists(k.mst, 'pend:20261125T1430')).toBe(0);
    const all = await db.pool.query(
      `SELECT window_id FROM kerno.usage_rollups WHERE org_id = $1 ORDER BY window_id`,
      [o.id],
    );
    expect(all.rows.map((r) => r.window_id)).toEqual(['20261125T1415', '20261125T1430']);
  });
});
