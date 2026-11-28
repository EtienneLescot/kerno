/** Choix de la langue de la console, sans dépendance au DOM (testé par tests/m5/console-i18n.test.ts). */

export type Lang = 'fr' | 'en';
export const LANGS: readonly Lang[] = ['fr', 'en'];
export const STORAGE_KEY = 'kerno.lang';

/** Une valeur par langue : aucune ne peut manquer (vérifié par le compilateur). */
export interface Pair<T> {
  fr: T;
  en: T;
}

export const isLang = (v: unknown): v is Lang => v === 'fr' || v === 'en';

/** Langue retenue : paramètre explicite, puis préférence mémorisée, puis langues du navigateur. */
export function pickLang(param: string | null, stored: string | null, languages: readonly string[]): Lang {
  const p = param?.trim().toLowerCase();
  if (isLang(p)) return p;
  if (isLang(stored)) return stored;
  for (const l of languages) {
    const x = l.toLowerCase();
    if (x === 'fr' || x.startsWith('fr-')) return 'fr';
    if (x) return 'en';
  }
  return 'en';
}
