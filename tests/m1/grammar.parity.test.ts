// M1-CA-04 : classification identique TS / SQL sur la table de référence (dont C-19).
import { isValidPath, isValidPattern, isValidTopicRef } from '@kerno/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freshDb } from '../helpers/db.ts';

const seg64 = 'a'.repeat(64);
export const VALID_PATHS = [
  'a',
  '0',
  'proj',
  'proj/x',
  'project-x/spec/intro',
  'doc/spec/01-intro',
  'a.b',
  'a_b',
  'a-b',
  'a/b/c/d/e/f/g/h',
  seg64,
  `${seg64}/${seg64}/${seg64}/${'b'.repeat(60)}`,
  'x9/y8',
  '9lives',
  'v1.2.3/notes',
  'kerno/x',
  'x',
  'a..b',
  'a/cb',
  'x/y.json',
  'team_a/log',
  'z/z/z',
  'n0/n1/n2',
  'e.x',
  'k-e-y',
  'q/q_',
  'a1/b2/c3',
  'log/2026-11-25',
];
export const INVALID_PATHS = [
  '',
  'Proj/x',
  'proj//x',
  'proj/../x',
  'proj/%2e%2e/x',
  'proj/x/',
  'proj/х',
  '/proj',
  'proj/',
  '.proj',
  '-proj',
  '_proj',
  'proj/.x',
  'proj/-x',
  'pro j',
  'proj:x',
  'proj\\x',
  'a/b/c/d/e/f/g/h/i',
  `${seg64}a`,
  'proj/x\n',
  '\nproj',
  'proj\t',
  'PROJ',
  'é',
  'proj/x?y',
  'proj/x#y',
  'proj/*',
  '*',
  '@acme/x',
  'proj/x*',
  '_kerno',
  '_kerno/x',
  'proj/%41',
  `${seg64}/${seg64}/${seg64}/${seg64}`,
  'a/b/../c',
  '..',
  '.',
  'proj/x/.',
  'ａ',
  'proj\u0000x',
  'proj/x ',
  'q/_q',
];
export const VALID_PATTERNS = [
  '*',
  'proj',
  'proj/*',
  'proj/x',
  'proj/x/*',
  '@acme/*',
  '@acme/proj',
  '@acme/proj/*',
  '@abc/x/y/z',
  'a/b/c/d/e/f/g/h',
  'a/b/c/d/e/f/g/h/*',
  '@a-b-c/d',
  '@acme9/x',
];
export const INVALID_PATTERNS = [
  '',
  '**',
  'proj*',
  'proj/*/x',
  'proj/x*',
  '*/x',
  '@acme',
  '@acme/',
  '@ac/x',
  '@Acme/x',
  '@9acme/x',
  'proj/',
  '/*',
  'Proj/*',
  '@acme/*/x',
  'proj/**',
  'proj/../*',
  `@${'a'.repeat(41)}/x`,
  'proj//*',
  'a/b/c/d/e/f/g/h/i/*',
];

describe('grammar parity TS ↔ SQL (M1-CA-04)', () => {
  let db: Awaited<ReturnType<typeof freshDb>>;
  beforeAll(async () => {
    db = await freshDb();
  });
  afterAll(async () => db.drop());

  it('reference table has ≥ 40 valid and ≥ 60 invalid entries', () => {
    expect(VALID_PATHS.length + VALID_PATTERNS.length).toBeGreaterThanOrEqual(40);
    expect(INVALID_PATHS.length + INVALID_PATTERNS.length).toBeGreaterThanOrEqual(60);
  });

  it('classifies paths identically', async () => {
    for (const p of VALID_PATHS) expect(isValidPath(p), p).toBe(true);
    for (const p of INVALID_PATHS) expect(isValidPath(p), JSON.stringify(p)).toBe(false);
    const all = [...VALID_PATHS, ...INVALID_PATHS.filter((p) => !p.includes('\u0000'))];
    const r = await db.pool.query<{ p: string; ok: boolean }>(
      'SELECT p, kerno.is_valid_topic(p) AS ok FROM unnest($1::text[]) p',
      [all],
    );
    for (const row of r.rows) expect(row.ok, JSON.stringify(row.p)).toBe(isValidPath(row.p));
  });

  it('classifies patterns identically', async () => {
    for (const p of VALID_PATTERNS) expect(isValidPattern(p), p).toBe(true);
    for (const p of INVALID_PATTERNS) expect(isValidPattern(p), p).toBe(false);
    const all = [
      ...VALID_PATTERNS,
      ...INVALID_PATTERNS,
      ...VALID_PATHS,
      ...INVALID_PATHS.filter((p) => !p.includes('\u0000')),
    ];
    const r = await db.pool.query<{ p: string; ok: boolean }>(
      'SELECT p, kerno.is_valid_pattern(p) AS ok FROM unnest($1::text[]) p',
      [all],
    );
    for (const row of r.rows) expect(row.ok, JSON.stringify(row.p)).toBe(isValidPattern(row.p));
  });

  it('topic refs accept @slug/ prefix only with a valid path', () => {
    expect(isValidTopicRef('@acme/proj/x')).toBe(true);
    expect(isValidTopicRef('@acme/_kerno/x')).toBe(false);
    expect(isValidTopicRef('@ac/proj')).toBe(false);
    expect(isValidTopicRef('@acme/Proj')).toBe(false);
  });
});
