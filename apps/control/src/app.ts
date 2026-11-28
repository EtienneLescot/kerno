/**
 * Control plane HTTP (SPEC §4.5) : Better Auth sous /api/auth/*, API JSON sous /api/cp/*,
 * webhooks Stripe sous /webhooks/stripe, console statique (SPA) servie avec une CSP stricte.
 *
 * Sécurité : cookie de session Better Auth (HttpOnly, Secure, SameSite=Lax) ; toute requête
 * non-GET sur /api/cp exige une origine autorisée ET un jeton double-soumission
 * (cookie `kerno_csrf` = en-tête `x-csrf-token`).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { isKernoError, KernoError, type Metrics, perms as P, TERMS_VERSION } from '@kerno/core';
import { type Context, Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { type AgentShares, mountAgentShares } from './agent-shares.ts';
import { consoleLang, isEmail, type KernoAuth } from './auth.ts';
import { mountExport, type OrgExportOptions } from './export.ts';
import { type MemoryOptions, mountMemory } from './memory.ts';
import { mountOAuth, type OAuthServer } from './oauth.ts';
import type { ControlService, Role } from './service.ts';

export interface ControlAppOptions {
  cp: ControlService;
  auth: KernoAuth;
  allowedOrigins: string[];
  secureCookies?: boolean;
  /** Facturation proposée par l'instance (la console affiche alors la page Facturation). */
  billing?: boolean;
  /** Export complet d'un espace (absent : POST /export répond 503). */
  export?: OrgExportOptions;
  /** Routes supplémentaires (facturation M4, webhooks) montées sur l'application. */
  extend?: (app: Hono<Env>, h: Helpers) => void;
  /** Répertoire de la console compilée (M5). */
  consoleDir?: string;
  log?: (e: unknown) => void;
  metrics?: Metrics;
  /** Mesure d'audience de la console (PostHog EU) : clé de projet publique et hôte d'ingestion. */
  analytics?: { key: string; host: string };
  /** URL MCP publique affichée par la console (remplace la balise meta du build, par environnement). */
  mcpUrl?: string;
  /** Connexions sociales configurées (identifiants OAuth présents) : la console n'affiche que celles-ci. */
  socialProviders?: SocialProvider[];
  /**
   * Accès anticipé (KERNO_ALLOWED_EMAILS non vide) : inscription à la liste d'attente. Absent, la
   * console garde l'inscription libre et /api/waitlist répond 404.
   */
  waitlist?: (email: string) => Promise<void>;
  /** Serveur d'autorisation OAuth 2.1 des clients MCP (absent : pas de connecteurs OAuth). */
  oauth?: OAuthServer;
  /** Explorateur de mémoire de la console (absent : routes /memory non montées). */
  memory?: MemoryOptions;
  /** Partages depuis un agent : route interne signée appelée par le data plane (outils MCP). */
  agentShares?: AgentShares;
  /**
   * Après la création d'un espace par une personne (ex. confirmation du contrat aux consommateurs,
   * article L. 221-13 du code de la consommation, sur l'instance hébergée). Une erreur est journalisée.
   */
  onOrgCreated?: (e: {
    org: { id: string; name: string; slug: string };
    email: string;
    kind: 'business' | 'consumer';
  }) => Promise<void>;
}

export type SocialProvider = 'github' | 'google';

/** CSP de la console : l'hôte d'ingestion PostHog n'est ajouté que si la mesure est active. */
export function cspFor(analyticsHost?: string) {
  const csp = SECURITY_HEADERS['content-security-policy']!;
  return analyticsHost
    ? csp.replace("connect-src 'self'", `connect-src 'self' ${new URL(analyticsHost).origin}`)
    : csp;
}

// biome-ignore lint/suspicious/noExplicitAny: corps JSON validés par la couche service
type Body = Record<string, any>;

export type Env = { Variables: { userId: string; userEmail: string; requestId: string } };

