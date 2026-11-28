// M2-CA-05 : journal append.
import { OrgKeys } from '@kerno/bus';
import { afterAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';

const STRESS = process.env.KERNO_STRESS === '1';
const h = harness();
afterAll(() => h.close());

const cmp = (a: string, b: string) => {
  const [am, as] = a.split('-').map(BigInt) as [bigint, bigint];
  const [bm, bs] = b.split('-').map(BigInt) as [bigint, bigint];
  return am === bm ? (as < bs ? -1 : as > bs ? 1 : 0) : am < bm ? -1 : 1;
};

describe('append (M2-CA-05)', () => {
  const TOTAL = STRESS ? 10_000 : 2_000;
  it(`${TOTAL} appends from 16 agents → strictly increasing ids, bounded log`, async () => {
    const org = h.org({ hist: '500' });
    const { p } = await h.key(org);
    const per = TOTAL / 16;
    const ids: string[][] = await Promise.all(
      Array.from({ length: 16 }, async (_, a) => {
        const mine: string[] = [];
        for (let i = 0; i < per; i++)
          mine.push((await h.bus.append(p, { topic: 'log', entry: `a${a}-${i}` })).id);
        return mine;
      }),
    );
    for (const mine of ids)
      for (let i = 1; i < mine.length; i++) expect(cmp(mine[i - 1]!, mine[i]!)).toBe(-1);
    const all = ids.flat();
    expect(new Set(all).size).toBe(TOTAL);
    const k = new OrgKeys(org.id);
    expect(await h.redis.xlen(k.e('log'))).toBeLessThanOrEqual(500);
    const stream = (await h.redis.xrange(k.e('log'), '-', '+')).map((e) => e[0]);
    for (let i = 1; i < stream.length; i++) expect(cmp(stream[i - 1]!, stream[i]!)).toBe(-1);
  });

  it('Idempotency-Key replay returns the same id with replayed=true, and is not appended twice', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const a = await h.bus.append(p, { topic: 'log', entry: 'x', idempotency_key: 'key-0001' });
    const b = await h.bus.append(p, { topic: 'log', entry: 'x', idempotency_key: 'key-0001' });
    expect(b).toEqual({ ...a, replayed: true });
    expect(await h.redis.xlen(new OrgKeys(org.id).e('log'))).toBe(1);
  });

  it('entries above max_entry_bytes are refused with PAYLOAD_TOO_LARGE', async () => {
    const org = h.org({ meb: '10' });
    const { p } = await h.key(org);
    const e = await h.bus.append(p, { topic: 'log', entry: 'x'.repeat(11) }).catch((x) => x);
    expect(e.code).toBe('PAYLOAD_TOO_LARGE');
    expect(e.details).toEqual({ size: 11, limit: 10 });
  });

  it('read returns history newest first with append payloads', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    for (const x of ['1', '2', '3']) await h.bus.append(p, { topic: 'log', entry: x });
    const r = await h.bus.read(p, { topic: 'log', limit: 2 });
    expect(r.exists).toBe(false);
    expect(r.history.map((e) => e.data)).toEqual(['3', '2']);
  });
});
