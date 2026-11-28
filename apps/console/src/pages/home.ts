/**
 * Accueil : ouvre le premier espace, ou propose de le créer d'un clic à la première connexion ;
 * création manuelle. Créer un espace conclut le contrat : la case « conditions » est obligatoire, la
 * case « professionnel » facultative (à défaut, régime du consommateur), et le serveur enregistre les
 * deux (CGU, article 1).
 */
import { ApiError, post } from '../api.ts';
import { act, navigate, siteUrl, state } from '../app.ts';
import { type Child, h } from '../dom.ts';
import { sitePath, tr } from '../i18n.ts';
import { field, input, pageHead, submit } from '../ui.ts';
import { slugify, spaceName, suffix } from '../words.ts';

const SLUG = '[a-z][a-z0-9\\-]{2,39}';

/**
 * Cases de conclusion du contrat : acceptation des CGU et du DPA (obligatoire), puis déclaration d'agir
 * pour les besoins de son activité professionnelle (facultative : sans elle, la personne contracte en
 * consommateur, avec droit de rétractation et médiation).
 */
export function termsCheck() {
  const site = siteUrl();
  const doc = (path: string, text: string) =>
    h('a', { href: `${site}${path}`, target: '_blank', rel: 'noopener' }, text);
  return h(
    'div',
    { class: 'terms-checks' },
    h(
      'label',
      { class: 'check terms' },
      h('input', { type: 'checkbox', name: 'accept_terms', required: true }),
      h(
        'span',
        {},
        tr({
          fr: [
            'J’accepte les ',
            doc(sitePath('terms'), 'conditions générales'),
            ' et l’',
            doc(sitePath('dpa'), 'accord de traitement des données'),
            '.',
          ],
          en: [
            'I accept the ',
            doc(sitePath('terms'), 'terms of service'),
            ' and the ',
            doc(sitePath('dpa'), 'data processing agreement'),
            '. The French version of the terms prevails.',
          ],
        }),
      ),
    ),
    h(
      'label',
      { class: 'check terms' },
      h('input', { type: 'checkbox', name: 'professional' }),
      h(
        'span',
        {},
        tr({
          fr: 'J’agis pour les besoins de mon activité professionnelle (entreprise, indépendant, association, administration). Sinon, laissez décoché : vous bénéficiez des droits des consommateurs.',
          en: 'I am acting for the purposes of my business (company, freelancer, non-profit, public body). Otherwise, leave unticked: you get consumer rights.',
        }),
      ),
    ),
  );
}

/** Case « professionnel » cochée dans le formulaire. */
const isProfessional = (form: HTMLFormElement) =>
  (form.querySelector('input[name="professional"]') as HTMLInputElement | null)?.checked === true;

/** Espace créé à l'inscription, nommé d'après l'adresse ; identifiant suffixé pour ne pas réserver le nom. */
export async function createFirst(email: string, professional = false) {
  const name = spaceName(email);
  const base = slugify(name, 30);
  for (let i = 0; i < 5; i++) {
    try {
      return await post<{ id: string; slug: string }>('/api/cp/orgs', {
        name,
        slug: `${base}-${suffix()}`,
        accept_terms: true,
        professional,
      });
    } catch (e) {
      if (!(e instanceof ApiError && e.code === 'ALREADY_EXISTS')) throw e;
    }
  }
  throw new Error(
    tr({ fr: 'Aucun identifiant libre, réessayez.', en: 'No free identifier found, please try again.' }),
  );
}

/**
 * Première connexion : l'espace, nommé d'après l'adresse, se crée d'un clic une fois la case cochée.
 * `then` reçoit l'espace créé (accueil : ouverture ; connecteur : suite du consentement).
 */
