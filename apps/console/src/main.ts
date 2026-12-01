/**
 * Console Kerno (SPA légère, sans framework) : servie par le control plane avec une CSP stricte
 * (`script-src 'self'`, aucun style ni script en ligne). Tout le rendu passe par `h()` (pas
 * d'innerHTML). Routage par l'API History ; le serveur renvoie index.html pour toute route console.
 * Coquille persistante (barre latérale, pied de page et zone d'annonces) ; seule la page change.
 */
import { consentLink, initAnalytics, pageview } from './analytics.ts';
import { ApiError, get, post } from './api.ts';
import {
  can,
  current,
  errorText,
  hasBilling,
  link,
  type Me,
  type NavInfo,
  navInfo,
  navigate,
  nextGeneration,
  notice,
  type Org,
  type Role,
  setLive,
  setRenderer,
  siteUrl,
  skipped,
  state,
  takeFlash,
} from './app.ts';
import { append, type Child, clear, h } from './dom.ts';
import { applyDocumentLang, LANG_NAME, LANGS, lang, sitePath, switchLang, tr } from './i18n.ts';
import { type IconName, icon, logo } from './icons.ts';
import { auditPage } from './pages/audit.ts';
import { acceptPage, invitationPage, loginPage, rememberShareLink } from './pages/auth.ts';
import { authorizePage } from './pages/authorize.ts';
import { billingPage } from './pages/billing.ts';
import { CONNECT_LABEL, connectPage } from './pages/connect.ts';
import { grantsPage } from './pages/grants.ts';
import { homePage, newSpacePage } from './pages/home.ts';
import { keysPage } from './pages/keys.ts';
import { membersPage } from './pages/members.ts';
import { memoryPage } from './pages/memory.ts';
import { overviewPage } from './pages/overview.ts';
import { settingsPage } from './pages/settings.ts';
import { sharesPage } from './pages/shares.ts';
import { startPage } from './pages/start.ts';
import { WITHDRAW_LABEL, withdrawPage } from './pages/withdraw.ts';
import { checkOverflow, pageHead } from './ui.ts';
import { initials } from './words.ts';

const root = document.getElementById('app')!;

type Page = (o: Org, nav: NavInfo) => Promise<Child[] | null>;
interface Section {
  title: string;
  min: Role;
  page: Page;
}
const SECTIONS: Record<string, Section> = {
  start: { title: tr({ fr: 'Premier pas', en: 'Get started' }), min: 'member', page: startPage },
  connect: { title: CONNECT_LABEL, min: 'member', page: connectPage },
  memory: { title: tr({ fr: 'Données', en: 'Data' }), min: 'member', page: memoryPage },
  keys: { title: tr({ fr: 'Clés API', en: 'API keys' }), min: 'member', page: keysPage },
  shares: { title: tr({ fr: 'Partages', en: 'Shares' }), min: 'admin', page: sharesPage },
  audit: { title: tr({ fr: 'Journal', en: 'Audit log' }), min: 'admin', page: auditPage },
  members: { title: tr({ fr: 'Membres', en: 'Members' }), min: 'member', page: membersPage },
  grants: { title: tr({ fr: 'Droits', en: 'Permissions' }), min: 'member', page: grantsPage },
  billing: { title: tr({ fr: 'Facturation', en: 'Billing' }), min: 'admin', page: billingPage },
  settings: { title: tr({ fr: 'Paramètres', en: 'Settings' }), min: 'owner', page: settingsPage },
  // Fonction de rétractation (consommateurs, 14 jours) : lien affiché seulement pendant le délai.
  withdraw: { title: WITHDRAW_LABEL, min: 'owner', page: withdrawPage },
};
const OVERVIEW = tr({ fr: 'Vue d’ensemble', en: 'Overview' });
const NOT_FOUND = tr({ fr: 'Introuvable', en: 'Not found' });
const PAGE_NOT_FOUND = tr({ fr: 'Page introuvable', en: 'Page not found' });
const NO_SUCH_PAGE = tr({ fr: 'Cette page n’existe pas.', en: 'This page does not exist.' });
const BACK_HOME = tr({ fr: 'Retour à l’accueil', en: 'Back to home' });
/** Anciennes adresses (console v1) redirigées vers leur nouvelle place. */
const ALIASES: Record<string, string> = {
  mcp: 'connect',
  teams: 'members#equipes',
  'service-accounts': 'members#comptes-de-service',
};
const NAV: { id: string; icon: IconName; min: Role; group?: boolean }[] = [
  { id: 'memory', icon: 'layers', min: 'member' },
  { id: 'keys', icon: 'key', min: 'member' },
  { id: 'shares', icon: 'share', min: 'admin' },
  { id: 'audit', icon: 'list', min: 'admin' },
  { id: 'members', icon: 'users', min: 'member', group: true },
  { id: 'grants', icon: 'shield', min: 'member', group: true },
  { id: 'billing', icon: 'card', min: 'admin', group: true },
  { id: 'settings', icon: 'sliders', min: 'owner', group: true },
];

