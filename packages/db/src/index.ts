import pg from 'pg';

export * from './migrate.ts';
export * from './paths.ts';
export { pg };

export function createPool(url: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max });
  // Une connexion inactive coupée par le serveur (redémarrage, mise à l'échelle Serverless SQL) ne
  // doit pas faire tomber le processus : le pool en ouvre une autre à la requête suivante.
  pool.on('error', (e) =>
    process.stderr.write(
      `${JSON.stringify({ level: 'warn', msg: 'pg idle client error', err: String(e) })}\n`,
    ),
  );
  return pool;
}

/**
 * Mode de prise de rôle applicatif :
 *  - `sql` (défaut) : `SET LOCAL ROLE kerno_*` (rôles PostgreSQL, privilèges par table) ;
 *  - `setting` : `kerno.role` positionné pour la transaction (Serverless SQL, sans CREATE ROLE ni
 *    GRANT) ; la RLS reste appliquée au control plane, kerno.rls_bypass() ouvre le reste.
 */
export function roleMode(): 'sql' | 'setting' {
  return process.env.DB_ROLE_MODE === 'setting' ? 'setting' : 'sql';
}

/** Prend le rôle applicatif pour la transaction en cours (à appeler après BEGIN). */
export async function assumeRole(c: pg.ClientBase, role: string | undefined): Promise<void> {
  if (!role) return;
  if (roleMode() === 'setting') await c.query('SELECT set_config($1, $2, true)', ['kerno.role', role]);
  else await c.query(`SET LOCAL ROLE ${pg.escapeIdentifier(role)}`);
}

/**
 * Exécute fn dans une transaction avec `SET LOCAL kerno.org_id` (isolation RLS, SPEC §1.10).
 * `role` permet de prendre l'identité d'un rôle applicatif (tests, connexions partagées).
 */
