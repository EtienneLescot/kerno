/**
 * Stockage chaud de Kerno : Valkey (iovalkey) ou PostgreSQL (PgKv), derrière la même interface.
 *
 * PgKv implémente le sous-ensemble de commandes Valkey utilisé par Kerno sur les tables kerno.kv_*
 * (migrations 0015/0016). Les scripts du bus (`defineCommand`) appellent leur portage PL/pgSQL
 * (`kerno.kv_script`), exécuté dans une seule transaction sous un verrou de ligne par org : mêmes
 * entrées, mêmes réponses, même atomicité que les scripts Lua. Le reste du code ne voit qu'un
 * client « Redis » et ne sait pas lequel il utilise.
 *
 * Choix du stockage : `KV_BACKEND=postgres` (défaut si VALKEY_URL est absent) ou `valkey`.
 */
import { Redis } from 'iovalkey';
import pg from 'pg';

export type Store = Redis;
type Args = (string | number | Buffer)[];

const s = (x: string | number | Buffer) => (Buffer.isBuffer(x) ? x.toString('utf8') : String(x));

/** Motif glob Valkey ('*', '?') → LIKE. */
export function globToLike(glob: string): string {
  let out = '';
  for (const ch of glob) {
    if (ch === '*') out += '%';
    else if (ch === '?') out += '_';
    else if (ch === '%' || ch === '_' || ch === '\\') out += `\\${ch}`;
    else out += ch;
  }
  return out;
}

function score(x: string | number): string {
  const v = s(x);
  if (v === '-inf') return '-Infinity';
  if (v === '+inf' || v === 'inf') return 'Infinity';
  if (v.startsWith('(')) throw new Error('PgKv: exclusive score bounds are not supported');
  return v;
}

/** Client Valkey minimal sur PostgreSQL. */
export class PgKv {
  readonly pool: pg.Pool;
  private readonly owned: boolean;
  private readonly scripts = new Set<string>();

  constructor(urlOrPool: string | pg.Pool, max = 10) {
    if (typeof urlOrPool === 'string') {
      this.pool = new pg.Pool({ connectionString: urlOrPool, max });
      this.pool.on('error', () => {});
      this.owned = true;
    } else {
      this.pool = urlOrPool;
      this.owned = false;
    }
  }

  private async one<T = unknown>(sql: string, params: unknown[]): Promise<T> {
    const r = await this.pool.query(sql, params);
    return r.rows[0]?.r as T;
  }

  // ---------------------------------------------------------------- connexion
  on(_e: string, _f: (...a: unknown[]) => void) {
    return this;
  }
  once(_e: string, _f: (...a: unknown[]) => void) {
    return this;
  }
  async ping() {
    await this.pool.query('SELECT 1');
    return 'PONG';
  }
  /** Pas de réplication asynchrone : une écriture validée est durable (WAIT toujours satisfait). */
  async wait(n: number, _ms: number) {
    return n;
  }
  disconnect() {
    if (this.owned) void this.pool.end().catch(() => {});
  }
  async quit() {
    if (this.owned) await this.pool.end();
    return 'OK';
  }

