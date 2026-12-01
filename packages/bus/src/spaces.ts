/**
 * Connecteur OAuth multi-espaces : adressage des autres espaces de l'utilisateur.
 *
 * Sans préfixe, une référence vise l'espace par défaut (celui choisi au consentement). Une référence
 * ou un motif '@<slug>/…' dont le slug est l'un des autres espaces de l'utilisateur s'exécute avec le
 * principal de la clé de cet espace, préfixe retiré : RLS, droits effectifs (scopes ∩ rôle du membre),
 * débit, audit et facturation restent ceux de l'espace visé. Les chemins renvoyés sont repréfixés
 * '@<slug>/' pour que l'agent puisse les réutiliser tels quels. Cette règle prime sur un partage du
 * même slug (membre, l'utilisateur a au moins ces droits). '@<slug-par-défaut>/x' équivaut à 'x'.
 * Tout autre '@slug/…' garde son sens : dossier partagé par une autre org.
 */
import { KernoError } from '@kerno/core';
import type { Authorizer, Principal } from './auth.ts';
import type { BusService } from './service.ts';

type Json = Record<string, unknown>;

export interface SpaceRoute {
  principal: Principal;
  args: Json;
  /** '@slug/' à rajouter aux chemins renvoyés ; null : espace par défaut. */
  prefix: string | null;
}

/** Espaces annoncés par memory_list('*') (connecteur OAuth seulement). */
export function spaceListing(p: Principal) {
  return p.spaces?.map((s) => ({
    slug: s.slug,
    name: s.name,
    default: s.default,
    prefix: s.default ? '' : `@${s.slug}/`,
  }));
}

/**
 * Route l'argument `field` (topic ou motif ; absent = '*') vers l'espace qu'il adresse. Sans espaces
 * (clé classique) ou sans préfixe d'espace : inchangé.
 */
export async function routeSpace(
  auth: Authorizer,
  p: Principal,
  field: 'topic' | 'prefix',
  args: Json,
): Promise<SpaceRoute> {
  const same = { principal: p, args, prefix: null };
  const v = args[field];
  if (!p.spaces?.length || typeof v !== 'string' || !v.startsWith('@')) return same;
  const slash = v.indexOf('/');
  if (slash < 2) return same;
  const slug = v.slice(1, slash);
  const space = p.spaces.find((s) => s.slug === slug);
  if (!space) return same;
  const rest = v.slice(slash + 1);
  if (rest.startsWith('@'))
    throw new KernoError(
      'INVALID_ARGUMENT',
      `'${v}': folders shared with another space are not reachable from this connector; use '@<org>/…' from the default space`,
    );
  // Les topics remplacés (supersedes) vivent dans le même espace que le topic écrit.
  const sup = Array.isArray(args.supersedes)
    ? {
        supersedes: (args.supersedes as unknown[]).map((x) =>
          typeof x === 'string' && x.startsWith(`@${slug}/`) ? x.slice(slug.length + 2) : x,
        ),
      }
    : {};
  if (space.default) return { principal: p, args: { ...args, ...sup, [field]: rest }, prefix: null };
  const q = auth.spacePrincipal
    ? await auth.spacePrincipal(p, slug)
    : await auth.principalByKeyId(space.keyId);
  // Clé révoquée ou espace quitté : la référence garde son sens ordinaire (partage, introuvable).
  if (!q) return same;
  return { principal: q, args: { ...args, ...sup, [field]: rest }, prefix: `@${slug}/` };
}

const relative = (v: unknown): v is string => typeof v === 'string' && !v.startsWith('@');

/** Repréfixe les chemins d'un résultat d'outil exécuté dans un espace secondaire. */
export function prefixResult<T>(r: T, prefix: string): T {
  if (!r || typeof r !== 'object') return r;
  const o = r as Json;
  if (relative(o.topic)) o.topic = prefix + o.topic;
  if (relative(o.prefix)) o.prefix = prefix + o.prefix;
  for (const k of ['items', 'results', 'topics', 'superseded', 'changes', 'events'])
    if (Array.isArray(o[k]))
      for (const x of o[k] as Json[]) if (relative(x.topic)) x.topic = prefix + x.topic;
  const agenda = o.agenda as Json | undefined;
  if (agenda && Array.isArray(agenda.items))
    for (const x of agenda.items as Json[]) if (relative(x.topic)) x.topic = prefix + x.topic;
  if (Array.isArray(o.tasks))
    for (const x of o.tasks as Json[])
      if (Array.isArray(x.topics))
        x.topics = (x.topics as unknown[]).map((t) => (relative(t) ? prefix + t : t));
  if (typeof o.markdown === 'string')
    o.markdown = o.markdown
      .replace(/<!-- kerno:topic path="(?!@)/g, `<!-- kerno:topic path="${prefix}`)
      .replace(/<!-- kerno:assemble prefix="(?!@)/g, `<!-- kerno:assemble prefix="${prefix}`);
  // Les partages reçus par un espace secondaire ne sont pas adressables depuis ce connecteur.
  if ('shared_with_me' in o) delete o.shared_with_me;
  return r;
}

const PREFIXED = new Set([
  'write',
  'read',
  'append',
  'claim',
  'release',
  'delete',
  'list',
  'assemble',
  'search',
  'history',
  'diff',
  'restore',
  'review',
  'changes',
  'timeline',
  'importTopics',
  'comment',
]);

/** BusService dont les résultats d'outils sont repréfixés '@slug/' (espace secondaire). */
export function prefixedBus(bus: BusService, prefix: string): BusService {
  return new Proxy(bus, {
    get(t, k) {
      const v = Reflect.get(t, k, t) as unknown;
      if (typeof v !== 'function') return v;
      const f = v as (...a: unknown[]) => unknown;
      if (typeof k !== 'string' || !PREFIXED.has(k)) return f.bind(t);
      return async (...a: unknown[]) => prefixResult(await f.apply(t, a), prefix);
    },
  });
}
