// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Partages : chaque accès se lit comme une phrase ; on choisit le dossier, le partenaire, le niveau et qui paie. */
import { del, get, post, put } from '../api.ts';
import {
  act,
  announce,
  errorText,
  invalidateNav,
  link,
  notice,
  type Org,
  pushFlash,
  refresh,
} from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  btn,
  card,
  confirmBtn,
  copyBtn,
  empty,
  field,
  group,
  input,
  pageHead,
  radio,
  type Sheet,
  segmented,
  select,
  submit,
  val,
  withSheet,
} from '../ui.ts';
import {
  bitsOf,
  dayLong,
  initials,
  namesOf,
  PERM_LABEL,
  relTime,
  SHARE_LEVELS,
  verbs,
  where,
} from '../words.ts';
import { PATH_PATTERN, PATH_TITLE } from './keys.ts';

let linkResult: { orgId: string; url: string } | null = null;
const ACCEPTED = tr({ fr: 'Partage accepté.', en: 'Share accepted.' });
const DOMAIN_ORGS = tr({ fr: 'Les organisations du domaine ', en: 'Organizations on the domain ' });

/** Droits accordés (motifs autorisés), regroupés : « lit et ajoute dans projet-x ». */
function access(scopes: any[], form: 0 | 1 | 2): Child {
  const allow = (scopes ?? []).filter((s) => s.effect !== 'deny');
  if (!allow.length) return null;
  // Paire « x » + « x/* » créée par la console : un seul dossier.
  const folders = allow.filter((s) => !allow.some((t) => t !== s && s.pattern === `${t.pattern}/*`));
  return folders.map((s, i) => [i ? ' ; ' : '', verbs(namesOf(s.perms), form), ' ', where(s.pattern)]);
}
const payer = (scopes: any[]) => (scopes ?? []).find((s) => s.effect !== 'deny')?.ops_billed_to ?? 'consumer';
type Level = keyof typeof SHARE_LEVELS;
/** Niveau d'un partage d'après ses droits accordés (le plus fort l'emporte). */
function levelOf(scopes: any[]): Level {
  const names = (scopes ?? []).filter((s) => s.effect !== 'deny').flatMap((s) => namesOf(s.perms));
  return names.includes('write') ? 'write' : names.includes('append') ? 'append' : 'read';
}
/** Mêmes dossiers et même payeur, avec les droits du niveau choisi. */
function withLevel(scopes: any[], level: Level) {
  const perms = bitsOf([...SHARE_LEVELS[level]]);
  return (scopes ?? []).map((s) => ({
    pattern: s.pattern,
    perms: s.effect === 'deny' ? s.perms : perms,
    effect: s.effect,
    ...(s.effect === 'deny' ? {} : { ops_billed_to: s.ops_billed_to ?? 'consumer' }),
  }));
}

