/**
 * Exécuteur de migrations compatible dbmate (fichiers `-- migrate:up` / `-- migrate:down`,
 * table schema_migrations). En production, dbmate peut être utilisé indifféremment.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

export interface Migration {
  version: string;
  name: string;
  up: string;
  down: string;
}

export function loadMigrations(dir: string): Migration[] {
  const list = readMigrations(dir);
  // Deux fichiers au même numéro : le second serait sauté en silence (version déjà appliquée).
  const seen = new Map<string, string>();
  for (const m of list) {
    const other = seen.get(m.version);
    if (other) throw new Error(`duplicate migration version ${m.version}: ${other} and ${m.name}`);
    seen.set(m.version, m.name);
  }
  return list;
}

function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort()
    .map((f) => {
      const text = readFileSync(join(dir, f), 'utf8');
      const upIdx = text.indexOf('-- migrate:up');
      const downIdx = text.indexOf('-- migrate:down');
      if (upIdx < 0 || downIdx < 0) throw new Error(`${f}: missing migrate markers`);
      return {
        version: f.slice(0, 4),
        name: f.replace(/\.sql$/, ''),
        up: text.slice(upIdx + 13, downIdx),
        down: text.slice(downIdx + 15),
      };
    });
}

/**
 * Sans rôles (Serverless SQL : ni CREATE ROLE ni GRANT), les instructions GRANT/REVOKE de premier
 * niveau et la clause `AUTHORIZATION kerno_migrator` sont retirées ; le cloisonnement repose alors
 * sur la RLS et kerno.rls_bypass() (migration 0018).
 */
export function stripRoleStatements(sql: string): string {
  return sql
    .replace(/^\s*(GRANT|REVOKE)\b[^;]*;/gim, '')
    .replace(/\s+AUTHORIZATION\s+kerno_migrator\b/gi, '');
}

/** Rôles utilisables : forcé par DB_ROLE_MODE, sinon kerno_migrator existe et l'utilisateur peut le prendre. */
export async function rolesAvailable(c: pg.ClientBase): Promise<boolean> {
  if (process.env.DB_ROLE_MODE === 'setting') return false;
  if (process.env.DB_ROLE_MODE === 'sql') return true;
  const r = await c.query<{ ok: boolean }>(
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kerno_migrator')
                 THEN pg_has_role(current_user, 'kerno_migrator', 'USAGE')
                 ELSE (SELECT rolsuper OR rolcreaterole FROM pg_roles WHERE rolname = current_user) END AS ok`,
  );
  return !!r.rows[0]?.ok;
}

async function ensureTable(c: pg.ClientBase) {
  await c.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (version varchar(128) PRIMARY KEY)');
}

export async function applied(c: pg.ClientBase): Promise<Set<string>> {
  await ensureTable(c);
  const r = await c.query<{ version: string }>('SELECT version FROM public.schema_migrations');
  return new Set(r.rows.map((x) => x.version));
}

export async function migrateUp(
  url: string,
  dir: string,
  log: (m: string) => void = () => {},
): Promise<number> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  // Verrou de session : deux exécutions simultanées (CD + démarrage du worker) s'attendent.
  // (Non garanti derrière le pooler Serverless SQL : le CD exécute alors les migrations seul.)
  await c.query("SELECT pg_advisory_lock(hashtext('kerno.migrate'))");
  try {
    const roles = await rolesAvailable(c);
    if (!roles) log('roles unavailable: GRANT/REVOKE skipped, RLS + kerno.rls_bypass()');
    const done = await applied(c);
    let n = 0;
    for (const m of loadMigrations(dir)) {
      if (done.has(m.version)) continue;
      await c.query('BEGIN');
      try {
        await c.query(roles ? m.up : stripRoleStatements(m.up));
        await c.query('INSERT INTO public.schema_migrations(version) VALUES ($1)', [m.version]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${m.name} failed: ${(e as Error).message}`);
      }
      log(`applied ${m.name}`);
      n++;
    }
    return n;
  } finally {
    await c.end();
  }
}

export async function rollback(url: string, dir: string, steps = 1, log: (m: string) => void = () => {}) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    const done = await applied(c);
    const ms = loadMigrations(dir)
      .filter((m) => done.has(m.version))
      .reverse()
      .slice(0, steps);
    for (const m of ms) {
      await c.query('BEGIN');
      try {
        await c.query((await rolesAvailable(c)) ? m.down : stripRoleStatements(m.down));
        await c.query('DELETE FROM public.schema_migrations WHERE version = $1', [m.version]);
        await c.query('COMMIT');
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`rollback ${m.name} failed: ${(e as Error).message}`);
      }
      log(`rolled back ${m.name}`);
    }
    return ms.length;
  } finally {
    await c.end();
  }
}

export async function runSqlFile(url: string, file: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(readFileSync(file, 'utf8'));
  } finally {
    await c.end();
  }
}