export async function withOrg<T>(
  pool: pg.Pool,
  orgId: string | null,
  fn: (c: pg.PoolClient) => Promise<T>,
  role?: string,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await assumeRole(c, role);
    if (orgId) await c.query('SELECT set_config($1, $2, true)', ['kerno.org_id', orgId]);
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export type BillingMode = 'free' | 'payg' | 'enterprise';

/** Garde-fous par défaut selon le mode (SPEC §1.4). */
export const MODE_DEFAULTS: Record<
  BillingMode,
  {
    rps: number;
    burst: number;
    key_rps: number;
    key_burst: number;
    storage_ceiling_bytes: number;
    max_topic_bytes: number;
    max_entry_bytes: number;
    history_maxlen: number;
    max_claim_seconds: number;
    audit_retention_days: number;
    revision_retention_days: number;
  }
> = {
  free: {
    rps: 20,
    burst: 40,
    key_rps: 10,
    key_burst: 20,
    storage_ceiling_bytes: 104_857_600,
    max_topic_bytes: 262_144,
    max_entry_bytes: 32_768,
    history_maxlen: 1000,
    max_claim_seconds: 3600,
    audit_retention_days: 7,
    revision_retention_days: 30, // fenêtre d'annulation de 30 jours pour tous (29/11/2026)
  },
  payg: {
    rps: 200,
    burst: 400,
    key_rps: 100,
    key_burst: 200,
    storage_ceiling_bytes: 1_099_511_627_776,
    max_topic_bytes: 1_048_576,
    max_entry_bytes: 65_536,
    history_maxlen: 5000,
    max_claim_seconds: 3600,
    audit_retention_days: 90,
    revision_retention_days: 30,
  },
  enterprise: {
    rps: 2000,
    burst: 4000,
    key_rps: 1000,
    key_burst: 2000,
    storage_ceiling_bytes: 10_995_116_277_760,
    max_topic_bytes: 4_194_304,
    max_entry_bytes: 262_144,
    history_maxlen: 20000,
    max_claim_seconds: 86400,
    audit_retention_days: 365,
    revision_retention_days: 365,
  },
};

export interface CreateOrgInput {
  id: string;
  slug: string;
  name?: string;
  mode?: BillingMode;
  spendCapCents?: number | null;
  overrides?: Partial<(typeof MODE_DEFAULTS)['free']>;
  pricingId?: string;
}

/** Crée auth.organization + kerno.orgs + kerno.billing_configs (utilisé par les seeds et les tests). */
export async function createOrg(pool: pg.Pool, o: CreateOrgInput): Promise<void> {
  const mode = o.mode ?? 'free';
  const d = { ...MODE_DEFAULTS[mode], ...(o.overrides ?? {}) };
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('INSERT INTO auth.organization (id, name, slug) VALUES ($1, $2, $3)', [
      o.id,
      o.name ?? o.slug,
      o.slug,
    ]);
    await c.query('INSERT INTO kerno.orgs (id) VALUES ($1)', [o.id]);
    const stripe =
      mode === 'payg'
        ? [`cus_${o.slug}`, `sub_${o.slug}`, `si_ops_${o.slug}`, `si_sto_${o.slug}`]
        : [null, null, null, null];
    await c.query(
      `INSERT INTO kerno.billing_configs (org_id, mode, pricing_id, stripe_customer_id, stripe_subscription_id,
         stripe_item_ops_id, stripe_item_storage_id, monthly_spend_cap_cents, rps, burst, key_rps, key_burst,
         storage_ceiling_bytes, max_topic_bytes, max_entry_bytes, history_maxlen, max_claim_seconds,
         audit_retention_days, revision_retention_days)
       VALUES ($1,$2,COALESCE($3,(SELECT id FROM kerno.pricing_catalog WHERE is_default AND currency='eur')),
         $4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
      [
        o.id,
        mode,
        o.pricingId ?? null,
        ...stripe,
        o.spendCapCents ?? null,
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
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}

/** Reflet Valkey de la configuration d'un compte (`P cfg`, SPEC §2.1). */
export async function loadAccountConfig(
  pool: pg.Pool,
  orgId: string,
  role?: string,
): Promise<Record<string, string> | null> {
  // Lecture sous le contexte RLS de l'org (kerno.orgs et billing_configs sont isolées).
  const r = await withOrg(
    pool,
    orgId,
    (c) =>
      c.query(
        `SELECT o.status, o.require_cas, b.*, p.free_ops_per_month, p.free_storage_bytes_hard, p.price_per_op_ucents,
            p.price_per_mib_hour_ucents, p.free_storage_mib_hours, a.slug
       FROM kerno.orgs o
       JOIN kerno.billing_configs b ON b.org_id = o.id
       JOIN kerno.pricing_catalog p ON p.id = b.pricing_id
       JOIN auth.organization a ON a.id = o.id
      WHERE o.id = $1`,
        [orgId],
      ),
    role,
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    mode: x.mode,
    st: x.status,
    slug: String(x.slug),
    rps: String(x.rps),
    burst: String(x.burst),
    krps: String(x.key_rps),
    kburst: String(x.key_burst),
    fops: String(x.free_ops_per_month),
    pop: String(x.price_per_op_ucents),
    pmh: String(x.price_per_mib_hour_ucents),
    fmh: String(x.free_storage_mib_hours),
    cap: x.monthly_spend_cap_cents === null ? '' : String(x.monthly_spend_cap_cents),
    capm: x.cap_mode,
    smax: String(x.mode === 'free' ? x.free_storage_bytes_hard : x.storage_ceiling_bytes),
    mtb: String(x.max_topic_bytes),
    meb: String(x.max_entry_bytes),
    hist: String(x.history_maxlen),
    dttl: x.default_ttl_seconds === null ? '' : String(x.default_ttl_seconds),
    mcl: String(x.max_claim_seconds),
    dur: x.durability_replicated ? '1' : '0',
    rrd: String(x.revision_retention_days),
    rcas: x.require_cas ? '1' : '0',
  };
}

/**
 * Bail d'exécution : fn ne s'exécute que si aucune autre instance ne détient le bail `name`
 * (remplace pg_try_advisory_lock, non garanti sur Serverless SQL). Retourne null si le bail est pris.
 * Le bail expire seul après ttlMs (instance arrêtée en cours de route).
 */
export async function withLease<T>(
  pool: pg.Pool,
  name: string,
  ttlMs: number,
  fn: () => Promise<T>,
): Promise<T | null> {
  const holder = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  const got = await pool.query(
    `INSERT INTO kerno.job_leases (name, holder, expires_at) VALUES ($1, $2, now() + $3 * interval '1 millisecond')
     ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE kerno.job_leases.expires_at < now()
     RETURNING 1`,
    [name, holder, ttlMs],
  );
  if (!got.rowCount) return null;
  try {
    return await fn();
  } finally {
    await pool
      .query('DELETE FROM kerno.job_leases WHERE name = $1 AND holder = $2', [name, holder])
      .catch(() => {});
  }
}
