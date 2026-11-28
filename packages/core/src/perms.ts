/** Permissions en bitmask (SPEC §3.1, ADR-10). */
export const Perm = { read: 1, write: 2, append: 4, claim: 8, admin: 16 } as const;
export type PermName = keyof typeof Perm;
export const ALL = 31;
export const PERM_NAMES: PermName[] = ['read', 'write', 'append', 'claim', 'admin'];

export function normalize(bits: number): number {
  return bits & Perm.admin ? ALL : bits & ALL;
}

export function has(bits: number, p: PermName): boolean {
  return (normalize(bits) & Perm[p]) !== 0;
}

export function toNames(bits: number): PermName[] {
  const n = normalize(bits);
  return PERM_NAMES.filter((p) => (n & Perm[p]) !== 0);
}

export function fromNames(names: readonly string[]): number {
  let b = 0;
  for (const n of names) {
    const v = (Perm as Record<string, number>)[n];
    if (v === undefined) throw new Error(`unknown permission ${n}`);
    b |= v;
  }
  return b;
}
