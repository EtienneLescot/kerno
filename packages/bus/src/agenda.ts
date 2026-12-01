/**
 * Le temps dans le headless workspace : agenda (ce dont l'agent doit parler de lui-même) et
 * chronologie d'un projet, calculés à partir des dates des métadonnées (`due`, `remind_on`,
 * `valid_until`, `event_on`, `decided_at`). Fonctions pures, sans IA : le serveur trie et filtre,
 * l'agent rappelle, présente une frise ou un planning.
 */
import { inForce, type TopicMeta } from './meta.ts';

/** Fenêtre « bientôt » de l'agenda, en jours. */
export const AGENDA_DAYS = 7;
/** Lignes d'agenda renvoyées au plus. */
export const AGENDA_MAX = 50;
/** Statuts « fini » : une échéance passée n'est plus en retard. */
const CLOSED = new Set(['done', 'cancelled', 'rejected', 'archived', 'superseded']);

export type AgendaKind =
  | 'overdue'
  | 'due_soon'
  | 'reminder'
  | 'validity_ended'
  | 'validity_ends_soon'
  | 'event_soon';

export interface AgendaItem {
  topic: string;
  kind: AgendaKind;
  /** Date en cause (YYYY-MM-DD). */
  date: string;
  summary: string | null;
  type?: string;
  status?: string;
  owner?: string;
  /** Assigné à l'utilisateur (meta.owner correspond à son nom). */
  mine: boolean;
}

export interface DatedTopic {
  topic: string;
  summary: string | null;
  meta: TopicMeta | null;
}

const DAY_MS = 86_400_000;
/** Date du jour (UTC) décalée de `days` jours. */
export const dayOf = (now: Date, days = 0) =>
  new Date(now.getTime() + days * DAY_MS).toISOString().slice(0, 10);

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/^@/, '');

/** meta.owner désigne-t-il l'utilisateur ? (nom, e-mail ou partie locale de l'e-mail, sans casse ni accents) */
export function ownedBy(owner: string | undefined, me: readonly string[]): boolean {
  if (!owner) return false;
  const o = norm(owner);
  return me.some((m) => {
    const n = norm(m);
    if (!n) return false;
    return o === n || o === n.split('@')[0] || o.split('@')[0] === n || o.split(/\s+/)[0] === n;
  });
}

const RANK: Record<AgendaKind, number> = {
  overdue: 0,
  reminder: 1,
  validity_ended: 2,
  due_soon: 3,
  event_soon: 4,
  validity_ends_soon: 5,
};

/**
 * Ce que l'agent doit signaler sans qu'on le lui demande : échéances en retard ou proches, rappels
 * arrivés, informations dont la validité a expiré ou expire bientôt, événements proches. Seuls les
 * topics en vigueur comptent. Ce qui concerne l'utilisateur d'abord, puis par gravité et par date.
 */
export function agendaOf(topics: readonly DatedTopic[], now: Date, me: readonly string[] = []): AgendaItem[] {
  const today = dayOf(now);
  const soon = dayOf(now, AGENDA_DAYS);
  const out: AgendaItem[] = [];
  for (const t of topics) {
    const m = t.meta;
    if (!m || !inForce(m)) continue;
    const add = (kind: AgendaKind, date: string) =>
      out.push({
        topic: t.topic,
        kind,
        date,
        summary: t.summary,
        ...(m.type ? { type: m.type } : {}),
        ...(m.status ? { status: m.status } : {}),
        ...(m.owner ? { owner: m.owner } : {}),
        mine: ownedBy(m.owner, me),
      });
    const open = !CLOSED.has(m.status ?? '');
    if (m.due && open) {
      if (m.due < today) add('overdue', m.due);
      else if (m.due <= soon) add('due_soon', m.due);
    }
    // Un rappel sur une tâche terminée ou annulée est réglé : il ne revient plus.
    if (m.remind_on && m.remind_on <= today && open) add('reminder', m.remind_on);
    if (m.valid_until) {
      if (m.valid_until < today) add('validity_ended', m.valid_until);
      else if (m.valid_until <= soon) add('validity_ends_soon', m.valid_until);
    }
    if (m.event_on && m.event_on >= today && m.event_on <= soon) add('event_soon', m.event_on);
  }
  out.sort(
    (a, b) =>
      Number(b.mine) - Number(a.mine) ||
      RANK[a.kind] - RANK[b.kind] ||
      a.date.localeCompare(b.date) ||
      a.topic.localeCompare(b.topic),
  );
  return out.slice(0, AGENDA_MAX);
}

/** Le topic n'est plus valable (meta.valid_until passée) : à revoir avant de s'y fier. */
export function validityEnded(meta: TopicMeta | null, now: Date): boolean {
  return !!meta?.valid_until && meta.valid_until < dayOf(now);
}

export type TimelineKind = 'decided' | 'due' | 'event' | 'valid_until' | 'reminder' | 'updated';

export interface TimelineEvent {
  date: string;
  kind: TimelineKind;
  topic: string;
  summary: string | null;
  type?: string;
  status?: string;
  owner?: string;
  in_force: boolean;
}

const FIELD_KIND: [keyof TopicMeta, TimelineKind][] = [
  ['decided_at', 'decided'],
  ['due', 'due'],
  ['event_on', 'event'],
  ['valid_until', 'valid_until'],
  ['remind_on', 'reminder'],
];

/**
 * Chronologie : un événement par date des métadonnées, plus la dernière modification de chaque
 * topic (`updated`). Triée par date croissante, bornée par `from` / `to` (inclus, YYYY-MM-DD).
 */
export function timelineOf(
  topics: readonly (DatedTopic & { updated_at: string | null })[],
  o: { from?: string; to?: string; include_updates?: boolean } = {},
): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (const t of topics) {
    const m = t.meta;
    const base = {
      topic: t.topic,
      summary: t.summary,
      ...(m?.type ? { type: m.type } : {}),
      ...(m?.status ? { status: m.status } : {}),
      ...(m?.owner ? { owner: m.owner } : {}),
      in_force: inForce(m),
    };
    for (const [f, kind] of FIELD_KIND) {
      const d = m?.[f];
      if (typeof d === 'string') out.push({ date: d, kind, ...base });
    }
    if (o.include_updates !== false && t.updated_at)
      out.push({ date: t.updated_at.slice(0, 10), kind: 'updated', ...base });
  }
  return out
    .filter((e) => (!o.from || e.date >= o.from) && (!o.to || e.date <= o.to))
    .sort((a, b) => a.date.localeCompare(b.date) || a.topic.localeCompare(b.topic));
}
