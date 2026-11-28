// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Droits : ce que chacun peut faire par défaut, les droits accordés en phrases, l'ajout en panneau
 *  et la vérification d'un accès (pourquoi telle personne ou telle clé peut, ou non, agir sur un chemin). */
import { del, get, post } from '../api.ts';
import {
  act,
  announce,
  can,
  errorText,
  link,
  notice,
  type Org,
  pushFlash,
  ROLE_LABEL,
  refresh,
} from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  btn,
  card,
  checked,
  checks,
  confirmBtn,
  empty,
  field,
  group,
  input,
  more,
  pageHead,
  radio,
  type Sheet,
  segmented,
  submit,
  val,
  withSheet,
} from '../ui.ts';
import { dayShort, namesOf, nouns, PERM_LABEL, PERM_ORDER, relTime, verbs, where } from '../words.ts';
import { PATH_PATTERN, PATTERN_PATTERN } from './keys.ts';

const DAY = 86_400_000;
const ID_COL: Record<string, string> = {
  team: 'grantee_team_id',
  user: 'grantee_user_id',
  service_account: 'grantee_service_account_id',
  api_key: 'grantee_api_key_id',
};
/** Sujet d'un droit, au format des décisions d'accès (`role:member`, `team:…`, `user:…`…). */
const subjectOf = (g: any): string =>
  g.grantee_type === 'member_role'
    ? `role:${g.grantee_role}`
    : `${g.grantee_type}:${g[ID_COL[g.grantee_type] ?? ''] ?? ''}`;
const low = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const ALL_MEMBERS = tr({ fr: 'Tous les membres', en: 'All members' });
const ALL_AGENTS = tr({ fr: 'Tous les agents', en: 'All agents' });
const PEOPLE = tr({ fr: 'Personnes', en: 'People' });
const KEYS = tr({ fr: 'Clés', en: 'Keys' });
const NEW_GRANT = tr({ fr: 'Nouveau droit', en: 'New grant' });

interface Row {
  ids: string[];
  pattern: string;
  /** Paire « x » + « x/* » : le dossier et tout ce qu'il contient. */
  folder: boolean;
  effect: 'allow' | 'deny';
  names: string[];
  subject: string;
  expires_at: string | null;
  created_at: string;
}

/** Regroupe les paires « x » + « x/* » créées ensemble (même sujet, même effet, mêmes droits). */
function rowsOf(grants: any[]): Row[] {
  const k = (g: any) => `${subjectOf(g)}|${g.effect}|${g.perms}|${g.expires_at ?? ''}`;
  const byKey = new Map(grants.map((g) => [`${k(g)}|${g.pattern}`, g]));
  const out: Row[] = [];
  for (const g of grants) {
    const p: string = g.pattern;
    if (p.endsWith('/*') && byKey.has(`${k(g)}|${p.slice(0, -2)}`)) continue;
    const twin = p.endsWith('*') ? undefined : byKey.get(`${k(g)}|${p}/*`);
    out.push({
      ids: twin ? [g.id, twin.id] : [g.id],
      pattern: p,
      folder: !!twin,
      effect: g.effect,
      names: g.permissions ?? namesOf(g.perms),
      subject: subjectOf(g),
      expires_at: g.expires_at,
      created_at: g.created_at,
    });
  }
  return out.sort((a, b) => a.pattern.localeCompare(b.pattern) || a.created_at.localeCompare(b.created_at));
}

/** Lieu d'un droit : « dans tout l’espace », « dans projet-x », « sur projet-x seulement ». */
function placeOf(r: Pick<Row, 'pattern' | 'folder'>): Child {
  if (r.pattern === '*' || r.folder || r.pattern.endsWith('/*')) return where(r.pattern);
  return tr({
    fr: ['sur ', h('code', {}, r.pattern), ' seulement'],
    en: ['on ', h('code', {}, r.pattern), ' only'],
  });
}

