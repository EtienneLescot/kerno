/**
 * Logique du control plane (SPEC §4.5). Chaque opération :
 *  1. ouvre une transaction sous le rôle `kerno_control` avec `SET LOCAL kerno.org_id` (RLS) ;
 *  2. vérifie l'appartenance et le rôle (non-membre → NOT_FOUND, rôle insuffisant → FORBIDDEN) ;
 *  3. écrit la modification, l'audit chaîné (dans chaque org concernée) et les lignes
 *     `valkey_sync_outbox` dans la même transaction ;
 *  4. applique l'outbox après le commit (bump `aclv`, éviction `kn:auth`, reflet `cfg`).
 */
import { createHash, randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { type OrgLookup, type Subject, scopeWithin } from '@kerno/acl';
import { type AuditRow, appendAudit, verifyAudit } from '@kerno/audit';
import {
  ALL,
  generateApiKey,
  hashSecret,
  isKernoError,
  isValidPattern,
  isValidTopicRef,
  KernoError,
  perms as P,
  parsePattern,
  SLUG_RE,
  UUID_RE,
} from '@kerno/core';
import { MODE_DEFAULTS, type pg, withOrg } from '@kerno/db';
import {
  applySync,
  enqueueSync,
  humanSubject,
  type KeyRow,
  keySubject,
  type Peppers,
  type PgAuthorizer,
  type SyncReq,
} from '@kerno/iam';
import type { Redis } from 'iovalkey';

export type Role = 'owner' | 'admin' | 'member';
const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };

export interface ControlOptions {
  pool: pg.Pool;
  redis: Redis;
  peppers: Peppers;
  /** Rôle applicatif (production : kerno_control). */
  role?: string;
  /** Autorisateur en lecture (rôle kerno_bus) pour explain et la validation des scopes. */
  iam: PgAuthorizer;
  clock?: () => Date;
  /** Résolveur DNS TXT injectable (tests). */
  resolveTxt?: (name: string) => Promise<string[][]>;
  /** Événements produit (mesure d'audience serveur), après validation de la transaction. */
  /**
   * Événements produit par espace ; `userId` (facultatif) : la personne à l'origine de l'action,
   * pseudonymisée par l'extension de mesure comme l'espace.
   */
  events?: (
    event: string,
    orgId: string,
    props?: Record<string, string | number | boolean>,
    userId?: string,
  ) => void;
}

interface Tx {
  c: pg.PoolClient;
  orgId: string;
  userId: string;
  role: Role;
  sync: SyncReq[];
  audit: Map<string, AuditRow[]>;
  now: Date;
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const b62 = (n: number) => Array.from(randomBytes(n), (b) => B62[b % 62]).join('');
const sha256 = (s: string) => createHash('sha256').update(s).digest();

/** Traduction des erreurs PostgreSQL en erreurs typées. */
export function pgError(e: unknown): never {
  if (isKernoError(e)) throw e;
  const code = (e as { code?: string }).code;
  const msg = (e as Error).message ?? String(e);
  if (code === '23505') throw new KernoError('ALREADY_EXISTS', 'resource already exists');
  if (code === '23503') throw new KernoError('INVALID_ARGUMENT', 'referenced resource does not exist');
  if (code === '23514' || code === '22P02' || code === '22023')
    throw new KernoError('INVALID_ARGUMENT', `constraint violated: ${msg}`);
  if (code === 'P0002') throw new KernoError('NOT_FOUND', 'not found');
  if (code === '42501') throw new KernoError('FORBIDDEN', 'permission denied');
  throw e;
}

export interface ScopeInput {
  pattern: string;
  perms: number | string[];
}

/** Contexte ajouté au journal d'audit d'une opération faite depuis un agent (outil MCP). */
export type AuditVia = { via?: 'mcp'; api_key_id?: string };

const toBits = (p: number | string[]) => (Array.isArray(p) ? P.fromNames(p) : p);

export class ControlService {
  readonly pool: pg.Pool;
  readonly redis: Redis;
  readonly iam: PgAuthorizer;
  private readonly clock: () => Date;
  private readonly txt: (name: string) => Promise<string[][]>;

  constructor(private readonly o: ControlOptions) {
    this.pool = o.pool;
    this.redis = o.redis;
    this.iam = o.iam;
    this.clock = o.clock ?? (() => new Date());
    this.txt = o.resolveTxt ?? resolveTxt;
  }

  /** Événement produit (PostHog, pseudonyme par org) ; sans effet si la mesure est désactivée. */
  emit(event: string, orgId: string, props: Record<string, string | number | boolean> = {}, userId?: string) {
    try {
      this.o.events?.(event, orgId, props, userId);
    } catch {
      // la mesure d'audience ne fait jamais échouer une action
    }
  }

  // -------------------------------------------------------------- transactions

  private async run<T>(
    orgId: string | null,
    userId: string,
    minRole: Role | null,
    fn: (t: Tx) => Promise<T>,
    opts: { allowNonMember?: boolean } = {},
  ): Promise<T> {
    let ids: number[] = [];
    const result = await withOrg(
      this.pool,
      orgId,
      async (c) => {
        let role: Role = 'member';
        if (orgId) {
          if (!UUID_RE.test(orgId)) throw new KernoError('NOT_FOUND', 'organization not found');
          const m = await c.query<{ role: Role }>(
            'SELECT role FROM auth.member WHERE organization_id = $1 AND user_id = $2',
            [orgId, userId],
          );
          const r = m.rows[0]?.role;
          if (!r && !opts.allowNonMember) throw new KernoError('NOT_FOUND', 'organization not found');
          if (r) role = r;
          if (minRole && (!r || RANK[r] < RANK[minRole]))
            throw new KernoError('FORBIDDEN', `requires role ${minRole}`);
        }
        const t: Tx = { c, orgId: orgId ?? '', userId, role, sync: [], audit: new Map(), now: this.clock() };
        let out: T;
        try {
          out = await fn(t);
        } catch (e) {
          pgError(e);
        }
        for (const [org, rows] of t.audit) {
          await c.query('SELECT set_config($1, $2, true)', ['kerno.org_id', org]);
          await appendAudit(c, org, rows);
        }
        if (orgId) await c.query('SELECT set_config($1, $2, true)', ['kerno.org_id', orgId]);
        ids = await enqueueSync(c, t.sync);
        return out!;
      },
      this.o.role,
    ).catch(pgError);
    if (ids.length) await applySync(this.redis, this.pool, { ids }).catch(() => 0);
    return result;
  }

  /**
   * Transaction d'org pour les extensions (facturation) : appartenance et rôle vérifiés, audit
   * chaîné et outbox Valkey appliqués comme pour les routes intégrées.
   */
  orgTx<T>(
    orgId: string,
    userId: string,
    minRole: Role,
    fn: (
      t: Tx,
      audit: (action: string, resource: string | null, details?: Record<string, unknown>) => void,
    ) => Promise<T>,
  ): Promise<T> {
    return this.run(orgId, userId, minRole, (t) => fn(t, (a, r, d) => this.audit(t, orgId, a, r, d)));
  }

  private audit(
    t: Tx,
    org: string,
    action: string,
    resource: string | null,
    details: Record<string, unknown> = {},
    actorOrg?: string,
  ) {
    const rows = t.audit.get(org) ?? [];
    rows.push({
      org_id: org,
      occurred_at: t.now,
      actor_type: 'user',
      actor_id: t.userId,
      actor_org_id: actorOrg ?? t.orgId ?? null,
      action,
      resource,
      topic_version: null,
      content_sha256: null,
      outcome: 'success',
      request_id: null,
      details,
    });
    t.audit.set(org, rows);
  }

  private bump(t: Tx, ...orgs: string[]) {
    for (const o of orgs) t.sync.push({ orgId: o, kind: 'aclv_bump' });
  }

  /** Droits effectifs du principal humain courant, pour la validation de scopes et de grants. */
  private async humanCheck(t: Tx, scope: { pattern: string; perms: number }) {
    const subject = await humanSubject(t.c, t.orgId, t.userId);
    if (!subject) return false;
    const { lookup } = await this.freshLookup(t.orgId, scope.pattern);
    return scopeWithin(subject, scope, lookup, t.now.getTime());
  }

  private async freshLookup(orgId: string, patternOrRef?: string): Promise<{ lookup: OrgLookup }> {
    const slug = patternOrRef?.startsWith('@') ? patternOrRef.slice(1, patternOrRef.indexOf('/')) : null;
    return { lookup: await this.iam.freshLookup(orgId, slug) };
  }

  // -------------------------------------------------------------------- orgs

