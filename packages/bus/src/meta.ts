/**
 * Métadonnées d'un topic (headless workspace) : type, statut et quelques champs, rangés dans un
 * en-tête invisible en Markdown, sur la première ligne du contenu : `<!-- kerno {…} -->`.
 *
 * Elles vivent dans le contenu pour suivre sans rien changer les versions, l'historique, l'export et
 * les partages, et pour ne pas toucher aux scripts du chemin chaud (Lua et portage PL/pgSQL). Le
 * serveur les lit et les écrit ; les agents les passent en paramètre (`meta`) et les reçoivent à
 * part, jamais mêlées au contenu.
 *
 * Aucune IA : tout est déterministe (validation, fusion, valeurs par défaut).
 */
import { KernoError } from '@kerno/core';

export const TOPIC_TYPES = ['note', 'decision', 'task', 'document', 'person'] as const;
export type TopicType = (typeof TOPIC_TYPES)[number];

/** Statuts admis par type ; le premier de la liste n'est pas forcément le défaut (cf. DEFAULT_STATUS). */
export const STATUSES: Record<TopicType, readonly string[]> = {
  note: ['active', 'archived', 'superseded'],
  decision: ['proposed', 'active', 'superseded', 'rejected'],
  task: ['todo', 'doing', 'blocked', 'done', 'cancelled'],
  document: ['draft', 'active', 'archived', 'superseded'],
  person: ['active', 'archived'],
};

export const DEFAULT_STATUS: Record<TopicType, string> = {
  note: 'active',
  decision: 'active',
  task: 'todo',
  document: 'active',
  person: 'active',
};

/** Statuts qui sortent un topic de la référence en vigueur (cachés par défaut des listes). */
export const OUT_OF_FORCE = new Set(['superseded', 'archived', 'rejected', 'cancelled']);

export interface TopicMeta {
  type?: TopicType;
  status?: string;
  owner?: string;
  due?: string;
  decided_at?: string;
  /** Date jusqu'à laquelle l'information vaut (« en vigueur jusqu'au 31 mars ») : passée, elle est à revoir. */
  valid_until?: string;
  /** Date à laquelle l'agent doit en reparler de lui-même (rappel). */
  remind_on?: string;
  /** Date de l'événement que le topic décrit (réunion, livraison, rendez-vous). */
  event_on?: string;
  tags?: string[];
  /** Origine d'un document importé (adresse Notion, Drive, SharePoint, chemin de fichier) : sert à ne pas le doubler. */
  source?: string;
  /** Champs gérés par le serveur (remplacement, consolidation) : conservés tels quels. */
  supersedes?: string[];
  superseded_by?: string;
  consolidated_through?: string;
}

/** Champs que l'agent peut fixer par le paramètre `meta` (les autres sont gérés par le serveur). */
export const PUBLIC_FIELDS = [
  'type',
  'status',
  'owner',
  'due',
  'decided_at',
  'valid_until',
  'remind_on',
  'event_on',
  'tags',
  'source',
] as const;
/** Champs de date (YYYY-MM-DD) : échéance, décision, validité, rappel, événement. */
export const DATE_FIELDS = ['due', 'decided_at', 'valid_until', 'remind_on', 'event_on'] as const;
const RESERVED_FIELDS = ['supersedes', 'superseded_by', 'consolidated_through'] as const;
const FIELD_ORDER = [...PUBLIC_FIELDS, ...RESERVED_FIELDS];

const HEADER_RE = /^<!-- kerno (\{[^\n]*\}) -->(?:\r?\n|$)/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Les métadonnées ne valent que pour le texte (Markdown, texte brut). */
export const supportsMeta = (contentType: string | null | undefined) => contentType !== 'application/json';

const bad = (msg: string) => new KernoError('INVALID_ARGUMENT', msg);

function isDate(s: string) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Valide un patch de métadonnées. `null` sur un champ le retire. Les champs gérés par le serveur ne
 * sont acceptés que si `reserved` (en-tête relu depuis un contenu, opérations internes).
 */
