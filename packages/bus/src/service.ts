import {
  hourId,
  KernoError,
  lexRange,
  monthEndUnix,
  monthId,
  type Pattern,
  Perm,
  parsePattern,
  perms,
  randomToken,
  sha256hex,
} from '@kerno/core';
import type { Redis } from 'iovalkey';
import type { Authorizer, Principal, Resolution, Scope } from './auth.ts';
import { diffLines, splitLines, unifiedDiff } from './diff.ts';
import { EXP_ORGS, OrgKeys } from './keys.ts';
import {
  inForce,
  joinMeta,
  mergeMeta,
  normalizeMeta,
  STATUSES,
  splitMeta,
  supportsMeta,
  TOPIC_TYPES,
  type TopicMeta,
} from './meta.ts';
import { type ReviewTask, type ReviewTopic, reviewTasks } from './review.ts';
import {
  type ActorInfo,
  type RevisionRow,
  type RevisionSource,
  type SearchSource,
  searchFold,
} from './revisions.ts';
import { type Raw, type ScriptName, type ScriptRun, scriptRunner } from './scripts.ts';
import { spaceListing } from './spaces.ts';

/** Fournit le reflet `P cfg` d'un compte (PostgreSQL en production, statique en test). */
export interface ConfigProvider {
  load(orgId: string): Promise<Record<string, string> | null>;
}

export interface BusOptions {
  redis: Redis;
  auth: Authorizer;
  config: ConfigProvider;
  clock?: () => Date;
  /** Plafond de l'outbox par org (OB_MAX). */
  outboxMax?: number;
  /** Marge de l'expiration native (G). */
  graceMs?: number;
  cfgTtlMs?: number;
  /**
   * Appelé après chaque script de mutation réussi (write, append, claim, release, delete), avant la
   * réponse. En mode serverless (stockage PostgreSQL, pas de worker permanent), le data plane y
   * applique l'outbox de l'org au miroir durable (révisions, journal, audit).
   */
  afterMutation?: (orgId: string) => Promise<void>;
  /** Révisions durables (PostgreSQL) : memory_history, memory_diff, memory_read à une version donnée. */
  revisions?: RevisionSource;
  /** Recherche dans le contenu (memory_search) : plein texte PostgreSQL. */
  search?: SearchSource;
}

const MUTATIONS = new Set<ScriptName>(['write', 'append', 'claim', 'release', 'delete']);
const OK_REPLIES = new Set(['OK', 'ACQUIRED', 'RENEWED']);

