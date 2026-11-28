/**
 * M3-CA-07 (partie moteur) et M3-CA-16 : cas limites SPEC §3.6 évaluables sans réseau, sur le
 * moteur pur. Les cas qui exigent le bus (codes d'erreur de bout en bout, claims, comptage) sont
 * dans acl.edge-cases.test.ts.
 */
import { resolve, scopeWithin, sharedWithMe, visibleRanges } from '@kerno/acl';
import { formatPattern, KernoError } from '@kerno/core';
import { describe, expect, it } from 'vitest';
import { human, humanKey, serviceKey, World } from './acl-world.ts';

const R = 1,
  W = 2,
  AP = 4,
  CL = 8,
  AD = 16,
  ALL = 31;

describe('ACL : cas limites sur le moteur (SPEC §3.6)', () => {
  it('C-01 : proj/* ne couvre pas proj', () => {
    const w = new World();
    const a = w.org('acme', { memberBaseline: 0 });
    w.grant(a, { pattern: 'proj/*', perms: R, effect: 'allow', subject: 'role:member' });
    const m = human(a, 'member');
    expect(resolve(m, 'proj', w).perms).toBe(0);
    expect(resolve(m, 'proj/a', w).perms).toBe(R);
  });

  it('C-02 : alignement sur les segments (proj/* ≠ project-secret/a)', () => {
    const w = new World();
    const a = w.org('acme', { memberBaseline: 0 });
    w.grant(a, { pattern: 'proj/*', perms: R, effect: 'allow', subject: 'role:member' });
    expect(resolve(human(a, 'member'), 'project-secret/a', w).visible).toBe(false);
  });

  it('C-03 : baseline read, deny read hr/* pour role:member', () => {
    const w = new World();
    const a = w.org('acme', { memberBaseline: R });
    w.grant(a, { pattern: 'hr/*', perms: R, effect: 'deny', subject: 'role:member' });
    const m = human(a, 'member');
    expect(resolve(m, 'hr/x', w).visible).toBe(false);
    expect(resolve(m, 'eng/x', w).perms).toBe(R);
  });

  it('C-04 : un deny visant un owner est ignoré en interne', () => {
    const w = new World();
    const a = w.org('acme');
    w.grant(a, { pattern: '*', perms: ALL, effect: 'deny', subject: 'user:boss' });
    expect(resolve(human(a, 'owner', 'boss'), 'x', w).perms).toBe(ALL);
    // mais pas pour un admin
    expect(resolve(human(a, 'admin', 'boss'), 'x', w).perms).toBe(0);
  });

  it('C-05 : clé docs/*:read+write d’un member baseline read → read', () => {
    const w = new World();
    const a = w.org('acme', { memberBaseline: R });
    const k = humanKey(human(a, 'member'), 'k1', [{ pattern: 'docs/*', perms: R | W }]);
    expect(resolve(k, 'docs/a', w).perms).toBe(R);
    expect(resolve(k, 'other/a', w).perms).toBe(0);
  });

  it('C-08 : share read,write proj/* + deny write proj/legal/*', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R | W },
      { pattern: 'proj/legal/*', perms: W, effect: 'deny' },
    ]);
    const adminB = human(b, 'admin');
    expect(resolve(adminB, '@aaa/proj/x', w).perms).toBe(R | W);
    expect(resolve(adminB, '@aaa/proj/legal/y', w).perms).toBe(R);
  });

  it('C-09 : member de B sans grant interne → rien ; admin de B → droits du share', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb', { memberBaseline: ALL & ~AD });
    w.share(a, b, [{ pattern: 'proj/*', perms: R | AP }]);
    expect(resolve(human(b, 'member'), '@aaa/proj/x', w).visible).toBe(false);
    expect(resolve(human(b, 'admin'), '@aaa/proj/x', w).perms).toBe(R | AP);
    expect(resolve(human(b, 'owner'), '@aaa/proj/x', w).perms).toBe(R | AP);
  });

  it('C-10 : grant interne @a/proj/*:read pour une équipe, borné par le share', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: 'proj/sub/*', perms: R }]);
    w.grant(b, { pattern: '@aaa/proj/*', perms: R | W, effect: 'allow', subject: 'team:t1' });
    const m = human(b, 'member', 'u2', ['t1']);
    expect(resolve(m, '@aaa/proj/sub/x', w).perms).toBe(R);
    expect(resolve(m, '@aaa/proj/other', w).perms).toBe(0);
    expect(resolve(human(b, 'member', 'u3'), '@aaa/proj/sub/x', w).perms).toBe(0);
  });

  it('C-11 (moteur) : un grant de B sur @a/… ne donne rien à une 3ᵉ org C', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    const c = w.org('ccc');
    w.share(a, b, [{ pattern: 'proj/*', perms: R }]);
    // B tente un partage vers C portant sur des chemins de A : il n'a pas de sens (motif sans @
    // côté B = chemins de B) ; C ne voit jamais @aaa/.
    w.share(b, c, [{ pattern: 'proj/*', perms: R }]);
    expect(resolve(human(c, 'owner'), '@aaa/proj/x', w).visible).toBe(false);
    expect(resolve(human(c, 'owner'), '@bbb/proj/x', w).perms).toBe(R);
  });

  it('C-12 / C-13 : share révoqué, résilié ou expiré → invisible', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    const sh = w.share(a, b, [{ pattern: 'proj/*', perms: R | W | CL }]);
    const ob = human(b, 'owner');
    expect(resolve(ob, '@aaa/proj/x', w).perms).toBe(R | W | CL);
    sh.accessExpiresAt = 1000;
    expect(resolve(ob, '@aaa/proj/x', w, { now: 999 }).visible).toBe(true);
    expect(resolve(ob, '@aaa/proj/x', w, { now: 1000 }).visible).toBe(false);
    sh.accessExpiresAt = null;
    sh.status = 'revoked';
    expect(resolve(ob, '@aaa/proj/x', w).visible).toBe(false);
  });

  it('C-16 / C-21 : org inconnue et org sans share : même décision, aucune fuite', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.grant(a, { pattern: '*', perms: R, effect: 'allow', subject: 'role:member' });
    const unknown = resolve(human(b, 'owner'), '@inconnu/x', w);
    const noShare = resolve(human(b, 'owner'), '@aaa/x', w);
    expect(unknown.perms).toBe(0);
    expect(noShare.perms).toBe(0);
    expect(noShare.visible).toBe(unknown.visible);
  });

  it('C-17 : visibleRanges(@a/*) se limite au partage', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: 'proj/*', perms: R }]);
    const v = visibleRanges(human(b, 'admin'), '@aaa/*', w);
    expect(v.patterns.map(formatPattern)).toEqual(['proj/*']);
    expect(visibleRanges(human(b, 'admin'), '@aaa/other/*', w).patterns).toEqual([]);
    expect(visibleRanges(human(b, 'admin'), '@inconnu/*', w).patterns).toEqual([]);
  });

  it('C-18 : deny read proj/secret/* filtré par resolve', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R },
      { pattern: 'proj/secret/*', perms: R, effect: 'deny' },
    ]);
    const ob = human(b, 'owner');
    expect(resolve(ob, '@aaa/proj/secret/k', w).visible).toBe(false);
    expect(resolve(ob, '@aaa/proj/open', w).visible).toBe(true);
  });

  it('C-19 : références piégées → INVALID_ARGUMENT', () => {
    const w = new World();
    const a = w.org('aaa');
    for (const ref of [
      'Proj/x',
      'proj//x',
      'proj/../x',
      'proj/%2e%2e/x',
      'proj/x/',
      'proj/х',
      '@AAA/x',
      '@aaa/',
      'a:b',
      'a{b}',
    ]) {
      expect(() => resolve(human(a, 'owner'), ref, w), ref).toThrow(KernoError);
    }
  });

  it('C-20 : @slug de l’appelant = accès interne', () => {
    const w = new World();
    const a = w.org('aaa', { memberBaseline: R });
    const d = resolve(human(a, 'member'), '@aaa/x', w);
    expect(d.external).toBe(false);
    expect(d.perms).toBe(R);
  });

  it('C-22 / C-34 : org suspendue → aucun accès partenaire', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: '*', perms: R }]);
    a.status = 'suspended';
    expect(resolve(human(b, 'owner'), '@aaa/x', w).visible).toBe(false);
    a.status = 'deleting';
    expect(resolve(human(b, 'owner'), '@aaa/x', w).visible).toBe(false);
    a.status = 'restricted'; // C-23 : lectures autorisées (les écritures sont bloquées par admit/scripts)
    expect(resolve(human(b, 'owner'), '@aaa/x', w).perms).toBe(R);
  });

  it('allow_outbound_shares / allow_inbound_shares coupent le partage', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: '*', perms: R }]);
    a.allowOutbound = false;
    expect(resolve(human(b, 'owner'), '@aaa/x', w).visible).toBe(false);
    a.allowOutbound = true;
    b.allowInbound = false;
    expect(resolve(human(b, 'owner'), '@aaa/x', w).visible).toBe(false);
  });

  it('C-25 : grant expiré ignoré sans invalidation de cache', () => {
    const w = new World();
    const a = w.org('aaa', { memberBaseline: 0 });
    w.grant(a, { pattern: 'p/*', perms: R, effect: 'allow', subject: 'role:member', expiresAt: 5000 });
    const m = human(a, 'member');
    expect(resolve(m, 'p/x', w, { now: 4999 }).perms).toBe(R);
    expect(resolve(m, 'p/x', w, { now: 5000 }).perms).toBe(0);
  });

  it('C-26 : deny admin retire admin seul après normalisation', () => {
    const w = new World();
    const a = w.org('aaa', { memberBaseline: 0 });
    w.grant(a, { pattern: 'proj/*', perms: AD, effect: 'allow', subject: 'team:t' });
    w.grant(a, { pattern: 'proj/*', perms: AD, effect: 'deny', subject: 'role:member' });
    expect(resolve(human(a, 'member', 'u', ['t']), 'proj/x', w).perms).toBe(R | W | AP | CL);
  });

  it('C-28 : jamais admin via un partage (override de claim impossible)', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: '*', perms: R | W | AP | CL }]);
    w.grant(b, { pattern: '@aaa/*', perms: AD, effect: 'allow', subject: 'team:t' });
    const d = resolve(human(b, 'member', 'u', ['t']), '@aaa/x', w);
    expect(d.perms & AD).toBe(0);
    expect(d.perms).toBe(R | W | AP | CL);
  });

  it('C-30 : le grant de share le plus spécifique décide l’imputation', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R | W, billedTo: 'owner' },
      { pattern: 'proj/x/*', perms: R | W, billedTo: 'consumer' },
    ]);
    expect(resolve(human(b, 'owner'), '@aaa/proj/x/y', w, { bit: W }).billedTo).toBe('self');
    expect(resolve(human(b, 'owner'), '@aaa/proj/z', w, { bit: W }).billedTo).toBe('owner');
  });

  it('C-31 : seul le grant qui contient le bit compte', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R, billedTo: 'owner' },
      { pattern: 'proj/x/*', perms: W, billedTo: 'consumer' },
    ]);
    expect(resolve(human(b, 'owner'), '@aaa/proj/x/y', w, { bit: R }).billedTo).toBe('owner');
    expect(resolve(human(b, 'owner'), '@aaa/proj/x/y', w, { bit: W }).billedTo).toBe('self');
  });

  it('imputation : égalité de spécificité → consumer', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: 'proj/*', perms: R, billedTo: 'owner' }]);
    w.share(a, b, [{ pattern: 'proj/*', perms: R, billedTo: 'consumer' }], { id: 'sx' });
    expect(resolve(human(b, 'owner'), '@aaa/proj/y', w, { bit: R }).billedTo).toBe('self');
  });

  it('list/assemble : owner seulement si tous les grants correspondants sont owner', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R, billedTo: 'owner' },
      { pattern: 'docs/*', perms: R, billedTo: 'consumer' },
    ]);
    const ob = human(b, 'owner');
    expect(visibleRanges(ob, '@aaa/proj/*', w).billedTo).toBe('owner');
    expect(visibleRanges(ob, '@aaa/*', w).billedTo).toBe('self');
  });

  it('clés de compte de service et d’org : role:agent-service, bornées par les scopes', () => {
    const w = new World();
    const a = w.org('aaa', { memberBaseline: ALL & ~AD });
    w.grant(a, { pattern: 'agents/*', perms: R | W, effect: 'allow', subject: 'role:agent-service' });
    w.grant(a, { pattern: 'ops/*', perms: AP, effect: 'allow', subject: 'service_account:sa1' });
    const sa = serviceKey(a, 'sa1', 'k9', [{ pattern: '*', perms: ALL }]);
    expect(resolve(sa, 'agents/x', w).perms).toBe(R | W);
    expect(resolve(sa, 'ops/x', w).perms).toBe(AP);
    expect(resolve(sa, 'other', w).perms).toBe(0); // pas de baseline pour les agents
    const orgKey = serviceKey(a, null, 'k10', [{ pattern: 'agents/*', perms: R }]);
    expect(resolve(orgKey, 'agents/x', w).perms).toBe(R);
    expect(resolve(orgKey, 'ops/x', w).perms).toBe(0);
  });

  it('clé : un scope sur un montage doit commencer par @slug/', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [{ pattern: 'proj/*', perms: R }]);
    const ob = human(b, 'owner');
    expect(resolve(humanKey(ob, 'k', [{ pattern: '*', perms: ALL }]), '@aaa/proj/x', w).perms).toBe(0);
    expect(resolve(humanKey(ob, 'k', [{ pattern: '@aaa/*', perms: R }]), '@aaa/proj/x', w).perms).toBe(R);
  });

  it('sharedWithMe et scopeWithin', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb', { memberBaseline: R });
    w.share(a, b, [{ pattern: 'proj/*', perms: R | W }]);
    expect(sharedWithMe(human(b, 'admin'), w)).toEqual([
      { org: 'aaa', patterns: [{ pattern: 'proj/*', permissions: R | W }] },
    ]);
    expect(sharedWithMe(human(b, 'member'), w)).toEqual([]);
    const m = human(b, 'member');
    expect(scopeWithin(m, { pattern: 'docs/*', perms: R }, w)).toBe(true);
    expect(scopeWithin(m, { pattern: 'docs/*', perms: R | W }, w)).toBe(false);
    w.grant(b, { pattern: 'docs/private/*', perms: R, effect: 'deny', subject: 'role:member' });
    expect(scopeWithin(m, { pattern: 'docs/*', perms: R }, w)).toBe(false);
    expect(scopeWithin(human(b, 'admin'), { pattern: '*', perms: ALL }, w)).toBe(true);
  });
});