  // ---------------------------------------------------------------- clés
  async del(...keys: Args) {
    return this.one<number>('SELECT kerno.kv_del($1) AS r', [keys.flat().map(s)]);
  }
  unlink(...keys: Args) {
    return this.del(...keys);
  }
  async exists(...keys: Args) {
    return this.one<number>('SELECT kerno.kv_exists($1) AS r', [keys.flat().map(s)]);
  }
  async expire(k: string, secs: number) {
    return this.one<number>('SELECT kerno.kv_expire_at($1, kerno.kv_now() + $2::bigint * 1000) AS r', [
      k,
      secs,
    ]);
  }
  async pexpire(k: string, ms: number) {
    return this.one<number>('SELECT kerno.kv_expire_at($1, kerno.kv_now() + $2::bigint) AS r', [k, ms]);
  }
  async pexpireat(k: string, at: number) {
    return this.one<number>('SELECT kerno.kv_expire_at($1, $2::bigint) AS r', [k, at]);
  }
  async persist(k: string) {
    return this.one<number>('SELECT kerno.kv_expire_at($1, NULL) AS r', [k]);
  }
  async pttl(k: string) {
    return Number(await this.one<string>('SELECT kerno.kv_pttl($1) AS r', [k]));
  }
  async ttl(k: string) {
    const p = await this.pttl(k);
    return p < 0 ? p : Math.round(p / 1000);
  }
  async expiretime(k: string) {
    const r = await this.one<string | null>(
      `SELECT CASE WHEN kerno.kv_typ($1) IS NULL THEN -2 ELSE COALESCE(ceil(exp_at / 1000.0)::bigint, -1) END AS r
         FROM (SELECT (SELECT exp_at FROM kerno.kv_key WHERE k = $1) AS exp_at) x`,
      [k],
    );
    return Number(r);
  }
  async type(k: string) {
    const t = await this.one<string | null>('SELECT kerno.kv_typ($1)::text AS r', [k]);
    return t ? ({ s: 'string', h: 'hash', z: 'zset', x: 'stream' } as Record<string, string>)[t]! : 'none';
  }
  async scan(cursor: string | number, ...opts: Args) {
    let match = '*';
    let count = 10;
    for (let i = 0; i < opts.length; i += 2) {
      const o = s(opts[i]!).toUpperCase();
      if (o === 'MATCH') match = s(opts[i + 1]!);
      else if (o === 'COUNT') count = Number(opts[i + 1]);
    }
    const after = s(cursor) === '0' ? '' : Buffer.from(s(cursor), 'base64url').toString('utf8');
    const keys = await this.one<string[]>('SELECT kerno.kv_scan($1, $2, $3) AS r', [
      after,
      globToLike(match),
      count,
    ]);
    const next =
      keys.length < count ? '0' : Buffer.from(keys[keys.length - 1]!, 'utf8').toString('base64url');
    return [next, keys] as [string, string[]];
  }
  async keys(pattern: string) {
    const out: string[] = [];
    let cur = '0';
    do {
      const [n, ks] = await this.scan(cur, 'MATCH', pattern, 'COUNT', 1000);
      out.push(...ks);
      cur = n;
    } while (cur !== '0');
    return out;
  }

  // ---------------------------------------------------------------- chaînes
  async get(k: string) {
    return (await this.one<string | null>('SELECT kerno.kv_get($1) AS r', [k])) ?? null;
  }
  async set(k: string, v: string | number | Buffer, ...opts: Args) {
    let rel: number | null = null;
    let abs: number | null = null;
    let cond: string | null = null;
    let keep = false;
    let get = false;
    for (let i = 0; i < opts.length; i++) {
      const o = s(opts[i]!).toUpperCase();
      if (o === 'PX') rel = Number(opts[++i]);
      else if (o === 'EX') rel = Number(opts[++i]) * 1000;
      else if (o === 'PXAT') abs = Number(opts[++i]);
      else if (o === 'EXAT') abs = Number(opts[++i]) * 1000;
      else if (o === 'NX' || o === 'XX') cond = o;
      else if (o === 'KEEPTTL') keep = true;
      else if (o === 'GET') get = true;
      else throw new Error(`PgKv: SET option ${o} not supported`);
    }
    if (get) throw new Error('PgKv: SET … GET not supported');
    const ok = await this.one<boolean>(
      `SELECT kerno.kv_set($1, $2, CASE WHEN $3::bigint IS NULL THEN $4::bigint ELSE kerno.kv_now() + $3::bigint END,
                           $5, $6) AS r`,
      [k, s(v), rel, abs, cond, keep],
    );
    return ok ? 'OK' : null;
  }
  async incrby(k: string, n: number | string) {
    return Number(await this.one<string>('SELECT kerno.kv_incrby($1, $2) AS r', [k, Number(n)]));
  }
  incr(k: string) {
    return this.incrby(k, 1);
  }
  decr(k: string) {
    return this.incrby(k, -1);
  }
  decrby(k: string, n: number | string) {
    return this.incrby(k, -Number(n));
  }
  async mget(...keys: Args) {
    return this.one<(string | null)[]>('SELECT kerno.kv_mget($1) AS r', [keys.flat().map(s)]);
  }

