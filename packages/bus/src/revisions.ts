/**
 * Révisions durables d'un topic (kerno.topic_revisions, écrites par le persister) : de quoi montrer à
 * un humain l'historique d'un topic et les différences entre versions (memory_history, memory_diff).
 */
import { type pg, withOrg } from '@kerno/db';

export interface RevisionRow {
  version: number;
  previous_version: number;
  content_type: string;
  size_bytes: number;
  sha256: string;
  /** Référence stockée : 'k:<key_id>' | 'u:<user_id>' | … */
  written_by: string;
  written_by_org: string;
  written_at: Date;
}

export interface RevisionSource {
  /** Révisions d'un chemin, de la plus récente à la plus ancienne, strictement avant `before` si fourni. */
  list(orgId: string, path: string, o: { limit: number; before?: number }): Promise<RevisionRow[]>;
  /** Contenu d'une révision (null si elle n'est plus conservée ou n'a jamais existé). */
  get(orgId: string, path: string, version: number): Promise<(RevisionRow & { content: string }) | null>;
  /** Noms lisibles des clés API d'une org (ex. « Connecteur Claude »), par key_id. */
  keyNames(orgId: string, keyIds: string[]): Promise<Map<string, string>>;
  /**
   * Ce qu'il faut pour nommer les auteurs d'une org, en une requête. `own` : l'appelant est de cette
   * org (nom de la personne, du compte de service, de la clé). Sinon (auteur d'une autre org, vu
   * par un partage) : seul le nom du client OAuth adossé à la clé est lu, jamais un nom de
   * personne, un e-mail ou le nom libre de la clé.
   */
  actorInfos?(
    orgId: string,
    ids: { keys: string[]; users: string[]; serviceAccounts: string[] },
    own: boolean,
  ): Promise<ActorInfo[]>;
  /**
   * Entrées de journal (appends) conservées dans le miroir durable, plus anciennes que `beforeId`
   * (identifiant de flux « ms-seq »), de la plus récente à la plus ancienne. Le stockage chaud ne garde
   * que les N dernières ; le miroir les garde toute la durée de rétention.
   */
  olderEvents?(orgId: string, path: string, o: { beforeId?: string; limit: number }): Promise<EventRow[]>;
}

