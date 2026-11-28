/**
 * Partages depuis un agent (outils MCP memory_share, memory_shares, memory_share_update,
 * memory_unshare). Le data plane authentifie la clé et transmet l'appel, signé, à
 * POST /internal/agent-shares/:op ; le control plane agit pour le propriétaire humain de la clé,
 * avec ses droits de console (admin de l'espace), les règles des partages (pas de '@org', pas de
 * transitivité, jamais admin), le journal d'audit (via: 'mcp') et des quotas journaliers.
 */

import { isKernoError, KernoError, perms as P, verifyInternal } from '@kerno/core';
import type { Mailer } from '@kerno/mail';
import type { Hono } from 'hono';
import type { Env } from './app.ts';
import { type Lang, shareInvitationMail } from './invite-mail.ts';
import type { ControlService } from './service.ts';

type J = Record<string, unknown>;

/** Niveaux d'accès, comme la console (chaque niveau comprend le précédent). */
export const SHARE_ACCESS = {
  read: ['read'],
  append: ['read', 'append'],
  write: ['read', 'append', 'write'],
} as const;
type Access = keyof typeof SHARE_ACCESS;
const bitsOf = (a: Access) => P.fromNames([...SHARE_ACCESS[a]]);
const accessOf = (bits: number[]): Access | 'custom' => {
  const set = [...new Set(bits)];
  if (set.length !== 1) return 'custom';
  return (Object.keys(SHARE_ACCESS) as Access[]).find((a) => bitsOf(a) === set[0]) ?? 'custom';
};

export interface AgentSharesOptions {
  cp: ControlService;
  mailer: Mailer;
  /** Adresse publique de la console (lien d'acceptation /accept#mbs_…). */
  consoleUrl: string;
  /** Secret partagé avec le data plane (EXPORT_TOKEN_SECRET) : clé de signature dérivée. */
  secret: string;
  /** Partages créés par jour et par espace depuis un agent (défaut 20), dont invitations par e-mail (10). */
  limits?: { perDay?: number; emailsPerDay?: number };
  log?: (e: unknown) => void;
  now?: () => Date;
}

interface Caller {
  orgId: string;
  keyId: string;
}

interface ShareRow {
  id: string;
  status: string;
  label: string;
  target_kind: 'org' | 'domain' | 'token';
  target_domain?: string | null;
  invite_email?: string | null;
  grantee?: { slug: string; name: string } | null;
  grantor?: { slug: string; name: string } | null;
  scopes: { pattern: string; perms: number; effect: 'allow' | 'deny'; ops_billed_to: string | null }[];
  created_at?: string | Date;
  accepted_at?: string | Date | null;
  invite_expires_at?: string | Date | null;
  access_expires_at?: string | Date | null;
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
const str = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v) throw new KernoError('INVALID_ARGUMENT', `${name} required`);
  return v;
};
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Chemins lisibles d'un partage : 'p' et 'p/*' fusionnés en 'p/*' (le dossier et son contenu). */
export function sharePaths(scopes: ShareRow['scopes'] | undefined): string[] {
  const allow = (scopes ?? []).filter((s) => s.effect === 'allow').map((s) => s.pattern);
  const set = new Set(allow);
  return allow.filter((p) => !(set.has(`${p}/*`) && !p.endsWith('/*'))).sort();
}

export class AgentShares {
  private readonly perDay: number;
  private readonly emailsPerDay: number;
  constructor(private readonly o: AgentSharesOptions) {
    this.perDay = o.limits?.perDay ?? 20;
    this.emailsPerDay = o.limits?.emailsPerDay ?? 10;
  }

  get secret() {
    return this.o.secret;
  }

  async handle(op: string, caller: Caller, args: J): Promise<J> {
    const userId = await this.o.cp.agentKeyOwner(caller.orgId, caller.keyId);
    const via = { via: 'mcp' as const, api_key_id: caller.keyId };
    switch (op) {
      case 'share':
        return this.share(caller, userId, args, via);
      case 'shares':
        return this.list(caller.orgId, userId, args);
      case 'share_update':
        return this.update(caller.orgId, userId, args, via);
      case 'unshare':
        return this.unshare(caller.orgId, userId, args, via);
      default:
        throw new KernoError('NOT_FOUND', `unknown operation ${op}`);
    }
  }

  private confirmed(a: J) {
    if (a.confirmed_by_user !== true)
      throw new KernoError(
        'INVALID_ARGUMENT',
        'confirmed_by_user must be true: ask the user to confirm what is shared and with whom first',
      );
  }

