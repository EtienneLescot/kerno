// biome-ignore-all lint/suspicious/noExplicitAny: objets Stripe et lignes SQL dynamiques, validés à l'usage
/**
 * Journal d'audit chaîné (SPEC §1.8) : hash = SHA-256(prev_hash ‖ canonical_json(ligne)),
 * canonical_json = JSON à clés triées sans espaces (sous-ensemble RFC 8785 suffisant pour nos types).
 */
import { createHash } from 'node:crypto';
import type { pg } from '@kerno/db';

export interface AuditRow {
  org_id: string;
  occurred_at: Date;
  actor_type: 'user' | 'api_key' | 'service_account' | 'system' | 'stripe' | 'support';
  actor_id: string | null;
  actor_org_id: string | null;
  action: string;
  resource: string | null;
  topic_version: number | null;
  content_sha256: Buffer | null;
  outcome: 'success' | 'denied' | 'conflict' | 'error';
  request_id: string | null;
  details: Record<string, unknown>;
}

export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}

function hashable(r: AuditRow, seq: number) {
  return {
    org_id: r.org_id,
    seq,
    occurred_at: r.occurred_at.toISOString(),
    actor_type: r.actor_type,
    actor_id: r.actor_id,
    actor_org_id: r.actor_org_id,
    action: r.action,
    resource: r.resource,
    topic_version: r.topic_version === null ? null : String(r.topic_version),
    content_sha256: r.content_sha256 ? r.content_sha256.toString('hex') : null,
    outcome: r.outcome,
    request_id: r.request_id,
    details: r.details,
  };
}

export const ZERO_HASH = Buffer.alloc(32);

export const chainHash = (prev: Buffer, r: AuditRow, seq: number) =>
  createHash('sha256')
    .update(prev)
    .update(canonicalJson(hashable(r, seq)))
    .digest();

/** Ajoute des lignes d'audit pour une org dans la transaction courante (verrou sur audit_heads). */
export async function appendAudit(c: pg.PoolClient, orgId: string, rows: AuditRow[]): Promise<void> {
  if (!rows.length) return;
  await c.query(
    'INSERT INTO kerno.audit_heads (org_id, seq, hash) VALUES ($1, 0, $2) ON CONFLICT DO NOTHING',
    [orgId, ZERO_HASH],
  );
  const h = await c.query<{ seq: string; hash: Buffer }>(
    'SELECT seq, hash FROM kerno.audit_heads WHERE org_id = $1 FOR UPDATE',
    [orgId],
  );
  let seq = Number(h.rows[0]!.seq);
  let prev = h.rows[0]!.hash;
  const vals: unknown[] = [];
  const tuples: string[] = [];
  for (const r of rows) {
    seq++;
    const hash = chainHash(prev, r, seq);
    const b = vals.length;
    tuples.push(`(${Array.from({ length: 15 }, (_, i) => `$${b + i + 1}`).join(',')})`);
    vals.push(
      orgId,
      seq,
      r.occurred_at,
      r.actor_type,
      r.actor_id,
      r.actor_org_id,
      r.action,
      r.resource,
      r.topic_version,
      r.content_sha256,
      r.outcome,
      r.request_id,
      JSON.stringify(r.details),
      prev,
      hash,
    );
    prev = hash;
  }
  await c.query(
    `INSERT INTO kerno.audit_log (org_id, seq, occurred_at, actor_type, actor_id, actor_org_id, action, resource,
       topic_version, content_sha256, outcome, request_id, details, prev_hash, hash) VALUES ${tuples.join(',')}`,
    vals,
  );
  await c.query('UPDATE kerno.audit_heads SET seq = $2, hash = $3, updated_at = now() WHERE org_id = $1', [
    orgId,
    seq,
    prev,
  ]);
}

/**
 * Recalcule la chaîne d'une org ; retourne la première séquence rompue, ou null. Après une purge de
 * rétention, la vérification part de l'ancre : la première ligne restante doit avoir pour prev_hash
 * le hash attesté par l'événement `audit.purged` (through_seq = seq − 1) présent dans la chaîne.
 */
export async function verifyAudit(c: pg.PoolClient | pg.Pool, orgId: string): Promise<number | null> {
  return (await verifyAuditDetailed(c, orgId)).firstBroken;
}

