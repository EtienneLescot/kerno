// Non-dérive des scripts Lua : le SHA-1 de chaque script assemblé est figé dans lua.lock.json
// (toute modification d'un script exige `pnpm lua:lock` et une revue).
import { readFileSync } from 'node:fs';
import { assemble, computeLock, LOCK_FILE, SCRIPTS } from '@kerno/bus';
import { describe, expect, it } from 'vitest';
import { harness } from '../helpers/bus.ts';

describe('Lua scripts lock', () => {
  it('lua.lock.json matches the assembled scripts', () => {
    expect(JSON.parse(readFileSync(LOCK_FILE, 'utf8'))).toEqual(computeLock());
  });

  it('every script declares its libraries and loads on the server', async () => {
    const h = harness();
    try {
      for (const name of Object.keys(SCRIPTS)) {
        const src = assemble(name);
        expect(src).toContain(`-- ${name}.lua`);
        const sha = (await h.redis.script('LOAD', src)) as string;
        expect(sha).toMatch(/^[0-9a-f]{40}$/);
      }
    } finally {
      await h.close();
    }
  });
});