export function welcome(
  email: string,
  then: (o: { id: string; slug: string }) => void | Promise<void>,
  sub: Child = tr({
    fr: [
      'Votre espace ',
      h('b', {}, spaceName(email)),
      ' est prêt à être créé. Vous pourrez le renommer à tout moment.',
    ],
    en: [
      'Your workspace ',
      h('b', {}, spaceName(email)),
      ' is ready to be created. You can rename it at any time.',
    ],
  }),
): Child[] {
  const slot = h('div');
  const form = h(
    'form',
    {
      onsubmit: ((e: Event) => {
        e.preventDefault();
        void act(
          slot,
          async () => {
            const o = await createFirst(email, isProfessional(form as HTMLFormElement));
            state.me = null;
            await then(o);
          },
          undefined,
          false,
        );
      }) as EventListener,
    },
    termsCheck(),
    h('div', { class: 'row' }, submit(tr({ fr: 'Créer mon espace', en: 'Create my workspace' }))),
    slot,
  );
  return [
    pageHead(tr({ fr: 'Bienvenue sur Kerno', en: 'Welcome to Kerno' }), sub),
    h('section', { class: 'card' }, h('div', { class: 'card-b' }, form)),
  ];
}

export async function homePage(): Promise<Child[] | null> {
  const me = state.me!;
  if (me.orgs.length) {
    navigate(`/orgs/${me.orgs[0]!.slug}`, true);
    return null;
  }
  return welcome(me.email, (o) => navigate(`/orgs/${o.slug}`, true));
}

function spaceForm(initial = '') {
  const slot = h('div');
  const name = input('name', {
    required: true,
    maxlength: '120',
    value: initial,
    autocomplete: 'organization',
  });
  const slug = input('slug', {
    required: true,
    pattern: SLUG,
    value: initial ? slugify(initial) : '',
    autocomplete: 'off',
    spellcheck: 'false',
    title: tr({
      fr: 'De 3 à 40 caractères : minuscules, chiffres et tirets, en commençant par une lettre',
      en: '3 to 40 characters: lowercase letters, digits and hyphens, starting with a letter',
    }),
  });
  let touched = false;
  name.addEventListener('input', () => {
    if (!touched) slug.value = name.value.trim() ? slugify(name.value) : '';
  });
  slug.addEventListener('input', () => {
    touched = true;
  });
  const form = h(
    'form',
    {
      onsubmit: ((e: Event) => {
        e.preventDefault();
        void act(
          slot,
          async () => {
            const o = await post<{ slug: string }>('/api/cp/orgs', {
              name: name.value.trim(),
              slug: slug.value,
              accept_terms: true,
              professional: isProfessional(form as HTMLFormElement),
            });
            state.me = null;
            navigate(`/orgs/${o.slug}`);
          },
          undefined,
          false,
        );
      }) as EventListener,
    },
    field(
      tr({ fr: 'Nom', en: 'Name' }),
      name,
      tr({
        fr: 'Renommable à tout moment dans Paramètres.',
        en: 'You can rename it at any time in Settings.',
      }),
    ),
    field(
      tr({ fr: 'Identifiant', en: 'Identifier' }),
      slug,
      tr({
        fr: ['Sert à partager : ', h('code', {}, '@identifiant/dossier'), '. Il ne pourra plus changer.'],
        en: ['Used for sharing: ', h('code', {}, '@identifier/folder'), '. It cannot be changed later.'],
      }),
    ),
    termsCheck(),
    h('div', { class: 'row' }, submit(tr({ fr: 'Créer l’espace', en: 'Create the workspace' }))),
    slot,
  );
  return h('section', { class: 'card' }, h('div', { class: 'card-b' }, form));
}

export async function newSpacePage(): Promise<Child[]> {
  return [
    pageHead(
      tr({ fr: 'Créer un espace', en: 'Create a workspace' }),
      tr({
        fr: 'Un espace réunit une équipe, ses clés et sa mémoire. Chacun a sa facturation et ses droits.',
        en: 'A workspace brings together a team, its keys and its memory. Each one has its own billing and permissions.',
      }),
    ),
    spaceForm(),
  ];
}
