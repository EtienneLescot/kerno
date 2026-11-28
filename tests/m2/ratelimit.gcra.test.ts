// M2-CA-17 : GCRA par org et par clé.
import type { Principal } from '@kerno/bus';
import type { KernoError } from '@kerno/core';
import { afterAll, describe, expect, it } from 'vitest';
import { harness, KV_BACKEND } from '../helpers/bus.ts';

const STRESS = process.env.KERNO_STRESS === '1';
const h = harness();
afterAll(() => h.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Rafale « instantanée » : sur PostgreSQL, 21 admissions sérialisées prennent quelques dizaines de ms,
// assez pour regagner un jeton à 10 req/s. On mesure donc la rafale à 1 req/s (même algorithme).
const INSTANT_RPS = KV_BACKEND === 'postgres' ? 1 : 10;

async function burst(p: Principal, n: number) {
  const res: (KernoError | null)[] = [];
  for (let i = 0; i < n; i++)
    res.push(
      await h.bus.read(p, { topic: 'x' }).then(
        () => null,
        (e) => (e.code === 'NOT_FOUND' ? null : e),
      ),
    );
  return res;
}

async function sustained(p: Principal, seconds: number, rps: number) {
  let ok = 0;
  const t0 = Date.now();
  for (let i = 0; i < seconds * rps; i++) {
    const due = t0 + (i * 1000) / rps;
    const wait = due - Date.now();
    if (wait > 0) await sleep(wait);
    const r = await h.bus.read(p, { topic: 'x' }).then(
      () => true,
      (e) => e.code === 'NOT_FOUND',
    );
    if (r) ok++;
  }
  return ok;
}

describe.each([
  ['org', { rps: '10', burst: '20' }, {}],
  ['key', {}, { rps: 10, burst: 20 }],
] as const)('GCRA %s (M2-CA-17)', (scope, cfg, keyOpts) => {
  it('20 instant requests pass, the 21st is RATE_LIMITED with retry_after ≈ 1/rps', async () => {
    const org = h.org(scope === 'org' ? { ...cfg, rps: String(INSTANT_RPS) } : { ...cfg });
    const { p } = await h.key(org, undefined, scope === 'key' ? { ...keyOpts, rps: INSTANT_RPS } : keyOpts);
    // Requêtes « instantanées » : émises en parallèle (pipeline Valkey). Avec le stockage PostgreSQL,
    // les admissions d'une org sont sérialisées et s'étalent sur la durée du lot : le GCRA renvoie alors
    // exactement 1/rps moins le temps écoulé entre la 1re et la 21e admission, majoré ici par la durée
    // mesurée du lot.
    const t0 = performance.now();
    const res = await Promise.all(
      Array.from({ length: 21 }, () =>
        h.bus.read(p, { topic: 'x' }).then(
          () => null,
          (e) => (e.code === 'NOT_FOUND' ? null : (e as KernoError)),
        ),
      ),
    );
    expect(res.filter((r) => r === null)).toHaveLength(20);
    const e = res.find((r) => r !== null)!;
    expect(e?.code).toBe('RATE_LIMITED');
    expect(e.details.scope).toBe(scope);
    const elapsed = performance.now() - t0;
    expect(e.retryAfterMs).toBeGreaterThanOrEqual(Math.min(900, 1000 - elapsed) / INSTANT_RPS);
    expect(e.retryAfterMs).toBeLessThanOrEqual(1100 / INSTANT_RPS);
  });

  const secs = STRESS ? 10 : 3;
  it(`sustained 50 rps over ${secs} s → ≈ 10 rps accepted`, async () => {
    const org = h.org({ ...cfg });
    const { p } = await h.key(org, undefined, keyOpts);
    await burst(p, 25); // vide le burst
    const ok = await sustained(p, secs, 50);
    expect(ok / secs).toBeGreaterThanOrEqual(9);
    expect(ok / secs).toBeLessThanOrEqual(11.5);
  }, 30_000);

  it('refused requests are not metered', async () => {
    const org = h.org(scope === 'org' ? { ...cfg, rps: String(INSTANT_RPS) } : { ...cfg });
    const { p } = await h.key(org, undefined, scope === 'key' ? { ...keyOpts, rps: INSTANT_RPS } : keyOpts);
    await burst(p, 30);
    expect((await h.bus.me(p)).usage.ops_month).toBe(20);
  });
});
