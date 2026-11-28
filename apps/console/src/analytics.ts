/**
 * Mesure d'audience (PostHog EU Cloud), uniquement après consentement explicite.
 *  - Avant consentement : aucun appel à PostHog, aucun identifiant stocké. Seul le choix
 *    lui-même est mémorisé (`kerno.consent`), ce qui ne requiert pas de consentement.
 *  - Après consentement : identifiant aléatoire local (jamais l'id utilisateur ni l'e-mail),
 *    événements anonymes (`$process_person_profile: false`), pas d'autocapture, pas de replay,
 *    URL réduite au gabarit de route (`/orgs/:org/keys`), sans paramètres de requête.
 *  - Le client est un simple POST (pas de SDK) : la console reste légère et la CSP stricte.
 */
import { h } from './dom.ts';
import { tr } from './i18n.ts';

interface Config {
  enabled: boolean;
  key?: string;
  host?: string;
}

const CONSENT = 'kerno.consent';
const DID = 'kerno.aid';

let cfg: Config = { enabled: false };
let banner: HTMLElement | null = null;

const store = {
  get(k: string) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* stockage indisponible : le choix vaut pour la page */
    }
  },
  del(k: string) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* rien */
    }
  },
};

// Recommandations CNIL : redemander le choix au bout de 6 mois, identifiant de mesure 13 mois au plus.
const DAY = 86_400_000;
export const CONSENT_TTL = 182 * DAY;
export const ID_TTL = 395 * DAY;

/** Valeur horodatée « valeur|epoch ms » ; null (et effacée) si absente, illisible ou expirée. */
function dated(k: string, ttl: number): string | null {
  const raw = store.get(k);
  if (!raw) return null;
  const i = raw.lastIndexOf('|');
  const at = i > 0 ? Number(raw.slice(i + 1)) : Number.NaN;
  if (!Number.isFinite(at) || Date.now() - at > ttl || at > Date.now() + DAY) {
    store.del(k);
    return null;
  }
  return raw.slice(0, i);
}

export const consent = () => {
  const v = dated(CONSENT, CONSENT_TTL);
  if (v === 'granted' || v === 'denied') return v;
  if (v === null) store.del(DID);
  return null;
};
const active = () => cfg.enabled && !!cfg.key && !!cfg.host && consent() === 'granted';

function distinctId() {
  let id = dated(DID, ID_TTL);
  if (!id) {
    id = crypto.randomUUID();
    store.set(DID, `${id}|${Date.now()}`);
  }
  return id;
}

/** Gabarit de route : ni slug d'organisation, ni identifiant d'invitation, ni paramètres. */
export function routeTemplate(path: string) {
  return (
    path
      .replace(/^\/orgs\/[^/]+/, '/orgs/:org')
      .replace(/^\/invitations\/[^/]+/, '/invitations/:id')
      .replace(/\/+$/, '') || '/'
  );
}

export function track(event: string, props: Record<string, string | number | boolean> = {}) {
  if (!active()) return;
  const route = routeTemplate(location.pathname);
  void fetch(`${cfg.host}/i/v0/e/`, {
    method: 'POST',
    credentials: 'omit',
    keepalive: true,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      api_key: cfg.key,
      event,
      distinct_id: distinctId(),
      properties: {
        ...props,
        $process_person_profile: false,
        $current_url: `${location.origin}${route}`,
        $pathname: route,
        $screen_width: screen.width,
        $lib: 'kerno-console',
      },
    }),
  }).catch(() => {});
}

export const pageview = () => track('$pageview');

function choose(v: 'granted' | 'denied') {
  store.set(CONSENT, `${v}|${Date.now()}`);
  if (v === 'denied') store.del(DID);
  banner?.remove();
  banner = null;
  if (v === 'granted') pageview();
}

/** Bandeau de choix (Accepter / Refuser à égalité), rouvrable depuis le pied de page. */
export function openConsent() {
  if (!cfg.enabled || banner) return;
  banner = h(
    'section',
    { class: 'consent', 'aria-labelledby': 'consent-title', role: 'region' },
    h('h2', { id: 'consent-title' }, tr({ fr: 'Mesure d’audience', en: 'Usage analytics' })),
    h(
      'p',
      {},
      tr({
        fr: 'Avec votre accord, Kerno mesure l’usage de la console (pages vues, sans contenu ni données personnelles) avec PostHog, hébergé dans l’Union européenne. Aucun cookie n’est déposé. Vous pouvez changer d’avis à tout moment depuis le pied de page.',
        en: 'With your consent, Kerno measures how the console is used (page views, without content or personal data) with PostHog, hosted in the European Union. No cookies are set. You can change your mind at any time from the page footer.',
      }),
    ),
    h(
      'div',
      { class: 'actions' },
      h(
        'button',
        { type: 'button', class: 'btn secondary', onclick: () => choose('denied') },
        tr({ fr: 'Refuser', en: 'Decline' }),
      ),
      h(
        'button',
        { type: 'button', class: 'btn secondary', onclick: () => choose('granted') },
        tr({ fr: 'Accepter', en: 'Accept' }),
      ),
    ),
  );
  document.body.appendChild(banner);
}

/** Lien de pied de page pour revoir son choix (vide si la mesure est désactivée). */
export function consentLink() {
  return cfg.enabled
    ? h(
        'button',
        {
          type: 'button',
          class: 'btn link',
          onclick: () => {
            store.del(CONSENT);
            store.del(DID);
            openConsent();
            (banner?.querySelector('button') as HTMLButtonElement | null)?.focus();
          },
        },
        tr({ fr: 'Mesure d’audience', en: 'Usage analytics' }),
      )
    : null;
}

/** Charge la configuration publique ; montre le bandeau si aucun choix n'a été fait. */
export async function initAnalytics(): Promise<void> {
  try {
    const r = await fetch('/api/analytics-config', { credentials: 'omit' });
    if (r.ok) cfg = (await r.json()) as Config;
  } catch {
    cfg = { enabled: false };
  }
  if (cfg.enabled && consent() === null) openConsent();
}