  // ---------------------------------------------------------------- hachages
  async hset(k: string, ...args: (Args[number] | Record<string, string | number>)[]) {
    const fv: string[] = [];
    if (args.length === 1 && typeof args[0] === 'object' && !Buffer.isBuffer(args[0]))
      for (const [f, v] of Object.entries(args[0] as Record<string, string | number>)) fv.push(f, s(v));
    else for (const a of args as Args) fv.push(s(a));
    if (!fv.length) return 0;
    return this.one<number>('SELECT kerno.kv_hset($1, $2) AS r', [k, fv]);
  }
  hmset(k: string, ...args: (Args[number] | Record<string, string | number>)[]) {
    return this.hset(k, ...args).then(() => 'OK');
  }
  async hget(k: string, f: string) {
    return (await this.one<string | null>('SELECT kerno.kv_hget($1, $2) AS r', [k, f])) ?? null;
  }
  async hmget(k: string, ...fs: Args) {
    return this.one<(string | null)[]>('SELECT kerno.kv_hmget($1, $2) AS r', [k, fs.flat().map(s)]);
  }
  async hgetall(k: string) {
    const a = await this.one<string[]>('SELECT kerno.kv_hgetall($1) AS r', [k]);
    const o: Record<string, string> = {};
    for (let i = 0; i < a.length; i += 2) o[a[i]!] = a[i + 1]!;
    return o;
  }
  async hexists(k: string, f: string) {
    return (await this.hget(k, f)) === null ? 0 : 1;
  }
  async hincrby(k: string, f: string, n: number) {
    return Number(await this.one<string>('SELECT kerno.kv_hincrby($1, $2, $3) AS r', [k, f, n]));
  }
  async hdel(k: string, ...fs: Args) {
    return this.one<number>('SELECT kerno.kv_hdel($1, $2) AS r', [k, fs.flat().map(s)]);
  }
  async hscan(k: string, cursor: string | number, ...opts: Args) {
    let match = '*';
    for (let i = 0; i < opts.length; i += 2)
      if (s(opts[i]!).toUpperCase() === 'MATCH') match = s(opts[i + 1]!);
    if (s(cursor) !== '0') return ['0', []] as [string, string[]];
    const r = await this.pool.query<{ f: string; v: string }>(
      `SELECT f, v FROM kerno.kv_hash WHERE k = $1 AND kerno.kv_check($1, 'h') AND f LIKE $2 ORDER BY f`,
      [k, globToLike(match)],
    );
    return ['0', r.rows.flatMap((x) => [x.f, x.v])] as [string, string[]];
  }

