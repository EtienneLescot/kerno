/**
 * Ménage sans IA (memory_review) : détection déterministe de ce qui empêche Kerno d'être une
 * référence unique. Le serveur signale ; l'agent de l'utilisateur décide et range.
 *
 * - chemins presque identiques (casse, accents, séparateurs, pluriel, une lettre d'écart) ;
 * - contenus proches (MinHash sur des triplets de mots, estimation de Jaccard) ;
 * - décisions en vigueur qui se recouvrent dans un même dossier (mots du résumé) ;
 * - journaux à consolider, tâches en retard, topics anciens, liens « remplacé par » cassés.
 */
import { createHash } from 'node:crypto';
import { inForce, type TopicMeta } from './meta.ts';
import { searchFold } from './revisions.ts';

export interface ReviewTopic {
  topic: string;
  summary: string | null;
  body: string;
  meta: TopicMeta | null;
  updated_at: string | null;
  pending_entries: number;
}

export type ReviewKind =
  | 'pending_log'
  | 'similar_paths'
  | 'similar_content'
  | 'overlapping_decisions'
  | 'overdue_task'
  | 'stale'
  | 'broken_link';

export interface ReviewTask {
  kind: ReviewKind;
  topics: string[];
  detail: string;
  suggestion: string;
}

export const REVIEW = {
  contentSimilarity: 0.6,
  decisionOverlap: 0.5,
  minWords: 20,
  staleDays: 90,
  hashes: 64,
} as const;

const STOP = new Set(
  'le la les un une des de du et ou en au aux pour par sur dans avec est sont the a an of to and or in on for with is are be this that ce cette ces qui que chez avec sans from into over'.split(
    ' ',
  ),
);

/** Clé de chemin normalisée : casse, accents, séparateurs et pluriel simple ignorés. */
export function pathKey(path: string): string {
  return searchFold(path)
    .split('/')
    .map((seg) => {
      const s = seg.replace(/[-_.]/g, '');
      return s.length > 3 && s.endsWith('s') ? s.slice(0, -1) : s;
    })
    .join('/');
}

/** Distance d'édition bornée (au-delà de `max`, renvoie max + 1). */
export function editDistance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

const words = (s: string) =>
  searchFold(s)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);

/** Signature MinHash des triplets de mots d'un texte (null s'il est trop court pour comparer). */
export function minhash(text: string, n: number = REVIEW.hashes): Uint32Array | null {
  const w = words(text);
  if (w.length < REVIEW.minWords) return null;
  const sig = new Uint32Array(n).fill(0xffffffff);
  for (let i = 0; i + 2 < w.length; i++) {
    const d = createHash('sha256')
      .update(`${w[i]} ${w[i + 1]} ${w[i + 2]}`)
      .digest();
    for (let k = 0; k < n; k++) {
      // n hachages dérivés de deux mots de 32 bits (double hachage)
      const h = (d.readUInt32LE(0) + Math.imul(k, d.readUInt32LE(4) | 1)) >>> 0;
      if (h < sig[k]!) sig[k] = h;
    }
  }
  return sig;
}

export function similarity(a: Uint32Array, b: Uint32Array): number {
  let same = 0;
  for (let k = 0; k < a.length; k++) if (a[k] === b[k]) same++;
  return same / a.length;
}

