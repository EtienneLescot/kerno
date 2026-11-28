// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Pages hors espace : connexion, invitation à rejoindre un espace, acceptation d'un lien de partage. */
import { ApiError, get, post } from '../api.ts';
import {
  act,
  can,
  errorText,
  link,
  navigate,
  notice,
  pushFlash,
  ROLE_LABEL,
  siteUrl,
  state,
} from '../app.ts';
import { append, type Child, clear, h, redirectTo } from '../dom.ts';
import { lang, sitePath, tr } from '../i18n.ts';
import { logo } from '../icons.ts';
import { btn, field, input, pageHead, select, submit } from '../ui.ts';
import { dayLong } from '../words.ts';
import { welcome } from './home.ts';

const TOKEN = /mbs_[0-9A-Za-z]{43}/;

/**
 * Lien de partage gardé le temps de se connecter ou de changer de compte : le lien magique s'ouvre
 * souvent dans un autre onglet, d'où le stockage local (deux heures au plus, effacé dès l'acceptation).
 * Jamais dans une URL envoyée au serveur.
 */
const PENDING_KEY = 'kerno.pendingShareToken';
const PENDING_TTL = 2 * 3_600_000;
const pendingToken = () => {
  try {
    const raw = localStorage.getItem(PENDING_KEY) ?? '';
    const [token = '', at = '0'] = raw.split('|');
    if (!token || Date.now() - Number(at) > PENDING_TTL) {
      if (raw) localStorage.removeItem(PENDING_KEY);
      return '';
    }
    return token;
  } catch {
    return '';
  }
};
const setPendingToken = (v: string | null) => {
  try {
    if (v) localStorage.setItem(PENDING_KEY, `${v}|${Date.now()}`);
    else localStorage.removeItem(PENDING_KEY);
  } catch {
    // stockage indisponible (navigation privée) : on redemandera le lien
  }
};

/** Avant la page de connexion : garde le lien de partage ouvert (/accept#mbs_…) pour après. */
export function rememberShareLink() {
  const t = TOKEN.exec(location.hash)?.[0];
  if (location.pathname === '/accept' && t) setPendingToken(t);
}

export interface SharePreview {
  from: string;
  org: { name: string; slug: string };
  label: string;
  message: string | null;
  paths: string[];
  access: 'read' | 'append' | 'write' | 'custom';
  invite_expires_at: string;
  access_expires_at: string | null;
}

