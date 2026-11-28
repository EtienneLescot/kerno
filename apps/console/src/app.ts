// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/**
 * État partagé de la console et services communs aux pages : utilisateur courant, navigation,
 * messages, annonces aux lecteurs d'écran et informations de navigation par espace.
 */
import { ApiError, get } from './api.ts';
import { append, type Child, clear, h } from './dom.ts';
import { type Pair, tr } from './i18n.ts';

export type Role = 'owner' | 'admin' | 'member';
export interface Org {
  id: string;
  name: string;
  slug: string;
  role: Role;
}
export interface Me {
  user_id: string;
  email: string;
  orgs: Org[];
}

export const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export const can = (o: Org, r: Role) => RANK[o.role] >= RANK[r];
export const ROLE_LABEL: Record<string, string> = tr({
  fr: { owner: 'Propriétaire', admin: 'Administrateur', member: 'Membre' },
  en: { owner: 'Owner', admin: 'Admin', member: 'Member' },
});

export const state: { me: Me | null } = { me: null };

// ------------------------------------------------------------------ navigation

let renderer: (focus: boolean) => Promise<void> = async () => {};
export const setRenderer = (f: (focus: boolean) => Promise<void>) => {
  renderer = f;
};

export function navigate(path: string, replace = false) {
  if (replace) history.replaceState(null, '', path);
  else if (path !== location.pathname + location.search) history.pushState(null, '', path);
  void renderer(true);
}
/** Nouveau rendu de la page courante (après une action), sans déplacer le focus. */
export const refresh = () => renderer(false);

export function link(path: string, content: Child, attrs: Record<string, string> = {}) {
  return h(
    'a',
    {
      href: path,
      ...attrs,
      onclick: ((e: MouseEvent) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        e.preventDefault();
        navigate(path);
      }) as EventListener,
    },
    content,
  );
}

/** Génération de rendu : les tâches de fond d'une page (sondages) s'arrêtent quand elle change. */
let generation = 0;
export const nextGeneration = () => ++generation;
export function every(ms: number, fn: () => Promise<boolean | undefined>) {
  const g = generation;
  const tick = async () => {
    if (g !== generation) return;
    let stop = false;
    try {
      stop = (await fn()) === true;
    } catch {
      /* nouvel essai au prochain passage */
    }
    if (!stop && g === generation) setTimeout(tick, ms);
  };
  setTimeout(tick, ms);
}
export const current = () => generation;

// ------------------------------------------------------------------ messages

