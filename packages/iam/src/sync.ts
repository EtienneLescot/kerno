/**
 * `valkey_sync_outbox` (SPEC §1.6, M3-CA-15) : toute modification d'IAM qui doit se refléter dans
 * Valkey (bump d'aclv, éviction de clé, reflet de configuration, levée de capx) est inscrite dans
 * la même transaction PostgreSQL que la modification, puis appliquée après le commit. Si Valkey est
 * indisponible, les lignes restent en attente et le job de rejeu du worker les applique au retour.
 */
import { OrgKeys } from '@kerno/bus';
import { assumeRole, loadAccountConfig, type pg } from '@kerno/db';
import { delIfIn } from '@kerno/kv';
import type { Redis } from 'iovalkey';

export type SyncKind = 'aclv_bump' | 'cfg_sync' | 'capx_clear' | 'capx_set' | 'auth_evict' | 'read_only';

export interface SyncReq {
  orgId: string;
  kind: SyncKind;
  payload?: Record<string, unknown>;
}

/** Ordre d'application : éviction avant bump (une requête qui voit le nouvel aclv relit la base). */
const ORDER: Record<SyncKind, number> = {
  auth_evict: 0,
  cfg_sync: 1,
  capx_clear: 2,
  capx_set: 3,
  read_only: 4,
  aclv_bump: 5,
};

export async function enqueueSync(c: pg.ClientBase, reqs: SyncReq[]): Promise<number[]> {
  if (!reqs.length) return [];
  const seen = new Set<string>();
  const uniq = reqs.filter((r) => {
    const k = `${r.orgId}|${r.kind}|${JSON.stringify(r.payload ?? {})}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  uniq.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
  const r = await c.query<{ id: string }>(
    `INSERT INTO kerno.valkey_sync_outbox (org_id, kind, payload)
     SELECT * FROM unnest($1::uuid[], $2::text[], $3::jsonb[]) RETURNING id`,
    [uniq.map((x) => x.orgId), uniq.map((x) => x.kind), uniq.map((x) => JSON.stringify(x.payload ?? {}))],
  );
  return r.rows.map((x) => Number(x.id));
}

interface Row {
  id: string;
  org_id: string;
  kind: SyncKind;
  payload: Record<string, unknown>;
}

async function applyOne(redis: Redis, pool: pg.Pool, row: Row, cfgRole?: string) {
  const k = new OrgKeys(row.org_id);
  switch (row.kind) {
    case 'aclv_bump':
      await redis.incr(k.aclv);
      break;
    case 'auth_evict':
      if (typeof row.payload.key_id === 'string') await redis.del(`kn:auth:${row.payload.key_id}`);
      break;
    case 'cfg_sync': {
      const cfg = await loadAccountConfig(pool, row.org_id, cfgRole);
      if (cfg) await redis.hset(k.cfg, cfg);
      break;
    }
    case 'capx_clear': {
      // payload.reasons : ne lève le drapeau que si sa raison en fait partie (ex. ['free_tier']).
      const reasons = row.payload.reasons;
      if (Array.isArray(reasons)) await delIfIn(redis, k.capx, reasons.map(String));
      else await redis.del(k.capx);
      break;
    }
    case 'capx_set':
      // payload : {reason, exat} ; ne remplace pas un drapeau déjà posé.
      await redis.set(k.capx, String(row.payload.reason), 'EXAT', Number(row.payload.exat), 'NX');
      break;
    case 'read_only':
      if (row.payload.on) await redis.set(k.ro, '1');
      else await redis.del(k.ro);
      break;
  }
}

/**
 * Applique les lignes en attente (toutes, ou celles d'ids donnés), dans l'ordre des ids.
 * S'arrête à la première erreur Valkey (l'ordre doit être préservé) ; retourne le nombre appliqué.
 */
export async function applySync(
  redis: Redis,
  pool: pg.Pool,
  opts: { ids?: number[]; limit?: number; role?: string; cfgRole?: string } = {},
): Promise<number> {
  const c = await pool.connect();
  // Chaque requête dans sa propre transaction courte, rôle pris localement (compatible pooler).
  const q = async <R extends pg.QueryResultRow>(sql: string, args: unknown[]) => {
    await c.query('BEGIN');
    try {
      await assumeRole(c, opts.role);
      const r = await c.query<R>(sql, args);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    }
  };
  try {
    const rows = await q<Row>(
      opts.ids
        ? `SELECT id, org_id, kind, payload FROM kerno.valkey_sync_outbox WHERE done_at IS NULL AND id = ANY($1) ORDER BY id`
        : `SELECT id, org_id, kind, payload FROM kerno.valkey_sync_outbox WHERE done_at IS NULL ORDER BY id LIMIT $1`,
      [opts.ids ?? opts.limit ?? 1000],
    );
    let n = 0;
    for (const row of rows.rows) {
      try {
        await applyOne(redis, pool, row, opts.cfgRole);
      } catch {
        await q('UPDATE kerno.valkey_sync_outbox SET attempts = attempts + 1 WHERE id = $1', [row.id]);
        break;
      }
      await q('UPDATE kerno.valkey_sync_outbox SET done_at = now(), attempts = attempts + 1 WHERE id = $1', [
        row.id,
      ]);
      n++;
    }
    return n;
  } finally {
    c.release();
  }
}
