/**
 * Révocation d'urgence (runbook docs/runbooks/revocation-urgence.md), hors console :
 *   tsx apps/worker/src/main-ops.ts revoke --key-id <kid>[,<kid>…] --reason "…"
 *   tsx apps/worker/src/main-ops.ts revoke --org <org_id> --reason "…"      (toutes les clés de l'org)
 *   tsx apps/worker/src/main-ops.ts revoke --all --reason "…" --yes          (fuite de poivre / base)
 * Effet immédiat : révocation en base, éviction `kn:auth:<kid>` et bump `aclv` des orgs touchées
 * (appliqués tout de suite, rejoués par le worker en cas d'échec), audit `apikey.revoke` acteur
 * `support` dans chaque org.
 */
import { appendAudit } from '@kerno/audit';
import { assumeRole, type pg } from '@kerno/db';
import { applySync, enqueueSync, type SyncReq } from '@kerno/iam';
import type { Redis } from 'iovalkey';

export interface RevokeTarget {
  keyIds?: string[];
  orgId?: string;
  all?: boolean;
}

export async function emergencyRevoke(
  pool: pg.Pool,
  redis: Redis,
  target: RevokeTarget,
  reason: string,
  opts: { operator?: string; role?: string } = {},
): Promise<{ revoked: number; orgs: number }> {
  if (!reason.trim()) throw new Error('reason is required');
  const where = target.all
    ? { sql: 'TRUE', args: [] as unknown[] }
    : target.orgId
      ? { sql: 'org_id = $1', args: [target.orgId] as unknown[] }
      : target.keyIds?.length
        ? { sql: 'key_id = ANY($1::text[])', args: [target.keyIds] as unknown[] }
        : null;
  if (!where) throw new Error('target required: keyIds, orgId or all');
  const c = await pool.connect();
  let ids: number[] = [];
  let revoked = 0;
  let orgCount = 0;
  try {
    await c.query('BEGIN');
    await assumeRole(c, opts.role);
    const r = await c.query<{ org_id: string; key_id: string }>(
      `UPDATE kerno.api_keys SET revoked_at = now(), revoke_reason = $${where.args.length + 1}
        WHERE ${where.sql} AND revoked_at IS NULL RETURNING org_id, key_id`,
      [...where.args, `emergency: ${reason}`],
    );
    revoked = r.rowCount ?? 0;
    const byOrg = new Map<string, string[]>();
    for (const x of r.rows) byOrg.set(x.org_id, [...(byOrg.get(x.org_id) ?? []), x.key_id]);
    orgCount = byOrg.size;
    const sync: SyncReq[] = [];
    const now = new Date();
    for (const [orgId, kids] of byOrg) {
      for (const k of kids) sync.push({ orgId, kind: 'auth_evict', payload: { key_id: k } });
      sync.push({ orgId, kind: 'aclv_bump' });
      await appendAudit(
        c,
        orgId,
        kids.map((k) => ({
          org_id: orgId,
          occurred_at: now,
          actor_type: 'support' as const,
          actor_id: opts.operator ?? 'ops',
          actor_org_id: null,
          action: 'apikey.revoke',
          resource: k,
          topic_version: null,
          content_sha256: null,
          outcome: 'success' as const,
          request_id: null,
          details: { reason, emergency: true },
        })),
      );
    }
    ids = await enqueueSync(c, sync);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  if (ids.length) await applySync(redis, pool, { ids, ...(opts.role ? { role: opts.role } : {}) });
  return { revoked, orgs: orgCount };
}
