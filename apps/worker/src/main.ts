/**
 * Worker : persister (outbox → PostgreSQL), balayeur d'expiration, roulement du stockage (15 min),
 * partitions mensuelles. Usage : `tsx apps/worker/src/main.ts` ou `... main.ts rehydrate <org_id>`.
 * Variables : DATABASE_URL, VALKEY_URL, WORKER_SHARD, WORKER_SHARDS, WORKER_DB_ROLE (kerno_worker).
 * Extension facultative `cloud.ts` (instance hébergée : facturation Stripe, mesure d'audience). Rétention : RETENTION_DATABASE_URL (rôle kerno_retention), RETENTION_DB_ROLE,
 * AUDIT_ARCHIVE_S3_ENDPOINT/REGION/BUCKET/ACCESS_KEY/SECRET_KEY, AUDIT_ARCHIVE_LOCK_DAYS, AUDIT_ARCHIVE_LOCK_MODE (GOVERNANCE par défaut, ou COMPLIANCE).
 * Sonde : HEALTH_PORT (8082) sert /healthz (200 si les boucles tournent, 503 sinon).
 * Mode serverless : `main.ts once` (ou WORKER_MODE=once) fait une passe complète de chaque tâche puis
 * s'arrête (Serverless Job planifié, aucune instance permanente). Stockage chaud : voir @kerno/kv.
 * Les jobs globaux (rétention, et ceux de l'extension) ne tournent que sur le shard 0.
 * MIGRATE_DATABASE_URL (compte d'administration) : migrations + catalogue appliqués au démarrage,
 * avant d'ouvrir le port de santé (déploiement Serverless Containers, où il n'y a pas de Job k8s).
 */
import { createServer } from 'node:http';
import { join } from 'node:path';
import { scriptRunner } from '@kerno/bus';
import { loadOptional } from '@kerno/core';
import { createPool, MIGRATIONS_DIR, migrateUp, runSqlFile, SEEDS_DIR } from '@kerno/db';
import { isPgKv, openStore } from '@kerno/kv';
import { IamJobs } from './iam-jobs.ts';
import { activeOrgs, rehydrateOrg, StorageRoller, Sweeper } from './jobs.ts';
import { Persister } from './persister.ts';
import type { WorkerPluginFactory } from './plugin.ts';
import { Retention } from './retention.ts';

