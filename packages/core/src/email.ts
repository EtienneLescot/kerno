/** Adresse électronique plausible (le format exact est vérifié par l'envoi du lien, pas ici). */
export const isEmail = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