/** Auteur tel que lu en base (`kind` : k = clé API, u = utilisateur, a = compte de service). */
export interface ActorInfo {
  kind: 'k' | 'u' | 'a';
  /** key_id public pour une clé, uuid sinon. */
  id: string;
  /** Nom libre de la clé (org de l'appelant seulement). */
  key_name: string | null;
  /** Nom de la personne propriétaire (à défaut la partie locale de son e-mail ; org de l'appelant seulement). */
  person: string | null;
  /** Nom du compte de service propriétaire (org de l'appelant seulement). */
  service_account: string | null;
  /** Nom du client OAuth si la clé est adossée à une autorisation OAuth. */
  client_name: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Client OAuth adossé à une clé : clé de l'espace par défaut (oauth_grants.api_key_id) ou d'un
 * autre espace de l'autorisation (oauth_grant_spaces). La plus récente autorisation l'emporte.
 */
const OAUTH_CLIENT = `LEFT JOIN LATERAL (
    SELECT oc.client_name FROM kerno.oauth_grants g
      JOIN kerno.oauth_clients oc ON oc.client_id = g.client_id
     WHERE g.api_key_id = k.id
        OR g.id IN (SELECT s.grant_id FROM kerno.oauth_grant_spaces s WHERE s.api_key_id = k.id)
     ORDER BY g.created_at DESC LIMIT 1) c ON true`;

/** Nom d'une personne : son nom, à défaut la partie locale de son e-mail. */
const PERSON = `COALESCE(NULLIF(btrim(u.name), ''), split_part(u.email::text, '@', 1))`;

export interface EventRow {
  stream_id: string;
  occurred_at: Date;
  entry: string;
  written_by: string;
  written_by_org: string;
}

/** Une correspondance de recherche (avant contrôle d'accès par topic). */
export interface SearchHit {
  path: string;
  version: number;
  content: string;
  content_type: string;
  size_bytes: number;
  updated_at: Date;
  updated_by: string;
  updated_by_org: string;
  rank: number;
}

/**
 * Recherche dans le contenu. Mode « text » : plein texte PostgreSQL (racines FR, mots exacts, accents
 * ignorés, chemin pondéré). Un mode « semantic » (pgvector + embeddings souverains) pourra s'ajouter
 * derrière la même interface sans changer l'outil.
 */
export interface SearchSource {
  search(
    orgId: string,
    o: { query: string; base: string; kind: 'all' | 'exact' | 'subtree'; limit: number; mode?: 'text' },
  ): Promise<SearchHit[]>;
}

/** Repli des accents identique à kerno.search_fold (une lettre pour une lettre : les positions concordent). */
const FOLD_FROM = 'àâäáãåçéèêëíìîïñóòôöõúùûüýÿœæÀÂÄÁÃÅÇÉÈÊËÍÌÎÏÑÓÒÔÖÕÚÙÛÜÝŸŒÆ';
const FOLD_TO = 'aaaaaaceeeeiiiinooooouuuuyyoaaaaaaaceeeeiiiinooooouuuuyyoa';
const FOLD = new Map([...FOLD_FROM].map((c, i) => [c, FOLD_TO[i]!]));
export function searchFold(s: string): string {
  let out = '';
  for (const c of s) out += FOLD.get(c) ?? c.toLowerCase();
  return out;
}

const escLike = (s: string) => s.replace(/[\\%_]/g, (m) => `\\${m}`);

const COLS = `version, previous_version, content_type, octet_length(content) AS size_bytes,
  encode(content_sha256, 'hex') AS sha256, written_by, written_by_org::text AS written_by_org, written_at`;

type Row = Omit<RevisionRow, 'version' | 'previous_version' | 'size_bytes'> & {
  version: string;
  previous_version: string;
  size_bytes: number;
};
const toRow = (r: Row): RevisionRow => ({
  ...r,
  version: Number(r.version),
  previous_version: Number(r.previous_version),
  size_bytes: Number(r.size_bytes),
});

/** Lecture PostgreSQL du miroir durable, dans le contexte RLS de l'org propriétaire. */
export class PgRevisionSource implements RevisionSource, SearchSource {
  constructor(
    private readonly pool: pg.Pool,
    private readonly role?: string,
  ) {}

  list(orgId: string, path: string, o: { limit: number; before?: number }) {
    return withOrg(
      this.pool,
      orgId,
      async (c) =>
        (
          await c.query<Row>(
            `SELECT ${COLS} FROM kerno.topic_revisions
              WHERE org_id = $1 AND path = $2 AND ($3::bigint IS NULL OR version < $3)
              ORDER BY version DESC LIMIT $4`,
            [orgId, path, o.before ?? null, o.limit],
          )
        ).rows.map(toRow),
      this.role,
    );
  }

  get(orgId: string, path: string, version: number) {
    return withOrg(
      this.pool,
      orgId,
      async (c) => {
        const r = await c.query<Row & { content: string }>(
          `SELECT ${COLS}, content FROM kerno.topic_revisions WHERE org_id = $1 AND path = $2 AND version = $3`,
          [orgId, path, version],
        );
        const row = r.rows[0];
        return row ? { ...toRow(row), content: row.content } : null;
      },
      this.role,
    );
  }

  async keyNames(orgId: string, keyIds: string[]) {
    const out = new Map<string, string>();
    if (!keyIds.length) return out;
    const r = await withOrg(
      this.pool,
      orgId,
      (c) =>
        c.query<{ key_id: string; name: string }>(
          'SELECT key_id, name FROM kerno.api_keys WHERE org_id = $1 AND key_id = ANY($2::text[])',
          [orgId, keyIds],
        ),
      this.role,
    );
    for (const x of r.rows) out.set(x.key_id, x.name);
    return out;
  }

