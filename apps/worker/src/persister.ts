/**
 * Persister (SPEC §2.6) : consomme l'outbox `P ob` de chaque org (groupe `persister`) et
 * l'applique au miroir PostgreSQL de façon idempotente, puis XACK et XTRIM MINID.
 */
import { createHash } from 'node:crypto';
import { OrgKeys } from '@kerno/bus';
import { type pg, withOrg } from '@kerno/db';
import type { Redis } from 'iovalkey';
import { type AuditRow, appendAudit } from './audit.ts';

export const GROUP = 'persister';
const DAY = 86_400_000;

type Entry = [id: string, fields: string[]];

export interface PersisterOptions {
  redis: Redis;
  pool: pg.Pool;
  consumer?: string;
  batch?: number;
  /** Rôle PostgreSQL pris pour les écritures (RLS). */
  role?: string;
  claimIdleMs?: number;
}

const ACTIONS: Record<string, string> = {
  write: 'topic.write',
  append: 'topic.append',
  delete: 'topic.delete',
  expire: 'topic.expire',
  claim: 'topic.claim',
  claim_renew: 'topic.claim_renew',
  release: 'topic.release',
  read_external: 'topic.read_external',
  read: 'topic.read',
  list: 'topic.list',
  denied: 'topic.denied',
};

function actor(by: string | undefined): { type: AuditRow['actor_type']; id: string | null } {
  if (!by) return { type: 'system', id: null };
  const t = by[0];
  const id = by.slice(2);
  return {
    type: t === 'k' ? 'api_key' : t === 'u' ? 'user' : t === 'a' ? 'service_account' : 'system',
    id: id || null,
  };
}

const fieldsOf = (fl: string[]) => {
  const f: Record<string, string> = {};
  for (let i = 0; i < fl.length; i += 2) f[fl[i]!] = fl[i + 1]!;
  return f;
};

const nextId = (id: string) => {
  const [ms, seq] = id.split('-');
  return `${ms}-${BigInt(seq!) + 1n}`;
};

export class Persister {
  private readonly consumer: string;
  private readonly batch: number;
  private readonly role: string | undefined;
  private readonly claimIdleMs: number;
  private readonly groups = new Set<string>();

  constructor(private readonly o: PersisterOptions) {
    this.consumer = o.consumer ?? `w-${process.pid}`;
    this.batch = o.batch ?? 500;
    this.role = o.role;
    this.claimIdleMs = o.claimIdleMs ?? 30_000;
  }

  private async ensureGroup(k: OrgKeys) {
    if (this.groups.has(k.orgId)) return;
    try {
      await this.o.redis.xgroup('CREATE', k.ob, GROUP, '0', 'MKSTREAM');
    } catch (e) {
      if (!String(e).includes('BUSYGROUP')) throw e;
    }
    this.groups.add(k.orgId);
  }

  /** Traite un lot pour une org. Retourne le nombre d'entrées appliquées. */
  async step(orgId: string): Promise<number> {
    const k = new OrgKeys(orgId);
    await this.ensureGroup(k);
    const r = this.o.redis;
    // 1) Reprise des entrées en souffrance (consommateur mort) après claimIdleMs
    const ac = (await r.xautoclaim(
      k.ob,
      GROUP,
      this.consumer,
      this.claimIdleMs,
      '0',
      'COUNT',
      this.batch,
    )) as unknown as [string, Entry[]];
    let entries: Entry[] = (ac?.[1] ?? []).filter((e) => e?.[1]);
    // 2) Nouvelles entrées
    if (!entries.length) {
      const got = (await r.xreadgroup(
        'GROUP',
        GROUP,
        this.consumer,
        'COUNT',
        this.batch,
        'STREAMS',
        k.ob,
        '>',
      )) as [string, Entry[]][] | null;
      entries = got?.[0]?.[1] ?? [];
    }
    if (!entries.length) return 0;
    await this.apply(orgId, entries);
    const ids = entries.map((e) => e[0]);
    await r.xack(k.ob, GROUP, ...ids);
    // 3) Élagage : tout ce qui précède la plus ancienne entrée non acquittée
    // (sans souffrance : tout ce qui a été délivré au groupe, donc acquitté)
    const pend = (await r.xpending(k.ob, GROUP)) as [number, string | null, string | null, unknown];
    let minId: string;
    if (pend[0] > 0 && pend[1]) minId = pend[1];
    else {
      const groups = (await r.xinfo('GROUPS', k.ob)) as (string | number)[][];
      const g = groups.find((x) => x[1] === GROUP);
      const last = g
        ? String(g[g.indexOf('last-delivered-id') + 1])
        : ids.reduce((a, b) => (cmpId(a, b) >= 0 ? a : b));
      minId = nextId(last);
    }
    await r.xtrim(k.ob, 'MINID', minId);
    return entries.length;
  }