export async function grantsPage(o: Org): Promise<Child[]> {
  const admin = can(o, 'admin');
  const [org, grants, members, teams, sas, keys] = await Promise.all([
    get<any>(`/api/cp/orgs/${o.id}`),
    get<any[]>(`/api/cp/orgs/${o.id}/grants`),
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
    get<any[]>(`/api/cp/orgs/${o.id}/teams`).catch(() => []),
    admin ? get<any[]>(`/api/cp/orgs/${o.id}/service-accounts`).catch(() => []) : Promise.resolve([]),
    get<any[]>(`/api/cp/orgs/${o.id}/api-keys`).catch(() => []),
  ]);
  const slot = h('div');
  const fail = (e: unknown) => {
    clear(slot);
    append(slot, [notice('error', errorText(e))]);
    slot.scrollIntoView({ block: 'nearest' });
  };

  /** Qui : libellé d'un sujet, et s'il désigne plusieurs personnes (accord du verbe). */
  const who = (subject: string): { label: string; plural: boolean } => {
    const i = subject.indexOf(':');
    const type = subject.slice(0, i);
    const id = subject.slice(i + 1);
    switch (type) {
      case 'role':
        return id === 'agent-service'
          ? { label: ALL_AGENTS, plural: true }
          : {
              label:
                id === 'member'
                  ? ALL_MEMBERS
                  : tr({ fr: `Les ${low(ROLE_LABEL[id] ?? id)}s`, en: `All ${low(ROLE_LABEL[id] ?? id)}s` }),
              plural: true,
            };
      case 'team': {
        const t = teams.find((t) => t.id === id)?.name;
        return {
          label: tr({
            fr: `L’équipe ${t ?? 'supprimée'}`,
            en: t ? `The team ${t}` : 'A deleted team',
          }),
          plural: false,
        };
      }
      case 'user':
        return {
          label:
            members.find((m) => m.user_id === id)?.email ??
            tr({ fr: 'Un ancien membre', en: 'A former member' }),
          plural: false,
        };
      case 'service_account':
        return {
          label:
            `${tr({ fr: 'Le compte de service', en: 'The service account' })} ${sas.find((s) => s.id === id)?.name ?? ''}`.trim(),
          plural: false,
        };
      case 'api_key':
        return {
          label: `${tr({ fr: 'La clé', en: 'The key' })} ${keys.find((k) => k.id === id)?.name ?? ''}`.trim(),
          plural: false,
        };
      default:
        return { label: subject, plural: false };
    }
  };
  /** « peut », « ne peuvent pas », « pourra »… selon le nombre, l'effet et le temps. */
  const modal = (plural: boolean, effect: string, future = false) =>
    tr({
      fr: future
        ? effect === 'deny'
          ? plural
            ? ' ne pourront plus '
            : ' ne pourra plus '
          : plural
            ? ' pourront '
            : ' pourra '
        : effect === 'deny'
          ? plural
            ? ' ne peuvent pas '
            : ' ne peut pas '
          : plural
            ? ' peuvent '
            : ' peut ',
      en: future
        ? effect === 'deny'
          ? ' will no longer be able to '
          : ' will be able to '
        : effect === 'deny'
          ? ' cannot '
          : ' can ',
    });
  const doWhat = (names: string[], effect: string) =>
    effect === 'allow' && names.includes('admin')
      ? tr({ fr: 'tout faire, droits compris,', en: 'do anything, including managing permissions,' })
      : verbs(names, 0);

  // ---------------------------------------------------------------- par défaut
  const base = namesOf(org.member_baseline_perms ?? 0).filter((p) => p !== 'admin');
  const defaults = card(
    tr({ fr: 'Par défaut', en: 'Defaults' }),
    [
      h(
        'p',
        {},
        base.length
          ? tr({
              fr: ['Tout membre peut ', h('b', {}, verbs(base, 0)), ' partout dans l’espace.'],
              en: ['Every member can ', h('b', {}, verbs(base, 0)), ' everywhere in the workspace.'],
            })
          : tr({
              fr: 'Un membre n’a aucun droit par défaut : seuls les droits accordés ci-dessous comptent.',
              en: 'Members have no default permissions: only the grants below apply.',
            }),
      ),
      h(
        'p',
        { class: 'hint' },
        tr({
          fr: 'Les administrateurs ont tous les droits. Les agents (comptes de service, clés d’espace) n’ont que les droits accordés ici, dans la limite de leur clé.',
          en: 'Admins have all permissions. Agents (service accounts, workspace keys) only have the permissions granted here, within the limits of their key.',
        }),
      ),
    ],
    {
      actions:
        o.role === 'owner'
          ? link(`/orgs/${o.slug}/settings#base`, tr({ fr: 'Modifier', en: 'Edit' }), { class: 'btn ghost' })
          : null,
    },
  );

  // ---------------------------------------------------------------- droits accordés
  const rows = rowsOf(grants);
  const now = Date.now();
  let sheet: Sheet;
  const list = card(
    tr({ fr: 'Droits accordés', en: 'Grants' }),
    rows.length
      ? h(
          'ul',
          { class: 'list' },
          rows.map((r) => {
            const w = who(r.subject);
            const expired = r.expires_at !== null && new Date(r.expires_at).getTime() <= now;
            return h(
              'li',
              { class: 'wrap-s' },
              h(
                'div',
                {},
                h(
                  'p',
                  {},
                  h('b', {}, w.label),
                  modal(w.plural, r.effect),
                  doWhat(r.names, r.effect),
                  ' ',
                  placeOf(r),
                  '.',
                  r.effect === 'deny'
                    ? h('span', { class: 'tag warn' }, tr({ fr: 'interdiction', en: 'deny' }))
                    : null,
                  expired ? h('span', { class: 'tag' }, tr({ fr: 'expiré', en: 'expired' })) : null,
                ),
                h(
                  'p',
                  { class: 'meta' },
                  r.expires_at && !expired
                    ? tr({
                        fr: `Expire ${relTime(r.expires_at)} · ajouté ${dayShort(r.created_at)}`,
                        en: `Expires ${relTime(r.expires_at)} · added ${dayShort(r.created_at)}`,
                      })
                    : tr({ fr: `Ajouté ${dayShort(r.created_at)}`, en: `Added ${dayShort(r.created_at)}` }),
                ),
              ),
              admin
                ? h(
                    'div',
                    { class: 'end' },
                    confirmBtn(
                      tr({ fr: 'Retirer', en: 'Remove' }),
                      tr({ fr: 'Retirer ce droit ?', en: 'Remove this grant?' }),
                      () =>
                        Promise.all(r.ids.map((id) => del(`/api/cp/orgs/${o.id}/grants/${id}`)))
                          .then(() => {
                            const m = tr({ fr: 'Droit retiré.', en: 'Grant removed.' });
                            pushFlash(notice('ok', m));
                            announce(m);
                            return refresh();
                          })
                          .catch(fail),
                      { sm: true },
                    ),
                  )
                : null,
            );
          }),
        )
      : empty(
          tr({
            fr: 'Aucun droit particulier : chacun a les droits par défaut.',
            en: 'No specific grants: everyone has the default permissions.',
          }),
          admin
            ? btn(
                [icon('plus'), tr({ fr: 'Ajouter un droit', en: 'Add a grant' })],
                (e) => openForm(e.currentTarget as HTMLElement),
                'secondary',
              )
            : null,
        ),
    { flush: true },
  );

  // ---------------------------------------------------------------- nouveau droit
  const grantForm = () => {
    const fslot = h('div');
    const sentence = h('p', { class: 'sentence', 'aria-live': 'polite' });
    const people = members.map((m) => h('option', { value: `user:${m.user_id}` }, m.email));
    const target = h(
      'select',
      { name: 'who', required: true },
      h('option', { value: '' }, tr({ fr: 'Choisir…', en: 'Choose…' })),
      h(
        'optgroup',
        { label: tr({ fr: 'Groupes', en: 'Groups' }) },
        h('option', { value: 'role:member' }, ALL_MEMBERS),
        h('option', { value: 'role:agent-service' }, ALL_AGENTS),
      ),
      teams.length
        ? h(
            'optgroup',
            { label: tr({ fr: 'Équipes', en: 'Teams' }) },
            teams.map((t) => h('option', { value: `team:${t.id}` }, t.name)),
          )
        : null,
      h('optgroup', { label: PEOPLE }, people),
      sas.some((s) => !s.disabled_at)
        ? h(
            'optgroup',
            { label: tr({ fr: 'Comptes de service', en: 'Service accounts' }) },
            sas
              .filter((s) => !s.disabled_at)
              .map((s) => h('option', { value: `service_account:${s.id}` }, s.name)),
          )
        : null,
      keys.some((k) => !k.revoked_at)
        ? h(
            'optgroup',
            { label: KEYS },
            keys.filter((k) => !k.revoked_at).map((k) => h('option', { value: `api_key:${k.id}` }, k.name)),
          )
        : null,
    );
    const folder = input('pattern', {
      required: true,
      pattern: PATTERN_PATTERN,
      placeholder: tr({ fr: 'projet-x', en: 'project-x' }),
      autocomplete: 'off',
      spellcheck: 'false',
      title: tr({
        fr: 'Un chemin (projet-x), * pour tout l’espace, ou @partenaire/dossier pour un partage reçu',
        en: 'A path (project-x), * for the whole workspace, or @partner/folder for a received share',
      }),
    });
    const form: HTMLFormElement = h(
      'form',
      {
        oninput: () => say(),
        onchange: () => say(),
        onsubmit: ((e: Event) => {
          e.preventDefault();
          clear(fslot);
          const names = checked(form, 'p_');
          if (!names.length) {
            append(fslot, [
              notice('error', tr({ fr: 'Cochez au moins un droit.', en: 'Select at least one permission.' })),
            ]);
            return;
          }
          const w = val(form, 'who');
          const i = w.indexOf(':');
          const type = w.slice(0, i);
          const id = w.slice(i + 1);
          const grantee = type === 'role' ? { type: 'member_role', role: id } : { type, id };
          const raw = val(form, 'pattern').replace(/^\/+|\/+$/g, '');
          const patterns = raw === '*' || raw.endsWith('/*') ? [raw] : [raw, `${raw}/*`];
          const exp = radio(form, 'exp');
          const expires = exp === 'never' ? null : new Date(Date.now() + Number(exp) * DAY).toISOString();
          void act(
            fslot,
            async () => {
              for (const pattern of patterns)
                await post(`/api/cp/orgs/${o.id}/grants`, {
                  pattern,
                  effect: radio(form, 'effect') || 'allow',
                  perms: names,
                  grantee,
                  ...(expires ? { expires_at: expires } : {}),
                });
            },
            tr({ fr: 'Droit ajouté.', en: 'Grant added.' }),
          );
        }) as EventListener,
      },
      field(tr({ fr: 'Pour qui', en: 'For whom' }), target),
      field(
        tr({ fr: 'Dossier', en: 'Folder' }),
        h('div', { class: 'with-icon' }, icon('folder'), folder),
        tr({
          fr: ['Le dossier et tout ce qu’il contient. ', h('code', {}, '*'), ' pour tout l’espace.'],
          en: ['The folder and everything in it. ', h('code', {}, '*'), ' for the whole workspace.'],
        }),
      ),
      group(
        tr({ fr: 'Droits', en: 'Permissions' }),
        checks(
          'p_',
          PERM_ORDER.map((p) => [p, PERM_LABEL[p]]),
          ['read'],
        ),
        tr({
          fr: 'Administrer : tout faire dans ce dossier, y compris en gérer les droits.',
          en: 'Administer: do anything in this folder, including managing its permissions.',
        }),
      ),
      more(
        tr({ fr: 'Options avancées', en: 'Advanced options' }),
        tr({ fr: 'Interdiction, durée', en: 'Deny, duration' }),
        h(
          'div',
          { class: 'stack-16' },
          group(
            tr({ fr: 'Effet', en: 'Effect' }),
            segmented(
              'effect',
              [
                ['allow', tr({ fr: 'Autoriser', en: 'Allow' })],
                ['deny', tr({ fr: 'Interdire', en: 'Deny' })],
              ],
              'allow',
            ),
            tr({
              fr: 'Une interdiction l’emporte sur les droits par défaut et sur les autres droits accordés.',
              en: 'A deny rule overrides the default permissions and any other grants.',
            }),
          ),
          group(
            tr({ fr: 'Durée', en: 'Duration' }),
            segmented(
              'exp',
              [
                ['never', tr({ fr: 'Sans fin', en: 'No end' })],
                ['30', tr({ fr: '30 jours', en: '30 days' })],
                ['90', tr({ fr: '90 jours', en: '90 days' })],
              ],
              'never',
            ),
          ),
        ),
      ),
      sentence,
      fslot,
      h(
        'div',
        { class: 'foot' },
        submit(tr({ fr: 'Ajouter le droit', en: 'Add the grant' })),
        btn(tr({ fr: 'Annuler', en: 'Cancel' }), () => sheet.close(), 'ghost'),
      ),
    );
    const say = () => {
      clear(sentence);
      const w = val(form, 'who');
      const names = checked(form, 'p_');
      const raw = val(form, 'pattern').replace(/^\/+|\/+$/g, '');
      if (!w || !names.length || !raw) {
        append(sentence, [
          tr({
            fr: 'Choisissez qui, où et quels droits : la phrase s’écrira ici.',
            en: 'Choose who, where and which permissions: the sentence will appear here.',
          }),
        ]);
        return;
      }
      const effect = radio(form, 'effect') || 'allow';
      const x = who(w);
      append(sentence, [
        h('b', {}, x.label),
        modal(x.plural, effect, true),
        doWhat(names, effect),
        ' ',
        placeOf({ pattern: raw, folder: raw !== '*' && !raw.endsWith('/*') }),
        '.',
      ]);
    };
    say();
    return form;
  };
  const openForm = (from: HTMLElement | null) =>
    sheet.open(
      NEW_GRANT,
      tr({ fr: 'Pour une personne, une équipe ou un agent', en: 'For a person, a team or an agent' }),
      grantForm(),
      from,
    );

  // ---------------------------------------------------------------- vérifier un accès
  const explain = admin ? explainCard(o, members, keys, who) : null;

  sheet = withSheet(defaults, list, explain);
  const addBtn = admin
    ? btn([icon('plus'), NEW_GRANT], (e) => openForm(e.currentTarget as HTMLElement), 'primary')
    : null;
  return [
    pageHead(
      tr({ fr: 'Droits', en: 'Permissions' }),
      admin
        ? tr({
            fr: 'Qui peut lire et écrire quoi, au-delà des droits par défaut.',
            en: 'Who can read and write what, beyond the default permissions.',
          })
        : tr({
            fr: 'Qui peut lire et écrire quoi. Seuls les administrateurs modifient les droits.',
            en: 'Who can read and write what. Only admins can change permissions.',
          }),
      [addBtn],
    ),
    slot,
    sheet.el,
  ];
}

