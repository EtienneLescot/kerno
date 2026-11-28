// M2-CA-07 (versions monotones), M2-CA-08 (memory_list), M2-CA-09 (memory_assemble), validation des entrées.
import { OrgKeys } from '@kerno/bus';
import { Perm } from '@kerno/core';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';

const STRESS = process.env.KERNO_STRESS === '1';
const h = harness();
afterAll(() => h.close());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('monotonic versions (M2-CA-07)', () => {
  it('re-creating a deleted or expired topic yields a higher version (no ABA)', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const v1 = (await h.bus.write(p, { topic: 't', content: 'a' })).version;
    const v2 = (await h.bus.write(p, { topic: 't', content: 'b' })).version;
    expect((await h.bus.delete(p, { topic: 't' })).deleted_version).toBe(v2);
    expect(await codeOf(h.bus.read(p, { topic: 't' }))).toBe('NOT_FOUND');
    const v3 = await h.bus.write(p, { topic: 't', content: 'c', expected_version: 0 });
    expect(v3.version).toBeGreaterThan(v2);
    expect(v3.previous_version).toBe(0);
    await h.bus.write(p, { topic: 'e', content: 'x', ttl_seconds: 1 });
    await sleep(1100);
    const v4 = await h.bus.write(p, { topic: 'e', content: 'y', expected_version: 0 });
    expect(v4.version).toBeGreaterThan(v3.version);
    expect(v1).toBeLessThan(v2);
  });

  it('delete honours expected_version and claims', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 't', content: 'a' });
    expect(await codeOf(h.bus.delete(p, { topic: 't', expected_version: 9 }))).toBe('VERSION_CONFLICT');
    const c = await h.bus.claim(p, { topic: 't', ttl_seconds: 10 });
    expect(await codeOf(h.bus.delete(p, { topic: 't' }))).toBe('CLAIMED');
    expect((await h.bus.delete(p, { topic: 't', claim_token: c.claim_token })).deleted_version).toBe(1);
    expect(await codeOf(h.bus.delete(p, { topic: 't' }))).toBe('NOT_FOUND');
  });
});

describe('memory_list (M2-CA-08)', () => {
  const N = STRESS ? 5000 : 1200;
  it(`stable and complete pagination over ${N} topics`, async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const paths = Array.from({ length: N }, (_, i) => `p/${String(i % 37).padStart(2, '0')}/t${i}`);
    for (let i = 0; i < N; i += 200)
      await Promise.all(paths.slice(i, i + 200).map((t) => h.bus.write(p, { topic: t, content: 'x' })));
    await h.bus.write(p, { topic: 'p/zz/expiring', content: 'x', ttl_seconds: 1 });
    await h.bus.write(p, { topic: 'other/x', content: 'x' });
    await sleep(1100);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof h.bus.list>> = await h.bus.list(p, {
        prefix: 'p/*',
        limit: 137,
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...page.items.map((x) => x.topic));
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen.length).toBe(N);
    expect(new Set(seen).size).toBe(N);
    expect([...seen].sort()).toEqual(seen); // ordre lexicographique
    expect(new Set(seen)).toEqual(new Set(paths));
  });

  it('a cursor is invalidated when aclv changes', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    for (let i = 0; i < 5; i++) await h.bus.write(p, { topic: `a/${i}`, content: 'x' });
    const page = await h.bus.list(p, { prefix: 'a/*', limit: 2 });
    expect(page.next_cursor).toBeTruthy();
    await h.redis.incr(new OrgKeys(org.id).aclv);
    await h.bus.read(p, { topic: 'a/0' }); // rafraîchit le cache aclv
    expect(await codeOf(h.bus.list(p, { prefix: 'a/*', cursor: page.next_cursor! }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await codeOf(h.bus.list(p, { prefix: 'a/*', cursor: 'garbage' }))).toBe('INVALID_ARGUMENT');
  });

  it('only lists what the key may see, with effective permissions', async () => {
    const org = h.org();
    const { p: admin } = await h.key(org);
    const { p } = await h.key(org, [
      { pattern: 'pub/*', perms: Perm.read },
      { pattern: 'pub/rw/*', perms: Perm.read | Perm.write },
    ]);
    for (const t of ['pub/a', 'pub/rw/b', 'priv/c', 'public/d'])
      await h.bus.write(admin, { topic: t, content: 'x' });
    const all = await h.bus.list(p, {});
    expect(all.items.map((x) => [x.topic, x.permissions])).toEqual([
      ['pub/a', ['read']],
      ['pub/rw/b', ['read', 'write']],
    ]);
    expect(all.shared_with_me).toEqual([]);
  });
});

