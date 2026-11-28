// M2-CA-15 : outbox saturée → écritures UNAVAILABLE (remboursées), lectures OK.
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';
import { startApp } from '../helpers/http.ts';

const h = harness({ bus: { outboxMax: 10 } });
afterAll(() => h.close());

describe('outbox backpressure (M2-CA-15)', () => {
  it('writes fail with UNAVAILABLE once the outbox is full; reads succeed; units are refunded', async () => {
    const org = h.org();
    const { p, key } = await h.key(org);
    for (let i = 0; i < 10; i++) await h.bus.write(p, { topic: `t${i}`, content: 'x' });
    const before = (await h.bus.me(p)).usage.ops_month;
    expect(await codeOf(h.bus.write(p, { topic: 'x', content: 'x' }))).toBe('UNAVAILABLE');
    expect(await codeOf(h.bus.append(p, { topic: 'x', entry: 'x' }))).toBe('UNAVAILABLE');
    expect(await codeOf(h.bus.claim(p, { topic: 't1', ttl_seconds: 5 }))).toBe('UNAVAILABLE');
    expect((await h.bus.me(p)).usage.ops_month).toBe(before);
    expect((await h.bus.read(p, { topic: 't1' })).content).toBe('x');
    const app = await startApp(h);
    try {
      const r = await fetch(`${app.base}/v1/topics/x`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'x' }),
      });
      expect(r.status).toBe(503);
      expect(r.headers.get('retry-after')).toBe('1');
      expect(r.headers.get('content-type')).toContain('application/problem+json');
      expect(((await r.json()) as { code: string }).code).toBe('UNAVAILABLE');
    } finally {
      await app.close();
    }
  });
});