  private async share(c: Caller, userId: string, a: J, via: J) {
    this.confirmed(a);
    const email = a.email === undefined ? undefined : str(a.email, 'email').trim().toLowerCase();
    const org = a.org === undefined ? undefined : str(a.org, 'org').replace(/^@/, '').toLowerCase();
    if ((email === undefined) === (org === undefined))
      throw new KernoError('INVALID_ARGUMENT', 'give exactly one recipient: email or org');
    if (email !== undefined && (email.length > 254 || !EMAIL_RE.test(email)))
      throw new KernoError('INVALID_ARGUMENT', 'invalid email address');
    let path = str(a.path, 'path').replace(/^\/+|\/+$/g, '');
    if (path.startsWith('@'))
      throw new KernoError(
        'FORBIDDEN',
        'topics shared with you by another organization cannot be shared again',
      );
    const kind = a.kind === 'topic' ? 'topic' : 'folder';
    if (path.endsWith('/*')) {
      if (kind === 'topic') throw new KernoError('INVALID_ARGUMENT', "a topic path cannot end with '/*'");
      path = path.slice(0, -2);
    }
    if (path === '*' || !path)
      throw new KernoError('INVALID_ARGUMENT', 'share a folder or a topic, not the whole space');
    const access = (a.access ?? 'read') as Access;
    if (!(access in SHARE_ACCESS))
      throw new KernoError('INVALID_ARGUMENT', 'access must be read, append or write');
    let accessExp: string | null = null;
    if (a.expires_at !== undefined) {
      const d = new Date(str(a.expires_at, 'expires_at'));
      if (Number.isNaN(d.getTime()) || d.getTime() <= (this.o.now?.() ?? new Date()).getTime() + 60_000)
        throw new KernoError('INVALID_ARGUMENT', 'expires_at must be a future date');
      accessExp = d.toISOString();
    }
    const message = a.message === undefined ? undefined : String(a.message).trim().slice(0, 500) || undefined;

    // On ne partage que ce que cette connexion peut lire.
    await this.readable(c, path, kind);
    const ctx = await this.quota(c.orgId, userId, email !== undefined, true);

    const perms = P.toNames(bitsOf(access));
    const patterns = kind === 'folder' ? [path, `${path}/*`] : [path];
    const target = email ?? `@${org}`;
    const s = await this.o.cp.createShare(
      userId,
      c.orgId,
      {
        target: email ? { token: true } : { org_slug: org as string },
        label: `${path} → ${target}`.slice(0, 120),
        ...(message ? { message } : {}),
        scopes: patterns.map((p) => ({ pattern: p, perms, effect: 'allow' as const })),
        access_expires_at: accessExp,
        ...(email ? { invite_email: email } : {}),
      },
      via,
    );
    if (email)
      await this.sendInvite(userId, c.orgId, s, email, {
        from: ctx.userName,
        org: ctx.orgName,
        path,
        kind,
        access,
        accessExp,
        channel: 'mcp',
        via,
      });
    return {
      share_id: s.id,
      status: s.status,
      with: target,
      paths: kind === 'folder' ? [`${path}/*`] : [path],
      access,
      invitation: email ? 'emailed' : 'in_console',
      invite_expires_at: s.invite_expires_at,
      access_expires_at: accessExp,
    };
  }

  /**
   * Quotas anti-abus par espace et par 24 h glissantes : partages créés depuis un agent (`agent`) et
   * invitations envoyées par e-mail (agent et console confondus, comme les invitations de membres).
   */
  private async quota(orgId: string, userId: string, byEmail: boolean, agent: boolean) {
    const ctx = await this.o.cp.agentShareContext(orgId, userId, {
      perDay: this.perDay,
      emailsPerDay: this.emailsPerDay,
    });
    if (agent && ctx.sharesToday >= this.perDay)
      throw new KernoError(
        'RATE_LIMITED',
        `at most ${this.perDay} shares per day from agents: try again tomorrow or use the console`,
        { limit: this.perDay },
        3_600_000,
      );
    if (byEmail && ctx.emailsToday >= this.emailsPerDay)
      throw new KernoError(
        'RATE_LIMITED',
        `at most ${this.emailsPerDay} email invitations per day: try again tomorrow`,
        { limit: this.emailsPerDay },
        3_600_000,
      );
    return ctx;
  }

