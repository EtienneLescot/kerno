/**
 * Jobs IAM du worker (PLAN M3, livrable 5) :
 *  - expiration des clés et des grants : bump `aclv` (et éviction `kn:auth`) à l'échéance, pour
 *    invalider les caches (l'horloge est de toute façon vérifiée à chaque résolution, C-25) ;
 *  - expiration des shares (`access_expires_at`) : statut `expired` et bump des deux orgs (C-13) ;
 *  - nettoyage des invitations expirées ;
 *  - rejeu de `valkey_sync_outbox` (M3-CA-15).
 * Un filigrane (watermark) dans Valkey évite de rebumper les mêmes échéances.
 */
import { type pg, withOrg } from '@kerno/db';
import { applySync, enqueueSync, type SyncReq } from '@kerno/iam';
import type { Redis } from 'iovalkey';

const WM = 'kn:jobs:iam:wm';

export class IamJobs {
  constructor(
    private readonly redis: Redis,
    private readonly pool: pg.Pool,
    private readonly role?: string,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /** Une passe complète ; retourne le nombre de lignes de synchronisation produites. */
  async tick(): Promise<{
    keys: number;
    grants: number;
    shares: number;
    invitations: number;
    replayed: number;
  }> {
    const now = this.clock();
    const since = new Date(Number((await this.redis.get(WM)) ?? now.getTime() - 86_400_000));
    const out = await withOrg(
      this.pool,
      null,
      async (c) => {
        const reqs: SyncReq[] = [];
        const keys = await c.query<{ org_id: string; key_id: string }>(
          `SELECT org_id, key_id FROM kerno.api_keys
            WHERE revoked_at IS NULL AND expires_at > $1 AND expires_at <= $2`,
          [since, now],
        );
        for (const k of keys.rows) {
          reqs.push({ orgId: k.org_id, kind: 'auth_evict', payload: { key_id: k.key_id } });
          reqs.push({ orgId: k.org_id, kind: 'aclv_bump' });
        }
        const grants = await c.query<{ org_id: string }>(
          `SELECT DISTINCT org_id FROM kerno.grants WHERE revoked_at IS NULL AND expires_at > $1 AND expires_at <= $2`,
          [since, now],
        );
        for (const g of grants.rows) reqs.push({ orgId: g.org_id, kind: 'aclv_bump' });
        const shares = await c.query<{ grantor_org_id: string; grantee_org_id: string }>(
          `UPDATE kerno.shares SET status = 'expired', ended_at = now()
            WHERE status = 'active' AND access_expires_at <= $1 RETURNING grantor_org_id, grantee_org_id`,
          [now],
        );
        for (const s of shares.rows)
          reqs.push(
            { orgId: s.grantor_org_id, kind: 'aclv_bump' },
            { orgId: s.grantee_org_id, kind: 'aclv_bump' },
          );
        const inv = await c.query(
          `DELETE FROM auth.invitation WHERE (status = 'pending' AND expires_at < $1::timestamptz - interval '30 days')
              OR (status <> 'pending' AND created_at < $1::timestamptz - interval '90 days')`,
          [now],
        );
        await enqueueSync(c, reqs);
        return {
          keys: keys.rowCount ?? 0,
          grants: grants.rowCount ?? 0,
          shares: shares.rowCount ?? 0,
          invitations: inv.rowCount ?? 0,
        };
      },
      this.role,
    );
    await this.redis.set(WM, String(now.getTime()));
    const replayed = await applySync(this.redis, this.pool, this.role ? { role: this.role } : {});
    return { ...out, replayed };
  }
}
