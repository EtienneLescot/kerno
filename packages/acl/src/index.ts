/**
 * Moteur de résolution des droits (SPEC §3). Module pur : il reçoit des instantanés d'org
 * (grants, shares, paramètres) et un contexte de principal, sans accès réseau.
 *
 *  - compilation par org en trie de segments (§3.4) ;
 *  - resolve interne / externe (§3.3, étapes 1 à 15) ;
 *  - imputation des opérations d'un partenaire (étape 16) ;
 *  - visibleRanges pour memory_list / memory_assemble (§3.5) ;
 *  - explain (§3.7).
 */
import {
  ALL,
  intersectPatterns,
  isValidPattern,
  isValidTopicRef,
  KernoError,
  normalizePatterns,
  type Pattern,
  parsePattern,
  splitRef,
} from '@kerno/core';

export type OrgStatus = 'active' | 'past_due' | 'restricted' | 'suspended' | 'deleting';
export type Role = 'owner' | 'admin' | 'member';

export interface GrantRow {
  id: string;
  pattern: string;
  effect: 'allow' | 'deny';
  perms: number;
  /** Sujet bénéficiaire : 'role:member', 'role:agent-service', 'team:<id>', 'user:<id>',
   *  'service_account:<id>', 'api_key:<id>' ou 'share:<id>'. */
  subject: string;
  billedTo?: 'owner' | 'consumer' | null;
  /** Échéance (ms epoch) ; null = permanent. */
  expiresAt?: number | null;
}

export interface ShareRow {
  id: string;
  grantorOrgId: string;
  granteeOrgId: string | null;
  status: 'pending' | 'active' | 'declined' | 'revoked' | 'expired';
  accessExpiresAt?: number | null;
}

/** Instantané ACL d'une org (chargé depuis PostgreSQL, clé de cache (org_id, aclv)). */
export interface OrgSnapshot {
  orgId: string;
  slug: string;
  status: OrgStatus;
  memberBaseline: number;
  allowInbound: boolean;
  allowOutbound: boolean;
  grants: GrantRow[];
  /** Shares dont l'org est émettrice ou réceptrice. */
  shares: ShareRow[];
}

/** Contexte d'autorisation d'un principal (SPEC §3.2). */
export interface Subject {
  orgId: string;
  /** Sujets pour la correspondance des grants. */
  subjects: string[];
  /** Rôle humain (session ou propriétaire de la clé) ; null pour compte de service / clé d'org. */
  role: Role | null;
  /** Scopes de la clé ; null pour une session humaine. */
  scopes: { pattern: string; perms: number }[] | null;
}

interface Compiled {
  pattern: Pattern;
  grant: GrantRow;
}

interface Node {
  exact: Compiled[];
  subtree: Compiled[];
  children: Map<string, Node>;
}

const newNode = (): Node => ({ exact: [], subtree: [], children: new Map() });

/** Org compilée : un trie par espace (null = chemins de l'org, '<slug>' = montages '@slug/…'). */
export class CompiledOrg {
  readonly roots = new Map<string | null, Node>();
  readonly shareGrants = new Map<string, Compiled[]>(); // share_id → grants de share (org émettrice)

  constructor(readonly snap: OrgSnapshot) {
    for (const g of snap.grants) {
      const pattern = parsePattern(g.pattern);
      if (!pattern) continue; // défense : le DDL garantit la grammaire
      const slug = pattern.slug === snap.slug ? null : pattern.slug;
      const c: Compiled = { pattern: { ...pattern, slug }, grant: g };
      if (g.subject.startsWith('share:')) {
        const id = g.subject.slice(6);
        const l = this.shareGrants.get(id) ?? [];
        l.push(c);
        this.shareGrants.set(id, l);
        continue;
      }
      let node: Node | undefined = this.roots.get(slug);
      if (!node) {
        node = newNode();
        this.roots.set(slug, node);
      }
      if (pattern.kind === 'all') {
        node.subtree.push(c);
        continue;
      }
      for (const seg of pattern.base.split('/')) {
        let n: Node | undefined = node.children.get(seg);
        if (!n) {
          n = newNode();
          node.children.set(seg, n);
        }
        node = n;
      }
      (pattern.kind === 'exact' ? node.exact : node.subtree).push(c);
    }
  }