export async function sharesPage(o: Org): Promise<Child[]> {
  const [outb, inb, org] = await Promise.all([
    get<any[]>(`/api/cp/orgs/${o.id}/shares?direction=outbound`),
    get<any[]>(`/api/cp/orgs/${o.id}/shares?direction=inbound`),
    get<any>(`/api/cp/orgs/${o.id}`),
  ]);
  const slot = h('div');
  const pending = inb.filter((x) => x.status === 'pending');
  const active = inb.filter((x) => x.status === 'active');
  const mine = outb.filter((x) => x.status === 'active' || x.status === 'pending');
  const ended = outb.length - mine.length;
  const shownLink = linkResult?.orgId === o.id ? linkResult : null;
  linkResult = null;

  const done = (msg: string) => () => {
    invalidateNav(o.id);
    pushFlash(notice('ok', msg));
    announce(msg);
    return refresh();
  };
  const fail = (e: unknown) => {
    clear(slot);
    append(slot, [notice('error', errorText(e))]);
  };
  /** Niveau d'un partage existant, modifiable sans le recréer ni le faire réaccepter. */
  const levelSelect = (x: any, who: string) => {
    const sel = select(
      'level',
      [
        ['read', PERM_LABEL.read],
        ['append', PERM_LABEL.append],
        ['write', PERM_LABEL.write],
      ],
      levelOf(x.scopes),
      { class: 'role', 'aria-label': tr({ fr: `Droits de ${who}`, en: `Permissions for ${who}` }) },
    );
    sel.addEventListener('change', () => {
      const level = sel.value as Level;
      const now = verbs([...SHARE_LEVELS[level]], 0);
      void put(`/api/cp/orgs/${o.id}/shares/${x.id}/scopes`, { scopes: withLevel(x.scopes, level) })
        .then(
          done(
            tr({
              fr: `Droits mis à jour : ${who} peut désormais ${now}.`,
              en: `Permissions updated: ${who} can now ${now}.`,
            }),
          ),
        )
        .catch(fail);
    });
    return sel;
  };

  const invites = pending.map((x) => {
    const who = x.grantor?.slug
      ? `@${x.grantor.slug}`
      : tr({ fr: 'Une organisation', en: 'An organization' });
    return h(
      'section',
      { class: 'card invite' },
      h(
        'span',
        { class: 'av lg', 'aria-hidden': 'true' },
        initials(x.grantor?.name ?? x.grantor?.slug ?? '?'),
      ),
      h(
        'p',
        {},
        h('b', {}, who),
        tr({ fr: ' vous propose un partage', en: ' is offering you a share' }),
        x.label ? tr({ fr: [' : « ', x.label, ' »'], en: [': “', x.label, '”'] }) : '',
        (x.scopes ?? []).length
          ? h(
              'span',
              { class: 'block' },
              tr({ fr: 'Vous pourrez ', en: 'You will be able to ' }),
              access(x.scopes, 0),
              '.',
            )
          : null,
        x.message
          ? h('span', { class: 'meta' }, tr({ fr: ` « ${x.message} »`, en: ` “${x.message}”` }))
          : null,
        h(
          'span',
          { class: 'meta block' },
          x.invite_expires_at
            ? tr({
                fr: `L’invitation expire ${relTime(x.invite_expires_at).replace(/\.$/, '')}.`,
                en: `The invitation expires ${relTime(x.invite_expires_at).replace(/\.$/, '')}.`,
              })
            : '',
        ),
      ),
      h(
        'div',
        { class: 'row' },
        btn(
          tr({ fr: 'Refuser', en: 'Decline' }),
          () =>
            void post(`/api/cp/orgs/${o.id}/shares/${x.id}/decline`)
              .then(done(tr({ fr: 'Partage refusé.', en: 'Share declined.' })))
              .catch(fail),
          'ghost',
        ),
        btn(
          tr({ fr: 'Accepter', en: 'Accept' }),
          () =>
            void post(`/api/cp/orgs/${o.id}/shares/accept`, { share_id: x.id })
              .then(done(ACCEPTED))
              .catch(fail),
          'secondary',
        ),
      ),
    );
  });

  const target = (x: any): Child =>
    x.target_kind === 'org'
      ? h('b', {}, `@${x.grantee?.slug ?? '?'}`)
      : x.target_kind === 'domain'
        ? [DOMAIN_ORGS, h('b', {}, x.target_domain)]
        : x.invite_email
          ? h('b', {}, x.grantee?.slug ? `@${x.grantee.slug} (${x.invite_email})` : x.invite_email)
          : h('b', {}, tr({ fr: 'Lien d’invitation', en: 'Invitation link' }));
  const outList = card(
    tr({ fr: 'Ce que vous partagez', en: 'What you share' }),
    mine.length
      ? h(
          'ul',
          { class: 'list' },
          mine.map((x) => {
            const isActive = x.status === 'active';
            const who =
              x.target_kind === 'org' ? `@${x.grantee?.slug ?? '?'}` : tr({ fr: 'eux', en: 'them' });
            return h(
              'li',
              { class: 'wrap-s' },
              h(
                'div',
                {},
                h(
                  'p',
                  {},
                  target(x),
                  ' ',
                  isActive
                    ? access(x.scopes, x.target_kind === 'domain' ? 2 : 1)
                    : [tr({ fr: 'pourra ', en: 'will be able to ' }), access(x.scopes, 0)],
                ),
                h(
                  'p',
                  { class: 'meta' },
                  isActive
                    ? tr({
                        fr: `Depuis le ${dayLong(x.accepted_at ?? x.created_at)} · ${payer(x.scopes) === 'owner' ? 'payé par vous' : `payé par ${who}`}`,
                        en: `Since ${dayLong(x.accepted_at ?? x.created_at)} · ${payer(x.scopes) === 'owner' ? 'paid by you' : `paid by ${who}`}`,
                      })
                    : tr({
                        fr: `Pas encore accepté · l’invitation expire ${relTime(x.invite_expires_at)}`,
                        en: `Not accepted yet · the invitation expires ${relTime(x.invite_expires_at)}`,
                      }),
                  x.label ? tr({ fr: ` · « ${x.label} »`, en: ` · “${x.label}”` }) : '',
                ),
              ),
              h(
                'div',
                { class: 'end' },
                levelSelect(x, who),
                h(
                  'span',
                  { class: 'st' },
                  h('span', { class: isActive ? 'dot live' : 'dot', 'aria-hidden': 'true' }),
                  isActive ? tr({ fr: 'actif', en: 'active' }) : tr({ fr: 'en attente', en: 'pending' }),
                ),
                confirmBtn(
                  isActive
                    ? tr({ fr: 'Couper l’accès', en: 'Revoke access' })
                    : tr({ fr: 'Annuler', en: 'Cancel' }),
                  isActive
                    ? tr({ fr: 'Couper maintenant ?', en: 'Revoke now?' })
                    : tr({ fr: 'Annuler l’invitation ?', en: 'Cancel the invitation?' }),
                  () =>
                    del(`/api/cp/orgs/${o.id}/shares/${x.id}`)
                      .then(
                        done(
                          isActive
                            ? tr({ fr: 'Accès coupé.', en: 'Access revoked.' })
                            : tr({ fr: 'Invitation annulée.', en: 'Invitation canceled.' }),
                        ),
                      )
                      .catch(fail),
                  { sm: true },
                ),
              ),
            );
          }),
        )
      : empty(tr({ fr: 'Vous ne partagez aucun dossier.', en: 'You are not sharing any folders.' })),
    {
      flush: true,
      actions: ended
        ? h(
            'span',
            { class: 'hint' },
            tr({
              fr: `${ended} terminé${ended > 1 ? 's' : ''}, masqué${ended > 1 ? 's' : ''}`,
              en: `${ended} ended, hidden`,
            }),
          )
        : null,
    },
  );

  const inList = card(
    tr({ fr: 'Ce qu’on vous partage', en: 'Shared with you' }),
    active.length
      ? h(
          'ul',
          { class: 'list' },
          active.map((x) => {
            const slug = x.grantor?.slug ?? '?';
            return h(
              'li',
              { class: 'wrap-s' },
              h(
                'div',
                {},
                h(
                  'p',
                  {},
                  h('b', {}, `@${slug}`),
                  tr({ fr: ' vous ouvre ', en: ' gives you access to ' }),
                  (x.scopes ?? []).length
                    ? sharedPlaces(x.scopes)
                    : tr({ fr: 'des dossiers', en: 'folders' }),
                ),
                h(
                  'p',
                  { class: 'meta' },
                  tr({
                    fr: `Depuis le ${dayLong(x.accepted_at)} · ${payer(x.scopes) === 'owner' ? 'à ses frais' : 'à vos frais'} · chemin `,
                    en: `Since ${dayLong(x.accepted_at)} · ${payer(x.scopes) === 'owner' ? 'at their expense' : 'at your expense'} · path `,
                  }),
                  h('code', {}, `@${slug}/…`),
                ),
              ),
              h(
                'div',
                { class: 'end' },
                confirmBtn(
                  tr({ fr: 'Résilier', en: 'Terminate' }),
                  tr({ fr: 'Résilier ce partage ?', en: 'Terminate this share?' }),
                  () =>
                    del(`/api/cp/orgs/${o.id}/shares/${x.id}`)
                      .then(done(tr({ fr: 'Partage résilié.', en: 'Share terminated.' })))
                      .catch(fail),
                  {
                    sm: true,
                  },
                ),
              ),
            );
          }),
        )
      : empty(
          tr({
            fr: 'Aucun dossier ne vous est ouvert pour l’instant.',
            en: 'No folders have been shared with you yet.',
          }),
        ),
    { flush: true },
  );

  const tokenInput = input('token', {
    required: true,
    placeholder: `${location.origin}/accept#mbs_…`,
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const tokenSlot = h('div');
  const tokenCard = card(
    tr({ fr: 'Vous avez reçu un lien d’invitation ?', en: 'Have you received an invitation link?' }),
    h(
      'form',
      {
        class: 'inline-form',
        onsubmit: ((e: Event) => {
          e.preventDefault();
          const token = /mbs_[0-9A-Za-z]{43}/.exec(tokenInput.value)?.[0];
          if (!token) {
            clear(tokenSlot);
            append(tokenSlot, [
              notice(
                'error',
                tr({
                  fr: 'Lien non reconnu : il contient mbs_ suivi de 43 caractères.',
                  en: 'Link not recognized: it contains mbs_ followed by 43 characters.',
                }),
              ),
            ]);
            return;
          }
          void act(tokenSlot, () => post(`/api/cp/orgs/${o.id}/shares/accept`, { token }), ACCEPTED);
        }) as EventListener,
      },
      field(tr({ fr: 'Lien ou jeton', en: 'Link or token' }), tokenInput),
      submit(tr({ fr: 'Accepter', en: 'Accept' }), 'secondary'),
      tokenSlot,
    ),
  );

  let sheet: Sheet;
  function shareForm() {
    const fslot = h('div');
    const folder = input('folder', {
      required: true,
      pattern: PATH_PATTERN,
      placeholder: tr({ fr: 'projet-x/maquettes', en: 'project-x/mockups' }),
      autocomplete: 'off',
      spellcheck: 'false',
      title: PATH_TITLE,
      list: 'share-folders',
    });
    // Dossiers existants proposés à la saisie (la liste reste facultative : un dossier neuf se tape).
    const folderList = h('datalist', { id: 'share-folders' });
    void get<{ folder: string; topics: number }[]>(`/api/cp/orgs/${o.id}/folders`)
      .then((fs) =>
        append(
          folderList,
          fs.map((f) => h('option', { value: f.folder })),
        ),
      )
      .catch(() => {});
    const who = input('who', { placeholder: '@studio-nord', autocomplete: 'off', spellcheck: 'false' });
    const kernoId = tr({ fr: 'Identifiant Kerno', en: 'Kerno identifier' });
    const kernoIdHint = tr({
      fr: 'L’identifiant de l’organisation, visible dans sa console.',
      en: 'The organization’s identifier, shown in its console.',
    });
    const whoField = field(kernoId, who, kernoIdHint);
    // Lien adressé à une personne : Kerno lui envoie l'invitation (sinon, lien à transmettre soi-même).
    const mail = input('invite_email', {
      type: 'email',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: 'tom@studio-nord.fr',
    });
    const mailField = field(
      tr({ fr: 'Envoyer le lien par e-mail (facultatif)', en: 'Email the link (optional)' }),
      mail,
      tr({
        fr: 'Kerno envoie l’invitation à cette adresse, sans aucun contenu du dossier. Sinon, vous copiez le lien.',
        en: 'Kerno emails the invitation to this address, with none of the folder’s content. Otherwise, you copy the link.',
      }),
    );
    mailField.hidden = true;
    const sentence = h('p', { class: 'sentence', 'aria-live': 'polite' });
    const update = () => {
      const f = folder.value.trim().replace(/^\/+|\/+$/g, '') || tr({ fr: 'ce dossier', en: 'this folder' });
      const kind = radio(form, 'kind');
      const level = (radio(form, 'level') || 'read') as keyof typeof SHARE_LEVELS;
      const pay = radio(form, 'payer');
      const w = who.value.trim().replace(/^@/, '');
      const subject: Child =
        kind === 'link'
          ? mail.value.trim()
            ? h('b', {}, mail.value.trim())
            : tr({ fr: 'Qui ouvrira le lien', en: 'Whoever opens the link' })
          : kind === 'domain'
            ? [DOMAIN_ORGS, h('b', {}, w || '…')]
            : h('b', {}, `@${w || '…'}`);
      clear(sentence);
      append(sentence, [
        subject,
        tr({ fr: kind === 'domain' ? ' pourront ' : ' pourra ', en: ' will be able to ' }),
        verbs([...SHARE_LEVELS[level]], 0),
        tr({ fr: ' dans ', en: ' in ' }),
        h('b', {}, f),
        pay === 'owner'
          ? tr({ fr: ', à vos frais', en: ', at your expense' })
          : tr({ fr: ', à ses frais', en: ', at their expense' }),
        tr({
          fr: '. Vous pourrez couper l’accès à tout moment.',
          en: '. You can revoke access at any time.',
        }),
      ]);
    };
    const form: HTMLFormElement = h(
      'form',
      {
        oninput: update as EventListener,
        onchange: update as EventListener,
        onsubmit: ((e: Event) => {
          e.preventDefault();
          clear(fslot);
          const path = folder.value.trim().replace(/^\/+|\/+$/g, '');
          const kind = radio(form, 'kind');
          const w = who.value.trim().replace(/^@/, '').toLowerCase();
          if (kind !== 'link' && !w) {
            append(fslot, [
              notice(
                'error',
                kind === 'domain'
                  ? tr({ fr: 'Indiquez le domaine.', en: 'Enter the domain.' })
                  : tr({
                      fr: 'Indiquez l’identifiant de l’organisation.',
                      en: 'Enter the organization’s identifier.',
                    }),
              ),
            ]);
            who.focus();
            return;
          }
          const perms = [...SHARE_LEVELS[(radio(form, 'level') || 'read') as keyof typeof SHARE_LEVELS]];
          const billed = radio(form, 'payer') === 'owner' ? 'owner' : 'consumer';
          const to = kind === 'link' ? mail.value.trim().toLowerCase() : '';
          void post<{ id: string; token?: string }>(`/api/cp/orgs/${o.id}/shares`, {
            target: kind === 'org' ? { org_slug: w } : kind === 'domain' ? { domain: w } : { token: true },
            ...(to ? { invite_email: to } : {}),
            label: val(form, 'label') || path,
            scopes: [
              { pattern: path, perms, effect: 'allow', ops_billed_to: billed },
              { pattern: `${path}/*`, perms, effect: 'allow', ops_billed_to: billed },
            ],
          })
            .then((r) => {
              if (r.token) linkResult = { orgId: o.id, url: `${location.origin}/accept#${r.token}` };
              else
                pushFlash(
                  notice(
                    'ok',
                    to
                      ? tr({ fr: `Invitation envoyée à ${to}.`, en: `Invitation emailed to ${to}.` })
                      : kind === 'org'
                        ? tr({ fr: `Invitation envoyée à @${w}.`, en: `Invitation sent to @${w}.` })
                        : tr({
                            fr: `Partage proposé au domaine ${w}.`,
                            en: `Share offered to the domain ${w}.`,
                          }),
                  ),
                );
              announce(tr({ fr: 'Partage créé.', en: 'Share created.' }));
              return refresh();
            })
            .catch((err) => append(fslot, [notice('error', errorText(err))]));
        }) as EventListener,
      },
      field(
        tr({ fr: 'Dossier', en: 'Folder' }),
        h('div', { class: 'with-icon' }, icon('folder'), folder),
        tr({ fr: 'Le dossier et tout ce qu’il contient.', en: 'The folder and everything in it.' }),
      ),
      group(
        tr({ fr: 'Avec', en: 'With' }),
        segmented(
          'kind',
          [
            ['org', tr({ fr: 'Organisation', en: 'Organization' })],
            ['domain', tr({ fr: 'Domaine', en: 'Domain' })],
            ['link', tr({ fr: 'Lien', en: 'Link' })],
          ],
          'org',
          (v) => {
            whoField.hidden = v === 'link';
            mailField.hidden = v !== 'link';
            const lab = whoField.querySelector('label')!;
            const hint = whoField.querySelector('.hint')!;
            lab.textContent = v === 'domain' ? tr({ fr: 'Domaine vérifié', en: 'Verified domain' }) : kernoId;
            hint.textContent =
              v === 'domain'
                ? tr({
                    fr: 'Toute organisation qui a vérifié ce domaine pourra accepter.',
                    en: 'Any organization that has verified this domain will be able to accept.',
                  })
                : kernoIdHint;
            who.placeholder = v === 'domain' ? 'studio-nord.fr' : '@studio-nord';
          },
        ),
        tr({
          fr: 'Un lien s’ouvre une seule fois et expire au bout de 7 jours.',
          en: 'A link can be opened only once and expires after 7 days.',
        }),
      ),
      whoField,
      mailField,
      group(
        tr({ fr: 'Droits', en: 'Permissions' }),
        segmented(
          'level',
          [
            ['read', PERM_LABEL.read],
            ['append', PERM_LABEL.append],
            ['write', PERM_LABEL.write],
          ],
          'read',
        ),
        tr({ fr: 'Chaque niveau comprend le précédent.', en: 'Each level includes the previous one.' }),
      ),
      group(
        tr({ fr: 'Qui paie leurs opérations', en: 'Who pays for their operations' }),
        segmented(
          'payer',
          [
            ['consumer', tr({ fr: 'Eux', en: 'Them' })],
            ['owner', tr({ fr: 'Nous', en: 'Us' })],
          ],
          'consumer',
        ),
      ),
      field(
        tr({ fr: 'Libellé (facultatif)', en: 'Label (optional)' }),
        input('label', { maxlength: '200', autocomplete: 'off' }),
        tr({
          fr: 'Visible des deux côtés. Par défaut, le nom du dossier.',
          en: 'Visible to both sides. Defaults to the folder name.',
        }),
      ),
      sentence,
      folderList,
      fslot,
      h(
        'div',
        { class: 'foot' },
        submit(tr({ fr: 'Partager', en: 'Share' })),
        btn(tr({ fr: 'Annuler', en: 'Cancel' }), () => sheet.close(), 'ghost'),
      ),
    );
    update();
    return form;
  }

  const outbound = org.allow_outbound_shares !== false;
  const shareFolder = tr({ fr: 'Partager un dossier', en: 'Share a folder' });
  const shareBtn = btn(
    [icon('plus'), shareFolder],
    (e) =>
      sheet.open(
        shareFolder,
        tr({ fr: 'Avec une autre organisation Kerno', en: 'With another Kerno organization' }),
        shareForm(),
        e.currentTarget as HTMLElement,
      ),
    'primary',
    { disabled: !outbound },
  );
  sheet = withSheet(outList, inList, tokenCard);

  return [
    pageHead(
      tr({ fr: 'Partages', en: 'Shares' }),
      tr({
        fr: 'Les dossiers que vous ouvrez à d’autres organisations, et ceux qu’elles vous ouvrent.',
        en: 'The folders you share with other organizations, and the ones they share with you.',
      }),
      [shareBtn],
    ),
    outbound
      ? null
      : notice('info', [
          tr({
            fr: 'Le partage de vos dossiers est désactivé : ',
            en: 'Sharing your folders is turned off: ',
          }),
          link(`/orgs/${o.slug}/settings`, tr({ fr: 'Paramètres', en: 'Settings' })),
          '.',
        ]),
    org.allow_inbound_shares === false
      ? notice(
          'info',
          tr({
            fr: 'Les partages entrants sont désactivés dans Paramètres.',
            en: 'Inbound shares are turned off in Settings.',
          }),
        )
      : null,
    shownLink
      ? h(
          'section',
          { class: 'card result' },
          h(
            'div',
            { class: 'card-b' },
            h(
              'h2',
              { class: 'result-h' },
              tr({ fr: 'Lien d’invitation créé', en: 'Invitation link created' }),
            ),
            h(
              'p',
              { class: 'sec' },
              tr({
                fr: 'Transmettez-le par un canal sûr : il ne sera plus affiché. Il s’ouvre une seule fois, dans les 7 jours.',
                en: 'Send it through a secure channel: it will not be shown again. It can be opened only once, within 7 days.',
              }),
            ),
            h('code', { class: 'secret' }, shownLink.url),
            h(
              'div',
              { class: 'row' },
              copyBtn(
                () => shownLink.url,
                tr({ fr: 'Copier le lien', en: 'Copy the link' }),
                tr({ fr: 'Lien copié', en: 'Link copied' }),
              ),
            ),
          ),
        )
      : null,
    slot,
    invites,
    sheet.el,
  ];
}

/** Dossiers reçus : « projet-x en lecture et ajout ». */
function sharedPlaces(scopes: any[]): Child {
  const allow = scopes.filter((s) => s.effect !== 'deny');
  const folders = allow.filter((s) => !allow.some((t) => t !== s && s.pattern === `${t.pattern}/*`));
  return folders.map((s, i) => [
    i ? ' ; ' : '',
    h(
      'code',
      {},
      s.pattern === '*'
        ? tr({ fr: 'tout son espace', en: 'their whole workspace' })
        : s.pattern.replace(/\/\*$/, ''),
    ),
    tr({ fr: ' pour ', en: ' to ' }),
    verbs(namesOf(s.perms), 0),
  ]);
}
