/**
 * Skills servies par le serveur MCP (extension io.modelcontextprotocol/skills, MCP 2026-07-28) :
 * claude.ai, Desktop et tout client compatible les reçoivent avec le connecteur, sans plugin.
 * Chaque skill est un seul fichier SKILL.md exposé en ressource skill://<nom>/SKILL.md.
 * kerno-show est construite à partir de show-method.md (source unique de la méthode).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');

export const SHOW_METHOD = read('./show-method.md');

const SHOW_DESCRIPTION =
  'Show the user what Kerno memory holds, reliably and the same way every time. Use when the user asks to see, check, inspect or correct what is remembered ("show me what Kerno knows about X", "what is in memory", "history of", "what changed", "which version", "is this still up to date"), and before editing, restoring or deleting a Kerno topic for them.';

export interface ServedSkill {
  name: string;
  description: string;
  uri: string;
  text: string;
  size: number;
  digest: string;
}

/** Frontmatter YAML minimal (clés « nom: valeur » sur une ligne), suffisant pour nos SKILL.md. */
export function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!m) throw new Error('SKILL.md without frontmatter');
  const out: Record<string, string> = {};
  for (const line of (m[1] as string).split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function skill(text: string): ServedSkill {
  const fm = frontmatter(text);
  const name = fm.name as string;
  const bytes = Buffer.from(text, 'utf8');
  return {
    name,
    description: fm.description as string,
    uri: `skill://${name}/SKILL.md`,
    text,
    size: bytes.length,
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
  };
}

export const SKILLS: ServedSkill[] = [
  skill(read('./skills/kerno-memory/SKILL.md')),
  skill(`---\nname: kerno-show\ndescription: ${SHOW_DESCRIPTION}\n---\n\n${SHOW_METHOD}`),
  skill(read('./skills/kerno-review/SKILL.md')),
  skill(read('./skills/kerno-consolidate/SKILL.md')),
  skill(read('./skills/kerno-import/SKILL.md')),
  skill(read('./skills/kerno-templates/SKILL.md')),
];

/** Entrée Skill (skills/list, skills/get) : frontmatter verbatim et manifeste complet. */
export const skillEntry = (s: ServedSkill) => ({
  uri: s.uri,
  frontmatter: frontmatter(s.text),
  resources: [{ uri: s.uri, digest: s.digest, size: s.size }],
});

/** Ressource (resources/list) : les clients sans l'extension voient des ressources ordinaires. */
export const skillResource = (s: ServedSkill) => ({
  uri: s.uri,
  name: s.name,
  title: s.name,
  description: s.description,
  mimeType: 'text/markdown',
  size: s.size,
});