/** Qui partage quoi (sans contenu), pour un lien encore acceptable ; null sinon. */
export async function sharePreview(token: string): Promise<SharePreview | null> {
  if (!TOKEN.test(token)) return null;
  try {
    const r = await fetch('/api/share-invite', {
      method: 'POST',
      credentials: 'omit',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    return r.ok ? ((await r.json()) as SharePreview) : null;
  } catch {
    return null;
  }
}

const ACCESS = {
  read: tr({ fr: 'en lecture', en: 'read-only' }),
  append: tr({ fr: 'en lecture et ajout', en: 'read and add' }),
  write: tr({ fr: 'en lecture et écriture', en: 'read and write' }),
  custom: tr({ fr: 'avec des droits sur mesure', en: 'with custom permissions' }),
};

/** « Etienne (Atelier, @atelier) vous partage le dossier peugeot, en lecture. » + son mot. */
export function previewText(p: SharePreview): Child[] {
  const items = p.paths.map((x) =>
    x.endsWith('/*')
      ? [tr({ fr: 'le dossier ', en: 'the folder ' }), h('code', {}, x.slice(0, -2))]
      : [tr({ fr: 'le sujet ', en: 'the topic ' }), h('code', {}, x)],
  );
  const what: Child[] = items.flatMap((x, i) => (i ? [', ', x] : [x]));
  return [
    h(
      'p',
      {},
      h('b', {}, p.from),
      ` (${p.org.name}, `,
      h('code', {}, `@${p.org.slug}`),
      ')',
      tr({ fr: ' vous partage ', en: ' is sharing ' }),
      what.length ? what : tr({ fr: 'un dossier', en: 'a folder' }),
      lang === 'en' ? ' with you' : '',
      `, ${ACCESS[p.access]}`,
      p.access_expires_at
        ? tr({
            fr: `, jusqu’au ${dayLong(p.access_expires_at)}`,
            en: `, until ${dayLong(p.access_expires_at)}`,
          })
        : '',
      '.',
    ),
    p.message ? h('blockquote', { class: 'share-note' }, p.message) : null,
  ];
}

/** Kerno en une phrase, pour la personne invitée qui ne le connaît pas. */
export const PITCH = tr({
  fr: 'Kerno est un espace de travail headless : les projets, documents et décisions d’une équipe, que chacun lit et modifie depuis son assistant IA (Claude, ChatGPT, Gemini, Codex…). Pour mettre tout le monde à la page.',
  en: 'Kerno is a headless workspace: a team’s projects, documents and decisions, which everyone reads and edits from their own AI assistant (Claude, ChatGPT, Gemini, Codex…). To get everyone on the same page.',
});

export async function loginPage(): Promise<Child[]> {
  const next = new URLSearchParams(location.search).get('next');
  // Chemin relatif uniquement (pas de redirection vers un autre site).
  const callbackURL = next && /^\/(?!\/)/.test(next) ? next : '/';
  const slot = h('div');
  // Arrivée par une invitation : on dit qui partage quoi, et que le compte se crée d'un clic.
  const pending = callbackURL === '/accept' ? pendingToken() : '';
  const preview = pending ? await sharePreview(pending) : null;
  const memberInvite = /^\/invitations\/[^/]+$/.test(callbackURL);
  const invited = Boolean(preview) || memberInvite;
  // N'affiche que les connexions sociales configurées côté serveur (sinon PROVIDER_NOT_FOUND).
  type LoginOptions = { social?: string[]; earlyAccess?: boolean };
  const opts: LoginOptions = await fetch('/api/login-options', { credentials: 'omit' })
    .then((r) => (r.ok ? (r.json() as Promise<LoginOptions>) : {}))
    .catch(() => ({}));
  const providers = Array.isArray(opts.social) ? opts.social : [];
  // Accès anticipé : une adresse non ouverte est inscrite sur la liste d'attente au lieu d'un compte.
  const early = opts.earlyAccess === true;
  const email = input('email', { type: 'email', required: true, autocomplete: 'email', spellcheck: 'false' });
  const social = (provider: 'github' | 'google', label: string) =>
    btn(
      label,
      () =>
        void post<{ url: string }>('/api/auth/sign-in/social', { provider, callbackURL })
          .then((r) => {
            redirectTo(r.url);
          })
          .catch((e) => {
            clear(slot);
            append(slot, [notice('error', errorText(e))]);
          }),
      'secondary',
      { class: 'block' },
    );
  const form = h(
    'form',
    {
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const v = email.value.trim();
        const sent = tr({
          fr: `Un lien de connexion a été envoyé à ${v}. Il expire dans 10 minutes.`,
          en: `A sign-in link has been sent to ${v}. It expires in 10 minutes.`,
        });
        // La langue de la console choisit celle de l'e-mail.
        const body = { email: v, callbackURL, metadata: { lang } };
        if (!early) {
          void act(slot, () => post('/api/auth/sign-in/magic-link', body), sent, false);
          return;
        }
        let ok = sent;
        void act(
          slot,
          () =>
            post('/api/auth/sign-in/magic-link', body).catch(async (err) => {
              if (!(err instanceof ApiError && err.code === 'ACCESS_RESTRICTED')) throw err;
              await post('/api/waitlist', { email: v, lang });
              ok = tr({
                fr: `C’est noté : ${v} est sur la liste d’attente. Nous vous écrirons dès l’ouverture de Kerno.`,
                en: `Thank you: ${v} is on the waiting list. We will email you as soon as Kerno opens.`,
              });
            }),
          undefined,
          false,
        ).then((done) => {
          if (done) append(slot, [notice('ok', ok)]);
        });
      }) as EventListener,
    },
    field(tr({ fr: 'Adresse e-mail', en: 'Email address' }), email),
    h(
      'div',
      { class: 'stack' },
      h(
        'button',
        { type: 'submit', class: 'btn primary block' },
        early
          ? tr({ fr: 'Continuer', en: 'Continue' })
          : tr({ fr: 'Recevoir un lien de connexion', en: 'Email me a sign-in link' }),
      ),
      ...(providers.length ? [h('div', { class: 'or' }, tr({ fr: 'ou', en: 'or' }))] : []),
      ...(providers.includes('github')
        ? [social('github', tr({ fr: 'Continuer avec GitHub', en: 'Continue with GitHub' }))]
        : []),
      ...(providers.includes('google')
        ? [social('google', tr({ fr: 'Continuer avec Google', en: 'Continue with Google' }))]
        : []),
    ),
    slot,
  );
  const site = siteUrl();
  return [
    h(
      'div',
      { class: 'auth-card' },
      logo(),
      h(
        'h1',
        { tabindex: '-1' },
        preview
          ? tr({ fr: 'Ouvrir le partage', en: 'Open the share' })
          : memberInvite
            ? tr({ fr: 'Rejoindre l’espace', en: 'Join the workspace' })
            : tr({ fr: 'Connexion à Kerno', en: 'Sign in to Kerno' }),
      ),
      preview ? h('div', { class: 'invite-preview' }, previewText(preview)) : null,
      invited ? h('p', { class: 'hint' }, PITCH) : null,
      h(
        'p',
        { class: 'lede' },
        invited && !early
          ? memberInvite
            ? tr({
                fr: 'Connectez-vous avec l’adresse qui a reçu l’invitation. Nouveau ? Le compte, gratuit, se crée en un clic.',
                en: 'Sign in with the address that received the invitation. New to Kerno? Your free account is created in one click.',
              })
            : tr({
                fr: 'Nouveau ? Votre compte, gratuit, se crée en un clic. Déjà inscrit ? Le même bouton vous connecte.',
                en: 'New to Kerno? Your free account is created in one click. Already registered? The same button signs you in.',
              })
          : early
            ? tr({
                fr: 'Kerno est en accès anticipé. Laissez votre adresse : nous vous écrirons dès l’ouverture.',
                en: 'Kerno is in early access. Leave your address and we will email you as soon as it opens.',
              })
            : tr({
                fr: 'Sans mot de passe : vous recevez un lien par e-mail.',
                en: 'No password needed: you receive a link by email.',
              }),
      ),
      form,
      h(
        'p',
        { class: 'hint' },
        early
          ? tr({
              fr: 'Compte déjà ouvert ? Le même formulaire vous envoie un lien de connexion.',
              en: 'Already have an account? The same form sends you a sign-in link.',
            })
          : tr({
              fr: 'Nouveau ? Le même lien crée votre compte et votre espace.',
              en: 'New to Kerno? The same link creates your account and your workspace.',
            }),
      ),
      h(
        'p',
        { class: 'hint legal' },
        tr({
          fr: [
            'Kerno est ouvert aux particuliers et aux professionnels (',
            h('a', { href: `${site}${sitePath('terms')}` }, 'conditions générales'),
            '). Vos données sont traitées selon notre ',
            h('a', { href: `${site}${sitePath('privacy')}` }, 'politique de confidentialité'),
            '.',
          ],
          en: [
            'Kerno is open to individuals and businesses (',
            h('a', { href: `${site}${sitePath('terms')}` }, 'terms of service'),
            '). Your data is processed in accordance with our ',
            h('a', { href: `${site}${sitePath('privacy')}` }, 'privacy policy'),
            '.',
          ],
        }),
      ),
      early &&
        h(
          'p',
          { class: 'hint legal' },
          tr({
            fr: [
              'Si votre compte n’est pas encore ouvert, votre adresse est seulement inscrite sur la liste d’attente (voir la ',
              h('a', { href: `${site}${sitePath('privacy')}` }, 'politique de confidentialité'),
              ').',
            ],
            en: [
              'If your account is not open yet, your address is only added to the waiting list (see the ',
              h('a', { href: `${site}${sitePath('privacy')}` }, 'privacy policy'),
              ').',
            ],
          }),
        ),
    ),
  ];
}