  async actorInfos(
    orgId: string,
    ids: { keys: string[]; users: string[]; serviceAccounts: string[] },
    own: boolean,
  ): Promise<ActorInfo[]> {
    const users = ids.users.filter((x) => UUID.test(x));
    const sas = ids.serviceAccounts.filter((x) => UUID.test(x));
    if (!ids.keys.length && (!own || (!users.length && !sas.length))) return [];
    // Autre org : seulement le client OAuth des clés (rien de nominatif n'est sélectionné).
    const sql = own
      ? `SELECT 'k' AS kind, k.key_id AS id, k.name AS key_name,
                CASE WHEN u.id IS NULL THEN NULL ELSE ${PERSON} END AS person,
                sa.name AS service_account, c.client_name
           FROM kerno.api_keys k
           LEFT JOIN auth."user" u ON u.id = k.owner_user_id
           LEFT JOIN kerno.service_accounts sa ON sa.id = k.owner_service_account_id AND sa.org_id = k.org_id
           ${OAUTH_CLIENT}
          WHERE k.org_id = $1 AND k.key_id = ANY($2::text[])
         UNION ALL
         SELECT 'u', u.id::text, NULL, ${PERSON}, NULL, NULL
           FROM auth."user" u WHERE u.id = ANY($3::uuid[])
         UNION ALL
         SELECT 'a', sa.id::text, NULL, NULL, sa.name, NULL
           FROM kerno.service_accounts sa WHERE sa.org_id = $1 AND sa.id = ANY($4::uuid[])`
      : `SELECT 'k' AS kind, k.key_id AS id, NULL::text AS key_name, NULL::text AS person,
                NULL::text AS service_account, c.client_name
           FROM kerno.api_keys k
           ${OAUTH_CLIENT}
          WHERE k.org_id = $1 AND k.key_id = ANY($2::text[])`;
    const r = await withOrg(
      this.pool,
      orgId,
      (c) => c.query<ActorInfo>(sql, own ? [orgId, ids.keys, users, sas] : [orgId, ids.keys]),
      this.role,
    );
    return r.rows;
  }

  olderEvents(orgId: string, path: string, o: { beforeId?: string; limit: number }) {
    const [ms, seq] = (o.beforeId ?? '').split('-');
    return withOrg(
      this.pool,
      orgId,
      async (c) =>
        (
          await c.query<EventRow & { written_by_org: string }>(
            `SELECT stream_id, occurred_at, entry, written_by, written_by_org::text AS written_by_org
               FROM kerno.topic_events
              WHERE org_id = $1 AND path = $2
                AND ($3::bigint IS NULL OR (split_part(stream_id, '-', 1)::bigint, split_part(stream_id, '-', 2)::bigint) < ($3::bigint, $4::bigint))
              ORDER BY split_part(stream_id, '-', 1)::bigint DESC, split_part(stream_id, '-', 2)::bigint DESC
              LIMIT $5`,
            [orgId, path, o.beforeId ? ms : null, o.beforeId ? (seq ?? '0') : null, o.limit],
          )
        ).rows,
      this.role,
    );
  }

  search(
    orgId: string,
    o: { query: string; base: string; kind: 'all' | 'exact' | 'subtree'; limit: number },
  ): Promise<SearchHit[]> {
    const filter =
      o.kind === 'exact'
        ? 'AND path = $3'
        : o.kind === 'subtree'
          ? "AND path LIKE $3 ESCAPE '\\'"
          : 'AND $3::text IS NULL';
    const arg = o.kind === 'exact' ? o.base : o.kind === 'subtree' ? `${escLike(o.base)}/%` : null;
    return withOrg(
      this.pool,
      orgId,
      async (c) =>
        (
          await c.query<Omit<SearchHit, 'version' | 'rank'> & { version: string; rank: number }>(
            `WITH q AS (SELECT websearch_to_tsquery('french', kerno.search_fold($2))
                            || websearch_to_tsquery('simple', kerno.search_fold($2)) AS q)
             SELECT path, version, content, content_type, size_bytes, updated_at, updated_by,
                    updated_by_org::text AS updated_by_org,
                    ts_rank_cd(kerno.search_tsv(path, content), q.q) AS rank
               FROM kerno.topics, q
              WHERE org_id = $1 AND kerno.search_tsv(path, content) @@ q.q
                AND (expires_at IS NULL OR expires_at > now()) ${filter}
              ORDER BY rank DESC, updated_at DESC
              LIMIT $4`,
            [orgId, o.query, arg, o.limit],
          )
        ).rows.map((r) => ({ ...r, version: Number(r.version), rank: Number(r.rank) })),
      this.role,
    );
  }
}