export async function verifyAuditDetailed(
  c: pg.PoolClient | pg.Pool,
  orgId: string,
): Promise<{ firstBroken: number | null; checked: number; anchorSeq: number }> {
  const r = await c.query(
    `SELECT seq, occurred_at, actor_type, actor_id, actor_org_id, action, resource, topic_version, content_sha256,
            outcome, request_id, details, prev_hash, hash
       FROM kerno.audit_log WHERE org_id = $1 ORDER BY seq`,
    [orgId],
  );
  if (!r.rows.length) return { firstBroken: null, checked: 0, anchorSeq: 0 };
  const first = r.rows[0];
  let prev = ZERO_HASH;
  let expect = 1;
  if (Number(first.seq) > 1) {
    const anchor = Buffer.from(first.prev_hash);
    const through = Number(first.seq) - 1;
    const attested = r.rows.some(
      (x) =>
        x.action === 'audit.purged' &&
        Number(x.details?.through_seq) === through &&
        x.details?.anchor_hash === anchor.toString('hex'),
    );
    if (!attested) return { firstBroken: Number(first.seq), checked: 0, anchorSeq: through };
    prev = anchor;
    expect = Number(first.seq);
  }
  const anchorSeq = expect - 1;
  let checked = 0;
  for (const x of r.rows) {
    const seq = Number(x.seq);
    if (seq !== expect || !Buffer.from(x.prev_hash).equals(prev))
      return { firstBroken: seq, checked, anchorSeq };
    const row: AuditRow = {
      org_id: orgId,
      occurred_at: x.occurred_at,
      actor_type: x.actor_type,
      actor_id: x.actor_id,
      actor_org_id: x.actor_org_id,
      action: x.action,
      resource: x.resource,
      topic_version: x.topic_version === null ? null : Number(x.topic_version),
      content_sha256: x.content_sha256,
      outcome: x.outcome,
      request_id: x.request_id,
      details: x.details,
    };
    const h = chainHash(prev, row, seq);
    if (!h.equals(Buffer.from(x.hash))) return { firstBroken: seq, checked, anchorSeq };
    prev = h;
    expect++;
    checked++;
  }
  return { firstBroken: null, checked, anchorSeq };
}

export interface NdjsonVerifyResult {
  ok: boolean;
  checked: number;
  orgId: string | null;
  firstSeq: number | null;
  lastSeq: number | null;
  /** Hash de départ (ancre) : prev_hash de la première ligne de l'export. */
  anchor: string | null;
  lastHash: string | null;
  firstBrokenSeq?: number;
  reason?: string;
}

/**
 * Vérification hors ligne d'un export NDJSON (`GET …/audit/export`, archive quotidienne) : continuité
 * des séquences, chaînage prev_hash → hash et recalcul de chaque hash. Utilisé par `kerno-audit-verify`.
 */
export function verifyNdjson(lines: Iterable<string>): NdjsonVerifyResult {
  const out: NdjsonVerifyResult = {
    ok: true,
    checked: 0,
    orgId: null,
    firstSeq: null,
    lastSeq: null,
    anchor: null,
    lastHash: null,
  };
  let prev: string | null = null;
  let expect: number | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let x: Record<string, any>;
    try {
      x = JSON.parse(line);
    } catch {
      return { ...out, ok: false, reason: `invalid JSON at line ${out.checked + 1}` };
    }
    const seq = Number(x.seq);
    if (out.orgId === null) {
      out.orgId = x.org_id;
      out.firstSeq = seq;
      out.anchor = x.prev_hash;
      prev = x.prev_hash;
      expect = seq;
    }
    if (x.org_id !== out.orgId)
      return { ...out, ok: false, firstBrokenSeq: seq, reason: 'mixed organizations' };
    if (seq !== expect)
      return { ...out, ok: false, firstBrokenSeq: seq, reason: `sequence gap (expected ${expect})` };
    if (x.prev_hash !== prev) return { ...out, ok: false, firstBrokenSeq: seq, reason: 'prev_hash mismatch' };
    const row: AuditRow = {
      org_id: x.org_id,
      occurred_at: new Date(x.occurred_at),
      actor_type: x.actor_type,
      actor_id: x.actor_id,
      actor_org_id: x.actor_org_id,
      action: x.action,
      resource: x.resource,
      topic_version:
        x.topic_version === null || x.topic_version === undefined ? null : Number(x.topic_version),
      content_sha256: x.content_sha256 ? Buffer.from(x.content_sha256, 'hex') : null,
      outcome: x.outcome,
      request_id: x.request_id,
      details: x.details ?? {},
    };
    const h = chainHash(Buffer.from(prev!, 'hex'), row, seq).toString('hex');
    if (h !== x.hash) return { ...out, ok: false, firstBrokenSeq: seq, reason: 'hash mismatch' };
    prev = h;
    expect = seq + 1;
    out.checked++;
    out.lastSeq = seq;
    out.lastHash = h;
  }
  return out;
}
