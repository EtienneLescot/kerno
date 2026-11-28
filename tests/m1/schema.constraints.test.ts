// M1-CA-06 : une vérification par contrainte métier.
import { createHash, randomBytes } from 'node:crypto';
import { uuidv7 } from '@kerno/core';
import type { pg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';
import { addUser, newOrg, rnd } from './fixtures.ts';

let db: Awaited<ReturnType<typeof freshDb>>;
let pool: pg.Pool;
let A: { id: string; slug: string };
let B: { id: string; slug: string };
let ownerA: string;

beforeAll(async () => {
  db = await freshDb();
  pool = db.pool;
  A = await newOrg(pool);
  B = await newOrg(pool);
  ownerA = await addUser(pool, A.id);
  await addUser(pool, B.id);
});
afterAll(async () => db.drop());

const fails = async (sql: string, params: unknown[], code?: string) => {
  const e = await pool.query(sql, params).then(
    () => null,
    (x: { code: string }) => x,
  );
  expect(e, sql).not.toBeNull();
  if (code) expect(e!.code).toBe(code);
};

async function share(grantor: string, grantee: string, status = 'active') {
  const r = await pool.query(
    `INSERT INTO kerno.shares (grantor_org_id, grantee_org_id, target_kind, status, label, invite_expires_at, accepted_at)
     VALUES ($1, $2, 'org', $3, $4, now() + interval '7 days', now()) RETURNING id`,
    [grantor, grantee, status, `s-${rnd()}`],
  );
  return r.rows[0].id as string;
}

async function apiKey(orgId: string, owner: { user?: string; sa?: string } = {}) {
  const r = await pool.query(
    `INSERT INTO kerno.api_keys (org_id, key_id, environment, secret_hash, pepper_version, name, owner_user_id, owner_service_account_id)
     VALUES ($1, $2, 'test', $3, 1, 'k', $4, $5) RETURNING id`,
    [
      orgId,
      Array.from(randomBytes(16), (b) => 'abcdefghijklmnopqrstuvwxyz234567'[b % 32]).join(''),
      createHash('sha256').update(rnd()).digest(),
      owner.user ?? null,
      owner.sa ?? null,
    ],
  );
  return r.rows[0].id as string;
}

const GRANT = `INSERT INTO kerno.grants (org_id, pattern, effect, perms, grantee_type, grantee_share_id, grantee_role, grantee_team_id, ops_billed_to)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`;

describe('schema constraints (M1-CA-06)', () => {
  it('share grant with admin bit is refused', async () => {
    const s = await share(A.id, B.id);
    await fails(GRANT, [A.id, 'proj/*', 'allow', 17, 'share', s, null, null, 'consumer'], '23514');
  });

  it('share grant on an @… pattern is refused', async () => {
    const s = await share(A.id, B.id);
    await fails(GRANT, [A.id, '@other/x', 'allow', 1, 'share', s, null, null, 'consumer'], '23514');
  });

  it('share grant referencing a share of another org is refused', async () => {
    const s = await share(B.id, A.id);
    await fails(GRANT, [A.id, 'proj/*', 'allow', 1, 'share', s, null, null, 'consumer'], '23503');
  });

  it('key with two owners is refused', async () => {
    const sa = (
      await pool.query(`INSERT INTO kerno.service_accounts (org_id, name) VALUES ($1, $2) RETURNING id`, [
        A.id,
        `sa-${rnd()}`,
      ])
    ).rows[0].id;
    await expect(apiKey(A.id, { user: ownerA, sa })).rejects.toMatchObject({ code: '23514' });
  });

  it('key owned by a non-member user is refused', async () => {
    const stranger = uuidv7();
    await pool.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'x', $2)`, [
      stranger,
      `s${rnd()}@example.eu`,
    ]);
    await expect(apiKey(A.id, { user: stranger })).rejects.toMatchObject({ code: '23503' });
  });

  it('grant to a team of another org is refused', async () => {
    const t = (
      await pool.query(`INSERT INTO auth.team (name, organization_id) VALUES ($1, $2) RETURNING id`, [
        `t-${rnd()}`,
        B.id,
      ])
    ).rows[0].id;
    await fails(GRANT, [A.id, 'proj/*', 'allow', 1, 'team', null, null, t, null], '23503');
  });

  it('share with grantee = grantor is refused', async () => {
    await expect(share(A.id, A.id)).rejects.toMatchObject({ code: '23514' });
  });

  it('org slug change is refused', async () => {
    await fails('UPDATE auth.organization SET slug = $2 WHERE id = $1', [A.id, `z-${rnd()}`], '23514');
  });

  it('deleting the last owner is refused', async () => {
    await fails(
      'DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2',
      [A.id, ownerA],
      '23514',
    );
  });

  it('share grant allow without ops_billed_to is refused; internal grant with ops_billed_to is refused', async () => {
    const s = await share(A.id, B.id);
    await fails(GRANT, [A.id, 'proj/*', 'allow', 1, 'share', s, null, null, null], '23514');
    await fails(GRANT, [A.id, 'proj/*', 'allow', 1, 'member_role', null, 'member', null, 'owner'], '23514');
    await pool.query(GRANT, [A.id, `ok-${rnd()}/*`, 'allow', 1, 'share', s, null, null, 'owner']);
    await pool.query(GRANT, [A.id, `ok-${rnd()}/*`, 'deny', 1, 'share', s, null, null, null]);
  });

  it('non-increasing or out-of-range alert thresholds are refused', async () => {
    for (const t of ['{80,50}', '{0,50}', '{50,101}', '{50,50}']) {
      await fails(
        'UPDATE kerno.billing_configs SET alert_thresholds = $2 WHERE org_id = $1',
        [A.id, t],
        '23514',
      );
    }
    await pool.query(`UPDATE kerno.billing_configs SET alert_thresholds = '{25,75,100}' WHERE org_id = $1`, [
      A.id,
    ]);
  });

  it('payg mode without Stripe identifiers is refused', async () => {
    await fails(`UPDATE kerno.billing_configs SET mode = 'payg' WHERE org_id = $1`, [A.id], '23514');
  });

  it('spend cap on a free account is refused', async () => {
    await fails(
      'UPDATE kerno.billing_configs SET monthly_spend_cap_cents = 1000 WHERE org_id = $1',
      [A.id],
      '23514',
    );
  });

  it('duplicate rollup (org, meter, granularity, window_id) is refused', async () => {
    const ins = `INSERT INTO kerno.usage_rollups (org_id, meter, granularity, window_id, period, window_start, window_end, quantity)
                 VALUES ($1, 'ops', 'hour', '2026112514', '202611', '2026-11-25T14:00Z', '2026-11-25T15:00Z', 10)`;
    await pool.query(ins, [A.id]);
    await fails(ins, [A.id], '23505');
  });
});