// ------------------------------------------------------------------ coquille

let shellKind: 'auth' | 'app' | null = null;
let side: HTMLElement | null = null;
let mainEl: HTMLElement = h('main');

/** Sélecteur de langue : la langue courante est marquée, l'autre recharge la page dans cette langue. */
function langSwitcher() {
  return h(
    'span',
    { class: 'lang-switch', role: 'group', 'aria-label': tr({ fr: 'Langue', en: 'Language' }) },
    LANGS.map((l, i) => [
      i ? h('span', { 'aria-hidden': 'true' }, ' / ') : null,
      l === lang
        ? h('span', { lang: l, 'aria-current': 'true' }, LANG_NAME[l])
        : h(
            'a',
            {
              href: `?lang=${l}`,
              lang: l,
              hreflang: l,
              onclick: ((e: MouseEvent) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                switchLang(l);
              }) as EventListener,
            },
            LANG_NAME[l],
          ),
    ]),
  );
}

function footer() {
  const site = siteUrl();
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true' });
  setLive(live);
  return h(
    'footer',
    { class: 'site-footer' },
    h('span', {}, tr({ fr: 'Kerno, hébergé à Paris', en: 'Kerno, hosted in Paris' })),
    h(
      'a',
      { href: `${site}${sitePath('terms')}` },
      tr({ fr: 'Conditions générales', en: 'Terms of service' }),
    ),
    h('a', { href: `${site}${sitePath('privacy')}` }, tr({ fr: 'Confidentialité', en: 'Privacy' })),
    h('a', { href: `${site}${sitePath('legal')}` }, tr({ fr: 'Mentions légales', en: 'Legal notice' })),
    consentLink(),
    // Mention d'auteur exigée par la licence (AGPL-3.0, article 7 b ; voir NOTICE) : à conserver.
    h(
      'a',
      { href: 'https://github.com/EtienneLescot/kerno', rel: 'noopener', 'data-kerno-attribution': '' },
      tr({ fr: 'Propulsé par Kerno, logiciel libre', en: 'Powered by Kerno, free software' }),
    ),
    langSwitcher(),
    live,
  );
}

function ensureShell(kind: 'auth' | 'app') {
  if (shellKind === kind) return;
  clear(root);
  mainEl = h('main', { id: 'main', tabindex: '-1', class: kind === 'auth' ? 'auth' : undefined });
  if (kind === 'auth') {
    side = null;
    append(root, [h('div', { class: 'auth-shell' }, mainEl, footer())]);
  } else {
    side = h('header', { class: 'side' });
    append(root, [h('div', { class: 'shell' }, side, mainEl, footer())]);
  }
  shellKind = kind;
}

function homeLink() {
  return link(
    '/',
    [
      logo(false),
      h('span', { class: 'sr-only' }, tr({ fr: 'Kerno, accueil de la console', en: 'Kerno, console home' })),
    ],
    {
      class: 'logo-link',
    },
  );
}

