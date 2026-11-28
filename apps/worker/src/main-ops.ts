/**
 * Outils d'exploitation, exécutés dans un pod worker :
 *   kubectl -n kerno exec kerno-worker-0 -- node --import tsx apps/worker/src/main-ops.ts …
 *   revoke --key-id a,b | --org <id> | --all --yes   --reason "…" [--operator <nom>]
 *   rehydrate <org_id>
 * Variables : DATABASE_URL, KV_BACKEND (postgres en serverless) ou VALKEY_URL, OPS_DB_ROLE (facultatif).
 */
import { parseArgs } from 'node:util';
import { createPool } from '@kerno/db';
import { openStore } from '@kerno/kv';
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
  },
});
const pool = createPool(process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/kerno');
const redis = openStore(process.env);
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
  } else {
    console.error('usage: main-ops.ts revoke … | rehydrate <org_id>');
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