function explainCard(
  o: Org,
  members: any[],
  keys: any[],
  who: (s: string) => { label: string; plural: boolean },
) {
  const out = h('div', { class: 'explain', 'aria-live': 'polite' });
  const perms = (n: number) =>
    namesOf(n).length ? nouns(namesOf(n)) : tr({ fr: 'aucun droit', en: 'no permissions' });
  const step = (t: any): Child => {
    const d = t.detail ?? {};
    switch (t.step) {
      case 'baseline':
        if (d.mount && !d.perms)
          return tr({
            fr: 'Chemin d’un partage reçu : pas de droits par défaut.',
            en: 'Path of a received share: no default permissions.',
          });
        if (d.role === 'owner' || d.role === 'admin')
          return tr({
            fr: `${ROLE_LABEL[d.role]} : tous les droits.`,
            en: `${ROLE_LABEL[d.role]}: all permissions.`,
          });
        if (d.role === 'member')
          return d.perms
            ? tr({
                fr: `Membre : droits par défaut (${perms(d.perms)}).`,
                en: `Member: default permissions (${perms(d.perms)}).`,
              })
            : tr({ fr: 'Membre : aucun droit par défaut.', en: 'Member: no default permissions.' });
        return tr({ fr: 'Agent : aucun droit par défaut.', en: 'Agent: no default permissions.' });
      case 'grant_allow':
        return tr({
          fr: [`Droit accordé à ${low(who(d.subject).label)} `, where(d.pattern), ` : ${perms(d.perms)}.`],
          en: [
            `Permission granted to ${low(who(d.subject).label)} `,
            where(d.pattern),
            `: ${perms(d.perms)}.`,
          ],
        });
      case 'grant_deny':
        return tr({
          fr: [`Interdiction pour ${low(who(d.subject).label)} `, where(d.pattern), ` : ${perms(d.perms)}.`],
          en: [`Deny rule for ${low(who(d.subject).label)} `, where(d.pattern), `: ${perms(d.perms)}.`],
        });
      case 'key_scopes':
        return d.perms
          ? tr({ fr: `Limité par la clé : ${perms(d.perms)}.`, en: `Limited by the key: ${perms(d.perms)}.` })
          : tr({ fr: 'La clé ne couvre pas ce chemin.', en: 'The key does not cover this path.' });
      case 'share_set':
        return d.perms
          ? tr({
              fr: `Ouvert par le partage : ${perms(d.perms)}.`,
              en: `Opened by the share: ${perms(d.perms)}.`,
            })
          : tr({ fr: 'Aucun partage actif ne couvre ce chemin.', en: 'No active share covers this path.' });
      default:
        return String(t.step);
    }
  };
  const principal = h(
    'select',
    { name: 'principal', required: true },
    h(
      'optgroup',
      { label: PEOPLE },
      members.map((m) => h('option', { value: `user:${m.user_id}` }, m.email)),
    ),
    keys.some((k) => !k.revoked_at)
      ? h(
          'optgroup',
          { label: KEYS },
          keys
            .filter((k) => !k.revoked_at)
            .map((k) =>
              h('option', { value: `key:${k.id}` }, tr({ fr: `Clé ${k.name}`, en: `Key ${k.name}` })),
            ),
        )
      : null,
  );
  const topic = input('topic', {
    required: true,
    pattern: `(@[a-z][a-z0-9\\-]{2,39}/)?${PATH_PATTERN}`,
    placeholder: tr({ fr: 'projet-x/plan', en: 'project-x/plan' }),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const form: HTMLFormElement = h(
    'form',
    {
      class: 'inline-form',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        clear(out);
        const p = val(form, 'principal');
        const i = p.indexOf(':');
        const kind = p.slice(0, i);
        const id = p.slice(i + 1);
        const ref = val(form, 'topic').replace(/^\/+|\/+$/g, '');
        const name =
          kind === 'user'
            ? (members.find((m) => m.user_id === id)?.email ?? tr({ fr: 'Ce membre', en: 'This member' }))
            : `${tr({ fr: 'La clé', en: 'The key' })} ${keys.find((k) => k.id === id)?.name ?? ''}`.trim();
        void post(`/api/cp/orgs/${o.id}/acl/explain`, {
          topic: ref,
          principal: kind === 'user' ? { user_id: id } : { api_key_id: id },
        })
          .then((r) => {
            const names: string[] = r.permissions ?? [];
            append(out, [
              h(
                'p',
                { class: 'sentence' },
                names.length
                  ? [
                      h('b', {}, name),
                      tr({ fr: ' peut ', en: ' can ' }),
                      h('b', {}, verbs(names, 0)),
                      ' ',
                      h('code', {}, ref),
                      '.',
                    ]
                  : [
                      h('b', {}, name),
                      tr({ fr: ' n’a aucun accès à ', en: ' has no access to ' }),
                      h('code', {}, ref),
                      '.',
                    ],
                r.external
                  ? tr({
                      fr: ' Ce chemin appartient à un espace partenaire.',
                      en: ' This path belongs to a partner workspace.',
                    })
                  : null,
              ),
              (r.trace ?? []).length
                ? h(
                    'ol',
                    { class: 'trace', 'aria-label': tr({ fr: 'Raisons', en: 'Reasons' }) },
                    (r.trace as any[]).map((t) => h('li', {}, step(t))),
                  )
                : null,
            ]);
          })
          .catch((err) => append(out, [notice('error', errorText(err))]));
      }) as EventListener,
    },
    field(tr({ fr: 'Qui', en: 'Who' }), principal),
    field(tr({ fr: 'Chemin', en: 'Path' }), topic),
    submit(tr({ fr: 'Vérifier', en: 'Check' }), 'secondary'),
  );
  return card(
    tr({ fr: 'Vérifier un accès', en: 'Check access' }),
    [
      h(
        'p',
        { class: 'hint card-intro' },
        tr({
          fr: 'Ce qu’une personne ou une clé peut faire sur un chemin précis, et pourquoi.',
          en: 'What a person or a key can do on a specific path, and why.',
        }),
      ),
      form,
      out,
    ],
    { id: 'verifier' },
  );
}
