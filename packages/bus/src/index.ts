import { loadAccountConfig, type pg } from '@kerno/db';
import type { ConfigProvider } from './service.ts';

export * from './agenda.ts';
export * from './auth.ts';
export * from './diff.ts';
export * from './keys.ts';
export * from './meta.ts';
export * from './review.ts';
export * from './revisions.ts';
export * from './scripts.ts';
export * from './service.ts';
export * from './spaces.ts';

/** Source de configuration PostgreSQL (billing_configs + pricing_catalog + orgs). */
export class PgConfigProvider implements ConfigProvider {
  constructor(
    private readonly pool: pg.Pool,
    private readonly role?: string,
  ) {}
  load(orgId: string) {
    return loadAccountConfig(this.pool, orgId, this.role);
  }
}

/** Source statique (tests, développement sans PostgreSQL). */
export class StaticConfigProvider implements ConfigProvider {
  constructor(private readonly cfgs = new Map<string, Record<string, string>>()) {}
  set(orgId: string, cfg: Record<string, string>) {
    this.cfgs.set(orgId, cfg);
  }
  async load(orgId: string) {
    return this.cfgs.get(orgId) ?? null;
  }
}

/** Configuration de développement équivalente à un compte Pay-As-You-Go sans plafond. */
export function devConfig(slug: string, over: Record<string, string> = {}): Record<string, string> {
  return {
    mode: 'payg',
    st: 'active',
    slug,
    rps: '1000',
    burst: '2000',
    krps: '1000',
    kburst: '2000',
    fops: '25000',
    pop: '2000',
    pmh: '14',
    fmh: '72000',
    cap: '',
    capm: 'hard',
    smax: String(1024 ** 4),
    mtb: '1048576',
    meb: '65536',
    hist: '1000',
    dttl: '',
    mcl: '3600',
    dur: '0',
    rrd: '30',
    rcas: '0',
    ...over,
  };
}
