/**
 * Rétention et minimisation (SPEC §1.8, §5.6) — rôle `kerno_retention` :
 *  - purge de l'audit au-delà de la rétention du compte (préfixe de séquence entièrement hors
 *    rétention), événement chaîné `audit.purged` {through_seq, anchor_hash} qui devient l'ancre ;
 *  - purge des révisions et événements de topics (`purge_after`) ;
 *  - troncature des IP de l'audit après 90 jours (/24 IPv4, /48 IPv6) ;
 *  - archive quotidienne NDJSON de l'audit des comptes payants vers Object Storage (Object Lock) ;
 *  - purge définitive des organisations `deleting` depuis 30 jours (SPEC §4.5) : résiliation de
 *    l'abonnement Stripe (facture finale de l'usage déjà transmis), effacement Valkey (`kn:{org}:*`),
 *    suppression PostgreSQL en cascade (y compris l'audit en base ; les archives sous Object Lock
 *    restent jusqu'à leur échéance légale, documenté dans le DPA).
 */
import { appendAudit } from '@kerno/audit';
import { EXP_ORGS } from '@kerno/bus';
import { dayId } from '@kerno/core';
import { assumeRole, type pg, withOrg } from '@kerno/db';
import type { Redis } from 'iovalkey';
import { type LockMode, type S3Options, s3Put } from './s3.ts';

const DAY = 86_400_000;

/** Sous-ensemble du client Stripe utilisé par la purge. */
export interface SubscriptionApi {
  request(
    method: 'DELETE',
    path: string,
    body: { invoice_now: boolean; prorate: boolean },
    opts: { idempotencyKey: string },
  ): Promise<unknown>;
}

export interface RetentionOptions {
  pool: pg.Pool;
  redis?: Redis;
  role?: string;
  clock?: () => Date;
  ipRetentionDays?: number;
  archive?: { s3: S3Options; lockDays: number; lockMode?: LockMode };
  /** Délai de grâce avant purge d'une org `deleting` (30 jours). */
  deletionGraceDays?: number;
  /**
   * Client de facturation (instance hébergée) : résiliation de l'abonnement avant la purge. Absent,
   * une org encore abonnée voit sa purge reportée ; sans facturation, aucune n'a d'abonnement.
   */
  stripe?: SubscriptionApi;
  log?: (o: Record<string, unknown>) => void;
}

