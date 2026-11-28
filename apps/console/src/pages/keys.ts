// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Clés API : une clé par outil ; création en trois choix (le reste replié), détail et remplacement en panneau. */
import { del, get, post } from '../api.ts';
import { announce, can, errorText, invalidateNav, notice, type Org, pushFlash, refresh } from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  btn,
  card,
  checked,
  checks,
  choices,
  confirmBtn,
  copyBtn,
  empty,
  field,
  group,
  iconBtn,
  input,
  isOn,
  more,
  pageHead,
  radio,
  type Sheet,
  segmented,
  select,
  submit,
  switchRow,
  table,
  val,
  withSheet,
} from '../ui.ts';
import { dateTime, dayLong, describeScopes, nouns, PERM_LABEL, PERM_ORDER, relTime } from '../words.ts';
import { commandTabs } from './connect.ts';

const DAY = 86_400_000;
export const PATH_PATTERN = '[a-z0-9][a-z0-9._\\-]{0,63}(/[a-z0-9][a-z0-9._\\-]{0,63}){0,7}';
export const PATTERN_PATTERN = `\\*|(@[a-z][a-z0-9\\-]{2,39}/)?(\\*|${PATH_PATTERN}(/\\*)?)`;
const RWAC = ['read', 'write', 'append', 'claim'];
export const PATH_TITLE = tr({
  fr: 'Chemin en minuscules, chiffres, points, tirets et soulignés, segments séparés par /',
  en: 'A path in lowercase letters, digits, dots, hyphens and underscores, with segments separated by /',
});
const ORG_OWNER = tr({ fr: 'L’espace (clé d’organisation)', en: 'The workspace (organization key)' });

/** Secret à montrer une seule fois, au rendu qui suit sa création. */
let result: { orgId: string; title: string; secret: string; note?: string } | null = null;

function resultCard(r: NonNullable<typeof result>) {
  return h(
    'section',
    { class: 'card result' },
    h(
      'div',
      { class: 'card-b' },
      h('h2', { class: 'result-h' }, r.title),
      h(
        'p',
        { class: 'sec' },
        r.note ??
          tr({
            fr: 'Copiez-la maintenant : elle ne sera plus affichée.',
            en: 'Copy it now: it will not be shown again.',
          }),
      ),
      h('code', { class: 'secret' }, r.secret),
      h(
        'div',
        { class: 'row' },
        copyBtn(
          () => r.secret,
          tr({ fr: 'Copier la clé', en: 'Copy the key' }),
          tr({ fr: 'Clé copiée', en: 'Key copied' }),
        ),
      ),
    ),
    commandTabs(r.secret, null),
  );
}

const recent = (v: string | null) => !!v && Date.now() - new Date(v).getTime() < DAY;