const env = process.env;
const log = (o: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);
const pool = createPool(env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/kerno');
const redis = openStore(env);
const role = env.WORKER_DB_ROLE || undefined;
const run = scriptRunner(redis);

if (process.argv[2] === 'rehydrate') {
  const org = process.argv[3];
  if (!org) throw new Error('usage: rehydrate <org_id>');
  log({ msg: 'rehydrate', org, ...(await rehydrateOrg(redis, pool, org, role ? { role } : {})) });
  await pool.end();
  redis.disconnect();
  process.exit(0);
}

if (env.MIGRATE_DATABASE_URL) {
  const n = await migrateUp(env.MIGRATE_DATABASE_URL, MIGRATIONS_DIR, (m) => log({ msg: m }));
  await runSqlFile(env.MIGRATE_DATABASE_URL, join(SEEDS_DIR, '0001_pricing.sql'));
  log({ msg: 'migrations', applied: n });
}

const shard = Number(env.WORKER_SHARD ?? 0);
const shards = Number(env.WORKER_SHARDS ?? 1);
const persister = new Persister({ redis, pool, ...(role ? { role } : {}) });
const sweeper = new Sweeper(redis, run);
const roller = new StorageRoller(redis, run, pool, role);
const iamJobs = new IamJobs(redis, pool, role);
const plugin = (await loadOptional<WorkerPluginFactory>(new URL('./cloud.ts', import.meta.url)))?.({
  env,
  log,
  pool,
  redis,
  run,
  roller,
  ...(role ? { role } : {}),
});
const pluginJobs = plugin?.jobs ?? [];
const retentionPool = env.RETENTION_DATABASE_URL ? createPool(env.RETENTION_DATABASE_URL, 2) : pool;
const retentionRole = env.RETENTION_DB_ROLE || undefined;
const retention = new Retention({
  pool: retentionPool,
  redis,
  ...(retentionRole ? { role: retentionRole } : {}),
  ...(plugin?.subscriptions ? { stripe: plugin.subscriptions } : {}),
  log,
  ...(env.AUDIT_ARCHIVE_S3_BUCKET
    ? {
        archive: {
          s3: {
            endpoint: env.AUDIT_ARCHIVE_S3_ENDPOINT ?? 'https://s3.fr-par.scw.cloud',
            region: env.AUDIT_ARCHIVE_S3_REGION ?? 'fr-par',
            bucket: env.AUDIT_ARCHIVE_S3_BUCKET,
            accessKey: env.AUDIT_ARCHIVE_S3_ACCESS_KEY ?? '',
            secretKey: env.AUDIT_ARCHIVE_S3_SECRET_KEY ?? '',
            pathStyle: env.AUDIT_ARCHIVE_S3_PATH_STYLE !== 'false',
          },
          lockDays: Number(env.AUDIT_ARCHIVE_LOCK_DAYS ?? 365),
          lockMode: env.AUDIT_ARCHIVE_LOCK_MODE === 'COMPLIANCE' ? 'COMPLIANCE' : 'GOVERNANCE',
        },
      }
    : {}),
});
let stopping = false;
let orgs: string[] = [];

await pool.query(
  `SELECT kerno.ensure_monthly_partitions('kerno.audit_log', 3), kerno.ensure_monthly_partitions('kerno.topic_events', 3)`,
);
async function refreshOrgs() {
  orgs = await activeOrgs(pool, shard, shards);
}
await refreshOrgs();
for (const o of orgs) await roller.persistPending(o); // reprise des fenêtres non persistées

const once = process.argv[2] === 'once' || env.WORKER_MODE === 'once';
const httpMode = env.WORKER_MODE === 'http';

/**
 * Passe unique de chaque tâche (Serverless) ; erreurs journalisées sans arrêter les autres.
 * `light` (cron fréquent) saute les tâches quotidiennes — rétention et partitions — qui n'ont pas
 * besoin d'un passage horaire ; `all` (cron quotidien, et défaut) fait tout.
 */
type RunMode = 'all' | 'light';
async function runOnce(
  mode: RunMode = 'all',
): Promise<{ ok: boolean; mode: RunMode; jobs: Record<string, unknown> }> {
  const jobs: Record<string, unknown> = {};
  let ok = true;
  const step = async (name: string, fn: () => Promise<unknown>) => {
    const t0 = Date.now();
    try {
      const r = await fn();
      const out = { ms: Date.now() - t0, ...(r && typeof r === 'object' ? (r as object) : { r }) };
      jobs[name] = out;
      log({ msg: 'job', job: name, ...out });
    } catch (e) {
      ok = false;
      jobs[name] = { error: true };
      log({ level: 'error', job: name, err: String((e as Error)?.stack ?? e) });
    }
  };
  await step('orgs', async () => {
    await refreshOrgs();
    return { orgs: orgs.length };
  });
  await step('persister', async () => {
    let n = 0;
    for (const o of orgs) n += await persister.drain(o);
    return { applied: n };
  });
  await step('sweeper', async () => {
    let n = 0;
    for (let i = 0; i < 100; i++) {
      const s = await sweeper.tick();
      n += s;
      if (!s) break;
    }
    for (const o of orgs) await persister.drain(o);
    if (isPgKv(redis)) await redis.purgeExpired(10_000);
    return { expired: n };
  });
  await step('iam', () => iamJobs.tick());
  if (shard === 0) {
    for (const j of pluginJobs) await step(j.name, j.run);
    if (mode === 'all') await step('retention', () => retention.run());
  }
  if (mode === 'all')
    await step('partitions', () =>
      pool.query(
        `SELECT kerno.ensure_monthly_partitions('kerno.audit_log', 3), kerno.ensure_monthly_partitions('kerno.topic_events', 3)`,
      ),
    );
  await plugin?.flush?.();
  return { ok, mode, jobs };
}

async function closeAll() {
  redis.disconnect();
  await pool.end();
  if (retentionPool !== pool) await retentionPool.end();
}

if (once) {
  const r = await runOnce();
  if (!r.ok) process.exitCode = 1;
  await closeAll();
  process.exit();
}

if (httpMode) {
  // Serverless Container privé déclenché par un cron Scaleway : POST /run lance une passe
  // (une seule à la fois) et répond à la fin ; GET /healthz pour la plateforme.
  let running: Promise<Awaited<ReturnType<typeof runOnce>>> | null = null;
  const srv = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET' && req.url === '/healthz') return reply(200, { ok: true });
    if (req.method !== 'POST') return reply(405, { error: 'method not allowed' });
    if (running) return reply(409, { error: 'a run is already in progress' });
    // Corps du cron Scaleway : {"run":"light"} ou {"run":"all"} (défaut, corps vide ou illisible).
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      if (chunks.length < 16) chunks.push(c);
    });
    req.on('end', () => {
      if (running) return reply(409, { error: 'a run is already in progress' });
      let mode: RunMode = 'all';
      try {
        if (JSON.parse(Buffer.concat(chunks).toString() || '{}')?.run === 'light') mode = 'light';
      } catch {}
      running = runOnce(mode);
      running
        .then((r) => reply(r.ok ? 200 : 500, r))
        .catch((e) => reply(500, { ok: false, error: String(e) }))
        .finally(() => {
          running = null;
        });
    });
  });
  srv.listen(Number(env.PORT ?? 8082), () =>
    log({ msg: 'kerno worker (http) listening', port: env.PORT ?? 8082 }),
  );
  const stopHttp = () => {
    srv.close();
    void (running ?? Promise.resolve()).finally(() => void closeAll().then(() => process.exit()));
  };
  process.on('SIGTERM', stopHttp);
  process.on('SIGINT', stopHttp);
}

