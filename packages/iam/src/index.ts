/**
 * Autorisateur de production (SPEC §3.2, §3.4, §4.1) : clés API vérifiées contre PostgreSQL,
 * moteur ACL `@kerno/acl` sur des instantanés d'org compilés et mis en cache par (org_id, aclv).
 *
 * Caches :
 *  - principaux : LRU mémoire (10 000 entrées, 10 s) → `kn:auth:<key_id>` (60 s) → PostgreSQL ;
 *  - orgs : instantané compilé étiqueté par l'`aclv` lu AVANT la lecture PostgreSQL (une
 *    modification validée entre les deux lectures provoque au pire un rechargement de plus).
 * Révocation : le control plane valide en base, supprime `kn:auth:<key_id>` puis incrémente
 * `aclv`. `admit` renvoie l'`aclv` de l'org de l'acteur : s'il diffère de celui du principal,
 * celui-ci est relu en base (afterAdmit) et une clé révoquée est refusée à cette requête même.
 */
import {
  resolve as aclResolve,
  sharedWithMe as aclShared,
  type CompiledOrg,
  compile,
  type Decision,
  type GrantRow,
  type OrgLookup,
  type OrgSnapshot,
  type ShareRow,
  type Subject,
  visibleRanges,
} from '@kerno/acl';
import type {
  Authorizer,
  EndedShare,
  Principal,
  Resolution,
  Scope,
  SharedWithMe,
  SpaceRef,
} from '@kerno/bus';
import { OrgKeys } from '@kerno/bus';
import {
  hashOAuthToken,
  hashSecret,
  isOAuthToken,
  isValidPattern,
  isValidTopicRef,
  KernoError,
  matchPattern,
  OAUTH_ACCESS_PREFIX,
  parseApiKey,
  parsePattern,
  safeEqual,
  splitRef,
} from '@kerno/core';
import { type pg, withOrg } from '@kerno/db';
import type { Redis } from 'iovalkey';

export interface Peppers {
  /** Version courante utilisée pour les nouvelles clés. */
  current: number;
  /** Toutes les versions encore acceptées (rotation, SPEC §5.4). */
  byVersion: Record<number, string>;
}

/** Lit `KERNO_PEPPERS` = `{"1":"…","2":"…"}` ; la plus grande version est la courante. */
export function peppersFromEnv(raw = process.env.KERNO_PEPPERS): Peppers {
  if (!raw) throw new Error('KERNO_PEPPERS is required');
  const byVersion = Object.fromEntries(
    Object.entries(JSON.parse(raw) as Record<string, string>).map(([k, v]) => [Number(k), v]),
  );
  const versions = Object.keys(byVersion).map(Number);
  if (!versions.length || versions.some((v) => !Number.isInteger(v) || v < 1))
    throw new Error('invalid KERNO_PEPPERS');
  return { current: Math.max(...versions), byVersion };
}

export interface PgAuthorizerOptions {
  pool: pg.Pool;
  redis: Redis;
  peppers: Peppers;
  /** Rôle PostgreSQL pris pour les lectures (data plane : kerno_bus). */
  role?: string;
  lruMax?: number;
  lruTtlMs?: number;
  authTtlS?: number;
  clock?: () => number;
}

/** Contexte ACL attaché au principal. */
interface PrincipalCtx {
  keyUuid: string;
  hash: string; // hex HMAC
  pv: number;
  subject: Subject;
  expiresAt: number | null;
}

type P = Principal & { aclv?: string; ctx?: PrincipalCtx };

interface CachedOrg {
  aclv: string;
  c: CompiledOrg;
}