  /** Grants internes correspondant au chemin (visite d + 1 nœuds). */
  matching(slug: string | null, path: string): Compiled[] {
    const root = this.roots.get(slug);
    if (!root) return [];
    const segs = path.split('/');
    const out: Compiled[] = [...root.subtree];
    let node: Node | undefined = root;
    for (let i = 0; i < segs.length; i++) {
      node = node.children.get(segs[i]!);
      if (!node) break;
      if (i < segs.length - 1) out.push(...node.subtree);
      else out.push(...node.exact);
    }
    return out;
  }
}

export const compile = (s: OrgSnapshot) => new CompiledOrg(s);

const active = (g: GrantRow, now: number) =>
  g.expiresAt === null || g.expiresAt === undefined || g.expiresAt > now;
const shareActive = (s: ShareRow, now: number) =>
  s.status === 'active' &&
  (s.accessExpiresAt === null || s.accessExpiresAt === undefined || s.accessExpiresAt > now);
const norm = (b: number) => ((b & 16) !== 0 ? ALL : b);
const matchesPattern = (p: Pattern, slug: string | null, path: string) => {
  if (p.slug !== slug) return false;
  if (p.kind === 'all') return true;
  return p.kind === 'exact' ? path === p.base : path.startsWith(`${p.base}/`);
};

export interface TraceStep {
  step: string;
  detail?: Record<string, unknown>;
}

export interface Decision {
  ownerOrgId: string;
  ownerSlug: string;
  path: string;
  perms: number;
  visible: boolean;
  external: boolean;
  /** Compte facturé pour le bit demandé (étape 16). */
  billedTo: 'self' | 'owner';
  trace?: TraceStep[];
}

/** Résout les orgs par slug (fourni par l'appelant : cache local, PostgreSQL…). */
export interface OrgLookup {
  bySlug(slug: string): CompiledOrg | undefined;
  byId(id: string): CompiledOrg | undefined;
}

/** Scope de clé applicable à un chemin (OU des scopes correspondants). */
function keyScope(s: Subject, own: string, slug: string | null, path: string): number {
  if (s.scopes === null) return ALL;
  let p = 0;
  for (const sc of s.scopes) {
    const pat = parsePattern(sc.pattern);
    if (!pat) continue;
    const ps = pat.slug === own ? null : pat.slug;
    if (matchesPattern({ ...pat, slug: ps }, slug, path)) p |= sc.perms;
  }
  return p;
}

/** Étapes 4 à 9 : droits dans l'org du principal (path éventuellement monté sous '@slug/'). */
function internal(
  s: Subject,
  org: CompiledOrg,
  slug: string | null,
  path: string,
  now: number,
  trace?: TraceStep[],
): number {
  const mount = slug !== null;
  let base = 0;
  if (s.role === 'owner' || s.role === 'admin') base = ALL;
  else if (s.role === 'member' && !mount) base = org.snap.memberBaseline;
  trace?.push({ step: 'baseline', detail: { role: s.role, perms: base, mount } });
  let allow = base;
  let deny = 0;
  const subj = new Set(s.subjects);
  for (const c of org.matching(slug, path)) {
    if (!active(c.grant, now) || !subj.has(c.grant.subject)) continue;
    if (c.grant.effect === 'allow') allow |= c.grant.perms;
    else deny |= c.grant.perms;
    trace?.push({
      step: `grant_${c.grant.effect}`,
      detail: { id: c.grant.id, pattern: c.grant.pattern, perms: c.grant.perms, subject: c.grant.subject },
    });
  }
  if (s.role === 'owner' && !mount) deny = 0; // l'owner garde ALL en interne (accès de dernier recours)
  let eff = norm(allow) & ~deny;
  if (s.scopes !== null) {
    const sc = keyScope(s, org.snap.slug, slug, path);
    eff &= norm(sc);
    trace?.push({ step: 'key_scopes', detail: { perms: sc } });
  }
  return eff;
}

