/**
 * M3-CA-08 : propriétés de l'ACL (SPEC §3.3, 1 à 5) sur des univers aléatoires
 * (≤ 5 orgs, ≤ 200 grants, ≤ 8 shares). 10 000 itérations par défaut, KERNO_ACL_RUNS pour le nightly.
 */
import { type GrantRow, type OrgSnapshot, resolve, type Subject } from '@kerno/acl';
import { parsePattern } from '@kerno/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { World } from './acl-world.ts';

const RUNS = Number(process.env.KERNO_ACL_RUNS ?? 10_000);
const SLUGS = ['aaa', 'bbb', 'ccc', 'ddd', 'eee'];
const SEGS = ['a', 'b', 'c'];
const norm = (b: number) => (b & 16 ? 31 : b);

const pathArb = fc.array(fc.constantFrom(...SEGS), { minLength: 1, maxLength: 3 }).map((s) => s.join('/'));
const patternArb = fc.oneof(
  fc.constant('*'),
  pathArb,
  pathArb.map((p) => `${p}/*`),
);
const subjectsPool = [
  'role:member',
  'role:agent-service',
  'team:t1',
  'team:t2',
  'user:u1',
  'user:u2',
  'service_account:s1',
  'api_key:k1',
];

interface Spec {
  nOrgs: number;
  baselines: number[];
  flags: { in: boolean; out: boolean; susp: boolean }[];
  grants: {
    org: number;
    mount: number | null;
    pattern: string;
    perms: number;
    deny: boolean;
    subj: string;
    exp: boolean;
  }[];
  shares: {
    from: number;
    to: number;
    status: 'active' | 'revoked';
    grants: { pattern: string; perms: number; deny: boolean; owner: boolean }[];
  }[];
  principal: {
    org: number;
    role: 'owner' | 'admin' | 'member' | null;
    user: string;
    teams: string[];
    key: { pattern: string; perms: number; mount: number | null }[] | null;
  };
  probes: { org: number | null; path: string }[];
}

