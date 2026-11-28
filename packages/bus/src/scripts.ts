/**
 * Assemblage des scripts Lua (SPEC §2.1) : chaque script déclare ses bibliothèques par
 * `-- @include time meter stream` ; elles sont concaténées en tête au chargement.
 * Le SHA-1 de chaque script assemblé est figé dans lua.lock.json (test de non-dérive).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const LUA_DIR = fileURLToPath(new URL('../lua/', import.meta.url));
export const LOCK_FILE = fileURLToPath(new URL('../lua.lock.json', import.meta.url));

export const SCRIPTS = {
  admit: 7,
  write: 14,
  read: 8,
  append: 13,
  claim: 9,
  release: 3,
  delete: 9,
  sweep_one: 7,
  meter_ops: 4,
  meter_roll: 1,
} as const;
export type ScriptName = keyof typeof SCRIPTS;

export function assemble(name: string): string {
  const src = readFileSync(`${LUA_DIR}${name}.lua`, 'utf8');
  const m = /^-- @include ([a-z ]+)\n/.exec(src);
  if (!m) return src;
  const libs = m[1]!
    .trim()
    .split(/\s+/)
    .map((l) => readFileSync(`${LUA_DIR}lib/${l}.lua`, 'utf8'));
  return `${libs.join('\n')}\n${src}`;
}

export const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');

export function computeLock(): Record<string, string> {
  return Object.fromEntries(
    Object.keys(SCRIPTS)
      .sort()
      .map((n) => [n, sha1(assemble(n))]),
  );
}

export type Raw = (string | number | null | Raw[])[];
export type ScriptRun = (name: ScriptName, keys: string[], args: (string | number)[]) => Promise<Raw>;

interface Definer {
  defineCommand(name: string, def: { numberOfKeys: number; lua: string }): void;
}

/** Enregistre les scripts (EVALSHA avec repli EVAL) sur une connexion et retourne l'exécuteur. */
export function scriptRunner(redis: Definer): ScriptRun {
  const r = redis as unknown as Record<string, (...a: string[]) => Promise<Raw>> & { __knDefined?: boolean };
  if (!r.__knDefined) {
    for (const [name, n] of Object.entries(SCRIPTS))
      redis.defineCommand(`kn_${name}`, { numberOfKeys: n, lua: assemble(name) });
    Object.defineProperty(r, '__knDefined', { value: true });
  }
  return async (name, keys, args) => {
    if (keys.length !== SCRIPTS[name]) throw new Error(`${name}: expected ${SCRIPTS[name]} keys`);
    return r[`kn_${name}`]!.call(redis, ...keys, ...args.map(String));
  };
}
