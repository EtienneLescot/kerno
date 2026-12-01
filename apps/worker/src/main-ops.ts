/**
 * Outils d'exploitation, exécutés dans un pod worker :
 *   kubectl -n kerno exec kerno-worker-0 -- node --import tsx apps/worker/src/main-ops.ts …
 *   revoke --key-id a,b | --org <id> | --all --yes   --reason "…" [--operator <nom>]
 *   rehydrate <org_id>
 *   kv-to-valkey [--force]   copie fidèle kerno.kv_* (KV_DATABASE_URL ou DATABASE_URL) → VALKEY_URL,
 *                            bus/control/worker arrêtés (passage KV_BACKEND=postgres → valkey)
 * Variables : DATABASE_URL, KV_BACKEND (postgres en serverless) ou VALKEY_URL, OPS_DB_ROLE (facultatif).
 */
import { parseArgs } from 'node:util';
import { createPool } from '@kerno/db';
import { copyPgKvToValkey, openStore } from '@kerno/kv';
import { emergencyRevoke } from './emergency-revoke.ts';
import { rehydrateOrg } from './jobs.ts';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'key-id': { type: 'string' },
    org: { type: 'string' },
    all: { type: 'boolean', default: false },
    yes: { type: 'boolean', default: false },
    reason: { type: 'string', default: '' },
    operator: { type: 'string' },
    force: { type: 'boolean', default: false },
  },
});
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/kerno');
const [cmd0] = positionals;
// kv-to-valkey : la source est PostgreSQL, la cible Valkey, quel que soit KV_BACKEND.
const redis =
  cmd0 === 'kv-to-valkey'
    ? openStore({
        KV_BACKEND: 'valkey',
        ...(process.env.VALKEY_URL ? { VALKEY_URL: process.env.VALKEY_URL } : {}),
      })
    : openStore(process.env);
const role = process.env.OPS_DB_ROLE || undefined;
let code = 0;
try {
  const [cmd, arg] = positionals;
  if (cmd === 'revoke') {
    if (values.all && !values.yes) throw new Error('--all requires --yes');
    const r = await emergencyRevoke(
      pool,
      redis,
      {
        ...(values['key-id'] ? { keyIds: values['key-id'].split(',').filter(Boolean) } : {}),
        ...(values.org ? { orgId: values.org } : {}),
        all: values.all,
      },
      values.reason,
      { ...(values.operator ? { operator: values.operator } : {}), ...(role ? { role } : {}) },
    );
    console.log(JSON.stringify(r));
  } else if (cmd === 'rehydrate' && arg) {
    console.log(JSON.stringify(await rehydrateOrg(redis, pool, arg, role ? { role } : {})));
  } else if (cmd === 'kv-to-valkey') {
    const src = createPool(process.env.KV_DATABASE_URL ?? process.env.DATABASE_URL ?? '');
    try {
      console.log(JSON.stringify(await copyPgKvToValkey(src, redis, { force: values.force })));
    } finally {
      await src.end();
    }
  } else {
    console.error('usage: main-ops.ts revoke … | rehydrate <org_id> | kv-to-valkey [--force]');
    code = 2;
  }
} catch (e) {
  console.error(String((e as Error)?.message ?? e));
  code = 1;
} finally {
  await pool.end();
  redis.disconnect();
}
process.exit(code);
