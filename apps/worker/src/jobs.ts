/**
 * Tâches du worker : balayeur d'expiration, roulement du stockage (15 min), réhydratation.
 */
import { EXP_ORGS, OrgKeys, type ScriptRun } from '@kerno/bus';
import { rollId } from '@kerno/core';
import { type pg, withOrg } from '@kerno/db';
import type { Redis } from 'iovalkey';

type Run = ScriptRun;

/** Balayeur (SPEC §2.5) : retire les topics échus des orgs inscrites dans kn:exp:orgs. */
export class Sweeper {
  constructor(
    private readonly redis: Redis,
    private readonly run: Run,
    private readonly batch = 500,
  ) {}

  async tick(now = Date.now()): Promise<number> {
    const orgs = await this.redis.zrangebyscore(EXP_ORGS, '-inf', now, 'LIMIT', 0, 100);
    let n = 0;
    for (const org of orgs) n += await this.sweepOrg(org, now);
    return n;
  }

  async sweepOrg(orgId: string, now = Date.now()): Promise<number> {
    const k = new OrgKeys(orgId);
    const due = await this.redis.zrangebyscore(k.exp, '-inf', now, 'LIMIT', 0, this.batch);
    let n = 0;
    for (const path of due) {
      const r = await this.run(
        'sweep_one',
        [k.t(path), k.e(path), k.l(path), k.idx, k.exp, k.mst, k.ob],
        [path],
      );
      if (r[0] === 'OK') {
        n++;
        await this.redis.del(k.cm(path)); // les commentaires expirent avec le topic
      }
    }
    // Replanifie l'org à sa prochaine échéance (ou la retire).
    const next = await this.redis.zrange(k.exp, '0', '0', 'WITHSCORES');
    if (next.length) await this.redis.zadd(EXP_ORGS, next[1]!, orgId);
    else await this.redis.zrem(EXP_ORGS, orgId);
    return n;
  }
}

/** Roulement du stockage (SPEC §2.8) : meter_roll puis INSERT usage_rollups puis HDEL pend:<roll>. */
export class StorageRoller {
  constructor(
    private readonly redis: Redis,
    private readonly run: Run,
    private readonly pool: pg.Pool,
    private readonly role?: string,
  ) {}

  async rollOrg(orgId: string, at = new Date()): Promise<void> {
    const k = new OrgKeys(orgId);
    const id = rollId(at);
    await this.run('meter_roll', [k.mst], [id]);
    await this.persistPending(orgId);
  }

  /** Persiste toutes les fenêtres `pend:*` restantes (reprise après crash). */
  async persistPending(orgId: string): Promise<number> {
    const k = new OrgKeys(orgId);
    let cursor = '0';
    let n = 0;
    do {
      const [next, kv] = await this.redis.hscan(k.mst, cursor, 'MATCH', 'pend:*', 'COUNT', 100);
      cursor = next;
      for (let i = 0; i < kv.length; i += 2) {
        await this.persistOne(orgId, kv[i]!.slice(5), kv[i + 1]!);
        await this.redis.hdel(k.mst, kv[i]!);
        n++;
      }
    } while (cursor !== '0');
    return n;
  }