  /** Vide l'outbox d'une org (tests, arrêt propre). */
  async drain(orgId: string): Promise<number> {
    let n = 0;
    for (;;) {
      const s = await this.step(orgId);
      if (!s) return n;
      n += s;
    }
  }

  private async apply(orgId: string, entries: Entry[]) {
    const k = new OrgKeys(orgId);
    const rrd = Number((await this.o.redis.hget(k.cfg, 'rrd')) ?? 30);
    await withOrg(
      this.o.pool,
      orgId,
      async (c) => {
        // Audit dédoublonné par (request_id, op) : un lot rejoué ne crée pas de doublon.
        const rids = entries.map((e) => fieldsOf(e[1]).rid).filter((x): x is string => !!x);
        const seen = new Set<string>();
        if (rids.length) {
          const q = await c.query<{ request_id: string; op: string; resource: string }>(
            `SELECT request_id, details->>'op' AS op, resource FROM kerno.audit_log
            WHERE org_id = $1 AND request_id = ANY($2)`,
            [orgId, rids],
          );
          for (const x of q.rows) seen.add(`${x.request_id}|${x.op}|${x.resource}`);
        }
        const audit: AuditRow[] = [];
        const foreign = new Map<string, AuditRow[]>();
        let maxV = 0;
        for (const [id, fl] of entries) {
          const f = fieldsOf(fl);
          const at = new Date(Number(f.at ?? id.split('-')[0]));
          const p = f.p!;
          const who = actor(f.by);
          const v = f.v !== undefined ? Number(f.v) : null;
          switch (f.op) {
            case 'write': {
              maxV = Math.max(maxV, v!);
              const sha = Buffer.from(f.h!, 'hex');
              const ex = Number(f.ex ?? 0);
              await c.query(
                `INSERT INTO kerno.topics (org_id, path, version, content, content_type, size_bytes, content_sha256,
                 created_at, updated_at, updated_by, updated_by_org, expires_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11)
               ON CONFLICT (org_id, path) DO UPDATE SET version = EXCLUDED.version, content = EXCLUDED.content,
                 content_type = EXCLUDED.content_type, size_bytes = EXCLUDED.size_bytes,
                 content_sha256 = EXCLUDED.content_sha256, updated_at = EXCLUDED.updated_at,
                 updated_by = EXCLUDED.updated_by, updated_by_org = EXCLUDED.updated_by_org,
                 expires_at = EXCLUDED.expires_at
               WHERE kerno.topics.version < EXCLUDED.version`,
                [
                  orgId,
                  p,
                  v,
                  f.c ?? '',
                  f.ct,
                  Number(f.sz ?? 0),
                  sha,
                  at,
                  f.by,
                  f.bo,
                  ex > 0 ? new Date(ex) : null,
                ],
              );
              const purge = new Date(
                Math.min(at.getTime() + rrd * DAY, ex > 0 ? ex : Number.MAX_SAFE_INTEGER),
              );
              await c.query(
                `INSERT INTO kerno.topic_revisions (org_id, version, path, previous_version, content, content_type,
                 content_sha256, written_by, written_by_org, written_at, purge_after)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
                [orgId, v, p, Number(f.pv ?? 0), f.c ?? '', f.ct, sha, f.by, f.bo, at, purge],
              );
              break;
            }
            case 'append': {
              const sid = f.id!;
              const occurred = new Date(Number(sid.split('-')[0]));
              await c.query(
                `INSERT INTO kerno.topic_events (org_id, path, stream_id, occurred_at, entry, entry_sha256, written_by,
                 written_by_org, purge_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
                [
                  orgId,
                  p,
                  sid,
                  occurred,
                  f.d ?? '',
                  f.h
                    ? Buffer.from(f.h, 'hex')
                    : createHash('sha256')
                        .update(f.d ?? '')
                        .digest(),
                  f.by,
                  f.bo,
                  new Date(occurred.getTime() + rrd * DAY),
                ],
              );
              break;
            }
            case 'delete':
              // Effacement (RGPD art. 17) : état, révisions et journal du chemin.
              await c.query('DELETE FROM kerno.topics WHERE org_id = $1 AND path = $2 AND version <= $3', [
                orgId,
                p,
                v ?? 0,
              ]);
              await c.query(
                'DELETE FROM kerno.topic_revisions WHERE org_id = $1 AND path = $2 AND version <= $3',
                [orgId, p, v ?? 0],
              );
              await c.query(
                'DELETE FROM kerno.topic_events WHERE org_id = $1 AND path = $2 AND occurred_at <= $3',
                [orgId, p, at],
              );
              break;
            case 'expire':
              if (v && v > 0)
                await c.query('DELETE FROM kerno.topics WHERE org_id = $1 AND path = $2 AND version <= $3', [
                  orgId,
                  p,
                  v,
                ]);
              break;
            default:
              break; // claim / claim_renew / release : audit seul
          }
          const action = ACTIONS[f.op ?? ''];
          if (action && !(f.rid && seen.has(`${f.rid}|${f.op}|${p}`))) {
            const details: Record<string, unknown> = { op: f.op, stream_id: id };
            if (f.op === 'append') details.entry_id = f.id;
            if (f.forced === '1') details.forced = true;
            if (f.drift === '1') details.drift = true;
            if (f.via) details.via = f.via;
            if (f.n !== undefined) details.count = Number(f.n);
            if (f.code) details.code = f.code;
            if (f.need) details.required = f.need.split(',');
            audit.push({
              org_id: orgId,
              occurred_at: at,
              actor_type: who.type,
              actor_id: who.id,
              actor_org_id: f.bo ?? null,
              action,
              resource: p,
              topic_version: v && v > 0 ? v : null,
              content_sha256: f.h ? Buffer.from(f.h, 'hex') : null,
              outcome: f.op === 'denied' ? 'denied' : 'success',
              request_id: f.rid ?? null,
              details,
            });
            if (f.rid) seen.add(`${f.rid}|${f.op}|${p}`);
            // Action d'un partenaire : tracée aussi chez l'acteur (M4-CA-16).
            if (f.bo && f.bo !== orgId) {
              const rows = foreign.get(f.bo) ?? [];
              rows.push({
                ...audit[audit.length - 1]!,
                org_id: f.bo,
                details: { ...details, owner_org_id: orgId },
              });
              foreign.set(f.bo, rows);
            }
          }
        }
        if (maxV > 0) {
          await c.query(
            `INSERT INTO kerno.org_seq_floor (org_id, max_version) VALUES ($1, $2)
           ON CONFLICT (org_id) DO UPDATE SET max_version = GREATEST(kerno.org_seq_floor.max_version, EXCLUDED.max_version),
             updated_at = now()`,
            [orgId, maxV],
          );
        }
        await appendAudit(c, orgId, audit);
        for (const fo of [...foreign.keys()].sort()) {
          const rows = foreign.get(fo)!;
          await c.query('SELECT set_config($1, $2, true)', ['kerno.org_id', fo]);
          const ex = await c.query<{ k: string }>(
            `SELECT request_id || '|' || (details->>'op') || '|' || resource AS k FROM kerno.audit_log
              WHERE org_id = $1 AND request_id = ANY($2)`,
            [fo, rows.map((r) => r.request_id).filter(Boolean)],
          );
          const dup = new Set(ex.rows.map((x) => x.k));
          const fresh = rows.filter(
            (r) => !r.request_id || !dup.has(`${r.request_id}|${r.details.op}|${r.resource}`),
          );
          const known = await c.query('SELECT 1 FROM kerno.orgs WHERE id = $1', [fo]);
          if (known.rowCount) await appendAudit(c, fo, fresh);
        }
        await c.query('SELECT set_config($1, $2, true)', ['kerno.org_id', orgId]);
      },
      this.role,
    );
  }
}

export function cmpId(a: string, b: string): number {
  const [am, as] = a.split('-').map(BigInt) as [bigint, bigint];
  const [bm, bs] = b.split('-').map(BigInt) as [bigint, bigint];
  return am === bm ? (as === bs ? 0 : as < bs ? -1 : 1) : am < bm ? -1 : 1;
}
