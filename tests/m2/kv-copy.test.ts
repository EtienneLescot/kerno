// Passage KV_BACKEND=postgres → valkey : copie fidèle des tables kerno.kv_* vers Valkey
// (mêmes valeurs, identifiants de flux, groupes, échéances ; clés échues ignorées).
import { copyPgKvToValkey, PgKv } from '@kerno/kv';
import { Redis } from 'iovalkey';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';

const url = process.env.VALKEY_URL;

describe.skipIf(!url)('copie kv PostgreSQL → Valkey', () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  let pg: PgKv;
  let v: Redis;
  const p = `kvcopy:${Date.now().toString(36)}:`;

  beforeAll(async () => {
    db = await freshDb();
    pg = new PgKv(db.pool);
    // Base Valkey dédiée (15) : la copie exige une cible vide.
    v = new Redis(`${url!.replace(/\/\d*$/, '')}/15`);
    await v.flushdb();
  });
  afterAll(async () => {
    await v.flushdb();
    v.disconnect();
    await db.drop();
  });

  it('copie chaînes, hashes, zsets, flux et groupes, avec les échéances', async () => {
    await pg.set(`${p}seq`, '42');
    await pg.set(`${p}ttl`, 'x', 'PX', 600_000);
    await pg.set(`${p}gone`, 'y', 'PX', 1);
    await pg.hset(`${p}h`, { v: 3, c: 'contenu é', ub: 'etienne' });
    await pg.zadd(`${p}z`, 1, 'a', 2.5, 'b');
    await pg.xadd(`${p}x`, '*', 'k', 'append', 'd', 'un');
    const id2 = await pg.xadd(`${p}x`, '*', 'k', 'append', 'd', 'deux');
    await pg.xgroup('CREATE', `${p}x`, 'persist', '0', 'MKSTREAM');
    const gone = await pg.xadd(`${p}empty`, '*', 'd', 'z');
    await pg.xdel(`${p}empty`, gone);
    // Flux jamais alimenté, créé par son groupe (cas de la prod au 01/12) : dernier id 0-0.
    await pg.xgroup('CREATE', `${p}fresh`, 'persist', '0', 'MKSTREAM');
    await new Promise((r) => setTimeout(r, 5));

    const rep = await copyPgKvToValkey(db.pool, v);
    expect(rep.skippedExpired).toBeGreaterThanOrEqual(1);
    expect(rep.entries).toBe(2);
    expect(rep.groups).toBe(2);

    expect(await v.get(`${p}seq`)).toBe('42');
    expect(await v.get(`${p}gone`)).toBeNull();
    const ttl = await v.pttl(`${p}ttl`);
    expect(ttl).toBeGreaterThan(500_000);
    expect(await v.hgetall(`${p}h`)).toEqual({ v: '3', c: 'contenu é', ub: 'etienne' });
    expect(await v.zrange(`${p}z`, '0', '-1', 'WITHSCORES')).toEqual(['a', '1', 'b', '2.5']);
    const xs = await v.xrange(`${p}x`, '-', '+');
    expect(xs.map((e) => e[1])).toEqual([
      ['k', 'append', 'd', 'un'],
      ['k', 'append', 'd', 'deux'],
    ]);
    expect(xs[1]![0]).toBe(id2);
    const groups = (await v.xinfo('GROUPS', `${p}x`)) as unknown[][];
    expect(groups).toHaveLength(1);
    expect(await v.xlen(`${p}fresh`)).toBe(0);
    expect((await v.xinfo('GROUPS', `${p}fresh`)) as unknown[]).toHaveLength(1);
    // Flux vidé : son dernier identifiant est conservé, un nouvel ajout le dépasse.
    expect(await v.xlen(`${p}empty`)).toBe(0);
    const next = await v.xadd(`${p}empty`, '*', 'd', 'n');
    const [am, as] = next!.split('-').map(BigInt) as [bigint, bigint];
    const [bm, bs] = gone.split('-').map(BigInt) as [bigint, bigint];
    expect(am > bm || (am === bm && as > bs)).toBe(true);
  });

  it('refuse une cible non vide', async () => {
    await expect(copyPgKvToValkey(db.pool, v)).rejects.toThrow(/déjà des clés/);
  });
});
