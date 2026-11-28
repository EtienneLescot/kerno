/** Construction d'univers ACL en mémoire pour les tests du moteur pur (packages/acl). */
import {
  type CompiledOrg,
  compile,
  type GrantRow,
  type OrgLookup,
  type OrgSnapshot,
  type ShareRow,
  type Subject,
} from '@kerno/acl';

let seq = 0;
export const gid = () => `g${++seq}`;

export function snap(slug: string, over: Partial<OrgSnapshot> = {}): OrgSnapshot {
  return {
    orgId: `id-${slug}`,
    slug,
    status: 'active',
    memberBaseline: 1,
    allowInbound: true,
    allowOutbound: true,
    grants: [],
    shares: [],
    ...over,
  };
}

export class World implements OrgLookup {
  readonly snaps = new Map<string, OrgSnapshot>();
  private compiled = new Map<string, CompiledOrg>();

  add(s: OrgSnapshot) {
    this.snaps.set(s.orgId, s);
    this.compiled.delete(s.orgId);
    return s;
  }
  org(slug: string, over: Partial<OrgSnapshot> = {}) {
    return this.add(snap(slug, over));
  }
  grant(org: OrgSnapshot, g: Omit<GrantRow, 'id'> & { id?: string }) {
    const row = { id: gid(), ...g } as GrantRow;
    org.grants.push(row);
    this.compiled.delete(org.orgId);
    return row;
  }
  /** Partage actif A → B ; ajoute la ligne aux deux instantanés. */
  share(
    a: OrgSnapshot,
    b: OrgSnapshot,
    grants: { pattern: string; perms: number; effect?: 'allow' | 'deny'; billedTo?: 'owner' | 'consumer' }[],
    over: Partial<ShareRow> = {},
  ) {
    const sh: ShareRow = {
      id: `s${++seq}`,
      grantorOrgId: a.orgId,
      granteeOrgId: b.orgId,
      status: 'active',
      ...over,
    };
    a.shares.push(sh);
    b.shares.push(sh);
    for (const g of grants) {
      const effect = g.effect ?? 'allow';
      this.grant(a, {
        pattern: g.pattern,
        perms: g.perms,
        effect,
        subject: `share:${sh.id}`,
        billedTo: effect === 'allow' ? (g.billedTo ?? 'consumer') : null,
      });
    }
    this.compiled.delete(b.orgId);
    return sh;
  }
  touch(o: OrgSnapshot) {
    this.compiled.delete(o.orgId);
  }
  byId(id: string) {
    const s = this.snaps.get(id);
    if (!s) return undefined;
    let c = this.compiled.get(id);
    if (!c) {
      c = compile(s);
      this.compiled.set(id, c);
    }
    return c;
  }
  bySlug(slug: string) {
    for (const s of this.snaps.values()) if (s.slug === slug) return this.byId(s.orgId);
    return undefined;
  }
}

export const human = (
  org: OrgSnapshot,
  role: 'owner' | 'admin' | 'member',
  user = 'u1',
  teams: string[] = [],
): Subject => ({
  orgId: org.orgId,
  subjects: [`user:${user}`, `role:${role}`, ...teams.map((t) => `team:${t}`)],
  role,
  scopes: null,
});

export const humanKey = (
  h: Subject,
  keyId: string,
  scopes: { pattern: string; perms: number }[],
): Subject => ({
  ...h,
  subjects: [...h.subjects, `api_key:${keyId}`],
  scopes,
});

export const serviceKey = (
  org: OrgSnapshot,
  sa: string | null,
  keyId: string,
  scopes: { pattern: string; perms: number }[],
): Subject => ({
  orgId: org.orgId,
  subjects: [`api_key:${keyId}`, 'role:agent-service', ...(sa ? [`service_account:${sa}`] : [])],
  role: null,
  scopes,
});
