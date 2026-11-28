// Worker serverless (WORKER_MODE=http) : déclenché par le cron Scaleway, une passe par POST, jamais deux à la fois.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
/** Tâches de l'instance hébergée (apps/worker/src/cloud.ts, absent de la version libre). */
const cloudJobs = existsSync(join(root, 'apps/worker/src/cloud.ts'))
  ? ['stripe-webhooks', 'meter-sync', 'dunning']
  : [];
let db: Awaited<ReturnType<typeof freshDb>>;
let proc: ChildProcess;
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;

beforeAll(async () => {
  db = await freshDb();
  proc = spawn('node', ['--import', 'tsx', 'apps/worker/src/main.ts'], {
    cwd: root,
    env: {
      ...process.env,
      DATABASE_URL: db.url,
      KV_BACKEND: 'postgres',
      WORKER_MODE: 'http',
      PORT: String(port),
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    const ok = await fetch(`${base}/healthz`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('worker http did not start');
}, 60_000);
afterAll(async () => {
  proc?.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 500));
  await db?.drop();
});

describe('worker http', () => {
  it('POST /run exécute une passe complète ; une passe concurrente est refusée (409)', async () => {
    const [a, b] = await Promise.all([
      fetch(`${base}/run`, { method: 'POST' }),
      fetch(`${base}/run`, { method: 'POST' }),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([200, 409]);
    const body = (await (a.status === 200 ? a : b).json()) as { ok: boolean; jobs: Record<string, unknown> };
    expect(body.ok).toBe(true);
    for (const j of ['persister', 'sweeper', 'iam', ...cloudJobs, 'retention', 'partitions'])
      expect(body.jobs[j], j).toBeDefined();
    expect((await fetch(`${base}/run`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${base}/run`)).status).toBe(405);
  });

  it('{"run":"light"} (cron fréquent) saute rétention et partitions, garde le reste', async () => {
    const r = await fetch(`${base}/run`, { method: 'POST', body: JSON.stringify({ run: 'light' }) });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { mode: string; jobs: Record<string, unknown> };
    expect(body.mode).toBe('light');
    for (const j of ['persister', 'sweeper', 'iam', ...cloudJobs]) expect(body.jobs[j], j).toBeDefined();
    expect(body.jobs.retention).toBeUndefined();
    expect(body.jobs.partitions).toBeUndefined();
    const all = (await (
      await fetch(`${base}/run`, { method: 'POST', body: JSON.stringify({ run: 'all' }) })
    ).json()) as { mode: string; jobs: Record<string, unknown> };
    expect(all.mode).toBe('all');
    expect(all.jobs.retention).toBeDefined();
  });
});
