/**
 * Harnais M3 : PostgreSQL réel (base clonée), Valkey réel, autorisateur PostgreSQL (rôle kerno_bus),
 * control plane (rôle kerno_control), bus branché sur l'IAM réelle et la configuration PostgreSQL.
 */
import { BusService, PgConfigProvider, type Principal } from '@kerno/bus';
import { applySync, type Peppers, PgAuthorizer } from '@kerno/iam';
import { ControlService } from '../../apps/control/src/service.ts';
import { newRedis, slug } from './bus.ts';
import { freshDb } from './db.ts';

export const PEPPERS: Peppers = { current: 1, byVersion: { 1: 'test-pepper-v1-0123456789abcdef' } };

export interface IamHarness {
  db: Awaited<ReturnType<typeof freshDb>>;
  redis: ReturnType<typeof newRedis>;
  iam: PgAuthorizer;
  cp: ControlService;
  bus: BusService;
  txt: Map<string, string[][]>;
  user: (email?: string) => Promise<string>;
  /** Org avec un owner ; garde-fous de débit relevés pour les tests. */
  org: (over?: {
    slug?: string;
    owner?: string;
    mode?: 'free' | 'payg';
  }) => Promise<{ id: string; slug: string; owner: string }>;
  member: (org: { id: string; owner: string }, role?: 'admin' | 'member', email?: string) => Promise<string>;
  key: (
    org: { id: string },
    actor: string,
    body: Parameters<ControlService['createApiKey']>[2],
  ) => Promise<{ key: string; keyId: string; id: string; p: Principal }>;
  /** Clé à tous droits pour l'owner. */
  ownerKey: (
    org: { id: string; owner: string },
    ...mounts: string[]
  ) => Promise<{ key: string; keyId: string; id: string; p: Principal }>;
  share: (
    from: { id: string; owner: string },
    to: { id: string; slug: string; owner: string },
    scopes: Parameters<ControlService['createShare']>[2]['scopes'],
  ) => Promise<string>;
  close: () => Promise<void>;
}

let n = 0;

export async function iamHarness(): Promise<IamHarness> {
  const db = await freshDb();
  const redis = newRedis();
  const txt = new Map<string, string[][]>();
  const iam = new PgAuthorizer({ pool: db.pool, redis, peppers: PEPPERS, role: 'kerno_bus' });
  const cp = new ControlService({
    pool: db.pool,
    redis,
    peppers: PEPPERS,
    role: 'kerno_control',
    iam,
    resolveTxt: async (name) => {
      const r = txt.get(name);
      if (!r) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      return r;
    },
  });
  const bus = new BusService({ redis, auth: iam, config: new PgConfigProvider(db.pool, 'kerno_control') });
  const h: IamHarness = {
    db,
    redis,
    iam,
    cp,
    bus,
    txt,
    async user(email = `u${Date.now()}${n++}@example.test`) {
      const r = await db.pool.query<{ id: string }>(
        'INSERT INTO auth."user" (name, email, email_verified) VALUES ($1, $2, true) RETURNING id',
        [email.split('@')[0], email],
      );
      return r.rows[0]!.id;
    },
    async org(over = {}) {
      const owner = over.owner ?? (await h.user());
      const o = await cp.createOrg(owner, { name: 'Test', slug: over.slug ?? slug('org') });
      // Garde-fous relevés (les tests de charge ne doivent pas être limités par le débit Free).
      await db.pool.query(
        'UPDATE kerno.billing_configs SET rps = 1000000, burst = 1000000, key_rps = 1000000, key_burst = 1000000 WHERE org_id = $1',
        [o.id],
      );
      if (over.mode === 'payg') {
        await db.pool.query(
          `UPDATE kerno.billing_configs SET mode = 'payg', stripe_customer_id = $2, stripe_subscription_id = $3,
             stripe_item_ops_id = $4, stripe_item_storage_id = $5 WHERE org_id = $1`,
          [o.id, `cus_${o.slug}`, `sub_${o.slug}`, `si_o_${o.slug}`, `si_s_${o.slug}`],
        );
      }
      await db.pool.query("INSERT INTO kerno.valkey_sync_outbox (org_id, kind) VALUES ($1, 'cfg_sync')", [
        o.id,
      ]);
      await applySync(redis, db.pool);
      return { id: o.id, slug: o.slug, owner };
    },
    async member(org, role = 'member', email) {
      const u = await h.user(email);
      await cp.addMember(org.owner, org.id, { user_id: u, role });
      return u;
    },
    async key(org, actor, body) {
      const k = await cp.createApiKey(actor, org.id, body);
      return { key: k.key, keyId: k.key_id, id: k.id, p: await iam.authenticate(k.key) };
    },
    ownerKey(org, ...mounts) {
      // un scope '*' ne couvre que les chemins de l'org : chaque montage '@slug/*' est explicite
      return h.key(org, org.owner, {
        name: 'owner',
        scopes: [{ pattern: '*', perms: 31 }, ...mounts.map((m) => ({ pattern: `@${m}/*`, perms: 15 }))],
      });
    },
    async share(from, to, scopes) {
      const s = await cp.createShare(from.owner, from.id, {
        target: { org_slug: to.slug },
        label: `s${n++}`,
        scopes,
      });
      await cp.acceptShare(to.owner, to.id, { share_id: s.id });
      return s.id;
    },
    async close() {
      redis.disconnect();
      await db.drop();
    },
  };
  return h;
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
