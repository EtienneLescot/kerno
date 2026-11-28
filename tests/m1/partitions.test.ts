// M1-CA-09 : partitions du mois courant + 3 suivants ; job rejouable.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';

let db: Awaited<ReturnType<typeof freshDb>>;
beforeAll(async () => {
  db = await freshDb();
});
afterAll(async () => db.drop());

const expected = () => {
  const out: string[] = [];
  const d = new Date();
  for (let i = 0; i <= 3; i++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    out.push(`${m.getUTCFullYear()}${String(m.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
};

describe('monthly partitions (M1-CA-09)', () => {
  it('exist for audit_log and topic_events, and the job is idempotent', async () => {
    const job = `SELECT kerno.ensure_monthly_partitions('kerno.audit_log', 3), kerno.ensure_monthly_partitions('kerno.topic_events', 3)`;
    await db.pool.query(job);
    await db.pool.query(job);
    for (const parent of ['audit_log', 'topic_events']) {
      const r = await db.pool.query<{ relname: string }>(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = $1::regclass`,
        [`kerno.${parent}`],
      );
      const names = r.rows.map((x) => x.relname);
      for (const m of expected()) expect(names).toContain(`${parent}_${m}`);
    }
  });
});
