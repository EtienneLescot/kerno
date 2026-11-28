/**
 * Plugin Claude Code (integrations/claude-code) : manifestes cohérents, serveur MCP de prod, et la skill
 * ne cite que des outils qui existent dans le contrat.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONTRACT, SHOW_METHOD, SKILLS } from '../../packages/mcp/src/index.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../integrations/claude-code');
const json = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));

describe('plugin Claude Code', () => {
  it('place de marché et plugin cohérents', () => {
    const market = json('.claude-plugin/marketplace.json');
    const plugin = json('plugins/kerno/.claude-plugin/plugin.json');
    expect(market.plugins).toHaveLength(1);
    expect(market.plugins[0].name).toBe(plugin.name);
    expect(market.plugins[0].source).toBe('./plugins/kerno');
    expect(plugin.privacyPolicyUrl).toBe('https://kerno.md/confidentialite');
  });

  it('serveur MCP distant de prod, sans clé à copier', () => {
    const mcp = json('plugins/kerno/.mcp.json');
    expect(mcp.mcpServers.kerno).toEqual({ type: 'http', url: 'https://api.kerno.md/mcp' });
  });

  it('la skill et le hook ne citent que des outils du contrat', () => {
    const names = new Set(CONTRACT.tools.map((t) => t.name as string));
    const text =
      ['kerno-memory', 'kerno-show', 'kerno-review']
        .map((s) => readFileSync(join(root, `plugins/kerno/skills/${s}/SKILL.md`), 'utf8'))
        .join('\n') + readFileSync(join(root, 'plugins/kerno/hooks/hooks.json'), 'utf8');
    const cited = new Set(text.match(/\bmemory_[a-z_]+/g));
    expect(cited.size).toBeGreaterThan(3);
    for (const n of cited) expect(names.has(n), n).toBe(true);
  });

  it('les skills du plugin reprennent celles servies par le serveur MCP', () => {
    const served = (n: string) => SKILLS.find((s) => s.name === n)?.text;
    const local = (n: string) => readFileSync(join(root, `plugins/kerno/skills/${n}/SKILL.md`), 'utf8');
    expect(local('kerno-review')).toBe(served('kerno-review'));
    // kerno-memory : même description, consignes propres à Claude Code en plus (CLAUDE.md, /mcp).
    expect(local('kerno-memory').split('\n')[2]).toBe(served('kerno-memory')?.split('\n')[2]);
    for (const section of ['## Recall first', '## Save what lasts', '## Organize', '## Show', '## Never'])
      expect(local('kerno-memory')).toContain(section);
  });

  it('la skill kerno-show reprend mot pour mot la méthode servie par le serveur MCP', () => {
    const skill = readFileSync(join(root, 'plugins/kerno/skills/kerno-show/SKILL.md'), 'utf8');
    expect(skill).toContain(SHOW_METHOD.split('\n').slice(1).join('\n').trim());
    for (const s of ['kerno-show', 'kerno-review']) {
      const t = readFileSync(join(root, `plugins/kerno/skills/${s}/SKILL.md`), 'utf8');
      expect(t.startsWith(`---\nname: ${s}\ndescription: `), s).toBe(true);
    }
  });
});