  /**
   * Crée un espace. `terms_version` : version des conditions générales et du DPA acceptée par le
   * créateur (exigée par POST /api/cp/orgs) ; `customer_kind` : sa déclaration d'agir ou non pour les
   * besoins de son activité professionnelle (CGU, article 1).
   */
  async createOrg(
    userId: string,
    i: { name: string; slug: string; terms_version?: string; customer_kind?: 'consumer' | 'business' },
  ) {
    if (typeof i.slug !== 'string' || !SLUG_RE.test(i.slug))
      throw new KernoError('INVALID_ARGUMENT', 'invalid slug');
    if (typeof i.name !== 'string' || i.name.length < 1 || i.name.length > 120)
      throw new KernoError('INVALID_ARGUMENT', 'invalid name');
    const id = crypto.randomUUID();
    let ids: number[] = [];
    let firstOrg = false;
    await withOrg(
      this.pool,
      id,
      async (c) => {
        const u = await c.query('SELECT 1 FROM auth."user" WHERE id = $1', [userId]);
        if (!u.rowCount) throw new KernoError('UNAUTHENTICATED', 'unknown user');
        const ex = await c.query('SELECT 1 FROM auth.organization WHERE slug = $1', [i.slug]);
        if (ex.rowCount) throw new KernoError('ALREADY_EXISTS', `slug '${i.slug}' is already taken`);
        await c.query('INSERT INTO auth.organization (id, name, slug) VALUES ($1, $2, $3)', [
          id,
          i.name,
          i.slug,
        ]);
        await c.query("INSERT INTO auth.member (organization_id, user_id, role) VALUES ($1, $2, 'owner')", [
          id,
          userId,
        ]);
        firstOrg = !(
          await c.query(
            "SELECT 1 FROM auth.member WHERE user_id = $1 AND role = 'owner' AND organization_id <> $2",
            [userId, id],
          )
        ).rowCount;
        const accepted = i.terms_version ? this.clock() : null;
        const kind = i.terms_version ? (i.customer_kind ?? 'consumer') : null;
        await c.query(
          `INSERT INTO kerno.orgs (id, terms_version, terms_accepted_at, terms_accepted_by, customer_kind)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, i.terms_version ?? null, accepted, i.terms_version ? userId : null, kind],
        );
        const d = MODE_DEFAULTS.free;
        await c.query(
          `INSERT INTO kerno.billing_configs (org_id, mode, pricing_id, rps, burst, key_rps, key_burst, storage_ceiling_bytes,
             max_topic_bytes, max_entry_bytes, history_maxlen, max_claim_seconds, audit_retention_days, revision_retention_days)
           VALUES ($1, 'free', (SELECT id FROM kerno.pricing_catalog WHERE is_default AND currency = 'eur'),
             $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            id,
            d.rps,
            d.burst,
            d.key_rps,
            d.key_burst,
            d.storage_ceiling_bytes,
            d.max_topic_bytes,
            d.max_entry_bytes,
            d.history_maxlen,
            d.max_claim_seconds,
            d.audit_retention_days,
            d.revision_retention_days,
          ],
        );
        await appendAudit(c, id, [
          {
            org_id: id,
            occurred_at: this.clock(),
            actor_type: 'user',
            actor_id: userId,
            actor_org_id: id,
            action: 'org.create',
            resource: i.slug,
            topic_version: null,
            content_sha256: null,
            outcome: 'success',
            request_id: null,
            details: i.terms_version
              ? { mode: 'free', terms_version: i.terms_version, professional: kind === 'business' }
              : { mode: 'free' },
          },
        ]);
        ids = await enqueueSync(c, [{ orgId: id, kind: 'cfg_sync' }]);
      },
      this.o.role,
    ).catch(pgError);
    await applySync(this.redis, this.pool, { ids }).catch(() => 0);
    this.emit(
      'org_created',
      id,
      {
        mode: 'free',
        first: firstOrg,
        ...(i.terms_version ? { kind: i.customer_kind ?? 'consumer' } : {}),
      },
      userId,
    );
    return {
      id,
      slug: i.slug,
      name: i.name,
      mode: 'free' as const,
      customer_kind: i.terms_version ? (i.customer_kind ?? 'consumer') : null,
    };
  }