export async function invitationPage(id: string): Promise<Child[]> {
  const slot = h('div');
  const inv = await get<any>(`/api/auth/organization/get-invitation?id=${encodeURIComponent(id)}`).catch(
    () => null,
  );
  const role = inv?.role ? (ROLE_LABEL[inv.role] ?? inv.role).toLowerCase() : '';
  const text: Child = inv
    ? [
        inv.inviterEmail
          ? tr({
              fr: `${inv.inviterEmail} vous invite à rejoindre `,
              en: `${inv.inviterEmail} invites you to join `,
            })
          : tr({ fr: 'Vous êtes invité à rejoindre ', en: 'You are invited to join ' }),
        h('b', {}, inv.organizationName ?? tr({ fr: 'un espace', en: 'a workspace' })),
        inv.organizationSlug ? [' (', h('code', {}, `@${inv.organizationSlug}`), ')'] : '',
        role
          ? tr({ fr: `, en tant que ${role}.`, en: ` as ${/^[aeiou]/.test(role) ? 'an' : 'a'} ${role}.` })
          : '.',
      ]
    : tr({
        fr: 'Vous êtes invité à rejoindre un espace Kerno.',
        en: 'You are invited to join a Kerno workspace.',
      });
  return [
    pageHead(tr({ fr: 'Invitation', en: 'Invitation' })),
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'card-b' },
        h('p', {}, text),
        h(
          'div',
          { class: 'row' },
          btn(
            tr({ fr: 'Accepter', en: 'Accept' }),
            () =>
              void act(
                slot,
                async () => {
                  await post('/api/auth/organization/accept-invitation', { invitationId: id });
                  state.me = null;
                  navigate(inv?.organizationSlug ? `/orgs/${inv.organizationSlug}` : '/');
                },
                undefined,
                false,
              ),
            'primary',
          ),
          btn(
            tr({ fr: 'Refuser', en: 'Decline' }),
            () =>
              void act(
                slot,
                () => post('/api/auth/organization/reject-invitation', { invitationId: id }),
                tr({ fr: 'Invitation refusée.', en: 'Invitation declined.' }),
                false,
              ),
            'ghost',
          ),
        ),
        slot,
      ),
    ),
  ];
}

