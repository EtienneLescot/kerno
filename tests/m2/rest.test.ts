// API REST /v1 : ETag/If-Match, codes HTTP, RFC 9457, X-Request-Id, historique paginé, /v1/me.
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';
import { startApp } from '../helpers/http.ts';

const h = harness();
let app: Awaited<ReturnType<typeof startApp>>;
let key: string;
let H: Record<string, string>;
beforeAll(async () => {
  app = await startApp(h);
  key = (await h.key(h.org({}, 'rest-org'))).key;
  H = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
});
afterAll(async () => {
  await app.close();
  await h.close();
});

const put = (t: string, body: unknown, extra: Record<string, string> = {}) =>
  fetch(`${app.base}/v1/topics/${t}`, {
    method: 'PUT',
    headers: { ...H, ...extra },
    body: JSON.stringify(body),
  });

describe('REST /v1', () => {
  it('PUT creates (201) then updates (200) with ETag; If-Match / If-None-Match map to CAS (409)', async () => {
    const c = await put('r/a', { content: 'one' }, { 'if-none-match': '*' });
    expect(c.status).toBe(201);
    expect(c.headers.get('etag')).toBe('"v1"');
    expect((await put('r/a', { content: 'x' }, { 'if-none-match': '*' })).status).toBe(409);
    const u = await put('r/a', { content: 'two' }, { 'if-match': '"v1"' });
    expect(u.status).toBe(200);
    expect(u.headers.get('etag')).toBe('"v2"');
    const conflict = await put('r/a', { content: 'three' }, { 'if-match': '"v1"' });
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get('content-type')).toContain('application/problem+json');
    const j = (await conflict.json()) as Record<string, any>;
    expect(j).toMatchObject({
      type: 'https://docs.kerno.md/errors/version-conflict',
      title: 'Version conflict',
      status: 409,
      code: 'VERSION_CONFLICT',
      retryable: true,
      current_version: 2,
    });
    expect(j.current.content).toBe('two');
    expect((await put('r/a', { content: 'x', expected_version: 1 }, { 'if-match': '"v2"' })).status).toBe(
      400,
    );
    const g = await fetch(`${app.base}/v1/topics/r/a`, { headers: H });
    expect(g.headers.get('etag')).toBe('"v2"');
    expect(((await g.json()) as { content: string }).content).toBe('two');
  });

  it('X-Request-Id is echoed when valid and generated otherwise', async () => {
    const a = await fetch(`${app.base}/v1/me`, { headers: { ...H, 'x-request-id': 'req-12345678' } });
    expect(a.headers.get('x-request-id')).toBe('req-12345678');
    expect(a.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
    const b = await fetch(`${app.base}/v1/me`, { headers: { ...H, 'x-request-id': 'bad id!' } });
    expect(b.headers.get('x-request-id')).toMatch(/^[A-Za-z0-9_-]{16}$/);
  });

  it('events: append 201 / replay 200, paginated history with next_before', async () => {
    const post = (entry: string, idem?: string) =>
      fetch(`${app.base}/v1/topics/r/log/events`, {
        method: 'POST',
        headers: { ...H, ...(idem ? { 'idempotency-key': idem } : {}) },
        body: JSON.stringify({ entry }),
      });
    expect((await post('e0', 'idem-key-1')).status).toBe(201);
    expect((await post('e0', 'idem-key-1')).status).toBe(200);
    for (let i = 1; i < 5; i++) await post(`e${i}`);
    const p1 = (await (
      await fetch(`${app.base}/v1/topics/r/log/events?limit=3`, { headers: H })
    ).json()) as any;
    expect(p1.items.map((x: any) => x.data)).toEqual(['e4', 'e3', 'e2']);
    const p2 = (await (
      await fetch(`${app.base}/v1/topics/r/log/events?limit=3&before=${p1.next_before}`, { headers: H })
    ).json()) as any;
    expect(p2.items.map((x: any) => x.data)).toEqual(['e1', 'e0']);
    expect(p2.next_before).toBeNull();
  });

  it('assemble returns raw Markdown with Accept: text/markdown', async () => {
    const r = await fetch(`${app.base}/v1/assemble?prefix=r/*`, {
      headers: { ...H, accept: 'text/markdown' },
    });
    expect(r.headers.get('content-type')).toContain('text/markdown');
    expect(await r.text()).toContain('<!-- kerno:topic path="r/a"');
  });

  it('percent-encoded traversal is rejected, never normalized (C-19)', async () => {
    await put('x', { content: 'must never be reached through r/../x' });
    // Client HTTP brut : fetch normaliserait lui-même `..` côté client.
    const raw = (path: string) =>
      new Promise<number>((resolve, reject) => {
        const u = new URL(app.base);
        http
          .get({ host: u.hostname, port: u.port, path, headers: H }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
    for (const t of ['r/%2e%2e/x', 'r/../x', 'r/./x', 'r/%2E%2e/x', 'R/x', 'r//x', 'r/x/', 'r/%2Fx']) {
      expect(await raw(`/v1/topics/${t}`), t).toBe(400);
    }
    expect(await raw('/v1/topics/x')).toBe(200);
  });

  it('401 without key; /v1/me; healthz/readyz', async () => {
    const r = await fetch(`${app.base}/v1/me`);
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('resource_metadata=');
    const me = (await (await fetch(`${app.base}/v1/me`, { headers: H })).json()) as any;
    expect(me.org).toBe('rest-org');
    expect(me.usage.ops_month).toBeGreaterThan(0);
    expect((await fetch(`${app.base}/healthz`)).status).toBe(200);
    expect((await fetch(`${app.base}/readyz`)).status).toBe(200);
  });

  it('claim and release over REST; 423 with Retry-After for another holder', async () => {
    const key2 = (
      await h.key(
        (await h.auth.authenticate(key)) && { id: (await h.auth.authenticate(key)).orgId, slug: 'rest-org' },
      )
    ).key;
    const c = (await (
      await fetch(`${app.base}/v1/topics/r/a/claim`, {
        method: 'POST',
        headers: H,
        body: JSON.stringify({ ttl_seconds: 30 }),
      })
    ).json()) as any;
    expect(c.status).toBe('acquired');
    const other = await fetch(`${app.base}/v1/topics/r/a`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${key2}`, 'content-type': 'application/json' },
      body: JSON.stringify({ content: 'x' }),
    });
    expect(other.status).toBe(423);
    expect(Number(other.headers.get('retry-after'))).toBeGreaterThanOrEqual(29);
    const rel = await fetch(`${app.base}/v1/topics/r/a/claim`, {
      method: 'DELETE',
      headers: H,
      body: JSON.stringify({ claim_token: c.claim_token }),
    });
    expect(((await rel.json()) as any).released).toBe(true);
  });
});
