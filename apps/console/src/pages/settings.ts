// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Paramètres (propriétaire) : nom de l'espace, droits par défaut, partages, domaines, export, suppression.
 *  Les interrupteurs s'appliquent tout de suite ; les formulaires s'enregistrent un par un. */
import { ApiError, get, patch, post } from '../api.ts';
import { act, announce, errorText, notice, type Org, pushFlash, refresh, state } from '../app.ts';
import { append, type Child, clear, h, redirectTo } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  btn,
  card,
  checked,
  checks,
  confirmBtn,
  copyBtn,
  field,
  group,
  input,
  more,
  pageHead,
  submit,
  switchRow,
} from '../ui.ts';
import { dayShort, namesOf, PERM_LABEL } from '../words.ts';
import { statusNotice } from './overview.ts';

const BASE = ['read', 'append', 'write', 'claim'] as const;
const SAVE = tr({ fr: 'Enregistrer', en: 'Save' });
const DOMAIN =
  '[A-Za-z0-9]([A-Za-z0-9\\-]{0,61}[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9\\-]{0,61}[A-Za-z0-9])?)+';

export async function settingsPage(o: Org): Promise<Child[]> {
  const [org, domains] = await Promise.all([
    get<any>(`/api/cp/orgs/${o.id}`),
    get<any[]>(`/api/cp/orgs/${o.id}/domains`).catch(() => []),
  ]);
  const slot = h('div');
  const fail = (e: unknown) => {
    clear(slot);
    append(slot, [notice('error', errorText(e))]);
    slot.scrollIntoView({ block: 'nearest' });
  };

  // ---------------------------------------------------------------- nom
  const nslot = h('div');
  const name = input('name', {
    value: org.name ?? o.name,
    required: true,
    maxlength: '120',
    autocomplete: 'organization',
  });
  const nameForm: HTMLFormElement = h(
    'form',
    {
      class: 'inline-form',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const v = name.value.trim();
        void act(
          nslot,
          async () => {
            await patch(`/api/cp/orgs/${o.id}`, { name: v });
            for (const x of state.me?.orgs ?? []) if (x.id === o.id) x.name = v;
            o.name = v;
          },
          tr({ fr: 'Nom enregistré.', en: 'Name saved.' }),
        );
      }) as EventListener,
    },
    field(tr({ fr: 'Nom', en: 'Name' }), name),
    submit(SAVE, 'secondary'),
  );
  const space = card(
    tr({ fr: 'Espace', en: 'Workspace' }),
    [
      nameForm,
      h(
        'p',
        { class: 'hint field-after' },
        tr({
          fr: [
            'Identifiant ',
            h('code', {}, `@${o.slug}`),
            ' : définitif, il sert dans les chemins partagés.',
          ],
          en: ['Identifier ', h('code', {}, `@${o.slug}`), ': permanent, it is used in shared paths.'],
        }),
      ),
      nslot,
    ],
    { id: 'espace' },
  );

  // ---------------------------------------------------------------- droits par défaut
  const bslot = h('div');
  const baseForm: HTMLFormElement = h(
    'form',
    {
      class: 'stack-16',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        void act(
          bslot,
          () => patch(`/api/cp/orgs/${o.id}`, { member_baseline_perms: checked(baseForm, 'b_') }),
          tr({ fr: 'Droits par défaut enregistrés.', en: 'Default permissions saved.' }),
        );
      }) as EventListener,
    },
    group(
      tr({ fr: 'Tout membre peut', en: 'Every member can' }),
      checks(
        'b_',
        BASE.map((p): [string, string] => [p, PERM_LABEL[p]]),
        namesOf(org.member_baseline_perms ?? 0),
      ),
      tr({
        fr: 'Partout dans l’espace, en plus des droits accordés. Les administrateurs ont toujours tous les droits ; les agents n’ont que ceux de leur clé.',
        en: 'Everywhere in the workspace, in addition to granted permissions. Admins always have all permissions; agents only have those of their key.',
      }),
    ),
    bslot,
    h('div', {}, submit(SAVE, 'secondary')),
  );
  const base = card(tr({ fr: 'Droits par défaut des membres', en: 'Default member permissions' }), baseForm, {
    id: 'base',
  });

  // ---------------------------------------------------------------- interrupteurs appliqués tout de suite
  const live = (key: string, label: string, desc: string, on: string, off: string) => {
    const row = switchRow(key, !!org[key], label, desc, (v) => {
      clear(slot);
      void patch(`/api/cp/orgs/${o.id}`, { [key]: v })
        .then(() => {
          org[key] = v;
          announce(v ? on : off);
        })
        .catch((e) => {
          const x = row.querySelector('input');
          if (x) x.checked = !v;
          fail(e);
        });
    });
    return row;
  };
  const shares = card(
    tr({ fr: 'Partages', en: 'Shares' }),
    h(
      'div',
      { class: 'stack-16' },
      live(
        'allow_outbound_shares',
        tr({ fr: 'Ouvrir des dossiers à d’autres espaces', en: 'Share folders with other workspaces' }),
        tr({
          fr: 'Vos administrateurs peuvent partager un dossier avec une autre organisation.',
          en: 'Your admins can share a folder with another organization.',
        }),
        tr({ fr: 'Partages sortants autorisés.', en: 'Outbound shares allowed.' }),
        tr({ fr: 'Partages sortants coupés.', en: 'Outbound shares turned off.' }),
      ),
      live(
        'allow_inbound_shares',
        tr({ fr: 'Recevoir des partages', en: 'Receive shares' }),
        tr({
          fr: 'Vos administrateurs peuvent accepter les dossiers que d’autres organisations vous ouvrent.',
          en: 'Your admins can accept folders that other organizations share with you.',
        }),
        tr({ fr: 'Partages entrants autorisés.', en: 'Inbound shares allowed.' }),
        tr({ fr: 'Partages entrants coupés.', en: 'Inbound shares turned off.' }),
      ),
    ),
  );
  const advanced = card(
    null,
    more(
      tr({ fr: 'Options avancées', en: 'Advanced options' }),
      tr({ fr: 'Écritures concurrentes', en: 'Concurrent writes' }),
      live(
        'require_cas',
        tr({ fr: 'Version attendue à chaque écriture', en: 'Expected version on every write' }),
        tr({
          fr: 'Chaque écriture doit indiquer expected_version : deux agents ne peuvent pas s’écraser sans le voir.',
          en: 'Every write must include expected_version: two agents cannot overwrite each other without noticing.',
        }),
        tr({ fr: 'Version attendue désormais exigée.', en: 'Expected version is now required.' }),
        tr({ fr: 'Version attendue facultative.', en: 'Expected version is optional.' }),
      ),
    ),
  );

  // ---------------------------------------------------------------- domaines
  const dslot = h('div');
  const domain = input('domain', {
    required: true,
    pattern: DOMAIN,
    placeholder: tr({ fr: 'exemple.fr', en: 'example.com' }),
    autocomplete: 'off',
    spellcheck: 'false',
    title: tr({
      fr: 'Un nom de domaine, par exemple exemple.fr',
      en: 'A domain name, for example example.com',
    }),
  });
  const verify = (d: string) =>
    void post(`/api/cp/orgs/${o.id}/domains/${encodeURIComponent(d)}/verify`)
      .then(() => {
        pushFlash(notice('ok', tr({ fr: `Domaine ${d} vérifié.`, en: `Domain ${d} verified.` })));
        announce(tr({ fr: 'Domaine vérifié.', en: 'Domain verified.' }));
        return refresh();
      })
      .catch((e) =>
        fail(
          e instanceof ApiError && e.code === 'INVALID_ARGUMENT'
            ? new Error(
                tr({
                  fr: `Enregistrement TXT introuvable pour ${d}. La propagation DNS peut prendre quelques minutes : réessayez ensuite.`,
                  en: `No TXT record found for ${d}. DNS propagation can take a few minutes: please try again shortly.`,
                }),
              )
            : e,
        ),
      );
  const domainCard = card(
    tr({ fr: 'Domaines', en: 'Domains' }),
    [
      h(
        'p',
        { class: 'hint card-intro' },
        tr({
          fr: 'Un domaine vérifié reçoit les partages adressés à ce domaine, par exemple par un client ou un prestataire.',
          en: 'A verified domain receives shares addressed to that domain, for example from a client or a contractor.',
        }),
      ),
      domains.length
        ? h(
            'ul',
            { class: 'list' },
            domains.map((d) =>
              h(
                'li',
                { class: 'wrap-s' },
                h(
                  'div',
                  {},
                  h(
                    'p',
                    { class: 'nm' },
                    d.domain,
                    d.verified_at
                      ? null
                      : h('span', { class: 'tag warn' }, tr({ fr: 'à vérifier', en: 'to verify' })),
                  ),
                  d.verified_at
                    ? h(
                        'p',
                        { class: 'meta' },
                        tr({
                          fr: `Vérifié ${dayShort(d.verified_at)}`,
                          en: `Verified ${dayShort(d.verified_at)}`,
                        }),
                      )
                    : [
                        h(
                          'p',
                          { class: 'meta' },
                          tr({
                            fr: 'Publiez cet enregistrement TXT chez votre hébergeur DNS, puis vérifiez.',
                            en: 'Publish this TXT record with your DNS provider, then verify.',
                          }),
                        ),
                        h(
                          'dl',
                          { class: 'facts txt' },
                          h('dt', {}, tr({ fr: 'Nom', en: 'Name' })),
                          h('dd', {}, h('code', {}, `_kerno-verify.${d.domain}`)),
                          h('dt', {}, tr({ fr: 'Valeur', en: 'Value' })),
                          h('dd', {}, h('code', {}, d.verification_token)),
                        ),
                      ],
                ),
                d.verified_at
                  ? null
                  : h(
                      'div',
                      { class: 'end' },
                      copyBtn(
                        () => d.verification_token,
                        tr({ fr: 'Copier la valeur', en: 'Copy the value' }),
                        tr({ fr: 'Valeur copiée', en: 'Value copied' }),
                      ),
                      btn(tr({ fr: 'Vérifier', en: 'Verify' }), () => verify(d.domain), 'secondary'),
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
              dslot,
              () =>
                post(`/api/cp/orgs/${o.id}/domains`, {
                  domain: domain.value.trim().toLowerCase().replace(/\.$/, ''),
                }),
              tr({
                fr: 'Domaine ajouté : publiez l’enregistrement TXT puis vérifiez.',
                en: 'Domain added: publish the TXT record, then verify.',
              }),
            );
          }) as EventListener,
        },
        field(tr({ fr: 'Ajouter un domaine', en: 'Add a domain' }), domain),
        submit(tr({ fr: 'Ajouter', en: 'Add' }), 'secondary'),
        dslot,
      ),
    ],
    { flush: true, id: 'domaines' },
  );

  // ---------------------------------------------------------------- export et suppression
  const exportCard = card(tr({ fr: 'Exporter', en: 'Export' }), [
    h(
      'p',
      {},
      tr({
        fr: 'Tous vos sujets et leur historique dans un fichier JSON Lines. Possible à tout moment, même espace suspendu.',
        en: 'All your topics and their history in a JSON Lines file. Available at any time, even when the workspace is suspended.',
      }),
    ),
    h(
      'div',
      { class: 'row' },
      btn(
        [icon('dl'), tr({ fr: 'Préparer l’export', en: 'Prepare the export' })],
        () =>
          void post<{ download_url: string }>(`/api/cp/orgs/${o.id}/export`, { format: 'jsonl' })
            .then((r) => {
              redirectTo(r.download_url);
            })
            .catch(fail),
        'secondary',
      ),
    ),
  ]);
  const deleting = org.status === 'deleting';
  const deleteSpace = tr({
    fr: 'Résilier le contrat et supprimer l’espace',
    en: 'Terminate the contract and delete the workspace',
  });
  const danger = card(
    deleteSpace,
    [
      h(
        'p',
        {},
        deleting
          ? tr({
              fr: 'Suppression programmée : tout sera effacé 30 jours après la demande. D’ici là, vous pouvez l’annuler.',
              en: 'Deletion scheduled: everything will be erased 30 days after the request. Until then, you can cancel it.',
            })
          : tr({
              fr: 'Sujets, clés et journal sont effacés au bout de 30 jours. D’ici là, la suppression reste annulable ici. Les partages envoyés et reçus prennent fin tout de suite, même si vous annulez.',
              en: 'Topics, keys and audit log are erased after 30 days. Until then, you can cancel the deletion here. Shares sent and received end right away, even if you cancel.',
            }),
      ),
      h(
        'div',
        { class: 'row' },
        deleting
          ? btn(
              tr({ fr: 'Annuler la suppression', en: 'Cancel the deletion' }),
              () =>
                void post(`/api/cp/orgs/${o.id}/delete`, { cancel: true })
                  .then(() => {
                    const m = tr({ fr: 'Suppression annulée.', en: 'Deletion canceled.' });
                    pushFlash(notice('ok', m));
                    announce(m);
                    return refresh();
                  })
                  .catch(fail),
              'secondary',
            )
          : confirmBtn(
              deleteSpace,
              tr({ fr: `Supprimer ${o.name} ?`, en: `Delete ${o.name}?` }),
              () =>
                post(`/api/cp/orgs/${o.id}/delete`, {})
                  .then(() => {
                    pushFlash(
                      notice(
                        'ok',
                        tr({
                          fr: 'Suppression programmée dans 30 jours.',
                          en: 'Deletion scheduled in 30 days.',
                        }),
                      ),
                    );
                    announce(tr({ fr: 'Suppression programmée.', en: 'Deletion scheduled.' }));
                    return refresh();
                  })
                  .catch(fail),
              { kind: 'danger', yes: tr({ fr: 'Supprimer', en: 'Delete' }) },
            ),
      ),
    ],
    { cls: 'danger-zone' },
  );

  return [
    pageHead(tr({ fr: 'Paramètres', en: 'Settings' }), [
      org.name ?? o.name,
      ' · ',
      h('code', {}, `@${o.slug}`),
    ]),
    statusNotice(org.status),
    slot,
    h('div', { class: 'col' }, space, base, shares, advanced, domainCard, exportCard, danger),
  ];
}
