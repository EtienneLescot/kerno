// M2-CA-04 : claims (bail souple).
import { KernoError } from '@kerno/core';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';

const h = harness();
afterAll(() => h.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('claims (M2-CA-04)', () => {
  it('32 concurrent claims → exactly one acquired, others CLAIMED with holder and retry_after_ms', async () => {
    const org = h.org();
    const keys = await Promise.all(Array.from({ length: 32 }, () => h.key(org)));
    const res = await Promise.all(
      keys.map(({ p }) =>
        h.bus.claim(p, { topic: 'doc', ttl_seconds: 30 }).then(
          (r) => r,
          (e) => e as KernoError,
        ),
      ),
    );
    const won = res.filter((r) => !(r instanceof KernoError));
    expect(won).toHaveLength(1);
    const lost = res.filter((r): r is KernoError => r instanceof KernoError);
    expect(lost).toHaveLength(31);
    for (const e of lost) {
      expect(e.code).toBe('CLAIMED');
      expect(e.http).toBe(423);
      expect(e.details.holder).toMatchObject({ type: 'api_key', org: org.slug });
      expect(e.retryAfterMs).toBeGreaterThan(29_000);
      expect(JSON.stringify(e.toJSON())).not.toContain((won[0] as { claim_token: string }).claim_token);
    }
  });

  it('write without token → CLAIMED; with token → OK; renew; same principal without token → CLAIMED', async () => {
    const org = h.org();
    const { p: a } = await h.key(org);
    const { p: b } = await h.key(org);
    const c = await h.bus.claim(a, { topic: 'doc', ttl_seconds: 30 });
    expect(c.status).toBe('acquired');
    expect(await codeOf(h.bus.write(b, { topic: 'doc', content: 'x' }))).toBe('CLAIMED');
    expect(await codeOf(h.bus.write(a, { topic: 'doc', content: 'x' }))).toBe('CLAIMED');
    expect(
      (await h.bus.write(a, { topic: 'doc', content: 'x', claim_token: c.claim_token })).version,
    ).toBeGreaterThan(0);
    const r = await h.bus.claim(a, { topic: 'doc', ttl_seconds: 60, claim_token: c.claim_token });
    expect(r.status).toBe('renewed');
    expect(r.claim_token).toBe(c.claim_token);
    expect(await codeOf(h.bus.claim(a, { topic: 'doc', ttl_seconds: 60 }))).toBe('CLAIMED');
    // L'append reste autorisé pendant un claim
    expect((await h.bus.append(b, { topic: 'doc', entry: 'note' })).replayed).toBe(false);
    // Le jeton n'apparaît jamais dans une lecture
    const read = await h.bus.read(b, { topic: 'doc' });
    expect(JSON.stringify(read)).not.toContain(c.claim_token);
    expect(read.claim?.holder.id).toBe(a.keyId);
  });

  it('after TTL (200 ms) another agent acquires it', async () => {
    const org = h.org();
    const { p: a } = await h.key(org);
    const { p: b } = await h.key(org);
    await h.bus.claimMs(a, await h.auth.resolve(a, 'doc'), 'doc', 200);
    expect(await codeOf(h.bus.claim(b, { topic: 'doc', ttl_seconds: 5 }))).toBe('CLAIMED');
    await sleep(250);
    expect((await h.bus.claim(b, { topic: 'doc', ttl_seconds: 5 })).status).toBe('acquired');
  });

  it('release: holder only; override requires admin; NOT_CLAIMED when free', async () => {
    const org = h.org();
    const { p: a } = await h.key(org);
    const { p: b } = await h.key(org, [{ pattern: '*', perms: 15 }]);
    const c = await h.bus.claim(a, { topic: 'doc', ttl_seconds: 30 });
    expect(await codeOf(h.bus.release(b, { topic: 'doc' }))).toBe('CLAIMED');
    expect(await codeOf(h.bus.release(b, { topic: 'doc', override: true }))).toBe('FORBIDDEN');
    expect((await h.bus.release(a, { topic: 'doc', claim_token: c.claim_token })).released).toBe(true);
    expect(await codeOf(h.bus.release(a, { topic: 'doc' }))).toBe('NOT_CLAIMED');
    await h.bus.claim(b, { topic: 'doc', ttl_seconds: 30 });
    expect((await h.bus.release(a, { topic: 'doc', override: true })).released).toBe(true);
  });

  it('ttl_seconds is bounded by the account max_claim_seconds', async () => {
    const org = h.org({ mcl: '60' });
    const { p } = await h.key(org);
    expect(await codeOf(h.bus.claim(p, { topic: 'doc', ttl_seconds: 61 }))).toBe('INVALID_ARGUMENT');
  });
});
