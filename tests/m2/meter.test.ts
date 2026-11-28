// M2-CA-18 (comptage des opérations), 18b (octets exacts), 18c (intégrale et roulement),
// 18d (enveloppe gratuite et plafond dans Lua), 18e (concurrence du plafond).
import { OrgKeys, type Principal } from '@kerno/bus';
import { hourId, type KernoError, monthEndUnix, monthId, Perm } from '@kerno/core';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { Sweeper } from '../../apps/worker/src/jobs.ts';
import { codeOf, harness } from '../helpers/bus.ts';

const STRESS = process.env.KERNO_STRESS === '1';
const h = harness();
afterAll(() => h.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function counters(orgId: string) {
  const k = new OrgKeys(orgId);
  const month = Number((await h.redis.get(k.opsMonth(monthId(new Date())))) ?? 0);
  const hours = await h.redis.keys(`${k.p}m:ops:h:*`);
  let sum = 0;
  for (const x of hours) sum += Number(await h.redis.get(x));
  return { month, sum, hours };
}

describe('operation metering (M2-CA-18)', () => {
  const N = STRESS ? 5000 : 800;
  it(`${N} mixed operations are counted exactly per §2.2.2`, async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const { p: ro } = await h.key(org, [{ pattern: '*', perms: Perm.read }]);
    const k = new OrgKeys(org.id);
    let expected = 0;
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    for (let i = 0; i < N; i++) {
      const t = `m/${rnd(30)}`;
      const op = rnd(12);
      const c = async (x: Promise<unknown>) => codeOf(x);
      switch (op) {
        case 0:
        case 1:
          await c(h.bus.write(p, { topic: t, content: `v${i}` }));
          expected++;
          break;
        case 2:
          await c(h.bus.write(p, { topic: t, content: 'c', expected_version: 999999 }));
          expected++;
          break; // conflit
        case 3:
          await c(h.bus.read(p, { topic: t }));
          expected++;
          break; // y compris NOT_FOUND
        case 4:
          await c(h.bus.append(p, { topic: t, entry: 'e' }));
          expected++;
          break;
        case 5:
          await c(h.bus.claim(p, { topic: t, ttl_seconds: 1 }));
          expected++;
          break;
        case 6:
          await c(h.bus.delete(p, { topic: t, override_claim: true }));
          break; // gratuit
        case 7:
          await c(h.bus.release(p, { topic: t, override: true }));
          break; // gratuit
        case 8:
          await c(h.bus.list(p, { prefix: 'm/*', limit: 500 }));
          expected++;
          break;
        case 9: {
          const r = await h.bus.assemble(p, { prefix: 'm/*' });
          expected += 1 + Math.floor(r.topics.length / 10);
          break;
        }
        case 10: {
          // erreur serveur injectée (lecture seule) → remboursée
          await h.redis.set(k.ro, '1');
          expect(await c(h.bus.write(p, { topic: t, content: 'x' }))).toBe('UNAVAILABLE');
          await h.redis.del(k.ro);
          break;
        }
        case 11:
          expect(await c(h.bus.write(ro, { topic: t, content: 'x' }))).toBe('FORBIDDEN');
          break; // refus d'autorisation : non compté
      }
    }
    await h.bus.admit(p, 'x', 1, false); // export : classe x, jamais comptée
    const got = await counters(org.id);
    expect(got.month).toBe(expected);
    expect(got.sum).toBe(expected);
    const ttlM = await h.redis.ttl(k.opsMonth(monthId(new Date())));
    const ttlH = await h.redis.ttl(k.opsHour(hourId(new Date())));
    expect(ttlM).toBeGreaterThan(3456000 - 120);
    expect(ttlM).toBeLessThanOrEqual(3456000);
    expect(ttlH).toBeGreaterThan(691200 - 120);
    expect(ttlH).toBeLessThanOrEqual(691200);
  }, 120_000);
});

/** Σ(sz + octets 'd' des journaux) recalculé à partir de l'état réel. */
async function realBytes(orgId: string) {
  const k = new OrgKeys(orgId);
  const paths = await h.redis.zrange(k.idx, '0', '-1');
  let total = 0;
  for (const path of paths) {
    const [v, sz, ex] = await h.redis.hmget(k.t(path), 'v', 'sz', 'ex');
    const live = Number(v ?? 0) > 0;
    if (live) total += Number(sz ?? 0);
    for (const [, f] of await h.redis.xrange(k.e(path), '-', '+')) {
      for (let i = 0; i < f.length; i += 2) if (f[i] === 'd') total += Buffer.byteLength(f[i + 1]!);
    }
    void ex;
  }
  return total;
}