/**
 * Ensemble partagé A → B pour un chemin, et grants qui le composent (étapes 10 à 12).
 * Précision par rapport au pseudo-code : un `deny` ne s'applique qu'aux grants de **son** share
 * (shareSet = ⋃ₛ (saₛ & ~sdₛ)). Sans cela, révoquer un share porteur d'un deny pourrait augmenter
 * les droits, ce qui violerait la propriété 1 (monotonie de la révocation).
 */
function shareSet(a: CompiledOrg, b: CompiledOrg, path: string, now: number) {
  const none = { set: 0, grants: [] as { c: Compiled; mask: number }[] };
  if (!a.snap.allowOutbound || !b.snap.allowInbound) return none;
  if (
    ['suspended', 'deleting'].includes(a.snap.status) ||
    ['suspended', 'deleting'].includes(b.snap.status)
  ) {
    return none;
  }
  let set = 0;
  const allows: { c: Compiled; mask: number }[] = [];
  for (const sh of a.snap.shares) {
    if (sh.grantorOrgId !== a.snap.orgId || sh.granteeOrgId !== b.snap.orgId || !shareActive(sh, now))
      continue;
    let sa = 0;
    let sd = 0;
    const mine: Compiled[] = [];
    for (const c of a.shareGrants.get(sh.id) ?? []) {
      if (!active(c.grant, now) || !matchesPattern(c.pattern, null, path)) continue;
      if (c.grant.effect === 'allow') {
        sa |= c.grant.perms;
        mine.push(c);
      } else sd |= c.grant.perms;
    }
    set |= sa & ~sd;
    for (const c of mine) allows.push({ c, mask: c.grant.perms & ~sd });
  }
  return { set: set & ~16, grants: allows };
}

/** Étape 16 : le grant `allow` le plus spécifique contenant `bit` décide ; égalité → consumer. */
function billing(grants: { c: Compiled; mask: number }[], bit: number): 'owner' | 'consumer' {
  let best: { rank: number; billed: 'owner' | 'consumer' } | null = null;
  for (const { c, mask } of grants) {
    if ((mask & bit) === 0) continue;
    const rank = c.pattern.kind === 'exact' ? 1e6 : c.pattern.kind === 'all' ? 0 : 1 + c.pattern.base.length;
    const billed = c.grant.billedTo === 'owner' ? 'owner' : 'consumer';
    if (!best || rank > best.rank) best = { rank, billed };
    else if (rank === best.rank && billed === 'consumer') best = { rank, billed };
  }
  return best?.billed ?? 'consumer';
}

/**
 * resolve(P, ref) (§3.3). `bit` est la permission requise par l'opération (imputation).
 * Lève INVALID_ARGUMENT pour une référence invalide.
 */
export function resolve(
  s: Subject,
  ref: string,
  orgs: OrgLookup,
  opts: { bit?: number; now?: number; explain?: boolean } = {},
): Decision {
  if (!isValidTopicRef(ref)) throw new KernoError('INVALID_ARGUMENT', `invalid topic '${ref}'`);
  const now = opts.now ?? Date.now();
  const trace = opts.explain ? ([] as TraceStep[]) : undefined;
  const b = orgs.byId(s.orgId);
  const r = splitRef(ref);
  const none = (owner?: CompiledOrg): Decision => ({
    ownerOrgId: owner?.snap.orgId ?? '',
    ownerSlug: owner?.snap.slug ?? r.slug ?? '',
    path: r.path,
    perms: 0,
    visible: false,
    external: true,
    billedTo: 'self',
    ...(trace ? { trace } : {}),
  });
  if (!b) return none();
  if (r.slug === null || r.slug === b.snap.slug) {
    const perms = internal(s, b, null, r.path, now, trace);
    return {
      ownerOrgId: b.snap.orgId,
      ownerSlug: b.snap.slug,
      path: r.path,
      perms,
      visible: perms !== 0,
      external: false,
      billedTo: 'self',
      ...(trace ? { trace } : {}),
    };
  }
  const a = orgs.bySlug(r.slug);
  if (!a) return none();
  const sh = shareSet(a, b, r.path, now);
  // La trace côté A est masquée (§3.7) : seul shareSet est exposé.
  trace?.push({ step: 'share_set', detail: { perms: sh.set } });
  if (sh.set === 0) return none(a);
  const inner = internal(s, b, a.snap.slug, r.path, now, trace);
  const perms = sh.set & inner & ~16;
  const billed = billing(sh.grants, opts.bit ?? 1);
  return {
    ownerOrgId: a.snap.orgId,
    ownerSlug: a.snap.slug,
    path: r.path,
    perms,
    visible: perms !== 0,
    external: true,
    billedTo: billed === 'owner' ? 'owner' : 'self',
    ...(trace ? { trace } : {}),
  };
}