/** Recouvrement : part des mots du plus petit ensemble présents dans l'autre (mots de 4 lettres et plus). */
function overlap(a: Set<string>, b: Set<string>): number {
  const A = [...a].filter((w) => w.length >= 4);
  const B = new Set([...b].filter((w) => w.length >= 4));
  if (!A.length || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / Math.min(A.length, B.size);
}

const parent = (t: string) => t.slice(0, Math.max(0, t.lastIndexOf('/')));
const leaf = (t: string) => t.slice(t.lastIndexOf('/') + 1);

/** Calcule les tâches de ménage d'un ensemble de topics lisibles (tous déjà en mémoire). */
export function reviewTasks(topics: ReviewTopic[], now: Date, exists: (t: string) => boolean): ReviewTask[] {
  const tasks: ReviewTask[] = [];
  const live = topics.filter((t) => inForce(t.meta));
  const today = now.toISOString().slice(0, 10);

  for (const t of live)
    if (t.pending_entries > 0)
      tasks.push({
        kind: 'pending_log',
        topics: [t.topic],
        detail: `${t.pending_entries} log entr${t.pending_entries > 1 ? 'ies' : 'y'} not yet folded into the state`,
        suggestion:
          "memory_read it, fold what still holds into the state, memory_write with consolidated_through: 'latest'",
      });

  // Chemins presque identiques : même clé normalisée, ou une lettre d'écart dans le même dossier.
  const seen = new Set<string>();
  const pair = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);
  for (let i = 0; i < live.length; i++)
    for (let j = i + 1; j < live.length; j++) {
      const a = live[i]!.topic;
      const b = live[j]!.topic;
      const close =
        pathKey(a) === pathKey(b) ||
        (parent(a) === parent(b) &&
          Math.min(leaf(a).length, leaf(b).length) >= 5 &&
          editDistance(leaf(a), leaf(b), 1) <= 1);
      if (close) {
        seen.add(pair(a, b));
        tasks.push({
          kind: 'similar_paths',
          topics: [a, b],
          detail: 'two topics with nearly the same path',
          suggestion: 'merge them into one (memory_write with supersedes: [the other])',
        });
      }
    }

  // Contenus proches.
  const sigs = live.map((t) => minhash(t.body));
  for (let i = 0; i < live.length; i++)
    for (let j = i + 1; j < live.length; j++) {
      const a = sigs[i];
      const b = sigs[j];
      if (!a || !b) continue;
      const s = similarity(a, b);
      const key = pair(live[i]!.topic, live[j]!.topic);
      if (s >= REVIEW.contentSimilarity && !seen.has(key)) {
        seen.add(key);
        tasks.push({
          kind: 'similar_content',
          topics: [live[i]!.topic, live[j]!.topic],
          detail: `about ${Math.round(s * 100)}% of their wording is the same`,
          suggestion: 'merge them into one (memory_write with supersedes: [the other])',
        });
      }
    }

  // Décisions en vigueur qui se recouvrent dans un même dossier.
  const decisions = live.filter((t) => t.meta?.type === 'decision' && t.meta.status === 'active');
  const bag = (t: ReviewTopic) =>
    new Set(words(`${leaf(t.topic).replace(/[-_.]/g, ' ')} ${t.summary ?? ''}`).filter((w) => !STOP.has(w)));
  for (let i = 0; i < decisions.length; i++)
    for (let j = i + 1; j < decisions.length; j++) {
      const a = decisions[i]!;
      const b = decisions[j]!;
      if (parent(a.topic) !== parent(b.topic)) continue;
      if (seen.has(pair(a.topic, b.topic))) continue;
      if (overlap(bag(a), bag(b)) >= REVIEW.decisionOverlap)
        tasks.push({
          kind: 'overlapping_decisions',
          topics: [a.topic, b.topic],
          detail: 'two decisions in force on what looks like the same subject',
          suggestion:
            'check whether one replaces the other; if so, memory_write the newer with supersedes: [the older]',
        });
    }

  for (const t of live) {
    const m = t.meta;
    if (m?.type === 'task' && m.due && m.due < today && ['todo', 'doing', 'blocked'].includes(m.status ?? ''))
      tasks.push({
        kind: 'overdue_task',
        topics: [t.topic],
        detail: `task ${m.status}, due ${m.due}`,
        suggestion: 'ask the user at a natural moment whether it is done, moved or cancelled',
      });
    const age = t.updated_at ? (now.getTime() - Date.parse(t.updated_at)) / 86_400_000 : 0;
    if (age > REVIEW.staleDays)
      tasks.push({
        kind: 'stale',
        topics: [t.topic],
        detail: `not changed for ${Math.floor(age)} days`,
        suggestion: 'check it is still true; archive it (meta.status archived) if not',
      });
  }

  for (const t of topics)
    if (t.meta?.superseded_by && !exists(t.meta.superseded_by))
      tasks.push({
        kind: 'broken_link',
        topics: [t.topic],
        detail: `superseded by '${t.meta.superseded_by}', which no longer exists`,
        suggestion: 'restore this topic (memory_restore) or point it to the topic in force',
      });

  return tasks;
}
