import {
  BusService,
  type ConfigProvider,
  DevAuthorizer,
  type DevKey,
  devConfig,
  type Principal,
  StaticConfigProvider,
} from '@kerno/bus';
import { ALL, generateApiKey, uuidv7 } from '@kerno/core';
import { openStore } from '@kerno/kv';
import type { Redis } from 'iovalkey';
import { dbUrl, KV_DB } from './global-setup.ts';

export const VALKEY_URL = process.env.VALKEY_URL ?? 'redis://127.0.0.1:6379';
/** Valkey réel, ou PostgreSQL si KV_BACKEND=postgres (mêmes tests, même interface). */
export const KV_BACKEND = process.env.KV_BACKEND === 'postgres' ? 'postgres' : 'valkey';
export const newRedis = (): Redis =>
  openStore(
    KV_BACKEND === 'postgres' ? { KV_BACKEND, KV_DATABASE_URL: dbUrl(KV_DB) } : { KV_BACKEND, VALKEY_URL },
    { maxRetriesPerRequest: 3 },
  );

let n = 0;
export const slug = (base = 'org') => `${base}-${Date.now().toString(36)}${(n++).toString(36)}`.slice(0, 40);

export interface TestOrg {
  id: string;
  slug: string;
}

export interface Harness {
  redis: Redis;
  auth: DevAuthorizer;
  config: StaticConfigProvider;
  bus: BusService;
  org: (over?: Record<string, string>, s?: string) => TestOrg;
  key: (
    org: TestOrg,
    scopes?: DevKey['scopes'],
    extra?: Partial<DevKey>,
  ) => Promise<{ key: string; p: Principal }>;
  close: () => Promise<void>;
}

/** Harnais bus : Valkey réel, autorisateur de dev, configuration statique (ou fournie). */
export function harness(
  opts: { config?: ConfigProvider; bus?: Partial<ConstructorParameters<typeof BusService>[0]> } = {},
): Harness {
  const redis = newRedis();
  const auth = new DevAuthorizer([]);
  const config = new StaticConfigProvider();
  const bus = new BusService({ redis, auth, config: opts.config ?? config, ...(opts.bus ?? {}) });
  return {
    redis,
    auth,
    config,
    bus,
    org(over = {}, s = slug()) {
      const id = uuidv7();
      auth.addOrg(id, s);
      config.set(
        id,
        devConfig(s, { rps: '1000000', burst: '1000000', krps: '1000000', kburst: '1000000', ...over }),
      );
      return { id, slug: s };
    },
    async key(org, scopes = [{ pattern: '*', perms: ALL }], extra = {}) {
      const k = generateApiKey('test');
      auth.addKey({ key: k.key, orgId: org.id, orgSlug: org.slug, scopes, ...extra });
      return { key: k.key, p: await auth.authenticate(k.key) };
    },
    async close() {
      redis.disconnect();
    },
  };
}

/** Attend une erreur Kerno et retourne son code. */
export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