export interface VisibleRanges {
  ownerOrgId: string;
  ownerSlug: string;
  /** Motifs sans slug, relatifs à l'org propriétaire. */
  patterns: Pattern[];
  billedTo: 'self' | 'owner';
  external: boolean;
}

/** Union des motifs où le principal peut avoir une permission, ∩ motif demandé (§3.5). */
export function visibleRanges(s: Subject, pattern: string, orgs: OrgLookup, now = Date.now()): VisibleRanges {
  const req = parsePattern(pattern);
  if (!req) throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${pattern}'`);
  const b = orgs.byId(s.orgId);
  const empty = (o?: CompiledOrg, ext = true): VisibleRanges => ({
    ownerOrgId: o?.snap.orgId ?? '',
    ownerSlug: o?.snap.slug ?? req.slug ?? '',
    patterns: [],
    billedTo: 'self',
    external: ext,
  });
  if (!b) return empty();
  const subj = new Set(s.subjects);
  const reqN: Pattern = { ...req, slug: null };
  const keyPatterns = (slug: string | null): Pattern[] | null => {
    if (s.scopes === null) return null;
    const out: Pattern[] = [];
    for (const sc of s.scopes) {
      const p = parsePattern(sc.pattern);
      if (!p) continue;
      const ps = p.slug === b.snap.slug ? null : p.slug;
      if (ps === slug) out.push({ ...p, slug: null });
    }
    return out;
  };
  const clip = (ps: Pattern[], slug: string | null) => {
    let r = ps.map((p) => intersectPatterns(p, reqN)).filter((p): p is Pattern => p !== null);
    const kp = keyPatterns(slug);
    if (kp)
      r = r.flatMap((p) => kp.map((k) => intersectPatterns(p, k)).filter((x): x is Pattern => x !== null));
    return normalizePatterns(r);
  };
  const innerPatterns = (slug: string | null): Pattern[] => {
    const all: Pattern = { slug: null, kind: 'all', base: '' };
    if (s.role === 'owner' || s.role === 'admin') return [all];
    const out: Pattern[] = [];
    if (s.role === 'member' && slug === null && b.snap.memberBaseline !== 0) out.push(all);
    for (const g of b.snap.grants) {
      if (g.effect !== 'allow' || !subj.has(g.subject) || !active(g, now)) continue;
      const p = parsePattern(g.pattern);
      if (!p) continue;
      const ps = p.slug === b.snap.slug ? null : p.slug;
      if (ps === slug) out.push({ ...p, slug: null });
    }
    return out;
  };
  if (req.slug === null || req.slug === b.snap.slug) {
    return {
      ownerOrgId: b.snap.orgId,
      ownerSlug: b.snap.slug,
      patterns: clip(innerPatterns(null), null),
      billedTo: 'self',
      external: false,
    };
  }
  const a = orgs.bySlug(req.slug);
  if (!a || !a.snap.allowOutbound || !b.snap.allowInbound) return empty(a);
  if (['suspended', 'deleting'].includes(a.snap.status) || ['suspended', 'deleting'].includes(b.snap.status))
    return empty(a);
  const shared: Pattern[] = [];
  const billings: ('owner' | 'consumer')[] = [];
  for (const sh of a.snap.shares) {
    if (sh.grantorOrgId !== a.snap.orgId || sh.granteeOrgId !== b.snap.orgId || !shareActive(sh, now))
      continue;
    for (const c of a.shareGrants.get(sh.id) ?? []) {
      if (c.grant.effect !== 'allow' || !active(c.grant, now)) continue;
      if (intersectPatterns(c.pattern, reqN)) {
        shared.push(c.pattern);
        billings.push(c.grant.billedTo === 'owner' ? 'owner' : 'consumer');
      }
    }
  }
  const inner = innerPatterns(a.snap.slug);
  const both = shared.flatMap((p) =>
    inner.map((q) => intersectPatterns(p, q)).filter((x): x is Pattern => x !== null),
  );
  const patterns = clip(both, a.snap.slug);
  return {
    ownerOrgId: a.snap.orgId,
    ownerSlug: a.snap.slug,
    patterns,
    billedTo:
      patterns.length > 0 && billings.length > 0 && billings.every((x) => x === 'owner') ? 'owner' : 'self',
    external: true,
  };
}