/** LRU minimaliste à TTL. */
class Lru<V> {
  private m = new Map<string, { at: number; v: V }>();
  constructor(
    private readonly max: number,
    private readonly ttl: number,
    private readonly now: () => number,
  ) {}
  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (this.now() - e.at > this.ttl) {
      this.m.delete(k);
      return undefined;
    }
    this.m.delete(k);
    this.m.set(k, e);
    return e.v;
  }
  set(k: string, v: V) {
    this.m.delete(k);
    this.m.set(k, { at: this.now(), v });
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
  }
  delete(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const authKey = (keyId: string) => `kn:auth:${keyId}`;

export function grantSubject(g: {
  grantee_type: string;
  grantee_role: string | null;
  grantee_team_id: string | null;
  grantee_user_id: string | null;
  grantee_service_account_id: string | null;
  grantee_api_key_id: string | null;
  grantee_share_id: string | null;
}): string {
  switch (g.grantee_type) {
    case 'member_role':
      return `role:${g.grantee_role}`;
    case 'team':
      return `team:${g.grantee_team_id}`;
    case 'user':
      return `user:${g.grantee_user_id}`;
    case 'service_account':
      return `service_account:${g.grantee_service_account_id}`;
    case 'api_key':
      return `api_key:${g.grantee_api_key_id}`;
    default:
      return `share:${g.grantee_share_id}`;
  }
}

/** Charge l'instantané ACL d'une org (grants actifs, shares où elle est partie). */
export async function loadOrgSnapshot(c: pg.ClientBase, orgId: string): Promise<OrgSnapshot | null> {
  const o = await c.query<{
    slug: string;
    status: OrgSnapshot['status'];
    member_baseline_perms: number;
    allow_inbound_shares: boolean;
    allow_outbound_shares: boolean;
  }>(
    `SELECT a.slug::text AS slug, o.status, o.member_baseline_perms, o.allow_inbound_shares, o.allow_outbound_shares
       FROM kerno.orgs o JOIN auth.organization a ON a.id = o.id WHERE o.id = $1`,
    [orgId],
  );
  const row = o.rows[0];
  if (!row) return null;
  const g = await c.query(
    `SELECT id, pattern, effect, perms, grantee_type, grantee_role, grantee_team_id, grantee_user_id,
            grantee_service_account_id, grantee_api_key_id, grantee_share_id, ops_billed_to, expires_at
       FROM kerno.grants WHERE org_id = $1 AND revoked_at IS NULL`,
    [orgId],
  );
  const s = await c.query(
    `SELECT id, grantor_org_id, grantee_org_id, status, access_expires_at FROM kerno.shares
      WHERE (grantor_org_id = $1 OR grantee_org_id = $1) AND status = 'active'`,
    [orgId],
  );
  return {
    orgId,
    slug: row.slug,
    status: row.status,
    memberBaseline: row.member_baseline_perms,
    allowInbound: row.allow_inbound_shares,
    allowOutbound: row.allow_outbound_shares,
    grants: g.rows.map(
      (x): GrantRow => ({
        id: x.id,
        pattern: x.pattern,
        effect: x.effect,
        perms: x.perms,
        subject: grantSubject(x),
        billedTo: x.ops_billed_to,
        expiresAt: x.expires_at ? new Date(x.expires_at).getTime() : null,
      }),
    ),
    shares: s.rows.map(
      (x): ShareRow => ({
        id: x.id,
        grantorOrgId: x.grantor_org_id,
        granteeOrgId: x.grantee_org_id,
        status: x.status,
        accessExpiresAt: x.access_expires_at ? new Date(x.access_expires_at).getTime() : null,
      }),
    ),
  };
}

export interface KeyRow {
  id: string;
  key_id: string;
  org_id: string;
  slug: string;
  secret_hash: Buffer;
  pepper_version: number;
  owner_user_id: string | null;
  owner_service_account_id: string | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  rate_limit_rps: number | null;
  rate_limit_burst: number | null;
  sa_disabled: Date | null;
  member_role: 'owner' | 'admin' | 'member' | null;
}

/**
 * Connecteur OAuth (Claude, Codex, Antigravity…) : son accès « toute la mémoire » ('*') couvre
 * aussi les dossiers que d'autres orgs partagent avec l'espace. Un scope de chemin monté doit
 * commencer par '@slug/' (SPEC §4.4, étape 8) : on le dérive des partages actifs au chargement
 * de la clé. L'accès effectif reste borné par le partage lui-même (shareSet), et l'acceptation
 * ou la fin d'un partage incrémente l'aclv des deux orgs, ce qui recharge la clé.
 */
async function addShareScopes(c: pg.ClientBase, k: KeyRow, scopes: { pattern: string; perms: number }[]) {
  const all = scopes.find((s) => s.pattern === '*');
  if (!all) return;
  const oa = await c.query(
    'SELECT 1 FROM kerno.oauth_grants WHERE api_key_id = $1 AND revoked_at IS NULL LIMIT 1',
    [k.id],
  );
  if (!oa.rowCount) return;
  const sh = await c.query<{ slug: string }>(
    `SELECT DISTINCT a.slug::text AS slug
       FROM kerno.shares s JOIN auth.organization a ON a.id = s.grantor_org_id
      WHERE s.grantee_org_id = $1 AND s.status = 'active'`,
    [k.org_id],
  );
  for (const r of sh.rows) {
    const pattern = `@${r.slug}/*`;
    if (!scopes.some((s) => s.pattern === pattern)) scopes.push({ pattern, perms: all.perms });
  }
}

/** Sujets d'une clé (SPEC §3.2). */
export async function keySubject(c: pg.ClientBase, k: KeyRow): Promise<Subject> {
  const sc = await c.query<{ pattern: string; perms: number }>(
    'SELECT pattern, perms FROM kerno.api_key_scopes WHERE api_key_id = $1',
    [k.id],
  );
  const scopes = sc.rows.map((r) => ({ pattern: r.pattern, perms: r.perms }));
  await addShareScopes(c, k, scopes);
  if (k.owner_user_id) {
    const t = await c.query<{ team_id: string }>(
      `SELECT tm.team_id FROM auth.team_member tm JOIN auth.team t ON t.id = tm.team_id
        WHERE tm.user_id = $1 AND t.organization_id = $2`,
      [k.owner_user_id, k.org_id],
    );
    return {
      orgId: k.org_id,
      subjects: [
        `api_key:${k.id}`,
        `user:${k.owner_user_id}`,
        `role:${k.member_role}`,
        ...t.rows.map((r) => `team:${r.team_id}`),
      ],
      role: k.member_role,
      scopes,
    };
  }
  return {
    orgId: k.org_id,
    subjects: [
      `api_key:${k.id}`,
      'role:agent-service',
      ...(k.owner_service_account_id ? [`service_account:${k.owner_service_account_id}`] : []),
    ],
    role: null,
    scopes,
  };
}

/** Sujets d'un humain (session console). */
export async function humanSubject(c: pg.ClientBase, orgId: string, userId: string): Promise<Subject | null> {
  const m = await c.query<{ role: Subject['role'] }>(
    'SELECT role FROM auth.member WHERE organization_id = $1 AND user_id = $2',
    [orgId, userId],
  );
  const role = m.rows[0]?.role;
  if (!role) return null;
  const t = await c.query<{ team_id: string }>(
    `SELECT tm.team_id FROM auth.team_member tm JOIN auth.team t ON t.id = tm.team_id
      WHERE tm.user_id = $1 AND t.organization_id = $2`,
    [userId, orgId],
  );
  return {
    orgId,
    subjects: [`user:${userId}`, `role:${role}`, ...t.rows.map((r) => `team:${r.team_id}`)],
    role,
    scopes: null,
  };
}

export class PgAuthorizer implements Authorizer {
  private readonly lru: Lru<P>;
  /** Jetons d'accès OAuth : empreinte → clé API adossée et échéance du jeton (même TTL que le LRU). */
  private readonly oauth: Lru<{ keyId: string; exp: number; spaces: SpaceRef[] }>;
  private readonly orgs = new Map<string, CachedOrg>();
  private readonly slugs = new Map<string, string>(); // slug → org_id
  private readonly ids = new Map<string, string>(); // org_id → slug
  private readonly lastUsed = new Map<string, number>();
  /** Dernière écriture immédiate de `last_used_at` par clé (au plus une par minute). */
  private readonly lastWritten = new Map<string, number>();
  /** Écriture immédiate en cours (tests : `settleLastUsed`). */
  private lastUsedWrite: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly authTtlS: number;
  /** Compteurs d'observabilité (tests, métriques). */
  readonly stats = { pgKeyLoads: 0, orgLoads: 0, valkeyHits: 0, lruHits: 0 };

  constructor(private readonly o: PgAuthorizerOptions) {
    this.now = o.clock ?? Date.now;
    this.lru = new Lru(o.lruMax ?? 10_000, o.lruTtlMs ?? 10_000, this.now);
    this.oauth = new Lru(o.lruMax ?? 10_000, o.lruTtlMs ?? 10_000, this.now);
    this.authTtlS = o.authTtlS ?? 60;
  }

  private q<T>(fn: (c: pg.PoolClient) => Promise<T>) {
    return withOrg(this.o.pool, null, fn, this.o.role);
  }

  // ------------------------------------------------------------------ orgs

  private async readAclv(orgId: string) {
    return (await this.o.redis.get(new OrgKeys(orgId).aclv)) ?? '0';
  }

  private async org(orgId: string): Promise<CachedOrg | null> {
    const c = this.orgs.get(orgId);
    if (c) return c;
    const aclv = await this.readAclv(orgId);
    const snap = await this.q((cl) => loadOrgSnapshot(cl, orgId));
    this.stats.orgLoads++;
    if (!snap) return null;
    const e = { aclv, c: compile(snap) };
    this.orgs.set(orgId, e);
    this.slugs.set(snap.slug, orgId);
    this.ids.set(orgId, snap.slug);
    return e;
  }

  private async orgIdBySlug(slug: string): Promise<string | null> {
    const id = this.slugs.get(slug);
    if (id) return id;
    const r = await this.q((c) =>
      c.query<{ id: string }>('SELECT id FROM auth.organization WHERE slug = $1', [slug]),
    );
    const found = r.rows[0]?.id ?? null;
    if (found) {
      this.slugs.set(slug, found);
      this.ids.set(found, slug);
    }
    return found;
  }

  /** Invalide l'instantané d'une org si son aclv a changé. */
  noteAclv(orgId: string, aclv: string) {
    const c = this.orgs.get(orgId);
    if (c && c.aclv !== aclv) this.orgs.delete(orgId);
  }

  /**
   * Avant un refus (ou une énumération) : vérifie en un MGET que les instantanés utilisés sont à
   * jour. Un droit accordé récemment n'est donc jamais refusé à cause du cache. Retourne true si
   * un instantané a été rechargé (la décision doit être recalculée).
   */
  async refreshIfStale(p: Principal, refOrPattern: string): Promise<boolean> {
    const ids = [p.orgId];
    if (refOrPattern.startsWith('@')) {
      const id = await this.orgIdBySlug(refOrPattern.slice(1, refOrPattern.indexOf('/')));
      if (id && id !== p.orgId) ids.push(id);
    }
    const vals = await this.o.redis.mget(...ids.map((id) => new OrgKeys(id).aclv));
    let changed = false;
    ids.forEach((id, i) => {
      const c = this.orgs.get(id);
      if (c && (vals[i] ?? '0') !== c.aclv) {
        this.orgs.delete(id);
        changed = true;
      }
    });
    // Le principal lui-même (équipes, rôle, scopes) peut être périmé.
    if ((p as P).ctx && (p as P).aclv !== (vals[0] ?? '0'))
      changed = (await this.afterAdmit(p, vals[0] ?? '0')) || changed;
    return changed;
  }

  async onStaleAcl(orgId: string, aclv: string) {
    this.orgs.delete(orgId);
    void aclv;
  }

  /** Recharge tout (tests, signal d'invalidation global). */
  flush() {
    this.orgs.clear();
    this.lru.clear();
    this.oauth.clear();
  }

  private lookup(): OrgLookup {
    return {
      byId: (id) => this.orgs.get(id)?.c,
      bySlug: (slug) => {
        const id = this.slugs.get(slug);
        return id ? this.orgs.get(id)?.c : undefined;
      },
    };
  }

  /** Précharge les orgs nécessaires à une référence (org de l'acteur + org montée). */
  private async prepare(orgId: string, slug: string | null) {
    await this.org(orgId);
    if (slug) {
      const id = await this.orgIdBySlug(slug);
      if (id) await this.org(id);
    }
  }

  private async prepareShares(orgId: string) {
    const b = await this.org(orgId);
    for (const sh of b?.c.snap.shares ?? []) if (sh.granteeOrgId === orgId) await this.org(sh.grantorOrgId);
  }

  // ------------------------------------------------------------- principaux

  private toPrincipal(k: KeyRow, subject: Subject, aclv: string): P {
    return {
      orgId: k.org_id,
      orgSlug: k.slug,
      actor: `k:${k.key_id}`,
      actorType: 'api_key',
      actorId: k.key_id,
      keyId: k.key_id,
      ...(k.rate_limit_rps ? { keyRps: k.rate_limit_rps } : {}),
      ...(k.rate_limit_burst ? { keyBurst: k.rate_limit_burst } : {}),
      aclv,
      ctx: {
        keyUuid: k.id,
        hash: k.secret_hash.toString('hex'),
        pv: k.pepper_version,
        subject,
        expiresAt: k.expires_at ? k.expires_at.getTime() : null,
      },
    };
  }

  /** Lecture PostgreSQL d'une clé : null si inconnue, révoquée, expirée, propriétaire invalide. */
  private async loadKey(keyId: string): Promise<P | null> {
    this.stats.pgKeyLoads++;
    const pre = await this.q((c) =>
      c.query<{ org_id: string }>('SELECT org_id FROM kerno.api_keys WHERE key_id = $1', [keyId]),
    );
    const orgId = pre.rows[0]?.org_id;
    if (!orgId) return null;
    const aclv = await this.readAclv(orgId);
    return this.q(async (c) => {
      const r = await c.query<KeyRow>(
        `SELECT k.id, k.key_id, k.org_id, a.slug::text AS slug, k.secret_hash, k.pepper_version, k.owner_user_id,
                k.owner_service_account_id, k.expires_at, k.revoked_at, k.rate_limit_rps, k.rate_limit_burst,
                sa.disabled_at AS sa_disabled, m.role AS member_role
           FROM kerno.api_keys k
           JOIN auth.organization a ON a.id = k.org_id
           LEFT JOIN kerno.service_accounts sa ON sa.id = k.owner_service_account_id
           LEFT JOIN auth.member m ON m.organization_id = k.org_id AND m.user_id = k.owner_user_id
          WHERE k.key_id = $1`,
        [keyId],
      );
      const k = r.rows[0];
      if (!k || k.revoked_at) return null;
      if (k.expires_at && k.expires_at.getTime() <= this.now()) return null;
      if (k.owner_service_account_id && k.sa_disabled) return null;
      if (k.owner_user_id && !k.member_role) return null;
      return this.toPrincipal(k, await keySubject(c, k), aclv);
    });
  }

  private async fromValkey(keyId: string): Promise<P | null> {
    const raw = await this.o.redis.get(authKey(keyId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as P;
    } catch {
      return null;
    }
  }

  private async toValkey(p: P) {
    await this.o.redis.set(authKey(p.keyId), JSON.stringify(p), 'EX', this.authTtlS).catch(() => {});
  }

  private check(p: P, secret: string): boolean {
    const ctx = p.ctx!;
    const pepper = this.o.peppers.byVersion[ctx.pv];
    if (!pepper) return false;
    if (ctx.expiresAt !== null && ctx.expiresAt <= this.now()) return false;
    return safeEqual(Buffer.from(ctx.hash, 'hex'), hashSecret(secret, pepper));
  }

  /** Principal d'une clé : LRU → Valkey → PostgreSQL. */
  private async cachedKey(keyId: string): Promise<P | undefined> {
    let p = this.lru.get(keyId);
    if (p) this.stats.lruHits++;
    if (!p) {
      p = (await this.fromValkey(keyId)) ?? undefined;
      if (p) this.stats.valkeyHits++;
      else {
        p = (await this.loadKey(keyId)) ?? undefined;
        if (p) await this.toValkey(p);
      }
      if (p) this.lru.set(keyId, p);
    }
    return p;
  }

  async authenticate(bearer: string): Promise<Principal> {
    if (bearer.startsWith(OAUTH_ACCESS_PREFIX)) return this.authenticateOAuth(bearer);
    const parsed = parseApiKey(bearer);
    const deny = () => new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    if (!parsed) throw deny();
    const p = await this.cachedKey(parsed.keyId);
    if (!p || !this.check(p, parsed.secret)) throw deny();
    this.noteUse(p.ctx!.keyUuid);
    return p;
  }

  /**
   * Jeton d'accès OAuth (connecteurs MCP) : résolu vers la clé API adossée à l'autorisation, dont
   * le principal (droits, débit, révocation) est ensuite traité comme celui de la clé elle-même.
   */
  private async authenticateOAuth(token: string): Promise<Principal> {
    const deny = () => new KernoError('UNAUTHENTICATED', 'invalid or expired access token');
    if (!isOAuthToken(token, OAUTH_ACCESS_PREFIX)) throw deny();
    const h = hashOAuthToken(token);
    const ck = h.toString('hex');
    let t = this.oauth.get(ck);
    if (!t) {
      const { row, spaces } = await this.q(async (c) => {
        const r = await c.query<{ key_id: string; exp: Date; grant_id: string; api_key_id: string }>(
          `SELECT k.key_id, t.access_expires_at AS exp, g.id AS grant_id, g.api_key_id
             FROM kerno.oauth_tokens t
             JOIN kerno.oauth_grants g ON g.id = t.grant_id
             JOIN kerno.api_keys k ON k.id = g.api_key_id
            WHERE t.access_hash = $1 AND g.revoked_at IS NULL`,
          [h],
        );
        const row = r.rows[0];
        if (!row) return { row, spaces: [] };
        // Espaces de l'autorisation dont la clé est encore valide (multi-espaces, 0030).
        const sp = await c.query<{ slug: string; name: string; key_id: string; is_default: boolean }>(
          `SELECT a.slug::text AS slug, a.name, k.key_id, gs.api_key_id = $2 AS is_default
             FROM kerno.oauth_grant_spaces gs
             JOIN kerno.api_keys k ON k.id = gs.api_key_id
             JOIN auth.organization a ON a.id = gs.org_id
            WHERE gs.grant_id = $1 AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > now())
            ORDER BY gs.api_key_id = $2 DESC, a.name, a.slug`,
          [row.grant_id, row.api_key_id],
        );
        return {
          row,
          spaces: sp.rows.map((x) => ({
            slug: x.slug,
            name: x.name,
            keyId: x.key_id,
            default: x.is_default,
          })),
        };
      });
      if (!row) throw deny();
      t = { keyId: row.key_id, exp: row.exp.getTime(), spaces };
      this.oauth.set(ck, t);
    }
    if (t.exp <= this.now()) throw deny();
    const p = await this.cachedKey(t.keyId);
    if (!p || (p.ctx!.expiresAt !== null && p.ctx!.expiresAt <= this.now())) throw deny();
    this.noteUse(p.ctx!.keyUuid);
    // Copie : le principal en cache est celui de la clé ; les espaces sont ceux du jeton.
    const spaces = t.spaces.some((s) => s.default)
      ? t.spaces
      : [{ slug: p.orgSlug, name: p.orgSlug, keyId: p.keyId, default: true }, ...t.spaces];
    return { ...p, spaces };
  }

  /** Principal de l'espace secondaire `slug` d'un connecteur OAuth (clé de l'espace, en cache). */
  async spacePrincipal(p: Principal, slug: string): Promise<Principal | null> {
    const s = p.spaces?.find((x) => x.slug === slug && !x.default);
    if (!s) return null;
    const q = await this.cachedKey(s.keyId);
    if (!q || (q.ctx!.expiresAt !== null && q.ctx!.expiresAt <= this.now())) return null;
    this.noteUse(q.ctx!.keyUuid);
    return q;
  }

  /** Révocation d'une autorisation OAuth : oublie ses jetons d'accès en cache local. */
  forgetOAuthToken(token: string) {
    this.oauth.delete(hashOAuthToken(token).toString('hex'));
  }

  async principalByKeyId(keyId: string): Promise<Principal | null> {
    return this.load(keyId);
  }

  private load(keyId: string): Promise<P | null> {
    if (keyId.startsWith('u:')) {
      const [, orgId, userId, min] = keyId.split(':');
      const role = min === 'member' || min === 'admin' ? min : 'owner';
      return orgId && userId ? this.consolePrincipal(orgId, userId, role) : Promise.resolve(null);
    }
    return this.loadKey(keyId);
  }

  /**
   * Principal « console » d'un utilisateur (export complet par l'owner, SPEC §4.5 ; explorateur de
   * mémoire de la console, dès le rôle membre) : sujet humain, sans scopes de clé, donc exactement les
   * droits de la personne (grants, équipes, partages reçus). keyId synthétique `u:<org_id>:<user_id>`
   * (owner) ou `u:<org_id>:<user_id>:<rôle minimal>`, jamais authentifiable par bearer.
   */
  async consolePrincipal(orgId: string, userId: string, minRole: 'owner' | 'admin' | 'member' = 'owner') {
    const RANKS = { member: 1, admin: 2, owner: 3 } as const;
    const aclv = await this.readAclv(orgId);
    return this.q(async (c): Promise<P | null> => {
      const s = await humanSubject(c, orgId, userId);
      if (!s?.role || RANKS[s.role] < RANKS[minRole]) return null;
      const o = await c.query<{ slug: string }>(
        'SELECT slug::text AS slug FROM auth.organization WHERE id = $1',
        [orgId],
      );
      if (!o.rows[0]) return null;
      const keyId = minRole === 'owner' ? `u:${orgId}:${userId}` : `u:${orgId}:${userId}:${minRole}`;
      return {
        orgId,
        orgSlug: o.rows[0].slug,
        actor: `u:${userId}`,
        actorType: 'user',
        actorId: userId,
        keyId,
        aclv,
        ctx: { keyUuid: '', hash: '', pv: 0, subject: s, expiresAt: null },
      };
    });
  }

  /** Après `admit` : recharge le principal et l'instantané de son org si l'aclv a changé. */
  async afterAdmit(principal: Principal, aclv: string): Promise<boolean> {
    const p = principal as P;
    this.noteAclv(p.orgId, aclv);
    if (!p.ctx || p.aclv === aclv) return false;
    const fresh = await this.load(p.keyId);
    if (!fresh) {
      this.lru.delete(p.keyId);
      await this.o.redis.del(authKey(p.keyId)).catch(() => {});
      throw new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    }
    fresh.aclv = aclv;
    Object.assign(p, fresh);
    this.lru.set(p.keyId, p);
    await this.toValkey(p);
    return true;
  }

  /**
   * Usage d'une clé : noté pour l'écriture par lot, et écrit tout de suite (sans attendre la
   * réponse) si la clé n'a pas été écrite depuis une minute. En serverless, l'instance peut
   * disparaître avant le lot suivant : sans cela, le voyant « première requête reçue » de la
   * console pouvait ne jamais s'allumer.
   */
  private noteUse(keyUuid: string) {
    const now = this.now();
    this.lastUsed.set(keyUuid, now);
    const w = this.lastWritten.get(keyUuid);
    if (w !== undefined && now - w < 60_000) return;
    this.lastWritten.set(keyUuid, now);
    if (this.lastWritten.size > 10_000) this.lastWritten.clear();
    this.lastUsedWrite = this.flushLastUsed().catch(() => {});
  }

  /** Attend l'écriture immédiate en cours (tests). */
  async settleLastUsed() {
    await this.lastUsedWrite;
  }

  /** Écrit `last_used_at` par lot (≤ 1 fois par minute et par clé). */
  async flushLastUsed() {
    if (!this.lastUsed.size) return 0;
    const ids = [...this.lastUsed.keys()];
    const at = [...this.lastUsed.values()].map((t) => new Date(t));
    this.lastUsed.clear();
    await this.q((c) =>
      c.query(
        `UPDATE kerno.api_keys k SET last_used_at = v.at FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, at)
          WHERE k.id = v.id AND (k.last_used_at IS NULL OR k.last_used_at < v.at - interval '1 minute')`,
        [ids, at],
      ),
    );
    return ids.length;
  }

  // ------------------------------------------------------------ décisions

  private subject(p: Principal): Subject {
    const ctx = (p as P).ctx;
    if (!ctx) throw new KernoError('UNAUTHENTICATED', 'unknown principal');
    return ctx.subject;
  }

  async resolve(p: Principal, ref: string, bit?: number): Promise<Resolution> {
    if (!isValidTopicRef(ref)) throw new KernoError('INVALID_ARGUMENT', `invalid topic '${ref}'`);
    const r = splitRef(ref);
    await this.prepare(p.orgId, r.slug);
    const d = aclResolve(this.subject(p), ref, this.lookup(), { now: this.now(), ...(bit ? { bit } : {}) });
    return this.toResolution(d, p);
  }

  private toResolution(d: Decision, p: Principal): Resolution {
    const owner = d.ownerOrgId || p.orgId;
    return {
      ownerOrgId: d.ownerOrgId,
      ownerSlug: d.ownerSlug,
      path: d.path,
      perms: d.perms,
      billedTo: d.billedTo,
      external: d.external,
      ...(this.orgs.get(owner) ? { ownerAclv: this.orgs.get(owner)!.aclv } : {}),
    };
  }

  /** Décision détaillée (control plane : acl/explain). */
  async explain(subject: Subject, ref: string): Promise<Decision> {
    const r = splitRef(ref);
    await this.prepare(subject.orgId, r.slug);
    return aclResolve(subject, ref, this.lookup(), { now: this.now(), explain: true });
  }

  async scope(p: Principal, pattern: string): Promise<Scope> {
    if (!isValidPattern(pattern)) throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${pattern}'`);
    const slug = pattern.startsWith('@') ? pattern.slice(1, pattern.indexOf('/')) : null;
    await this.prepare(p.orgId, slug);
    const v = visibleRanges(this.subject(p), pattern, this.lookup(), this.now());
    return {
      ownerOrgId: v.ownerOrgId,
      ownerSlug: v.ownerSlug,
      patterns: v.patterns,
      billedTo: v.billedTo,
      external: v.external,
    };
  }

  async sharedWithMe(p: Principal): Promise<SharedWithMe[]> {
    await this.prepareShares(p.orgId);
    return aclShared(this.subject(p), this.lookup(), this.now()).map((s) => ({
      org: s.org,
      patterns: s.patterns,
    }));
  }

  async endedShare(p: Principal, ownerSlug: string, path: string): Promise<EndedShare | null> {
    const r = await this.q((c) =>
      c.query<{
        status: string;
        label: string;
        ended: Date;
        by_grantee: boolean;
        patterns: string[];
      }>(
        `SELECT s.status::text AS status, s.label,
                coalesce(s.ended_at, s.access_expires_at, s.created_at) AS ended,
                coalesce(s.ended_by_org_id = s.grantee_org_id, false) AS by_grantee,
                array_agg(g.pattern) AS patterns
           FROM kerno.shares s
           JOIN auth.organization a ON a.id = s.grantor_org_id
           JOIN kerno.grants g ON g.grantee_share_id = s.id AND g.effect = 'allow'
          WHERE a.slug = $1 AND s.grantee_org_id = $2 AND s.status IN ('revoked', 'expired')
          GROUP BY s.id
          ORDER BY 3 DESC
          LIMIT 20`,
        [ownerSlug, p.orgId],
      ),
    );
    const row = r.rows.find((x) =>
      x.patterns.some((pt) => {
        const pat = parsePattern(pt);
        return !!pat && matchPattern({ ...pat, slug: null }, { slug: null, path });
      }),
    );
    if (!row) return null;
    return {
      ended_at: new Date(row.ended).toISOString(),
      ended_by: row.status === 'expired' ? 'expired' : row.by_grantee ? 'you' : 'owner',
      label: row.label,
    };
  }

  async slugOf(orgId: string): Promise<string | null> {
    const s = this.ids.get(orgId);
    if (s) return s;
    // Une référence d'auteur peut déjà porter un slug (org tierce non résolue) : pas de requête uuid.
    if (!UUID_RE.test(orgId)) return null;
    const r = await this.q((c) =>
      c.query<{ slug: string }>('SELECT slug::text AS slug FROM auth.organization WHERE id = $1', [orgId]),
    );
    const slug = r.rows[0]?.slug ?? null;
    if (slug) {
      this.ids.set(orgId, slug);
      this.slugs.set(slug, orgId);
    }
    return slug;
  }

  /** Recharge depuis PostgreSQL l'org et, le cas échéant, l'org montée `slug` (control plane). */
  async freshLookup(orgId: string, slug?: string | null): Promise<OrgLookup> {
    this.orgs.delete(orgId);
    if (slug) {
      const id = await this.orgIdBySlug(slug);
      if (id) this.orgs.delete(id);
    }
    await this.prepare(orgId, slug ?? null);
    return this.lookup();
  }

  /** Accès direct à un instantané compilé (control plane, tests). */
  async compiled(orgId: string) {
    await this.prepareShares(orgId);
    return { lookup: this.lookup(), org: this.orgs.get(orgId)?.c };
  }
}
export * from './sync.ts';
