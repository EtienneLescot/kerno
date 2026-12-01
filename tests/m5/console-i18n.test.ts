/**
 * Console bilingue (français / anglais) : chaque texte de la console est une paire `{ fr, en }`
 * (`tr({ fr, en })`, ou une table `X_FR` doublée d'une table `X_EN`). Le compilateur impose déjà les
 * deux langues ; ce test vérifie en plus, sur le code source :
 *  - qu'aucune paire n'a de langue manquante, vide ou en trop, ni d'interpolation oubliée ;
 *  - que chaque table `X_FR` a sa table `X_EN` avec exactement les mêmes clés ;
 *  - qu'aucune chaîne française ne reste en dehors du côté `fr` d'une paire ;
 *  - que le côté anglais ne contient pas de français évident.
 * Et le choix de la langue (paramètre, préférence mémorisée, langues du navigateur).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { pickLang } from '../../apps/console/src/lang.ts';
import { consoleLang } from '../../apps/control/src/auth.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const src = join(root, 'apps/console/src');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}
const sources = files(src).map((f) => {
  const text = readFileSync(f, 'utf8');
  return { file: relative(root, f), sf: ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true) };
});

const where = (sf: ts.SourceFile, n: ts.Node) =>
  `${relative(root, sf.fileName)}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
const propName = (p: ts.ObjectLiteralElementLike) =>
  p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;

/** Objet `{ fr, en }` (argument de tr() ou valeur typée Pair). */
const isPair = (n: ts.Node): n is ts.ObjectLiteralExpression =>
  ts.isObjectLiteralExpression(n) &&
  n.properties.length > 0 &&
  n.properties.some((p) => propName(p) === 'fr') &&
  n.properties.every((p) => ['fr', 'en'].includes(propName(p) ?? ''));

/** Textes littéraux d'une expression (chaînes et morceaux de gabarits), en profondeur. */
function texts(n: ts.Node): string[] {
  const out: string[] = [];
  const visit = (x: ts.Node) => {
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) out.push(x.text);
    else if (ts.isTemplateExpression(x)) {
      out.push(x.head.text, ...x.templateSpans.map((s) => s.literal.text));
      for (const s of x.templateSpans) visit(s.expression);
      return;
    }
    ts.forEachChild(x, visit);
  };
  visit(n);
  return out;
}
/** Expressions interpolées des gabarits d'une valeur (pour comparer fr et en). */
function interpolations(n: ts.Node): string[] {
  const out: string[] = [];
  const visit = (x: ts.Node) => {
    if (ts.isTemplateExpression(x)) for (const s of x.templateSpans) out.push(s.expression.getText());
    ts.forEachChild(x, visit);
  };
  visit(n);
  return out.sort();
}

/** Indices de français : accents, apostrophe typographique, guillemets, mots outils courants. */
const FRENCH =
  /[àâçéèêëîïôûùüÿœæÀÂÇÉÈÊËÎÏÔÛÙÜŸŒ«»]|(^|[^\p{L}])(l|d|j|n|s|c|qu)’|\b(le|la|les|des|du|une|un|et|ou|pour|dans|avec|sur|sans|vous|votre|vos|nous|est|sont|aucun|aucune|tout|tous|toutes|clé|clés|espace|partage|droit|droits|membre|membres|jamais|Annuler|Enregistrer|Supprimer|Ajouter|Retirer)\b/iu;
/** Valeurs neutres admises hors paire (noms propres, code, unités). */
const NEUTRAL = new Set(['Français']);
/** Noms de produits qui ressemblent à du français (« Le Chat » de Mistral AI, son adresse). */
const PRODUCTS = /Le Chat|le-chat/g;

