/**
 * Better Auth (ADR-05, version figée 1.7.20) : sessions console, Magic Link, OAuth GitHub/Google,
 * organisations et équipes. Le schéma `auth` est créé par nos migrations (0003_auth.sql) ; Better
 * Auth y est branché par un mapping snake_case explicite et des ids uuid générés par PostgreSQL.
 * La conformité est vérifiée par M3-CA-01 (getMigrations ne doit rien proposer).
 *
 * Création d'organisation : passe par POST /api/cp/orgs (transaction unique auth.organization +
 * kerno.orgs + billing_configs + cfg_sync). Le plugin organization est utilisé pour les membres,
 * invitations et équipes ; sa création d'org est désactivée (allowUserToCreateOrganization: false).
 */
import { type BetterAuthOptions, betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { magicLink, organization } from 'better-auth/plugins';
import { PostgresDialect } from 'kysely';
import pg from 'pg';

export { type Mailer, MemoryMailer, SmtpMailer } from '@kerno/mail';

import type { Mailer } from '@kerno/mail';
import { memberInvitationMail } from './invite-mail.ts';

export interface AuthOptions {
  databaseUrl: string;
  baseURL: string;
  secret: string;
  mailer: Mailer;
  trustedOrigins?: string[];
  github?: { clientId: string; clientSecret: string };
  google?: { clientId: string; clientSecret: string };
  /** Durée de validité du lien magique (s). */
  magicLinkTtl?: number;
  /** Appelé après tout changement d'appartenance fait par Better Auth (bump aclv, audit). */
  onOrgChange?: (orgId: string, action: string, details: Record<string, unknown>) => Promise<void>;
  /** Appelé après la création d'un compte (mesure d'audience serveur). */
  onUserCreated?: (userId: string, method: SignupMethod) => void;
  /**
   * Accès restreint (KERNO_ALLOWED_EMAILS) : seules ces adresses peuvent créer un compte, recevoir un
   * lien de connexion ou ouvrir une session. Absent ou vide : accès ouvert à tous.
   */
  allowedEmails?: string[];
  /** Événements produit par espace (invitation envoyée, acceptée, inscription issue d'une invitation). */
  onEvent?: (event: string, orgId: string, props: Record<string, string | number | boolean>) => void;
  /** Invitations de membres par espace et par 24 h glissantes (anti-spam, défaut 10). */
  invitesPerDay?: number;
}

export const ACCESS_RESTRICTED_MESSAGE =
  'Kerno est en accès restreint pour le moment : ce compte n’est pas encore ouvert.';

const restricted = () =>
  new APIError('FORBIDDEN', { code: 'ACCESS_RESTRICTED', message: ACCESS_RESTRICTED_MESSAGE });

export type ConsoleLang = 'fr' | 'en';

/**
 * Langue des messages destinés à une personne (e-mails, erreurs de formulaire) : celle de la console
 * (`lang` du corps ou en-tête `x-kerno-lang`), sinon la préférence du navigateur (Accept-Language, la
 * langue au plus fort poids : fr* → français, autre → anglais), sinon le français.
 */
export function consoleLang(explicit: unknown, headers?: Headers | null): ConsoleLang {
  const pick = (v: unknown) => (v === 'fr' || v === 'en' ? v : null);
  const direct = pick(explicit) ?? pick(headers?.get('x-kerno-lang')?.trim().toLowerCase());
  if (direct) return direct;
  const ranked = (headers?.get('accept-language') ?? '')
    .split(',')
    .map((part, i) => {
      const [tag = '', ...params] = part.trim().split(';');
      const q = params.map((p) => /^\s*q=([0-9.]+)\s*$/.exec(p)?.[1]).find(Boolean);
      return { tag: tag.trim().toLowerCase(), q: q === undefined ? 1 : Number(q), i };
    })
    .filter((x) => x.tag && x.tag !== '*' && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  const top = ranked[0]?.tag;
  if (!top) return 'fr';
  return top === 'fr' || top.startsWith('fr-') ? 'fr' : 'en';
}

/** Adresse électronique plausible (le format exact est vérifié par l'envoi du lien, pas ici). */
export const isEmail = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/**
 * Inscription à la liste d'attente (accès anticipé) : idempotente, sans courriel envoyé. Les
 * inscriptions de plus de 12 mois sont purgées au passage (engagement de la politique de
 * confidentialité).
 */
export async function joinWaitlist(pool: pg.Pool, email: string) {
  await pool.query(`DELETE FROM auth.waitlist WHERE created_at < now() - interval '12 months'`);
  await pool.query('INSERT INTO auth.waitlist (email) VALUES ($1) ON CONFLICT (email) DO NOTHING', [
    email.trim().toLowerCase(),
  ]);
}

/** Liste d'adresses séparées par des virgules ou des espaces, normalisées en minuscules. */
export function parseAllowedEmails(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export type SignupMethod = 'email' | 'github' | 'google' | 'other';

/**
 * Moyen d'inscription, d'après la route Better Auth qui crée le compte : vérification du lien
 * magique, ou retour d'un fournisseur OAuth (/callback/github, /callback/google).
 */
export function signupMethod(
  ctx: { path?: string | undefined; params?: Record<string, string | undefined> | undefined } | null,
): SignupMethod {
  const path = ctx?.path ?? '';
  if (path.startsWith('/magic-link')) return 'email';
  if (path.startsWith('/callback') || path.startsWith('/oauth2/callback')) {
    const id = String(ctx?.params?.id ?? ctx?.params?.providerId ?? path.split('/').pop() ?? '');
    if (id === 'github' || id === 'google') return id;
  }
  return 'other';
}

const ts = { createdAt: 'created_at', updatedAt: 'updated_at' } as const;

export function authOptions(o: AuthOptions, pool: pg.Pool): BetterAuthOptions {
  const allow = o.allowedEmails?.length ? new Set(o.allowedEmails.map((e) => e.toLowerCase())) : null;
  const allowed = (email: unknown) =>
    !allow || (typeof email === 'string' && allow.has(email.trim().toLowerCase()));
  return {
    appName: 'Kerno',
    baseURL: o.baseURL,
    basePath: '/api/auth',
    secret: o.secret,
    // Tables du schéma `auth` qualifiées par Better Auth (schemaName) : le proxy de Serverless SQL
    // ignore l'option de démarrage search_path et partage un SET de session entre clients.
    database: { dialect: new PostgresDialect({ pool }), type: 'postgres', schemaName: 'auth' },
    trustedOrigins: o.trustedOrigins ?? [o.baseURL],
    telemetry: { enabled: false },
    // Accès restreint : refus avant l'envoi du lien magique (pas de courriel vers une adresse non
    // autorisée), avant la création d'un compte (lien magique, GitHub, Google, invitation) et avant
    // toute ouverture de session (comptes créés avant la restriction).
    ...(allow
      ? {
          hooks: {
            before: createAuthMiddleware(async (ctx) => {
              if (ctx.path === '/sign-in/magic-link' && !allowed(ctx.body?.email)) throw restricted();
            }),
          },
        }
      : {}),
    databaseHooks: {
      user: {
        create: {
          before: async (u: { email?: string }) => {
            if (!allowed(u.email)) throw restricted();
          },
          after: async (u: { id: string }, ctx) => {
            try {
              o.onUserCreated?.(u.id, signupMethod(ctx));
            } catch {
              // la mesure ne fait jamais échouer une inscription
            }
          },
        },
      },
      session: {
        create: {
          before: async (s: { userId: string }) => {
            if (!allow) return;
            const r = await pool.query<{ email: string }>('SELECT email FROM auth."user" WHERE id = $1', [
              s.userId,
            ]);
            if (!allowed(r.rows[0]?.email)) throw restricted();
          },
        },
      },
    },
    advanced: {
      database: { generateId: 'uuid' },
      useSecureCookies: o.baseURL.startsWith('https://'),
      defaultCookieAttributes: { sameSite: 'lax', httpOnly: true },
    },
    user: {
      modelName: 'user',
      fields: { emailVerified: 'email_verified', ...ts },
    },
    session: {
      modelName: 'session',
      fields: {
        userId: 'user_id',
        expiresAt: 'expires_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        ...ts,
      },
    },
    account: {
      modelName: 'account',
      fields: {
        userId: 'user_id',
        accountId: 'account_id',
        providerId: 'provider_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        ...ts,
      },
    },
    verification: {
      modelName: 'verification',
      fields: { expiresAt: 'expires_at', ...ts },
    },
    socialProviders: {
      ...(o.github ? { github: o.github } : {}),
      ...(o.google ? { google: o.google } : {}),
    },
    plugins: [
      magicLink({
        expiresIn: o.magicLinkTtl ?? 600,
        disableSignUp: false,
        // Langue de la console qui demande le lien (metadata.lang), sinon celle du navigateur.
        sendMagicLink: async ({ email, url, metadata }, ctx) => {
          const minutes = Math.round((o.magicLinkTtl ?? 600) / 60);
          const en = consoleLang(metadata?.lang, ctx?.headers ?? ctx?.request?.headers) === 'en';
          await o.mailer.send({
            to: email,
            subject: en ? 'Your Kerno sign-in link' : 'Votre lien de connexion Kerno',
            text: en
              ? `Hello,\n\nClick this link to sign in to Kerno (valid for ${minutes} minutes):\n${url}\n\nIf you did not request this link, you can ignore this message.`
              : `Bonjour,\n\nCliquez sur ce lien pour vous connecter à Kerno (valable ${minutes} minutes) :\n${url}\n\nSi vous n'êtes pas à l'origine de cette demande, ignorez ce message.`,
          });
        },
      }),
      organization({
        allowUserToCreateOrganization: false,
        creatorRole: 'owner',
        membershipLimit: Number.MAX_SAFE_INTEGER,
        invitationLimit: Number.MAX_SAFE_INTEGER,
        organizationLimit: Number.MAX_SAFE_INTEGER,
        teams: { enabled: true, defaultTeam: { enabled: false } },
        // La suppression d'org est différée et passe par POST /api/cp/orgs/:id/delete.
        disableOrganizationDeletion: true,
        organizationHooks: orgHooks(o, pool),
        // Langue de la console de la personne qui invite (en-tête x-kerno-lang), sinon de son navigateur :
        // elle passe en premier ; l'autre suit dans le même e-mail (celle du destinataire est inconnue).
        sendInvitationEmail: async (d, request) => {
          const en = consoleLang(null, request?.headers) === 'en';
          await o.mailer.send(
            memberInvitationMail(d.email, {
              from: d.inviter.user.name || d.inviter.user.email,
              org: d.organization.name,
              slug: (d.organization as { slug?: string }).slug ?? null,
              role: d.role,
              url: `${o.baseURL}/invitations/${d.id}`,
              lang: en ? 'en' : 'fr',
            }),
          );
        },
        schema: {
          session: {
            fields: { activeOrganizationId: 'active_organization_id', activeTeamId: 'active_team_id' },
          },
          organization: { modelName: 'organization', fields: { createdAt: 'created_at' } },
          member: {
            modelName: 'member',
            fields: { organizationId: 'organization_id', userId: 'user_id', createdAt: 'created_at' },
          },
          invitation: {
            modelName: 'invitation',
            fields: {
              organizationId: 'organization_id',
              teamId: 'team_id',
              expiresAt: 'expires_at',
              inviterId: 'inviter_id',
              createdAt: 'created_at',
            },
          },
          team: {
            modelName: 'team',
            fields: { organizationId: 'organization_id', memberCount: 'member_count', ...ts },
          },
          teamMember: {
            modelName: 'team_member',
            fields: {
              teamId: 'team_id',
              userId: 'user_id',
              membershipKey: 'membership_key',
              createdAt: 'created_at',
            },
          },
        },
      }),
    ],
  };
}

export const INVITES_PER_DAY = 10;

function orgHooks(o: AuthOptions, pool: pg.Pool) {
  const fire =
    (action: string) =>
    async (d: {
      organization?: { id: string };
      member?: { organizationId?: string; userId?: string };
      teamMember?: { teamId?: string; userId?: string };
      team?: { organizationId?: string; id?: string };
    }) => {
      const orgId = d.organization?.id ?? d.member?.organizationId ?? d.team?.organizationId;
      if (orgId && o.onOrgChange)
        await o.onOrgChange(orgId, action, {
          user_id: d.member?.userId ?? d.teamMember?.userId ?? null,
          team_id: d.team?.id ?? d.teamMember?.teamId ?? null,
        });
    };
  const limit = o.invitesPerDay ?? INVITES_PER_DAY;
  const emit = (event: string, orgId: string, props: Record<string, string | number | boolean>) => {
    try {
      o.onEvent?.(event, orgId, props);
    } catch {
      // la mesure ne fait jamais échouer une invitation
    }
  };
  return {
    afterAddMember: fire('member.add'),
    afterRemoveMember: fire('member.remove'),
    afterUpdateMemberRole: fire('member.update'),
    // Anti-spam : au plus `limit` invitations de membres par espace et par 24 h (renvois compris).
    beforeCreateInvitation: async (d: { organization: { id: string } }) => {
      const r = await pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM auth.invitation
          WHERE organization_id = $1 AND created_at > now() - interval '1 day'`,
        [d.organization.id],
      );
      if (Number(r.rows[0]?.n ?? 0) >= limit)
        throw new APIError('TOO_MANY_REQUESTS', {
          code: 'RATE_LIMITED',
          message: `at most ${limit} member invitations per day for this workspace: try again tomorrow`,
        });
    },
    afterCreateInvitation: async (d: { organization: { id: string }; invitation: { role?: string } }) =>
      emit('invitation_sent', d.organization.id, {
        type: 'member',
        channel: 'console',
        role: d.invitation.role ?? 'member',
      }),
    afterAcceptInvitation: async (d: {
      organization: { id: string };
      member: { organizationId?: string; userId?: string };
      user?: { createdAt?: Date | string };
    }) => {
      await fire('member.add')(d);
      const created = d.user?.createdAt ? new Date(d.user.createdAt).getTime() : 0;
      const fresh = created > Date.now() - 86_400_000;
      emit('invitation_accepted', d.organization.id, { type: 'member', new_user: fresh });
      if (fresh) emit('signup_from_invitation', d.organization.id, { type: 'member' });
    },
    afterAddTeamMember: fire('team.member_add'),
    afterRemoveTeamMember: fire('team.member_remove'),
    afterDeleteTeam: fire('team.delete'),
    // biome-ignore lint/suspicious/noExplicitAny: signatures du plugin hétérogènes
  } as any;
}

/**
 * Pool dédié à Better Auth, rôle kerno_control. Pas de search_path ici : Serverless SQL ignore
 * l'option de démarrage `options` ; les tables sont qualifiées par `schemaName: 'auth'`.
 */
export function authPool(databaseUrl: string, role?: string) {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
  // En mode `setting` (Serverless SQL), pas de SET ROLE de session : il serait partagé par le pooler.
  if (role && process.env.DB_ROLE_MODE !== 'setting')
    pool.on('connect', (c) => void c.query(`SET ROLE ${pg.escapeIdentifier(role)}`));
  // Comme createPool (@kerno/db) : une connexion inactive coupée par le serveur (redémarrage, mise à
  // l'échelle Serverless SQL) ne doit pas faire tomber le processus ; le pool en rouvre une à la demande.
  pool.on('error', (e) =>
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', msg: 'pg idle client error', pool: 'auth', err: String(e) })}\n`,
    ),
  );
  return pool;
}

export function createAuth(o: AuthOptions, pool: pg.Pool) {
  return betterAuth(authOptions(o, pool));
}

export type KernoAuth = ReturnType<typeof createAuth>;