export interface Helpers {
  json: <T>(c: Context<Env>, p: Promise<T>, status?: number) => Promise<Response>;
  body: (c: Context<Env>) => Promise<Body>;
}

/** Motif de route à cardinalité bornée. */
export function controlRoute(path: string) {
  let m = /^\/api\/cp\/orgs\/[^/]+\/?([a-z-]*)/.exec(path);
  if (m) return `/api/cp/orgs/:id${m[1] ? `/${m[1]}` : ''}`;
  m = /^\/api\/(cp|auth)\/([a-z-]+)/.exec(path);
  if (m) return `/api/${m[1]}/${m[2]}`;
  if (path.startsWith('/webhooks/')) return path;
  if (path.startsWith('/internal/agent-shares/')) return '/internal/agent-shares/:op';
  if (/^\/oauth\/(authorize|token|register|revoke)$/.test(path) || path.startsWith('/.well-known/'))
    return path;
  return path === '/healthz' || path === '/api/share-invite' ? path : 'console';
}

const slugOf = (code: string) => code.toLowerCase().replace(/_/g, '-');

export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; object-src 'none'",
  'strict-transport-security': 'max-age=63072000; includeSubDomains; preload',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'cross-origin-opener-policy': 'same-origin',
};

export function problem(c: Context, e: unknown, log?: (e: unknown) => void) {
  const err = isKernoError(e) ? e : new KernoError('INTERNAL', 'internal error');
  if (!isKernoError(e)) log?.(e);
  return c.body(
    JSON.stringify({
      type: `https://docs.kerno.md/errors/${slugOf(err.code)}`,
      title: err.code,
      status: err.http,
      detail: err.message,
      code: err.code,
      ...(Object.keys(err.details).length ? { details: err.details } : {}),
    }),
    err.http as 400,
    { 'content-type': 'application/problem+json' },
  );
}

