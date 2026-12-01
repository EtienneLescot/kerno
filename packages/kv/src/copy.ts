/**
 * Copie fidèle du stockage chaud PostgreSQL (tables kerno.kv_*, PgKv) vers Valkey.
 *
 * Sert au passage KV_BACKEND=postgres → valkey sans réhydratation : mêmes clés, mêmes valeurs,
 * mêmes identifiants de flux et mêmes séquences d'org (pas de saut de 10⁶ des versions), mêmes
 * échéances. À lancer bus, control et worker arrêtés (aucune écriture pendant la copie).
 *
 * Refus si Valkey n'est pas vide (sauf `force`) ou s'il reste des entrées de flux en attente
 * d'acquittement (kerno.kv_pending) : les vider d'abord avec une passe du worker.
 */
import type { Redis } from 'iovalkey';
import type pg from 'pg';

export interface KvCopyReport {
  keys: number;
  strings: number;
  hashes: number;
  zsets: number;
  streams: number;
  entries: number;
  groups: number;
  skippedExpired: number;
}

const BATCH = 500;

export async function copyPgKvToValkey(
  pool: pg.Pool,
  redis: Redis,
  opts: { force?: boolean; now?: number } = {},
): Promise<KvCopyReport> {
  const now = opts.now ?? Date.now();
  if (!opts.force && (await redis.dbsize()) > 0)
    throw new Error('Valkey contient déjà des clés : copie refusée');
  const pending = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM kerno.kv_pending');
  if (Number(pending.rows[0]?.n ?? 0) > 0)
    throw new Error(
      `${pending.rows[0]?.n} entrées de flux non acquittées (kv_pending) : lancer une passe du worker`,
    );

  const rep: KvCopyReport = {
    keys: 0,
    strings: 0,
    hashes: 0,
    zsets: 0,
    streams: 0,
    entries: 0,
    groups: 0,
    skippedExpired: 0,
  };
  const keys = await pool.query<{
    k: string;
    typ: string;
    sv: string | null;
    exp_at: string | null;
    x_ms: string;
    x_seq: string;
  }>('SELECT k, typ, sv, exp_at::text, x_ms::text, x_seq::text FROM kerno.kv_key ORDER BY k');

  for (const key of keys.rows) {
    const exp = key.exp_at === null ? null : Number(key.exp_at);
    if (exp !== null && exp <= now) {
      rep.skippedExpired++;
      continue;
    }
    const k = key.k;
    if (key.typ === 's') {
      await redis.set(k, key.sv ?? '');
      rep.strings++;
    } else if (key.typ === 'h') {
      const r = await pool.query<{ f: string; v: string }>('SELECT f, v FROM kerno.kv_hash WHERE k = $1', [
        k,
      ]);
      for (let i = 0; i < r.rows.length; i += BATCH)
        await redis.hset(k, ...r.rows.slice(i, i + BATCH).flatMap((x) => [x.f, x.v]));
      rep.hashes++;
    } else if (key.typ === 'z') {
      const r = await pool.query<{ m: string; score: number }>(
        'SELECT m, score FROM kerno.kv_zset WHERE k = $1',
        [k],
      );
      for (let i = 0; i < r.rows.length; i += BATCH)
        await redis.zadd(k, ...r.rows.slice(i, i + BATCH).flatMap((x) => [String(x.score), x.m]));
      rep.zsets++;
    } else if (key.typ === 'x') {
      const r = await pool.query<{ ms: string; seq: string; fields: string[] }>(
        'SELECT ms::text, seq::text, fields FROM kerno.kv_stream WHERE k = $1 ORDER BY ms, seq',
        [k],
      );
      const last = `${key.x_ms}-${key.x_seq}`;
      if (r.rows.length === 0) {
        // Flux vide (entrées supprimées) : garder son dernier identifiant, que XADD * doit dépasser.
        // Jamais alimenté (0-0, créé par XGROUP … MKSTREAM) : rien à garder, les groupes le créent.
        if (last !== '0-0') {
          await redis.xadd(k, last, '_', '_');
          await redis.xdel(k, last);
        }
      } else {
        const p = redis.pipeline();
        for (const e of r.rows) p.xadd(k, `${e.ms}-${e.seq}`, ...e.fields);
        await execOrThrow(p);
        rep.entries += r.rows.length;
        const tail = r.rows[r.rows.length - 1]!;
        if (cmpId(last, `${tail.ms}-${tail.seq}`) > 0) await redis.xsetid(k, last);
      }
      const g = await pool.query<{ g: string; last_ms: string; last_seq: string }>(
        'SELECT g, last_ms::text, last_seq::text FROM kerno.kv_group WHERE k = $1',
        [k],
      );
      for (const x of g.rows) {
        await redis.xgroup('CREATE', k, x.g, `${x.last_ms}-${x.last_seq}`, 'MKSTREAM');
        rep.groups++;
      }
      rep.streams++;
    } else {
      throw new Error(`type de clé inconnu ${key.typ} pour ${k}`);
    }
    if (exp !== null) await redis.pexpireat(k, exp);
    rep.keys++;
  }
  return rep;
}

function cmpId(a: string, b: string): number {
  const [am, as] = a.split('-').map(BigInt) as [bigint, bigint];
  const [bm, bs] = b.split('-').map(BigInt) as [bigint, bigint];
  return am === bm ? (as === bs ? 0 : as > bs ? 1 : -1) : am > bm ? 1 : -1;
}

async function execOrThrow(p: ReturnType<Redis['pipeline']>) {
  const res = await p.exec();
  for (const [err] of res ?? []) if (err) throw err;
}
