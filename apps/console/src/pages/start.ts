// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/**
 * Premier pas : espace créé, outil connecté (clé prête et commande à coller, voyant allumé à la première
 * requête), équipe invitée. La clé créée ici n'est gardée qu'en mémoire, le temps de la page.
 */
import { get, post } from '../api.ts';
import {
  can,
  errorText,
  every,
  invalidateNav,
  link,
  markStarted,
  type NavInfo,
  navigate,
  notice,
  type Org,
  skipped,
  teamStepDone,
} from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { sitePath, tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import { btn, pageHead } from '../ui.ts';
import { hhmm, namesOf, verbs } from '../words.ts';
import { commandTabs } from './connect.ts';

const fresh = new Map<string, { name: string; secret: string }>();
const creatingKey = new Map<string, Promise<void>>();
const DAY = 86_400_000;
/** Nom de la première clé, créée d'office. */
const FIRST_KEY = tr({ fr: 'premier-agent', en: 'first-agent' });

async function createKey(o: Org, name: string) {
  const org = await get<any>(`/api/cp/orgs/${o.id}`);
  // Un membre ne peut pas dépasser ses propres droits : sa clé reprend les droits de base des membres.
  const perms = can(o, 'admin')
    ? ['read', 'write', 'append', 'claim']
    : namesOf(org.member_baseline_perms & 15);
  if (!perms.length)
    throw new Error(
      tr({
        fr: 'Vos droits ne permettent pas de créer une clé : demandez-en une à un administrateur.',
        en: 'Your permissions do not allow you to create a key: ask an admin for one.',
      }),
    );
  const r = await post<{ key: string }>(`/api/cp/orgs/${o.id}/api-keys`, {
    name,
    scopes: [{ pattern: '*', perms }],
    expires_at: new Date(Date.now() + 90 * DAY).toISOString(),
  });
  fresh.set(o.id, { name, secret: r.key });
  invalidateNav(o.id);
}

function once(o: Org, name: string) {
  let p = creatingKey.get(o.id);
  if (!p) {
    p = createKey(o, name).finally(() => creatingKey.delete(o.id));
    creatingKey.set(o.id, p);
  }
  return p;
}

const lastUse = (keys: any[]) =>
  keys
    .map((k) => k.last_used_at as string | null)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null;

export async function startPage(o: Org, nav: NavInfo): Promise<Child[]> {
  const base = `/orgs/${o.slug}`;
  let keys = await get<any[]>(`/api/cp/orgs/${o.id}/api-keys`);
  let error: string | null = null;
  if (!fresh.has(o.id) && !keys.some((k) => !k.revoked_at) && !lastUse(keys)) {
    try {
      await once(o, FIRST_KEY);
      keys = await get<any[]>(`/api/cp/orgs/${o.id}/api-keys`);
    } catch (e) {
      error = errorText(e);
    }
  }
  const team = await teamStepDone(o).catch(() => false);
  let used = lastUse(keys);
  const f = fresh.get(o.id);

  const leave = () => {
    fresh.delete(o.id);
    navigate(base);
  };
  const statusText = h('span', { role: 'status' });
  const statusBtn = h('span');
  const showStatus = () => {
    clear(statusText);
    clear(statusBtn);
    if (used) {
      append(statusText, [
        h('span', { class: 'dot live', 'aria-hidden': 'true' }),
        h('b', {}, tr({ fr: 'Connecté', en: 'Connected' })),
        tr({
          fr: ` : première requête reçue à ${hhmm(used)}`,
          en: `: first request received at ${hhmm(used)}`,
        }),
      ]);
      append(statusBtn, [btn(tr({ fr: 'Continuer', en: 'Continue' }), leave, 'primary')]);
    } else
      append(statusText, [
        h('span', { class: 'dot', 'aria-hidden': 'true' }),
        tr({
          fr: 'En attente de la première requête. Elle s’affiche ici moins d’une minute après.',
          en: 'Waiting for the first request. It shows up here less than a minute after it is made.',
        }),
      ]);
  };
  showStatus();
  const statusBox = h('div', { class: 'status' }, statusText, statusBtn);
  if (!used)
    every(5000, async () => {
      const ks = await get<any[]>(`/api/cp/orgs/${o.id}/api-keys`);
      used = lastUse(ks);
      if (!used) return undefined;
      markStarted(o.id);
      showStatus();
      return true;
    });

  const other = h('div');
  const guide = () =>
    h(
      'a',
      { href: `https://kerno.md${sitePath('claude')}`, target: '_blank', rel: 'noopener' },
      tr({ fr: 'pas-à-pas', en: 'step-by-step guide' }),
    );
  const connect: Child = f
    ? h(
        'p',
        {},
        tr({
          fr: ['Une clé ', h('b', {}, f.name), ' est prête, avec accès à tout l’espace.'],
          en: ['A key ', h('b', {}, f.name), ' is ready, with access to the whole workspace.'],
        }),
      )
    : used
      ? h(
          'p',
          {},
          tr({
            fr: [
              'Votre premier outil est connecté. Claude, Claude Code et Codex se connectent depuis l’outil lui-même, sans clé (',
              guide(),
              ') ; pour un autre outil, créez-lui sa propre clé.',
            ],
            en: [
              'Your first tool is connected. Claude, Claude Code and Codex connect from the tool itself, without a key (',
              guide(),
              '). For any other tool, create a key of its own.',
            ],
          }),
        )
      : [
          h(
            'p',
            {},
            keys.some((k) => !k.revoked_at)
              ? tr({
                  fr: 'Une clé existe déjà, mais son secret ne peut plus être affiché. Créez-en une pour cet outil : la commande prête à coller s’affichera ici.',
                  en: 'A key already exists, but its secret can no longer be displayed. Create one for this tool: the ready-to-paste command will appear here.',
                })
              : tr({
                  fr: [
                    'Claude, Claude Code et Codex se connectent sans clé (',
                    guide(),
                    '). Pour un autre outil, créez une clé : la commande prête à coller s’affichera ici.',
                  ],
                  en: [
                    'Claude, Claude Code and Codex connect without a key (',
                    guide(),
                    '). For any other tool, create a key: the ready-to-paste command will appear here.',
                  ],
                }),
          ),
          h(
            'div',
            { class: 'row' },
            btn(
              [icon('plus'), tr({ fr: 'Créer une clé', en: 'Create a key' })],
              () =>
                void once(o, keys.some((k) => k.name === FIRST_KEY) ? `agent-${keys.length + 1}` : FIRST_KEY)
                  .then(() => navigate(`${base}/start`))
                  .catch((e) => {
                    clear(other);
                    append(other, [notice('error', errorText(e))]);
                  }),
              'primary',
            ),
          ),
          other,
        ];

  const step = (state: 'done' | 'now' | 'todo', n: number, title: string, desc: Child) =>
    h(
      'li',
      { class: state === 'todo' ? undefined : state, 'aria-current': state === 'now' ? 'step' : undefined },
      h('span', { class: 'ic', 'aria-hidden': 'true' }, state === 'done' ? icon('check') : String(n)),
      h(
        'div',
        {},
        h(
          'b',
          {},
          state === 'done' ? h('span', { class: 'sr-only' }, tr({ fr: 'Fait : ', en: 'Done: ' })) : null,
          title,
        ),
        h('span', { class: 'd' }, desc),
      ),
    );
  const connected = !!used || nav.started;
  // Membre invité : l'espace existe déjà et l'équipe aussi ; on lui dit plutôt ce qu'il peut faire.
  const member = !can(o, 'admin');
  const baseline = member
    ? namesOf(((await get<any>(`/api/cp/orgs/${o.id}`).catch(() => null))?.member_baseline_perms ?? 0) & 15)
    : [];

  return [
    pageHead(
      member ? tr({ fr: 'Bienvenue', en: 'Welcome' }) : tr({ fr: 'Premier pas', en: 'Get started' }),
      member
        ? tr({
            fr: `Vous avez rejoint ${o.name}. Connectez votre outil : il partagera la mémoire de l’équipe.`,
            en: `You have joined ${o.name}. Connect your tool: it will share the team’s memory.`,
          })
        : tr({
            fr: 'Trois étapes pour que vos agents partagent la même mémoire.',
            en: 'Three steps for your agents to share the same memory.',
          }),
      [
        connected
          ? null
          : btn(
              tr({ fr: 'Plus tard', en: 'Later' }),
              () => {
                skipped.add(o.id);
                leave();
              },
              'ghost',
            ),
      ],
    ),
    error ? notice('error', error) : null,
    h(
      'div',
      { class: 'start' },
      h(
        'ol',
        { class: 'steps', 'aria-label': tr({ fr: 'Étapes', en: 'Steps' }) },
        member
          ? step('done', 1, tr({ fr: 'Espace rejoint', en: 'Workspace joined' }), [
              o.name,
              ', ',
              h('code', {}, `@${o.slug}`),
              tr({ fr: ', en tant que membre', en: ', as a member' }),
            ])
          : step('done', 1, tr({ fr: 'Espace créé', en: 'Workspace created' }), [
              o.name,
              ', ',
              h('code', {}, `@${o.slug}`),
              o.role === 'owner'
                ? tr({ fr: ', renommable dans Paramètres', en: ', can be renamed in Settings' })
                : '',
            ]),
        step(
          connected ? 'done' : 'now',
          2,
          tr({ fr: 'Connecter un outil', en: 'Connect a tool' }),
          tr({
            fr: 'Claude, Claude Code, Codex, Cursor ou tout client MCP',
            en: 'Claude, Claude Code, Codex, Cursor or any MCP client',
          }),
        ),
        member
          ? step(
              connected ? 'done' : 'todo',
              3,
              tr({ fr: 'Travailler avec l’équipe', en: 'Work with the team' }),
              baseline.length
                ? tr({
                    fr: [
                      `Vous pouvez ${verbs(baseline, 0)} dans tout l’espace ; `,
                      link(`${base}/grants`, 'vos accès'),
                    ],
                    en: [
                      `You can ${verbs(baseline, 0)} across the workspace; `,
                      link(`${base}/grants`, 'your access'),
                    ],
                  })
                : tr({
                    fr: 'Vos accès sont fixés dossier par dossier par un administrateur',
                    en: 'An admin sets your access folder by folder',
                  }),
            )
          : step(
              team ? 'done' : connected ? 'now' : 'todo',
              3,
              tr({ fr: 'Inviter l’équipe', en: 'Invite your team' }),
              can(o, 'admin') && !team
                ? tr({
                    fr: ['Facultatif, ', link(`${base}/members?inviter=1`, 'possible à tout moment')],
                    en: ['Optional, ', link(`${base}/members?inviter=1`, 'you can do it at any time')],
                  })
                : tr({ fr: 'Facultatif, possible à tout moment', en: 'Optional, you can do it at any time' }),
            ),
      ),
      h(
        'section',
        { class: 'card' },
        h('h2', { class: 'sr-only' }, tr({ fr: 'Connecter un outil', en: 'Connect a tool' })),
        f
          ? [...commandTabs(f.secret, connect), h('div', { class: 'card-b status-wrap' }, statusBox)]
          : h('div', { class: 'card-b' }, connect, statusBox),
      ),
    ),
  ];
}