  // ---------------------------------------------------------------- ensembles triés
  async zadd(k: string, ...args: Args) {
    let flag = '';
    const a = args.map(s);
    while (a.length && ['NX', 'XX', 'LT', 'GT', 'CH'].includes(a[0]!.toUpperCase())) {
      const f = a.shift()!.toUpperCase();
      if (f !== 'CH') flag = f;
    }
    let n = 0;
    for (let i = 0; i < a.length; i += 2)
      n += await this.one<number>('SELECT kerno.kv_zadd($1, $2, $3, $4) AS r', [
        k,
        score(a[i]!),
        a[i + 1],
        flag,
      ]);
    return n;
  }
  async zrem(k: string, ...ms: Args) {
    return this.one<number>('SELECT kerno.kv_zrem($1, $2) AS r', [k, ms.flat().map(s)]);
  }
  async zscore(k: string, m: string) {
    const r = await this.one<number | null>('SELECT kerno.kv_zscore($1, $2) AS r', [k, m]);
    return r === null || r === undefined ? null : String(r);
  }
  async zcard(k: string) {
    return Number(
      await this.one<string>(
        `SELECT CASE WHEN kerno.kv_check($1, 'z') THEN (SELECT count(*) FROM kerno.kv_zset WHERE k = $1) ELSE 0 END AS r`,
        [k],
      ),
    );
  }
  async zrange(k: string, start: string | number, stop: string | number, ...opts: Args) {
    const ws = opts.some((o) => s(o).toUpperCase() === 'WITHSCORES');
    return this.one<string[]>('SELECT kerno.kv_zrange($1, $2, $3, $4) AS r', [
      k,
      Number(start),
      Number(stop),
      ws,
    ]);
  }
  async zrangebyscore(k: string, min: string | number, max: string | number, ...opts: Args) {
    let off = 0;
    let cnt: number | null = null;
    let ws = false;
    for (let i = 0; i < opts.length; i++) {
      const o = s(opts[i]!).toUpperCase();
      if (o === 'LIMIT') {
        off = Number(opts[++i]);
        cnt = Number(opts[++i]);
      } else if (o === 'WITHSCORES') ws = true;
    }
    return this.one<string[]>('SELECT kerno.kv_zrangebyscore($1, $2, $3, $4, $5, $6) AS r', [
      k,
      score(min),
      score(max),
      off,
      cnt !== null && cnt >= 0 ? cnt : null,
      ws,
    ]);
  }
  async zrangebylex(k: string, min: string, max: string, ...opts: Args) {
    let off = 0;
    let cnt: number | null = null;
    for (let i = 0; i < opts.length; i++)
      if (s(opts[i]!).toUpperCase() === 'LIMIT') {
        off = Number(opts[++i]);
        cnt = Number(opts[++i]);
      }
    return this.one<string[]>('SELECT kerno.kv_zrangebylex($1, $2, $3, $4, $5) AS r', [
      k,
      min,
      max,
      off,
      cnt !== null && cnt >= 0 ? cnt : null,
    ]);
  }