function isFrSide(n: ts.Node): boolean {
  // Identifiants techniques (ancres de page) : pas du texte affiché.
  if (ts.isPropertyAssignment(n.parent) && propName(n.parent) === 'id') return true;
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isPropertyAssignment(p) && propName(p) === 'fr' && isPair(p.parent)) return true;
    // Table française déclarée à part (ACTIONS_FR) : son double anglais est contrôlé plus bas.
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && /_FR$/.test(p.name.text)) return true;
  }
  return false;
}
const isModuleDecl = (n: ts.Node) => ts.isImportDeclaration(n) || ts.isExportDeclaration(n);

describe('console bilingue : paires fr / en', () => {
  it('chaque appel tr() reçoit une paire complète, non vide, aux mêmes interpolations', () => {
    const problems: string[] = [];
    let pairs = 0;
    for (const { sf } of sources)
      sf.forEachChild(function visit(n): void {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'tr') {
          const arg = n.arguments[0];
          if (n.arguments.length !== 1 || !arg) problems.push(`${where(sf, n)} : tr() sans argument unique`);
          else if (!ts.isObjectLiteralExpression(arg)) {
            // tr(OUTCOME[x]!) : la table est vérifiée comme paires par ailleurs.
            if (!ts.isNonNullExpression(arg) && !ts.isElementAccessExpression(arg))
              problems.push(`${where(sf, n)} : tr() attend un littéral { fr, en }`);
          } else {
            pairs++;
            const names = arg.properties.map(propName);
            if (names.length !== 2 || !names.includes('fr') || !names.includes('en'))
              problems.push(`${where(sf, n)} : clés ${JSON.stringify(names)} au lieu de fr et en`);
            const fr = arg.properties.find((p) => propName(p) === 'fr');
            const en = arg.properties.find((p) => propName(p) === 'en');
            if (fr && en && ts.isPropertyAssignment(fr) && ts.isPropertyAssignment(en)) {
              for (const [l, p] of [
                ['fr', fr],
                ['en', en],
              ] as const) {
                const v = p.initializer;
                if ((ts.isStringLiteral(v) || ts.isNoSubstitutionTemplateLiteral(v)) && !v.text.trim())
                  problems.push(`${where(sf, v)} : texte ${l} vide`);
              }
              // Valeurs affichées : même expression des deux côtés (à la langue près : c.fr / c.en),
              // ou contenue dans l'autre (formatage propre à une langue). Les accords (pluriels,
              // articles), qui contiennent des chaînes, peuvent différer.
              const shown = (x: ts.Node) =>
                interpolations(x)
                  .filter((e) => !/['"`]/.test(e))
                  .map((e) => e.replace(/\.(fr|en)\b/g, '.<lang>'));
              const a = shown(fr.initializer);
              const b = shown(en.initializer);
              const all = (x: ts.Node) => interpolations(x).map((e) => e.replace(/\.(fr|en)\b/g, '.<lang>'));
              for (const x of a)
                if (!all(en.initializer).some((y) => y.includes(x)))
                  problems.push(`${where(sf, en)} : interpolation \${${x}} absente en anglais`);
              for (const x of b)
                if (!all(fr.initializer).some((y) => y.includes(x)))
                  problems.push(`${where(sf, fr)} : interpolation \${${x}} absente en français`);
            }
          }
        }
        ts.forEachChild(n, visit);
      });
    expect(problems).toEqual([]);
    expect(pairs).toBeGreaterThan(400);
  });

  it('chaque table X_FR a sa table X_EN avec exactement les mêmes clés, toutes renseignées', () => {
    const tables = new Map<string, Map<string, string>>();
    for (const { sf } of sources)
      sf.forEachChild(function visit(n): void {
        if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          /_(FR|EN)$/.test(n.name.text) &&
          n.initializer &&
          ts.isObjectLiteralExpression(n.initializer)
        ) {
          const m = new Map<string, string>();
          for (const p of n.initializer.properties)
            if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer))
              m.set(propName(p) ?? '?', p.initializer.text);
          tables.set(`${relative(root, sf.fileName)}#${n.name.text}`, m);
        }
        ts.forEachChild(n, visit);
      });
    expect(tables.size).toBeGreaterThan(0);
    for (const [k, fr] of tables) {
      if (!k.endsWith('_FR')) continue;
      const en = tables.get(k.replace(/_FR$/, '_EN'));
      expect(en, `${k} sans table anglaise`).toBeDefined();
      expect([...en!.keys()].sort(), k).toEqual([...fr.keys()].sort());
      for (const [key, v] of [...fr, ...en!]) expect(v.trim(), `${k} : ${key}`).not.toBe('');
    }
  });

  it('les tables de paires (codes d’erreur, issues, pages du site) ont les deux langues', () => {
    const problems: string[] = [];
    for (const { sf } of sources)
      sf.forEachChild(function visit(n): void {
        if (isPair(n)) {
          const names = n.properties.map(propName);
          if (names.length !== 2 || !names.includes('en'))
            problems.push(`${where(sf, n)} : paire ${JSON.stringify(names)}`);
        }
        ts.forEachChild(n, visit);
      });
    expect(problems).toEqual([]);
  });

  it('aucune chaîne française hors du côté fr d’une paire', () => {
    const leaks: string[] = [];
    for (const { sf } of sources)
      sf.forEachChild(function visit(n): void {
        if (isModuleDecl(n)) return;
        if (
          (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) &&
          !isFrSide(n)
        ) {
          for (const t of ts.isTemplateExpression(n)
            ? texts(n).filter((_, i) => i <= n.templateSpans.length)
            : [n.text])
            if (FRENCH.test(t.replace(PRODUCTS, '')) && !NEUTRAL.has(t))
              leaks.push(`${where(sf, n)} : ${JSON.stringify(t)}`);
          if (!ts.isTemplateExpression(n)) return;
        }
        ts.forEachChild(n, visit);
      });
    expect(leaks).toEqual([]);
  });
});