export function createControlApp(o: ControlAppOptions) {
  const app = new Hono<Env>();
  const { cp, auth } = o;
  const headers = { ...SECURITY_HEADERS, 'content-security-policy': cspFor(o.analytics?.host) };

  app.use('*', async (c, next) => {
    c.set('requestId', c.req.header('x-request-id') ?? randomBytes(8).toString('hex'));
    const t0 = performance.now();
    await next();
    o.metrics?.observe(c.req.method, controlRoute(c.req.path), c.res.status, (performance.now() - t0) / 1000);
    for (const [k, v] of Object.entries(headers)) if (!c.res.headers.has(k)) c.res.headers.set(k, v);
    c.res.headers.set('x-request-id', c.get('requestId'));
  });

  app.get('/healthz', (c) => c.json({ ok: true }));
  if (o.agentShares) mountAgentShares(app, o.agentShares, o.log);
  // Configuration publique de la mesure d'audience (la console ne charge rien sans consentement).
  app.get('/api/analytics-config', (c) =>
    c.json(
      o.analytics ? { enabled: true, key: o.analytics.key, host: o.analytics.host } : { enabled: false },
    ),
  );

  // Options publiques de la page de connexion : seuls les fournisseurs OAuth configurés y figurent.
  app.get('/api/login-options', (c) =>
    c.json({ social: o.socialProviders ?? [], earlyAccess: Boolean(o.waitlist) }),
  );
  // Liste d'attente : même origine que la console, réponse identique que l'adresse soit nouvelle ou non.
  app.post('/api/waitlist', async (c) => {
    if (!o.waitlist) return c.json({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
    const origin = c.req.header('origin');
    if (!origin || !o.allowedOrigins.includes(origin))
      return c.json({ error: { code: 'FORBIDDEN', message: 'origin not allowed' } }, 403);
    const body = (await c.req.json().catch(() => null)) as { email?: unknown; lang?: unknown } | null;
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    if (!isEmail(email)) {
      // Message affiché tel quel par la console : dans sa langue (corps, en-tête, Accept-Language).
      const en = consoleLang(body?.lang, c.req.raw.headers) === 'en';
      const message = en ? 'Invalid email address.' : 'Adresse électronique invalide.';
      return c.json({ error: { code: 'INVALID_ARGUMENT', message } }, 400);
    }
    await o.waitlist(email);
    return c.json({ ok: true }, 202);
  });

  // Aperçu d'un lien de partage avant connexion (qui partage quoi, sans contenu) : le jeton voyage dans
  // le corps, jamais dans une URL. Même origine que la console.
  app.post('/api/share-invite', async (c) => {
    const origin = c.req.header('origin');
    if (!origin || !o.allowedOrigins.includes(origin))
      return c.json({ error: { code: 'FORBIDDEN', message: 'origin not allowed' } }, 403);
    const body = (await c.req.json().catch(() => null)) as { token?: unknown } | null;
    try {
      return c.json(await cp.shareInvitePreview(body?.token));
    } catch (e) {
      return problem(c, e, o.log);
    }
  });

  // Better Auth
  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(c.req.raw));

  // Jeton CSRF (double soumission)
  app.get('/api/cp/csrf', (c) => {
    const t = randomBytes(24).toString('base64url');
    setCookie(c, 'kerno_csrf', t, {
      httpOnly: false,
      secure: o.secureCookies ?? true,
      sameSite: 'Lax',
      path: '/',
    });
    return c.json({ token: t });
  });

  app.use('/api/cp/*', async (c, next) => {
    if (c.req.path === '/api/cp/csrf') return next();
    try {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
        const origin = c.req.header('origin');
        if (!origin || !o.allowedOrigins.includes(origin))
          throw new KernoError('FORBIDDEN', 'origin not allowed');
        const ck = getCookie(c, 'kerno_csrf') ?? '';
        const hd = c.req.header('x-csrf-token') ?? '';
        if (!ck || ck.length !== hd.length || !timingSafeEqual(Buffer.from(ck), Buffer.from(hd)))
          throw new KernoError('FORBIDDEN', 'invalid CSRF token');
      }
      const s = await auth.api.getSession({ headers: c.req.raw.headers });
      if (!s?.user?.id) throw new KernoError('UNAUTHENTICATED', 'authentication required');
      c.set('userId', s.user.id);
      c.set('userEmail', s.user.email);
    } catch (e) {
      return problem(c, e, o.log);
    }
    await next();
  });

  const json: Helpers['json'] = async (c, p, status = 200) => {
    try {
      return c.json((await p) as object, status as 200);
    } catch (e) {
      return problem(c, e, o.log);
    }
  };
  const body: Helpers['body'] = async (c) => {
    try {
      const b = (await c.req.json()) as Body;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error();
      return b;
    } catch {
      throw new KernoError('INVALID_ARGUMENT', 'body must be a JSON object');
    }
  };
  const u = (c: Context<Env>) => c.get('userId');
  const org = (c: Context<Env>) => c.req.param('orgId')!;
  const withBody = <T>(c: Context<Env>, fn: (b: Body) => Promise<T>, status = 200) =>
    json(c, body(c).then(fn), status);

  // ------------------------------------------------------------------ routes
  app.get('/api/cp/me', (c) =>
    json(
      c,
      cp.listMyOrgs(u(c)).then((orgs) => ({ user_id: u(c), email: c.get('userEmail'), orgs })),
    ),
  );
  app.get('/api/cp/orgs', (c) => json(c, cp.listMyOrgs(u(c))));
  // Création d'un espace = conclusion du contrat : la personne coche « j'accepte les conditions générales
  // et le DPA », et « j'agis pour les besoins de mon activité professionnelle » si c'est le cas
  // (`professional`, facultatif : à défaut, régime du consommateur) ; tout est enregistré (CGU art. 1).
  // Un consommateur reçoit la confirmation du contrat sur support durable (article L. 221-13).
  app.post('/api/cp/orgs', (c) =>
    withBody(
      c,
      async (b) => {
        if (b.accept_terms !== true)
          throw new KernoError(
            'INVALID_ARGUMENT',
            'accept_terms must be true: the creator accepts the terms and the DPA',
            { field: 'accept_terms', terms_version: TERMS_VERSION },
          );
        if (b.professional !== undefined && typeof b.professional !== 'boolean')
          throw new KernoError('INVALID_ARGUMENT', 'professional must be a boolean', {
            field: 'professional',
          });
        const kind = b.professional === true ? 'business' : 'consumer';
        const org = await cp.createOrg(u(c), {
          name: b.name,
          slug: b.slug,
          terms_version: TERMS_VERSION,
          customer_kind: kind,
        });
        if (o.onOrgCreated)
          await o
            .onOrgCreated({ org, email: c.get('userEmail'), kind })
            .catch((e) => o.log?.({ level: 'warn', msg: 'org created hook failed', err: String(e) }));
        return org;
      },
      201,
    ),
  );
  app.get('/api/cp/orgs/:orgId', (c) => json(c, cp.getOrg(u(c), org(c))));
  app.patch('/api/cp/orgs/:orgId', (c) => withBody(c, (b) => cp.updateOrg(u(c), org(c), b)));
  app.post('/api/cp/orgs/:orgId/delete', (c) =>
    withBody(c, (b) => cp.requestDeletion(u(c), org(c), b.cancel === true)),
  );

  app.get('/api/cp/orgs/:orgId/members', (c) => json(c, cp.listMembers(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/members', (c) =>
    withBody(c, (b) => cp.addMember(u(c), org(c), { user_id: b.user_id, role: b.role as Role }), 201),
  );
  app.patch('/api/cp/orgs/:orgId/members/:userId', (c) =>
    withBody(c, (b) => cp.setMemberRole(u(c), org(c), c.req.param('userId'), b.role as Role)),
  );
  app.delete('/api/cp/orgs/:orgId/members/:userId', (c) =>
    json(c, cp.removeMember(u(c), org(c), c.req.param('userId'))),
  );

  app.get('/api/cp/orgs/:orgId/teams', (c) => json(c, cp.listTeams(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/teams', (c) =>
    withBody(c, (b) => cp.createTeam(u(c), org(c), { name: b.name }), 201),
  );
  app.delete('/api/cp/orgs/:orgId/teams/:teamId', (c) =>
    json(c, cp.deleteTeam(u(c), org(c), c.req.param('teamId'))),
  );
  app.put('/api/cp/orgs/:orgId/teams/:teamId/members/:userId', (c) =>
    json(c, cp.setTeamMember(u(c), org(c), c.req.param('teamId'), c.req.param('userId'), true)),
  );
  app.delete('/api/cp/orgs/:orgId/teams/:teamId/members/:userId', (c) =>
    json(c, cp.setTeamMember(u(c), org(c), c.req.param('teamId'), c.req.param('userId'), false)),
  );

  app.get('/api/cp/orgs/:orgId/service-accounts', (c) => json(c, cp.listServiceAccounts(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/service-accounts', (c) =>
    withBody(
      c,
      (b) => cp.createServiceAccount(u(c), org(c), { name: b.name, description: b.description }),
      201,
    ),
  );
  app.post('/api/cp/orgs/:orgId/service-accounts/:id/disable', (c) =>
    json(c, cp.disableServiceAccount(u(c), org(c), c.req.param('id'))),
  );

  app.get('/api/cp/orgs/:orgId/api-keys', (c) => json(c, cp.listApiKeys(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/api-keys', (c) =>
    withBody(c, (b) => cp.createApiKey(u(c), org(c), b as never), 201),
  );
  app.post('/api/cp/orgs/:orgId/api-keys/:id/rotate', (c) =>
    json(
      c,
      c.req
        .json()
        .catch(() => ({}))
        .then((b: { grace_hours?: number }) =>
          cp.rotateApiKey(u(c), org(c), c.req.param('id'), b.grace_hours ?? 24),
        ),
      201,
    ),
  );
  app.delete('/api/cp/orgs/:orgId/api-keys/:id', (c) =>
    json(c, cp.revokeApiKey(u(c), org(c), c.req.param('id'))),
  );

  app.get('/api/cp/orgs/:orgId/grants', (c) => json(c, cp.listGrants(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/grants', (c) =>
    withBody(c, (b) => cp.createGrant(u(c), org(c), b as never), 201),
  );
  app.delete('/api/cp/orgs/:orgId/grants/:id', (c) =>
    json(c, cp.revokeGrant(u(c), org(c), c.req.param('id'))),
  );

  // Lien adressé à une personne : Kerno lui envoie l'invitation (quota d'e-mails par espace).
  app.post('/api/cp/orgs/:orgId/shares', (c) =>
    withBody(
      c,
      (b) => {
        if (b.invite_email === undefined) return cp.createShare(u(c), org(c), b as never);
        if (!o.agentShares) throw new KernoError('UNAVAILABLE', 'email invitations are not configured');
        return o.agentShares.consoleEmailShare(u(c), org(c), b, consoleLang(null, c.req.raw.headers));
      },
      201,
    ),
  );
  app.get('/api/cp/orgs/:orgId/shares', (c) =>
    json(c, cp.listShares(u(c), org(c), c.req.query('direction') === 'inbound' ? 'inbound' : 'outbound')),
  );
  app.post('/api/cp/orgs/:orgId/shares/accept', (c) =>
    withBody(c, (b) => cp.acceptShare(u(c), org(c), { share_id: b.share_id, token: b.token })),
  );
  app.post('/api/cp/orgs/:orgId/shares/:id/decline', (c) =>
    json(c, cp.declineShare(u(c), org(c), c.req.param('id'))),
  );
  app.delete('/api/cp/orgs/:orgId/shares/:id', (c) => json(c, cp.endShare(u(c), org(c), c.req.param('id'))));
  app.put('/api/cp/orgs/:orgId/shares/:id/scopes', (c) =>
    withBody(c, (b) => cp.setShareScopes(u(c), org(c), c.req.param('id'), b.scopes)),
  );

  app.get('/api/cp/orgs/:orgId/folders', (c) => json(c, cp.listFolders(u(c), org(c))));
  app.get('/api/cp/orgs/:orgId/domains', (c) => json(c, cp.listDomains(u(c), org(c))));
  app.post('/api/cp/orgs/:orgId/domains', (c) =>
    withBody(c, (b) => cp.addDomain(u(c), org(c), b.domain), 201),
  );
  app.post('/api/cp/orgs/:orgId/domains/:domain/verify', (c) =>
    json(c, cp.verifyDomain(u(c), org(c), c.req.param('domain'))),
  );

  app.post('/api/cp/orgs/:orgId/acl/explain', (c) =>
    withBody(c, (b) => cp.explain(u(c), org(c), { principal: b.principal, topic: b.topic })),
  );

  app.get('/api/cp/orgs/:orgId/audit', (c) =>
    json(
      c,
      cp.auditList(u(c), org(c), {
        ...(c.req.query('from') ? { from: c.req.query('from')! } : {}),
        ...(c.req.query('to') ? { to: c.req.query('to')! } : {}),
        ...(c.req.query('action') ? { action: c.req.query('action')! } : {}),
        ...(c.req.query('actor') ? { actor: c.req.query('actor')! } : {}),
        ...(c.req.query('resource') ? { resource: c.req.query('resource')! } : {}),
        ...(c.req.query('cursor') ? { cursor: c.req.query('cursor')! } : {}),
        ...(c.req.query('limit') ? { limit: Number(c.req.query('limit')) } : {}),
      }),
    ),
  );
  app.get('/api/cp/orgs/:orgId/audit/verify', (c) => json(c, cp.auditVerify(u(c), org(c))));
  app.get('/api/cp/orgs/:orgId/audit/export', async (c) => {
    try {
      const it = cp.auditExport(u(c), org(c), {
        ...(c.req.query('from') ? { from: c.req.query('from')! } : {}),
        ...(c.req.query('to') ? { to: c.req.query('to')! } : {}),
      });
      const first = await it.next(); // erreurs d'autorisation avant l'envoi des en-têtes
      const stream = new ReadableStream({
        async start(ctrl) {
          const enc = new TextEncoder();
          if (!first.done) ctrl.enqueue(enc.encode(first.value));
          for await (const line of it) ctrl.enqueue(enc.encode(line));
          ctrl.close();
        },
      });
      return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
    } catch (e) {
      return problem(c, e, o.log);
    }
  });

  app.get('/api/cp/perms', (c) => c.json({ names: P.PERM_NAMES }));

  mountExport(app, { json, body }, o.export);
  o.extend?.(app, { json, body });
  if (o.oauth) mountOAuth(app, o.oauth, { json, body }, o.log);
  if (o.memory) mountMemory(app, { json, body }, o.memory);

  if (o.consoleDir) mountConsole(app, o.consoleDir, o.mcpUrl, o.billing === true);

  app.notFound((c) => problem(c, new KernoError('NOT_FOUND', 'route not found')));
  app.onError((e, c) => problem(c, e, o.log));
  return app;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

/**
 * Console statique : fichiers servis depuis `dir` (aucune sortie du répertoire), index.html pour
 * toute autre route GET hors /api et /webhooks (routage côté client). index.html en no-cache,
 * fichiers versionnés en cache court (le build ne hache pas les noms : 5 min + revalidation).
 */
export function mountConsole(app: Hono<Env>, dir: string, mcpUrl?: string, billing = false) {
  const root = normalize(dir.endsWith(sep) ? dir : dir + sep);
  const cache = new Map<string, Buffer>();
  const load = async (rel: string) => {
    const full = normalize(join(root, rel));
    if (!full.startsWith(root)) return null;
    const hit = cache.get(full);
    if (hit) return hit;
    try {
      const b = await readFile(full);
      if (process.env.NODE_ENV === 'production') cache.set(full, b);
      return b;
    } catch {
      return null;
    }
  };
  app.on(['GET', 'HEAD'], '*', async (c, next) => {
    const path = c.req.path;
    if (path.startsWith('/api/') || path.startsWith('/webhooks/') || path === '/healthz') return next();
    const ext = extname(path);
    if (ext && ext !== '.html') {
      const b = await load(decodeURIComponent(path).replace(/^\/+/, ''));
      if (!b) return next();
      return c.body(new Uint8Array(b), 200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': 'public, max-age=300, must-revalidate',
      });
    }
    const raw = await load('index.html');
    if (!raw) return next();
    const withUrl = mcpUrl ? withMcpUrl(raw, mcpUrl) : raw;
    const idx = billing ? withBilling(withUrl) : withUrl;
    return c.body(new Uint8Array(idx), 200, {
      'content-type': MIME['.html']!,
      'cache-control': 'no-cache, no-store, must-revalidate',
    });
  });
}

/** Balise meta kerno-billing : la console n'affiche la facturation que si l'instance la propose. */
export function withBilling(html: Buffer): Buffer {
  return Buffer.from(
    html.toString('utf8').replace('</head>', '<meta name="kerno-billing" content="on" />\n  </head>'),
  );
}

const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
/** Remplace le contenu de la balise meta kerno-mcp-url posée au build. */
export function withMcpUrl(html: Buffer, url: string): Buffer {
  return Buffer.from(
    html
      .toString('utf8')
      .replace(
        /(<meta name="kerno-mcp-url" content=")[^"]*(")/,
        (_m, a: string, b: string) => `${a}${attr(url)}${b}`,
      ),
  );
}