export class Retention {
  private readonly clock: () => Date;
  constructor(private readonly o: RetentionOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  async run() {
    const archived = this.o.archive ? await this.archiveDay(new Date(this.clock().getTime() - DAY)) : 0;
    const audit = await this.purgeAudit();
    const history = await this.purgeTopicHistory();
    const ips = await this.minimizeIps();
    const purgedOrgs = await this.purgeDeletedOrgs();
    return { archived, audit, history, ips, purgedOrgs };
  }

  /** Purge définitive des orgs en `deleting` depuis plus du délai de grâce. Idempotente. */
  async purgeDeletedOrgs(): Promise<string[]> {
    const cutoff = new Date(this.clock().getTime() - (this.o.deletionGraceDays ?? 30) * DAY);
    const due = await this.o.pool.query<{ id: string; sub: string | null; sub_status: string | null }>(
      `SELECT o.id, b.stripe_subscription_id AS sub, b.stripe_subscription_status AS sub_status
         FROM kerno.orgs o LEFT JOIN kerno.billing_configs b ON b.org_id = o.id
        WHERE o.status = 'deleting' AND o.deletion_requested_at <= $1 ORDER BY o.deletion_requested_at`,
      [cutoff],
    );
    const done: string[] = [];
    for (const o of due.rows) {
      try {
        if (o.sub && this.o.stripe && o.sub_status !== 'canceled') {
          try {
            await this.o.stripe.request(
              'DELETE',
              `/v1/subscriptions/${encodeURIComponent(o.sub)}`,
              { invoice_now: true, prorate: false },
              { idempotencyKey: `purge-${o.id}` },
            );
          } catch (e) {
            // Déjà résilié côté Stripe : on poursuit ; toute autre erreur reporte la purge.
            if ((e as { status?: number }).status !== 404) throw e;
          }
        } else if (o.sub && !this.o.stripe && o.sub_status !== 'canceled') {
          this.o.log?.({ level: 'warn', msg: 'org purge deferred: stripe not configured', org: o.id });
          continue;
        }
        if (this.o.redis) await this.unlinkOrgKeys(o.id);
        const c = await this.o.pool.connect();
        try {
          await c.query('BEGIN');
          await assumeRole(c, this.o.role);
          // Revérification atomique : une annulation de dernière minute l'emporte (aucune ligne supprimée).
          const del = await c.query(
            "DELETE FROM kerno.orgs WHERE id = $1 AND status = 'deleting' AND deletion_requested_at <= $2",
            [o.id, cutoff],
          );
          if (!del.rowCount) {
            await c.query('ROLLBACK');
            continue;
          }
          await c.query('DELETE FROM kerno.audit_log WHERE org_id = $1', [o.id]);
          await c.query('DELETE FROM kerno.audit_heads WHERE org_id = $1', [o.id]);
          await c.query('DELETE FROM auth.organization WHERE id = $1', [o.id]);
          await c.query('COMMIT');
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          c.release();
        }
        // Les clés recréées entre-temps (aucune écriture possible en `deleting`) sont effacées aussi.
        if (this.o.redis) await this.unlinkOrgKeys(o.id);
        this.o.log?.({ msg: 'org purged', org: o.id });
        done.push(o.id);
      } catch (e) {
        this.o.log?.({
          level: 'error',
          msg: 'org purge failed',
          org: o.id,
          err: String((e as Error)?.message ?? e),
        });
      }
    }
    return done;
  }

  private async unlinkOrgKeys(orgId: string) {
    const redis = this.o.redis!;
    let cursor = '0';
    do {
      const [next, keys] = await redis.scan(cursor, 'MATCH', `kn:{${orgId}}:*`, 'COUNT', 500);
      cursor = next;
      if (keys.length) await redis.unlink(...keys);
    } while (cursor !== '0');
    await redis.zrem(EXP_ORGS, orgId);
  }

  async purgeAudit(): Promise<{ orgs: number; rows: number }> {
    const now = this.clock();
    const orgs = await this.o.pool.query<{ org_id: string; days: number }>(
      'SELECT org_id, audit_retention_days AS days FROM kerno.billing_configs ORDER BY org_id',
    );
    let n = 0;
    let rows = 0;
    for (const { org_id: orgId, days } of orgs.rows) {
      const cutoff = new Date(now.getTime() - days * DAY);
      const deleted = await withOrg(
        this.o.pool,
        orgId,
        async (c) => {
          const b = await c.query<{ through: string | null }>(
            `SELECT COALESCE((SELECT min(seq) FROM kerno.audit_log WHERE org_id = $1 AND occurred_at >= $2) - 1,
                             (SELECT max(seq) FROM kerno.audit_log WHERE org_id = $1)) AS through`,
            [orgId, cutoff],
          );
          const through = Number(b.rows[0]?.through ?? 0);
          const first = await c.query<{ s: string | null }>(
            'SELECT min(seq) AS s FROM kerno.audit_log WHERE org_id = $1',
            [orgId],
          );
          if (!through || !first.rows[0]?.s || Number(first.rows[0].s) > through) return 0;
          const anchor = await c.query<{ hash: Buffer }>(
            'SELECT hash FROM kerno.audit_log WHERE org_id = $1 AND seq = $2',
            [orgId, through],
          );
          const d = await c.query('DELETE FROM kerno.audit_log WHERE org_id = $1 AND seq <= $2', [
            orgId,
            through,
          ]);
          await appendAudit(c, orgId, [
            {
              org_id: orgId,
              occurred_at: now,
              actor_type: 'system',
              actor_id: null,
              actor_org_id: null,
              action: 'audit.purged',
              resource: null,
              topic_version: null,
              content_sha256: null,
              outcome: 'success',
              request_id: null,
              details: {
                through_seq: through,
                anchor_hash: anchor.rows[0]!.hash.toString('hex'),
                deleted: d.rowCount ?? 0,
                retention_days: days,
              },
            },
          ]);
          return d.rowCount ?? 0;
        },
        this.o.role,
      );
      if (deleted) {
        n++;
        rows += deleted;
      }
    }
    return { orgs: n, rows };
  }

  async purgeTopicHistory(): Promise<number> {
    const now = this.clock();
    return withOrg(
      this.o.pool,
      null,
      async (c) => {
        const a = await c.query('DELETE FROM kerno.topic_revisions WHERE purge_after < $1', [now]);
        const b = await c.query('DELETE FROM kerno.topic_events WHERE purge_after < $1', [now]);
        return (a.rowCount ?? 0) + (b.rowCount ?? 0);
      },
      this.o.role,
    );
  }

  async minimizeIps(): Promise<number> {
    const cutoff = new Date(this.clock().getTime() - (this.o.ipRetentionDays ?? 90) * DAY);
    return withOrg(
      this.o.pool,
      null,
      async (c) => {
        const r = await c.query(
          `UPDATE kerno.audit_log
              SET ip = set_masklen(network(set_masklen(ip, CASE WHEN family(ip) = 4 THEN 24 ELSE 48 END)),
                                   CASE WHEN family(ip) = 4 THEN 24 ELSE 48 END)
            WHERE occurred_at < $1 AND ip IS NOT NULL AND masklen(ip) > CASE WHEN family(ip) = 4 THEN 24 ELSE 48 END`,
          [cutoff],
        );
        return r.rowCount ?? 0;
      },
      this.o.role,
    );
  }

  /** Archive NDJSON du jour `day` (UTC) pour chaque compte payant ; idempotent (marqueur Valkey). */
  async archiveDay(day: Date): Promise<number> {
    const a = this.o.archive;
    if (!a) return 0;
    const d = dayId(day);
    const start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()));
    const end = new Date(start.getTime() + DAY);
    const orgs = await this.o.pool.query<{ org_id: string; days: number }>(
      `SELECT org_id, audit_retention_days AS days FROM kerno.billing_configs WHERE mode IN ('payg','enterprise')`,
    );
    let n = 0;
    for (const { org_id: orgId, days } of orgs.rows) {
      const marker = `kn:jobs:audit-archive:${orgId}:${d}`;
      if (this.o.redis && (await this.o.redis.exists(marker))) continue;
      const rows = await withOrg(
        this.o.pool,
        orgId,
        (c) =>
          c.query(
            `SELECT org_id, seq, occurred_at, actor_type, actor_id, actor_org_id, action, resource, topic_version,
                    encode(content_sha256, 'hex') AS content_sha256, outcome, request_id, details,
                    encode(prev_hash, 'hex') AS prev_hash, encode(hash, 'hex') AS hash
               FROM kerno.audit_log WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3 ORDER BY seq`,
            [orgId, start, end],
          ),
        this.o.role,
      );
      if (rows.rows.length) {
        const body = Buffer.from(
          rows.rows
            .map((x) =>
              JSON.stringify({
                ...x,
                seq: String(x.seq),
                occurred_at: new Date(x.occurred_at).toISOString(),
                topic_version: x.topic_version === null ? null : String(x.topic_version),
              }),
            )
            .map((l) => `${l}\n`)
            .join(''),
        );
        await s3Put(a.s3, `audit/${orgId}/${d.slice(0, 4)}/${d.slice(4, 6)}/${d}.ndjson`, body, {
          retainUntil: new Date(this.clock().getTime() + Math.max(a.lockDays, days) * DAY),
          lockMode: a.lockMode ?? 'GOVERNANCE',
        });
        n++;
      }
      await this.o.redis?.set(marker, '1', 'EX', 40 * 86400);
    }
    return n;
  }
}
