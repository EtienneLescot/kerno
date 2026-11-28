// M1-CA-07 : RLS par table tenante, en tant que kerno_control.
import { withOrg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';
import { newOrg } from './fixtures.ts';

// org_seq_floor n'est même pas accordée à kerno_control (refus de privilège, testé à part).
const roleFor = (_t: string) => 'kerno_control';
const TABLES = [
  'service_accounts',
  'api_keys',
  'grants',
  'org_domains',
  'topics',
  'topic_revisions',
  'topic_events',
  'audit_log',
  'billing_configs',
  'usage_rollups',
  'usage_periods',
  'billing_alerts',
  'orgs',
];

let db: Awaited<ReturnType<typeof freshDb>>;
let A: { id: string };
let B: { id: string };

beforeAll(async () => {
  db = await freshDb();
  A = await newOrg(db.pool, 'payg');
  B = await newOrg(db.pool, 'payg');
  // Données pour B (en superutilisateur, hors RLS)
  await db.pool.query(`INSERT INTO kerno.service_accounts (org_id, name) VALUES ($1, 'svc')`, [B.id]);
  await db.pool.query(
    `INSERT INTO kerno.api_keys (org_id, key_id, environment, secret_hash, pepper_version, name)
                       VALUES ($1, 'abcdefghijklmnop', 'test', $2, 1, 'k')`,
    [B.id, Buffer.alloc(32)],
  );
  await db.pool.query(
    `INSERT INTO kerno.org_domains (org_id, domain, verification_token) VALUES ($1, 'b.example.eu', 't')`,
    [B.id],
  );
  await db.pool.query(
    `INSERT INTO kerno.topics VALUES ($1,'p',1,'c','text/plain',1,$2,now(),now(),'k:x',$1,null)`,
    [B.id, Buffer.alloc(32)],
  );
  await db.pool.query(
    `INSERT INTO kerno.topic_revisions VALUES ($1,1,'p',0,'c','text/plain',$2,'k:x',$1,now(),now()+interval '1 day')`,
    [B.id, Buffer.alloc(32)],
  );
  await db.pool.query(
    `INSERT INTO kerno.topic_events VALUES ($1,'p','1-0',now(),'e',$2,'k:x',$1,now()+interval '1 day')`,
    [B.id, Buffer.alloc(32)],
  );
  await db.pool.query(
    `INSERT INTO kerno.audit_log (org_id, seq, occurred_at, actor_type, action, outcome, prev_hash, hash)
                       VALUES ($1, 1, now(), 'system', 'topic.write', 'success', $2, $2)`,
    [B.id, Buffer.alloc(32)],
  );
  await db.pool.query(
    `INSERT INTO kerno.usage_rollups (org_id, meter, granularity, window_id, period, window_start, window_end, quantity)
                       VALUES ($1,'ops','hour','2026112510','202611','2026-11-25T10:00Z','2026-11-25T11:00Z',1)`,
    [B.id],
  );
  await db.pool.query(`INSERT INTO kerno.usage_periods (org_id, period, meter) VALUES ($1,'202611','ops')`, [
    B.id,
  ]);
  await db.pool.query(
    `INSERT INTO kerno.billing_alerts (org_id, period, kind, spend_cents) VALUES ($1,'202611','threshold',1)`,
    [B.id],
  );
  await db.pool.query(`INSERT INTO kerno.org_seq_floor (org_id, max_version) VALUES ($1, 1)`, [B.id]);
  await db.pool.query(
    `INSERT INTO kerno.grants (org_id, pattern, perms, grantee_type, grantee_role) VALUES ($1,'*',1,'member_role','member')`,
    [B.id],
  );
  await db.pool.query(
    `INSERT INTO auth."user" (id, name, email) VALUES (gen_random_uuid(), 'u', 'u-rls@example.eu')`,
  );
});
afterAll(async () => db.drop());

describe('RLS isolation (M1-CA-07)', () => {
  it('superuser fixture actually has rows for B in every table', async () => {
    for (const t of [...TABLES, 'org_seq_floor']) {
      const col = t === 'orgs' ? 'id' : 'org_id';
      const r = await db.pool.query(`SELECT count(*)::int AS n FROM kerno.${t} WHERE ${col} = $1`, [B.id]);
      expect(r.rows[0].n, t).toBeGreaterThan(0);
    }
  });

  it.each(TABLES)('kerno_control in org A sees 0 rows of B in %s', async (t) => {
    const col = t === 'orgs' ? 'id' : 'org_id';
    const n = await withOrg(
      db.pool,
      A.id,
      async (c) =>
        (await c.query(`SELECT count(*)::int AS n FROM kerno.${t} WHERE ${col} = $1`, [B.id])).rows[0].n,
      roleFor(t),
    );
    expect(n).toBe(0);
  });

  it.each(TABLES)('without kerno.org_id, kerno_control sees 0 rows in %s', async (t) => {
    const n = await withOrg(
      db.pool,
      null,
      async (c) => (await c.query(`SELECT count(*)::int AS n FROM kerno.${t}`)).rows[0].n,
      roleFor(t),
    );
    expect(n).toBe(0);
  });

  it('inserting for B while scoped to A fails', async () => {
    const e = await withOrg(
      db.pool,
      A.id,
      (c) => c.query(`INSERT INTO kerno.service_accounts (org_id, name) VALUES ($1, 'evil')`, [B.id]),
      'kerno_control',
    ).then(
      () => null,
      (x: { code: string }) => x.code,
    );
    expect(e).toBe('42501');
    const e2 = await withOrg(
      db.pool,
      A.id,
      (c) => c.query(`UPDATE kerno.billing_configs SET rps = 1 WHERE org_id = $1 RETURNING org_id`, [B.id]),
      'kerno_control',
    );
    expect(e2.rowCount).toBe(0);
  });

  it('org_seq_floor is not readable at all by kerno_control', async () => {
    const code = await withOrg(
      db.pool,
      A.id,
      (c) => c.query('SELECT 1 FROM kerno.org_seq_floor'),
      'kerno_control',
    ).then(
      () => 'ok',
      (e: { code: string }) => e.code,
    );
    expect(code).toBe('42501');
  });

  it('A still sees its own rows', async () => {
    const n = await withOrg(
      db.pool,
      A.id,
      async (c) => (await c.query('SELECT count(*)::int AS n FROM kerno.billing_configs')).rows[0].n,
      'kerno_control',
    );
    expect(n).toBe(1);
  });
});
