/** Formulations en français et en anglais : dates relatives, droits, accès des clés, phrases des partages et du journal. */
import type { Child } from './dom.ts';
import { h } from './dom.ts';
import { fmtList, locale, tr } from './i18n.ts';

// ------------------------------------------------------------------ dates

const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });

export function relTime(v: string | Date | null | undefined, never = tr({ fr: 'jamais', en: 'never' })) {
  if (!v) return never;
  const d = new Date(v);
  const s = (d.getTime() - Date.now()) / 1000;
  const a = Math.abs(s);
  if (a < 45) return tr({ fr: 'à l’instant', en: 'just now' });
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86_400) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 6 * 86_400) return rtf.format(Math.round(s / 86_400), 'day');
  return dayShort(d);
}

/** Jour court, sans article : « 3 nov. », « 3 Nov » (année si ce n'est pas l'année en cours). */
export function dayBare(v: string | Date) {
  const d = new Date(v);
  const year = d.getFullYear() !== new Date().getFullYear();
  return d.toLocaleDateString(locale, {
    day: 'numeric',
    month: 'short',
    ...(year ? { year: 'numeric' } : {}),
  });
}
/** Jour court précédé de son article : « le 3 nov. », « on 3 Nov ». */
export const dayShort = (v: string | Date) => tr({ fr: `le ${dayBare(v)}`, en: `on ${dayBare(v)}` });
export const dayLong = (v: string | Date) =>
  new Date(v).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
export const dateTime = (v: string | Date) =>
  new Date(v).toLocaleString(locale, { dateStyle: 'long', timeStyle: 'short' });
export const hhmm = (v: string | Date) =>
  new Date(v).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
export const monthYear = (d = new Date()) => {
  const m = d.toLocaleDateString(locale, { month: 'long', year: 'numeric' });
  return m.charAt(0).toUpperCase() + m.slice(1);
};
export const monthName = (d = new Date()) => d.toLocaleDateString(locale, { month: 'long' });

// ------------------------------------------------------------------ listes et droits

/** Liste localisée : « a, b et c », « a, b and c ». */
export const joinList = fmtList;

/** Ordre des bits : read=1, write=2, append=4, claim=8, admin=16. */
const BITS = ['read', 'write', 'append', 'claim', 'admin'] as const;
export type Perm = (typeof BITS)[number];
export const namesOf = (bits: number) => BITS.filter((_, i) => (bits & (1 << i)) !== 0);
export const bitsOf = (names: string[]) =>
  BITS.reduce((b, p, i) => (names.includes(p) ? b | (1 << i) : b), 0);

/** Ordre de lecture : du plus simple au plus fort. */
export const PERM_ORDER: Perm[] = ['read', 'append', 'write', 'claim', 'admin'];
export const PERM_LABEL: Record<Perm, string> = tr({
  fr: { read: 'Lire', append: 'Ajouter', write: 'Modifier', claim: 'Réserver', admin: 'Administrer' },
  en: { read: 'Read', append: 'Append', write: 'Write', claim: 'Claim', admin: 'Administer' },
});
const NOUN: Record<string, string> = tr({
  fr: {
    read: 'lecture',
    append: 'ajout',
    write: 'modification',
    claim: 'réservation',
    admin: 'administration',
  },
  en: { read: 'read', append: 'append', write: 'write', claim: 'claim', admin: 'administration' },
});
const VERB: Record<string, [string, string, string]> = tr({
  fr: {
    read: ['lire', 'lit', 'lisent'],
    append: ['ajouter', 'ajoute', 'ajoutent'],
    write: ['modifier', 'modifie', 'modifient'],
    claim: ['réserver', 'réserve', 'réservent'],
    admin: ['administrer', 'administre', 'administrent'],
  },
  en: {
    read: ['read', 'reads', 'read'],
    append: ['append', 'appends', 'append'],
    write: ['write', 'writes', 'write'],
    claim: ['claim', 'claims', 'claim'],
    admin: ['administer', 'administers', 'administer'],
  },
});
const sorted = (names: string[]) => PERM_ORDER.filter((p) => names.includes(p));
export const nouns = (names: string[]) => joinList(sorted(names).map((p) => NOUN[p]!));
/** Verbes conjugués : 0 infinitif, 1 3e personne du singulier, 2 du pluriel. */
export const verbs = (names: string[], form: 0 | 1 | 2) => joinList(sorted(names).map((p) => VERB[p]![form]));

const RWAC = ['read', 'write', 'append', 'claim'];
const isRwac = (n: string[]) => RWAC.every((p) => n.includes(p));
const isRead = (n: string[]) => n.length === 1 && n[0] === 'read';

/** Niveau d'un partage (chaque niveau comprend le précédent). */
export const SHARE_LEVELS = {
  read: ['read'],
  append: ['read', 'append'],
  write: ['read', 'append', 'write'],
} as const;