function orgSwitcher(o: Org | null) {
  const me = state.me!;
  const label = o?.name ?? tr({ fr: 'Choisir un espace', en: 'Choose a workspace' });
  return h(
    'details',
    { class: 'org' },
    h(
      'summary',
      {},
      h('span', { class: 'av', 'aria-hidden': 'true' }, initials(label)),
      h(
        'span',
        { class: 'nm' },
        h('span', { class: 'sr-only' }, tr({ fr: 'Espace : ', en: 'Workspace: ' })),
        label,
      ),
      icon('updown'),
    ),
    h(
      'div',
      { class: 'org-menu' },
      h(
        'ul',
        { 'aria-label': tr({ fr: 'Vos espaces', en: 'Your workspaces' }) },
        me.orgs.map((x) =>
          h(
            'li',
            {},
            link(
              `/orgs/${x.slug}`,
              [
                h('span', { class: 'av', 'aria-hidden': 'true' }, initials(x.name)),
                h('span', { class: 'nm' }, x.name),
                x.id === o?.id ? icon('check') : null,
              ],
              x.id === o?.id ? { 'aria-current': 'true' } : {},
            ),
          ),
        ),
      ),
      me.orgs.length ? h('div', { class: 'sep' }) : null,
      link('/new', [
        icon('plus'),
        h('span', { class: 'nm' }, tr({ fr: 'Créer un espace', en: 'Create a workspace' })),
      ]),
    ),
  );
}

function navItem(href: string, ic: IconName, label: string, currentPage: boolean, extra?: Child) {
  return h(
    'li',
    {},
    link(href, [icon(ic), label, extra ?? null], currentPage ? { 'aria-current': 'page' } : {}),
  );
}

/**
 * Bouton permanent « Connecter un assistant », en tête de la barre latérale sur toutes les pages : une
 * fois l'espace créé, c'est là qu'on retrouve comment brancher Claude, ChatGPT, Codex…
 */
function connectCta(o: Org, here: boolean) {
  return link(`/orgs/${o.slug}/connect`, [icon('plug'), CONNECT_LABEL], {
    class: here ? 'btn secondary side-cta' : 'btn primary side-cta',
    ...(here ? { 'aria-current': 'page' } : {}),
  });
}

function renderSide(o: Org | null, section: string, nav: NavInfo | null, chooser = true) {
  if (!side) return;
  const me = state.me;
  const panelId = 'side-panel';
  const menu = h(
    'button',
    {
      type: 'button',
      class: 'btn icon',
      'aria-expanded': 'false',
      'aria-controls': panelId,
      'aria-label': 'Menu',
      onclick: ((e: Event) => {
        const open = side!.classList.toggle('open');
        (e.currentTarget as HTMLElement).setAttribute('aria-expanded', String(open));
      }) as EventListener,
    },
    icon('menu'),
  );
  let navEl: HTMLElement | null = null;
  if (o && nav) {
    const first = !nav.started && !skipped.has(o.id);
    const items = NAV.filter((n) => can(o, n.min) && (n.id !== 'billing' || hasBilling()));
    const top = items.filter((n) => !n.group);
    const org = items.filter((n) => n.group);
    const pending = nav.pending
      ? [
          h('span', { class: 'n', 'aria-hidden': 'true' }, String(nav.pending)),
          h(
            'span',
            { class: 'sr-only' },
            tr({ fr: ` (${nav.pending} en attente)`, en: ` (${nav.pending} pending)` }),
          ),
        ]
      : null;
    navEl = h(
      'nav',
      { class: 'nav', 'aria-label': tr({ fr: 'Navigation principale', en: 'Main navigation' }) },
      h(
        'ul',
        {},
        navItem(
          `/orgs/${o.slug}`,
          first ? 'flag' : 'grid',
          first
            ? can(o, 'admin')
              ? SECTIONS.start!.title
              : tr({ fr: 'Bienvenue', en: 'Welcome' })
            : OVERVIEW,
          section === '' || section === 'start',
          first
            ? [
                h('span', { class: 'n', 'aria-hidden': 'true' }, `${nav.done}/3`),
                h(
                  'span',
                  { class: 'sr-only' },
                  tr({
                    fr: ` (${nav.done} étape${nav.done > 1 ? 's' : ''} sur 3)`,
                    en: ` (${nav.done} of 3 steps done)`,
                  }),
                ),
              ]
            : null,
        ),
        top.map((n) =>
          navItem(
            `/orgs/${o.slug}/${n.id}`,
            n.icon,
            SECTIONS[n.id]!.title,
            section === n.id,
            n.id === 'shares' ? pending : null,
          ),
        ),
      ),
      org.length
        ? h('p', { class: 'navh', id: 'nav-org' }, tr({ fr: 'Organisation', en: 'Organization' }))
        : null,
      org.length
        ? h(
            'ul',
            { 'aria-labelledby': 'nav-org' },
            org.map((n) =>
              navItem(`/orgs/${o.slug}/${n.id}`, n.icon, SECTIONS[n.id]!.title, section === n.id),
            ),
          )
        : null,
      nav.withdrawal.length && can(o, 'owner')
        ? h(
            'ul',
            { class: 'nav-withdraw' },
            navItem(`/orgs/${o.slug}/withdraw`, 'out', WITHDRAW_LABEL, section === 'withdraw'),
          )
        : null,
    );
  }
  clear(side);
  side.classList.remove('open');
  append(side, [
    h(
      'div',
      { class: 'topbar' },
      homeLink(),
      h('span', { class: 'org-now' }, o?.name ?? ''),
      o && nav && section !== 'connect'
        ? link(`/orgs/${o.slug}/connect`, [icon('plug'), h('span', { class: 'sr-only' }, CONNECT_LABEL)], {
            class: 'btn icon top-cta',
            title: CONNECT_LABEL,
          })
        : null,
      menu,
    ),
    h(
      'div',
      { class: 'side-panel', id: panelId },
      homeLink(),
      me && chooser ? orgSwitcher(o) : null,
      o && nav ? connectCta(o, section === 'connect') : null,
      navEl,
      me
        ? h(
            'div',
            { class: 'me' },
            h(
              'p',
              { class: 'who' },
              h('span', { class: 'av round', 'aria-hidden': 'true' }, initials(me.email)),
              h(
                'span',
                {},
                h('span', { class: 'sr-only' }, tr({ fr: 'Connecté en tant que ', en: 'Signed in as ' })),
                me.email,
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn ghost',
                onclick: (() =>
                  void post('/api/auth/sign-out', {})
                    .catch(() => {})
                    .finally(() => {
                      state.me = null;
                      navigate('/login');
                    })) as EventListener,
              },
              icon('out'),
              tr({ fr: 'Déconnexion', en: 'Sign out' }),
            ),
          )
        : null,
    ),
  ]);
}