  // ---------------------------------------------------------------- flux
  async xadd(k: string, id: string, ...fields: Args) {
    if (id !== '*')
      return this.one<string>('SELECT kerno.kv_xadd_id($1, $2, $3) AS r', [k, id, fields.flat().map(s)]);
    return this.one<string>('SELECT kerno.kv_xadd($1, $2) AS r', [k, fields.flat().map(s)]);
  }
  async xlen(k: string) {
    return Number(await this.one<string>('SELECT kerno.kv_xlen($1) AS r', [k]));
  }
  private async range(k: string, lo: string, hi: string, opts: Args, rev: boolean) {
    let cnt: number | null = null;
    for (let i = 0; i < opts.length; i++) if (s(opts[i]!).toUpperCase() === 'COUNT') cnt = Number(opts[++i]);
    return this.one<[string, string[]][]>('SELECT kerno.kv_xrange($1, $2, $3, $4, $5) AS r', [
      k,
      lo,
      hi,
      cnt,
      rev,
    ]);
  }
  xrange(k: string, start: string, end: string, ...opts: Args) {
    return this.range(k, start, end, opts, false);
  }
  xrevrange(k: string, end: string, start: string, ...opts: Args) {
    return this.range(k, start, end, opts, true);
  }
  async xdel(k: string, ...ids: Args) {
    return this.one<number>('SELECT kerno.kv_xdel($1, $2) AS r', [k, ids.flat().map(s)]);
  }
  async xtrim(k: string, strategy: string, ...a: Args) {
    if (strategy.toUpperCase() !== 'MINID') throw new Error('PgKv: XTRIM only supports MINID');
    const id = s(a[a.length - 1]!);
    return this.one<number>('SELECT kerno.kv_xtrim_minid($1, $2) AS r', [k, id]);
  }
  async xgroup(sub: string, k: string, g: string, id: string, ...opts: Args) {
    if (sub.toUpperCase() !== 'CREATE') throw new Error(`PgKv: XGROUP ${sub} not supported`);
    await this.pool.query('SELECT kerno.kv_xgroup_create($1, $2, $3, $4)', [
      k,
      g,
      id,
      opts.some((o) => s(o).toUpperCase() === 'MKSTREAM'),
    ]);
    return 'OK';
  }
  async xreadgroup(...a: Args) {
    const x = a.map(s);
    const up = x.map((v) => v.toUpperCase());
    const g = x[up.indexOf('GROUP') + 1]!;
    const c = x[up.indexOf('GROUP') + 2]!;
    const ci = up.indexOf('COUNT');
    const cnt = ci >= 0 ? Number(x[ci + 1]) : 1000;
    const si = up.indexOf('STREAMS');
    const k = x[si + 1]!;
    if (x[si + 2] !== '>') throw new Error("PgKv: XREADGROUP only supports '>'");
    const r = await this.one<[string, string[]][] | null>('SELECT kerno.kv_xreadgroup($1, $2, $3, $4) AS r', [
      k,
      g,
      c,
      cnt,
    ]);
    return r ? [[k, r]] : null;
  }
  async xautoclaim(k: string, g: string, c: string, minIdle: number, _start: string, ...opts: Args) {
    let cnt = 100;
    for (let i = 0; i < opts.length; i++) if (s(opts[i]!).toUpperCase() === 'COUNT') cnt = Number(opts[++i]);
    return this.one<unknown>('SELECT kerno.kv_xautoclaim($1, $2, $3, $4, $5) AS r', [k, g, c, minIdle, cnt]);
  }
  async xack(k: string, g: string, ...ids: Args) {
    return this.one<number>('SELECT kerno.kv_xack($1, $2, $3) AS r', [k, g, ids.flat().map(s)]);
  }
  async xpending(k: string, g: string) {
    const r = await this.one<[number, string | null, string | null, [string, string][] | null]>(
      'SELECT kerno.kv_xpending($1, $2) AS r',
      [k, g],
    );
    return [Number(r[0]), r[1], r[2], r[3]];
  }
  async xinfo(sub: string, k: string) {
    if (sub.toUpperCase() !== 'GROUPS') throw new Error(`PgKv: XINFO ${sub} not supported`);
    return this.one<unknown[]>('SELECT kerno.kv_xinfo_groups($1) AS r', [k]);
  }

  // ---------------------------------------------------------------- scripts du bus
  /** Scripts du bus : `kn_<nom>` → portage PL/pgSQL (kerno.kv_script). */
  defineCommand(name: string, def: { numberOfKeys: number; lua?: string }) {
    if (!name.startsWith('kn_')) throw new Error(`PgKv: unknown script ${name}`);
    const script = name.slice(3);
    this.scripts.add(script);
    (this as unknown as Record<string, unknown>)[name] = async (...a: Args) => {
      const keys = a.slice(0, def.numberOfKeys).map(s);
      const argv = a.slice(def.numberOfKeys).map(s);
      return this.one<unknown>('SELECT kerno.kv_script($1, $2, $3) AS r', [script, keys, argv]);
    };
  }
  /** SCRIPT LOAD : vérifie qu'un script du bus a son portage PL/pgSQL et renvoie son SHA-1. */
  async script(sub: string, src: string) {
    if (sub.toUpperCase() !== 'LOAD') throw new Error(`PgKv: SCRIPT ${sub} not supported`);
    const names = [...src.matchAll(/^-- ([a-z_]+)\.lua\b/gm)]
      .map((m) => m[1]!)
      .filter((n) => !n.startsWith('lib'));
    const name = names[names.length - 1];
    const fn = name === 'meter_ops' ? 'kvs_meter_ops_cmd' : `kvs_${name}`;
    const ok = await this.one<boolean>(
      `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                       WHERE n.nspname = 'kerno' AND p.proname = $1) AS r`,
      [fn],
    );
    if (!name || !ok) throw new Error(`PgKv: no PL/pgSQL port for script ${name ?? '?'}`);
    const { createHash } = await import('node:crypto');
    return createHash('sha1').update(src).digest('hex');
  }
  async eval(): Promise<never> {
    throw new Error('PgKv: EVAL is not supported (use a dedicated method)');
  }

