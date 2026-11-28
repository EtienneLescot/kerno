// M1-CA-05 : alignement sur les segments, cohérence ensembliste de matchPattern et intersectPatterns.
import {
  formatPattern,
  intersectPatterns,
  lexRange,
  matchPattern,
  type Pattern,
  parsePattern,
} from '@kerno/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const seg = fc.constantFrom('a', 'b', 'proj', 'project', 'project-secret', 'x', 'x1', 'spec', 'a.b', 'a_b');
const path = fc.array(seg, { minLength: 1, maxLength: 5 }).map((s) => s.join('/'));
const pattern: fc.Arbitrary<Pattern> = fc.oneof(
  fc.constant<Pattern>({ slug: null, kind: 'all', base: '' }),
  path.map((b): Pattern => ({ slug: null, kind: 'exact', base: b })),
  path.map((b): Pattern => ({ slug: null, kind: 'subtree', base: b })),
);

/** Définition ensembliste de référence, indépendante de l'implémentation. */
function setMember(p: Pattern, x: string): boolean {
  if (p.kind === 'all') return true;
  const ps = p.base.split('/');
  const xs = x.split('/');
  if (p.kind === 'exact') return ps.length === xs.length && ps.every((s, i) => s === xs[i]);
  return xs.length > ps.length && ps.every((s, i) => s === xs[i]);
}

describe('pattern properties (M1-CA-05)', () => {
  it('proj/* never covers project/x (segment alignment)', () => {
    const p = parsePattern('proj/*')!;
    expect(matchPattern(p, { slug: null, path: 'project/x' })).toBe(false);
    expect(matchPattern(p, { slug: null, path: 'project-secret/x' })).toBe(false);
    expect(matchPattern(p, { slug: null, path: 'proj' })).toBe(false);
    expect(matchPattern(p, { slug: null, path: 'proj/x' })).toBe(true);
  });

  it('matchPattern equals the set definition on 10 000 generated cases', () => {
    fc.assert(
      fc.property(pattern, path, (p, x) => matchPattern(p, { slug: null, path: x }) === setMember(p, x)),
      { numRuns: 10_000 },
    );
  });

  it('a pattern never matches another org', () => {
    fc.assert(
      fc.property(pattern, path, (p, x) => !matchPattern(p, { slug: 'other', path: x })),
      { numRuns: 2_000 },
    );
  });

  it('intersection is sound: x ∈ a∩b ⇔ x ∈ a ∧ x ∈ b', () => {
    fc.assert(
      fc.property(pattern, pattern, path, (a, b, x) => {
        const i = intersectPatterns(a, b);
        const both = setMember(a, x) && setMember(b, x);
        return i === null ? !both : setMember(i, x) === both;
      }),
      { numRuns: 10_000 },
    );
  });

  it('lexRange bounds contain exactly the subtree (byte order)', () => {
    fc.assert(
      fc.property(path, path, (base, x) => {
        const r = lexRange({ slug: null, kind: 'subtree', base });
        const from = r.from.slice(1);
        const to = r.to.slice(1);
        const inRange =
          Buffer.compare(Buffer.from(x), Buffer.from(from)) >= 0 &&
          Buffer.compare(Buffer.from(x), Buffer.from(to)) < 0;
        return inRange === x.startsWith(`${base}/`);
      }),
      { numRuns: 5_000 },
    );
  });

  it('format ∘ parse is the identity', () => {
    for (const s of ['*', 'a', 'a/*', '@acme/*', '@acme/a/b', '@acme/a/b/*'])
      expect(formatPattern(parsePattern(s)!)).toBe(s);
  });
});
