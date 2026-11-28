/**
 * Prépare une base modèle migrée + seedée ; chaque fichier de test clone cette base
 * (CREATE DATABASE … TEMPLATE …) pour une isolation totale sans coût de migration.
 */
import { join } from 'node:path';
import { MIGRATIONS_DIR, migrateUp, runSqlFile, SEEDS_DIR } from '@kerno/db';
import pg from 'pg';

export const ADMIN_URL = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
export const TEMPLATE = 'kerno_test_template';

export function dbUrl(name: string) {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  return u.toString();
}

export default async function setup() {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  // Bases de test orphelines d'une exécution précédente
  const old = await c.query<{ datname: string }>(
    "SELECT datname FROM pg_database WHERE datname LIKE 'kerno_t_%' OR datname = $1",
    [TEMPLATE],
  );
  for (const r of old.rows)
    await c.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(r.datname)} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${TEMPLATE}`);
  await c.end();
  await migrateUp(dbUrl(TEMPLATE), MIGRATIONS_DIR);
  await runSqlFile(dbUrl(TEMPLATE), join(SEEDS_DIR, '0001_pricing.sql'));
  // Stockage chaud sur PostgreSQL (KV_BACKEND=postgres) : une base partagée par tous les fichiers,
  // comme l'instance Valkey partagée (les clés sont préfixées par des org_id aléatoires).
  if (process.env.KV_BACKEND === 'postgres') {
    const a = new pg.Client({ connectionString: ADMIN_URL });
    await a.connect();
    await a.query(`DROP DATABASE IF EXISTS ${KV_DB} WITH (FORCE)`);
    await a.query(`CREATE DATABASE ${KV_DB} TEMPLATE ${TEMPLATE}`);
    await a.end();
  }
}

export const KV_DB = 'kerno_kv_test';