  async getOrg(userId: string, orgId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const r = await t.c.query(
        `SELECT a.id, a.name, a.slug::text AS slug, o.status, o.member_baseline_perms, o.allow_inbound_shares,
                o.allow_outbound_shares, o.require_cas, b.mode, o.customer_kind
           FROM auth.organization a JOIN kerno.orgs o ON o.id = a.id JOIN kerno.billing_configs b ON b.org_id = a.id
          WHERE a.id = $1`,
        [orgId],
      );
      return { ...r.rows[0], role: t.role };
    });
  }

  async listMyOrgs(userId: string) {
    const r = await this.pool.query(
      `SELECT a.id, a.name, a.slug::text AS slug, m.role FROM auth.member m JOIN auth.organization a ON a.id = m.organization_id
        WHERE m.user_id = $1 ORDER BY a.created_at`,
      [userId],
    );
    return r.rows;
  }

  async updateOrg(
    userId: string,
    orgId: string,
    i: {
      name?: string;
      member_baseline_perms?: number | string[];
      allow_inbound_shares?: boolean;
      allow_outbound_shares?: boolean;
      require_cas?: boolean;
    },
  ) {
    return this.run(orgId, userId, 'owner', async (t) => {
      // Nom affiché (auth.organization) : renommable ; l'identifiant (slug) reste immuable.
      let renamed = false;
      if (i.name !== undefined) {
        if (typeof i.name !== 'string' || i.name.trim().length < 1 || i.name.trim().length > 120)
          throw new KernoError('INVALID_ARGUMENT', 'invalid name');
        await t.c.query('UPDATE auth.organization SET name = $2 WHERE id = $1', [orgId, i.name.trim()]);
        renamed = true;
      }
      const sets: string[] = [];
      const vals: unknown[] = [orgId];
      const add = (col: string, v: unknown) => {
        vals.push(v);
        sets.push(`${col} = $${vals.length}`);
      };
      if (i.member_baseline_perms !== undefined) {
        const b = toBits(i.member_baseline_perms);
        if (!Number.isInteger(b) || b < 0 || b > 15)
          throw new KernoError('INVALID_ARGUMENT', 'member_baseline_perms must exclude admin');
        add('member_baseline_perms', b);
      }
      for (const k of ['allow_inbound_shares', 'allow_outbound_shares', 'require_cas'] as const) {
        if (i[k] !== undefined) {
          if (typeof i[k] !== 'boolean') throw new KernoError('INVALID_ARGUMENT', `${k} must be a boolean`);
          add(k, i[k]);
        }
      }
      if (!sets.length && !renamed) throw new KernoError('INVALID_ARGUMENT', 'nothing to update');
      if (sets.length) await t.c.query(`UPDATE kerno.orgs SET ${sets.join(', ')} WHERE id = $1`, vals);
      this.audit(t, orgId, 'org.update', null, { fields: Object.keys(i) });
      if (sets.length) {
        this.bump(t, orgId);
        t.sync.push({ orgId, kind: 'cfg_sync' });
      }
      return this.getOrgRow(t.c, orgId);
    });
  }

  private async getOrgRow(c: pg.PoolClient, orgId: string) {
    const r = await c.query(
      `SELECT o.id, a.name, o.status, o.member_baseline_perms, o.allow_inbound_shares, o.allow_outbound_shares, o.require_cas
         FROM kerno.orgs o JOIN auth.organization a ON a.id = o.id WHERE o.id = $1`,
      [orgId],
    );
    return r.rows[0];
  }

  /** Suppression différée (statut deleting, purge à J+30 par le worker, annulable). */
  async requestDeletion(userId: string, orgId: string, cancel = false) {
    return this.run(orgId, userId, 'owner', async (t) => {
      if (cancel)
        await t.c.query(
          "UPDATE kerno.orgs SET status = 'active', deletion_requested_at = NULL WHERE id = $1 AND status = 'deleting'",
          [orgId],
        );
      else
        await t.c.query(
          "UPDATE kerno.orgs SET status = 'deleting', deletion_requested_at = now() WHERE id = $1",
          [orgId],
        );
      // Un espace qui va disparaître ne partage plus rien : ses partages envoyés et reçus prennent fin
      // tout de suite (les partenaires voient « partage terminé »), et ne reviennent pas si la
      // suppression est annulée.
      const partners = cancel ? [] : await this.endAllShares(t);
      this.audit(t, orgId, cancel ? 'org.delete_cancel' : 'org.delete_request', null);
      this.bump(t, orgId, ...partners);
      t.sync.push({ orgId, kind: 'cfg_sync' });
      return { status: cancel ? 'active' : 'deleting' };
    });
  }

  // ----------------------------------------------------------------- membres

  async listMembers(userId: string, orgId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const r = await t.c.query(
        `SELECT m.user_id, u.email::text AS email, u.name, m.role, m.created_at FROM auth.member m
           JOIN auth."user" u ON u.id = m.user_id WHERE m.organization_id = $1 ORDER BY m.created_at`,
        [orgId],
      );
      return r.rows;
    });
  }

  /** Ajout direct d'un utilisateur existant (les invitations passent par Better Auth). */
  async addMember(userId: string, orgId: string, i: { user_id: string; role: Role }) {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (!['admin', 'member'].includes(i.role) && !(i.role === 'owner' && t.role === 'owner'))
        throw new KernoError('INVALID_ARGUMENT', 'invalid role');
      await t.c.query('INSERT INTO auth.member (organization_id, user_id, role) VALUES ($1, $2, $3)', [
        orgId,
        i.user_id,
        i.role,
      ]);
      this.audit(t, orgId, 'member.add', i.user_id, { role: i.role });
      this.bump(t, orgId);
      return { user_id: i.user_id, role: i.role };
    });
  }

  async setMemberRole(userId: string, orgId: string, memberId: string, role: Role) {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (!['owner', 'admin', 'member'].includes(role))
        throw new KernoError('INVALID_ARGUMENT', 'invalid role');
      const cur = await t.c.query<{ role: Role }>(
        'SELECT role FROM auth.member WHERE organization_id = $1 AND user_id = $2',
        [orgId, memberId],
      );
      const was = cur.rows[0]?.role;
      if (!was) throw new KernoError('NOT_FOUND', 'member not found');
      // Seul un owner peut nommer ou destituer un owner.
      if ((role === 'owner' || was === 'owner') && t.role !== 'owner')
        throw new KernoError('FORBIDDEN', 'requires role owner');
      await t.c.query('UPDATE auth.member SET role = $3 WHERE organization_id = $1 AND user_id = $2', [
        orgId,
        memberId,
        role,
      ]);
      this.audit(t, orgId, 'member.update', memberId, { from: was, to: role });
      this.bump(t, orgId);
      await this.evictUserKeys(t, memberId);
      return { user_id: memberId, role };
    });
  }

  async removeMember(userId: string, orgId: string, memberId: string) {
    return this.run(orgId, userId, memberId === userId ? 'member' : 'admin', async (t) => {
      const cur = await t.c.query<{ role: Role }>(
        'SELECT role FROM auth.member WHERE organization_id = $1 AND user_id = $2',
        [orgId, memberId],
      );
      const was = cur.rows[0]?.role;
      if (!was) throw new KernoError('NOT_FOUND', 'member not found');
      if (was === 'owner' && t.role !== 'owner') throw new KernoError('FORBIDDEN', 'requires role owner');
      await this.evictUserKeys(t, memberId);
      // Les clés du membre sont supprimées en cascade (FK api_keys → member), C-06.
      await t.c.query('DELETE FROM auth.member WHERE organization_id = $1 AND user_id = $2', [
        orgId,
        memberId,
      ]);
      await t.c.query(
        'DELETE FROM auth.team_member tm USING auth.team tt WHERE tt.id = tm.team_id AND tt.organization_id = $1 AND tm.user_id = $2',
        [orgId, memberId],
      );
      this.audit(t, orgId, 'member.remove', memberId, { role: was });
      this.bump(t, orgId);
      return { removed: true };
    });
  }

  private async evictUserKeys(t: Tx, user: string) {
    const k = await t.c.query<{ key_id: string }>(
      'SELECT key_id FROM kerno.api_keys WHERE org_id = $1 AND owner_user_id = $2',
      [t.orgId, user],
    );
    for (const r of k.rows)
      t.sync.push({ orgId: t.orgId, kind: 'auth_evict', payload: { key_id: r.key_id } });
  }

  // ------------------------------------------------------------------ équipes

  async listTeams(userId: string, orgId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const r = await t.c.query(
        `SELECT t.id, t.name, t.created_at, coalesce(array_agg(tm.user_id) FILTER (WHERE tm.user_id IS NOT NULL), '{}') AS members
           FROM auth.team t LEFT JOIN auth.team_member tm ON tm.team_id = t.id WHERE t.organization_id = $1
          GROUP BY t.id ORDER BY t.name`,
        [orgId],
      );
      return r.rows;
    });
  }

  async createTeam(userId: string, orgId: string, i: { name: string }) {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (typeof i.name !== 'string' || !i.name.length || i.name.length > 100)
        throw new KernoError('INVALID_ARGUMENT', 'invalid name');
      const r = await t.c.query<{ id: string }>(
        'INSERT INTO auth.team (name, organization_id) VALUES ($1, $2) RETURNING id',
        [i.name, orgId],
      );
      this.audit(t, orgId, 'team.create', r.rows[0]!.id, { name: i.name });
      return { id: r.rows[0]!.id, name: i.name };
    });
  }

  async deleteTeam(userId: string, orgId: string, teamId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query('DELETE FROM auth.team WHERE id = $1 AND organization_id = $2', [
        teamId,
        orgId,
      ]);
      if (!r.rowCount) throw new KernoError('NOT_FOUND', 'team not found');
      this.audit(t, orgId, 'team.delete', teamId);
      this.bump(t, orgId);
      return { deleted: true };
    });
  }

  async setTeamMember(userId: string, orgId: string, teamId: string, member: string, add: boolean) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const team = await t.c.query('SELECT 1 FROM auth.team WHERE id = $1 AND organization_id = $2', [
        teamId,
        orgId,
      ]);
      if (!team.rowCount) throw new KernoError('NOT_FOUND', 'team not found');
      if (add) {
        const m = await t.c.query('SELECT 1 FROM auth.member WHERE organization_id = $1 AND user_id = $2', [
          orgId,
          member,
        ]);
        if (!m.rowCount)
          throw new KernoError('INVALID_ARGUMENT', 'user is not a member of this organization');
        const key = createHash('sha256')
          .update(JSON.stringify([teamId, member]))
          .digest('base64url');
        await t.c.query(
          'INSERT INTO auth.team_member (team_id, user_id, membership_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [teamId, member, key],
        );
      } else
        await t.c.query('DELETE FROM auth.team_member WHERE team_id = $1 AND user_id = $2', [teamId, member]);
      await t.c.query(
        'UPDATE auth.team SET member_count = (SELECT count(*) FROM auth.team_member WHERE team_id = $1) WHERE id = $1',
        [teamId],
      );
      this.audit(t, orgId, add ? 'team.member_add' : 'team.member_remove', teamId, { user_id: member });
      this.bump(t, orgId);
      await this.evictUserKeys(t, member);
      return { team_id: teamId, user_id: member, member: add };
    });
  }

  // ------------------------------------------------------- comptes de service

  async listServiceAccounts(userId: string, orgId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query(
        'SELECT id, name, description, created_at, disabled_at FROM kerno.service_accounts WHERE org_id = $1 ORDER BY name',
        [orgId],
      );
      return r.rows;
    });
  }

  async createServiceAccount(userId: string, orgId: string, i: { name: string; description?: string }) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query<{ id: string }>(
        'INSERT INTO kerno.service_accounts (org_id, name, description, created_by) VALUES ($1, $2, $3, $4) RETURNING id',
        [orgId, i.name, i.description ?? null, userId],
      );
      this.audit(t, orgId, 'service_account.create', r.rows[0]!.id, { name: i.name });
      return { id: r.rows[0]!.id, name: i.name };
    });
  }

  async disableServiceAccount(userId: string, orgId: string, saId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query(
        'UPDATE kerno.service_accounts SET disabled_at = now() WHERE id = $1 AND org_id = $2 AND disabled_at IS NULL',
        [saId, orgId],
      );
      if (!r.rowCount) throw new KernoError('NOT_FOUND', 'service account not found');
      const k = await t.c.query<{ key_id: string }>(
        'SELECT key_id FROM kerno.api_keys WHERE owner_service_account_id = $1',
        [saId],
      );
      for (const x of k.rows) t.sync.push({ orgId, kind: 'auth_evict', payload: { key_id: x.key_id } });
      this.audit(t, orgId, 'service_account.disable', saId);
      this.bump(t, orgId);
      return { disabled: true };
    });
  }

  // ------------------------------------------------------------------ clés API

  async listApiKeys(userId: string, orgId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const r = await t.c.query(
        `SELECT k.id, k.key_id, k.name, k.environment, k.owner_user_id, k.owner_service_account_id, k.expires_at,
                -- Une écriture journalisée vaut usage : le voyant « Premier pas » s'allume même si
                -- l'écriture immédiate de last_used_at s'est perdue (instance serverless arrêtée).
                coalesce(k.last_used_at, (SELECT max(a.occurred_at) FROM kerno.audit_log a
                   WHERE a.org_id = k.org_id AND a.actor_type = 'api_key' AND a.actor_id = k.key_id
                     AND a.occurred_at >= k.created_at)) AS last_used_at,
                k.revoked_at, k.created_at, k.rotated_from,
                coalesce(json_agg(json_build_object('pattern', s.pattern, 'perms', s.perms)) FILTER (WHERE s.pattern IS NOT NULL), '[]') AS scopes
           FROM kerno.api_keys k LEFT JOIN kerno.api_key_scopes s ON s.api_key_id = k.id
          WHERE k.org_id = $1 AND ($2::boolean OR k.owner_user_id = $3)
          GROUP BY k.id ORDER BY k.created_at`,
        [orgId, RANK[t.role] >= RANK.admin, userId],
      );
      return r.rows.map((x) => ({
        ...x,
        scopes: (x.scopes as { pattern: string; perms: number }[]).map((s) => ({
          pattern: s.pattern,
          permissions: P.toNames(s.perms),
        })),
      }));
    });
  }

  private normalizeScopes(scopes: ScopeInput[]) {
    if (!Array.isArray(scopes) || !scopes.length || scopes.length > 100)
      throw new KernoError('INVALID_ARGUMENT', 'scopes must be a non-empty array (≤ 100)');
    return scopes.map((s) => {
      const perms = toBits(s.perms);
      if (!isValidPattern(s.pattern))
        throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${s.pattern}'`);
      if (!Number.isInteger(perms) || perms < 1 || perms > ALL)
        throw new KernoError('INVALID_ARGUMENT', 'invalid perms');
      return { pattern: s.pattern, perms };
    });
  }

  /**
   * Vérifie, sans rien écrire, qu'un utilisateur peut créer pour lui-même une clé de ces scopes
   * (consentement OAuth : l'erreur s'affiche avant l'émission du code d'autorisation).
   */
  async checkOwnKeyScopes(userId: string, orgId: string, scopes: ScopeInput[]) {
    return this.run(orgId, userId, 'member', async (t) => {
      const norm = this.normalizeScopes(scopes);
      if (RANK[t.role] < RANK.admin)
        for (const s of norm)
          if (!(await this.humanCheck(t, s)))
            throw new KernoError('FORBIDDEN', `scope '${s.pattern}' exceeds your permissions`, {
              pattern: s.pattern,
            });
      return true;
    });
  }

  async createApiKey(
    userId: string,
    orgId: string,
    i: {
      name: string;
      env?: 'live' | 'test';
      owner?: { user?: string; service_account?: string; org?: true };
      scopes: ScopeInput[];
      expires_at?: string | null;
      rate_limit?: { rps?: number; burst?: number };
    },
  ) {
    const created = await this.run(orgId, userId, 'member', async (t) => {
      const scopes = this.normalizeScopes(i.scopes);
      const env = i.env ?? 'live';
      if (env !== 'live' && env !== 'test') throw new KernoError('INVALID_ARGUMENT', 'invalid env');
      const owner = i.owner ?? { user: userId };
      const isAdmin = RANK[t.role] >= RANK.admin;
      let ownerUser: string | null = null;
      let ownerSa: string | null = null;
      if (owner.user) {
        if (owner.user !== userId && !isAdmin)
          throw new KernoError('FORBIDDEN', 'members can only create their own keys');
        ownerUser = owner.user;
        // Un member ne peut pas excéder ses propres droits (SPEC §4.5).
        if (!isAdmin)
          for (const s of scopes)
            if (!(await this.humanCheck(t, s)))
              throw new KernoError('FORBIDDEN', `scope '${s.pattern}' exceeds your permissions`, {
                pattern: s.pattern,
              });
      } else if (owner.service_account) {
        if (!isAdmin) throw new KernoError('FORBIDDEN', 'requires role admin');
        ownerSa = owner.service_account;
      } else if (owner.org) {
        // Clé d'org : exige admin sur chaque motif.
        if (!isAdmin)
          for (const s of scopes)
            if (!(await this.humanCheck(t, { pattern: s.pattern, perms: 16 })))
              throw new KernoError('FORBIDDEN', `admin permission required on '${s.pattern}'`);
      } else throw new KernoError('INVALID_ARGUMENT', 'invalid owner');
      const expires = i.expires_at ? new Date(i.expires_at) : null;
      if (expires && (Number.isNaN(expires.getTime()) || expires <= t.now))
        throw new KernoError('INVALID_ARGUMENT', 'expires_at must be in the future');
      return this.insertKey(t, {
        name: i.name,
        env,
        ownerUser,
        ownerSa,
        scopes,
        expires,
        rps: i.rate_limit?.rps ?? null,
        burst: i.rate_limit?.burst ?? null,
        rotatedFrom: null,
      });
    });
    this.emit('api_key_created', orgId, { environment: i.env ?? 'live' }, userId);
    return created;
  }

  private async insertKey(
    t: Tx,
    k: {
      name: string;
      env: 'live' | 'test';
      ownerUser: string | null;
      ownerSa: string | null;
      scopes: { pattern: string; perms: number }[];
      expires: Date | null;
      rps: number | null;
      burst: number | null;
      rotatedFrom: string | null;
    },
  ) {
    if (typeof k.name !== 'string' || k.name.length < 1 || k.name.length > 100)
      throw new KernoError('INVALID_ARGUMENT', 'invalid name');
    const g = generateApiKey(k.env);
    const pv = this.o.peppers.current;
    const hash = hashSecret(g.secret, this.o.peppers.byVersion[pv]!);
    const r = await t.c.query<{ id: string; created_at: Date }>(
      `INSERT INTO kerno.api_keys (org_id, key_id, environment, secret_hash, pepper_version, name, owner_user_id,
         owner_service_account_id, created_by, expires_at, rate_limit_rps, rate_limit_burst, rotated_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, created_at`,
      [
        t.orgId,
        g.keyId,
        k.env,
        hash,
        pv,
        k.name,
        k.ownerUser,
        k.ownerSa,
        t.userId,
        k.expires,
        k.rps,
        k.burst,
        k.rotatedFrom,
      ],
    );
    const id = r.rows[0]!.id;
    for (const s of k.scopes)
      await t.c.query('INSERT INTO kerno.api_key_scopes (api_key_id, pattern, perms) VALUES ($1, $2, $3)', [
        id,
        s.pattern,
        s.perms,
      ]);
    this.audit(t, t.orgId, 'apikey.create', g.keyId, {
      name: k.name,
      env: k.env,
      scopes: k.scopes,
      rotated_from: k.rotatedFrom,
    });
    return {
      id,
      key_id: g.keyId,
      name: k.name,
      /** Affichée une seule fois. */
      key: g.key,
      scopes: k.scopes.map((s) => ({ pattern: s.pattern, permissions: P.toNames(s.perms) })),
      expires_at: k.expires?.toISOString() ?? null,
    };
  }

  private async keyFor(t: Tx, id: string) {
    const r = await t.c.query<{
      id: string;
      key_id: string;
      owner_user_id: string | null;
      owner_service_account_id: string | null;
      revoked_at: Date | null;
      name: string;
      environment: 'live' | 'test';
      expires_at: Date | null;
      rate_limit_rps: number | null;
      rate_limit_burst: number | null;
    }>('SELECT * FROM kerno.api_keys WHERE org_id = $1 AND (id::text = $2 OR key_id = $2)', [t.orgId, id]);
    const k = r.rows[0];
    if (!k) throw new KernoError('NOT_FOUND', 'api key not found');
    if (k.owner_user_id !== t.userId && RANK[t.role] < RANK.admin)
      throw new KernoError('NOT_FOUND', 'api key not found');
    return k;
  }

  async revokeApiKey(userId: string, orgId: string, id: string, reason?: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const k = await this.keyFor(t, id);
      if (!k.revoked_at)
        await t.c.query(
          'UPDATE kerno.api_keys SET revoked_at = now(), revoked_by = $2, revoke_reason = $3 WHERE id = $1',
          [k.id, userId, reason ?? null],
        );
      t.sync.push({ orgId, kind: 'auth_evict', payload: { key_id: k.key_id } });
      this.audit(t, orgId, 'apikey.revoke', k.key_id, { reason: reason ?? null });
      this.bump(t, orgId);
      return { revoked: true, key_id: k.key_id };
    });
  }

  async rotateApiKey(userId: string, orgId: string, id: string, graceHours = 24) {
    return this.run(orgId, userId, 'member', async (t) => {
      if (!Number.isFinite(graceHours) || graceHours < 0 || graceHours > 168)
        throw new KernoError('INVALID_ARGUMENT', 'grace_hours must be between 0 and 168');
      const k = await this.keyFor(t, id);
      if (k.revoked_at) throw new KernoError('INVALID_ARGUMENT', 'key is revoked');
      const sc = await t.c.query<{ pattern: string; perms: number }>(
        'SELECT pattern, perms FROM kerno.api_key_scopes WHERE api_key_id = $1',
        [k.id],
      );
      const fresh = await this.insertKey(t, {
        name: k.name,
        env: k.environment,
        ownerUser: k.owner_user_id,
        ownerSa: k.owner_service_account_id,
        scopes: sc.rows,
        expires: k.expires_at,
        rps: k.rate_limit_rps,
        burst: k.rate_limit_burst,
        rotatedFrom: k.id,
      });
      const until = new Date(t.now.getTime() + graceHours * 3_600_000 + 1000);
      if (graceHours === 0)
        await t.c.query(
          "UPDATE kerno.api_keys SET revoked_at = now(), revoked_by = $2, revoke_reason = 'rotated' WHERE id = $1",
          [k.id, userId],
        );
      else
        await t.c.query(
          'UPDATE kerno.api_keys SET expires_at = LEAST(coalesce(expires_at, $2), $2) WHERE id = $1',
          [k.id, until],
        );
      t.sync.push({ orgId, kind: 'auth_evict', payload: { key_id: k.key_id } });
      this.audit(t, orgId, 'apikey.rotate', k.key_id, { new_key_id: fresh.key_id, grace_hours: graceHours });
      this.bump(t, orgId);
      return {
        ...fresh,
        previous_key_expires_at: graceHours === 0 ? t.now.toISOString() : until.toISOString(),
      };
    });
  }

  // -------------------------------------------------------------------- grants

  async listGrants(userId: string, orgId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const r = await t.c.query(
        `SELECT id, pattern, effect, perms, grantee_type, grantee_role, grantee_team_id, grantee_user_id,
                grantee_service_account_id, grantee_api_key_id, expires_at, created_at
           FROM kerno.grants WHERE org_id = $1 AND revoked_at IS NULL AND grantee_type <> 'share' ORDER BY created_at`,
        [orgId],
      );
      return r.rows.map((g) => ({ ...g, permissions: P.toNames(g.perms) }));
    });
  }

  async createGrant(
    userId: string,
    orgId: string,
    i: {
      pattern: string;
      effect?: 'allow' | 'deny';
      perms: number | string[];
      grantee: { type: string; id?: string; role?: string };
      expires_at?: string | null;
    },
  ) {
    return this.run(orgId, userId, 'member', async (t) => {
      const perms = toBits(i.perms);
      if (!isValidPattern(i.pattern))
        throw new KernoError('INVALID_ARGUMENT', `invalid pattern '${i.pattern}'`);
      if (!Number.isInteger(perms) || perms < 1 || perms > ALL)
        throw new KernoError('INVALID_ARGUMENT', 'invalid perms');
      const effect = i.effect ?? 'allow';
      if (effect !== 'allow' && effect !== 'deny') throw new KernoError('INVALID_ARGUMENT', 'invalid effect');
      // admin de l'org, ou `admin` sur le motif (SPEC §4.5)
      if (RANK[t.role] < RANK.admin && !(await this.humanCheck(t, { pattern: i.pattern, perms: 16 })))
        throw new KernoError('FORBIDDEN', `admin permission required on '${i.pattern}'`);
      const cols: Record<string, string> = {
        member_role: 'grantee_role',
        team: 'grantee_team_id',
        user: 'grantee_user_id',
        service_account: 'grantee_service_account_id',
        api_key: 'grantee_api_key_id',
      };
      const col = cols[i.grantee?.type];
      if (!col)
        throw new KernoError(
          'INVALID_ARGUMENT',
          'invalid grantee type (share grants are managed through shares)',
        );
      const val = i.grantee.type === 'member_role' ? i.grantee.role : i.grantee.id;
      if (!val) throw new KernoError('INVALID_ARGUMENT', 'grantee id or role required');
      const exp = i.expires_at ? new Date(i.expires_at) : null;
      const r = await t.c.query<{ id: string }>(
        `INSERT INTO kerno.grants (org_id, pattern, effect, perms, grantee_type, ${col}, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [orgId, i.pattern, effect, perms, i.grantee.type, val, exp, userId],
      );
      this.audit(t, orgId, 'grant.create', r.rows[0]!.id, {
        pattern: i.pattern,
        effect,
        perms,
        grantee: i.grantee,
      });
      this.bump(t, orgId);
      return {
        id: r.rows[0]!.id,
        pattern: i.pattern,
        effect,
        permissions: P.toNames(perms),
        grantee: i.grantee,
      };
    });
  }

  async revokeGrant(userId: string, orgId: string, grantId: string) {
    return this.run(orgId, userId, 'member', async (t) => {
      const g = await t.c.query<{ pattern: string; grantee_type: string }>(
        'SELECT pattern, grantee_type FROM kerno.grants WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL',
        [grantId, orgId],
      );
      const row = g.rows[0];
      if (!row || row.grantee_type === 'share') throw new KernoError('NOT_FOUND', 'grant not found');
      if (RANK[t.role] < RANK.admin && !(await this.humanCheck(t, { pattern: row.pattern, perms: 16 })))
        throw new KernoError('FORBIDDEN', `admin permission required on '${row.pattern}'`);
      await t.c.query('UPDATE kerno.grants SET revoked_at = now(), revoked_by = $2 WHERE id = $1', [
        grantId,
        userId,
      ]);
      this.audit(t, orgId, 'grant.revoke', grantId);
      this.bump(t, orgId);
      return { revoked: true };
    });
  }

  // -------------------------------------------------------------------- shares

  private shareScopes(
    scopes: (ScopeInput & { effect?: 'allow' | 'deny'; ops_billed_to?: 'owner' | 'consumer' })[],
  ) {
    if (!Array.isArray(scopes) || !scopes.length) throw new KernoError('INVALID_ARGUMENT', 'scopes required');
    const parsed = scopes.map((s) => {
      const perms = toBits(s.perms);
      const effect = s.effect ?? 'allow';
      if (!isValidPattern(s.pattern) || s.pattern.startsWith('@'))
        throw new KernoError(
          'INVALID_ARGUMENT',
          `share patterns must be paths of your organization ('${s.pattern}')`,
        );
      if (!Number.isInteger(perms) || perms < 1 || perms > 15)
        throw new KernoError('INVALID_ARGUMENT', 'share permissions cannot include admin');
      if (effect !== 'allow' && effect !== 'deny') throw new KernoError('INVALID_ARGUMENT', 'invalid effect');
      const billed = effect === 'allow' ? (s.ops_billed_to ?? 'consumer') : null;
      if (billed !== null && billed !== 'owner' && billed !== 'consumer')
        throw new KernoError('INVALID_ARGUMENT', 'invalid ops_billed_to');
      return { pattern: s.pattern, perms, effect, billed };
    });
    // Un seul grant par (motif, effet) : les doublons sont fusionnés (OU des permissions ;
    // imputation 'consumer' si elles divergent, la règle la plus favorable au propriétaire).
    const merged = new Map<string, (typeof parsed)[number]>();
    for (const x of parsed) {
      const k = `${x.pattern}|${x.effect}`;
      const prev = merged.get(k);
      if (!prev) merged.set(k, { ...x });
      else {
        prev.perms |= x.perms;
        if (prev.billed !== x.billed) prev.billed = 'consumer';
      }
    }
    return [...merged.values()];
  }

  private async insertShareGrants(t: Tx, shareId: string, scopes: ReturnType<ControlService['shareScopes']>) {
    for (const s of scopes)
      await t.c.query(
        `INSERT INTO kerno.grants (org_id, pattern, effect, perms, grantee_type, grantee_share_id, ops_billed_to, created_by)
         VALUES ($1, $2, $3, $4, 'share', $5, $6, $7)`,
        [t.orgId, s.pattern, s.effect, s.perms, shareId, s.billed, t.userId],
      );
  }

  async createShare(
    userId: string,
    orgId: string,
    i: {
      target: { org_slug?: string; domain?: string; token?: boolean };
      label: string;
      message?: string;
      scopes: (ScopeInput & { effect?: 'allow' | 'deny'; ops_billed_to?: 'owner' | 'consumer' })[];
      invite_expires_in?: number;
      access_expires_at?: string | null;
      /** Partage par lien adressé à une personne (memory_share) : adresse affichée dans la liste. */
      invite_email?: string;
    },
    via: AuditVia = {},
  ) {
    return this.run(orgId, userId, 'admin', async (t) => {
      await this.assertCanShare(t);
      const scopes = this.shareScopes(i.scopes);
      if (i.invite_email !== undefined && !i.target?.token)
        throw new KernoError('INVALID_ARGUMENT', 'invite_email requires a link share');
      const inviteExp = new Date(t.now.getTime() + 1000 * (i.invite_expires_in ?? 7 * 86400));
      const accessExp = i.access_expires_at ? new Date(i.access_expires_at) : null;
      let kind: 'org' | 'domain' | 'token';
      let grantee: string | null = null;
      let domain: string | null = null;
      let token: string | null = null;
      if (i.target?.org_slug) {
        kind = 'org';
        const r = await t.c.query<{ id: string }>('SELECT id FROM auth.organization WHERE slug = $1', [
          i.target.org_slug,
        ]);
        grantee = r.rows[0]?.id ?? null;
        if (!grantee || grantee === orgId) throw new KernoError('NOT_FOUND', 'organization not found');
      } else if (i.target?.domain) {
        kind = 'domain';
        domain = i.target.domain.toLowerCase();
      } else if (i.target?.token) {
        kind = 'token';
        token = `mbs_${b62(43)}`;
      } else
        throw new KernoError('INVALID_ARGUMENT', 'target required: {org_slug} | {domain} | {token: true}');
      const r = await t.c.query<{ id: string }>(
        `INSERT INTO kerno.shares (grantor_org_id, grantee_org_id, target_kind, target_domain, token_hash, label, message,
           invite_expires_at, access_expires_at, created_by, invite_email)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [
          orgId,
          grantee,
          kind,
          domain,
          token ? sha256(token) : null,
          i.label,
          i.message ?? null,
          inviteExp,
          accessExp,
          userId,
          i.invite_email ?? null,
        ],
      );
      const id = r.rows[0]!.id;
      await this.insertShareGrants(t, id, scopes);
      this.audit(t, orgId, 'share.create', id, {
        ...via,
        target_kind: kind,
        label: i.label,
        ...(i.invite_email ? { invite_email: i.invite_email } : {}),
        scopes: scopes.map((s) => ({
          pattern: s.pattern,
          perms: s.perms,
          effect: s.effect,
          ops_billed_to: s.billed,
        })),
      });
      this.bump(t, orgId);
      this.emit('share_created', orgId, {
        target: kind,
        via: via.via ?? 'console',
        by_email: i.invite_email !== undefined,
      });
      return {
        id,
        status: 'pending',
        target_kind: kind,
        invite_expires_at: inviteExp.toISOString(),
        ...(token ? { token } : {}),
      };
    });
  }

  async listShares(userId: string, orgId: string, direction: 'outbound' | 'inbound') {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (direction === 'outbound') {
        const r = await t.c.query(
          `SELECT s.id, s.grantee_org_id, s.target_kind, s.target_domain::text AS target_domain, s.invite_email::text AS invite_email, s.status, s.label,
                  s.invite_expires_at, s.access_expires_at, s.created_at, s.accepted_at, s.ended_at,
                  coalesce(json_agg(json_build_object('pattern', g.pattern, 'perms', g.perms, 'effect', g.effect, 'ops_billed_to', g.ops_billed_to))
                           FILTER (WHERE g.id IS NOT NULL), '[]') AS scopes
             FROM kerno.shares s LEFT JOIN kerno.grants g ON g.grantee_share_id = s.id AND g.revoked_at IS NULL
            WHERE s.grantor_org_id = $1 GROUP BY s.id ORDER BY s.created_at`,
          [orgId],
        );
        return Promise.all(
          r.rows.map(async (x) => ({
            ...x,
            grantee: x.grantee_org_id ? await this.orgPublic(t, x.grantee_org_id) : null,
          })),
        );
      }
      const active = await t.c.query(
        `SELECT s.id, s.grantor_org_id, s.target_kind, s.status, s.label, s.message, s.access_expires_at, s.accepted_at,
                coalesce(json_agg(json_build_object('pattern', g.pattern, 'perms', g.perms, 'effect', g.effect, 'ops_billed_to', g.ops_billed_to))
                         FILTER (WHERE g.id IS NOT NULL), '[]') AS scopes
           FROM kerno.shares s LEFT JOIN kerno.grants g ON g.grantee_share_id = s.id AND g.revoked_at IS NULL
          WHERE s.grantee_org_id = $1 AND s.status = 'active' GROUP BY s.id ORDER BY s.accepted_at`,
        [orgId],
      );
      const pending = await t.c.query('SELECT * FROM kerno.shares_pending_for_current_org()');
      const withOrg = async (x: { grantor_org_id: string }) => ({
        ...x,
        grantor: await this.orgPublic(t, x.grantor_org_id),
      });
      return [
        ...(await Promise.all(active.rows.map(withOrg))),
        ...(await Promise.all(
          pending.rows.map(async (x) => ({
            ...(await withOrg(x)),
            // Ce que l'invitation ouvrira, pour que l'org invitée décide en connaissance de cause.
            scopes: (await t.c.query('SELECT * FROM kerno.pending_share_scopes($1)', [x.id])).rows,
            status: 'pending',
          })),
        )),
      ];
    });
  }

  /**
   * Dossiers existants de l'espace (un et deux niveaux, chemins seulement), pour choisir le dossier
   * à partager dans une liste plutôt que de le taper. Réservé aux administrateurs, comme les partages.
   */
  async listFolders(userId: string, orgId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query<{ folder: string; topics: number }>(
        `SELECT f.folder, count(*)::int AS topics
           FROM kerno.topics tp
          CROSS JOIN LATERAL (VALUES (split_part(tp.path, '/', 1)),
                                     (CASE WHEN tp.path ~ '^[^/]+/[^/]+/' THEN substring(tp.path from '^[^/]+/[^/]+') END)) AS f(folder)
          WHERE tp.org_id = $1 AND f.folder IS NOT NULL AND tp.path LIKE f.folder || '/%'
          GROUP BY f.folder ORDER BY f.folder LIMIT 200`,
        [orgId],
      );
      return r.rows;
    });
  }

  private async orgPublic(t: Tx, id: string) {
    const r = await t.c.query<{ id: string; slug: string; name: string }>(
      'SELECT * FROM kerno.org_public($1)',
      [id],
    );
    return r.rows[0] ? { slug: r.rows[0].slug, name: r.rows[0].name } : null;
  }

  async acceptShare(userId: string, orgId: string, i: { share_id?: string; token?: string }) {
    return this.run(orgId, userId, 'admin', async (t) => {
      await this.assertCanShare(t);
      let id = i.share_id ?? null;
      let hash: Buffer | null = null;
      if (i.token) {
        if (typeof i.token !== 'string' || !/^mbs_[0-9A-Za-z]{43}$/.test(i.token))
          throw new KernoError('NOT_FOUND', 'share not found');
        hash = sha256(i.token);
        const r = await t.c.query<{ id: string }>('SELECT id FROM kerno.share_by_token($1)', [hash]);
        id = r.rows[0]?.id ?? null;
      }
      if (!id || !UUID_RE.test(id)) throw new KernoError('NOT_FOUND', 'share not found');
      let grantor: string;
      try {
        await t.c.query('SAVEPOINT acc');
        const r = await t.c.query<{ g: string }>('SELECT kerno.accept_share($1, $2, $3) AS g', [
          id,
          hash,
          userId,
        ]);
        grantor = r.rows[0]!.g;
      } catch (e) {
        await t.c.query('ROLLBACK TO SAVEPOINT acc');
        if ((e as { code?: string }).code === 'P0002')
          throw new KernoError('NOT_FOUND', 'share not found or not acceptable');
        throw e;
      }
      this.audit(t, orgId, 'share.accept', id, { grantor_org_id: grantor });
      this.audit(t, grantor, 'share.accept', id, { grantee_org_id: orgId }, orgId);
      this.bump(t, orgId, grantor);
      // Mesure de la boucle d'invitation : lien accepté, et compte ouvert pour l'occasion (moins de 24 h).
      const info = await t.c.query<{ fresh: boolean; target_kind: string; by_email: boolean }>(
        `SELECT (SELECT created_at > now() - interval '1 day' FROM auth."user" WHERE id = $1) AS fresh,
                s.target_kind::text AS target_kind, s.invite_email IS NOT NULL AS by_email
           FROM kerno.shares s WHERE s.id = $2`,
        [userId, id],
      );
      const x = info.rows[0];
      if (x) {
        const props = { type: 'share', target: x.target_kind, by_email: x.by_email, new_user: !!x.fresh };
        this.emit('invitation_accepted', grantor, props);
        if (x.fresh) this.emit('signup_from_invitation', orgId, { type: 'share', by_email: x.by_email });
      }
      return { id, status: 'active' };
    });
  }

  /**
   * Aperçu d'un lien de partage encore acceptable, sans connexion : qui partage (nom, espace), quels
   * chemins, quel accès, quelles échéances, son mot. Jamais de contenu. NOT_FOUND sinon (lien inconnu,
   * déjà utilisé, retiré ou expiré), sans distinguer les cas.
   */
  async shareInvitePreview(token: unknown) {
    if (typeof token !== 'string' || !/^mbs_[0-9A-Za-z]{43}$/.test(token))
      throw new KernoError('NOT_FOUND', 'share not found');
    const r = await withOrg(
      this.pool,
      null,
      (c) =>
        c.query<{
          sender: string | null;
          org_name: string;
          org_slug: string;
          label: string;
          message: string | null;
          invite_expires_at: Date;
          access_expires_at: Date | null;
          patterns: string[];
          perms: number[];
        }>('SELECT * FROM kerno.share_invite_preview($1)', [sha256(token)]),
      this.o.role,
    );
    const x = r.rows[0];
    if (!x) throw new KernoError('NOT_FOUND', 'share not found or no longer valid');
    const set = new Set(x.patterns);
    const paths = x.patterns.filter((p) => !(set.has(`${p}/*`) && !p.endsWith('/*')));
    const bits = [...new Set(x.perms)];
    const access =
      bits.length !== 1
        ? 'custom'
        : bits[0] === P.fromNames(['read'])
          ? 'read'
          : bits[0] === P.fromNames(['read', 'append'])
            ? 'append'
            : bits[0] === P.fromNames(['read', 'append', 'write'])
              ? 'write'
              : 'custom';
    return {
      from: x.sender ?? x.org_name,
      org: { name: x.org_name, slug: x.org_slug },
      label: x.label,
      message: x.message,
      paths,
      access,
      invite_expires_at: new Date(x.invite_expires_at).toISOString(),
      access_expires_at: x.access_expires_at ? new Date(x.access_expires_at).toISOString() : null,
    };
  }

  async declineShare(userId: string, orgId: string, shareId: string, via: AuditVia = {}) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const grantor = await this.endAsGrantee(t, shareId, true);
      this.audit(t, orgId, 'share.decline', shareId, via);
      this.audit(t, grantor, 'share.decline', shareId, {}, orgId);
      this.bump(t, orgId, grantor);
      return { id: shareId, status: 'declined' };
    });
  }

  /** Met fin à tous les partages en cours de l'org (envoyés et reçus) ; rend les orgs partenaires. */
  private async endAllShares(t: Tx) {
    const partners = new Set<string>();
    const out = await t.c.query<{ id: string; grantee_org_id: string | null }>(
      `UPDATE kerno.shares SET status = 'revoked', ended_by = $2, ended_by_org_id = $1, ended_at = now()
        WHERE grantor_org_id = $1 AND status IN ('pending', 'active') RETURNING id, grantee_org_id`,
      [t.orgId, t.userId],
    );
    for (const x of out.rows) {
      this.audit(t, t.orgId, 'share.revoke', x.id);
      if (x.grantee_org_id) {
        this.audit(t, x.grantee_org_id, 'share.revoke', x.id, {}, t.orgId);
        partners.add(x.grantee_org_id);
      }
    }
    const inbound = await t.c.query<{ id: string }>(
      "SELECT id FROM kerno.shares WHERE grantee_org_id = $1 AND status = 'active'",
      [t.orgId],
    );
    for (const x of inbound.rows) {
      const grantor = await this.endAsGrantee(t, x.id, false);
      this.audit(t, t.orgId, 'share.terminate', x.id);
      this.audit(t, grantor, 'share.terminate', x.id, {}, t.orgId);
      partners.add(grantor);
    }
    return [...partners];
  }

  /** Un espace en suppression programmée ne crée ni n'accepte de partage. */
  private async assertCanShare(t: Tx) {
    const r = await t.c.query<{ status: string }>(
      'SELECT status::text AS status FROM kerno.orgs WHERE id = $1',
      [t.orgId],
    );
    const st = r.rows[0]?.status;
    if (st === 'deleting' || st === 'suspended')
      throw new KernoError(
        'ORG_SUSPENDED',
        st === 'deleting'
          ? 'this workspace is scheduled for deletion: it can no longer share or accept shares'
          : 'this workspace is suspended: it can no longer share or accept shares',
      );
  }

  private async endAsGrantee(t: Tx, shareId: string, decline: boolean) {
    if (!UUID_RE.test(shareId)) throw new KernoError('NOT_FOUND', 'share not found');
    try {
      await t.c.query('SAVEPOINT endg');
      const r = await t.c.query<{ g: string }>('SELECT kerno.end_share_as_grantee($1, $2, $3) AS g', [
        shareId,
        t.userId,
        decline,
      ]);
      return r.rows[0]!.g;
    } catch (e) {
      await t.c.query('ROLLBACK TO SAVEPOINT endg');
      if ((e as { code?: string }).code === 'P0002') throw new KernoError('NOT_FOUND', 'share not found');
      throw e;
    }
  }

  /** Révocation (émettrice) ou résiliation (réceptrice), effet immédiat. */
  async endShare(userId: string, orgId: string, shareId: string, via: AuditVia = {}) {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (!UUID_RE.test(shareId)) throw new KernoError('NOT_FOUND', 'share not found');
      const s = await t.c.query<{ grantor_org_id: string; grantee_org_id: string | null; status: string }>(
        'SELECT grantor_org_id, grantee_org_id, status FROM kerno.shares WHERE id = $1',
        [shareId],
      );
      const row = s.rows[0];
      if (!row) throw new KernoError('NOT_FOUND', 'share not found');
      if (row.grantor_org_id === orgId) {
        if (!['pending', 'active'].includes(row.status)) throw new KernoError('NOT_FOUND', 'share not found');
        await t.c.query(
          "UPDATE kerno.shares SET status = 'revoked', ended_by = $2, ended_by_org_id = $3, ended_at = now() WHERE id = $1",
          [shareId, userId, orgId],
        );
        this.audit(t, orgId, 'share.revoke', shareId, via);
        if (row.grantee_org_id) this.audit(t, row.grantee_org_id, 'share.revoke', shareId, {}, orgId);
        this.bump(t, orgId, ...(row.grantee_org_id ? [row.grantee_org_id] : []));
      } else {
        const grantor = await this.endAsGrantee(t, shareId, false);
        this.audit(t, orgId, 'share.terminate', shareId, via);
        this.audit(t, grantor, 'share.terminate', shareId, {}, orgId);
        this.bump(t, orgId, grantor);
      }
      return { id: shareId, status: 'revoked' };
    });
  }

  async setShareScopes(
    userId: string,
    orgId: string,
    shareId: string,
    scopesIn: Parameters<ControlService['shareScopes']>[0],
    via: AuditVia = {},
  ) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const scopes = this.shareScopes(scopesIn);
      const s = await t.c.query<{ grantee_org_id: string | null; status: string }>(
        'SELECT grantee_org_id, status FROM kerno.shares WHERE id = $1 AND grantor_org_id = $2',
        [shareId, orgId],
      );
      const row = s.rows[0];
      if (!row || !['pending', 'active'].includes(row.status))
        throw new KernoError('NOT_FOUND', 'share not found');
      await t.c.query(
        'UPDATE kerno.grants SET revoked_at = now(), revoked_by = $2 WHERE grantee_share_id = $1 AND revoked_at IS NULL',
        [shareId, userId],
      );
      await this.insertShareGrants(t, shareId, scopes);
      this.audit(t, orgId, 'share.scopes', shareId, {
        ...via,
        scopes: scopes.map((x) => ({
          pattern: x.pattern,
          perms: x.perms,
          effect: x.effect,
          ops_billed_to: x.billed,
        })),
      });
      this.bump(t, orgId, ...(row.grantee_org_id ? [row.grantee_org_id] : []));
      return { id: shareId, scopes: scopes.length };
    });
  }

  // ------------------------------------------------- partages depuis un agent (MCP)

  /**
   * Propriétaire humain d'une clé active de l'org (connecteur OAuth ou clé personnelle) : les outils
   * de partage agissent en son nom, avec ses droits de console. Une clé de compte de service ne
   * partage pas (aucune personne derrière pour confirmer).
   */
  async agentKeyOwner(orgId: string, keyId: string): Promise<string> {
    if (!UUID_RE.test(orgId) || !/^[a-z2-7]{16}$/.test(keyId))
      throw new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    const r = await withOrg(
      this.pool,
      orgId,
      (c) =>
        c.query<{ owner_user_id: string | null }>(
          `SELECT owner_user_id FROM kerno.api_keys
            WHERE org_id = $1 AND key_id = $2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
          [orgId, keyId],
        ),
      this.o.role,
    );
    const row = r.rows[0];
    if (!row) throw new KernoError('UNAUTHENTICATED', 'invalid or revoked API key');
    if (!row.owner_user_id)
      throw new KernoError(
        'FORBIDDEN',
        'sharing from an agent requires a connection made by a person (connector or personal key), not a service account key',
      );
    return row.owner_user_id;
  }

  /** Qui partage (pour l'invitation) et garde-fous anti-abus des partages créés depuis un agent. */
  async agentShareContext(orgId: string, userId: string, limits: { perDay: number; emailsPerDay: number }) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const who = await t.c.query<{ name: string | null; email: string; org_name: string; slug: string }>(
        `SELECT u.name, u.email::text AS email, o.name AS org_name, o.slug::text AS slug
           FROM auth."user" u, auth.organization o WHERE u.id = $1 AND o.id = $2`,
        [userId, orgId],
      );
      const n = await t.c.query<{ total: string; emails: string }>(
        `SELECT count(*) AS total, count(invite_email) AS emails FROM kerno.shares
          WHERE grantor_org_id = $1 AND created_at > now() - interval '1 day'`,
        [orgId],
      );
      const w = who.rows[0]!;
      return {
        userName: w.name || w.email,
        orgName: w.org_name,
        orgSlug: w.slug,
        sharesToday: Number(n.rows[0]?.total ?? 0),
        emailsToday: Number(n.rows[0]?.emails ?? 0),
        limits,
      };
    });
  }

  // ------------------------------------------------------------------- domaines

  async addDomain(userId: string, orgId: string, domain: string) {
    return this.run(orgId, userId, 'owner', async (t) => {
      const d = String(domain ?? '').toLowerCase();
      const token = `kerno-verify=${b62(32)}`;
      await t.c.query(
        'INSERT INTO kerno.org_domains (org_id, domain, verification_token) VALUES ($1, $2, $3)',
        [orgId, d, token],
      );
      this.audit(t, orgId, 'domain.add', d);
      return { domain: d, txt_name: `_kerno-verify.${d}`, txt_value: token, verified: false };
    });
  }

  async verifyDomain(userId: string, orgId: string, domain: string) {
    return this.run(orgId, userId, 'owner', async (t) => {
      const d = String(domain ?? '').toLowerCase();
      const r = await t.c.query<{ verification_token: string; verified_at: Date | null }>(
        'SELECT verification_token, verified_at FROM kerno.org_domains WHERE org_id = $1 AND domain = $2',
        [orgId, d],
      );
      const row = r.rows[0];
      if (!row) throw new KernoError('NOT_FOUND', 'domain not found');
      if (row.verified_at) return { domain: d, verified: true };
      let records: string[][] = [];
      try {
        records = await this.txt(`_kerno-verify.${d}`);
      } catch {
        records = [];
      }
      const ok = records.some((rec) => rec.join('') === row.verification_token);
      if (!ok)
        throw new KernoError('INVALID_ARGUMENT', 'TXT record not found or does not match', {
          txt_name: `_kerno-verify.${d}`,
        });
      await t.c.query('UPDATE kerno.org_domains SET verified_at = now() WHERE org_id = $1 AND domain = $2', [
        orgId,
        d,
      ]);
      this.audit(t, orgId, 'domain.verify', d);
      return { domain: d, verified: true };
    });
  }

  async listDomains(userId: string, orgId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const r = await t.c.query(
        'SELECT domain::text AS domain, verification_token, verified_at, created_at FROM kerno.org_domains WHERE org_id = $1',
        [orgId],
      );
      return r.rows;
    });
  }

  // -------------------------------------------------------------------- explain

  async explain(
    userId: string,
    orgId: string,
    i: { principal: { user_id?: string; api_key_id?: string }; topic: string },
  ) {
    return this.run(orgId, userId, 'admin', async (t) => {
      if (!isValidTopicRef(i.topic)) throw new KernoError('INVALID_ARGUMENT', `invalid topic '${i.topic}'`);
      let subject: Subject | null = null;
      if (i.principal?.user_id) subject = await humanSubject(t.c, orgId, i.principal.user_id);
      else if (i.principal?.api_key_id) {
        const r = await t.c.query<KeyRow>(
          `SELECT k.*, a.slug::text AS slug, sa.disabled_at AS sa_disabled, m.role AS member_role
             FROM kerno.api_keys k JOIN auth.organization a ON a.id = k.org_id
             LEFT JOIN kerno.service_accounts sa ON sa.id = k.owner_service_account_id
             LEFT JOIN auth.member m ON m.organization_id = k.org_id AND m.user_id = k.owner_user_id
            WHERE k.org_id = $1 AND (k.id::text = $2 OR k.key_id = $2)`,
          [orgId, i.principal.api_key_id],
        );
        if (r.rows[0]) subject = await keySubject(t.c, r.rows[0]);
      }
      if (!subject) throw new KernoError('NOT_FOUND', 'principal not found');
      await this.freshLookup(orgId, i.topic);
      const d = await this.iam.explain(subject, i.topic);
      return {
        topic: i.topic,
        permissions: P.toNames(d.perms),
        perms: d.perms,
        visible: d.visible,
        external: d.external,
        trace: d.trace ?? [],
      };
    });
  }

  // ---------------------------------------------------------------------- audit

  async auditList(
    userId: string,
    orgId: string,
    q: {
      from?: string;
      to?: string;
      action?: string;
      actor?: string;
      resource?: string;
      cursor?: string;
      limit?: number;
    },
  ) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const where = ['org_id = $1'];
      const vals: unknown[] = [orgId];
      const add = (sql: string, v: unknown) => {
        vals.push(v);
        where.push(sql.replace('?', `$${vals.length}`));
      };
      if (q.from) add('occurred_at >= ?', new Date(q.from));
      if (q.to) add('occurred_at < ?', new Date(q.to));
      if (q.action) add('action = ?', q.action);
      if (q.actor) add('actor_id = ?', q.actor);
      if (q.resource) add('resource = ?', q.resource);
      if (q.cursor) {
        const [at, seq] = Buffer.from(q.cursor, 'base64url').toString().split('|');
        vals.push(new Date(at!), Number(seq));
        where.push(`(occurred_at, seq) < ($${vals.length - 1}, $${vals.length})`);
      }
      const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
      const r = await t.c.query(
        `SELECT seq, occurred_at, actor_type, actor_id, actor_org_id, action, resource, topic_version,
                encode(content_sha256, 'hex') AS content_sha256, outcome, request_id, details
           FROM kerno.audit_log WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC, seq DESC LIMIT ${limit + 1}`,
        vals,
      );
      const items = r.rows.slice(0, limit);
      const last = items[items.length - 1];
      return {
        items,
        next_cursor:
          r.rows.length > limit && last
            ? Buffer.from(`${new Date(last.occurred_at).toISOString()}|${last.seq}`).toString('base64url')
            : null,
      };
    });
  }

  async auditVerify(userId: string, orgId: string) {
    return this.run(orgId, userId, 'admin', async (t) => {
      const broken = await verifyAudit(t.c, orgId);
      const n = await t.c.query<{ n: string }>(
        'SELECT count(*) AS n FROM kerno.audit_log WHERE org_id = $1',
        [orgId],
      );
      return {
        ok: broken === null,
        checked: Number(n.rows[0]!.n),
        ...(broken !== null ? { first_broken_seq: broken } : {}),
      };
    });
  }

  /** Export NDJSON (owner) : une ligne par entrée, avec prev_hash/hash, vérifiable hors ligne. */
  async *auditExport(userId: string, orgId: string, q: { from?: string; to?: string }) {
    const rows = await this.run(orgId, userId, 'owner', async (t) => {
      const r = await t.c.query(
        `SELECT org_id, seq, occurred_at, actor_type, actor_id, actor_org_id, action, resource, topic_version,
                encode(content_sha256, 'hex') AS content_sha256, outcome, request_id, details,
                encode(prev_hash, 'hex') AS prev_hash, encode(hash, 'hex') AS hash
           FROM kerno.audit_log WHERE org_id = $1 AND ($2::timestamptz IS NULL OR occurred_at >= $2)
            AND ($3::timestamptz IS NULL OR occurred_at < $3) ORDER BY seq`,
        [orgId, q.from ?? null, q.to ?? null],
      );
      return r.rows;
    });
    for (const x of rows)
      yield `${JSON.stringify({ ...x, occurred_at: new Date(x.occurred_at).toISOString(), topic_version: x.topic_version === null ? null : String(x.topic_version) })}\n`;
  }

  /** Changement d'appartenance effectué par Better Auth (invitations, équipes) : bump + audit. */
  async membershipChanged(orgId: string, action: string, details: Record<string, unknown>) {
    let ids: number[] = [];
    await withOrg(
      this.pool,
      orgId,
      async (c) => {
        await appendAudit(c, orgId, [
          {
            org_id: orgId,
            occurred_at: this.clock(),
            actor_type: 'system',
            actor_id: null,
            actor_org_id: orgId,
            action,
            resource: (details.user_id as string) ?? null,
            topic_version: null,
            content_sha256: null,
            outcome: 'success',
            request_id: null,
            details: { ...details, via: 'better-auth' },
          },
        ]);
        ids = await enqueueSync(c, [{ orgId, kind: 'aclv_bump' }]);
      },
      this.o.role,
    );
    await applySync(this.redis, this.pool, { ids }).catch(() => 0);
  }

  /** Accès direct au contexte (routes de facturation, M4). */
  inOrg<T>(userId: string, orgId: string, minRole: Role, fn: (t: Tx) => Promise<T>) {
    return this.run(orgId, userId, minRole, fn);
  }

  auditIn(
    t: Tx,
    org: string,
    action: string,
    resource: string | null,
    details: Record<string, unknown> = {},
  ) {
    this.audit(t, org, action, resource, details);
  }
}

export type { Tx };
export { parsePattern };
