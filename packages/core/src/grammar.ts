/**
 * Grammaire des chemins et motifs (SPEC §0.5). Ces regex sont partagées à l'identique avec
 * les fonctions SQL kerno.is_valid_topic / kerno.is_valid_pattern (test de parité M1-CA-04).
 */
export const SEG = '[a-z0-9][a-z0-9._-]{0,63}';
export const SLUG = '[a-z][a-z0-9-]{2,39}';
// Pas de ReDoS : motifs constants, ancrés, quantificateurs bornés et segments séparés par « / »
// (aucune ambiguïté de découpage) ; vérifié par Semgrep detect-redos, signalé ici à tort.
// nosemgrep
export const PATH_RE = new RegExp(`^${SEG}(/${SEG}){0,7}$`);
// nosemgrep
export const TOPIC_RE = new RegExp(`^(@${SLUG}/)?${SEG}(/${SEG}){0,7}$`);
// nosemgrep
export const PATTERN_RE = new RegExp(`^(\\*|(@${SLUG}/)?(\\*|${SEG}(/${SEG}){0,7}(/\\*)?))$`);
export const SLUG_RE = new RegExp(`^${SLUG}$`);
export const MAX_PATH_BYTES = 255;
export const MAX_PATTERN_BYTES = 300;
export const RESERVED_FIRST_SEGMENT = '_kerno';

const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

/** Chemin relatif à une org (sans préfixe @slug/). */
export function isValidPath(p: string): boolean {
  return (
    typeof p === 'string' &&
    PATH_RE.test(p) &&
    bytes(p) <= MAX_PATH_BYTES &&
    p.split('/', 1)[0] !== RESERVED_FIRST_SEGMENT
  );
}

/** Référence de topic, éventuellement préfixée par @slug/. */
export function isValidTopicRef(ref: string): boolean {
  if (typeof ref !== 'string' || !TOPIC_RE.test(ref)) return false;
  const { path } = splitRef(ref);
  return isValidPath(path);
}

export function isValidPattern(p: string): boolean {
  return typeof p === 'string' && PATTERN_RE.test(p) && bytes(p) <= MAX_PATTERN_BYTES;
}

export interface TopicRef {
  /** Slug de l'org cible si la référence commence par @slug/, sinon null (org de l'appelant). */
  slug: string | null;
  path: string;
}

export function splitRef(ref: string): TopicRef {
  if (ref.startsWith('@')) {
    const i = ref.indexOf('/');
    return { slug: ref.slice(1, i), path: ref.slice(i + 1) };
  }
  return { slug: null, path: ref };
}

export function parseTopicRef(ref: string): TopicRef | null {
  return isValidTopicRef(ref) ? splitRef(ref) : null;
}

export type PatternKind = 'all' | 'exact' | 'subtree';
export interface Pattern {
  slug: string | null;
  kind: PatternKind;
  /** Chemin de base ('' pour 'all'). */
  base: string;
}

export function parsePattern(p: string): Pattern | null {
  if (!isValidPattern(p)) return null;
  let slug: string | null = null;
  let rest = p;
  if (p.startsWith('@')) {
    const i = p.indexOf('/');
    slug = p.slice(1, i);
    rest = p.slice(i + 1);
  }
  if (rest === '*') return { slug, kind: 'all', base: '' };
  if (rest.endsWith('/*')) return { slug, kind: 'subtree', base: rest.slice(0, -2) };
  return { slug, kind: 'exact', base: rest };
}

/**
 * Le motif sélectionne-t-il le chemin ? Alignement strict sur les segments :
 * 'a/b' → a/b seulement ; 'a/b/*' → descendants stricts ; '*' → tout.
 * Le slug du motif et celui de la référence doivent coïncider (null = même org).
 */
export function matchPattern(pattern: Pattern, ref: TopicRef): boolean {
  if (pattern.slug !== ref.slug) return false;
  switch (pattern.kind) {
    case 'all':
      return true;
    case 'exact':
      return ref.path === pattern.base;
    case 'subtree':
      return ref.path.startsWith(`${pattern.base}/`);
  }
}

/** Bornes lexicographiques [from, to) pour ZRANGEBYLEX couvrant le motif (sans slug). */
export function lexRange(pattern: Pattern): { from: string; to: string; exact: boolean } {
  switch (pattern.kind) {
    case 'all':
      return { from: '-', to: '+', exact: false };
    case 'exact':
      return { from: `[${pattern.base}`, to: `[${pattern.base}`, exact: true };
    case 'subtree':
      return { from: `[${pattern.base}/`, to: `(${pattern.base}/\xff`, exact: false };
  }
}

/** Intersection de deux motifs de la même org (null si disjoints). */
export function intersectPatterns(a: Pattern, b: Pattern): Pattern | null {
  if (a.slug !== b.slug) return null;
  if (a.kind === 'all') return b;
  if (b.kind === 'all') return a;
  const ref = (p: string) => ({ slug: a.slug, path: p });
  if (a.kind === 'exact' && b.kind === 'exact') return a.base === b.base ? a : null;
  if (a.kind === 'exact') return matchPattern(b, ref(a.base)) ? a : null;
  if (b.kind === 'exact') return matchPattern(a, ref(b.base)) ? b : null;
  // deux sous-arbres : le plus profond s'il est inclus dans l'autre
  if (a.base === b.base) return a;
  if (a.base.startsWith(`${b.base}/`)) return a;
  if (b.base.startsWith(`${a.base}/`)) return b;
  return null;
}

/** Retire les motifs couverts par d'autres (résultat : motifs disjoints, triés). */
export function normalizePatterns(ps: Pattern[]): Pattern[] {
  const covers = (big: Pattern, small: Pattern) => intersectPatterns(big, small) === small && big !== small;
  const uniq = ps.filter(
    (p, i) => ps.findIndex((q) => q.kind === p.kind && q.base === p.base && q.slug === p.slug) === i,
  );
  return uniq
    .filter((p) => !uniq.some((q) => q !== p && covers(q, p)))
    .sort((x, y) => (x.base < y.base ? -1 : x.base > y.base ? 1 : 0));
}

export function formatPattern(p: Pattern): string {
  const pre = p.slug ? `@${p.slug}/` : '';
  if (p.kind === 'all') return `${pre}*`;
  return p.kind === 'subtree' ? `${pre}${p.base}/*` : `${pre}${p.base}`;
}
