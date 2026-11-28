/**
 * Point d'entrée du control plane (console + API /api/cp + Better Auth + OAuth des connecteurs).
 * Extension facultative `cloud.ts` (instance hébergée : facturation Stripe, mesure d'audience).
 * Variables d'environnement :
 *   KERNO_ALLOWED_EMAILS (accès restreint : adresses autorisées, séparées par des virgules ; vide = ouvert),
 *   PORT (8081), DATABASE_URL, KV_BACKEND (postgres|valkey), VALKEY_URL, INLINE_WEBHOOKS, METRICS_PORT (0 = off), KERNO_PEPPERS (JSON {"version": "pepper"}),
 *   BETTER_AUTH_SECRET (≥ 32 caractères), PUBLIC_URL (https://app.kerno.md),
 *   ALLOWED_ORIGINS (défaut : PUBLIC_URL), SMTP_URL (smtp[s]://user:pass@host:port), MAIL_FROM,
 *   CONTROL_DB_ROLE (kerno_control), BUS_DB_ROLE (kerno_bus), AUTH_DB_ROLE (facultatif),
 *   GITHUB_CLIENT_ID/SECRET, GOOGLE_CLIENT_ID/SECRET (facultatifs), CONSOLE_DIR (SPA compilée),
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET[_PREVIOUS], STRIPE_API_BASE (facultatifs : facturation),
 *   EXPORT_TOKEN_SECRET (partagé avec le data plane) et BUS_PUBLIC_URL (https://api.kerno.md) : export complet.
 */
import { serve } from '@hono/node-server';
import { BusService, PgConfigProvider, PgRevisionSource } from '@kerno/bus';
import { loadOptional, Metrics } from '@kerno/core';
import { createPool, roleMode } from '@kerno/db';
import { ExportTokens } from '@kerno/export';
import { PgAuthorizer, peppersFromEnv } from '@kerno/iam';
import { isPgKv, openStore } from '@kerno/kv';
import { Persister } from '../../worker/src/persister.ts';
import { AgentShares } from './agent-shares.ts';
import { createControlApp } from './app.ts';
import {
  authPool,
  createAuth,
  joinWaitlist,
  type Mailer,
  MemoryMailer,
  parseAllowedEmails,
  SmtpMailer,
} from './auth.ts';
import { OAuthServer } from './oauth.ts';
import type { ControlPluginFactory } from './plugin.ts';
import { ControlService } from './service.ts';

const env = process.env;
const prod = env.NODE_ENV === 'production';
// Les erreurs n'ont ni `message` ni `stack` énumérables : on les extrait explicitement.
const asRecord = (o: unknown): object =>
  o instanceof Error
    ? { msg: o.message, name: o.name, ...(o as unknown as Record<string, unknown>), stack: o.stack }
    : o && typeof o === 'object'
      ? o
      : { msg: String(o) };
const log = (o: unknown) =>
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), ...asRecord(o) })}\n`);
const need = (k: string, dev?: string) => {
  const v = env[k] ?? (prod ? undefined : dev);
  if (!v) throw new Error(`${k} is required`);
  return v;
};

const databaseUrl = need('DATABASE_URL', 'postgres://postgres@127.0.0.1:5432/kerno');
const publicUrl = need('PUBLIC_URL', `http://localhost:${env.PORT ?? 8081}`);
const secret = need('BETTER_AUTH_SECRET', 'dev-better-auth-secret-change-me-0000000');
if (secret.length < 32) throw new Error('BETTER_AUTH_SECRET must be at least 32 characters');
const peppers = peppersFromEnv(
  prod ? undefined : (env.KERNO_PEPPERS ?? '{"1":"dev-pepper-dev-pepper-dev-pepper"}'),
);
const allowedOrigins = (env.ALLOWED_ORIGINS ?? publicUrl).split(',').filter(Boolean);
// Serverless SQL (DB_ROLE_MODE=setting) : le control plane se restreint toujours à la RLS par org.
const controlRole = env.CONTROL_DB_ROLE || (roleMode() === 'setting' ? 'kerno_control' : undefined);
const busRole = env.BUS_DB_ROLE || undefined;

let mailer: Mailer;
if (env.SMTP_URL) mailer = new SmtpMailer(env.SMTP_URL, env.MAIL_FROM ?? 'Kerno <no-reply@kerno.md>');
else if (prod) throw new Error('SMTP_URL is required in production');
else {
  const m = new MemoryMailer();
  mailer = {
    send: async (x) => {
      await m.send(x);
      log({ msg: 'mail (dev)', to: x.to, text: x.text });
    },
  };
}

