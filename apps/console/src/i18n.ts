/**
 * Langue de la console (français ou anglais), sans dépendance.
 *  - Choix : paramètre `?lang=fr|en` (le site l'envoie depuis ses pages anglaises), sinon préférence
 *    mémorisée (`kerno.lang`), sinon `navigator.languages` (fr* → français, sinon anglais).
 *  - Fixée pour la durée de la page : changer de langue recharge la page (les libellés calculés au
 *    chargement des modules suivent donc toujours la langue courante).
 *  - Textes : paires `tr({ fr, en })` à côté du code. Le type impose les deux langues ; le test
 *    tests/m5/console-i18n.test.ts vérifie en plus qu'aucune paire n'est vide ni incomplète et
 *    qu'aucune chaîne française ne reste hors d'une paire.
 *  - Formats (dates, nombres, montants, listes) : Intl avec la locale 'fr-FR' ou 'en-GB'.
 */

import { isLang, LANGS, type Lang, type Pair, pickLang, STORAGE_KEY } from './lang.ts';

export { type Lang, LANGS, type Pair, pickLang };

function storedLang(): string | null {
  try {
    return globalThis.localStorage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}
function remember(l: Lang) {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, l);
  } catch {
    /* stockage indisponible : le choix vaut pour la page */
  }
}

function detect(): Lang {
  if (typeof location === 'undefined') return 'fr';
  const url = new URL(location.href);
  const param = url.searchParams.get('lang');
  const nav = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
  const l = pickLang(param, storedLang(), nav.filter(Boolean));
  if (param !== null) {
    // Choix explicite (lien du site, sélecteur) : mémorisé, puis retiré de l'adresse.
    if (isLang(param.trim().toLowerCase())) remember(l);
    url.searchParams.delete('lang');
    try {
      history.replaceState(history.state, '', url.pathname + url.search + url.hash);
    } catch {
      /* adresse laissée telle quelle */
    }
  }
  return l;
}

export const lang: Lang = detect();
export const locale = lang === 'fr' ? 'fr-FR' : 'en-GB';

/** Texte (ou contenu) dans la langue courante. */
export function tr<T>(p: Pair<T>): T {
  return p[lang];
}

/** Change de langue : mémorise le choix et recharge la page à la même adresse avec `?lang=`. */
export function switchLang(l: Lang) {
  remember(l);
  const url = new URL(location.href);
  url.searchParams.set('lang', l);
  location.assign(url.href);
}

export const LANG_NAME: Record<Lang, string> = { fr: 'Français', en: 'English' };

// ------------------------------------------------------------------ pages du site

/** Pages du site public : françaises à la racine, anglaises sous /en/. */
const SITE: Record<string, Pair<string>> = {
  home: { fr: '/', en: '/en/' },
  terms: { fr: '/cgu/', en: '/en/terms/' },
  privacy: { fr: '/confidentialite/', en: '/en/privacy/' },
  dpa: { fr: '/dpa/', en: '/en/dpa/' },
  legal: { fr: '/mentions-legales/', en: '/en/legal-notice/' },
  security: { fr: '/securite/', en: '/en/security/' },
  export: { fr: '/export/', en: '/en/export/' },
  claude: { fr: '/claude/', en: '/en/claude/' },
  antigravity: { fr: '/antigravity/', en: '/en/antigravity/' },
  chatgpt: { fr: '/chatgpt/', en: '/en/chatgpt/' },
  leChat: { fr: '/le-chat/', en: '/en/le-chat/' },
  guides: { fr: '/guides/', en: '/en/guides/' },
  withdrawal: { fr: '/retractation/', en: '/en/withdrawal/' },
};
export type SitePage =
  | 'home'
  | 'terms'
  | 'privacy'
  | 'dpa'
  | 'legal'
  | 'security'
  | 'export'
  | 'claude'
  | 'antigravity'
  | 'chatgpt'
  | 'leChat'
  | 'guides'
  | 'withdrawal';
export const sitePath = (p: SitePage) => SITE[p]![lang];

// ------------------------------------------------------------------ formats

export const fmtList = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? '') : new Intl.ListFormat(locale, { type: 'conjunction' }).format(xs);
export const fmtPercent = (n: number) => tr({ fr: `${n} %`, en: `${n}%` });

/** Nom du document et attributs de langue : appelé au démarrage, avant le premier rendu. */
export function applyDocumentLang() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang;
  const desc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (desc)
    desc.content = tr({
      fr: 'Console Kerno : l’espace de travail headless, hébergé en France.',
      en: 'Kerno console: the headless workspace, hosted in France.',
    });
  const skip = document.querySelector<HTMLAnchorElement>('a.skip');
  if (skip) skip.textContent = tr({ fr: 'Aller au contenu', en: 'Skip to content' });
  const loading = document.querySelector('#app > .loading');
  if (loading) loading.textContent = tr({ fr: 'Chargement…', en: 'Loading…' });
}