/** Change de compte en gardant le lien : déconnexion puis retour sur /accept après connexion. */
function switchAccount(token: string) {
  return btn(
    tr({ fr: 'Changer de compte', en: 'Switch account' }),
    () => {
      if (token) setPendingToken(token);
      void post('/api/auth/sign-out', {})
        .catch(() => {})
        .finally(() => {
          state.me = null;
          navigate('/login?next=/accept');
        });
    },
    'secondary',
  );
}

const signedInAs = () =>
  h(
    'p',
    { class: 'muted' },
    tr({ fr: 'Connecté en tant que ', en: 'Signed in as ' }),
    h('b', {}, state.me!.email),
    '.',
  );

/** Lien de partage /accept#mbs_… : le jeton reste dans le fragment (jamais envoyé au serveur ni mesuré). */
export async function acceptPage(): Promise<Child[]> {
  const fromHash = TOKEN.exec(location.hash)?.[0] ?? TOKEN.exec(pendingToken())?.[0] ?? '';
  if (fromHash && !location.hash) history.replaceState(null, '', `/accept#${fromHash}`);
  setPendingToken(null);
  const slot = h('div');
  const preview = fromHash ? await sharePreview(fromHash) : null;
  const intro: Child = preview
    ? h('div', { class: 'invite-preview' }, previewText(preview))
    : fromHash
      ? notice(
          'error',
          tr({
            fr: 'Ce lien de partage n’est plus valable : déjà utilisé, retiré ou expiré. Demandez-en un nouveau à la personne qui vous l’a envoyé.',
            en: 'This share link is no longer valid: already used, withdrawn or expired. Ask the person who sent it for a new one.',
          }),
        )
      : null;
  // Invitation reçue par e-mail sans espace Kerno : l'espace se crée d'un clic et le partage y est
  // accepté dans la foulée (la personne est venue pour lui).
  if (!state.me!.orgs.length) {
    return [
      intro,
      ...welcome(
        state.me!.email,
        (o) => (fromHash ? acceptInto(o, fromHash, preview) : navigate('/accept', true)),
        tr({
          fr: 'Pour ouvrir ce partage, créez votre espace Kerno : il se crée d’un clic, gratuitement, et vous pourrez le renommer.',
          en: 'To open this share, create your Kerno workspace: it takes one click, it is free, and you can rename it.',
        }),
      ),
    ];
  }
  const allAdmins = state.me!.orgs.filter((o) => can(o, 'admin'));
  if (!allAdmins.length)
    return [
      pageHead(tr({ fr: 'Accepter un partage', en: 'Accept a share' })),
      notice(
        'info',
        tr({
          fr: 'Seul un administrateur d’un espace peut accepter un partage.',
          en: 'Only a workspace admin can accept a share.',
        }),
      ),
      signedInAs(),
      h(
        'div',
        { class: 'row' },
        switchAccount(fromHash),
        link('/', tr({ fr: 'Retour à l’accueil', en: 'Back to home' })),
      ),
    ];
  // Un espace en suppression programmée (ou suspendu) ne peut plus accepter : on ne le propose pas.
  const statuses = await Promise.all(
    allAdmins.map((o) =>
      get<{ status?: string }>(`/api/cp/orgs/${o.id}`)
        .then((r) => r.status ?? 'active')
        .catch(() => 'active'),
    ),
  );
  const admins = allAdmins.filter((_, i) => statuses[i] === 'active');
  if (!admins.length) {
    const names = allAdmins.map((o) => `${o.name} (@${o.slug})`).join(', ');
    return [
      intro,
      ...welcome(
        state.me!.email,
        (o) => (fromHash ? acceptInto(o, fromHash, preview) : navigate('/accept', true)),
        tr({
          fr: [
            'Votre espace ',
            h('b', {}, names),
            ' est en suppression programmée et ne peut plus accepter de partage. Créez un nouvel espace pour l’accepter (un clic), ou changez de compte.',
          ],
          en: [
            'Your workspace ',
            h('b', {}, names),
            ' is scheduled for deletion and can no longer accept shares. Create a new workspace to accept it (one click), or switch account.',
          ],
        }),
      ),
      signedInAs(),
      h('div', { class: 'row' }, switchAccount(fromHash)),
    ];
  }
  const tokenInput = input('token', {
    required: true,
    value: fromHash,
    placeholder: `${location.origin}/accept#mbs_…`,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const orgSel = select(
    'org',
    admins.map((o) => [o.id, `${o.name} (@${o.slug})`]),
    admins[0]!.id,
  );
  const form = h(
    'form',
    {
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const token = TOKEN.exec(tokenInput.value)?.[0];
        const o = admins.find((x) => x.id === orgSel.value) ?? admins[0]!;
        if (!token) {
          clear(slot);
          append(slot, [
            notice(
              'error',
              tr({
                fr: 'Lien ou jeton non reconnu : il commence par mbs_ suivi de 43 caractères.',
                en: 'Link or token not recognized: it starts with mbs_ followed by 43 characters.',
              }),
            ),
          ]);
          return;
        }
        void act(slot, () => acceptInto(o, token, preview), undefined, false);
      }) as EventListener,
    },
    fromHash ? null : field(tr({ fr: 'Lien ou jeton reçu', en: 'Link or token received' }), tokenInput),
    admins.length > 1 ? field(tr({ fr: 'Dans l’espace', en: 'Into workspace' }), orgSel) : null,
    h('div', { class: 'row' }, submit(tr({ fr: 'Accepter le partage', en: 'Accept the share' }))),
    slot,
  );
  return [
    pageHead(
      preview
        ? tr({ fr: 'Ouvrir le partage', en: 'Open the share' })
        : tr({ fr: 'Accepter un partage', en: 'Accept a share' }),
      admins.length > 1
        ? tr({
            fr: 'Choisissez l’espace qui recevra l’accès.',
            en: 'Choose the workspace that will receive access.',
          })
        : tr({
            fr: [
              'L’accès sera ajouté à l’espace ',
              h('b', {}, `${admins[0]!.name} (@${admins[0]!.slug})`),
              '.',
            ],
            en: [
              'Access will be added to the workspace ',
              h('b', {}, `${admins[0]!.name} (@${admins[0]!.slug})`),
              '.',
            ],
          }),
    ),
    intro,
    h('section', { class: 'card' }, h('div', { class: 'card-b' }, form)),
    signedInAs(),
    h('div', { class: 'row' }, switchAccount(fromHash)),
  ];
}