  private async persistOne(orgId: string, roll: string, rec: string) {
    const [bs, start, end, , peak] = rec.split('|');
    const s = Number(start);
    const e = Number(end);
    if (!(e > s)) return; // fenêtre vide
    const qty = Number(bs);
    const avg = Math.round(qty / ((e - s) / 1000));
    await withOrg(
      this.pool,
      orgId,
      (c) =>
        c.query(
          `INSERT INTO kerno.usage_rollups (org_id, meter, granularity, window_id, period, window_start, window_end,
           quantity, avg_bytes, peak_bytes)
         VALUES ($1, 'storage', 'roll', $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
          [orgId, roll, roll.slice(0, 6), new Date(s), new Date(e), qty.toFixed(3), avg, Number(peak)],
        ),
      this.role,
    );
  }
}

/**
 * Réhydratation d'une org depuis PostgreSQL (SPEC §2.6) : P ro, rechargement des topics non
 * expirés et des derniers événements, séquence = max + 1 000 000, INCR aclv, retrait de P ro.
 */
export async function rehydrateOrg(
  redis: Redis,
  pool: pg.Pool,
  orgId: string,
  opts: { historyMax?: number; role?: string } = {},
) {
  const k = new OrgKeys(orgId);
  await redis.set(k.ro, '1');
  try {
    // Purge des restes éventuels (topics, journaux, index) de l'org.
    for (const pat of [`${k.p}t:*`, `${k.p}e:*`]) {
      let cur = '0';
      do {
        const [n, keys] = await redis.scan(cur, 'MATCH', pat, 'COUNT', 500);
        cur = n;
        if (keys.length) await redis.del(...keys);
      } while (cur !== '0');
    }
    await redis.del(k.idx, k.exp);
    const hist = opts.historyMax ?? Number((await redis.hget(k.cfg, 'hist')) ?? 1000);
    const { topics, events, floor } = await withOrg(
      pool,
      orgId,
      async (c) => {
        const t = await c.query(
          `SELECT path, version, content, content_type, size_bytes, created_at, updated_at, updated_by, updated_by_org, expires_at
           FROM kerno.topics WHERE org_id = $1 AND (expires_at IS NULL OR expires_at > now())`,
          [orgId],
        );
        const e = await c.query(
          `SELECT path, stream_id, entry, written_by, written_by_org FROM (
           SELECT *, row_number() OVER (PARTITION BY path ORDER BY occurred_at DESC,
                    split_part(stream_id, '-', 2)::bigint DESC) AS rn
             FROM kerno.topic_events WHERE org_id = $1) x
          WHERE rn <= $2`,
          [orgId, hist],
        );
        const f = await c.query('SELECT max_version FROM kerno.org_seq_floor WHERE org_id = $1', [orgId]);
        return { topics: t.rows, events: e.rows, floor: Number(f.rows[0]?.max_version ?? 0) };
      },
      opts.role,
    );
    let maxV = floor;
    let bytes = 0;
    const eb = new Map<string, number>();
    const byPath = new Map<string, { id: string; d: string; by: string; bo: string }[]>();
    for (const e of events) {
      const l = byPath.get(e.path) ?? [];
      l.push({ id: e.stream_id, d: e.entry, by: e.written_by, bo: e.written_by_org });
      byPath.set(e.path, l);
    }
    const pipe = redis.pipeline();
    for (const [path, l] of byPath) {
      l.sort((a, b) => cmp(a.id, b.id));
      for (const ev of l) pipe.xadd(k.e(path), ev.id, 'k', 'append', 'by', ev.by, 'bo', ev.bo, 'd', ev.d);
      const s = l.reduce((a, ev) => a + Buffer.byteLength(ev.d), 0);
      eb.set(path, s);
      bytes += s;
      pipe.zadd(k.idx, 0, path);
    }
    for (const t of topics) {
      const v = Number(t.version);
      maxV = Math.max(maxV, v);
      const ex = t.expires_at ? new Date(t.expires_at).getTime() : 0;
      pipe.hset(k.t(t.path), {
        v,
        c: t.content,
        ct: t.content_type,
        sz: t.size_bytes,
        ca: new Date(t.created_at).getTime(),
        ua: new Date(t.updated_at).getTime(),
        ub: t.updated_by,
        uo: t.updated_by_org,
        ex,
        eb: eb.get(t.path) ?? 0,
      });
      pipe.zadd(k.idx, 0, t.path);
      if (ex > 0) pipe.zadd(k.exp, ex, t.path);
      bytes += Number(t.size_bytes);
    }
    for (const [path, s] of eb) if (!topics.some((t) => t.path === path)) pipe.hset(k.t(path), 'eb', s);
    const now = Date.now();
    pipe.hset(k.mst, 'b', bytes, 'ts', now);
    pipe.set(k.seq, maxV + 1_000_000);
    await pipe.exec();
    const next = await redis.zrange(k.exp, '0', '0', 'WITHSCORES');
    if (next.length) await redis.zadd(EXP_ORGS, next[1]!, orgId);
    await redis.incr(k.aclv);
    return { topics: topics.length, events: events.length, seq: maxV + 1_000_000, bytes };
  } finally {
    await redis.del(k.ro);
  }
}

function cmp(a: string, b: string) {
  const [am, as] = a.split('-').map(BigInt) as [bigint, bigint];
  const [bm, bs] = b.split('-').map(BigInt) as [bigint, bigint];
  return am === bm ? Number(as - bs) : am < bm ? -1 : 1;
}

/** Liste des orgs actives (répartition entre pods par hachage stable de l'id). */
export async function activeOrgs(pool: pg.Pool, shard = 0, shards = 1): Promise<string[]> {
  // kerno_worker est BYPASSRLS (SPEC §1.1) : énumération inter-orgs autorisée.
  const r = await pool.query<{ id: string }>(
    `SELECT id FROM kerno.orgs WHERE status <> 'deleting' ORDER BY id`,
  );
  return r.rows
    .map((x) => x.id)
    .filter((id) => shards <= 1 || parseInt(id.replace(/-/g, '').slice(-8), 16) % shards === shard);
}