describe('exact storage bytes (M2-CA-18b)', () => {
  const RUNS = STRESS ? 20 : 6;
  const OPS = STRESS ? 1000 : 250;
  it(`random sequences (${RUNS} × ${OPS} ops) keep m:st.b exact to the byte`, async () => {
    const sweeper = new Sweeper(h.redis, (n, ks, a) => h.bus.run(n, ks, a));
    const op = fc.record({
      kind: fc.constantFrom('write', 'write', 'append', 'append', 'delete', 'ttl'),
      t: fc.integer({ min: 0, max: 7 }),
      size: fc.integer({ min: 1, max: 300 }),
    });
    await fc.assert(
      fc.asyncProperty(fc.array(op, { minLength: OPS, maxLength: OPS }), async (ops) => {
        const org = h.org({ hist: '10' });
        const { p } = await h.key(org);
        for (const o of ops) {
          const topic = `b/${o.t}`;
          const body = 'é'.repeat(Math.ceil(o.size / 2)); // octets ≠ caractères
          if (o.kind === 'write') await codeOf(h.bus.write(p, { topic, content: body }));
          else if (o.kind === 'append') await codeOf(h.bus.append(p, { topic, entry: body }));
          else if (o.kind === 'delete') await codeOf(h.bus.delete(p, { topic }));
          else await codeOf(h.bus.write(p, { topic, content: body, ttl_seconds: 1 }));
        }
        const k = new OrgKeys(org.id);
        expect(Number((await h.redis.hget(k.mst, 'b')) ?? 0)).toBe(await realBytes(org.id));
        for (const path of await h.redis.zrange(k.idx, '0', '-1'))
          expect(await h.redis.xlen(k.e(path))).toBeLessThanOrEqual(10);
        await sleep(1050);
        await sweeper.sweepOrg(org.id);
        expect(Number((await h.redis.hget(k.mst, 'b')) ?? 0)).toBe(await realBytes(org.id));
      }),
      { numRuns: RUNS },
    );
  }, 300_000);
});

describe('storage integral and roll (M2-CA-18c)', () => {
  const [S1, S2] = STRESS ? [60, 30] : [2, 1];
  it(`10 MiB × ${S1} s + 20 MiB × ${S2} s integrates to the expected MiB·s (± 0.1 % of measured times)`, async () => {
    const org = h.org({ mtb: String(11 * 1024 * 1024) });
    const { p } = await h.key(org);
    const k = new OrgKeys(org.id);
    const MiB = 1024 * 1024;
    await h.bus.write(p, { topic: 'big/a', content: 'x'.repeat(10 * MiB) });
    const t0 = Number((await h.redis.hget(k.mst, 'ts'))!);
    await sleep(S1 * 1000);
    await h.bus.write(p, { topic: 'big/b', content: 'x'.repeat(10 * MiB) });
    const t1 = Number((await h.redis.hget(k.mst, 'ts'))!);
    await sleep(S2 * 1000);
    const r = await h.bus.run('meter_roll', [k.mst], ['20990101T0000']);
    expect(r[0]).toBe('OK');
    const [bs, start, end, bytesNow, peak] = String(r[1]).split('|').map(Number) as number[];
    const expectedBs = (10 * MiB * (t1 - t0)) / 1000 + (20 * MiB * (end! - t1)) / 1000;
    expect(Math.abs(bs! - expectedBs) / expectedBs).toBeLessThan(0.001);
    expect(bytesNow).toBe(20 * MiB);
    expect(peak).toBe(20 * MiB);
    expect(start).toBe(t0);
    // Rejouer le même roll_id est sans effet
    const again = await h.bus.run('meter_roll', [k.mst], ['20990101T0000']);
    expect(again).toEqual(['EXISTS', r[1]]);
    // La fenêtre suivante démarre exactement à la fin de la précédente
    expect(Number(await h.redis.hget(k.mst, 'r0'))).toBe(end);
  }, 120_000);
});