const redis = openStore(env, { maxRetriesPerRequest: 2 });
const plugin = (await loadOptional<ControlPluginFactory>(new URL('./cloud.ts', import.meta.url)))?.({
  env,
  log,
});
const events = plugin?.events;
const pool = createPool(databaseUrl, Number(env.DB_POOL_MAX ?? 10));
const iam = new PgAuthorizer({ pool, redis, peppers, ...(busRole ? { role: busRole } : {}) });
const cp = new ControlService({
  pool,
  redis,
  peppers,
  iam,
  ...(controlRole ? { role: controlRole } : {}),
  ...(events ? { events } : {}),
});
const allowedEmails = parseAllowedEmails(env.KERNO_ALLOWED_EMAILS);
const aPool = authPool(databaseUrl, env.AUTH_DB_ROLE || undefined);
const auth = createAuth(
  {
    databaseUrl,
    baseURL: publicUrl,
    secret,
    mailer,
    trustedOrigins: allowedOrigins,
    ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
      ? { github: { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET } }
      : {}),
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? { google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } }
      : {}),
    onOrgChange: (orgId, action, d) => cp.membershipChanged(orgId, action, d),
    ...(events ? { onEvent: events } : {}),
    allowedEmails,
    ...(plugin?.onUserCreated ? { onUserCreated: plugin.onUserCreated } : {}),
  },
  aPool,
);

// Explorateur de mémoire de la console : même moteur que le data plane (ACL, RLS, comptage), avec le
// principal « console » de la personne connectée. En stockage PostgreSQL (serverless), l'outbox est
// appliquée en ligne après une correction, comme sur le bus, pour que l'historique la montre aussitôt.
const memPersister =
  (env.BUS_INLINE_PERSIST ?? (isPgKv(redis) ? '1' : '0')) === '1'
    ? new Persister({
        redis,
        pool: createPool(env.WORKER_DATABASE_URL ?? databaseUrl, 2),
        ...(env.WORKER_DB_ROLE ? { role: env.WORKER_DB_ROLE } : {}),
        consumer: `control-${process.pid}`,
        claimIdleMs: 10_000,
      })
    : null;
const revisions = new PgRevisionSource(pool, busRole);
const memoryBus = new BusService({
  redis,
  auth: iam,
  config: new PgConfigProvider(pool, busRole),
  revisions,
  search: revisions,
  ...(memPersister
    ? {
        afterMutation: async (org: string) => {
          try {
            await memPersister.drain(org);
          } catch (e) {
            log({ level: 'error', job: 'inline-persist', org, err: String(e) });
          }
        },
      }
    : {}),
});

// Connecteurs MCP (OAuth 2.1) : la ressource protégée est le serveur MCP public du data plane.
const oauth = env.BUS_PUBLIC_URL
  ? new OAuthServer({
      cp,
      pool,
      ...(controlRole ? { role: controlRole } : {}),
      issuer: publicUrl,
      resource: `${env.BUS_PUBLIC_URL.replace(/\/+$/, '')}/mcp`,
      log,
    })
  : undefined;

const metrics = new Metrics('control');
const metricsPort = Number(env.METRICS_PORT ?? 9464);
const metricsServer = metricsPort ? metrics.listen(metricsPort) : null;
const app = createControlApp({
  metrics,
  cp,
  ...(env.EXPORT_TOKEN_SECRET && env.BUS_PUBLIC_URL
    ? { export: { cp, tokens: new ExportTokens(env.EXPORT_TOKEN_SECRET), busPublicUrl: env.BUS_PUBLIC_URL } }
    : {}),
  auth,
  allowedOrigins,
  secureCookies: publicUrl.startsWith('https://'),
  ...(env.CONSOLE_DIR ? { consoleDir: env.CONSOLE_DIR } : {}),
  // Accès anticipé : l'inscription publique devient une inscription à la liste d'attente.
  ...(allowedEmails.length ? { waitlist: (email: string) => joinWaitlist(aPool, email) } : {}),
  socialProviders: [
    ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? (['github'] as const) : []),
    ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET ? (['google'] as const) : []),
  ],
  ...(env.BUS_PUBLIC_URL ? { mcpUrl: `${env.BUS_PUBLIC_URL.replace(/\/+$/, '')}/mcp` } : {}),
  log,
  ...(oauth ? { oauth } : {}),
  memory: {
    bus: memoryBus,
    principal: (orgId, userId) => iam.consolePrincipal(orgId, userId, 'member'),
  },
  // Outils MCP de partage : le data plane signe ses appels avec le secret d'export (partagé).
  ...(env.EXPORT_TOKEN_SECRET || !prod
    ? {
        agentShares: new AgentShares({
          cp,
          mailer,
          consoleUrl: publicUrl,
          secret: env.EXPORT_TOKEN_SECRET ?? 'dev-export-secret-dev-export-secret-0000',
          log,
        }),
      }
    : {}),
  ...plugin?.app?.({ env, log, pool, redis, cp, mailer, publicUrl, ...(controlRole ? { controlRole } : {}) }),
});

const server = serve({ fetch: app.fetch, port: Number(env.PORT ?? 8081) }, (i) =>
  log({ msg: 'kerno control listening', port: i.port }),
);
const stop = () => {
  server.close();
  plugin?.stop?.();
  metricsServer?.close();
  redis.disconnect();
  void pool.end();
  void aPool.end();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
