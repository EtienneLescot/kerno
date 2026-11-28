// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/**
 * Consentement OAuth d'un client MCP (connecteur Claude, ChatGPT, Codex, Cursor…) : l'utilisateur
 * choisit l'espace par défaut et le niveau d'accès, puis il est renvoyé vers l'application. Le
 * serveur crée alors une clé API à son nom dans chacun de ses espaces, visible et révocable dans
 * « Clés API » ; les espaces autres que celui par défaut sont adressés '@slug/…'.
 */
import { get, post } from '../api.ts';
import { act, link, navigate, ROLE_LABEL, state } from '../app.ts';
import { type Child, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { btn, choices, field, group, pageHead, radio, select, val } from '../ui.ts';
import { spaceName } from '../words.ts';
import { welcome } from './home.ts';

/**
 * Retour vers l'application cliente. L'adresse vient de notre API, qui ne l'accepte que si le
 * client l'a déclarée (https, boucle locale http ou schéma d'application comme cursor://).
 */
function backToClient(url: string) {
  const u = new URL(url);
  if (['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:'].includes(u.protocol))
    throw new Error(tr({ fr: 'Adresse de retour refusée', en: 'Return address refused' }));
  // nosemgrep
  location.href = u.href;
}

/**
 * Compte connecté et lien pour en changer : sans lui, une session ouverte avec une autre identité
 * (autre adresse, GitHub au lieu de Google) branche l'application sur le mauvais compte sans qu'on le voie.
 */
function accountLine(): Child {
  const email = state.me?.email;
  if (!email) return null;
  return h(
    'p',
    { class: 'sec' },
    tr({ fr: 'Connecté en tant que ', en: 'Signed in as ' }),
    h('b', {}, email),
    '. ',
    btn(
      tr({ fr: 'Changer de compte', en: 'Switch account' }),
      () => {
        const back = location.pathname;
        void post('/api/auth/sign-out', {})
          .catch(() => {})
          .finally(() => {
            state.me = null;
            navigate(`/login?next=${encodeURIComponent(back)}`);
          });
      },
      'ghost',
    ),
  );
}

export async function authorizePage(id: string): Promise<Child[]> {
  const r = await get<any>(`/api/cp/oauth/requests/${encodeURIComponent(id)}`);
  const name: string = r.client.name;
  const slot = h('div');
  // Un espace en suppression programmée ou suspendu ne peut plus servir de mémoire : on ne le propose
  // pas (un espace en retard de paiement reste lisible, il reste proposé) ; s'il n'en reste aucun,
  // l'espace neuf se crée d'un clic comme à la première connexion.
  const listed: { id: string; name: string; slug: string; role: string }[] = r.orgs ?? [];
  const statuses = await Promise.all(
    listed.map((o) =>
      get<{ status?: string }>(`/api/cp/orgs/${o.id}`)
        .then((x) => x.status ?? 'active')
        .catch(() => 'active'),
    ),
  );
  r.orgs = listed.filter((_, i) => statuses[i] !== 'deleting' && statuses[i] !== 'suspended');
  // Première connexion par un connecteur : l'espace se crée d'un clic, comme depuis l'accueil, après la
  // case de conclusion du contrat ; le consentement s'affiche ensuite.
  if (!r.orgs?.length && state.me)
    return [
      accountLine(),
      ...([] as Child[]).concat(
        await welcome(
          state.me.email,
          () => navigate(location.pathname, true),
          tr({
            fr: [
              `Pour connecter ${name}, créez d’abord votre espace, `,
              h('b', {}, spaceName(state.me.email)),
              '. Vous pourrez le renommer à tout moment.',
            ],
            en: [
              `To connect ${name}, first create your workspace, `,
              h('b', {}, spaceName(state.me.email)),
              '. You can rename it at any time.',
            ],
          }),
        ),
      ),
    ];
  const orgs: { id: string; name: string; slug: string; role: string }[] = r.orgs ?? [];
  if (!orgs.length)
    return [
      pageHead(tr({ fr: `Connecter ${name}`, en: `Connect ${name}` })),
      h(
        'p',
        { class: 'sec' },
        tr({
          fr: 'Créez d’abord un espace, puis relancez la connexion depuis l’application.',
          en: 'Create a workspace first, then start the connection again from the application.',
        }),
      ),
      link('/new', tr({ fr: 'Créer un espace', en: 'Create a workspace' }), { class: 'btn primary' }),
    ];
  const who: Child = r.client.verified_domain
    ? tr({
        fr: ['Application publiée par ', h('b', {}, r.client.verified_domain), '.'],
        en: ['Application published by ', h('b', {}, r.client.verified_domain), '.'],
      })
    : tr({
        fr: 'Application non vérifiée par Kerno : vérifiez que vous venez bien de lancer cette connexion.',
        en: 'This application has not been verified by Kerno: make sure you have just started this connection yourself.',
      });
  const form = h(
    'form',
    {
      onsubmit: ((e: Event) => {
        e.preventDefault();
        void act(
          slot,
          async () => {
            const res = await post<{ redirect_to: string }>(
              `/api/cp/oauth/requests/${encodeURIComponent(id)}/approve`,
              { org_id: val(form, 'org'), access: radio(form, 'access') },
            );
            backToClient(res.redirect_to);
          },
          undefined,
          false,
        );
      }) as EventListener,
    },
    orgs.length > 1
      ? field(
          tr({ fr: 'Espace par défaut', en: 'Default workspace' }),
          select(
            'org',
            orgs.map((o) => [o.id, `${o.name} (${(ROLE_LABEL[o.role] ?? o.role).toLowerCase()})`]),
            orgs[0]!.id,
          ),
        )
      : h('input', { type: 'hidden', name: 'org', value: orgs[0]!.id }),
    group(
      tr({ fr: 'Accès', en: 'Access' }),
      choices(
        'access',
        [
          {
            value: 'write',
            label: tr({ fr: 'Lire et enregistrer', en: 'Read and save' }),
            desc: tr({
              fr: 'Recommandé : l’application retrouve et complète la mémoire de l’espace.',
              en: 'Recommended: the application can find and add to the workspace memory.',
            }),
          },
          {
            value: 'read',
            label: tr({ fr: 'Lecture seule', en: 'Read only' }),
            desc: tr({
              fr: 'L’application consulte la mémoire sans rien modifier.',
              en: 'The application can view the memory without changing anything.',
            }),
          },
        ],
        'write',
      ),
    ),
    h(
      'div',
      { class: 'row' },
      h('button', { type: 'submit', class: 'btn primary' }, tr({ fr: 'Autoriser', en: 'Authorize' })),
      btn(
        tr({ fr: 'Refuser', en: 'Deny' }),
        () =>
          void act(
            slot,
            async () => {
              const res = await post<{ redirect_to: string }>(
                `/api/cp/oauth/requests/${encodeURIComponent(id)}/deny`,
              );
              backToClient(res.redirect_to);
            },
            undefined,
            false,
          ),
        'ghost',
      ),
    ),
    slot,
  );
  return [
    pageHead(
      tr({ fr: `Connecter ${name} à Kerno`, en: `Connect ${name} to Kerno` }),
      tr({
        fr: `${name} demande l’accès à la mémoire de votre espace. Vous serez ensuite renvoyé vers ${r.redirect_host}.`,
        en: `${name} is requesting access to your workspace memory. You will then be sent back to ${r.redirect_host}.`,
      }),
    ),
    h(
      'section',
      { class: 'card' },
      h(
        'div',
        { class: 'card-b' },
        h('p', {}, who),
        accountLine(),
        orgs.length === 1
          ? h(
              'p',
              {},
              tr({ fr: 'Espace par défaut : ', en: 'Default workspace: ' }),
              h('b', {}, orgs[0]!.name),
              ` (${orgs[0]!.slug}).`,
            )
          : null,
        form,
        h(
          'p',
          { class: 'sec' },
          tr({
            fr: `${name} accède aussi aux autres espaces dont vous êtes membre, adressés @identifiant-de-l’espace/…, avec le même niveau d’accès dans la limite de votre rôle, y compris ceux que vous rejoindrez plus tard.`,
            en: `${name} can also reach the other workspaces you are a member of, addressed as @workspace-slug/…, with the same access level within your role, including those you join later.`,
          }),
        ),
        h(
          'p',
          { class: 'sec' },
          tr({
            fr: 'Une clé API à votre nom est créée dans chaque espace pour cette connexion. Vous pourrez la révoquer à tout moment dans « Clés API ».',
            en: 'An API key in your name is created in each workspace for this connection. You can revoke it at any time under “API keys”.',
          }),
        ),
      ),
    ),
  ];
}