/** Dernier passage de chaque boucle (sonde de vivacité). */
const beats = new Map<string, { at: number; every: number }>();
const every = (ms: number, fn: () => Promise<unknown>, name: string) => {
  const loop = async () => {
    while (!stopping) {
      const t0 = Date.now();
      beats.set(name, { at: t0, every: ms });
      try {
        await fn();
      } catch (e) {
        log({ level: 'error', job: name, err: String((e as Error)?.stack ?? e) });
      }
      await new Promise((r) => setTimeout(r, Math.max(0, ms - (Date.now() - t0))));
    }
  };
  void loop();
};

if (!httpMode) startLoops();

function startLoops() {
  every(30_000, refreshOrgs, 'orgs');
  every(
    200,
    async () => {
      for (const o of orgs) await persister.step(o);
    },
    'persister',
  );
  every(1000, () => sweeper.tick(), 'sweeper');
  every(5000, () => iamJobs.tick(), 'iam');
  if (shard === 0) {
    for (const j of pluginJobs) every(j.everyMs, j.tick ?? j.run, j.name);
    every(3_600_000, () => retention.run().then((r) => log({ msg: 'retention', ...r })), 'retention');
  }
  every(
    86_400_000,
    () =>
      pool.query(
        `SELECT kerno.ensure_monthly_partitions('kerno.audit_log', 3), kerno.ensure_monthly_partitions('kerno.topic_events', 3)`,
      ),
    'partitions',
  );

  const health = createServer((req, res) => {
    const now = Date.now();
    // Une boucle est en retard si elle n'a pas démarré de passage depuis 3 périodes + 2 min (jobs longs).
    const late = [...beats].filter(([, b]) => now - b.at > 3 * b.every + 120_000).map(([n]) => n);
    const ok = !stopping && req.url === '/healthz' && !late.length;
    res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok, shard, late }));
  });
  health.listen(Number(env.HEALTH_PORT ?? 8082));

  log({ msg: 'kerno worker started', shard, shards, orgs: orgs.length });
  const stop = () => {
    stopping = true;
    health.close();
    setTimeout(() => {
      redis.disconnect();
      void pool.end();
    }, 500);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
