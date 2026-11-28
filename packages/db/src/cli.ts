import { join } from 'node:path';
import pg from 'pg';
import { applied, loadMigrations, migrateUp, rollback, runSqlFile } from './migrate.ts';
import { MIGRATIONS_DIR, SEEDS_DIR } from './paths.ts';

const url = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/kerno';
const cmd = process.argv[2];
const log = (m: string) => console.log(m);

if (cmd === 'up') await migrateUp(url, MIGRATIONS_DIR, log);
else if (cmd === 'rollback') await rollback(url, MIGRATIONS_DIR, Number(process.argv[3] ?? 1), log);
else if (cmd === 'seed') {
  await runSqlFile(url, join(SEEDS_DIR, '0001_pricing.sql'));
  log('seeded pricing_catalog');
} else if (cmd === 'status') {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const done = await applied(c);
  await c.end();
  for (const m of loadMigrations(MIGRATIONS_DIR)) log(`${done.has(m.version) ? '[x]' : '[ ]'} ${m.name}`);
} else {
  console.error('usage: cli.ts up|rollback [n]|status|seed');
  process.exit(1);
}
