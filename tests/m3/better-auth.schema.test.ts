/** M3-CA-01 : le schéma attendu par Better Auth 1.7.20 correspond aux migrations (aucun écart). */
import { getMigrations } from 'better-auth/db/migration';
import { afterAll, describe, expect, it } from 'vitest';
import { authOptions, authPool, MemoryMailer } from '../../apps/control/src/auth.ts';
import { freshDb } from '../helpers/db.ts';

describe('Better Auth : schéma', () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const f of cleanup) await f();
  });

  it('getMigrations ne propose aucune table ni colonne sur une base migrée', async () => {
    const db = await freshDb();
    const pool = authPool(db.url);
    cleanup.push(async () => {
      await pool.end();
      await db.drop();
    });
    const opts = authOptions(
      {
        databaseUrl: db.url,
        baseURL: 'http://localhost:3000',
        secret: 's'.repeat(32),
        mailer: new MemoryMailer(),
      },
      pool,
    );
    const m = await getMigrations(opts, { throwOnUnsafe: false });
    expect(m.toBeCreated.map((t) => t.table)).toEqual([]);
    expect(m.toBeAdded.map((t) => [t.table, Object.keys(t.fields)])).toEqual([]);
  });
});
