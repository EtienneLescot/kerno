/**
 * Une connexion inactive coupée par le serveur (redémarrage, mise à l'échelle Serverless SQL, fin de
 * base en test) ne doit pas faire tomber le processus : chaque pool PostgreSQL écoute ses erreurs.
 */
import { createPool } from '@kerno/db';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authPool } from '../../apps/control/src/auth.ts';

/** Aucune connexion n'est ouverte : pg.Pool ne se connecte qu'à la première requête. */
const URL = 'postgres://kerno@127.0.0.1:1/kerno';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('pools PostgreSQL', () => {
  it.each<[string, () => pg.Pool]>([
    ['createPool', () => createPool(URL)],
    ['authPool (Better Auth)', () => authPool(URL)],
  ])('%s : une connexion inactive coupée est journalisée, pas levée', async (_name, make) => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const pool = make();
    const killed = Object.assign(new Error('terminating connection due to administrator command'), {
      code: '57P01',
    });
    expect(() => pool.emit('error', killed)).not.toThrow();
    expect(String(write.mock.calls[0]?.[0])).toContain('pg idle client error');
    await pool.end();
  });
});