// Le sélecteur d'espace se ferme au clic à l'extérieur et avec Échap.
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll<HTMLDetailsElement>('details.org[open]'))
    if (!d.contains(e.target as Node)) d.open = false;
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const d of document.querySelectorAll<HTMLDetailsElement>('details.org[open]')) {
    d.open = false;
    d.querySelector('summary')?.focus();
  }
});

// ------------------------------------------------------------------ rendu

const message = (title: string, text: Child, extra?: Child): Child[] => [
  pageHead(title),
  h('p', { class: 'sec' }, text),
  extra ?? null,
];

let lastPath = '';

async function render(focus: boolean) {
  const token = nextGeneration();
  const path = location.pathname;
  let content: Child[] | null = null;
  let org: Org | null = null;
  let section = '';
  let nav: NavInfo | null = null;
  let title = 'Console';
  // Consentement OAuth : l'espace se choisit dans le formulaire ; le sélecteur latéral afficherait
  // « Choisir un espace » et ferait quitter la demande en cours.
  let chooser = true;
  try {
    if (path === '/login') content = await loginPage();
    else {
      state.me ??= await get<Me>('/api/cp/me');
      const inv = /^\/invitations\/([^/]+)\/?$/.exec(path);
      const oauth = /^\/autoriser\/([A-Za-z0-9_-]{20,64})\/?$/.exec(path);
      const m = /^\/orgs\/([^/]+)(?:\/([^/]+))?\/?$/.exec(path);
      if (oauth) {
        title = tr({ fr: 'Connecter une application', en: 'Connect an application' });
        chooser = false;
        content = await authorizePage(oauth[1]!);
      } else if (inv) {
        title = tr({ fr: 'Invitation', en: 'Invitation' });
        content = await invitationPage(decodeURIComponent(inv[1]!));
      } else if (path === '/accept') {
        title = tr({ fr: 'Accepter un partage', en: 'Accept a share' });
        content = await acceptPage();
      } else if (path === '/new') {
        title = tr({ fr: 'Créer un espace', en: 'Create a workspace' });
        content = await newSpacePage();
      } else if (path === '/' || path === '') {
        content = await homePage();
      } else if (m) {
        org = state.me.orgs.find((x) => x.slug === m[1]) ?? null;
        section = m[2] ?? '';
        const alias = ALIASES[section];
        if (org && alias) {
          history.replaceState(null, '', `/orgs/${org.slug}/${alias}`);
          section = alias.split('#')[0]!;
        }
        if (!org) {
          title = NOT_FOUND;
          content = message(
            tr({ fr: 'Espace introuvable', en: 'Workspace not found' }),
            tr({
              fr: 'Cet espace n’existe pas ou vous n’en êtes pas membre.',
              en: 'This workspace does not exist or you are not a member of it.',
            }),
            link('/', BACK_HOME),
          );
        } else {
          nav = await navInfo(org);
          const showStart = section === '' && !nav.started && !skipped.has(org.id);
          const sec: Section | undefined =
            section === ''
              ? showStart
                ? SECTIONS.start
                : { title: OVERVIEW, min: 'member', page: overviewPage }
              : SECTIONS[section];
          if (!sec) {
            title = NOT_FOUND;
            content = message(
              PAGE_NOT_FOUND,
              NO_SUCH_PAGE,
              link(`/orgs/${org.slug}`, tr({ fr: 'Retour à l’espace', en: 'Back to the workspace' })),
            );
          } else if (!can(org, sec.min)) {
            title = sec.title;
            content = message(
              tr({ fr: 'Accès réservé', en: 'Restricted access' }),
              sec.min === 'owner'
                ? tr({
                    fr: 'Cette page est réservée au propriétaire de l’espace.',
                    en: 'Only the workspace owner can view this page.',
                  })
                : tr({
                    fr: 'Cette page est réservée aux administrateurs de l’espace.',
                    en: 'Only workspace admins can view this page.',
                  }),
            );
          } else {
            title =
              sec === SECTIONS.start && !can(org, 'admin')
                ? tr({ fr: 'Bienvenue', en: 'Welcome' })
                : sec.title;
            content = await sec.page(org, nav);
          }
        }
      } else {
        title = NOT_FOUND;
        content = message(PAGE_NOT_FOUND, NO_SUCH_PAGE, link('/', BACK_HOME));
      }
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return;
    title = tr({ fr: 'Erreur', en: 'Error' });
    content = [
      pageHead(tr({ fr: 'Une erreur est survenue', en: 'Something went wrong' })),
      notice('error', errorText(e)),
    ];
  }
  // Redirection en cours, ou rendu plus récent lancé entre-temps.
  if (content === null || token !== current()) return;
  const auth = path === '/login';
  ensureShell(auth ? 'auth' : 'app');
  if (!auth) renderSide(org, section, nav, chooser);
  document.title = org ? `${title} — ${org.name} — Kerno` : `${title} — Kerno`;
  clear(mainEl);
  append(mainEl, [h('div', { class: 'content' }, takeFlash(), content)]);
  requestAnimationFrame(checkOverflow);
  if (focus) {
    const target = location.hash ? document.getElementById(location.hash.slice(1)) : null;
    if (target) target.scrollIntoView();
    else window.scrollTo(0, 0);
    const h1 = mainEl.querySelector<HTMLElement>('h1');
    (h1 ?? mainEl).focus({ preventScroll: true });
  }
  if (path !== lastPath) {
    lastPath = path;
    pageview();
  }
}

setRenderer(render);
window.addEventListener('popstate', () => void render(true));
window.addEventListener('kerno:unauthenticated', () => {
  state.me = null;
  // Sans le fragment : un lien de partage (/accept#mbs_…) ne doit pas finir dans l'e-mail de connexion.
  // Il est gardé dans le navigateur pour être repris après la connexion (même dans un autre onglet).
  rememberShareLink();
  if (!location.pathname.startsWith('/login'))
    navigate(`/login?next=${encodeURIComponent(location.pathname)}`, true);
});

applyDocumentLang();
void initAnalytics().then(() => render(true));