export async function keysPage(o: Org): Promise<Child[]> {
  const admin = can(o, 'admin');
  const [keys, sas, members] = await Promise.all([
    get<any[]>(`/api/cp/orgs/${o.id}/api-keys`),
    admin ? get<any[]>(`/api/cp/orgs/${o.id}/service-accounts`).catch(() => []) : Promise.resolve([]),
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
  ]);
  const live = keys.filter((k) => !k.revoked_at);
  const revoked = keys.length - live.length;
  const shown = result?.orgId === o.id ? result : null;
  result = null;

  const owner = (k: any) =>
    k.owner_service_account_id
      ? `${tr({ fr: 'Compte de service', en: 'Service account' })} ${sas.find((x) => x.id === k.owner_service_account_id)?.name ?? ''}`.trim()
      : k.owner_user_id
        ? (members.find((m) => m.user_id === k.owner_user_id)?.email ?? tr({ fr: 'Membre', en: 'Member' }))
        : ORG_OWNER;
  const expired = (k: any) => k.expires_at && new Date(k.expires_at).getTime() < Date.now();

  let sheet: Sheet;
  const rows = live.map((k) => [
    [
      h(
        'span',
        { class: 'nm' },
        k.name,
        k.environment === 'test' ? h('span', { class: 'tag' }, 'test') : null,
        expired(k) ? h('span', { class: 'tag warn' }, tr({ fr: 'expirée', en: 'expired' })) : null,
      ),
      h('span', { class: 'sub' }, `mb_${k.environment ?? 'live'}_${k.key_id}…`),
    ],
    describeScopes(k.scopes ?? []),
    [
      h('span', { class: recent(k.last_used_at) ? 'dot live' : 'dot', 'aria-hidden': 'true' }),
      relTime(k.last_used_at),
    ],
    iconBtn('more', tr({ fr: `Gérer la clé ${k.name}`, en: `Manage key ${k.name}` }), (e) =>
      sheet.open(k.name, tr({ fr: 'Clé API', en: 'API key' }), details(k), e.currentTarget as HTMLElement),
    ),
  ]);

  const list = card(
    null,
    live.length
      ? [
          table(
            [
              { label: tr({ fr: 'Nom', en: 'Name' }) },
              { label: tr({ fr: 'Accès', en: 'Access' }) },
              { label: tr({ fr: 'Dernier usage', en: 'Last used' }), cls: 'hide-s when' },
              { label: tr({ fr: 'Actions', en: 'Actions' }), cls: 'act', sr: true },
            ],
            rows,
            tr({ fr: 'Clés API actives', en: 'Active API keys' }),
          ),
          revoked
            ? h(
                'p',
                { class: 'hint table-foot' },
                tr({
                  fr: `${revoked} clé${revoked > 1 ? 's' : ''} révoquée${revoked > 1 ? 's' : ''}, masquée${revoked > 1 ? 's' : ''}.`,
                  en: `${revoked} revoked key${revoked > 1 ? 's' : ''}, hidden.`,
                }),
              )
            : null,
        ]
      : empty(
          tr({
            fr: 'Aucune clé pour l’instant. Créez-en une par outil ou par appareil.',
            en: 'No keys yet. Create one per tool or per device.',
          }),
        ),
    { flush: true },
  );
  sheet = withSheet(list);

  function details(k: any) {
    const slot = h('div');
    const many = (k.scopes ?? []).length > 1;
    return h(
      'div',
      {},
      h(
        'dl',
        { class: 'facts' },
        h('dt', {}, tr({ fr: 'Accès', en: 'Access' })),
        h('dd', {}, describeScopes(k.scopes ?? [])),
        many || (k.scopes?.[0] && k.scopes[0].pattern !== '*')
          ? [
              h('dt', {}, tr({ fr: 'Motifs', en: 'Patterns' })),
              h(
                'dd',
                {},
                (k.scopes ?? []).map((s: any) =>
                  h(
                    'span',
                    { class: 'scope-line' },
                    h('code', {}, s.pattern),
                    tr({ fr: ` : ${nouns(s.permissions ?? [])}`, en: `: ${nouns(s.permissions ?? [])}` }),
                  ),
                ),
              ),
            ]
          : null,
        h('dt', {}, tr({ fr: 'Propriétaire', en: 'Owner' })),
        h('dd', {}, owner(k)),
        h('dt', {}, tr({ fr: 'Identifiant', en: 'Identifier' })),
        h('dd', {}, h('code', {}, k.key_id)),
        h('dt', {}, tr({ fr: 'Créée', en: 'Created' })),
        h('dd', {}, dayLong(k.created_at)),
        h('dt', {}, tr({ fr: 'Dernier usage', en: 'Last used' })),
        h('dd', {}, k.last_used_at ? dateTime(k.last_used_at) : tr({ fr: 'jamais', en: 'never' })),
        h('dt', {}, tr({ fr: 'Expire', en: 'Expires' })),
        h('dd', {}, k.expires_at ? dayLong(k.expires_at) : tr({ fr: 'jamais', en: 'never' })),
      ),
      h(
        'div',
        { class: 'foot' },
        btn(
          tr({ fr: 'Remplacer la clé', en: 'Replace the key' }),
          () =>
            void post<{ key: string }>(`/api/cp/orgs/${o.id}/api-keys/${k.id}/rotate`, { grace_hours: 24 })
              .then((r) => {
                result = {
                  orgId: o.id,
                  title: tr({ fr: `Nouvelle clé pour « ${k.name} »`, en: `New key for “${k.name}”` }),
                  secret: r.key,
                  note: tr({
                    fr: 'L’ancienne reste valide 24 h, le temps de mettre vos outils à jour. Copiez la nouvelle maintenant : elle ne sera plus affichée.',
                    en: 'The old one remains valid for 24 hours while you update your tools. Copy the new one now: it will not be shown again.',
                  }),
                };
                announce(tr({ fr: 'Nouvelle clé créée.', en: 'New key created.' }));
                return refresh();
              })
              .catch((e) => {
                clear(slot);
                append(slot, [notice('error', errorText(e))]);
              }),
          'secondary',
        ),
        confirmBtn(
          tr({ fr: 'Révoquer', en: 'Revoke' }),
          tr({
            fr: 'Les outils qui l’utilisent perdront l’accès. Révoquer ?',
            en: 'Tools that use it will lose access. Revoke?',
          }),
          () =>
            del(`/api/cp/orgs/${o.id}/api-keys/${k.id}`)
              .then(() => {
                pushFlash(
                  notice('ok', tr({ fr: `Clé « ${k.name} » révoquée.`, en: `Key “${k.name}” revoked.` })),
                );
                announce(tr({ fr: 'Clé révoquée.', en: 'Key revoked.' }));
                return refresh();
              })
              .catch((e) => {
                clear(slot);
                append(slot, [notice('error', errorText(e))]);
              }),
        ),
      ),
      slot,
    );
  }

  function newKeyForm() {
    const slot = h('div');
    const folder = input('folder', {
      pattern: PATH_PATTERN,
      placeholder: tr({ fr: 'projet-x', en: 'project-x' }),
      autocomplete: 'off',
      spellcheck: 'false',
      title: PATH_TITLE,
    });
    const folderField = field(
      tr({ fr: 'Dossier', en: 'Folder' }),
      h('div', { class: 'with-icon' }, icon('folder'), folder),
      tr({ fr: 'Le dossier et tout ce qu’il contient.', en: 'The folder and everything in it.' }),
    );
    folderField.hidden = true;
    const scopeRows = h('div', { class: 'scope-rows' });
    let n = 0;
    const addRow = () => {
      const i = n++;
      const row = h(
        'div',
        { class: 'scope-row' },
        field(
          tr({ fr: 'Motif', en: 'Pattern' }),
          input(`pattern${i}`, {
            pattern: PATTERN_PATTERN,
            placeholder: tr({ fr: 'projet-x/*', en: 'project-x/*' }),
            autocomplete: 'off',
            spellcheck: 'false',
          }),
          i === 0
            ? tr({
                fr: [
                  'Tout l’espace : ',
                  h('code', {}, '*'),
                  '. Un dossier : ',
                  h('code', {}, 'projet-x/*'),
                  '.',
                ],
                en: [
                  'Whole workspace: ',
                  h('code', {}, '*'),
                  '. A folder: ',
                  h('code', {}, 'project-x/*'),
                  '.',
                ],
              })
            : undefined,
        ),
        group(
          tr({ fr: 'Droits', en: 'Permissions' }),
          checks(
            `p${i}_`,
            PERM_ORDER.map((p) => [p, PERM_LABEL[p]]),
            ['read'],
          ),
        ),
      );
      append(scopeRows, [row]);
    };
    addRow();
    const owners: [string, string][] = [['me', tr({ fr: 'Moi', en: 'Me' })]];
    if (admin) {
      for (const sa of sas.filter((x) => !x.disabled_at))
        owners.push([
          `sa:${sa.id}`,
          tr({ fr: `Compte de service : ${sa.name}`, en: `Service account: ${sa.name}` }),
        ]);
      owners.push(['org', ORG_OWNER]);
    }
    const form: HTMLFormElement = h(
      'form',
      {
        onsubmit: ((e: Event) => {
          e.preventDefault();
          clear(slot);
          const name = val(form, 'name');
          const custom = Array.from({ length: n }, (_, i) => ({
            pattern: val(form, `pattern${i}`),
            perms: checked(form, `p${i}_`),
          })).filter((x) => x.pattern);
          const access = radio(form, 'access');
          let scopes: { pattern: string; perms: string[] }[];
          if (custom.length) {
            if (custom.some((x) => !x.perms.length)) {
              append(slot, [
                notice(
                  'error',
                  tr({
                    fr: 'Cochez au moins un droit pour chaque motif.',
                    en: 'Select at least one permission for each pattern.',
                  }),
                ),
              ]);
              return;
            }
            scopes = custom;
          } else if (access === 'folder') {
            const path = folder.value.trim().replace(/^\/+|\/+$/g, '');
            if (!path) {
              append(slot, [notice('error', tr({ fr: 'Indiquez le dossier.', en: 'Enter the folder.' }))]);
              folder.focus();
              return;
            }
            scopes = [
              { pattern: path, perms: RWAC },
              { pattern: `${path}/*`, perms: RWAC },
            ];
          } else scopes = [{ pattern: '*', perms: access === 'read' ? ['read'] : RWAC }];
          const exp = radio(form, 'exp');
          const ownerV = val(form, 'owner') || 'me';
          const ownerBody =
            ownerV === 'org'
              ? { org: true }
              : ownerV.startsWith('sa:')
                ? { service_account: ownerV.slice(3) }
                : undefined;
          void post<{ key: string }>(`/api/cp/orgs/${o.id}/api-keys`, {
            name,
            env: isOn(form, 'test') ? 'test' : 'live',
            scopes,
            ...(ownerBody ? { owner: ownerBody } : {}),
            ...(exp === 'never'
              ? {}
              : { expires_at: new Date(Date.now() + Number(exp) * DAY).toISOString() }),
          })
            .then((r) => {
              result = {
                orgId: o.id,
                title: tr({ fr: `Clé « ${name} » créée`, en: `Key “${name}” created` }),
                secret: r.key,
              };
              invalidateNav(o.id);
              announce(tr({ fr: 'Clé créée.', en: 'Key created.' }));
              return refresh();
            })
            .catch((err) => append(slot, [notice('error', errorText(err))]));
        }) as EventListener,
      },
      field(
        tr({ fr: 'Nom', en: 'Name' }),
        input('name', {
          required: true,
          maxlength: '100',
          autocomplete: 'off',
          spellcheck: 'false',
          placeholder: tr({ fr: 'macbook-camille', en: 'macbook-alex' }),
        }),
        tr({ fr: 'Pour la reconnaître dans le journal.', en: 'To recognize it in the audit log.' }),
      ),
      group(
        tr({ fr: 'Accès', en: 'Access' }),
        choices(
          'access',
          [
            {
              value: 'all',
              label: tr({ fr: 'Tout l’espace', en: 'Whole workspace' }),
              desc: tr({ fr: 'Lire et écrire partout', en: 'Read and write everywhere' }),
            },
            {
              value: 'read',
              label: tr({ fr: 'Lecture seule', en: 'Read only' }),
              desc: tr({
                fr: 'Lire partout, sans rien modifier',
                en: 'Read everywhere, without changing anything',
              }),
            },
            {
              value: 'folder',
              label: tr({ fr: 'Un dossier', en: 'One folder' }),
              desc: tr({
                fr: 'Lire et écrire dans un seul dossier',
                en: 'Read and write in a single folder',
              }),
            },
          ],
          'all',
          (v) => {
            folderField.hidden = v !== 'folder';
            folder.required = v === 'folder';
          },
        ),
      ),
      folderField,
      group(
        tr({ fr: 'Expiration', en: 'Expiration' }),
        segmented(
          'exp',
          [
            ['90', tr({ fr: '90 jours', en: '90 days' })],
            ['365', tr({ fr: '1 an', en: '1 year' })],
            ['never', tr({ fr: 'Jamais', en: 'Never' })],
          ],
          '90',
        ),
      ),
      more(
        tr({ fr: 'Options avancées', en: 'Advanced options' }),
        tr({ fr: 'Clé de test, propriétaire, droits sur mesure', en: 'Test key, owner, custom permissions' }),
        h(
          'div',
          { class: 'stack-16' },
          switchRow(
            'test',
            false,
            tr({ fr: 'Clé de test', en: 'Test key' }),
            tr({
              fr: 'Préfixe mb_test_, pour vos essais et votre intégration continue',
              en: 'mb_test_ prefix, for your experiments and continuous integration',
            }),
          ),
          admin ? field(tr({ fr: 'Propriétaire', en: 'Owner' }), select('owner', owners, 'me')) : null,
          h(
            'div',
            {},
            h('p', { class: 'label' }, tr({ fr: 'Droits sur mesure', en: 'Custom permissions' })),
            h(
              'p',
              { class: 'hint' },
              tr({
                fr: 'S’ils sont remplis, ces motifs remplacent l’accès choisi plus haut.',
                en: 'If filled in, these patterns replace the access chosen above.',
              }),
            ),
            scopeRows,
            h(
              'div',
              { class: 'row add-row' },
              btn([icon('plus'), tr({ fr: 'Ajouter un motif', en: 'Add a pattern' })], addRow, 'ghost'),
            ),
          ),
        ),
      ),
      slot,
      h(
        'div',
        { class: 'foot' },
        submit(tr({ fr: 'Créer la clé', en: 'Create the key' })),
        btn(tr({ fr: 'Annuler', en: 'Cancel' }), () => sheet.close(), 'ghost'),
      ),
    );
    return form;
  }

  const newTitle = tr({ fr: 'Nouvelle clé', en: 'New key' });
  const newSub = tr({ fr: 'Pour un outil ou un appareil', en: 'For a tool or a device' });
  const newBtn = btn(
    [icon('plus'), newTitle],
    (e) => sheet.open(newTitle, newSub, newKeyForm(), e.currentTarget as HTMLElement),
    'primary',
  );
  // Lien « Nouvelle clé » (vue d'ensemble, premier pas) : le panneau s'ouvre une fois la page affichée,
  // et l'adresse perd son paramètre pour qu'un rafraîchissement ne le rouvre pas.
  if (new URLSearchParams(location.search).has('nouvelle')) {
    history.replaceState(null, '', location.pathname);
    setTimeout(() => sheet.open(newTitle, newSub, newKeyForm(), newBtn), 0);
  }

  return [
    pageHead(
      tr({ fr: 'Clés API', en: 'API keys' }),
      tr({
        fr: 'Une clé par outil ou par appareil, pour en couper une sans toucher aux autres.',
        en: 'One key per tool or device, so you can revoke one without affecting the others.',
      }),
      [newBtn],
    ),
    shown ? resultCard(shown) : null,
    sheet.el,
  ];
}
