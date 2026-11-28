import { randomBytes } from 'node:crypto';
import { uuidv7 } from '@kerno/core';
import { createOrg, type pg } from '@kerno/db';

export const rnd = () => randomBytes(4).toString('hex');

/** Crée un utilisateur et l'ajoute comme owner de l'org. */
export async function addUser(pool: pg.Pool, orgId: string, role: 'owner' | 'admin' | 'member' = 'owner') {
  const id = uuidv7();
  await pool.query(`INSERT INTO auth."user" (id, name, email) VALUES ($1, 'u', $2)`, [
    id,
    `u${rnd()}@example.eu`,
  ]);
  await pool.query('INSERT INTO auth.member (organization_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    id,
    role,
  ]);
  return id;
}

export async function newOrg(
  pool: pg.Pool,
  mode: 'free' | 'payg' = 'free',
  extra: { spendCapCents?: number | null } = {},
) {
  const id = uuidv7();
  const slug = `o-${rnd()}`;
  await createOrg(pool, { id, slug, mode, ...extra });
  return { id, slug };
}
