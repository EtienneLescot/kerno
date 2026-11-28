/**
 * Explorateur de mémoire de la console : lecture (liste, recherche, topic, historique, diff) et
 * correction (écriture ou restauration avec expected_version) sous /api/cp/orgs/:orgId/memory/*.
 *
 * Kerno reste headless : ces routes ne sont qu'une vue de contrôle pour l'humain. Elles passent par
 * le même moteur que le data plane (BusService) avec le principal « console » de la personne
 * connectée : ses droits exacts (rôle, équipes, grants, partages reçus), la RLS et l'ACL du bus, le
 * comptage des opérations. Un membre ne voit donc que ce qu'il pourrait lire avec une clé à tous
 * droits, et n'écrit que là où il a le droit d'écrire. Le chemin du topic voyage en paramètre de
 * requête ou dans le corps (jamais dans le chemin HTTP : aucune normalisation possible, C-19).
 */
import type { BusService, Principal } from '@kerno/bus';
import { KernoError } from '@kerno/core';
import type { Context, Hono } from 'hono';
import type { Env, Helpers } from './app.ts';

export interface MemoryOptions {
  bus: BusService;
  /** Principal console de l'utilisateur dans l'org (null : pas membre). */
  principal: (orgId: string, userId: string) => Promise<Principal | null>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const int = (v: string | undefined, name: string, min = 0): number | undefined => {
  if (v === undefined || v === '') return undefined;
  if (!/^\d{1,9}$/.test(v) || Number(v) < min)
    throw new KernoError('INVALID_ARGUMENT', `${name} must be an integer >= ${min}`);
  return Number(v);
};

const topicOf = (v: unknown): string => {
  if (typeof v !== 'string' || !v || v.length > 1024)
    throw new KernoError('INVALID_ARGUMENT', 'path is required');
  return v;
};

export function mountMemory(app: Hono<Env>, h: Helpers, o: MemoryOptions) {
  const base = '/api/cp/orgs/:orgId/memory';
  const who = async (c: Context<Env>) => {
    const orgId = c.req.param('orgId') ?? '';
    if (!UUID.test(orgId)) throw new KernoError('NOT_FOUND', 'organization not found');
    const p = await o.principal(orgId, c.get('userId'));
    if (!p) throw new KernoError('FORBIDDEN', 'not a member of this organization');
    return p;
  };
  const run = <T>(c: Context<Env>, fn: (p: Principal, q: Record<string, string>) => Promise<T>) =>
    h.json(
      c,
      who(c).then((p) => fn(p, c.req.query())),
    );

  // Topics de l'espace (motif '*' : partages reçus en plus) ou d'un partage ('@org/*').
  app.get(`${base}/topics`, (c) =>
    run(c, (p, q) => {
      const limit = int(q.limit, 'limit', 1);
      return o.bus.list(p, {
        prefix: q.prefix || '*',
        ...(q.cursor ? { cursor: q.cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }),
  );

  app.get(`${base}/search`, (c) =>
    run(c, (p, q) => {
      if (!q.q) throw new KernoError('INVALID_ARGUMENT', 'q is required');
      const limit = int(q.limit, 'limit', 1);
      return o.bus.search(p, {
        query: q.q,
        ...(q.prefix ? { prefix: q.prefix } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }),
  );

  app.get(`${base}/topic`, (c) =>
    run(c, (p, q) => {
      const version = int(q.version, 'version', 1);
      const limit = int(q.limit, 'limit');
      return o.bus.read(p, {
        topic: topicOf(q.path),
        ...(version !== undefined ? { version } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(q.history_before ? { history_before: q.history_before } : {}),
      });
    }),
  );

  app.get(`${base}/history`, (c) =>
    run(c, (p, q) => {
      const before = int(q.before_version, 'before_version', 1);
      const limit = int(q.limit, 'limit', 1);
      return o.bus.history(p, {
        topic: topicOf(q.path),
        ...(before !== undefined ? { before_version: before } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }),
  );

  app.get(`${base}/diff`, (c) =>
    run(c, (p, q) => {
      const from = int(q.from_version, 'from_version');
      const to = int(q.to_version, 'to_version', 1);
      const context = int(q.context, 'context');
      return o.bus.diff(p, {
        topic: topicOf(q.path),
        ...(from !== undefined ? { from_version: from } : {}),
        ...(to !== undefined ? { to_version: to } : {}),
        ...(context !== undefined ? { context } : {}),
      });
    }),
  );

  /** Correction : nouvelle version du topic, refusée si quelqu'un a écrit entre-temps (expected_version). */
  app.put(`${base}/topic`, (c) =>
    h.json(
      c,
      Promise.all([who(c), h.body(c)]).then(([p, b]) => {
        if (typeof b.expected_version !== 'number' || !Number.isInteger(b.expected_version))
          throw new KernoError('INVALID_ARGUMENT', 'expected_version is required');
        if (typeof b.content !== 'string')
          throw new KernoError('INVALID_ARGUMENT', 'content must be a string');
        return o.bus.write(p, {
          topic: topicOf(b.path),
          content: b.content,
          expected_version: b.expected_version,
          ...(typeof b.content_type === 'string' ? { content_type: b.content_type } : {}),
        });
      }),
    ),
  );

  /** Restauration : le contenu d'une version conservée redevient l'état courant (nouvelle version). */
  app.post(`${base}/restore`, (c) =>
    h.json(
      c,
      Promise.all([who(c), h.body(c)]).then(async ([p, b]) => {
        const topic = topicOf(b.path);
        if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 1)
          throw new KernoError('INVALID_ARGUMENT', 'version is required');
        if (typeof b.expected_version !== 'number' || !Number.isInteger(b.expected_version))
          throw new KernoError('INVALID_ARGUMENT', 'expected_version is required');
        const old = await o.bus.read(p, { topic, version: b.version, limit: 0 });
        if (old.content === null) throw new KernoError('NOT_FOUND', `version ${b.version} has no content`);
        const w = await o.bus.write(p, {
          topic,
          content: old.content,
          expected_version: b.expected_version,
          ...(old.content_type ? { content_type: old.content_type } : {}),
        });
        return { ...w, restored_from: b.version };
      }),
    ),
  );
}