describe('free tier and spend cap in Lua (M2-CA-18d)', () => {
  const now = new Date();
  it('free account: op 25 001 → SPEND_CAP_REACHED(free_tier), capx until month end', async () => {
    const org = h.org({ mode: 'free', fops: '25000', cap: '' });
    const { p } = await h.key(org);
    const k = new OrgKeys(org.id);
    await h.redis.set(k.opsMonth(monthId(now)), '24995');
    for (let i = 0; i < 5; i++) expect(await codeOf(h.bus.read(p, { topic: 'x' }))).toBe('NOT_FOUND');
    const e = (await h.bus.read(p, { topic: 'x' }).catch((x) => x)) as KernoError;
    expect(e.code).toBe('SPEND_CAP_REACHED');
    expect(e.http).toBe(402);
    expect(e.details).toMatchObject({ reason: 'free_tier', billed_account: 'self' });
    expect(await h.redis.get(k.capx)).toBe('free_tier');
    const exp = await h.redis.expiretime(k.capx);
    expect(exp).toBe(monthEndUnix(now));
    expect(await h.redis.get(k.opsMonth(monthId(now)))).toBe('25000');
  });

  it('free account: storage above the hard limit → SPEND_CAP_REACHED(free_tier_storage)', async () => {
    const org = h.org({ mode: 'free', smax: '1000' });
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'a', content: 'x'.repeat(900) });
    const e = (await h.bus.write(p, { topic: 'b', content: 'x'.repeat(101) }).catch((x) => x)) as KernoError;
    expect(e.code).toBe('SPEND_CAP_REACHED');
    expect(e.details.reason).toBe('free_tier_storage');
    expect(await codeOf(h.bus.append(p, { topic: 'a', entry: 'x'.repeat(101) }))).toBe('SPEND_CAP_REACHED');
    // Réduire reste possible
    await h.bus.write(p, { topic: 'a', content: 'small' });
  });

  it('payg with a cap: refused as soon as spend > cap (reads and writes); delete/release/export allowed; raising the cap + DEL capx reopens', async () => {
    const org = h.org({ mode: 'payg', fops: '25000', pop: '2000', cap: '1', capm: 'hard' });
    const { p } = await h.key(org);
    const k = new OrgKeys(org.id);
    await h.bus.write(p, { topic: 'a', content: 'x' });
    const c = await h.bus.claim(p, { topic: 'a', ttl_seconds: 30 });
    await h.redis.set(k.opsMonth(monthId(now)), String(25000 + 499));
    await h.bus.read(p, { topic: 'a' }); // 500 ops facturables = 1,000 ¢ : pas au-delà
    const e = (await h.bus.read(p, { topic: 'a' }).catch((x) => x)) as KernoError;
    expect(e.code).toBe('SPEND_CAP_REACHED');
    expect(e.details).toMatchObject({ reason: 'spend_cap', billed_account: 'self', cap_cents: 1 });
    expect(await codeOf(h.bus.write(p, { topic: 'a', content: 'y', claim_token: c.claim_token }))).toBe(
      'SPEND_CAP_REACHED',
    );
    expect(await codeOf(h.bus.release(p, { topic: 'a', claim_token: c.claim_token }))).toBe('OK');
    expect(await codeOf(h.bus.delete(p, { topic: 'a' }))).toBe('OK');
    expect(await codeOf(h.bus.admit(p, 'x', 1, false))).toBe('OK');
    await h.redis.hset(k.cfg, 'cap', '100');
    h.bus.invalidateConfig(org.id);
    expect(await codeOf(h.bus.read(p, { topic: 'a' }))).toBe('SPEND_CAP_REACHED'); // drapeau encore posé
    await h.redis.del(k.capx);
    expect(await codeOf(h.bus.read(p, { topic: 'a' }))).toBe('NOT_FOUND');
  });

  it('notify mode never blocks', async () => {
    const org = h.org({ mode: 'payg', cap: '1', capm: 'notify' });
    const { p } = await h.key(org);
    await h.redis.set(new OrgKeys(org.id).opsMonth(monthId(now)), String(10_000_000));
    expect(await codeOf(h.bus.read(p, { topic: 'a' }))).toBe('NOT_FOUND');
  });
});

describe('cap concurrency (M2-CA-18e)', () => {
  it('64 agents bursting 10 ops below the cap → exactly 10 more operations counted', async () => {
    const org = h.org({ mode: 'payg', fops: '0', pop: '1000000', cap: '1000', capm: 'hard' });
    const keys: Principal[] = [];
    for (let i = 0; i < 8; i++) keys.push((await h.key(org)).p);
    const k = new OrgKeys(org.id);
    await h.redis.set(k.opsMonth(monthId(new Date())), '990'); // 1 ¢ par op, plafond 1 000 ¢
    const res = await Promise.all(
      Array.from({ length: 64 }, (_, i) => codeOf(h.bus.read(keys[i % 8]!, { topic: 'x' }))),
    );
    expect(res.filter((r) => r === 'NOT_FOUND')).toHaveLength(10);
    expect(res.filter((r) => r === 'SPEND_CAP_REACHED')).toHaveLength(54);
    expect(Number(await h.redis.get(k.opsMonth(monthId(new Date()))))).toBe(1000);
  });
});
