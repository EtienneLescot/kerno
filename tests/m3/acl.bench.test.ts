/**
 * M3-CA-14 : resolve p99 < 50 µs pour une org de 1 000 grants (chemins de profondeur 8) ;
 * compilation d'une org de 10 000 grants < 50 ms.
 */
import { compile, type GrantRow, resolve } from '@kerno/acl';
import { describe, expect, it } from 'vitest';
import { human, World } from './acl-world.ts';

function rnd(seed: number) {
  let x = seed;
  return () => {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    return x / 0x7fffffff;
  };
}

function grants(n: number, r: () => number): GrantRow[] {
  const out: GrantRow[] = [];
  const subjects = ['role:member', 'team:t1', 'team:t2', 'user:u1', 'user:u2', 'role:agent-service'];
  for (let i = 0; i < n; i++) {
    const depth = 1 + Math.floor(r() * 7);
    const segs = Array.from({ length: depth }, () => `s${Math.floor(r() * 6)}`);
    const pattern = r() < 0.7 ? `${segs.join('/')}/*` : segs.join('/');
    out.push({
      id: `g${i}`,
      pattern,
      effect: r() < 0.2 ? 'deny' : 'allow',
      perms: 1 + Math.floor(r() * 31),
      subject: subjects[Math.floor(r() * subjects.length)]!,
    });
  }
  return out;
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * p)]!;

describe('ACL : performance (M3-CA-14)', () => {
  it('resolve p99 < 50 µs (1 000 grants, profondeur 8)', () => {
    const r = rnd(42);
    const w = new World();
    const a = w.org('acme', { memberBaseline: 1, grants: grants(1000, r) });
    const p = human(a, 'member', 'u1', ['t1']);
    const paths = Array.from({ length: 2000 }, () =>
      Array.from({ length: 8 }, () => `s${Math.floor(r() * 6)}`).join('/'),
    );
    for (const x of paths) resolve(p, x, w); // échauffement JIT
    const samples: number[] = [];
    for (let round = 0; round < 10; round++) {
      for (const x of paths) {
        const t = process.hrtime.bigint();
        resolve(p, x, w);
        samples.push(Number(process.hrtime.bigint() - t) / 1000);
      }
    }
    const p99 = pct(samples, 0.99);
    console.log(`resolve p50=${pct(samples, 0.5).toFixed(1)}µs p99=${p99.toFixed(1)}µs`);
    expect(p99).toBeLessThan(50);
  });

  it('compilation de 10 000 grants < 50 ms', () => {
    const g = grants(10_000, rnd(7));
    const s = new World().org('big', { grants: g });
    compile(s); // échauffement
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      compile(s);
      times.push(performance.now() - t);
    }
    const best = Math.min(...times);
    console.log(`compile 10k: min=${best.toFixed(1)}ms`);
    expect(pct(times, 0.5)).toBeLessThan(50);
  });
});