export function notice(kind: 'ok' | 'error' | 'info', text: Child) {
  return h('p', { class: `notice ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, text);
}

/** Textes de la console pour les codes d'erreur de l'API (le détail renvoyé, pour développeurs, reste en anglais). */
const CODE_TEXT: Record<string, Pair<string>> = {
  INVALID_ARGUMENT: { fr: 'Valeur refusée', en: 'Invalid value' },
  FORBIDDEN: { fr: 'Action non autorisée', en: 'Action not allowed' },
  NOT_FOUND: { fr: 'Introuvable', en: 'Not found' },
  ALREADY_EXISTS: { fr: 'Existe déjà', en: 'Already exists' },
  UNAUTHENTICATED: {
    fr: 'Session expirée, reconnectez-vous',
    en: 'Your session has expired, please sign in again',
  },
  RATE_LIMITED: {
    fr: 'Trop de demandes, réessayez dans un instant',
    en: 'Too many requests, please try again in a moment',
  },
  UNAVAILABLE: { fr: 'Service momentanément indisponible', en: 'Service temporarily unavailable' },
  CONFLICT: { fr: 'Conflit, rechargez la page', en: 'Conflict, please reload the page' },
};

export function errorText(e: unknown) {
  if (e instanceof ApiError) {
    if (e.code === 'SPEND_CAP_REACHED')
      return tr({
        fr: 'Plafond de dépenses atteint : relevez-le dans Facturation pour reprendre.',
        en: 'Spending cap reached: raise it in Billing to resume.',
      });
    if (e.code === 'ORG_SUSPENDED')
      return tr({
        fr: 'Cet espace est en suppression programmée ou suspendu : il ne peut plus partager ni accepter de partage. Choisissez un autre espace.',
        en: 'This workspace is scheduled for deletion or suspended: it can no longer share or accept shares. Choose another workspace.',
      });
    if (e.code === 'ACCESS_RESTRICTED')
      return tr({
        fr: 'Kerno est en accès restreint pour le moment : ce compte n’est pas encore ouvert.',
        en: 'Kerno is in restricted access for now: this account is not open yet.',
      });
    const c = CODE_TEXT[e.code];
    return c ? tr({ fr: `${c.fr} : ${e.message}`, en: `${c.en}: ${e.message}` }) : `${e.message} (${e.code})`;
  }
  return String((e as Error)?.message ?? e);
}

/** Éléments affichés en tête de la page au prochain rendu (messages, secrets montrés une fois). */
let flash: Child[] = [];
export const pushFlash = (...c: Child[]) => {
  flash.push(...c);
};
export function takeFlash() {
  const f = flash;
  flash = [];
  return f;
}

/** Zone d'annonces polie (pied de page, persistante entre les rendus). */
let live: HTMLElement | null = null;
export const setLive = (el: HTMLElement) => {
  live = el;
};
export function announce(text: string) {
  if (!live) return;
  const el = live;
  el.textContent = '';
  setTimeout(() => {
    el.textContent = text;
  }, 60);
}

/** Exécute une action ; affiche l'erreur dans `slot`, ou rafraîchit la page avec un message. */
export async function act(slot: HTMLElement, fn: () => Promise<unknown>, ok?: string, again = true) {
  clear(slot);
  try {
    await fn();
    if (!again) {
      if (ok) append(slot, [notice('ok', ok)]);
      return true;
    }
    if (ok) {
      pushFlash(notice('ok', ok));
      announce(ok);
    }
    await refresh();
    return true;
  } catch (e) {
    append(slot, [notice('error', errorText(e))]);
    return false;
  }
}

// ------------------------------------------------------------------ configuration publique

const meta = (name: string, fallback: string) =>
  (document.querySelector(`meta[name="${name}"]`) as HTMLMetaElement | null)?.content || fallback;
export const mcpUrl = () => meta('kerno-mcp-url', 'https://api.kerno.md/mcp');
export const apiBase = () => `${new URL(mcpUrl()).origin}/v1`;
/** Facturation proposée par l'instance (balise posée par le control plane, absente en auto-hébergé). */
export const hasBilling = () => meta('kerno-billing', '') === 'on';
export const siteUrl = () => meta('kerno-site-url', 'https://kerno.md').replace(/\/+$/, '');

// ------------------------------------------------------------------ navigation par espace

export interface NavInfo {
  at: number;
  /** Une clé a déjà servi : le premier pas est franchi. */
  started: boolean;
  /** Étapes du premier pas faites (sur 3). */
  done: number;
  /** Partages entrants en attente (administrateurs). */
  pending: number;
  /**
   * Engagements dont le propriétaire, consommateur, peut encore se rétracter (contrat entier, offre à
   * l'usage), avec leur date limite : la console affiche alors « Renoncer au contrat ici ».
   */
  withdrawal: { scope: 'contract' | 'payg'; until: string }[];
}
const navCache = new Map<string, NavInfo>();
export const invalidateNav = (orgId: string) => {
  const n = navCache.get(orgId);
  if (n) n.at = 0;
};
/** « Plus tard » sur le premier pas : vaut jusqu'au rechargement de la page. */
export const skipped = new Set<string>();

export async function teamStepDone(o: Org) {
  const [members, invites] = await Promise.all([
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
    can(o, 'admin')
      ? get<any[]>(`/api/auth/organization/list-invitations?organizationId=${o.id}`).catch(() => [])
      : Promise.resolve([]),
  ]);
  return members.length > 1 || invites.some((i) => i.status === 'pending');
}

export async function navInfo(o: Org): Promise<NavInfo> {
  const prev = navCache.get(o.id);
  if (prev && Date.now() - prev.at < 30_000) return prev;
  const admin = can(o, 'admin');
  const [started, team, pending, withdrawal] = await Promise.all([
    prev?.started
      ? true
      : get<any[]>(`/api/cp/orgs/${o.id}/api-keys`).then((ks) => ks.some((k) => k.last_used_at)),
    prev?.started ? Promise.resolve(false) : teamStepDone(o).catch(() => false),
    admin
      ? get<any[]>(`/api/cp/orgs/${o.id}/shares?direction=inbound`)
          .then((xs) => xs.filter((x) => x.status === 'pending').length)
          .catch(() => 0)
      : Promise.resolve(0),
    can(o, 'owner') && hasBilling()
      ? get<{ withdrawal?: NavInfo['withdrawal'] }>(`/api/cp/orgs/${o.id}/billing`)
          .then((b) => b.withdrawal ?? [])
          .catch(() => [])
      : Promise.resolve([]),
  ]);
  const n = { at: Date.now(), started, done: 1 + (started ? 1 : 0) + (team ? 1 : 0), pending, withdrawal };
  navCache.set(o.id, n);
  return n;
}
export const markStarted = (orgId: string) => {
  const n = navCache.get(orgId);
  navCache.set(orgId, { at: Date.now(), done: 2, pending: 0, withdrawal: [], ...n, started: true });
};