  /** Envoie l'invitation ; si l'envoi échoue, le partage est retiré (rien n'est partagé). */
  private async sendInvite(
    userId: string,
    orgId: string,
    s: { id: string; token?: string; invite_expires_at: string },
    email: string,
    d: {
      from: string;
      org: string;
      path: string;
      kind: 'folder' | 'topic';
      access: Access;
      accessExp: string | null;
      channel: 'mcp' | 'console';
      via: J;
      lang?: Lang;
    },
  ) {
    try {
      await this.o.mailer.send(
        shareInvitationMail(email, {
          from: d.from,
          org: d.org,
          path: d.path,
          kind: d.kind,
          access: d.access,
          accessExp: d.accessExp,
          inviteExp: s.invite_expires_at,
          url: `${this.o.consoleUrl.replace(/\/+$/, '')}/accept#${s.token!}`,
          ...(d.lang ? { lang: d.lang } : {}),
        }),
      );
    } catch (e) {
      this.o.log?.({ msg: 'share invitation mail failed', err: String(e) });
      await this.o.cp.endShare(userId, orgId, s.id, d.via).catch(() => undefined);
      throw new KernoError('UNAVAILABLE', 'the invitation email could not be sent; nothing was shared');
    }
    this.o.cp.emit('invitation_sent', orgId, { type: 'share', channel: d.channel, access: d.access });
  }

  /**
   * Partage par e-mail depuis la console : lien personnel envoyé par Kerno à cette adresse (le jeton
   * n'est pas rendu à la console). Mêmes règles que la console (admin, dossier et son contenu) et même
   * quota d'invitations par e-mail que les agents.
   */
  async consoleEmailShare(userId: string, orgId: string, b: J, lang?: Lang) {
    const email = str(b.invite_email, 'invite_email').trim().toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email))
      throw new KernoError('INVALID_ARGUMENT', 'invalid email address');
    const scopes = Array.isArray(b.scopes) ? (b.scopes as J[]) : [];
    const allow = scopes.filter((x) => (x.effect ?? 'allow') === 'allow');
    const patterns = allow.map((x) => String(x.pattern ?? ''));
    const set = new Set(patterns);
    const shown = patterns.filter((p) => !(set.has(`${p}/*`) && !p.endsWith('/*')));
    if (!shown.length) throw new KernoError('INVALID_ARGUMENT', 'scopes required');
    const first = shown[0]!;
    const kind: 'folder' | 'topic' = first.endsWith('/*') ? 'folder' : 'topic';
    const path = kind === 'folder' ? first.slice(0, -2) : first;
    const bits = [
      ...new Set(
        allow.map((x) => (typeof x.perms === 'number' ? x.perms : P.fromNames((x.perms as string[]) ?? []))),
      ),
    ];
    const access =
      (Object.keys(SHARE_ACCESS) as Access[]).find((a) => bits.length === 1 && bitsOf(a) === bits[0]) ??
      'read';
    const ctx = await this.quota(orgId, userId, true, false);
    const s = await this.o.cp.createShare(userId, orgId, {
      ...(b as never as Parameters<ControlService['createShare']>[2]),
      target: { token: true },
      invite_email: email,
    });
    await this.sendInvite(userId, orgId, s, email, {
      from: ctx.userName,
      org: ctx.orgName,
      path,
      kind,
      access,
      accessExp: (b.access_expires_at as string | null | undefined) ?? null,
      channel: 'console',
      via: {},
      ...(lang ? { lang } : {}),
    });
    return {
      id: s.id,
      status: s.status,
      target_kind: s.target_kind,
      invite_expires_at: s.invite_expires_at,
      invitation: 'emailed',
    };
  }

  private async readable(c: Caller, path: string, kind: 'folder' | 'topic') {
    const iam = this.o.cp.iam;
    const p = await iam.principalByKeyId(c.keyId);
    if (!p || p.orgId !== c.orgId) throw new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    const r = await iam.resolve(p, path, 1);
    let ok = (r.perms & 1) !== 0;
    if (!ok && kind === 'folder') ok = (await iam.scope(p, `${path}/*`)).patterns.length > 0;
    if (!ok)
      throw new KernoError('FORBIDDEN', `this connection cannot read '${path}', so it cannot share it`);
  }

  private async list(orgId: string, userId: string, a: J) {
    const dir = a.direction === 'outbound' || a.direction === 'inbound' ? a.direction : 'all';
    const now = (this.o.now?.() ?? new Date()).getTime();
    const out: J[] = [];
    if (dir !== 'inbound') {
      const rows = (await this.o.cp.listShares(userId, orgId, 'outbound')) as unknown as ShareRow[];
      for (const x of rows) {
        let status = x.status;
        if (status === 'pending' && x.invite_expires_at && new Date(x.invite_expires_at).getTime() <= now)
          status = 'expired';
        if (!a.include_ended && !['pending', 'active'].includes(status)) continue;
        out.push(this.item(x, 'outbound', status));
      }
    }
    if (dir !== 'outbound') {
      const rows = (await this.o.cp.listShares(userId, orgId, 'inbound')) as unknown as ShareRow[];
      for (const x of rows) out.push(this.item(x, 'inbound', x.status));
    }
    return { shares: out };
  }

  private item(x: ShareRow, direction: 'outbound' | 'inbound', status: string): J {
    const other =
      direction === 'inbound'
        ? `@${x.grantor?.slug ?? '?'}`
        : x.target_kind === 'org'
          ? `@${x.grantee?.slug ?? '?'}`
          : x.target_kind === 'domain'
            ? `domain ${x.target_domain}`
            : x.grantee
              ? `@${x.grantee.slug}${x.invite_email ? ` (${x.invite_email})` : ''}`
              : (x.invite_email ?? 'link');
    return {
      share_id: x.id,
      direction,
      status,
      with: other,
      label: x.label,
      paths: sharePaths(x.scopes),
      // Invitation reçue en attente : son contenu n'est connu qu'à l'acceptation (voir le libellé).
      access: accessOf((x.scopes ?? []).filter((s) => s.effect === 'allow').map((s) => s.perms)),
      ...(x.created_at ? { created_at: iso(x.created_at) } : {}),
      accepted_at: iso(x.accepted_at),
      invite_expires_at: iso(x.invite_expires_at),
      access_expires_at: iso(x.access_expires_at),
    };
  }

  private async update(orgId: string, userId: string, a: J, via: J) {
    this.confirmed(a);
    const id = str(a.share_id, 'share_id');
    const access = a.access as Access;
    if (!(access in SHARE_ACCESS))
      throw new KernoError('INVALID_ARGUMENT', 'access must be read, append or write');
    const rows = (await this.o.cp.listShares(userId, orgId, 'outbound')) as unknown as ShareRow[];
    const x = rows.find((r) => r.id === id && ['pending', 'active'].includes(r.status));
    if (!x) throw new KernoError('NOT_FOUND', 'share not found among the shares you sent');
    const bits = bitsOf(access);
    await this.o.cp.setShareScopes(
      userId,
      orgId,
      id,
      x.scopes.map((s) => ({
        pattern: s.pattern,
        perms: s.effect === 'deny' ? s.perms : bits,
        effect: s.effect,
        ...(s.effect === 'allow' && s.ops_billed_to
          ? { ops_billed_to: s.ops_billed_to as 'owner' | 'consumer' }
          : {}),
      })),
      via,
    );
    return { share_id: id, access, paths: sharePaths(x.scopes) };
  }

  private async unshare(orgId: string, userId: string, a: J, via: J) {
    this.confirmed(a);
    const id = str(a.share_id, 'share_id');
    const inbound = (await this.o.cp.listShares(userId, orgId, 'inbound')) as unknown as ShareRow[];
    const pendingIn = inbound.find((x) => x.id === id && x.status === 'pending');
    if (pendingIn) return this.o.cp.declineShare(userId, orgId, id, via) as Promise<J>;
    return this.o.cp.endShare(userId, orgId, id, via).then((r) => ({ share_id: r.id, status: r.status }));
  }
}