export function normalizeMeta(
  input: unknown,
  o: { reserved?: boolean } = {},
): Partial<Record<keyof TopicMeta, unknown>> {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw bad('meta must be an object');
  const out: Partial<Record<keyof TopicMeta, unknown>> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    const reserved = (RESERVED_FIELDS as readonly string[]).includes(k);
    if (!(PUBLIC_FIELDS as readonly string[]).includes(k) && !reserved) {
      if (o.reserved) continue; // en-tête écrit par une version plus récente : champ ignoré
      throw bad(`meta.${k} is not a known field (${PUBLIC_FIELDS.join(', ')})`);
    }
    if (reserved && !o.reserved) throw bad(`meta.${k} is managed by Kerno and cannot be set directly`);
    if (v === null) {
      out[k as keyof TopicMeta] = null;
      continue;
    }
    switch (k) {
      case 'type':
        if (!(TOPIC_TYPES as readonly unknown[]).includes(v))
          throw bad(`meta.type must be one of ${TOPIC_TYPES.join(', ')}`);
        out.type = v;
        break;
      case 'status':
        if (typeof v !== 'string' || !/^[a-z_]{2,20}$/.test(v)) throw bad('meta.status is invalid');
        out.status = v;
        break;
      case 'owner':
      case 'superseded_by':
      case 'consolidated_through':
        if (typeof v !== 'string' || !v.trim() || v.length > 200)
          throw bad(`meta.${k} must be a string of 1 to 200 characters`);
        out[k] = v.trim();
        break;
      case 'source':
        if (typeof v !== 'string' || !v.trim() || v.length > 2000)
          throw bad('meta.source must be a string of 1 to 2000 characters');
        out.source = v.trim();
        break;
      case 'due':
      case 'decided_at':
      case 'valid_until':
      case 'remind_on':
      case 'event_on':
        if (typeof v !== 'string' || !isDate(v)) throw bad(`meta.${k} must be a date YYYY-MM-DD`);
        out[k] = v;
        break;
      case 'tags':
      case 'supersedes': {
        const max = k === 'tags' ? 20 : 50;
        const len = k === 'tags' ? 50 : 512;
        if (!Array.isArray(v) || v.length > max) throw bad(`meta.${k} must be a list of at most ${max}`);
        const seen = new Set<string>();
        for (const x of v) {
          if (typeof x !== 'string' || !x.trim() || x.length > len)
            throw bad(`meta.${k} items must be strings of 1 to ${len} characters`);
          seen.add(k === 'tags' ? x.trim().toLowerCase() : x.trim());
        }
        out[k] = [...seen];
        break;
      }
    }
  }
  return out;
}

/** Applique un patch (null = retrait) puis les règles : type par défaut, statut cohérent avec le type. */
export function mergeMeta(
  prev: TopicMeta | null,
  patch: Partial<Record<keyof TopicMeta, unknown>>,
): TopicMeta | null {
  const m: Record<string, unknown> = { ...(prev ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete m[k];
    else m[k] = v;
  }
  return finalize(m as TopicMeta);
}

function finalize(m: TopicMeta): TopicMeta | null {
  const keys = Object.keys(m).filter((k) => (m as Record<string, unknown>)[k] !== undefined);
  if (!keys.length) return null;
  if (m.status !== undefined || m.type !== undefined) {
    const type = m.type ?? 'note';
    const allowed = STATUSES[type];
    if (m.status === undefined) m.status = DEFAULT_STATUS[type];
    else if (!allowed.includes(m.status))
      throw bad(`meta.status '${m.status}' is not valid for type '${type}' (${allowed.join(', ')})`);
    m.type = type;
  }
  if (Array.isArray(m.tags) && !m.tags.length) delete m.tags;
  if (Array.isArray(m.supersedes) && !m.supersedes.length) delete m.supersedes;
  const out: Record<string, unknown> = {};
  for (const k of FIELD_ORDER) if ((m as Record<string, unknown>)[k] !== undefined) out[k] = (m as never)[k];
  return Object.keys(out).length ? (out as TopicMeta) : null;
}

/** Sépare l'en-tête de métadonnées du corps. Un en-tête illisible reste dans le corps, tel quel. */
export function splitMeta(
  content: string | null,
  contentType?: string | null,
): { meta: TopicMeta | null; body: string | null } {
  if (content === null || !supportsMeta(contentType)) return { meta: null, body: content };
  const m = HEADER_RE.exec(content);
  if (!m) return { meta: null, body: content };
  try {
    const parsed = JSON.parse(m[1] as string) as unknown;
    const meta = finalize(normalizeMeta(parsed, { reserved: true }) as TopicMeta);
    return { meta, body: content.slice(m[0].length) };
  } catch {
    return { meta: null, body: content };
  }
}

/** Contenu stocké : en-tête (s'il y a des métadonnées) puis corps. */
export function joinMeta(meta: TopicMeta | null, body: string): string {
  if (!meta) return body;
  // « -- » ne peut apparaître que dans une chaîne JSON : échappé, il ne ferme jamais le commentaire.
  const json = JSON.stringify(meta).replace(/--/g, '-\\u002d');
  return `<!-- kerno ${json} -->\n${body}`;
}

/** Le topic fait-il partie de la référence en vigueur ? */
export const inForce = (meta: TopicMeta | null) => !meta?.status || !OUT_OF_FORCE.has(meta.status);
