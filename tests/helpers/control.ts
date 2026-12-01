/** Control plane HTTP de test : Better Auth réel (Magic Link capturé en mémoire), cookies, CSRF. */
import { type AddressInfo, createServer } from 'node:net';
import { serve } from '@hono/node-server';
import type { BusService } from '@kerno/bus';
import { AgentShares } from '../../apps/control/src/agent-shares.ts';
import { createControlApp } from '../../apps/control/src/app.ts';
import { authPool, createAuth, joinWaitlist, MemoryMailer } from '../../apps/control/src/auth.ts';
import type { OrgExportOptions } from '../../apps/control/src/export.ts';
import { type OAuthOptions, OAuthServer } from '../../apps/control/src/oauth.ts';
import type { IamHarness } from './iam.ts';

export const ORIGIN = 'http://127.0.0.1';

export class Client {
  cookies = new Map<string, string>();
  csrf = '';
  constructor(readonly base: string) {}
  private store(res: Response) {
    for (const sc of res.headers.getSetCookie()) {
      const [kv] = sc.split(';');
      const i = kv!.indexOf('=');
      const name = kv!.slice(0, i).trim();
      const val = kv!.slice(i + 1);
      if (/max-age=0/i.test(sc) || val === '') this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }
  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  async req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = { origin: ORIGIN, cookie: this.cookieHeader(), ...extra };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.csrf && !('x-csrf-token' in extra)) headers['x-csrf-token'] = this.csrf;
    const res = await fetch(this.base + path, {
      method,
      headers,
      redirect: 'manual',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    this.store(res);
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json, headers: res.headers };
  }
  get = (p: string) => this.req('GET', p);
  post = (p: string, b: unknown = {}) => this.req('POST', p, b);
  patch = (p: string, b: unknown) => this.req('PATCH', p, b);
  put = (p: string, b: unknown = {}) => this.req('PUT', p, b);
  del = (p: string) => this.req('DELETE', p);
  async initCsrf() {
    const r = await this.get('/api/cp/csrf');
    this.csrf = r.json.token;
  }
}

export async function startControl(
  h: IamHarness,
  extend?: Parameters<typeof createControlApp>[0]['extend'],
  opts: {
    consoleDir?: string;
    analytics?: { key: string; host: string };
    allowedEmails?: string[];
    socialProviders?: ('github' | 'google')[];
    /** Serveur d'autorisation OAuth (émetteur = adresse du control plane de test). */
    oauth?: Pick<OAuthOptions, 'resource' | 'fetchClientMetadata' | 'clock'>;
    /** Explorateur de mémoire : moteur du bus (avec révisions durables, de préférence). */
    memory?: BusService;
    /** Outils MCP de partage : route interne signée avec ce secret (et ces quotas). */
    agentShares?: { secret: string; limits?: { perDay?: number; emailsPerDay?: number } };
    /** Invitations de membres par espace et par 24 h. */
    invitesPerDay?: number;
    /** Compte créé (mesure d'usage). */
    onUserCreated?: (userId: string, method: string) => void;
    /** Export complet d'un espace. */
    export?: OrgExportOptions;
    /** Crochet après création d'un espace (reçoit la boîte d'envoi du test). */
    onOrgCreated?: (
      mailer: MemoryMailer,
    ) => NonNullable<Parameters<typeof createControlApp>[0]['onOrgCreated']>;
  } = {},
) {
  // Port réservé avant la création de Better Auth, qui fige baseURL (liens Magic Link, redirections).
  const port = await new Promise<number>((resolve) => {
    const t = createServer().listen(0, '127.0.0.1', () => {
      const p = (t.address() as AddressInfo).port;
      t.close(() => resolve(p));
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const origins = [ORIGIN, base];
  const mailer = new MemoryMailer();
  const pool = authPool(h.db.url);
  const auth = createAuth(
    {
      databaseUrl: h.db.url,
      baseURL: base,
      secret: 'test-better-auth-secret-0123456789abcdef',
      mailer,
      trustedOrigins: origins,
      magicLinkTtl: 2,
      onOrgChange: (orgId, action, d) => h.cp.membershipChanged(orgId, action, d),
      onEvent: (event, orgId, props) => h.cp.emit(event, orgId, props),
      ...(opts.invitesPerDay ? { invitesPerDay: opts.invitesPerDay } : {}),
      ...(opts.onUserCreated ? { onUserCreated: opts.onUserCreated } : {}),
      ...(opts.allowedEmails ? { allowedEmails: opts.allowedEmails } : {}),
    },
    pool,
  );
  const oauth = opts.oauth
    ? new OAuthServer({ cp: h.cp, pool: h.db.pool, role: 'kerno_control', issuer: base, ...opts.oauth })
    : undefined;
  const agentShares = opts.agentShares
    ? new AgentShares({ cp: h.cp, mailer, consoleUrl: base, ...opts.agentShares })
    : undefined;
  const app = createControlApp({
    ...(oauth ? { oauth } : {}),
    ...(opts.memory
      ? {
          memory: {
            bus: opts.memory,
            principal: (orgId: string, userId: string) => h.iam.consolePrincipal(orgId, userId, 'member'),
          },
        }
      : {}),
    ...(agentShares ? { agentShares } : {}),
    cp: h.cp,
    auth,
    ...(opts.export ? { export: opts.export } : {}),
    ...(extend ? { billing: true } : {}),
    ...(opts.onOrgCreated ? { onOrgCreated: opts.onOrgCreated(mailer) } : {}),
    allowedOrigins: origins,
    ...(opts.consoleDir ? { consoleDir: opts.consoleDir } : {}),
    ...(opts.analytics ? { analytics: opts.analytics } : {}),
    ...(opts.socialProviders ? { socialProviders: opts.socialProviders } : {}),
    ...(opts.allowedEmails?.length ? { waitlist: (email: string) => joinWaitlist(pool, email) } : {}),
    secureCookies: false,
    log: (e) => console.error(e),
    ...(extend ? { extend } : {}),
  });
  const server = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const s = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => resolve(s));
  });

  /** Connexion par Magic Link : retourne un client authentifié (CSRF initialisé). */
  async function login(email: string): Promise<Client & { userId: string }> {
    const c = new Client(base);
    const r = await c.post('/api/auth/sign-in/magic-link', { email, callbackURL: '/' });
    if (r.status !== 200) throw new Error(`magic link: ${r.status} ${JSON.stringify(r.json)}`);
    const mail = mailer.last(email)!;
    const url = /https?:\/\/\S+/.exec(mail.text)![0];
    const v = await c.req('GET', url.replace(/^https?:\/\/[^/]+/, ''));
    if (v.status >= 400) throw new Error(`verify: ${v.status}`);
    await c.initCsrf();
    const me = await c.get('/api/cp/me');
    return Object.assign(c, { userId: me.json.user_id as string });
  }

  return {
    base,
    app,
    auth,
    oauth,
    mailer,
    login,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
    },
  };
}