/**
 * Accepte le lien dans l'espace `o`, puis atterrit sur le contenu partagé (Mémoire, au premier sujet
 * du partage) avec une invitation à brancher son propre assistant.
 */
async function acceptInto(o: { id: string; slug: string }, token: string, p: SharePreview | null) {
  await post(`/api/cp/orgs/${o.id}/shares/accept`, { token });
  history.replaceState(null, '', '/accept');
  state.me = null;
  // Un outil déjà branché sur l'espace y a accès tout de suite ; sinon, on propose de le brancher.
  const connected = await get<{ last_used_at?: string | null }[]>(`/api/cp/orgs/${o.id}/api-keys`)
    .then((ks) => ks.some((k) => k.last_used_at))
    .catch(() => false);
  const from = p ? `@${p.org.slug}` : '';
  const what = p?.paths.length ? p.paths.map((x) => (x.endsWith('/*') ? x.slice(0, -2) : x)).join(', ') : '';
  pushFlash(
    notice(
      'ok',
      p
        ? tr({
            fr: `Partage accepté : ${what} de ${from} est maintenant dans votre espace, sous ${from}/.`,
            en: `Share accepted: ${what} from ${from} is now in your workspace, under ${from}/.`,
          })
        : tr({ fr: 'Partage accepté.', en: 'Share accepted.' }),
    ),
    h(
      'section',
      { class: 'card connect-nudge' },
      h(
        'div',
        { class: 'card-b' },
        h(
          'h2',
          {},
          connected
            ? tr({ fr: 'Vos assistants y ont déjà accès', en: 'Your assistants can already use it' })
            : tr({ fr: 'Branchez votre assistant', en: 'Connect your assistant' }),
        ),
        h(
          'p',
          {},
          connected
            ? tr({
                fr: `Les outils connectés à votre espace lisent ce partage sous ${from || '@…'}/, sans rien copier. Demandez-leur simplement ce qui a été décidé.`,
                en: `Tools connected to your workspace read this share under ${from || '@…'}/, with nothing to copy. Just ask them what was decided.`,
              })
            : tr({
                fr: 'Connectez Claude, ChatGPT, Codex ou Cursor à Kerno en deux minutes : il lira ce partage et s’en servira, sans que vous ayez à le lui rappeler.',
                en: 'Connect Claude, ChatGPT, Codex or Cursor to Kerno in two minutes: it will read this share and use it, without you having to remind it.',
              }),
        ),
        connected
          ? null
          : h(
              'div',
              { class: 'row' },
              link(
                `/orgs/${o.slug}/start`,
                tr({ fr: 'Brancher mon assistant', en: 'Connect my assistant' }),
                {
                  class: 'btn primary',
                },
              ),
            ),
      ),
    ),
  );
  const first = p?.paths[0];
  const topic = first && !first.endsWith('/*') ? `${from}/${first}` : null;
  navigate(`/orgs/${o.slug}/memory${topic ? `?t=${encodeURIComponent(topic)}#sujet` : ''}`);
}
