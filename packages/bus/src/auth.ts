import {
  ALL,
  hashSecret,
  intersectPatterns,
  isValidPattern,
  isValidTopicRef,
  KernoError,
  matchPattern,
  normalizePatterns,
  type Pattern,
  parseApiKey,
  parsePattern,
  safeEqual,
  splitRef,
} from '@kerno/core';

/** Principal authentifié (SPEC §3.2). */
export interface Principal {
  orgId: string;
  orgSlug: string;
  /** Référence stockée dans les topics : 'k:<key_id>' | 'u:<user_id>' | 's:system'. */
  actor: string;
  actorType: 'api_key' | 'user' | 'service_account' | 'system';
  actorId: string;
  /** Clé de débit (key_id) ; 'sys' pour les tâches internes. */
  keyId: string;
  keyRps?: number;
  keyBurst?: number;
  /**
   * Connecteur OAuth : espaces de l'utilisateur accessibles par ce jeton (y compris l'espace par
   * défaut, `default: true`). Chacun a sa propre clé API (keyId) ; une référence '@<slug>/…' vers l'un
   * d'eux s'exécute avec le principal de cette clé (packages/bus/src/spaces.ts). Absent : clé classique.
   */
  spaces?: SpaceRef[];
}

/** Espace d'un connecteur OAuth multi-espaces. */
export interface SpaceRef {
  slug: string;
  name: string;
  keyId: string;
  default: boolean;
}

/** Résultat de la résolution des droits sur un topic (SPEC §3.3). */
export interface Resolution {
  ownerOrgId: string;
  ownerSlug: string;
  path: string;
  perms: number;
  /** 'self' : compte de l'acteur ; 'owner' : org propriétaire (partage imputé au propriétaire). */
  billedTo: 'self' | 'owner';
  external: boolean;
  /** aclv de l'instantané de l'org propriétaire utilisé pour la décision (transmis aux scripts). */
  ownerAclv?: string;
}

export interface Scope {
  ownerOrgId: string;
  ownerSlug: string;
  /** Motifs sans slug, relatifs à l'org propriétaire, où le principal a au moins une permission. */
  patterns: Pattern[];
  billedTo: 'self' | 'owner';
  external: boolean;
}

export interface SharedWithMe {
  org: string;
  patterns: { pattern: string; permissions: number }[];
}

/**
 * Interface d'autorisation. M2 fournit DevAuthorizer (clés statiques) ; M3 la remplace par le
 * moteur ACL complet (grants, shares, rôles) derrière la même interface.
 */
export interface Authorizer {
  authenticate(bearer: string): Promise<Principal>;
  principalByKeyId(keyId: string): Promise<Principal | null>;
  /**
   * Principal de l'espace `slug` d'un connecteur OAuth multi-espaces (null : pas l'un de ses espaces
   * secondaires, ou sa clé n'est plus valide). Par défaut : principalByKeyId de la clé de l'espace.
   */
  spacePrincipal?(p: Principal, slug: string): Promise<Principal | null>;
  /** `bit` : permission requise par l'opération (imputation des partages, SPEC §3.3 étape 16). */
  resolve(p: Principal, ref: string, bit?: number): Promise<Resolution>;
  scope(p: Principal, pattern: string): Promise<Scope>;
  sharedWithMe(p: Principal): Promise<SharedWithMe[]>;
  slugOf(orgId: string): Promise<string | null>;
  /**
   * Appelé après `admit` avec l'aclv de l'org de l'acteur. Retourne true si le principal ou
   * l'instantané de son org a été rechargé (la décision doit alors être recalculée) ; lève
   * UNAUTHENTICATED si la clé n'est plus valide (révocation effective à la requête suivante).
   */
  afterAdmit?(p: Principal, aclv: string): Promise<boolean>;
  /** Un script a répondu STALE_ACL pour l'org propriétaire : recharger sa compilation. */
  onStaleAcl?(orgId: string, aclv: string): Promise<void>;
  /** Avant un refus ou une énumération : recharge les instantanés périmés ; true si rechargés. */
  refreshIfStale?(p: Principal, refOrPattern: string): Promise<boolean>;
  /**
   * Un refus sur '@slug/chemin' : le partage qui ouvrait ce chemin à l'org de l'acteur a-t-il pris
   * fin ? Le destinataire connaissait déjà ce partage : le lui dire ne divulgue rien.
   */
  endedShare?(p: Principal, ownerSlug: string, path: string): Promise<EndedShare | null>;
}

export interface EndedShare {
  ended_at: string;
  /** 'owner' : coupé par l'org propriétaire ; 'you' : résilié par l'org de l'acteur ; 'expired'. */
  ended_by: 'owner' | 'you' | 'expired';
  label: string;
}

export interface DevKey {
  key: string;
  orgId: string;
  orgSlug: string;
  name?: string;
  scopes: { pattern: string; perms: number; billedTo?: 'owner' | 'consumer' }[];
  rps?: number;
  burst?: number;
}

/**
 * Autorisateur de développement (PLAN §0.3) : droits = OU des scopes correspondants.
 * Un scope '@slug/…' simule un partage reçu (avec imputation configurable). Interdit en production.
 */
export class DevAuthorizer implements Authorizer {
  private readonly byKeyId = new Map<string, DevKey & { hash: Buffer; keyId: string }>();
  private readonly slugs = new Map<string, string>();
  private readonly ids = new Map<string, string>();
  private readonly pepper = 'dev-pepper';

  constructor(keys: DevKey[], orgs: { id: string; slug: string }[] = []) {
    if (process.env.NODE_ENV === 'production') throw new Error('DevAuthorizer is forbidden in production');
    for (const o of orgs) this.addOrg(o.id, o.slug);
    for (const k of keys) this.addKey(k);
  }