  // ---------------------------------------------------------------- lots
  /** pipeline()/multi() : commandes exécutées dans l'ordre, résultats [[err, res]…] comme iovalkey. */
  pipeline() {
    const cmds: [string, unknown[]][] = [];
    const self = this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const p: Record<string, unknown> = new Proxy(
      {},
      {
        get: (_t, prop: string) => {
          if (prop === 'exec')
            return async () => {
              const out: [Error | null, unknown][] = [];
              for (const [n, a] of cmds) {
                try {
                  out.push([null, await self[n]!.apply(this, a)]);
                } catch (e) {
                  out.push([e as Error, null]);
                }
              }
              return out;
            };
          if (prop === 'then') return undefined;
          if (prop === 'length') return cmds.length;
          return (...a: unknown[]) => {
            if (typeof self[prop] !== 'function') throw new Error(`PgKv: ${prop} not supported`);
            cmds.push([prop, a]);
            return p;
          };
        },
      },
    );
    return p;
  }
  multi() {
    return this.pipeline();
  }

  // ---------------------------------------------------------------- spécifique
  /** Supprime k si sa valeur est l'une de `values` (remplace un EVAL de sync.ts). */
  async delIfIn(k: string, values: string[]) {
    return Number(
      (
        await this.pool.query(
          `DELETE FROM kerno.kv_key WHERE k = $1 AND typ = 's' AND sv = ANY($2)
             AND (exp_at IS NULL OR exp_at > kerno.kv_now())`,
          [k, values],
        )
      ).rowCount,
    );
  }
  /** Ménage des clés échues (appelé par le balayeur). */
  async purgeExpired(limit = 1000) {
    return this.one<number>('SELECT kerno.kv_purge_expired($1) AS r', [limit]);
  }
}

export const isPgKv = (r: unknown): r is PgKv => r instanceof PgKv;

export interface StoreEnv {
  KV_BACKEND?: string;
  VALKEY_URL?: string;
  KV_DATABASE_URL?: string;
  DATABASE_URL?: string;
}

/** Ouvre le stockage chaud selon l'environnement. */
export function openStore(env: StoreEnv = process.env, opts: { maxRetriesPerRequest?: number } = {}): Store {
  const backend = env.KV_BACKEND ?? (env.VALKEY_URL ? 'valkey' : 'postgres');
  if (backend === 'valkey')
    return new Redis(env.VALKEY_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: opts.maxRetriesPerRequest ?? 2,
    });
  if (backend !== 'postgres') throw new Error(`KV_BACKEND inconnu : ${backend}`);
  const url = env.KV_DATABASE_URL ?? env.DATABASE_URL;
  if (!url) throw new Error('KV_BACKEND=postgres : KV_DATABASE_URL ou DATABASE_URL requis');
  return new PgKv(url) as unknown as Store;
}

/** Supprime k si sa valeur est dans `values`, atomiquement sur les deux stockages. */
export async function delIfIn(store: Store, k: string, values: string[]): Promise<number> {
  if (isPgKv(store)) return store.delIfIn(k, values);
  return Number(
    await store.eval(
      "local v = redis.call('GET', KEYS[1]) if v then for i = 1, #ARGV do if ARGV[i] == v then return redis.call('DEL', KEYS[1]) end end end return 0",
      1,
      k,
      ...values,
    ),
  );
}
export { copyPgKvToValkey, type KvCopyReport } from './copy.ts';
