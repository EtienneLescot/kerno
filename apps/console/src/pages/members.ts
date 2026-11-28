// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Membres : personnes et invitations, équipes, comptes de service des agents. */
import { del, get, patch, post, put } from '../api.ts';
import {
  act,
  announce,
  can,
  errorText,
  invalidateNav,
  notice,
  type Org,
  pushFlash,
  ROLE_LABEL,
  refresh,
  state,
} from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  btn,
  card,
  confirmBtn,
  empty,
  field,
  group,
  iconBtn,
  input,
  pageHead,
  radio,
  type Sheet,
  segmented,
  submit,
  withSheet,
} from '../ui.ts';
import { dayBare, dayLong, initials, relTime } from '../words.ts';

export async function membersPage(o: Org): Promise<Child[]> {
  const admin = can(o, 'admin');
  const [members, teams, sas, invites] = await Promise.all([
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
    get<any[]>(`/api/cp/orgs/${o.id}/teams`),
    admin ? get<any[]>(`/api/cp/orgs/${o.id}/service-accounts`).catch(() => []) : Promise.resolve([]),
    admin
      ? get<any[]>(`/api/auth/organization/list-invitations?organizationId=${o.id}`).catch(() => [])
      : Promise.resolve([]),
  ]);
  const me = state.me!.user_id;
  const slot = h('div');
  const email = (id: string) =>
    members.find((m) => m.user_id === id)?.email ?? tr({ fr: 'ancien membre', en: 'former member' });
  const ok = (msg: string) => () => {
    pushFlash(notice('ok', msg));
    announce(msg);
    return refresh();
  };
  const fail = (e: unknown) => {
    clear(slot);
    append(slot, [notice('error', errorText(e))]);
    slot.scrollIntoView({ block: 'nearest' });
  };
  const roles = o.role === 'owner' ? ['owner', 'admin', 'member'] : ['admin', 'member'];

  const people = card(
    tr({ fr: 'Personnes', en: 'People' }),
    h(
      'ul',
      { class: 'list' },
      members.map((m) => {
        const editable = admin && m.user_id !== me && (o.role === 'owner' || m.role !== 'owner');
        return h(
          'li',
          { class: 'wrap-s' },
          h(
            'div',
            { class: 'person' },
            h('span', { class: 'av round', 'aria-hidden': 'true' }, initials(m.name || m.email)),
            h(
              'div',
              {},
              h(
                'p',
                { class: 'em' },
                m.email,
                m.user_id === me ? [' ', h('span', { class: 'tag' }, tr({ fr: 'vous', en: 'you' }))] : null,
              ),
              h(
                'p',
                { class: 'meta' },
                [
                  m.name,
                  tr({
                    fr: `membre depuis le ${dayBare(m.created_at)}`,
                    en: `member since ${dayBare(m.created_at)}`,
                  }),
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
          ),
          h(
            'div',
            { class: 'end' },
            editable
              ? h(
                  'select',
                  {
                    class: 'role',
                    'aria-label': tr({ fr: `Rôle de ${m.email}`, en: `Role of ${m.email}` }),
                    onchange: ((e: Event) =>
                      void patch(`/api/cp/orgs/${o.id}/members/${m.user_id}`, {
                        role: (e.target as HTMLSelectElement).value,
                      })
                        .then(ok(tr({ fr: 'Rôle modifié.', en: 'Role changed.' })))
                        .catch(fail)) as EventListener,
                  },
                  roles.map((r) => h('option', { value: r, selected: r === m.role }, ROLE_LABEL[r]!)),
                )
              : h('span', { class: 'st' }, ROLE_LABEL[m.role] ?? m.role),
            editable
              ? confirmBtn(
                  tr({ fr: 'Retirer', en: 'Remove' }),
                  tr({ fr: `Retirer ${m.email} ?`, en: `Remove ${m.email}?` }),
                  () =>
                    del(`/api/cp/orgs/${o.id}/members/${m.user_id}`)
                      .then(ok(tr({ fr: 'Membre retiré.', en: 'Member removed.' })))
                      .catch(fail),
                  {
                    sm: true,
                  },
                )
              : null,
          ),
        );
      }),
    ),
    {
      flush: true,
      actions: h(
        'span',
        { class: 'hint' },
        tr({ fr: 'Nombre de membres illimité', en: 'Unlimited members' }),
      ),
    },
  );

  const waiting = invites.filter((i) => i.status === 'pending');
  const invitations =
    admin && waiting.length
      ? card(
          tr({ fr: 'Invitations en attente', en: 'Pending invitations' }),
          h(
            'ul',
            { class: 'list' },
            waiting.map((i) =>
              h(
                'li',
                { class: 'wrap-s' },
                h(
                  'div',
                  {},
                  h('p', { class: 'em' }, i.email),
                  h(
                    'p',
                    { class: 'meta' },
                    `${ROLE_LABEL[i.role] ?? i.role} · ${tr({ fr: 'expire', en: 'expires' })} ${relTime(i.expiresAt)}`,
                  ),
                ),
                h(
                  'div',
                  { class: 'end' },
                  btn(
                    tr({ fr: 'Annuler', en: 'Cancel' }),
                    () =>
                      void post('/api/auth/organization/cancel-invitation', { invitationId: i.id })
                        .then(() => {
                          invalidateNav(o.id);
                          return ok(tr({ fr: 'Invitation annulée.', en: 'Invitation canceled.' }))();
                        })
                        .catch(fail),
                    'ghost',
                    { class: 'sm' },
                  ),
                ),
              ),
            ),
          ),
          { flush: true },
        )
      : null;

  const teamName = input('team', { required: true, maxlength: '100', autocomplete: 'off' });
  const teamSlot = h('div');
  const teamCard = card(
    tr({ fr: 'Équipes', en: 'Teams' }),
    [
      teams.length
        ? h(
            'ul',
            { class: 'list' },
            teams.map((t) =>
              h(
                'li',
                { class: 'wrap-s' },
                h(
                  'div',
                  {},
                  h('p', { class: 'nm' }, t.name),
                  t.members.length
                    ? h(
                        'div',
                        {
                          class: 'chips',
                          role: 'list',
                          'aria-label': tr({ fr: `Membres de ${t.name}`, en: `Members of ${t.name}` }),
                        },
                        t.members.map((u: string) =>
                          h(
                            'span',
                            { class: admin ? 'chip' : 'chip ro', role: 'listitem' },
                            email(u),
                            admin
                              ? iconBtn(
                                  'x',
                                  tr({
                                    fr: `Retirer ${email(u)} de ${t.name}`,
                                    en: `Remove ${email(u)} from ${t.name}`,
                                  }),
                                  () =>
                                    void del(`/api/cp/orgs/${o.id}/teams/${t.id}/members/${u}`)
                                      .then(
                                        ok(
                                          tr({
                                            fr: 'Membre retiré de l’équipe.',
                                            en: 'Member removed from the team.',
                                          }),
                                        ),
                                      )
                                      .catch(fail),
                                )
                              : null,
                          ),
                        ),
                      )
                    : h('p', { class: 'meta' }, tr({ fr: 'Personne pour l’instant', en: 'Nobody yet' })),
                ),
                admin
                  ? h(
                      'div',
                      { class: 'end' },
                      members.some((m) => !t.members.includes(m.user_id))
                        ? h(
                            'select',
                            {
                              class: 'add-member',
                              'aria-label': tr({
                                fr: `Ajouter un membre à ${t.name}`,
                                en: `Add a member to ${t.name}`,
                              }),
                              onchange: ((e: Event) => {
                                const v = (e.target as HTMLSelectElement).value;
                                if (v)
                                  void put(`/api/cp/orgs/${o.id}/teams/${t.id}/members/${v}`)
                                    .then(
                                      ok(
                                        tr({
                                          fr: 'Membre ajouté à l’équipe.',
                                          en: 'Member added to the team.',
                                        }),
                                      ),
                                    )
                                    .catch(fail);
                              }) as EventListener,
                            },
                            h('option', { value: '' }, tr({ fr: 'Ajouter…', en: 'Add…' })),
                            members
                              .filter((m) => !t.members.includes(m.user_id))
                              .map((m) => h('option', { value: m.user_id }, m.email)),
                          )
                        : null,
                      confirmBtn(
                        tr({ fr: 'Supprimer', en: 'Delete' }),
                        tr({ fr: `Supprimer ${t.name} ?`, en: `Delete ${t.name}?` }),
                        () =>
                          del(`/api/cp/orgs/${o.id}/teams/${t.id}`)
                            .then(ok(tr({ fr: 'Équipe supprimée.', en: 'Team deleted.' })))
                            .catch(fail),
                        {
                          sm: true,
                        },
                      ),
                    )
                  : null,
              ),
            ),
          )
        : empty(
            tr({
              fr: 'Aucune équipe. Une équipe sert à donner des droits à plusieurs personnes d’un coup.',
              en: 'No teams. A team lets you grant permissions to several people at once.',
            }),
          ),
      admin
        ? h(
            'form',
            {
              class: 'inline-form card-foot',
              onsubmit: ((e: Event) => {
                e.preventDefault();
                void act(
                  teamSlot,
                  () => post(`/api/cp/orgs/${o.id}/teams`, { name: teamName.value.trim() }),
                  tr({ fr: 'Équipe créée.', en: 'Team created.' }),
                );
              }) as EventListener,
            },
            field(tr({ fr: 'Nouvelle équipe', en: 'New team' }), teamName),
            submit(tr({ fr: 'Créer', en: 'Create' }), 'secondary'),
            teamSlot,
          )
        : null,
    ],
    { flush: true, id: 'equipes' },
  );

  const saName = input('sa_name', {
    required: true,
    maxlength: '100',
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const saDesc = input('sa_desc', { maxlength: '300', autocomplete: 'off' });
  const saSlot = h('div');
  const saCard = admin
    ? card(
        tr({ fr: 'Comptes de service', en: 'Service accounts' }),
        [
          h(
            'p',
            { class: 'hint card-intro' },
            tr({
              fr: 'Des identités pour vos agents, sans personne derrière : leurs clés portent le rôle agent-service.',
              en: 'Identities for your agents, with no person behind them: their keys carry the agent-service role.',
            }),
          ),
          sas.length
            ? h(
                'ul',
                { class: 'list' },
                sas.map((x) =>
                  h(
                    'li',
                    { class: 'wrap-s' },
                    h(
                      'div',
                      {},
                      h('p', { class: 'nm' }, x.name),
                      h(
                        'p',
                        { class: 'meta' },
                        [
                          x.description,
                          x.disabled_at
                            ? tr({
                                fr: `désactivé le ${dayLong(x.disabled_at)}`,
                                en: `disabled on ${dayLong(x.disabled_at)}`,
                              })
                            : tr({
                                fr: `créé le ${dayLong(x.created_at)}`,
                                en: `created on ${dayLong(x.created_at)}`,
                              }),
                        ]
                          .filter(Boolean)
                          .join(' · '),
                      ),
                    ),
                    h(
                      'div',
                      { class: 'end' },
                      x.disabled_at
                        ? h('span', { class: 'st' }, tr({ fr: 'désactivé', en: 'disabled' }))
                        : confirmBtn(
                            tr({ fr: 'Désactiver', en: 'Disable' }),
                            tr({
                              fr: 'Ses clés cesseront de fonctionner. Désactiver ?',
                              en: 'Its keys will stop working. Disable?',
                            }),
                            () =>
                              post(`/api/cp/orgs/${o.id}/service-accounts/${x.id}/disable`)
                                .then(
                                  ok(
                                    tr({
                                      fr: 'Compte de service désactivé.',
                                      en: 'Service account disabled.',
                                    }),
                                  ),
                                )
                                .catch(fail),
                            { sm: true },
                          ),
                    ),
                  ),
                ),
              )
            : null,
          h(
            'form',
            {
              class: 'inline-form card-foot',
              onsubmit: ((e: Event) => {
                e.preventDefault();
                void act(
                  saSlot,
                  () =>
                    post(`/api/cp/orgs/${o.id}/service-accounts`, {
                      name: saName.value.trim(),
                      ...(saDesc.value.trim() ? { description: saDesc.value.trim() } : {}),
                    }),
                  tr({ fr: 'Compte de service créé.', en: 'Service account created.' }),
                );
              }) as EventListener,
            },
            field(tr({ fr: 'Nom', en: 'Name' }), saName),
            field(tr({ fr: 'Description (facultative)', en: 'Description (optional)' }), saDesc),
            submit(tr({ fr: 'Créer', en: 'Create' }), 'secondary'),
            saSlot,
          ),
        ],
        { flush: true, id: 'comptes-de-service' },
      )
    : null;

  let sheet: Sheet;
  const inviteForm = () => {
    const fslot = h('div');
    const mail = input('email', { type: 'email', required: true, autocomplete: 'off', spellcheck: 'false' });
    const form: HTMLFormElement = h(
      'form',
      {
        onsubmit: ((e: Event) => {
          e.preventDefault();
          const to = mail.value.trim();
          void act(
            fslot,
            async () => {
              await post('/api/auth/organization/invite-member', {
                email: to,
                role: radio(form, 'role') || 'member',
                organizationId: o.id,
              });
              invalidateNav(o.id);
            },
            tr({ fr: `Invitation envoyée à ${to}.`, en: `Invitation sent to ${to}.` }),
          );
        }) as EventListener,
      },
      field(tr({ fr: 'Adresse e-mail', en: 'Email address' }), mail),
      group(
        tr({ fr: 'Rôle', en: 'Role' }),
        segmented(
          'role',
          [
            ['member', ROLE_LABEL.member!],
            ['admin', ROLE_LABEL.admin!],
          ],
          'member',
        ),
        tr({
          fr: 'Un administrateur gère les clés, les droits, les partages et la facturation.',
          en: 'An admin manages keys, permissions, shares and billing.',
        }),
      ),
      fslot,
      h(
        'div',
        { class: 'foot' },
        submit(tr({ fr: 'Envoyer l’invitation', en: 'Send the invitation' })),
        btn(tr({ fr: 'Annuler', en: 'Cancel' }), () => sheet.close(), 'ghost'),
      ),
    );
    return form;
  };
  const invite = tr({ fr: 'Inviter', en: 'Invite' });
  const inviteSub = tr({ fr: `Dans ${o.name}`, en: `To ${o.name}` });
  const inviteBtn = admin
    ? btn(
        [icon('plus'), invite],
        (e) => sheet.open(invite, inviteSub, inviteForm(), e.currentTarget as HTMLElement),
        'primary',
      )
    : null;
  sheet = withSheet(people, invitations, teamCard, saCard);
  if (admin && new URLSearchParams(location.search).has('inviter')) {
    history.replaceState(null, '', location.pathname + location.hash);
    setTimeout(() => sheet.open(invite, inviteSub, inviteForm(), inviteBtn), 0);
  }

  return [
    pageHead(
      tr({ fr: 'Membres', en: 'Members' }),
      tr({
        fr: 'Les personnes de l’espace, leurs équipes et les comptes de service de vos agents.',
        en: 'The people in the workspace, their teams and the service accounts of your agents.',
      }),
      [inviteBtn],
    ),
    slot,
    sheet.el,
  ];
}
