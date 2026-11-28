import { randomBytes } from 'node:crypto';
import { createPool, type pg } from '@kerno/db';
import pgmod from 'pg';
import { ADMIN_URL, dbUrl, TEMPLATE } from './global-setup.ts';

export { ADMIN_URL, dbUrl, TEMPLATE };

/**
 * DROP … WITH (FORCE) sous un compte non superutilisateur (CI serverless-sql) échoue en 42501 si un
 * processus d'un autre rôle, typiquement un worker autovacuum lancé sur la base clonée, y est
 * connecté : il se termine de lui-même en quelques centaines de millisecondes, on réessaie.
 */
async function dropDb(name: string) {
  for (let attempt = 0; ; attempt++) {
    const d = new pgmod.Client({ connectionString: ADMIN_URL });
    await d.connect();
    try {
      await d.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== '42501' || attempt >= 20) throw e;
    } finally {
      await d.end();
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Clone la base modèle ; retourne un pool superutilisateur et la fonction de nettoyage. */
export async function freshDb(): Promise<{
  pool: pg.Pool;
  url: string;
  name: string;
  drop: () => Promise<void>;
}> {
  const name = `kerno_t_${randomBytes(5).toString('hex')}`;
  const c = new pgmod.Client({ connectionString: ADMIN_URL });
  await c.connect();
  await c.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE}`);
  await c.end();
  const url = dbUrl(name);
  const pool = createPool(url, 20);
  return {
    pool,
    url,
    name,
    drop: async () => {
      await pool.end();
      await dropDb(name);
    },
  };
}

/** Base vide (non migrée) pour les tests de migrations. */
export async function emptyDb() {
  const name = `kerno_t_${randomBytes(5).toString('hex')}`;
  const c = new pgmod.Client({ connectionString: ADMIN_URL });
  await c.connect();
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  return {
    url: dbUrl(name),
    drop: async () => {
      await dropDb(name);
    },
  };
}