describe('memory_assemble (M2-CA-09)', () => {
  it('renders the §4.2.3 format in lexicographic order with code blocks', async () => {
    const org = h.org({}, 'acme-golden');
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'doc/spec/02-api', content: '## API\n' });
    await h.bus.write(p, { topic: 'doc/spec/01-intro', content: '# Introduction' });
    await h.bus.write(p, { topic: 'doc/spec/03-data', content: '{"a":1}', content_type: 'application/json' });
    await h.bus.write(p, { topic: 'doc/spec/04-raw', content: 'plain', content_type: 'text/plain' });
    await h.bus.append(p, { topic: 'doc/spec/05-log', entry: 'log only: ignored' });
    await h.bus.write(p, { topic: 'doc/other', content: 'not in prefix' });
    const r = await h.bus.assemble(p, { prefix: 'doc/spec/*' });
    expect(r.topics.map((t) => t.topic)).toEqual([
      'doc/spec/01-intro',
      'doc/spec/02-api',
      'doc/spec/03-data',
      'doc/spec/04-raw',
    ]);
    const normalized = r.markdown
      .replace(/generated_at="[^"]+"/, 'generated_at="T"')
      .replace(/updated_at="[^"]+"/g, 'updated_at="T"')
      .replace(/version="\d+"/g, 'version="N"');
    expect(normalized).toBe(
      '<!-- kerno:assemble prefix="doc/spec/*" org="acme-golden" generated_at="T" topics="4" -->\n\n' +
        '<!-- kerno:topic path="doc/spec/01-intro" version="N" updated_at="T" -->\n# Introduction\n\n' +
        '<!-- kerno:topic path="doc/spec/02-api" version="N" updated_at="T" -->\n## API\n\n' +
        '<!-- kerno:topic path="doc/spec/03-data" version="N" updated_at="T" -->\n```json\n{"a":1}\n```\n\n' +
        '<!-- kerno:topic path="doc/spec/04-raw" version="N" updated_at="T" -->\n```text\nplain\n```\n',
    );
    expect(r.truncated).toBe(false);
    const plain = await h.bus.assemble(p, { prefix: 'doc/spec/*', include_metadata: false, headings: true });
    expect(plain.markdown.startsWith('## 01-intro\n\n# Introduction\n')).toBe(true);
  });

  it('truncates at max_topics (≤ 200) and at 2 MiB', async () => {
    const org = h.org({ mtb: String(1024 * 1024) });
    const { p } = await h.key(org);
    await Promise.all(
      Array.from({ length: 205 }, (_, i) =>
        h.bus.write(p, { topic: `m/${String(i).padStart(3, '0')}`, content: 'x' }),
      ),
    );
    const r = await h.bus.assemble(p, { prefix: 'm/*', max_topics: 500 });
    expect(r.topics).toHaveLength(200);
    expect(r.truncated).toBe(true);
    const big = 'y'.repeat(700 * 1024);
    for (let i = 0; i < 4; i++) await h.bus.write(p, { topic: `big/${i}`, content: big });
    const b = await h.bus.assemble(p, { prefix: 'big/*' });
    expect(b.topics).toHaveLength(2);
    expect(b.truncated).toBe(true);
    expect(Buffer.byteLength(b.markdown)).toBeLessThanOrEqual(2 * 1024 * 1024 + 512);
  });
});

describe('input validation', () => {
  it('rejects invalid topics, content types, JSON and oversize payloads', async () => {
    const org = h.org({ mtb: '100' });
    const { p } = await h.key(org);
    for (const t of ['Proj/x', 'proj//x', 'proj/../x', 'proj/%2e%2e/x', 'proj/x/', 'proj/х', '_kerno/x']) {
      expect(await codeOf(h.bus.write(p, { topic: t, content: 'x' })), t).toBe('INVALID_ARGUMENT');
    }
    expect(await codeOf(h.bus.write(p, { topic: 'a', content: 'x', content_type: 'text/html' }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await codeOf(h.bus.write(p, { topic: 'a', content: '{', content_type: 'application/json' }))).toBe(
      'INVALID_ARGUMENT',
    );
    expect(await codeOf(h.bus.write(p, { topic: 'a', content: 'x'.repeat(101) }))).toBe('PAYLOAD_TOO_LARGE');
    expect(await codeOf(h.bus.list(p, { prefix: 'a*' }))).toBe('INVALID_ARGUMENT');
  });

  it('NOT_FOUND for invisible topics, FORBIDDEN for visible ones without the bit', async () => {
    const org = h.org();
    const { p: admin } = await h.key(org);
    const { p } = await h.key(org, [{ pattern: 'r/*', perms: Perm.read }]);
    await h.bus.write(admin, { topic: 'r/a', content: 'x' });
    await h.bus.write(admin, { topic: 'hidden', content: 'x' });
    expect(await codeOf(h.bus.read(p, { topic: 'hidden' }))).toBe('NOT_FOUND');
    expect(await codeOf(h.bus.write(p, { topic: 'r/a', content: 'y' }))).toBe('FORBIDDEN');
    expect(await codeOf(h.bus.read(p, { topic: '@unknown-org/x' }))).toBe('NOT_FOUND');
  });
});
