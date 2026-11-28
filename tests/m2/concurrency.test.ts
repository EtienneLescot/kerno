// M2-CA-01 (CAS sans perte), M2-CA-02 (création unique), M2-CA-03 (conflit atomique, C-14).
import { CONFLICT_CONTENT_MAX_BYTES } from '@kerno/bus';
import { KernoError, Perm } from '@kerno/core';
import { afterAll, describe, expect, it } from 'vitest';
import { codeOf, harness } from '../helpers/bus.ts';

const STRESS = process.env.KERNO_STRESS === '1';
// Stockage chaud PostgreSQL : les opérations d'une org sont sérialisées sous un verrou (≈ 0,7 ms
// chacune) et ce scénario très conflictuel en fait ≈ 28 000 ; 26 à 60 s sur les runners GitHub.
// Délai porté à 180 s sur SQL (choix d'Etienne, 26/11/2026), assertions inchangées.
const CAS_TIMEOUT =
  (process.env.KV_BACKEND ?? (process.env.VALKEY_URL ? 'valkey' : 'postgres')) === 'valkey'
    ? 60_000
    : 180_000;
const h = harness();
afterAll(() => h.close());

describe('CAS without lost updates (M2-CA-01)', () => {
  const AGENTS = STRESS ? 64 : 16;
  const INCS = STRESS ? 200 : 50;
  it(
    `${AGENTS} agents × ${INCS} increments → exact total, consecutive versions`,
    async () => {
      const org = h.org();
      const { p } = await h.key(org);
      const okVersions: number[] = [];
      await h.bus.write(p, {
        topic: 'ctr',
        content: JSON.stringify({ n: 0 }),
        content_type: 'application/json',
        expected_version: 0,
      });
      const agent = async () => {
        for (let i = 0; i < INCS; i++) {
          for (;;) {
            const r = await h.bus.read(p, { topic: 'ctr', limit: 0 });
            const n = (JSON.parse(r.content!) as { n: number }).n;
            try {
              const w = await h.bus.write(p, {
                topic: 'ctr',
                content: JSON.stringify({ n: n + 1 }),
                content_type: 'application/json',
                expected_version: r.version,
              });
              okVersions.push(w.version);
              break;
            } catch (e) {
              if (!(e instanceof KernoError && e.code === 'VERSION_CONFLICT')) throw e;
            }
          }
        }
      };
      await Promise.all(Array.from({ length: AGENTS }, agent));
      const final = await h.bus.read(p, { topic: 'ctr', limit: 0 });
      expect(JSON.parse(final.content!).n).toBe(AGENTS * INCS);
      const sorted = [...okVersions].sort((a, b) => a - b);
      expect(new Set(sorted).size).toBe(sorted.length); // aucune version dupliquée
      for (let i = 1; i < sorted.length; i++) expect(sorted[i]).toBe(sorted[i - 1]! + 1); // consécutives (org dédiée)
      expect(sorted[0]).toBe(2);
      expect(final.version).toBe(AGENTS * INCS + 1);
    },
    CAS_TIMEOUT,
  );
});

describe('create once (M2-CA-02)', () => {
  it('32 concurrent creations with expected_version=0 → exactly one succeeds', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const codes = await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        codeOf(h.bus.write(p, { topic: 'once', content: `w${i}`, expected_version: 0 })),
      ),
    );
    expect(codes.filter((c) => c === 'OK')).toHaveLength(1);
    expect(codes.filter((c) => c === 'VERSION_CONFLICT')).toHaveLength(31);
  });
});

describe('conflict payload (M2-CA-03)', () => {
  it('returns current_version and the matching current state atomically', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'c', content: 'v1' });
    const w2 = await h.bus.write(p, { topic: 'c', content: 'v2' });
    const e = (await h.bus
      .write(p, { topic: 'c', content: 'x', expected_version: 1 })
      .catch((x) => x)) as KernoError;
    expect(e.code).toBe('VERSION_CONFLICT');
    expect(e.details.current_version).toBe(w2.version);
    expect((e.details.current as { content: string }).content).toBe('v2');
    expect((e.details.current as { truncated: boolean }).truncated).toBe(false);
    expect(e.details.current).toMatchObject({
      updated_at: expect.any(String),
      updated_by: expect.anything(),
    });
    expect(e.message).toBe(
      `topic 'c' is at version ${w2.version} (you sent 1): re-read, merge, retry with expected_version ${w2.version}`,
    );
    expect(e.retryable).toBe(true);
  });

  it('caps the joined current content at 16 KiB, flagged truncated, without splitting a character', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const big = `${'a'.repeat(CONFLICT_CONTENT_MAX_BYTES - 1)}é${'b'.repeat(4000)}`;
    await h.bus.write(p, { topic: 'big', content: big });
    const e = (await h.bus
      .write(p, { topic: 'big', content: 'x', expected_version: 9 })
      .catch((x) => x)) as KernoError;
    expect(e.code).toBe('VERSION_CONFLICT');
    const cur = e.details.current as { content: string; truncated: boolean };
    expect(cur.truncated).toBe(true);
    expect(cur.content).toBe('a'.repeat(CONFLICT_CONTENT_MAX_BYTES - 1));
    expect(Buffer.byteLength(cur.content)).toBeLessThanOrEqual(CONFLICT_CONTENT_MAX_BYTES);
  });

  it('without read permission, no content is disclosed (C-14)', async () => {
    const org = h.org();
    const { p: admin } = await h.key(org);
    const { p: writer } = await h.key(org, [{ pattern: 'c', perms: Perm.write }]);
    await h.bus.write(admin, { topic: 'c', content: 'secret' });
    const e = (await h.bus
      .write(writer, { topic: 'c', content: 'x', expected_version: 7 })
      .catch((x) => x)) as KernoError;
    expect(e.code).toBe('VERSION_CONFLICT');
    expect(e.details.current_version).toBe(1);
    expect(e.details.current).toBeUndefined();
    expect(JSON.stringify(e.toJSON())).not.toContain('secret');
  });

  it('expected_version mismatch on a missing topic reports version 0', async () => {
    const org = h.org();
    const { p } = await h.key(org);
    const e = (await h.bus
      .write(p, { topic: 'nope', content: 'x', expected_version: 3 })
      .catch((x) => x)) as KernoError;
    expect(e.code).toBe('VERSION_CONFLICT');
    expect(e.details.current_version).toBe(0);
  });

  it('require_cas organizations must pass expected_version except for creation', async () => {
    const org = h.org({ rcas: '1' });
    const { p } = await h.key(org);
    await h.bus.write(p, { topic: 'r', content: 'a' });
    const e = (await h.bus.write(p, { topic: 'r', content: 'b' }).catch((x) => x)) as KernoError;
    expect(e.code).toBe('INVALID_ARGUMENT');
    expect(e.details.reason).toBe('expected_version_required');
    expect((await h.bus.write(p, { topic: 'r', content: 'b', expected_version: 1 })).version).toBe(2);
  });
});
