// M2-CA-19 : aucune clé Valkey hors du hash tag de l'org ; invalides → INVALID_ARGUMENT.
import { OrgKeys } from '@kerno/bus';
import { isValidPath, KernoError, uuidv7 } from '@kerno/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const STRESS = process.env.KERNO_STRESS === '1';

describe('key construction fuzzing (M2-CA-19)', () => {
  const org = uuidv7();
  const k = new OrgKeys(org);
  const prefix = `kn:{${org}}:`;
  const check = (s: string) => {
    for (const f of [k.t, k.e, k.l]) {
      try {
        const key = f(s);
        expect(isValidPath(s)).toBe(true);
        expect(key.startsWith(prefix)).toBe(true);
        // Le hash tag est le premier {…} : aucun '{' ou '}' ne peut apparaître après.
        expect(key.slice(prefix.length)).not.toMatch(/[{}]/);
      } catch (e) {
        expect(e).toBeInstanceOf(KernoError);
        expect((e as KernoError).code).toBe('INVALID_ARGUMENT');
        expect(isValidPath(s)).toBe(false);
      }
    }
  };
  const runs = STRESS ? 100_000 : 20_000;

  it(`${runs} arbitrary strings`, () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary', maxLength: 300 }), (s) => check(s)),
      { numRuns: runs / 2 },
    );
  });

  it(`${runs / 2} grammar-shaped strings`, () => {
    const ch = fc.constantFrom(...'abcxyz019._-/{}*@:%\\ \n'.split(''), 'A', 'é', '..', '//');
    fc.assert(
      fc.property(
        fc.array(ch, { minLength: 0, maxLength: 80 }).map((a) => a.join('')),
        (s) => check(s),
      ),
      { numRuns: runs / 2 },
    );
  });

  it('org ids are validated', () => {
    expect(() => new OrgKeys('x}:evil')).toThrow();
  });
});