describe('ACL : explain (M3-CA-16)', () => {
  it('la trace interne liste baseline, grants et scopes, cohérente avec resolve', () => {
    const w = new World();
    const a = w.org('aaa', { memberBaseline: R });
    w.grant(a, { pattern: 'hr/*', perms: R, effect: 'deny', subject: 'role:member' });
    const k = humanKey(human(a, 'member'), 'k1', [{ pattern: '*', perms: R | W }]);
    const d = resolve(k, 'hr/x', w, { explain: true });
    expect(d.perms).toBe(resolve(k, 'hr/x', w).perms);
    expect(d.trace?.map((t) => t.step)).toEqual(['baseline', 'grant_deny', 'key_scopes']);
  });

  it('pour @a/… la trace ne révèle que shareSet, jamais les grants de A', () => {
    const w = new World();
    const a = w.org('aaa');
    const b = w.org('bbb');
    w.share(a, b, [
      { pattern: 'proj/*', perms: R | W },
      { pattern: 'proj/legal/*', perms: W, effect: 'deny' },
    ]);
    const d = resolve(human(b, 'admin'), '@aaa/proj/legal/y', w, { explain: true });
    const json = JSON.stringify(d.trace);
    expect(json).not.toContain('legal');
    expect(json).not.toMatch(/share:/);
    expect(d.trace?.find((t) => t.step === 'share_set')?.detail).toEqual({ perms: R });
  });
});
