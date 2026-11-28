// M1-CA-03 : up → rollback jusqu'à zéro → up ; schéma final identique (empreinte du catalogue).
import { applied, loadMigrations, MIGRATIONS_DIR, migrateUp, rollback } from '@kerno/db';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emptyDb } from '../helpers/db.ts';

async function schemaFingerprint(url: string): Promise<string> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const parts: string[] = [];
  const q = async (sql: string) => (await c.query(sql)).rows.map((r) => JSON.stringify(r)).join('\n');
  parts.push(
    await q(`SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
                        FROM information_schema.columns WHERE table_schema IN ('auth','kerno')
                       ORDER BY 1,2,3`),
  );
  parts.push(
    await q(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d
                        FROM pg_constraint WHERE connamespace IN ('auth'::regnamespace,'kerno'::regnamespace)
                       ORDER BY 1,2`),
  );
  parts.push(
    await q(`SELECT schemaname, tablename, indexname, indexdef FROM pg_indexes
                       WHERE schemaname IN ('auth','kerno') ORDER BY 1,2,3`),
  );
  parts.push(
    await q(`SELECT schemaname, tablename, policyname, qual, with_check FROM pg_policies ORDER BY 1,2,3`),
  );
  parts.push(
    await q(`SELECT p.proname, pg_get_functiondef(p.oid) AS d FROM pg_proc p
                       WHERE p.pronamespace IN ('auth'::regnamespace,'kerno'::regnamespace) ORDER BY 1`),
  );
  parts.push(
    await q(`SELECT grantee, table_schema, table_name, privilege_type FROM information_schema.role_table_grants
                       WHERE table_schema IN ('auth','kerno') ORDER BY 1,2,3,4`),
  );
  await c.end();
  return parts.join('\n---\n');
}

describe('migrations roundtrip (M1-CA-03)', () => {
  let db: Awaited<ReturnType<typeof emptyDb>>;
  beforeAll(async () => {
    db = await emptyDb();
  });
  afterAll(async () => db.drop());

  it('applies, rolls back to zero, re-applies, with an identical schema', async () => {
    const all = loadMigrations(MIGRATIONS_DIR);
    expect(await migrateUp(db.url, MIGRATIONS_DIR)).toBe(all.length);
    const first = await schemaFingerprint(db.url);
    await rollback(db.url, MIGRATIONS_DIR, all.length);
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    expect((await applied(c)).size).toBe(0);
    const left = await c.query(
      `SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema IN ('auth','kerno')`,
    );
    expect(left.rows[0].n).toBe(0);
    await c.end();
    expect(await migrateUp(db.url, MIGRATIONS_DIR)).toBe(all.length);
    expect(await schemaFingerprint(db.url)).toBe(first);
    expect(await migrateUp(db.url, MIGRATIONS_DIR)).toBe(0); // idempotent
  });
});
