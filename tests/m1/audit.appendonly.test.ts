// M1-CA-08 : UPDATE/DELETE sur audit_log refusés pour les rôles applicatifs.
import { withOrg } from '@kerno/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';
import { newOrg } from './fixtures.ts';

let db: Awaited<ReturnType<typeof freshDb>>;
let A: { id: string };
beforeAll(async () => {
  db = await freshDb();
  A = await newOrg(db.pool);
  await db.pool.query(
    `INSERT INTO kerno.audit_log (org_id, seq, occurred_at, actor_type, action, outcome, prev_hash, hash)
                       VALUES ($1, 1, now(), 'system', 'topic.write', 'success', $2, $2)`,
    [A.id, Buffer.alloc(32)],
  );
});
afterAll(async () => db.drop());

describe('audit append-only (M1-CA-08)', () => {
  it.each(['kerno_control', 'kerno_worker', 'kerno_readonly'])(
    '%s cannot UPDATE or DELETE audit_log',
    async (role) => {
      for (const sql of [
        `UPDATE kerno.audit_log SET outcome = 'error'`,
        'DELETE FROM kerno.audit_log',
        'TRUNCATE kerno.audit_log',
      ]) {
        const code = await withOrg(db.pool, A.id, (c) => c.query(sql), role).then(
          () => 'ok',
          (e: { code: string }) => e.code,
        );
        expect(code, `${role}: ${sql}`).toBe('42501');
      }
    },
  );

  it('kerno_worker can INSERT', async () => {
    await withOrg(
      db.pool,
      A.id,
      (c) =>
        c.query(
          `INSERT INTO kerno.audit_log (org_id, seq, occurred_at, actor_type, action, outcome, prev_hash, hash)
                       VALUES ($1, 2, now(), 'system', 'topic.write', 'success', $2, $2)`,
          [A.id, Buffer.alloc(32)],
        ),
      'kerno_worker',
    );
    const r = await db.pool.query('SELECT count(*)::int AS n FROM kerno.audit_log WHERE org_id = $1', [A.id]);
    expect(r.rows[0].n).toBe(2);
  });
});