const specArb: fc.Arbitrary<Spec> = fc.integer({ min: 2, max: 5 }).chain((nOrgs) => {
  const org = fc.integer({ min: 0, max: nOrgs - 1 });
  const mount = fc.option(org, { nil: null, freq: 3 });
  return fc.record({
    nOrgs: fc.constant(nOrgs),
    baselines: fc.array(fc.integer({ min: 0, max: 15 }), { minLength: nOrgs, maxLength: nOrgs }),
    flags: fc.array(
      fc.record({
        in: fc.integer({ min: 0, max: 9 }).map((n) => n < 8),
        out: fc.integer({ min: 0, max: 9 }).map((n) => n < 8),
        susp: fc.integer({ min: 0, max: 9 }).map((n) => n === 0),
      }),
      { minLength: nOrgs, maxLength: nOrgs },
    ),
    grants: fc.array(
      fc.record({
        org,
        mount,
        pattern: patternArb,
        perms: fc.integer({ min: 1, max: 31 }),
        deny: fc.boolean(),
        subj: fc.constantFrom(...subjectsPool),
        exp: fc.boolean(),
      }),
      { maxLength: 60 },
    ),
    shares: fc.array(
      fc.record({
        from: org,
        to: org,
        status: fc.constantFrom('active', 'active', 'active', 'revoked') as fc.Arbitrary<
          'active' | 'revoked'
        >,
        grants: fc.array(
          fc.record({
            pattern: patternArb,
            perms: fc.integer({ min: 1, max: 15 }),
            deny: fc.boolean(),
            owner: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4 },
        ),
      }),
      { maxLength: 8 },
    ),
    principal: fc.record({
      org,
      role: fc.constantFrom('owner', 'admin', 'member', null) as fc.Arbitrary<
        'owner' | 'admin' | 'member' | null
      >,
      user: fc.constantFrom('u1', 'u2'),
      teams: fc.subarray(['t1', 't2']),
      key: fc.option(
        fc.array(fc.record({ pattern: patternArb, perms: fc.integer({ min: 1, max: 31 }), mount }), {
          maxLength: 4,
        }),
        { nil: null },
      ),
    }),
    probes: fc.array(fc.record({ org: fc.option(org, { nil: null }), path: pathArb }), {
      minLength: 1,
      maxLength: 12,
    }),
  });
});

const NOW = 1_000_000;

function build(s: Spec) {
  const w = new World();
  const orgs: OrgSnapshot[] = [];
  for (let i = 0; i < s.nOrgs; i++) {
    orgs.push(
      w.org(SLUGS[i]!, {
        memberBaseline: s.baselines[i]!,
        allowInbound: s.flags[i]!.in,
        allowOutbound: s.flags[i]!.out,
        status: s.flags[i]!.susp ? 'suspended' : 'active',
      }),
    );
  }
  for (const g of s.grants) {
    const o = orgs[g.org]!;
    const pat = g.mount !== null && g.mount !== g.org ? `@${SLUGS[g.mount]}/${g.pattern}` : g.pattern;
    w.grant(o, {
      pattern: pat,
      perms: g.perms,
      effect: g.deny ? 'deny' : 'allow',
      subject: g.subj,
      expiresAt: g.exp ? NOW - 1 : null,
    });
  }
  for (const sh of s.shares) {
    if (sh.from === sh.to) continue;
    w.share(
      orgs[sh.from]!,
      orgs[sh.to]!,
      sh.grants.map((g) => ({
        pattern: g.pattern,
        perms: g.perms,
        effect: g.deny ? 'deny' : 'allow',
        billedTo: g.owner ? 'owner' : 'consumer',
      })),
      { status: sh.status },
    );
  }
  const b = orgs[s.principal.org]!;
  const p = s.principal;
  const subjects =
    p.role === null
      ? ['role:agent-service', 'service_account:s1']
      : [`user:${p.user}`, `role:${p.role}`, ...p.teams.map((t) => `team:${t}`)];
  const owner: Subject = { orgId: b.orgId, subjects, role: p.role, scopes: null };
  const key: Subject | null = p.key
    ? {
        ...owner,
        subjects: [...subjects, 'api_key:k1'],
        scopes: p.key.map((k) => ({
          pattern: k.mount !== null && k.mount !== p.org ? `@${SLUGS[k.mount]}/${k.pattern}` : k.pattern,
          perms: k.perms,
        })),
      }
    : null;
  const refs = s.probes.map((x) =>
    x.org !== null && x.org !== p.org ? `@${SLUGS[x.org]}/${x.path}` : x.path,
  );
  return { w, orgs, b, owner, key, refs };
}

const eff = (w: World, sub: Subject, ref: string) => resolve(sub, ref, w, { now: NOW }).perms;
const subset = (a: number, b: number) => (a & ~b) === 0;

/** shareSet de référence (étapes 10 à 12), calculé indépendamment du moteur. */
function refShareSet(_w: World, a: OrgSnapshot, b: OrgSnapshot, path: string) {
  if (!a.allowOutbound || !b.allowInbound || a.status === 'suspended' || b.status === 'suspended') return 0;
  let set = 0;
  for (const sh of a.shares) {
    if (sh.grantorOrgId !== a.orgId || sh.granteeOrgId !== b.orgId || sh.status !== 'active') continue;
    let sa = 0;
    let sd = 0;
    for (const g of a.grants) {
      if (g.subject !== `share:${sh.id}`) continue;
      const pt = parsePattern(g.pattern)!;
      const m =
        pt.kind === 'all' || (pt.kind === 'exact' ? path === pt.base : path.startsWith(`${pt.base}/`));
      if (!m) continue;
      if (g.effect === 'allow') sa |= g.perms;
      else sd |= g.perms;
    }
    set |= sa & ~sd;
  }
  return set & ~16;
}

describe('ACL : propriétés (fast-check)', () => {
  it(`P1 monotonie de la révocation, P2 deny gagne, P3 borne des clés, P4 borne du partage, P5 isolation (${RUNS} itérations)`, () => {
    fc.assert(
      fc.property(specArb, fc.nat(), (s, pick) => {
        const { w, orgs, b, owner, key, refs } = build(s);
        for (const ref of refs) {
          const e = eff(w, owner, ref);
          const ext = ref.startsWith('@');
          const path = ext ? ref.slice(ref.indexOf('/') + 1) : ref;
          const a = ext ? orgs.find((o) => o.slug === ref.slice(1, ref.indexOf('/')))! : b;
          // P2 : deny gagne (sauf owner en interne)
          if (!(owner.role === 'owner' && !ext)) {
            const c = w.byId(b.orgId)!;
            for (const m of c.matching(ext ? a.slug : null, path)) {
              const g = m.grant as GrantRow;
              if (
                g.effect === 'deny' &&
                owner.subjects.includes(g.subject) &&
                (g.expiresAt ?? Infinity) > NOW
              ) {
                expect(e & g.perms).toBe(0);
              }
            }
          }
          // P4 : borne du partage, jamais admin, pas de transitivité
          if (ext) {
            expect(subset(e, refShareSet(w, a, b, path))).toBe(true);
            expect(e & 16).toBe(0);
            // P5 : isolation : hors de tout motif partagé actif → invisible
            if (refShareSet(w, a, b, path) === 0)
              expect(resolve(owner, ref, w, { now: NOW }).visible).toBe(false);
          }
          // P3 : borne des clés
          if (key) {
            const ek = eff(w, key, ref);
            // eff(clé) ⊆ eff(propriétaire) ; les grants qui visent la clé elle-même (api_key:<id>)
            // comptent du côté du propriétaire : on compare au propriétaire muni du sujet de la clé.
            const ownerWithKey = { ...owner, subjects: key.subjects };
            expect(subset(ek, norm(eff(w, ownerWithKey, ref)))).toBe(true);
            let sc = 0;
            for (const k of key.scopes!) {
              const pt = parsePattern(k.pattern)!;
              const slug = pt.slug === b.slug ? null : pt.slug;
              const target = ext ? a.slug : null;
              if (slug !== target) continue;
              if (
                pt.kind === 'all' ||
                (pt.kind === 'exact' ? path === pt.base : path.startsWith(`${pt.base}/`))
              )
                sc |= k.perms;
            }
            expect(subset(ek, norm(sc))).toBe(true);
          }
        }
        // P1 : monotonie : retirer un grant allow, un share, un scope ou dégrader le rôle
        const before = refs.map((r) => [eff(w, owner, r), key ? eff(w, key, r) : 0] as const);
        const allows = orgs.flatMap((o) =>
          o.grants.filter((g) => g.effect === 'allow').map((g) => ({ o, g })),
        );
        const choice = pick % 4;
        let o2 = owner;
        let k2 = key;
        if (choice === 0 && allows.length) {
          const { o, g } = allows[pick % allows.length]!;
          o.grants.splice(o.grants.indexOf(g), 1);
          w.touch(o);
        } else if (choice === 1) {
          const shares = orgs.flatMap((o) => o.shares.filter((x) => x.grantorOrgId === o.orgId));
          if (shares.length) shares[pick % shares.length]!.status = 'revoked';
        } else if (choice === 2 && key && key.scopes!.length) {
          const sc = [...key.scopes!];
          sc.splice(pick % sc.length, 1);
          k2 = { ...key, scopes: sc };
        } else if (choice === 3 && owner.role) {
          // owner → admin → member → retiré de l'org (plus aucun principal : ses clés tombent en cascade)
          const down = { owner: 'admin', admin: 'member', member: null } as const;
          const role = down[owner.role];
          if (role === null) {
            for (const b0 of before) expect(subset(0, b0[0])).toBe(true);
            return;
          }
          const subj = owner.subjects.filter((x) => !x.startsWith('role:'));
          subj.push(`role:${role}`);
          o2 = { ...owner, role, subjects: subj };
          if (key) k2 = { ...key, role, subjects: [...subj, 'api_key:k1'] };
        }
        refs.forEach((r, i) => {
          expect(subset(eff(w, o2, r), norm(before[i]![0]))).toBe(true);
          if (k2) expect(subset(eff(w, k2, r), norm(before[i]![1]))).toBe(true);
        });
      }),
      { numRuns: RUNS },
    );
  }, 300_000);
});
