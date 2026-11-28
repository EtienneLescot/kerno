/**
 * Point d'entrée du data plane. Variables d'environnement :
 *   PORT (8080), DATABASE_URL (facultatif : sinon configuration de dev statique),
 *   KV_BACKEND (postgres | valkey ; défaut : valkey si VALKEY_URL est défini, sinon postgres),
 *   VALKEY_URL, KV_DATABASE_URL (défaut DATABASE_URL), BUS_INLINE_PERSIST (défaut : 1 en postgres) :
 *   applique l'outbox au miroir durable à chaque mutation (pas de worker permanent en serverless),
 *   METRICS_PORT (9464, 0 = désactivé),
 *   KERNO_PEPPERS (JSON {"version": "pepper"} : active l'IAM PostgreSQL, obligatoire en production),
 *   DB_ROLE (kerno_bus en production), KERNO_DEV_KEYS (JSON DevKey[], développement sans base),
 *   EXPORT_TOKEN_SECRET (≥ 32 caractères ; signe aussi les appels de partage vers le control plane),
 *   PUBLIC_BASE_URL, ALLOWED_ORIGINS (liste séparée par des virgules),
 *   CONTROL_URL (control plane des outils de partage ; défaut OAUTH_ISSUER).
 */
import { serve } from '@hono/node-server';
import {
  BusService,
  type ConfigProvider,
  DevAuthorizer,
  type DevKey,
  devConfig,
  PgConfigProvider,
  PgRevisionSource,
  type RevisionSource,
  type SearchSource,
  StaticConfigProvider,
} from '@kerno/bus';
import { Metrics } from '@kerno/core';
import { createPool } from '@kerno/db';
import { ExportTokens } from '@kerno/export';
import { PgAuthorizer, peppersFromEnv } from '@kerno/iam';
import { isPgKv, openStore } from '@kerno/kv';
import { Persister } from '../../worker/src/persister.ts';
import { createApp } from './app.ts';
import { ControlShareClient } from './share-client.ts';

const env = process.env;
const log = (o: Record<string, unknown>) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...o })}\n`);

const redis = openStore(env);
const role = env.DB_ROLE || undefined;
let flushLastUsed: (() => Promise<unknown>) | null = null;
let auth: DevAuthorizer | PgAuthorizer;
let config: ConfigProvider;
// Révisions durables (historique et diff des versions) : lues dans PostgreSQL dès qu'il est configuré.
let revisions: (RevisionSource & SearchSource) | undefined;
if (env.DATABASE_URL && env.KERNO_PEPPERS) {
  // Production : IAM PostgreSQL (clés HMAC + pepper versionné, moteur ACL, caches par aclv).
  const pool = createPool(env.DATABASE_URL, Number(env.DB_POOL_MAX ?? 20));
  const iam = new PgAuthorizer({ pool, redis, peppers: peppersFromEnv(), ...(role ? { role } : {}) });
  flushLastUsed = () =>
    iam.flushLastUsed().catch((e) => log({ level: 'error', job: 'last_used', err: String(e) }));
  setInterval(() => void flushLastUsed?.(), 60_000).unref();
  auth = iam;
  config = new PgConfigProvider(pool, role);
  revisions = new PgRevisionSource(pool, role);
} else {
  if (env.NODE_ENV === 'production')
    throw new Error('KERNO_PEPPERS and DATABASE_URL are required in production');
  const keys = JSON.parse(env.KERNO_DEV_KEYS ?? '[]') as DevKey[];
  auth = new DevAuthorizer(keys);
  if (env.DATABASE_URL) {
    const pool = createPool(env.DATABASE_URL);
    config = new PgConfigProvider(pool);
    revisions = new PgRevisionSource(pool);
  } else {
    const s = new StaticConfigProvider();
    for (const k of keys) s.set(k.orgId, devConfig(k.orgSlug));
    config = s;
  }
}
// Outbox appliquée en ligne : en serverless, aucun worker ne tourne en continu pour la consommer.
const inline = (env.BUS_INLINE_PERSIST ?? (isPgKv(redis) ? '1' : '0')) === '1' && !!env.DATABASE_URL;
const persister = inline
  ? new Persister({
      redis,
      pool: createPool(env.WORKER_DATABASE_URL ?? env.DATABASE_URL!, 5),
      ...(env.WORKER_DB_ROLE ? { role: env.WORKER_DB_ROLE } : {}),
      consumer: `bus-${process.pid}`,
      claimIdleMs: 10_000,
    })
  : null;
const bus = new BusService({
  redis,
  auth,
  config,
  ...(revisions ? { revisions, search: revisions } : {}),
  ...(persister
    ? {
        afterMutation: async (org: string) => {
          try {
            await persister.drain(org);
          } catch (e) {
            // L'écriture est acquise dans le stockage chaud ; l'outbox sera reprise au prochain passage.
            log({ level: 'error', job: 'inline-persist', org, err: String(e) });
          }
        },
      }
    : {}),
});
const metrics = new Metrics('bus');
const publicBaseUrl = env.PUBLIC_BASE_URL ?? `http://localhost:${env.PORT ?? 8080}`;
const exportSecret = env.EXPORT_TOKEN_SECRET ?? 'dev-export-secret-dev-export-secret-0000';
// Outils MCP de partage : exécutés par le control plane (CONTROL_URL, défaut : OAUTH_ISSUER).
const controlUrl = env.CONTROL_URL || env.OAUTH_ISSUER;
const app = createApp({
  bus,
  exportTokens: new ExportTokens(exportSecret),
  ...(controlUrl ? { shares: new ControlShareClient({ baseUrl: controlUrl, secret: exportSecret }) } : {}),
  publicBaseUrl,
  // Serveur d'autorisation OAuth des connecteurs MCP (console) : OAUTH_ISSUER=https://console.kerno.md
  ...(env.OAUTH_ISSUER ? { authorizationServers: [env.OAUTH_ISSUER.replace(/\/+$/, '')] } : {}),
  allowedOrigins: (env.ALLOWED_ORIGINS ?? '').split(',').filter(Boolean),
  log,
  metrics,
});
const metricsPort = Number(env.METRICS_PORT ?? 9464);
const metricsServer = metricsPort > 0 ? metrics.listen(metricsPort) : null;
const server = serve({ fetch: app.fetch, port: Number(env.PORT ?? 8080) }, (i) =>
  log({ msg: 'kerno bus listening', port: i.port }),
);
const stop = () => {
  server.close();
  metricsServer?.close();
  void Promise.resolve(flushLastUsed?.()).finally(() => redis.disconnect());
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