// ------------------------------------------------------------------ motifs

export interface Scope {
  pattern: string;
  permissions: string[];
}

/** Dossier couvert par une paire « x » + « x/* » (ou « x/* » seul) aux mêmes droits. */
function folderOf(scopes: Scope[]): { path: string; perms: string[] } | null {
  if (scopes.length === 1 && scopes[0]!.pattern.endsWith('/*'))
    return { path: scopes[0]!.pattern.slice(0, -2), perms: scopes[0]!.permissions };
  if (scopes.length !== 2) return null;
  const [a, b] = [...scopes].sort((x, y) => x.pattern.length - y.pattern.length) as [Scope, Scope];
  if (b.pattern !== `${a.pattern}/*` || a.permissions.join() !== b.permissions.join()) return null;
  return { path: a.pattern, perms: a.permissions };
}

/** Accès d'une clé, en quelques mots. */
export function describeScopes(scopes: Scope[]): Child {
  if (!scopes.length) return tr({ fr: 'Aucun accès', en: 'No access' });
  if (scopes.length === 1 && scopes[0]!.pattern === '*') {
    const n = scopes[0]!.permissions;
    if (isRwac(n))
      return n.includes('admin')
        ? tr({
            fr: 'Tout l’espace, administration comprise',
            en: 'Whole workspace, including administration',
          })
        : tr({ fr: 'Tout l’espace', en: 'Whole workspace' });
    if (isRead(n)) return tr({ fr: 'Lecture seule', en: 'Read only' });
    return tr({ fr: `Tout l’espace : ${nouns(n)}`, en: `Whole workspace: ${nouns(n)}` });
  }
  const f = folderOf(scopes);
  if (f)
    return tr({
      fr: ['Dossier ', h('code', {}, f.path), isRead(f.perms) ? ' en lecture' : ''],
      en: ['Folder ', h('code', {}, f.path), isRead(f.perms) ? ', read only' : ''],
    });
  if (scopes.length === 1)
    return [
      h('code', {}, scopes[0]!.pattern),
      tr({ fr: ` : ${nouns(scopes[0]!.permissions)}`, en: `: ${nouns(scopes[0]!.permissions)}` }),
    ];
  return tr({ fr: `${scopes.length} motifs`, en: `${scopes.length} patterns` });
}

/** « dans projet-x/spec », « dans tout l’espace » : complément de lieu d'un motif. */
export function where(pattern: string): Child {
  if (pattern === '*') return tr({ fr: 'dans tout l’espace', en: 'across the whole workspace' });
  return [
    tr({ fr: 'dans ', en: 'in ' }),
    h('code', {}, pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern),
  ];
}

// ------------------------------------------------------------------ espace créé à l'inscription

const PUBLIC_MAIL = new Set(
  (
    'gmail.com googlemail.com outlook.com outlook.fr hotmail.com hotmail.fr live.com live.fr msn.com ' +
    'yahoo.com yahoo.fr icloud.com me.com mac.com proton.me protonmail.com pm.me gmx.com gmx.fr gmx.de ' +
    'orange.fr wanadoo.fr free.fr sfr.fr neuf.fr laposte.net bbox.fr aol.com yandex.com zoho.com ' +
    'tutanota.com tuta.io mail.com fastmail.com hey.com numericable.fr club-internet.fr web.de'
  ).split(' '),
);
const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gouv', 'ac', 'gov', 'edu']);

const words = (s: string) =>
  s
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

/** Nom proposé pour l'espace : la société d'après le domaine, sinon la personne. */
export function spaceName(email: string) {
  const [local = '', domain = ''] = email.toLowerCase().split('@');
  if (!domain || PUBLIC_MAIL.has(domain))
    return words(local.split('+')[0] ?? '') || tr({ fr: 'Mon espace', en: 'My workspace' });
  const labels = domain.split('.');
  const i =
    labels.length >= 3 && SECOND_LEVEL.has(labels[labels.length - 2]!)
      ? labels.length - 3
      : labels.length - 2;
  return words(labels[Math.max(0, i)] ?? '') || tr({ fr: 'Mon espace', en: 'My workspace' });
}

/** Identifiant valide (`[a-z][a-z0-9-]{2,39}`) tiré d'un nom. */
export function slugify(name: string, max = 40) {
  let s = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!/^[a-z]/.test(s)) s = `${tr({ fr: 'espace', en: 'space' })}-${s}`.replace(/-+$/, '');
  s = s.slice(0, max).replace(/-+$/, '');
  return s.length >= 3 ? s : `${s}-${tr({ fr: 'esp', en: 'spc' })}`.slice(0, max);
}

/** Suffixe aléatoire : l'identifiant du premier espace, créé d'un clic, ne réserve pas le nom de la société. */
export function suffix(n = 4) {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => a[x % a.length]).join('');
}

export const initials = (s: string) =>
  s
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('') || '?';