/** Route interne signée (appelée seulement par le data plane, jamais par un navigateur). */
export function mountAgentShares(app: Hono<Env>, s: AgentShares, log?: (e: unknown) => void) {
  app.post('/internal/agent-shares/:op', async (c) => {
    const body = await c.req.text();
    const call = {
      op: c.req.param('op'),
      orgId: c.req.header('x-kerno-org') ?? '',
      keyId: c.req.header('x-kerno-key') ?? '',
      ts: Number(c.req.header('x-kerno-ts')),
      body,
    };
    if (body.length > 16_384 || !verifyInternal(s.secret, call, c.req.header('x-kerno-signature') ?? ''))
      return c.json({ error: { code: 'UNAUTHENTICATED', message: 'invalid internal signature' } }, 401);
    try {
      const args = JSON.parse(body) as J;
      if (!args || typeof args !== 'object' || Array.isArray(args))
        throw new KernoError('INVALID_ARGUMENT', 'arguments must be an object');
      const result = await s.handle(call.op, call, args);
      return c.json({ result });
    } catch (e) {
      const err = isKernoError(e) ? e : new KernoError('INTERNAL', 'internal error');
      if (!isKernoError(e)) log?.(e);
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
            ...(err.retryAfterMs ? { retry_after_ms: err.retryAfterMs } : {}),
          },
        },
        200,
      );
    }
  });
}