describe('console bilingue : choix de la langue', () => {
  it('paramètre ?lang, puis préférence mémorisée, puis langues du navigateur (fr* → fr, sinon en)', () => {
    expect(pickLang('en', 'fr', ['fr-FR'])).toBe('en');
    expect(pickLang('FR', 'en', ['en-US'])).toBe('fr');
    expect(pickLang('de', 'en', ['fr-FR'])).toBe('en');
    expect(pickLang(null, 'fr', ['en-US'])).toBe('fr');
    expect(pickLang(null, 'xx', ['fr-CA', 'en'])).toBe('fr');
    expect(pickLang(null, null, ['fr'])).toBe('fr');
    expect(pickLang(null, null, ['en-GB', 'fr-FR'])).toBe('en');
    expect(pickLang(null, null, ['de-DE'])).toBe('en');
    expect(pickLang(null, null, [])).toBe('en');
    expect(pickLang('', null, ['fr-BE'])).toBe('fr');
  });
});

describe('serveur : langue des e-mails et messages de la console', () => {
  const hd = (o: Record<string, string>) => new Headers(o);
  it('lang explicite, puis en-tête x-kerno-lang, puis Accept-Language (poids q), sinon français', () => {
    expect(consoleLang('en', hd({ 'accept-language': 'fr-FR' }))).toBe('en');
    expect(consoleLang('fr', hd({ 'x-kerno-lang': 'en' }))).toBe('fr');
    expect(consoleLang(undefined, hd({ 'x-kerno-lang': 'en', 'accept-language': 'fr' }))).toBe('en');
    expect(consoleLang('de', hd({ 'accept-language': 'en-US,en;q=0.9' }))).toBe('en');
    expect(consoleLang(null, hd({ 'accept-language': 'de-DE,fr;q=0.9' }))).toBe('en');
    expect(consoleLang(null, hd({ 'accept-language': 'en;q=0.5, fr-CA;q=0.8' }))).toBe('fr');
    expect(consoleLang(null, hd({ 'accept-language': '*' }))).toBe('fr');
    expect(consoleLang(null, hd({}))).toBe('fr');
    expect(consoleLang(null, null)).toBe('fr');
  });
});