  addOrg(id: string, slug: string) {
    this.slugs.set(id, slug);
    this.ids.set(slug, id);
  }

  addKey(k: DevKey) {
    const parsed = parseApiKey(k.key);
    if (!parsed) throw new Error(`invalid dev key format for ${k.name ?? k.orgSlug}`);
    for (const s of k.scopes) if (!isValidPattern(s.pattern)) throw new Error(`invalid scope ${s.pattern}`);
    this.addOrg(k.orgId, k.orgSlug);
    this.byKeyId.set(parsed.keyId, {
      ...k,
      keyId: parsed.keyId,
      hash: hashSecret(parsed.secret, this.pepper),
    });
  }

  revoke(keyId: string) {
    this.byKeyId.delete(keyId);
  }

  private toPrincipal(k: DevKey & { keyId: string }): Principal {
    return {
      orgId: k.orgId,
      orgSlug: k.orgSlug,
      actor: `k:${k.keyId}`,
      actorType: 'api_key',
      actorId: k.keyId,
      keyId: k.keyId,
      ...(k.rps !== undefined ? { keyRps: k.rps } : {}),
      ...(k.burst !== undefined ? { keyBurst: k.burst } : {}),
    };
  }

  async authenticate(bearer: string): Promise<Principal> {
    const parsed = parseApiKey(bearer);
    const k = parsed && this.byKeyId.get(parsed.keyId);
    if (!parsed || !k || !safeEqual(k.hash, hashSecret(parsed.secret, this.pepper))) {
      throw new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    }
    return this.toPrincipal(k);
  }

  async principalByKeyId(keyId: string): Promise<Principal | null> {
    const k = this.byKeyId.get(keyId);
    return k ? this.toPrincipal(k) : null;
  }

  async slugOf(orgId: string) {
    return this.slugs.get(orgId) ?? null;
  }

  private owner(p: Principal, slug: string | null): { id: string; slug: string; external: boolean } | null {
    if (slug === null || slug === p.orgSlug) return { id: p.orgId, slug: p.orgSlug, external: false };
    const id = this.ids.get(slug);
    return id ? { id, slug, external: true } : null;
  }

  async resolve(p: Principal, ref: string, _bit?: number): Promise<Resolution> {
    if (!isValidTopicRef(ref)) throw new KernoError('INVALID_ARGUMENT', `invalid topic '${ref}'`);
    const r = splitRef(ref);
    const o = this.owner(p, r.slug);
    const k = this.byKeyId.get(p.keyId);
    if (!o || !k)
      return {
        ownerOrgId: o?.id ?? '',
        ownerSlug: r.slug ?? '',
        path: r.path,
        perms: 0,
        billedTo: 'self',
        external: true,
      };
    const target = { slug: o.external ? o.slug : null, path: r.path };
    let perms = 0;
    let best: { len: number; billed: 'owner' | 'consumer' } | null = null;
    for (const s of k.scopes) {
      const pat = parsePattern(s.pattern)!;
      const patN = pat.slug === p.orgSlug ? { ...pat, slug: null } : pat;
      if (!matchPattern(patN, target)) continue;
      perms |= s.perms;
      const len = pat.kind === 'exact' ? 10_000 : pat.base.length;
      if (!best || len > best.len) best = { len, billed: s.billedTo ?? 'consumer' };
      else if (len === best.len && (s.billedTo ?? 'consumer') === 'consumer')
        best = { len, billed: 'consumer' };
    }
    if (perms & 16) perms = ALL;
    if (o.external) perms &= ~16; // jamais admin via un partage
    return {
      ownerOrgId: o.id,
      ownerSlug: o.slug,
      path: r.path,
      perms,
      billedTo: o.external && best?.billed === 'owner' ? 'owner' : 'self',
      external: o.external,
    };
  }

  async scope(p: Principal, pattern: string): Promise<Scope> {
    const req = parsePattern(pattern);
    if (!req) throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${pattern}'`);
    const o = this.owner(p, req.slug);
    const k = this.byKeyId.get(p.keyId);
    const empty: Scope = {
      ownerOrgId: o?.id ?? '',
      ownerSlug: o?.slug ?? '',
      patterns: [],
      billedTo: 'self',
      external: !!o?.external,
    };
    if (!o || !k) return empty;
    const reqN = { ...req, slug: null };
    const out: Pattern[] = [];
    let allOwner = true;
    for (const s of k.scopes) {
      const pat = parsePattern(s.pattern)!;
      const patSlug = pat.slug === p.orgSlug ? null : pat.slug;
      if ((o.external ? o.slug : null) !== patSlug) continue;
      const i = intersectPatterns({ ...pat, slug: null }, reqN);
      if (i) {
        out.push(i);
        if ((s.billedTo ?? 'consumer') !== 'owner') allOwner = false;
      }
    }
    return {
      ownerOrgId: o.id,
      ownerSlug: o.slug,
      patterns: normalizePatterns(out),
      billedTo: o.external && out.length > 0 && allOwner ? 'owner' : 'self',
      external: o.external,
    };
  }

  async sharedWithMe(p: Principal): Promise<SharedWithMe[]> {
    const k = this.byKeyId.get(p.keyId);
    const m = new Map<string, SharedWithMe>();
    for (const s of k?.scopes ?? []) {
      const pat = parsePattern(s.pattern)!;
      if (!pat.slug || pat.slug === p.orgSlug) continue;
      const e = m.get(pat.slug) ?? { org: pat.slug, patterns: [] };
      e.patterns.push({ pattern: s.pattern.slice(pat.slug.length + 2), permissions: s.perms & ~16 });
      m.set(pat.slug, e);
    }
    return [...m.values()];
  }
}