/** Segment sonde (improbable comme nom de topic réel) pour évaluer un motif entier. */
const PROBE = '0-kerno-probe';

/** Partages reçus visibles par le principal (memory_list sans préfixe). */
export function sharedWithMe(s: Subject, orgs: OrgLookup, now = Date.now()) {
  const b = orgs.byId(s.orgId);
  if (!b) return [];
  const out: { org: string; label?: string; patterns: { pattern: string; permissions: number }[] }[] = [];
  const grantors = new Set(
    b.snap.shares
      .filter((x) => x.granteeOrgId === b.snap.orgId && shareActive(x, now))
      .map((x) => x.grantorOrgId),
  );
  for (const id of grantors) {
    const a = orgs.byId(id);
    if (!a) continue;
    const v = visibleRanges(s, `@${a.snap.slug}/*`, orgs, now);
    if (!v.patterns.length) continue;
    out.push({
      org: a.snap.slug,
      patterns: v.patterns.map((p) => {
        const pat = p.kind === 'all' ? '*' : p.kind === 'subtree' ? `${p.base}/*` : p.base;
        const probe =
          p.kind === 'all'
            ? PROBE
            : p.kind === 'exact' || p.base.split('/').length >= 8
              ? p.base
              : `${p.base}/${PROBE}`;
        return { pattern: pat, permissions: resolve(s, `@${a.snap.slug}/${probe}`, orgs, { now }).perms };
      }),
    });
  }
  return out;
}

/** Validation des scopes d'une clé : un member ne peut pas excéder ses propres droits (§4.5). */
export function scopeWithin(
  s: Subject,
  scope: { pattern: string; perms: number },
  orgs: OrgLookup,
  now = Date.now(),
): boolean {
  if (!isValidPattern(scope.pattern)) return false;
  if (s.role === 'owner' || s.role === 'admin') return true;
  const p = parsePattern(scope.pattern)!;
  const probe =
    p.kind === 'all'
      ? PROBE
      : p.kind === 'exact' || p.base.split('/').length >= 8
        ? p.base
        : `${p.base}/${PROBE}`;
  // Le principal doit avoir les bits demandés sur tout le motif : on vérifie la racine du motif
  // et l'absence de deny plus spécifique en exigeant ces bits via les grants couvrants.
  const ref = p.slug ? `@${p.slug}/${probe}` : probe;
  const eff = resolve(s, ref, orgs, { now }).perms;
  if ((eff & scope.perms) !== scope.perms) return false;
  // Un deny plus spécifique à l'intérieur du motif rend le scope excessif.
  const b = orgs.byId(s.orgId);
  const subj = new Set(s.subjects);
  for (const g of b?.snap.grants ?? []) {
    if (g.effect !== 'deny' || !subj.has(g.subject) || !active(g, now) || (g.perms & scope.perms) === 0)
      continue;
    const gp = parsePattern(g.pattern);
    if (
      gp &&
      intersectPatterns(
        { ...gp, slug: gp.slug === b!.snap.slug ? null : gp.slug },
        { ...p, slug: p.slug === b!.snap.slug ? null : p.slug },
      )
    )
      return false;
  }
  return true;
}