export const CONTENT_TYPES = ['text/markdown', 'text/plain', 'application/json'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

export interface PrincipalRef {
  type: 'api_key' | 'user' | 'service_account' | 'system';
  id: string;
  org: string;
  /** Nom lisible de la clé (ex. « Connecteur Claude »), seulement pour les clés de l'org de l'appelant. */
  name?: string;
  /**
   * Auteur lisible, toujours renseigné : « Etienne via Claude » (org de l'appelant), « @acme via
   * Claude » ou « @acme via API key » (autre org : jamais de nom de personne), « Kerno » (système).
   * À défaut d'information : l'identifiant « org/type:id ».
   */
  label: string;
  /** Personne ou compte de service derrière l'écriture (org de l'appelant seulement). */
  user?: string;
  /** Outil : nom de la clé sans « Connecteur » (org de l'appelant), client OAuth ou « API key » (autre org). */
  tool?: string;
}

/** Libellé de repli : l'identifiant brut (« acme/api_key:abcd… »), « Kerno » pour le système. */
export function fallbackLabel(r: Pick<PrincipalRef, 'type' | 'id' | 'org'>): string {
  if (r.type === 'system') return 'Kerno';
  return `${r.org ? `${r.org}/` : ''}${r.type}:${r.id}`;
}

/** Outil d'une clé : son nom sans le préfixe « Connecteur » des clés OAuth (« Connecteur Claude » → « Claude »). */
export function toolOfKeyName(name: string | null | undefined): string | undefined {
  const n = (name ?? '').trim();
  return n.replace(/^connecteur\s+/i, '').trim() || n || undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND = { api_key: 'k', user: 'u', service_account: 'a', system: 's' } as const;

/** Cache d'auteurs résolus, partageable entre appels (export) : clé `<org_id>|<kind>:<id>`. */
export type ActorCache = Map<string, ActorInfo | null>;

export interface ClaimInfo {
  holder: PrincipalRef;
  acquired_at: string;
  expires_at: string;
}

export interface HistoryEntry {
  id: string;
  kind: 'write' | 'append';
  at: string;
  by: PrincipalRef;
  version?: number;
  data?: string;
}

export interface ReadResult {
  topic: string;
  exists: boolean;
  version: number;
  content: string | null;
  content_type: string | null;
  /** Type, statut et champs du topic (en-tête `<!-- kerno … -->`, retiré de `content`). */
  meta: TopicMeta | null;
  size_bytes: number;
  created_at: string | null;
  updated_at: string | null;
  updated_by: PrincipalRef | null;
  expires_at: string | null;
  claim: ClaimInfo | null;
  history: HistoryEntry[];
  permissions: string[];
  /**
   * Entrées du journal pas encore intégrées à l'état (après meta.consolidated_through), de la plus
   * ancienne à la plus récente : à consolider, pas des faits établis.
   */
  pending: HistoryEntry[];
  /** Nombre d'entrées à consolider (au plus PENDING_SCAN ; pending_more si davantage). */
  pending_count: number;
  pending_more: boolean;
  /** Présent quand le topic n'est plus en vigueur : suivre superseded_by pour la référence actuelle. */
  out_of_force?: OutOfForceNotice;
  /** Présent quand une version antérieure a été demandée (memory_read version=N). */
  current_version?: number;
  /** Entrées plus anciennes disponibles : à passer en history_before (journal complet sur la rétention). */
  history_next_before?: string | null;
}

/** Une version de l'état d'un topic (memory_history, memory_diff). */
export interface RevisionInfo {
  version: number;
  previous_version: number;
  written_at: string;
  written_by: PrincipalRef;
  content_type: string | null;
  size_bytes: number | null;
  sha256: string | null;
  current: boolean;
}

/** Signal à montrer à l'humain : contenu peut-être obsolète, en conflit ou incomplet. */
export interface TopicFlag {
  code:
    | 'claimed'
    | 'log_newer_than_state'
    | 'stale'
    | 'expires_soon'
    | 'concurrent_writers'
    | 'history_truncated'
    | 'no_state'
    | 'history_unavailable';
  message: string;
}

/** Topics examinés au plus par memory_review. */
export const REVIEW_MAX = 500;
/** Entrées du journal examinées pour compter celles à consolider (au-delà : « pending_more »). */
export const PENDING_SCAN = 200;
/** Entrées à consolider renvoyées par memory_read (les plus anciennes d'abord). */
export const PENDING_SHOWN = 50;
const STREAM_ID = /^\d{1,20}-\d{1,20}$/;

/** Seuil d'ancienneté au-delà duquel un état est signalé comme peut-être obsolète. */
export const STALE_DAYS = 90;
const DAY_MS = 86_400_000;

export interface WriteInput {
  topic: string;
  content: string;
  content_type?: string;
  expected_version?: number;
  ttl_seconds?: number;
  claim_token?: string;
  override_claim?: boolean;
  /** Patch de métadonnées (null retire un champ). Absent : celles de la version précédente sont gardées. */
  meta?: Record<string, unknown>;
  /**
   * Dernière entrée du journal intégrée à cet état (id d'entrée, ou 'latest' pour toutes celles
   * présentes) : les entrées jusqu'à elle ne sont plus servies comme « à consolider ».
   */
  consolidated_through?: string;
  /** Topics que celui-ci remplace : marqués superseded (superseded_by = ce topic) dans la foulée. */
  supersedes?: string[];
  /** Écriture d'un agent (MCP) : les gros changements exigent confirmed_by_user (seuil de confirmation). */
  guard?: boolean;
  confirmed_by_user?: boolean;
  /** Interne (restauration) : les métadonnées sont exactement celles du contenu, sans reprise. */
  exact_meta?: boolean;
}

export interface SupersededRef {
  topic: string;
  version: number;
  status: string;
}

export interface WriteResult {
  topic: string;
  version: number;
  previous_version: number;
  updated_at: string;
  expires_at: string | null;
  meta: TopicMeta | null;
  /** Topics marqués remplacés par cette écriture (supersedes). */
  superseded?: SupersededRef[];
}

/** Seuil de confirmation : au-delà, un agent doit avoir l'accord explicite de l'utilisateur. */
export const CONFIRM = {
  /** Réécriture qui retire plus de cette part des lignes d'un topic… */
  shrinkRatio: 0.5,
  /** …d'au moins ce nombre de lignes. */
  shrinkMinLines: 40,
  /** Nombre de topics remplacés en un seul appel. */
  supersedeMax: 3,
} as const;
const SUPERSEDE_LIMIT = 20;

/** Le topic lu n'est plus en vigueur : remplacé, archivé, rejeté ou annulé. */
export interface OutOfForceNotice {
  status: string;
  superseded_by: string | null;
  successor_summary: string | null;
  message: string;
}

export interface ListItem {
  topic: string;
  version: number;
  /** Première ligne utile du contenu (titre ou phrase de résumé), tronquée à 160 caractères. */
  summary: string | null;
  meta: TopicMeta | null;
  /** Entrées du journal à consolider dans l'état (au plus PENDING_SCAN). */
  pending_entries: number;
  updated_at: string | null;
  updated_by: PrincipalRef | null;
  size_bytes: number;
  expires_at: string | null;
  claimed: boolean;
  permissions: string[];
}

interface Metered {
  orgId: string;
  month: string;
  hour: string;
  cost: number;
}

const iso = (ms: number | string | null | undefined) =>
  ms === null || ms === undefined || Number(ms) === 0 ? null : new Date(Number(ms)).toISOString();

const MAX_ASSEMBLE_BYTES = 2 * 1024 * 1024;
/** Contenu courant joint à un VERSION_CONFLICT (pour fusionner sans relire), au plus ce volume. */
export const CONFLICT_CONTENT_MAX_BYTES = 16 * 1024;
/** Tronque `s` à au plus `max` octets UTF-8 sans couper un caractère. */
const utf8Prefix = (s: string, max: number): { text: string; truncated: boolean } => {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= max) return { text: s, truncated: false };
  let end = max;
  while (end > 0 && ((b[end] ?? 0) & 0xc0) === 0x80) end--; // recule hors d'un octet de continuation
  return { text: b.subarray(0, end).toString('utf8'), truncated: true };
};
const conflictMessage = (topic: string, cur: number | string, sent: number | string | undefined) =>
  `topic '${topic}' is at version ${cur} (you sent ${sent}): re-read, merge, retry with expected_version ${cur}`;

const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/**
 * Résumé d'un topic pour les listes : première ligne utile (titre Markdown, phrase), ou champ
 * summary / title / description d'un JSON. Les consignes demandent d'ouvrir chaque topic par une ligne
 * de résumé : c'est elle qui s'affiche ici.
 */
export function topicSummary(content: string | null, contentType: string | null): string | null {
  if (!content) return null;
  if (contentType === 'application/json') {
    try {
      const j = JSON.parse(content) as Record<string, unknown>;
      for (const k of ['summary', 'title', 'description', 'name'])
        if (j && typeof j[k] === 'string' && (j[k] as string).trim()) return clip((j[k] as string).trim());
    } catch {
      /* contenu JSON invalide : repli sur le texte brut */
    }
    return clip(content.replace(/\s+/g, ' ').trim());
  }
  let inFrontmatter = false;
  for (const [n, raw] of content.split('\n').entries()) {
    const t = raw.trim();
    if (n === 0 && t === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (t === '---') inFrontmatter = false;
      continue;
    }
    if (!t || t.startsWith('```') || t.startsWith('<!--') || /^[-=*_]{3,}$/.test(t)) continue;
    const l = t
      .replace(/^(#{1,6}\s+|[-*+>]\s+|\d+[.)]\s+|\|)/, '')
      .replace(/[*_`|]/g, '')
      .trim();
    if (l) return clip(l);
  }
  return null;
}

/** Lecture publique : en-tête de métadonnées retiré du contenu et rendu à part. */
function withMetaSplit(r: ReadResult): ReadResult {
  const { meta, body } = splitMeta(r.content, r.content_type);
  return { ...r, content: body, meta };
}

/** Extrait autour de la première occurrence d'un terme de la requête (accents et casse ignorés). */
export function searchSnippet(content: string, query: string, width = 200): string | null {
  const terms = searchFold(query)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && t !== 'or' && t !== 'and')
    .map((t) => (t.length > 5 ? t.slice(0, t.length - 2) : t));
  if (!terms.length) return null;
  const chars = [...content];
  const folded = chars.map((c) => (c.length === 1 ? (searchFold(c)[0] ?? c) : '\u0000')).join('');
  let at = -1;
  for (const t of terms) {
    const re = new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    const m = re.exec(folded);
    if (m && (at < 0 || m.index < at)) at = m.index + m[1]!.length;
  }
  if (at < 0) return null;
  const start = Math.max(0, at - Math.floor(width / 3));
  const end = Math.min(chars.length, start + width);
  const text = chars.slice(start, end).join('').replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${text}${end < chars.length ? '…' : ''}`;
}

/**
 * Moteur du bus de mémoire (data plane). Toutes les opérations suivent l'ordre de SPEC §2.2.3 :
 * résolution ACL → admit.lua (statut, débit, comptage) → script d'opération (1 RTT chacun).
 */
export class BusService {
  readonly redis: Redis;
  readonly auth: Authorizer;
  private readonly config: ConfigProvider;
  private readonly clock: () => Date;
  private readonly outboxMax: number;
  private readonly graceMs: number;
  private readonly cfgTtlMs: number;
  private readonly aclv = new Map<string, string>();
  /** Org (id tel que stocké) de chaque référence produite par principalRef, pour la nommer ensuite. */
  private readonly refOrgs = new WeakMap<PrincipalRef, string>();
  private readonly cfgCache = new Map<string, { at: number; cfg: Record<string, string> }>();

  constructor(o: BusOptions) {
    this.redis = o.redis;
    this.auth = o.auth;
    this.config = o.config;
    this.clock = o.clock ?? (() => new Date());
    this.outboxMax = o.outboxMax ?? 200_000;
    this.graceMs = o.graceMs ?? 300_000;
    this.cfgTtlMs = o.cfgTtlMs ?? 10_000;
    this.runner = scriptRunner(this.redis);
    this.afterMutation = o.afterMutation;
    this.revisions = o.revisions;
    this.searcher = o.search;
  }

  private readonly searcher: SearchSource | undefined;

  private readonly revisions: RevisionSource | undefined;

  private readonly afterMutation: ((orgId: string) => Promise<void>) | undefined;

  // ---------------------------------------------------------------- infrastructure

  private readonly runner: ScriptRun;

  async run(name: ScriptName, keys: string[], args: (string | number)[]): Promise<Raw> {
    const r = await this.runner(name, keys, args);
    if (this.afterMutation && MUTATIONS.has(name) && OK_REPLIES.has(String(r[0])) && r[2] !== 'replayed') {
      const org = /^kn:\{([^}]+)\}:/.exec(keys[0] ?? '')?.[1];
      if (org) await this.afterMutation(org);
    }
    return r;
  }

  /** Charge la configuration du compte depuis la source et la reflète dans Valkey (`P cfg`). */
  async pushConfig(orgId: string): Promise<Record<string, string>> {
    const cfg = await this.config.load(orgId);
    if (!cfg) throw new KernoError('NOT_FOUND', 'unknown account');
    await this.redis.hset(new OrgKeys(orgId).cfg, cfg);
    this.cfgCache.set(orgId, { at: Date.now(), cfg });
    return cfg;
  }

  async cfgOf(orgId: string): Promise<Record<string, string>> {
    const c = this.cfgCache.get(orgId);
    if (c && Date.now() - c.at < this.cfgTtlMs) return c.cfg;
    const k = new OrgKeys(orgId);
    const cfg = await this.redis.hgetall(k.cfg);
    if (!cfg.mode) return this.pushConfig(orgId);
    this.cfgCache.set(orgId, { at: Date.now(), cfg });
    return cfg;
  }

  invalidateConfig(orgId: string) {
    this.cfgCache.delete(orgId);
  }

  private async aclvOf(orgId: string): Promise<string> {
    const v = this.aclv.get(orgId);
    if (v !== undefined) return v;
    const r = (await this.redis.get(new OrgKeys(orgId).aclv)) ?? '0';
    this.aclv.set(orgId, r);
    return r;
  }

  private now() {
    return this.clock();
  }

  async principalRef(actor: string | null, org: string | null): Promise<PrincipalRef | null> {
    if (!actor) return null;
    const [t, id] = [actor.slice(0, 1), actor.slice(2)];
    const type = t === 'k' ? 'api_key' : t === 'u' ? 'user' : t === 'a' ? 'service_account' : 'system';
    const ref: PrincipalRef = {
      type,
      id,
      org: (org && (await this.auth.slugOf(org))) ?? org ?? '',
      label: '',
    };
    ref.label = fallbackLabel(ref);
    if (org) this.refOrgs.set(ref, org);
    return ref;
  }

  /**
   * Nomme les auteurs (best-effort, sans jamais faire échouer l'opération), une requête par org :
   *  - org de l'appelant : « <personne> via <outil> », « <compte de service> via <outil> », l'outil
   *    seul (clé sans propriétaire) ou le nom de la personne (acteur console) ;
   *  - autre org (partage) : « @<slug> via <client OAuth | API key> », rien de nominatif ;
   *  - système : « Kerno ». Sans information : l'identifiant (fallbackLabel).
   */
  async labelRefs(
    p: Principal,
    refs: (PrincipalRef | null | undefined)[],
    cache: ActorCache = new Map(),
  ): Promise<void> {
    const groups = new Map<string, PrincipalRef[]>();
    for (const r of refs) {
      if (!r || r.type === 'system') continue;
      const stored = this.refOrgs.get(r);
      const orgId = r.org === p.orgSlug ? p.orgId : stored && UUID_RE.test(stored) ? stored : null;
      if (!orgId) continue;
      const g = groups.get(orgId);
      if (g) g.push(r);
      else groups.set(orgId, [r]);
    }
    for (const [orgId, rs] of groups) {
      const own = orgId === p.orgId;
      const ck = (r: PrincipalRef) => `${orgId}|${KIND[r.type]}:${r.id}`;
      const ids = { keys: new Set<string>(), users: new Set<string>(), serviceAccounts: new Set<string>() };
      for (const r of rs) {
        if (cache.has(ck(r))) continue;
        if (r.type === 'api_key') ids.keys.add(r.id);
        else if (own && r.type === 'user') ids.users.add(r.id);
        else if (own && r.type === 'service_account') ids.serviceAccounts.add(r.id);
      }
      if (ids.keys.size || ids.users.size || ids.serviceAccounts.size) {
        try {
          const infos = await this.actorInfos(
            orgId,
            { keys: [...ids.keys], users: [...ids.users], serviceAccounts: [...ids.serviceAccounts] },
            own,
          );
          for (const x of infos) cache.set(`${orgId}|${x.kind}:${x.id}`, x);
          for (const r of rs) if (!cache.has(ck(r))) cache.set(ck(r), null);
        } catch {
          /* noms facultatifs : l'opération reste valable avec l'identifiant */
        }
      }
      for (const r of rs) this.applyLabel(r, cache.get(ck(r)) ?? null, own);
    }
  }

  private applyLabel(r: PrincipalRef, info: ActorInfo | null, own: boolean) {
    if (!own) {
      // Autre org : jamais le nom de la personne, son e-mail ni le nom libre de la clé.
      if (r.type !== 'api_key') {
        if (r.org) r.label = `@${r.org}`;
      } else if (info) {
        r.tool = info.client_name ?? 'API key';
        r.label = `@${r.org} via ${r.tool}`;
      }
      return;
    }
    if (!info) return;
    if (r.type === 'api_key') {
      const tool = toolOfKeyName(info.key_name);
      const who = info.person ?? info.service_account ?? undefined;
      if (info.key_name) r.name = info.key_name;
      if (who) r.user = who;
      if (tool) r.tool = tool;
      const label = who && tool ? `${who} via ${tool}` : (who ?? tool);
      if (label) r.label = label;
      return;
    }
    const who = r.type === 'user' ? info.person : info.service_account;
    if (who) {
      r.user = who;
      r.label = who;
    }
  }

  private async actorInfos(
    orgId: string,
    ids: { keys: string[]; users: string[]; serviceAccounts: string[] },
    own: boolean,
  ): Promise<ActorInfo[]> {
    const src = this.revisions;
    if (!src) return [];
    if (src.actorInfos) return src.actorInfos(orgId, ids, own);
    // Source sans actorInfos : le nom des clés de l'org de l'appelant seulement.
    if (!own || !ids.keys.length) return [];
    const names = await src.keyNames(orgId, ids.keys);
    return [...names].map(([id, key_name]) => ({
      kind: 'k' as const,
      id,
      key_name,
      person: null,
      service_account: null,
      client_name: null,
    }));
  }

  private need(r: Resolution, bit: number) {
    if (r.perms === 0) throw new KernoError('NOT_FOUND', 'topic not found');
    if ((perms.normalize(r.perms) & bit) === 0) {
      throw new KernoError('FORBIDDEN', 'permission denied', { required: perms.toNames(bit) });
    }
  }

  /**
   * C-23 : un partenaire n'écrit pas dans une org propriétaire `restricted` (PAYMENT_REQUIRED au nom
   * du propriétaire, sans détail de facturation) ; `suspended`/`deleting` → indiscernable (NOT_FOUND).
   */
  private async ownerWritable(res: Resolution) {
    if (!res.external) return;
    const st = (await this.cfgOf(res.ownerOrgId)).st;
    if (st === 'restricted')
      throw new KernoError(
        'PAYMENT_REQUIRED',
        'the owner of this shared topic cannot accept writes at the moment',
        {
          billed_account: 'owner',
        },
      );
    if (st === 'suspended' || st === 'deleting') throw new KernoError('NOT_FOUND', 'topic not found');
  }

  private spendCap(reason: string, billed: 'self' | 'owner', cfg?: Record<string, string>) {
    const d: Record<string, unknown> = { reason, billed_account: billed };
    const end = new Date(monthEndUnix(this.now()) * 1000).toISOString();
    d.period_end = end;
    if (billed === 'self' && cfg && reason === 'spend_cap' && cfg.cap) d.cap_cents = Number(cfg.cap);
    return new KernoError(
      'SPEND_CAP_REACHED',
      billed === 'owner'
        ? 'the owner of this shared topic cannot accept more operations this period'
        : reason.startsWith('free_tier')
          ? 'free tier exhausted for this period: activate Pay-As-You-Go to continue'
          : 'monthly spend cap reached',
      d,
    );
  }

  /** admit.lua : statut, débit (GCRA org + clé), comptage si le compte de l'acteur est facturé. */
  async admit(
    p: Principal,
    cls: 'r' | 'w' | 'd' | 'x',
    cost: number,
    meterHere: boolean,
    recheck?: () => Promise<unknown>,
  ): Promise<Metered | null> {
    const k = new OrgKeys(p.orgId);
    const now = this.now();
    const month = monthId(now);
    const hour = hourId(now);
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await this.run(
        'admit',
        [k.rlOrg, k.rlKey(p.keyId), k.cfg, k.aclv, k.capx, k.opsMonth(month), k.opsHour(hour)],
        [cost, cls, p.keyRps ?? '', p.keyBurst ?? '', meterHere ? '1' : '0', monthEndUnix(now)],
      );
      switch (r[0]) {
        case 'OK': {
          const aclv = String(r[3]);
          this.aclv.set(p.orgId, aclv);
          const m = meterHere && (cls === 'r' || cls === 'w') ? { orgId: p.orgId, month, hour, cost } : null;
          if (this.auth.afterAdmit) {
            try {
              if ((await this.auth.afterAdmit(p, aclv)) && recheck) await recheck();
            } catch (e) {
              await this.refund(m);
              throw e;
            }
          }
          return m;
        }
        case 'NO_CONFIG':
          await this.pushConfig(p.orgId);
          continue;
        case 'RATE_LIMITED':
          throw new KernoError(
            'RATE_LIMITED',
            `rate limit exceeded (${r[2]})`,
            { scope: r[2] },
            Number(r[1]),
          );
        case 'SPEND_CAP_REACHED':
          throw this.spendCap(r[1] === 'cap' ? 'spend_cap' : String(r[1]), 'self', await this.cfgOf(p.orgId));
        case 'PAYMENT_REQUIRED':
          throw new KernoError(
            'PAYMENT_REQUIRED',
            'account restricted for non-payment: writes are suspended',
          );
        case 'ORG_SUSPENDED':
          throw new KernoError('ORG_SUSPENDED', 'account suspended');
        default:
          throw new KernoError('INTERNAL', `admit: unexpected ${String(r[0])}`);
      }
    }
    throw new KernoError('INTERNAL', 'admit: configuration unavailable');
  }

  /** Remboursement best-effort d'une unité comptée lorsque le serveur a échoué (SPEC §2.2.2). */
  private async refund(m: Metered | null) {
    if (!m) return;
    const k = new OrgKeys(m.orgId);
    await this.redis
      .multi()
      .decrby(k.opsMonth(m.month), m.cost)
      .decrby(k.opsHour(m.hour), m.cost)
      .exec()
      .catch(() => {});
  }

  /**
   * Exécute un script d'opération avec gestion de STALE_ACL / NO_CONFIG. Sur STALE_ACL, la
   * compilation ACL de l'org propriétaire est rechargée puis la décision recalculée (recheck)
   * avant de rejouer : un droit retiré entre-temps est donc refusé (SPEC §3.4).
   */
  private async op(
    name: ScriptName,
    res: Resolution,
    build: (aclv: string) => { keys: string[]; args: (string | number)[] },
    recheck?: () => Promise<Resolution>,
    metered?: Metered | null,
  ): Promise<Raw> {
    const ownerOrgId = res.ownerOrgId;
    let expected = res.ownerAclv;
    for (let attempt = 0; attempt < 3; attempt++) {
      const aclv = expected ?? (await this.aclvOf(ownerOrgId));
      const { keys, args } = build(aclv);
      const r = await this.run(name, keys, args);
      if (r[0] === 'STALE_ACL') {
        this.aclv.set(ownerOrgId, String(r[1]));
        await this.auth.onStaleAcl?.(ownerOrgId, String(r[1]));
        if (recheck) {
          try {
            expected = (await recheck()).ownerAclv;
          } catch (e) {
            await this.refund(metered ?? null);
            throw e;
          }
        } else expected = undefined;
        continue;
      }
      if (r[0] === 'NO_CONFIG') {
        await this.pushConfig(ownerOrgId);
        continue;
      }
      return r;
    }
    throw new KernoError('INTERNAL', `${name}: retries exhausted`);
  }

  /** Nouvelle décision pour la même référence ; lève NOT_FOUND / FORBIDDEN si le droit a disparu. */
  private async recheck(p: Principal, ref: string, ...bits: number[]): Promise<Resolution> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.auth.resolve(p, ref, bits[0]);
      try {
        for (const b of bits) this.need(r, b);
        return r;
      } catch (e) {
        // Un refus n'est prononcé que sur des instantanés à jour (droit accordé récemment).
        if (attempt === 0 && this.auth.refreshIfStale && (await this.auth.refreshIfStale(p, ref))) continue;
        if (e instanceof KernoError && e.code === 'NOT_FOUND' && r.external) await this.shareEnded(p, r);
        throw e;
      }
    }
  }

  /** Accès perdu parce que le partage a pris fin : un refus explicite plutôt que « introuvable ». */
  private async shareEnded(p: Principal, r: Resolution) {
    if (!this.auth.endedShare || !r.ownerSlug) return;
    const ended = await this.auth.endedShare(p, r.ownerSlug, r.path).catch(() => null);
    if (!ended) return;
    const who =
      ended.ended_by === 'you'
        ? 'your organization terminated it'
        : ended.ended_by === 'expired'
          ? 'it expired'
          : `@${r.ownerSlug} revoked it`;
    throw new KernoError(
      'NOT_FOUND',
      `the share '${ended.label}' from @${r.ownerSlug} has ended (${who} on ${ended.ended_at.slice(0, 10)}): access to '@${r.ownerSlug}/${r.path}' is no longer granted`,
      { reason: 'share_ended', owner: r.ownerSlug, ...ended },
    );
  }

  /** Périmètre d'énumération sur des instantanés à jour. */
  private async freshScope(p: Principal, pattern: string): Promise<Scope> {
    await this.auth.refreshIfStale?.(p, pattern);
    return this.auth.scope(p, pattern);
  }

  private meterKeys(orgId: string) {
    const k = new OrgKeys(orgId);
    const now = this.now();
    return {
      keys: [k.cfg, k.capx, k.opsMonth(monthId(now)), k.opsHour(hourId(now))],
      monthEnd: monthEndUnix(now),
    };
  }

  /** Traduction des statuts communs des scripts en erreurs typées. */
  private async fail(
    r: Raw,
    ctx: { p?: Principal; metered: Metered | null; res: Resolution; topic: string },
  ): Promise<never> {
    const s = String(r[0]);
    switch (s) {
      case 'READ_ONLY':
        await this.refund(ctx.metered);
        throw new KernoError('UNAVAILABLE', 'account temporarily read-only (maintenance)', {}, 1000);
      case 'UNAVAILABLE':
        await this.refund(ctx.metered);
        throw new KernoError('UNAVAILABLE', `temporarily unavailable (${r[1]})`, {}, 1000);
      case 'NOT_FOUND':
        throw new KernoError('NOT_FOUND', `topic '${ctx.topic}' not found`);
      case 'NOT_CLAIMED':
        throw new KernoError('NOT_CLAIMED', `topic '${ctx.topic}' is not claimed`);
      case 'CLAIMED': {
        const holder = await this.principalRef(r[1] as string, r[2] as string);
        if (ctx.p) await this.labelRefs(ctx.p, [holder]);
        throw new KernoError(
          'CLAIMED',
          `topic '${ctx.topic}' is claimed by another agent`,
          { holder },
          Math.max(0, Number(r[3])),
        );
      }
      case 'CAS_REQUIRED':
        throw new KernoError('INVALID_ARGUMENT', 'expected_version is required by this organization', {
          reason: 'expected_version_required',
          current_version: Number(r[1]),
        });
      case 'PAYLOAD_TOO_LARGE':
        throw new KernoError('PAYLOAD_TOO_LARGE', `payload of ${r[1]} bytes exceeds ${r[2]} bytes`, {
          size: Number(r[1]),
          limit: Number(r[2]),
        });
      case 'SPEND_CAP_REACHED': {
        const billed = ctx.res.billedTo === 'owner' ? 'owner' : 'self';
        throw this.spendCap(
          r[1] === 'cap' ? 'spend_cap' : String(r[1]),
          billed,
          billed === 'self' ? await this.cfgOf(ctx.res.ownerOrgId) : undefined,
        );
      }
      case 'QUOTA_EXCEEDED':
        throw new KernoError('QUOTA_EXCEEDED', 'storage ceiling reached', {
          quota: r[1],
          used: Number(r[2]),
          limit: Number(r[3]),
        });
      default:
        await this.refund(ctx.metered);
        throw new KernoError('INTERNAL', `unexpected script status ${s}`);
    }
  }

  // ---------------------------------------------------------------- opérations

  async write(p: Principal, i: WriteInput): Promise<WriteResult> {
    const wbits = i.override_claim ? [Perm.write, Perm.admin] : [Perm.write];
    const res = await this.recheck(p, i.topic, ...wbits);
    const again = () => this.recheck(p, i.topic, ...wbits);
    if (typeof i.content !== 'string') throw new KernoError('INVALID_ARGUMENT', 'content must be a string');
    const ct = i.content_type ?? 'text/markdown';
    if (!(CONTENT_TYPES as readonly string[]).includes(ct)) {
      throw new KernoError('INVALID_ARGUMENT', `unsupported content_type '${ct}'`);
    }
    if (ct === 'application/json') {
      try {
        JSON.parse(i.content);
      } catch {
        throw new KernoError('INVALID_ARGUMENT', 'content is not valid JSON');
      }
    }
    await this.ownerWritable(res);
    const k = new OrgKeys(res.ownerOrgId);
    const olds = await this.checkSupersedes(p, i);
    const ctu = await this.consolidationMark(k, res.path, i.consolidated_through);
    const [prevRaw, prevCt] = await this.redis.hmget(k.t(res.path), 'c', 'ct');
    const { content, meta } = await this.withMeta(
      i.content,
      ct,
      i.meta,
      ctu,
      olds,
      prevRaw ?? null,
      prevCt ?? null,
      i.exact_meta,
    );
    if (i.guard && !i.confirmed_by_user)
      this.checkShrink(i.topic, prevRaw ?? null, prevCt ?? null, content, ct);
    const cfg = await this.cfgOf(res.ownerOrgId);
    const ttlS = i.ttl_seconds ?? (cfg.dttl ? Number(cfg.dttl) : 0);
    const metered = await this.admit(p, 'w', 1, res.billedTo === 'self', again);
    const mk = this.meterKeys(res.ownerOrgId);
    const sha = sha256hex(content);
    const r = await this.op(
      'write',
      res,
      (aclv) => ({
        keys: [
          k.t(res.path),
          k.e(res.path),
          k.l(res.path),
          k.idx,
          k.exp,
          k.seq,
          k.ob,
          k.mst,
          k.ro,
          k.aclv,
          ...mk.keys,
        ],
        args: [
          res.path,
          content,
          ct,
          i.expected_version === undefined ? (cfg.rcas === '1' ? '-1' : '') : i.expected_version,
          ttlS * 1000,
          p.actor,
          p.orgId,
          i.claim_token ?? '',
          i.override_claim ? '1' : '0',
          cfg.mtb ?? '1048576',
          cfg.hist ?? '1000',
          this.outboxMax,
          randomToken(8),
          this.graceMs,
          sha,
          aclv,
          res.billedTo === 'owner' ? '1' : '0',
          mk.monthEnd,
        ],
      }),
      again,
      metered,
    );
    if (r[0] === 'VERSION_CONFLICT') {
      const details: Record<string, unknown> = { current_version: Number(r[1]) };
      if (r.length > 2 && perms.has(res.perms, 'read')) {
        const { text, truncated } = utf8Prefix(String(r[2] ?? ''), CONFLICT_CONTENT_MAX_BYTES);
        details.current = {
          content: text,
          truncated,
          content_type: r[3],
          updated_at: iso(r[4] as string),
          updated_by: await this.principalRef(r[5] as string, r[6] as string),
        };
        await this.labelRefs(p, [(details.current as { updated_by: PrincipalRef | null }).updated_by]);
      }
      throw new KernoError(
        'VERSION_CONFLICT',
        conflictMessage(i.topic, r[1] as string, i.expected_version),
        details,
      );
    }
    if (r[0] !== 'OK') return this.fail(r, { p, metered, res, topic: i.topic });
    const ex = Number(r[4]);
    if (ex > 0) await this.redis.zadd(EXP_ORGS, 'LT', ex, res.ownerOrgId).catch(() => {});
    if (cfg.dur === '1') {
      const acked = await this.redis.wait(1, 50).catch(() => 0);
      if (acked < 1) throw new KernoError('UNAVAILABLE', 'write not acknowledged by replica', {}, 100);
    }
    return {
      topic: i.topic,
      version: Number(r[1]),
      previous_version: Number(r[2]),
      updated_at: iso(r[3] as string)!,
      expires_at: iso(ex),
      meta,
      ...(olds.length
        ? { superseded: await Promise.all(olds.map((o) => this.markSuperseded(p, o, i.topic))) }
        : {}),
    };
  }

  /** Valide `supersedes` avant toute écriture : topics existants, modifiables, en texte. */
  private async checkSupersedes(p: Principal, i: WriteInput): Promise<string[]> {
    const list = [...new Set(i.supersedes ?? [])];
    if (!list.length) return [];
    if (list.length > SUPERSEDE_LIMIT)
      throw new KernoError('INVALID_ARGUMENT', `supersedes takes at most ${SUPERSEDE_LIMIT} topics`);
    if (list.includes(i.topic)) throw new KernoError('INVALID_ARGUMENT', 'a topic cannot supersede itself');
    if (i.guard && !i.confirmed_by_user && list.length > CONFIRM.supersedeMax)
      throw new KernoError(
        'CONFIRMATION_REQUIRED',
        `superseding ${list.length} topics at once needs the user's explicit agreement: list them to the user, then retry with confirmed_by_user: true (or supersede them one by one)`,
        { reason: 'supersede_many', topics: list },
      );
    for (const t of list) {
      const r = await this.recheck(p, t, Perm.write);
      const [v, ct] = await this.redis.hmget(new OrgKeys(r.ownerOrgId).t(r.path), 'v', 'ct');
      if (!Number(v ?? 0)) throw new KernoError('NOT_FOUND', `topic '${t}' to supersede does not exist`);
      if (!supportsMeta(ct))
        throw new KernoError('INVALID_ARGUMENT', `topic '${t}' is JSON and cannot be marked superseded`);
    }
    return list;
  }

  /** Marque un topic remplacé (statut selon son type, superseded_by) en gardant son contenu. */
  private async markSuperseded(p: Principal, topic: string, by: string): Promise<SupersededRef> {
    const r = await this.recheck(p, topic, Perm.write);
    const [c, ct] = await this.redis.hmget(new OrgKeys(r.ownerOrgId).t(r.path), 'c', 'ct');
    const { meta, body } = splitMeta(c ?? '', ct);
    const type = meta?.type ?? 'note';
    const status = STATUSES[type].includes('superseded')
      ? 'superseded'
      : type === 'task'
        ? 'cancelled'
        : 'archived';
    const next = mergeMeta(meta, normalizeMeta({ type, status, superseded_by: by }, { reserved: true }));
    const w = await this.write(p, {
      topic,
      content: joinMeta(next, body ?? ''),
      content_type: ct ?? 'text/markdown',
    });
    return { topic, version: w.version, status };
  }

  /** Seuil de confirmation : réécriture qui retire plus de la moitié d'un gros topic. */
  private checkShrink(
    topic: string,
    prevRaw: string | null,
    prevCt: string | null,
    next: string,
    ct: string,
  ) {
    if (prevRaw === null) return;
    const a = splitLines(splitMeta(prevRaw, prevCt).body ?? '');
    if (a.length < CONFIRM.shrinkMinLines) return;
    const b = splitLines(splitMeta(next, ct).body ?? '');
    const removed = diffLines(a, b).filter((o) => o.t === '-').length;
    if (removed / a.length > CONFIRM.shrinkRatio)
      throw new KernoError(
        'CONFIRMATION_REQUIRED',
        `this rewrite of '${topic}' removes ${removed} of its ${a.length} lines: tell the user what would be removed and retry with confirmed_by_user: true once they agree, or keep the content and add to it`,
        { reason: 'large_removal', removed_lines: removed, total_lines: a.length },
      );
  }

  /**
   * Contenu à stocker : un en-tête présent dans `content` fait foi ; sinon les métadonnées de l'état
   * courant sont gardées. Le patch `meta` s'applique par-dessus. Lecture interne, non comptée.
   */
  private async withMeta(
    raw: string,
    ct: string,
    patch: Record<string, unknown> | undefined,
    consolidatedThrough: string | null,
    supersedes: string[],
    prevRaw: string | null,
    prevCt: string | null,
    exact = false,
  ): Promise<{ content: string; meta: TopicMeta | null }> {
    if (!supportsMeta(ct)) {
      if (patch !== undefined || consolidatedThrough || supersedes.length)
        throw new KernoError(
          'INVALID_ARGUMENT',
          'meta and consolidated_through are only supported for text/markdown and text/plain',
        );
      return { content: raw, meta: null };
    }
    const own = splitMeta(raw, ct);
    let base = own.meta;
    if (base === null && own.body === raw && !exact) base = splitMeta(prevRaw, prevCt).meta;
    let meta = patch === undefined ? base : mergeMeta(base, normalizeMeta(patch));
    if (consolidatedThrough)
      meta = mergeMeta(
        meta,
        normalizeMeta({ consolidated_through: consolidatedThrough }, { reserved: true }),
      );
    if (supersedes.length)
      meta = mergeMeta(
        meta,
        normalizeMeta(
          { supersedes: [...new Set([...(meta?.supersedes ?? []), ...supersedes])] },
          { reserved: true },
        ),
      );
    const body = own.body ?? '';
    return { content: joinMeta(meta, body), meta };
  }

  /** Avertissement d'un topic hors vigueur, avec le résumé de son successeur s'il est lisible. */
  private async outOfForce(p: Principal, meta: TopicMeta): Promise<OutOfForceNotice> {
    const by = meta.superseded_by ?? null;
    let summary: string | null = null;
    if (by) {
      try {
        const r = await this.recheck(p, by, Perm.read);
        const [c, ct] = await this.redis.hmget(new OrgKeys(r.ownerOrgId).t(r.path), 'c', 'ct');
        summary = topicSummary(splitMeta(c ?? null, ct).body, ct ?? null);
      } catch {
        summary = null; // successeur supprimé ou illisible : le lien reste donné
      }
    }
    return {
      status: meta.status!,
      superseded_by: by,
      successor_summary: summary,
      message: by
        ? `This topic is ${meta.status}, replaced by '${by}': answer from '${by}', not from this one.`
        : `This topic is ${meta.status}: it is no longer in force, do not answer from it.`,
    };
  }

  /** Résout `consolidated_through` ('latest' : dernière entrée du journal présente). */
  private async consolidationMark(k: OrgKeys, path: string, v: string | undefined) {
    if (v === undefined) return null;
    if (v === 'latest') {
      const last = (await this.redis.xrevrange(k.e(path), '+', '-', 'COUNT', 1)) as unknown as Raw;
      return ((last[0] as Raw | undefined)?.[0] as string | undefined) ?? null;
    }
    if (!STREAM_ID.test(v))
      throw new KernoError('INVALID_ARGUMENT', "consolidated_through must be a log entry id or 'latest'");
    return v;
  }

  /** Entrées du journal postérieures à la marque de consolidation (journal chaud). */
  private async pendingRaw(k: OrgKeys, path: string, mark: string | undefined) {
    const evs = (await this.redis.xrange(
      k.e(path),
      mark ? `(${mark}` : '-',
      '+',
      'COUNT',
      PENDING_SCAN + 1,
    )) as unknown as Raw;
    const isAppend = (e: Raw) => {
      const fl = e[1] as unknown as string[];
      for (let j = 0; j < fl.length; j += 2) if (fl[j] === 'k') return fl[j + 1] === 'append';
      return false;
    };
    return {
      raw: (evs.slice(0, PENDING_SCAN) as Raw[]).filter(isAppend),
      more: evs.length > PENDING_SCAN,
    };
  }

  private async pendingOf(k: OrgKeys, path: string, mark: string | undefined) {
    const { raw, more } = await this.pendingRaw(k, path, mark);
    return { items: await this.decodeEvents(raw as Raw), more };
  }

  /**
   * Lecture de l'état courant ; avec `version`, contenu d'une version antérieure conservée
   * (révisions durables), avec `current_version` pour la situer.
   */
  async read(
    p: Principal,
    i: { topic: string; limit?: number; version?: number; history_before?: string; include_log?: boolean },
  ): Promise<ReadResult> {
    const { r, res } = await this.readRes(p, i);
    const limit = Math.min(Math.max(i.limit ?? 20, 0), 500);
    if (i.history_before !== undefined) {
      if (!/^\d{1,20}-\d{1,20}$/.test(i.history_before))
        throw new KernoError('INVALID_ARGUMENT', 'invalid history_before');
      const older = limit
        ? await this.eventsBefore(res, i.history_before, limit)
        : { items: [], next_before: null };
      r.history = older.items;
      r.history_next_before = older.next_before;
    } else
      r.history_next_before =
        limit && r.history.length >= limit ? (r.history[r.history.length - 1]?.id ?? null) : null;
    // Le journal brut n'est servi qu'à la demande (include_log, limit ou history_before) : par défaut,
    // seule la référence en vigueur et les entrées à consolider.
    const wantsLog = i.include_log ?? (i.limit !== undefined || i.history_before !== undefined);
    if (!wantsLog) {
      r.history = [];
      r.history_next_before = null;
    }
    const cur = withMetaSplit(r);
    const pend = await this.pendingOf(new OrgKeys(res.ownerOrgId), res.path, cur.meta?.consolidated_through);
    cur.pending = pend.items.slice(0, PENDING_SHOWN);
    cur.pending_count = pend.items.length;
    cur.pending_more = pend.more || pend.items.length > PENDING_SHOWN;
    if (!inForce(cur.meta)) cur.out_of_force = await this.outOfForce(p, cur.meta!);
    await this.labelRefs(p, [
      cur.updated_by,
      cur.claim?.holder,
      ...cur.history.map((h) => h.by),
      ...cur.pending.map((h) => h.by),
    ]);
    if (i.version === undefined || (r.exists && i.version === r.version)) return cur;
    const rev = await this.revisionsOrFail().get(res.ownerOrgId, res.path, i.version);
    if (!rev || (r.exists && rev.version > r.version))
      throw new KernoError('NOT_FOUND', `version ${i.version} of '${i.topic}' is not retained`, {
        current_version: r.version,
      });
    const [info] = await this.revisionInfos(p, [rev], r);
    return withMetaSplit({
      ...r,
      pending: [],
      pending_count: 0,
      pending_more: false,
      version: rev.version,
      content: rev.content,
      content_type: rev.content_type,
      size_bytes: rev.size_bytes,
      updated_at: info!.written_at,
      updated_by: info!.written_by,
      history: [],
      history_next_before: null,
      current_version: r.version,
    });
  }

  private revisionsOrFail(): RevisionSource {
    if (!this.revisions)
      throw new KernoError('UNAVAILABLE', 'version history is not available on this server', {}, 1000);
    return this.revisions;
  }

  /** Convertit des révisions en vue publique (auteur résolu et nommé, cf. labelRefs). */
  private async revisionInfos(p: Principal, rows: RevisionRow[], cur: ReadResult): Promise<RevisionInfo[]> {
    const out: RevisionInfo[] = [];
    for (const x of rows) {
      const by = (await this.principalRef(x.written_by, x.written_by_org))!;
      out.push({
        version: x.version,
        previous_version: x.previous_version,
        written_at: x.written_at.toISOString(),
        written_by: by,
        content_type: x.content_type,
        size_bytes: x.size_bytes,
        sha256: x.sha256,
        current: cur.exists && x.version === cur.version,
      });
    }
    await this.labelRefs(
      p,
      out.map((x) => x.written_by),
    );
    return out;
  }

  /** Révision « courante » reconstituée depuis le stockage chaud (toujours à jour, même avant persistance). */
  private currentRow(p: Principal, cur: ReadResult, res: Resolution): RevisionRow | null {
    if (!cur.exists || cur.content === null) return null;
    const prevWrite = cur.history.find(
      (h) => h.kind === 'write' && h.version !== undefined && h.version < cur.version,
    );
    return {
      version: cur.version,
      previous_version: prevWrite?.version ?? 0,
      content_type: cur.content_type ?? 'text/markdown',
      size_bytes: cur.size_bytes,
      sha256: sha256hex(cur.content),
      written_by: this.actorOf(cur.updated_by),
      written_by_org: this.orgIdOfRef(p, cur.updated_by, res),
      written_at: new Date(cur.updated_at ?? 0),
    };
  }

  private actorOf(r: PrincipalRef | null): string {
    if (!r) return 's:system';
    const t = r.type === 'api_key' ? 'k' : r.type === 'user' ? 'u' : r.type === 'service_account' ? 'a' : 's';
    return `${t}:${r.id}`;
  }

  /**
   * Les références publiques portent le slug ; on retrouve l'id quand il est connu (appelant,
   * propriétaire, ou org stockée par principalRef : auteur partenaire d'un topic partagé). Sinon le
   * slug est conservé tel quel.
   */
  private orgIdOfRef(p: Principal, r: PrincipalRef | null, res: Resolution): string {
    if (!r || r.org === res.ownerSlug) return res.ownerOrgId;
    if (r.org === p.orgSlug) return p.orgId;
    return this.refOrgs.get(r) ?? r.org;
  }

  /**
   * Historique des versions d'un topic (de la plus récente à la plus ancienne) et signaux à montrer :
   * réservation en cours, journal plus récent que l'état, ancienneté, écritures concurrentes, etc.
   * Compte une opération de lecture.
   */
  async history(p: Principal, i: { topic: string; limit?: number; before_version?: number }) {
    const limit = Math.min(Math.max(i.limit ?? 20, 1), 100);
    const { r: cur, res } = await this.readRes(p, { topic: i.topic, limit: 100 });
    await this.labelRefs(p, [cur.claim?.holder]);
    const cfg = await this.cfgOf(res.ownerOrgId);
    const flags: TopicFlag[] = [];
    const now = this.now().getTime();
    let rows: RevisionRow[];
    if (this.revisions) {
      rows = await this.revisions.list(res.ownerOrgId, res.path, {
        limit: limit + 1,
        ...(i.before_version !== undefined ? { before: i.before_version } : {}),
      });
      if (cur.exists) rows = rows.filter((x) => x.version <= cur.version);
      const top = this.currentRow(p, cur, res);
      if (
        top &&
        (i.before_version === undefined || top.version < i.before_version) &&
        !rows.some((x) => x.version === top.version)
      )
        rows.unshift(top);
    } else {
      flags.push({
        code: 'history_unavailable',
        message: 'Earlier versions are not available on this server; only the current state is shown.',
      });
      const top = this.currentRow(p, cur, res);
      rows = top && (i.before_version === undefined || top.version < i.before_version) ? [top] : [];
    }
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    const revisions = await this.revisionInfos(p, page, cur);

    if (!cur.exists)
      flags.push({ code: 'no_state', message: 'This topic has no current state, only log entries.' });
    if (cur.claim)
      flags.push({
        code: 'claimed',
        message: `Being edited: claimed by ${cur.claim.holder.label} until ${cur.claim.expires_at}.`,
      });
    const lastWrite = cur.updated_at ? Date.parse(cur.updated_at) : 0;
    const newer = cur.history.filter((h) => h.kind === 'append' && Date.parse(h.at) > lastWrite);
    if (cur.exists && newer.length)
      flags.push({
        code: 'log_newer_than_state',
        message: `${newer.length} log entr${newer.length > 1 ? 'ies are' : 'y is'} newer than the current state (latest ${newer[0]!.at}): the state may be out of date.`,
      });
    if (cur.exists && lastWrite && now - lastWrite > STALE_DAYS * DAY_MS)
      flags.push({
        code: 'stale',
        message: `Not updated for ${Math.floor((now - lastWrite) / DAY_MS)} days (since ${cur.updated_at}): it may be obsolete.`,
      });
    if (cur.expires_at && Date.parse(cur.expires_at) - now < 7 * DAY_MS)
      flags.push({ code: 'expires_soon', message: `Expires on ${cur.expires_at}.` });
    if (i.before_version === undefined && revisions.length > 1) {
      const t0 = Date.parse(revisions[0]!.written_at);
      const recent = revisions.filter((x) => t0 - Date.parse(x.written_at) <= DAY_MS);
      const writers = new Set(
        recent.map((x) => `${x.written_by.org}/${x.written_by.type}:${x.written_by.id}`),
      );
      if (writers.size > 1)
        flags.push({
          code: 'concurrent_writers',
          message: `${writers.size} different writers changed this topic within 24 hours: check that no change was lost (compare versions with memory_diff).`,
        });
    }
    const oldest = page[page.length - 1];
    if (this.revisions && !more && oldest && oldest.previous_version !== 0)
      flags.push({
        code: 'history_truncated',
        message: `Versions before ${oldest.version} are no longer retained (retention: ${cfg.rrd ?? '?'} days).`,
      });
    return {
      topic: i.topic,
      exists: cur.exists,
      current_version: cur.version,
      updated_at: cur.updated_at,
      expires_at: cur.expires_at,
      retention_days: Number(cfg.rrd ?? 0) || null,
      revisions,
      next_before_version: more ? (page[page.length - 1]?.version ?? null) : null,
      log: {
        entries_since_last_write: cur.exists
          ? newer.length
          : cur.history.filter((h) => h.kind === 'append').length,
        latest_entry_at: cur.history.find((h) => h.kind === 'append')?.at ?? null,
      },
      flags,
      permissions: cur.permissions,
    };
  }

  /**
   * Différence (diff unifié, par lignes) entre deux versions d'un topic. Par défaut : la version
   * courante contre celle qu'elle a remplacée ; from_version=0 compare au vide (création).
   */
  async diff(
    p: Principal,
    i: { topic: string; from_version?: number; to_version?: number; context?: number },
  ) {
    const src = this.revisionsOrFail();
    const { r: cur, res } = await this.readRes(p, { topic: i.topic, limit: 100 });
    const at = async (v: number) => {
      const top = this.currentRow(p, cur, res);
      if (top && v === top.version) return { row: top, content: cur.content ?? '' };
      const rev = cur.exists && v > cur.version ? null : await src.get(res.ownerOrgId, res.path, v);
      if (!rev)
        throw new KernoError('NOT_FOUND', `version ${v} of '${i.topic}' is not retained`, {
          current_version: cur.version,
        });
      return { row: rev as RevisionRow, content: rev.content };
    };
    const toV = i.to_version ?? cur.version;
    if (!toV) throw new KernoError('NOT_FOUND', `topic '${i.topic}' has no state to compare`);
    const to = await at(toV);
    const fromV = i.from_version ?? to.row.previous_version;
    const from = fromV === 0 ? null : await at(fromV);
    const [toInfo, fromInfo] = await this.revisionInfos(p, from ? [to.row, from.row] : [to.row], cur);
    const d = unifiedDiff(from?.content ?? '', to.content, {
      fromLabel: `${i.topic}@v${fromV}`,
      toLabel: `${i.topic}@v${toV}`,
      context: Math.min(Math.max(i.context ?? 3, 0), 20),
    });
    return {
      topic: i.topic,
      current_version: cur.version,
      from: fromInfo ?? null,
      to: toInfo!,
      from_version: fromV,
      to_version: toV,
      identical: d.added === 0 && d.removed === 0,
      added_lines: d.added,
      removed_lines: d.removed,
      hunks: d.hunks,
      unified: d.unified,
      truncated: d.truncated,
    };
  }

  private async readRes(
    p: Principal,
    i: { topic: string; limit?: number },
  ): Promise<{ r: ReadResult; res: Resolution }> {
    const res = await this.recheck(p, i.topic, Perm.read);
    const again = () => this.recheck(p, i.topic, Perm.read);
    const cfg = await this.cfgOf(res.ownerOrgId);
    const limit = Math.min(i.limit ?? 20, 500, Number(cfg.hist ?? 500));
    const metered = await this.admit(p, 'r', 1, res.billedTo === 'self', again);
    const k = new OrgKeys(res.ownerOrgId);
    const mk = this.meterKeys(res.ownerOrgId);
    const r = await this.op(
      'read',
      res,
      (aclv) => ({
        keys: [k.t(res.path), k.e(res.path), k.l(res.path), k.aclv, ...mk.keys],
        args: [limit, aclv, res.billedTo === 'owner' ? '1' : '0', mk.monthEnd],
      }),
      again,
      metered,
    );
    if (r[0] !== 'OK') return this.fail(r, { p, metered, res, topic: i.topic });
    if (res.ownerOrgId !== p.orgId)
      // Lecture externe : tracée dans l'audit du propriétaire et de l'acteur (M4-CA-16).
      void this.redis
        .xadd(
          k.ob,
          '*',
          'op',
          'read_external',
          'p',
          res.path,
          'by',
          p.actor,
          'bo',
          p.orgId,
          'at',
          String(Date.now()),
          'rid',
          randomToken(8),
        )
        .catch(() => {});
    const v = Number(r[1]);
    const f = (r[2] as Raw | null) ?? null;
    const lock = r[3] as Raw;
    const evs = (r[4] as Raw) ?? [];
    const result: ReadResult = {
      topic: i.topic,
      exists: v > 0,
      version: v,
      content: f ? (f[0] as string) : null,
      content_type: f ? (f[1] as string) : null,
      meta: null, // contenu brut ici (historique, diff) ; read() sépare l'en-tête
      pending: [],
      pending_count: 0,
      pending_more: false,
      size_bytes: f ? Number(f[2]) : 0,
      created_at: f ? iso(f[3] as string) : null,
      updated_at: f ? iso(f[4] as string) : null,
      updated_by: f ? await this.principalRef(f[5] as string, f[6] as string) : null,
      expires_at: f ? iso(f[7] as string) : null,
      claim: lock?.length
        ? {
            holder: (await this.principalRef(lock[0] as string, lock[1] as string))!,
            acquired_at: iso(lock[2] as string)!,
            expires_at: iso(lock[3] as string)!,
          }
        : null,
      history: await this.decodeEvents(evs),
      permissions: perms.toNames(res.perms),
    };
    return { r: result, res };
  }

  async decodeEvents(evs: Raw): Promise<HistoryEntry[]> {
    const out: HistoryEntry[] = [];
    for (const e of evs as Raw[]) {
      const id = e[0] as string;
      const fl = e[1] as unknown as string[];
      const m: Record<string, string> = {};
      for (let j = 0; j < fl.length; j += 2) m[fl[j]!] = fl[j + 1]!;
      const h: HistoryEntry = {
        id,
        kind: m.k === 'append' ? 'append' : 'write',
        at: new Date(Number(id.split('-')[0])).toISOString(),
        by: (await this.principalRef(m.by ?? null, m.bo ?? null))!,
      };
      if (m.v !== undefined) h.version = Number(m.v);
      if (m.d !== undefined) h.data = m.d;
      out.push(h);
    }
    return out;
  }

  async append(p: Principal, i: { topic: string; entry: string; idempotency_key?: string }) {
    const res = await this.recheck(p, i.topic, Perm.append);
    const again = () => this.recheck(p, i.topic, Perm.append);
    if (typeof i.entry !== 'string' || i.entry.length === 0)
      throw new KernoError('INVALID_ARGUMENT', 'entry must be a non-empty string');
    await this.ownerWritable(res);
    const cfg = await this.cfgOf(res.ownerOrgId);
    const metered = await this.admit(p, 'w', 1, res.billedTo === 'self', again);
    const k = new OrgKeys(res.ownerOrgId);
    const mk = this.meterKeys(res.ownerOrgId);
    const idem = i.idempotency_key ? sha256hex(`${p.actor}\n${res.path}\n${i.idempotency_key}`) : '0';
    const r = await this.op(
      'append',
      res,
      (aclv) => ({
        keys: [
          k.t(res.path),
          k.e(res.path),
          k.idx,
          k.ob,
          k.ro,
          k.aclv,
          k.idem(idem),
          k.mst,
          k.exp,
          ...mk.keys,
        ],
        args: [
          res.path,
          i.entry,
          p.actor,
          p.orgId,
          cfg.meb ?? '65536',
          cfg.hist ?? '1000',
          randomToken(8),
          this.outboxMax,
          sha256hex(i.entry),
          this.graceMs,
          aclv,
          i.idempotency_key ? '1' : '0',
          res.billedTo === 'owner' ? '1' : '0',
          mk.monthEnd,
        ],
      }),
      again,
      metered,
    );
    if (r[0] !== 'OK') return this.fail(r, { p, metered, res, topic: i.topic });
    return { topic: i.topic, id: String(r[1]), replayed: r[2] === 'replayed' };
  }

  async claim(p: Principal, i: { topic: string; ttl_seconds: number; claim_token?: string }) {
    const res = await this.recheck(p, i.topic, Perm.claim);
    await this.ownerWritable(res);
    const cfg = await this.cfgOf(res.ownerOrgId);
    const max = Number(cfg.mcl ?? 3600);
    if (!Number.isInteger(i.ttl_seconds) || i.ttl_seconds < 1 || i.ttl_seconds > max) {
      throw new KernoError('INVALID_ARGUMENT', `ttl_seconds must be between 1 and ${max}`);
    }
    return this.claimMs(p, res, i.topic, i.ttl_seconds * 1000, i.claim_token);
  }

  /** Variante en millisecondes (tests de TTL courts). */
  async claimMs(p: Principal, res: Resolution, topic: string, ttlMs: number, token?: string) {
    const again = () => this.recheck(p, topic, Perm.claim);
    const metered = await this.admit(p, 'w', 1, res.billedTo === 'self', again);
    const k = new OrgKeys(res.ownerOrgId);
    const mk = this.meterKeys(res.ownerOrgId);
    const r = await this.op(
      'claim',
      res,
      (aclv) => ({
        keys: [k.l(res.path), k.ob, k.ro, k.aclv, k.idx, ...mk.keys],
        args: [
          res.path,
          p.actor,
          p.orgId,
          ttlMs,
          randomToken(16),
          token ?? '',
          randomToken(8),
          this.outboxMax,
          aclv,
          res.billedTo === 'owner' ? '1' : '0',
          mk.monthEnd,
        ],
      }),
      again,
      metered,
    );
    if (r[0] !== 'ACQUIRED' && r[0] !== 'RENEWED') return this.fail(r, { p, metered, res, topic });
    return {
      topic,
      claim_token: String(r[1]),
      status: r[0] === 'ACQUIRED' ? ('acquired' as const) : ('renewed' as const),
      expires_at: iso(r[2] as string)!,
    };
  }

  async release(p: Principal, i: { topic: string; claim_token?: string; override?: boolean }) {
    const bit = i.override ? Perm.admin : Perm.claim;
    const res = await this.recheck(p, i.topic, bit);
    const again = () => this.recheck(p, i.topic, bit);
    await this.admit(p, 'd', 1, false, again);
    const k = new OrgKeys(res.ownerOrgId);
    const r = await this.op(
      'release',
      res,
      (aclv) => ({
        keys: [k.l(res.path), k.ob, k.aclv],
        args: [res.path, p.actor, p.orgId, i.claim_token ?? '', i.override ? '1' : '0', randomToken(8), aclv],
      }),
      again,
    );
    if (r[0] !== 'OK') return this.fail(r, { p, metered: null, res, topic: i.topic });
    return { topic: i.topic, released: true };
  }

  async delete(
    p: Principal,
    i: {
      topic: string;
      expected_version?: number;
      claim_token?: string;
      override_claim?: boolean;
      guard?: boolean;
      confirmed_by_user?: boolean;
    },
  ) {
    const dbits = i.override_claim ? [Perm.write, Perm.admin] : [Perm.write];
    const res = await this.recheck(p, i.topic, ...dbits);
    if (i.guard && !i.confirmed_by_user) {
      const [v, c, ct] = await this.redis.hmget(new OrgKeys(res.ownerOrgId).t(res.path), 'v', 'c', 'ct');
      if (Number(v ?? 0) > 0)
        throw new KernoError(
          'CONFIRMATION_REQUIRED',
          `deleting '${i.topic}' removes it for everyone and erases its versions (no undo): prefer memory_write with meta.status 'archived' or supersedes (hidden but reversible); delete only after the user explicitly agrees, with confirmed_by_user: true`,
          {
            reason: 'delete',
            version: Number(v),
            summary: topicSummary(splitMeta(c ?? null, ct).body, ct ?? null),
          },
        );
    }
    const again = () => this.recheck(p, i.topic, ...dbits);
    await this.admit(p, 'd', 1, false, again);
    const k = new OrgKeys(res.ownerOrgId);
    const r = await this.op(
      'delete',
      res,
      (aclv) => ({
        keys: [k.t(res.path), k.e(res.path), k.l(res.path), k.idx, k.exp, k.mst, k.ob, k.ro, k.aclv],
        args: [
          res.path,
          i.expected_version === undefined ? '' : i.expected_version,
          p.actor,
          p.orgId,
          i.claim_token ?? '',
          i.override_claim ? '1' : '0',
          randomToken(8),
          aclv,
        ],
      }),
      again,
    );
    if (r[0] === 'VERSION_CONFLICT') {
      throw new KernoError('VERSION_CONFLICT', conflictMessage(i.topic, r[1] as string, i.expected_version), {
        current_version: Number(r[1]),
      });
    }
    if (r[0] !== 'OK') return this.fail(r, { p, metered: null, res, topic: i.topic });
    return { topic: i.topic, deleted_version: Number(r[1]) };
  }

  /**
   * Annulation : remet une version conservée comme nouvelle version (contenu et métadonnées, donc
   * aussi le statut d'avant un remplacement). Un topic supprimé ne se restaure pas : la suppression
   * efface aussi ses révisions et son journal (droit à l'effacement).
   */
  async restore(
    p: Principal,
    i: { topic: string; version: number; expected_version?: number; claim_token?: string },
  ): Promise<WriteResult & { restored_from: number }> {
    const res = await this.recheck(p, i.topic, Perm.write);
    const [cv] = await this.redis.hmget(new OrgKeys(res.ownerOrgId).t(res.path), 'v');
    if (Number(cv ?? 0) === i.version)
      throw new KernoError(
        'INVALID_ARGUMENT',
        `version ${i.version} of '${i.topic}' is already the current one`,
      );
    const rev = await this.revisionsOrFail().get(res.ownerOrgId, res.path, i.version);
    if (!rev)
      throw new KernoError('NOT_FOUND', `version ${i.version} of '${i.topic}' is not retained`, {
        current_version: Number(cv ?? 0),
      });
    const w = await this.write(p, {
      topic: i.topic,
      content: rev.content,
      content_type: rev.content_type,
      exact_meta: true,
      ...(i.expected_version !== undefined ? { expected_version: i.expected_version } : {}),
      ...(i.claim_token ? { claim_token: i.claim_token } : {}),
    });
    return { ...w, restored_from: i.version };
  }

  /** Historique paginé (REST `GET /v1/topics/{topic}/events`), du plus récent au plus ancien. */
  async events(p: Principal, i: { topic: string; limit?: number; before?: string }) {
    const res = await this.recheck(p, i.topic, Perm.read);
    if (i.before !== undefined && !/^\d{1,20}-\d{1,20}$/.test(i.before))
      throw new KernoError('INVALID_ARGUMENT', 'invalid before');
    const limit = Math.min(Math.max(i.limit ?? 100, 1), 500);
    await this.admitScope(
      p,
      {
        ownerOrgId: res.ownerOrgId,
        ownerSlug: res.ownerSlug,
        patterns: [],
        billedTo: res.billedTo,
        external: res.external,
      },
      1,
    );
    return this.eventsBefore(res, i.before, limit);
  }

  // ---------------------------------------------------------------- énumération

  /** Comptage dans le slot du compte facturé (complément d'assemble, list/assemble « owner »). */
  async meterExtra(orgId: string, cost: number): Promise<string> {
    if (cost <= 0) return 'OK';
    const mk = this.meterKeys(orgId);
    const r = await this.run('meter_ops', mk.keys, [cost, mk.monthEnd]);
    if (r[0] === 'NO_CONFIG') {
      await this.pushConfig(orgId);
      return String((await this.run('meter_ops', mk.keys, [cost, mk.monthEnd]))[0]);
    }
    return String(r[0]);
  }

  /** Admission d'une énumération (list/assemble) selon l'imputation du périmètre. */
  private async admitScope(p: Principal, scope: Scope, cost: number) {
    if (scope.billedTo === 'owner') {
      await this.admit(p, 'r', cost, false);
      const s = await this.meterExtra(scope.ownerOrgId, cost);
      if (s === 'SPEND_CAP_REACHED') throw this.spendCap('spend_cap', 'owner');
      return null;
    }
    return this.admit(p, 'r', cost, true);
  }

  /** Chemins candidats (triés, > after) couverts par les motifs du périmètre, au plus `limit`. */
  async candidates(
    orgId: string,
    patterns: Pattern[],
    after: string | null,
    limit: number,
  ): Promise<string[]> {
    const k = new OrgKeys(orgId);
    const all: string[] = [];
    for (const pat of patterns) {
      const lr = lexRange(pat);
      if (lr.exact) {
        if ((after === null || pat.base > after) && (await this.redis.zscore(k.idx, pat.base)) !== null)
          all.push(pat.base);
        continue;
      }
      let from = lr.from;
      if (after !== null && (from === '-' || after >= from.slice(1))) from = `(${after}`;
      const got = await this.redis.zrangebylex(k.idx, from, lr.to, 'LIMIT', 0, limit);
      all.push(...got);
    }
    return [...new Set(all)].sort().slice(0, limit);
  }

  /** Métadonnées d'un lot de chemins (pipeline HMGET + EXISTS du claim). */
  async meta(orgId: string, paths: string[]) {
    const k = new OrgKeys(orgId);
    const pipe = this.redis.pipeline();
    for (const pth of paths) {
      pipe.hmget(k.t(pth), 'v', 'ua', 'sz', 'ex', 'c', 'ct', 'ub', 'uo');
      pipe.exists(k.l(pth));
    }
    const out = (await pipe.exec()) ?? [];
    const now = Date.now();
    return paths.map((path, j) => {
      const h = (out[2 * j]?.[1] as (string | null)[]) ?? [];
      const v = Number(h[0] ?? 0);
      const ex = Number(h[3] ?? 0);
      return {
        path,
        version: v,
        expired: v > 0 && ex > 0 && ex <= now,
        updated_at: iso(h[1]),
        size_bytes: Number(h[2] ?? 0),
        expires_at: iso(ex),
        content: h[4] ?? null,
        content_type: h[5] ?? null,
        updated_by_actor: h[6] ?? null,
        updated_by_org: h[7] ?? null,
        claimed: Number(out[2 * j + 1]?.[1] ?? 0) === 1,
      };
    });
  }

  async list(
    p: Principal,
    i: {
      prefix?: string;
      cursor?: string;
      limit?: number;
      type?: string;
      status?: string;
      include_superseded?: boolean;
    },
  ) {
    const prefix = i.prefix ?? '*';
    const limit = Math.min(Math.max(i.limit ?? 100, 1), 500);
    if (i.type !== undefined && !(TOPIC_TYPES as readonly string[]).includes(i.type))
      throw new KernoError('INVALID_ARGUMENT', `type must be one of ${TOPIC_TYPES.join(', ')}`);
    if (i.status !== undefined && !/^[a-z_]{2,20}$/.test(i.status))
      throw new KernoError('INVALID_ARGUMENT', 'invalid status');
    const scope = await this.freshScope(p, prefix);
    await this.admitScope(p, scope, 1);
    const aclv = await this.aclvOf(scope.ownerOrgId || p.orgId);
    let after: string | null = null;
    if (i.cursor) {
      try {
        const c = JSON.parse(Buffer.from(i.cursor, 'base64url').toString('utf8')) as {
          a: string;
          v: string;
          p: string;
        };
        if (c.v !== aclv || c.p !== prefix) throw new Error('stale');
        after = c.a;
      } catch {
        throw new KernoError('INVALID_ARGUMENT', 'invalid or stale cursor');
      }
    }
    const items: ListItem[] = [];
    let next: string | null = null;
    if (scope.patterns.length) {
      const cands = await this.candidates(scope.ownerOrgId, scope.patterns, after, limit + 1);
      const page = cands.slice(0, limit);
      if (cands.length > limit)
        next = Buffer.from(JSON.stringify({ a: page[page.length - 1], v: aclv, p: prefix })).toString(
          'base64url',
        );
      for (const m of await this.meta(scope.ownerOrgId, page)) {
        if (m.expired) continue;
        const ref = scope.external ? `@${scope.ownerSlug}/${m.path}` : m.path;
        const r = await this.auth.resolve(p, ref, Perm.read);
        if (r.perms === 0) continue;
        const sm = splitMeta(m.content, m.content_type);
        if (i.type !== undefined && (sm.meta?.type ?? 'note') !== i.type) continue;
        if (i.status !== undefined && sm.meta?.status !== i.status) continue;
        // Référence en vigueur seulement : remplacé, archivé, rejeté, annulé restent cachés par défaut.
        if (i.status === undefined && !i.include_superseded && !inForce(sm.meta)) continue;
        const pend = await this.pendingRaw(
          new OrgKeys(scope.ownerOrgId),
          m.path,
          sm.meta?.consolidated_through,
        );
        items.push({
          topic: ref,
          version: m.version,
          summary: topicSummary(sm.body, m.content_type),
          meta: sm.meta,
          pending_entries: pend.raw.length,
          updated_at: m.updated_at,
          updated_by: await this.principalRef(m.updated_by_actor, m.updated_by_org),
          size_bytes: m.size_bytes,
          expires_at: m.expires_at,
          claimed: m.claimed,
          permissions: perms.toNames(r.perms),
        });
      }
    }
    await this.labelRefs(
      p,
      items.map((x) => x.updated_by),
    );
    const out: {
      items: ListItem[];
      next_cursor: string | null;
      shared_with_me?: unknown;
      spaces?: ReturnType<typeof spaceListing>;
      housekeeping?: { topics_with_pending: number; pending_entries: number; hint: string };
    } = {
      items,
      next_cursor: next,
    };
    // '*' est le motif que les consignes MCP font utiliser pour « tout voir » : les partages reçus
    // y figurent aussi, sinon l'agent ne les découvre jamais.
    if (i.prefix === undefined || i.prefix === '*') {
      // Le prochain agent voit qu'il y a du rangement à faire, sans qu'on le lui demande.
      const withPending = items.filter((x) => x.pending_entries > 0);
      if (withPending.length)
        out.housekeeping = {
          topics_with_pending: withPending.length,
          pending_entries: withPending.reduce((n, x) => n + x.pending_entries, 0),
          hint: 'Some topics have log entries not yet folded into their state. After answering the user, consolidate them (kerno-consolidate skill); memory_review lists duplicates and conflicts too.',
        };
      out.shared_with_me = (await this.auth.sharedWithMe(p)).map((s) => ({
        org: s.org,
        patterns: s.patterns.map((x) => ({ pattern: x.pattern, permissions: perms.toNames(x.permissions) })),
      }));
      // Connecteur OAuth : les autres espaces de l'utilisateur, adressés '@slug/…'.
      if (p.spaces?.length) out.spaces = spaceListing(p);
    }
    return out;
  }

  /**
   * Recherche dans le contenu des topics lisibles sous un motif (plein texte : racines françaises,
   * mots exacts, accents ignorés, chemin pondéré). Chaque résultat est revérifié contre les droits de
   * l'appelant. Compte une opération de lecture, comme memory_list.
   */
  async search(
    p: Principal,
    i: { query: string; prefix?: string; limit?: number; include_superseded?: boolean },
  ) {
    if (!this.searcher)
      throw new KernoError('UNAVAILABLE', 'search is not available on this server', {}, 1000);
    const query = (i.query ?? '').trim();
    if (!query || query.length > 300)
      throw new KernoError('INVALID_ARGUMENT', 'query must be 1 to 300 characters');
    const prefix = i.prefix ?? '*';
    const pat = parsePattern(prefix);
    if (!pat) throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${prefix}'`);
    const limit = Math.min(Math.max(i.limit ?? 10, 1), 50);
    const scope = await this.freshScope(p, prefix);
    await this.admitScope(p, scope, 1);
    const results: {
      topic: string;
      version: number;
      summary: string | null;
      meta: TopicMeta | null;
      snippet: string | null;
      updated_at: string;
      updated_by: PrincipalRef | null;
      score: number;
    }[] = [];
    if (scope.patterns.length) {
      const hits = await this.searcher.search(scope.ownerOrgId, {
        query,
        base: pat.base,
        kind: pat.kind,
        limit: Math.min(limit * 3, 150),
        mode: 'text',
      });
      for (const h of hits) {
        if (results.length >= limit) break;
        const ref = scope.external ? `@${scope.ownerSlug}/${h.path}` : h.path;
        const r = await this.auth.resolve(p, ref, Perm.read);
        if (!perms.has(r.perms, 'read')) continue;
        const sm = splitMeta(h.content, h.content_type);
        if (!i.include_superseded && !inForce(sm.meta)) continue;
        results.push({
          topic: ref,
          version: h.version,
          summary: topicSummary(sm.body, h.content_type),
          meta: sm.meta,
          snippet: searchSnippet(sm.body ?? '', query),
          updated_at: h.updated_at.toISOString(),
          updated_by: await this.principalRef(h.updated_by, h.updated_by_org),
          score: Math.round(h.rank * 10_000) / 10_000,
        });
      }
    }
    await this.labelRefs(
      p,
      results.map((x) => x.updated_by),
    );
    return { query, prefix, mode: 'text' as const, results };
  }

  /**
   * Entrées du journal plus anciennes que `before` : d'abord le stockage chaud, puis le miroir durable
   * quand le chaud est épuisé (il ne garde que les N dernières entrées ; le miroir, toute la rétention).
   */
  private async eventsBefore(res: Resolution, before: string | undefined, limit: number) {
    const k = new OrgKeys(res.ownerOrgId);
    const evs = (await this.redis.xrevrange(
      k.e(res.path),
      before ? `(${before}` : '+',
      '-',
      'COUNT',
      limit + 1,
    )) as unknown as Raw;
    const items = await this.decodeEvents(evs.slice(0, limit) as Raw);
    let more = evs.length > limit;
    if (!more && items.length < limit && this.revisions?.olderEvents) {
      const from = items[items.length - 1]?.id ?? before;
      const rows = await this.revisions.olderEvents(res.ownerOrgId, res.path, {
        ...(from ? { beforeId: from } : {}),
        limit: limit - items.length + 1,
      });
      more = rows.length > limit - items.length;
      for (const x of rows.slice(0, limit - items.length))
        items.push({
          id: x.stream_id,
          kind: 'append',
          at: x.occurred_at.toISOString(),
          by: (await this.principalRef(x.written_by, x.written_by_org))!,
          data: x.entry,
        });
    }
    return { items, next_before: more ? (items[items.length - 1]?.id ?? null) : null };
  }

  /** Énumère tous les topics lisibles (état présent) d'un motif, par pages. */
  async *readable(p: Principal, scope: Scope, page = 200) {
    let after: string | null = null;
    for (;;) {
      const c = await this.candidates(scope.ownerOrgId, scope.patterns, after, page);
      if (!c.length) return;
      for (const m of await this.meta(scope.ownerOrgId, c)) {
        if (m.expired) continue;
        const ref = scope.external ? `@${scope.ownerSlug}/${m.path}` : m.path;
        const r = await this.auth.resolve(p, ref, Perm.read);
        if (!perms.has(r.perms, 'read')) continue;
        yield { ref, ...m };
      }
      after = c[c.length - 1]!;
      if (c.length < page) return;
    }
  }

  async assemble(
    p: Principal,
    i: {
      prefix: string;
      include_metadata?: boolean;
      headings?: boolean;
      max_topics?: number;
      include_superseded?: boolean;
    },
  ) {
    const max = Math.min(Math.max(i.max_topics ?? 100, 1), 200);
    const meta = i.include_metadata ?? true;
    const scope = await this.freshScope(p, i.prefix);
    await this.admitScope(p, scope, 1);
    const parts: string[] = [];
    const topics: { topic: string; version: number }[] = [];
    let size = 0;
    let truncated = false;
    for await (const t of this.readable(p, scope)) {
      if (t.version === 0 || t.content === null) continue;
      if (topics.length >= max) {
        truncated = true;
        break;
      }
      const sm = splitMeta(t.content, t.content_type);
      if (!i.include_superseded && !inForce(sm.meta)) continue;
      let block = '';
      const body = sm.body ?? '';
      const attrs = sm.meta
        ? `${sm.meta.type ? ` type="${sm.meta.type}"` : ''}${sm.meta.status ? ` status="${sm.meta.status}"` : ''}`
        : '';
      if (meta)
        block += `<!-- kerno:topic path="${t.ref}" version="${t.version}" updated_at="${t.updated_at}"${attrs} -->\n`;
      if (i.headings) block += `## ${t.path.split('/').pop()}\n\n`;
      if (t.content_type === 'application/json') block += `\`\`\`json\n${body}\n\`\`\`\n`;
      else if (t.content_type === 'text/plain') block += `\`\`\`text\n${body}\n\`\`\`\n`;
      else block += `${body}${body.endsWith('\n') ? '' : '\n'}`;
      if (size + Buffer.byteLength(block) > MAX_ASSEMBLE_BYTES) {
        truncated = true;
        break;
      }
      size += Buffer.byteLength(block);
      parts.push(block);
      topics.push({ topic: t.ref, version: t.version });
    }
    const extra = Math.floor(topics.length / 10);
    if (extra > 0) await this.meterExtra(scope.billedTo === 'owner' ? scope.ownerOrgId : p.orgId, extra);
    const org = scope.ownerSlug || p.orgSlug;
    const header = meta
      ? `<!-- kerno:assemble prefix="${i.prefix}" org="${org}" generated_at="${this.now().toISOString()}" topics="${topics.length}" -->\n\n`
      : '';
    return { markdown: header + parts.join('\n'), topics, truncated };
  }

  /**
   * Ménage sans IA (memory_review) : tâches de rangement d'un motif (journaux à consolider, doublons,
   * décisions qui se recouvrent, tâches en retard, topics anciens, liens cassés), au plus 500 topics.
   * Compte comme une liste, plus une lecture par tranche de 100 topics examinés.
   */
  async review(p: Principal, i: { prefix?: string }) {
    const prefix = i.prefix ?? '*';
    const scope = await this.freshScope(p, prefix);
    await this.admitScope(p, scope, 1);
    const k = new OrgKeys(scope.ownerOrgId);
    const topics: ReviewTopic[] = [];
    let truncated = false;
    if (scope.patterns.length)
      for await (const t of this.readable(p, scope)) {
        if (topics.length >= REVIEW_MAX) {
          truncated = true;
          break;
        }
        const sm = splitMeta(t.content, t.content_type);
        const pend =
          t.content_type === 'application/json'
            ? null
            : await this.pendingRaw(k, t.path, sm.meta?.consolidated_through);
        topics.push({
          topic: t.ref,
          summary: topicSummary(sm.body, t.content_type),
          body: t.content_type === 'application/json' ? '' : (sm.body ?? ''),
          meta: sm.meta,
          updated_at: t.version > 0 ? t.updated_at : null,
          pending_entries: pend?.raw.length ?? 0,
        });
      }
    const extra = Math.floor(topics.length / 100);
    if (extra > 0) await this.meterExtra(scope.billedTo === 'owner' ? scope.ownerOrgId : p.orgId, extra);
    const known = new Set(topics.map((t) => t.topic));
    const links = new Map<string, boolean>();
    for (const t of topics) {
      const by = t.meta?.superseded_by;
      if (!by || known.has(by) || links.has(by) || by.startsWith('@')) continue;
      links.set(by, Number((await this.redis.hget(k.t(by), 'v')) ?? 0) > 0);
    }
    const tasks: ReviewTask[] = reviewTasks(
      topics,
      this.now(),
      (x) => known.has(x) || links.get(x) !== false,
    );
    const counts: Record<string, number> = {};
    for (const t of tasks) counts[t.kind] = (counts[t.kind] ?? 0) + 1;
    return { prefix, topics_checked: topics.length, truncated, counts, tasks };
  }

  async me(p: Principal) {
    const cfg = await this.cfgOf(p.orgId);
    const k = new OrgKeys(p.orgId);
    const [ops, bytes, capx] = await Promise.all([
      this.redis.get(k.opsMonth(monthId(this.now()))),
      this.redis.hget(k.mst, 'b'),
      this.redis.get(k.capx),
    ]);
    return {
      org: p.orgSlug,
      key: { id: p.keyId, type: p.actorType },
      billing: {
        mode: cfg.mode,
        status: cfg.st,
        cap_cents: cfg.cap ? Number(cfg.cap) : null,
        cap_reached: capx,
      },
      usage: { ops_month: Number(ops ?? 0), storage_bytes: Number(bytes ?? 0) },
    };
  }

  /** Utilitaire : périmètre d'énumération (validé) pour l'export. */
  scopeOf(p: Principal, pattern: string) {
    if (!parsePattern(pattern)) throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${pattern}'`);
    return this.freshScope(p, pattern);
  }
}
