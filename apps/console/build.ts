/**
 * Build de la console : esbuild → dist/app.js (ESM minifié, cible navigateurs 2023), copie de
 * index.html, de la feuille console.css, des polices et des icônes de la marque. `--watch` pour le développement.
 * Variables : CONSOLE_MCP_URL (balise meta kerno-mcp-url, défaut https://api.kerno.md/mcp).
 * Le logotype pixel est inscrit dans app.js (tracés tirés de kerno-logotype.svg) pour suivre la couleur
 * du thème ; l'adresse du site public (pages légales) vient de CONSOLE_SITE_URL (défaut https://kerno.md).
 */
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, 'dist');
const watch = process.argv.includes('--watch');

const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** Tracés du logotype : pixels 1×1 fusionnés par ligne, couleur principale et pixel d'accent. */
async function logoPaths() {
  const svg = await readFile(join(here, 'kerno-logotype.svg'), 'utf8');
  const byFill = new Map<string, Map<number, number[]>>();
  let n = 0;
  for (const m of svg.matchAll(
    /<rect x="(\d+)" y="(\d+)" width="1" height="1" fill="(#[0-9A-Fa-f]{6})"\s*\/>/g,
  )) {
    const rows = byFill.get(m[3]!.toUpperCase()) ?? new Map<number, number[]>();
    byFill.set(m[3]!.toUpperCase(), rows);
    const y = Number(m[2]);
    rows.set(y, [...(rows.get(y) ?? []), Number(m[1])]);
    n++;
  }
  if (n !== (svg.match(/<rect /g) ?? []).length || byFill.size !== 2)
    throw new Error('kerno-logotype.svg : format inattendu (pixels 1×1, deux couleurs)');
  const path = (rows: Map<number, number[]> | undefined) => {
    let d = '';
    for (const [y, xs] of [...(rows ?? [])].sort((a, b) => a[0] - b[0])) {
      xs.sort((a, b) => a - b);
      for (let i = 0; i < xs.length; ) {
        let j = i;
        while (xs[j + 1] === xs[j]! + 1) j++;
        const w = j - i + 1;
        d += `M${xs[i]} ${y}h${w}v1h-${w}z`;
        i = j + 1;
      }
    }
    return d;
  };
  return { main: path(byFill.get('#FFFFFF')), accent: path(byFill.get('#5CFF8A')) };
}

// Dossier repris de zéro : aucun fichier d'une version précédente n'est servi.
if (!watch) await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const mcpUrl = process.env.CONSOLE_MCP_URL ?? 'https://api.kerno.md/mcp';
/** Site public (pages légales, guides) : CONSOLE_SITE_URL, défaut https://kerno.md. */
const siteUrl = process.env.CONSOLE_SITE_URL ?? 'https://kerno.md';
const html = (await readFile(join(here, 'index.html'), 'utf8')).replace(
  '<meta name="description"',
  `<meta name="kerno-mcp-url" content="${attr(mcpUrl)}" />\n    <meta name="kerno-site-url" content="${attr(siteUrl)}" />\n    <meta name="description"`,
);
await writeFile(join(out, 'index.html'), html);
for (const f of ['console.css', 'favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'kerno-logotype.svg'])
  await copyFile(join(here, f), join(out, f));
// Polices auto-hébergées (Inter, Inter Tight, JetBrains Mono, licences OFL) : aucune requête vers un tiers.
await cp(join(here, 'fonts'), join(out, 'fonts'), { recursive: true });

const logo = await logoPaths();
const opts: esbuild.BuildOptions = {
  entryPoints: [join(here, 'src/main.ts')],
  outfile: join(out, 'app.js'),
  bundle: true,
  format: 'esm',
  target: ['es2022', 'chrome115', 'firefox115', 'safari16'],
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  legalComments: 'none',
  logLevel: 'info',
  define: { __LOGO_MAIN__: JSON.stringify(logo.main), __LOGO_ACCENT__: JSON.stringify(logo.accent) },
};
if (watch) await (await esbuild.context(opts)).watch();
else await esbuild.build(opts);
