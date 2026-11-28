/**
 * Fonction de rétractation en ligne (article L. 221-21 du code de la consommation, issu de la directive
 * (UE) 2023/2673 ; CGU, article 7 bis). Visible par le propriétaire d'un espace créé en consommateur,
 * pendant les 14 jours qui suivent la conclusion du contrat ou l'activation de l'offre à l'usage.
 * Deux étapes : la déclaration (nom, engagement visé, adresse de l'accusé de réception), puis
 * « Confirmer la rétractation ». Le serveur envoie l'accusé de réception sur support durable.
 */
import { post } from '../api.ts';
import { invalidateNav, type NavInfo, navigate, notice, type Org, siteUrl, state } from '../app.ts';
import { append, type Child, clear, h } from '../dom.ts';
import { lang, sitePath, tr } from '../i18n.ts';
import { btn, card, choices, field, input, pageHead, submit } from '../ui.ts';

/** Libellé imposé (« renoncer au contrat ici » ou équivalent dénué d'ambiguïté). */
export const WITHDRAW_LABEL = tr({ fr: 'Renoncer au contrat ici', en: 'Withdraw from the contract here' });

const fmt = (iso: string) =>
  new Date(iso).toLocaleString(lang === 'fr' ? 'fr-FR' : 'en-GB', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'Europe/Paris',
  });

const SCOPE = {
  payg: tr({
    fr: 'L’offre à l’usage seulement : l’espace repasse à l’offre gratuite, vos données restent.',
    en: 'The pay-as-you-go plan only: the workspace returns to the free plan, your data stays.',
  }),
  contract: tr({
    fr: 'Le contrat entier : l’espace est supprimé (annulable pendant 30 jours ; exportez vos données avant, dans Paramètres).',
    en: 'The whole contract: the workspace is deleted (can be cancelled for 30 days; export your data first, in Settings).',
  }),
};

export async function withdrawPage(o: Org, nav: NavInfo): Promise<Child[]> {
  const open = nav.withdrawal;
  const head = pageHead(
    WITHDRAW_LABEL,
    tr({
      fr: 'Vous avez créé cet espace en tant que particulier : vous pouvez vous rétracter sans motif pendant 14 jours. Vous ne payez que la consommation facturable jusqu’à votre rétractation, et rien si vous n’avez rien consommé au-delà de l’offre gratuite.',
      en: 'You created this workspace as a consumer: you may withdraw without giving any reason within 14 days. You pay only for billable usage up to your withdrawal, and nothing if you used nothing beyond the free plan.',
    }),
  );
  const conditions = h(
    'p',
    { class: 'hint' },
    h(
      'a',
      { href: `${siteUrl()}${sitePath('withdrawal')}`, target: '_blank', rel: 'noopener' },
      tr({ fr: 'Conditions et formulaire type de rétractation', en: 'Withdrawal conditions and model form' }),
    ),
  );
  if (!open.length)
    return [
      head,
      card(null, [
        h(
          'p',
          {},
          tr({
            fr: 'Aucun délai de rétractation n’est ouvert pour cet espace. Vous pouvez toujours résilier sans frais en supprimant l’espace dans Paramètres.',
            en: 'No withdrawal period is open for this workspace. You can still terminate free of charge by deleting the workspace in Settings.',
          }),
        ),
        conditions,
      ]),
    ];

  const body = h('div');
  const step1 = (prev?: { name: string; scope: string; email: string }) => {
    clear(body);
    const name = input('name', {
      required: true,
      minlength: '2',
      maxlength: '200',
      autocomplete: 'name',
      value: prev?.name ?? '',
    });
    const email = input('email', {
      type: 'email',
      required: true,
      autocomplete: 'email',
      value: prev?.email ?? state.me?.email ?? '',
    });
    let scope = prev?.scope ?? open[0]!.scope;
    const form = h(
      'form',
      {
        onsubmit: ((e: Event) => {
          e.preventDefault();
          step2({ name: name.value.trim(), scope, email: email.value.trim() });
        }) as EventListener,
      },
      field(tr({ fr: 'Nom et prénom', en: 'Full name' }), name),
      h(
        'fieldset',
        { class: 'field' },
        h('legend', {}, tr({ fr: 'Je me rétracte de', en: 'I withdraw from' })),
        choices(
          'scope',
          open.map((w) => ({
            value: w.scope,
            label: SCOPE[w.scope],
            desc: tr({ fr: `Jusqu’au ${fmt(w.until)}`, en: `Until ${fmt(w.until)}` }),
          })),
          scope,
          (v) => {
            scope = v as typeof scope;
          },
        ),
      ),
      field(tr({ fr: 'Adresse pour l’accusé de réception', en: 'Address for the acknowledgement' }), email),
      h('div', { class: 'row' }, submit(tr({ fr: 'Continuer', en: 'Continue' }))),
    );
    append(body, [form, conditions]);
  };
  const step2 = (d: { name: string; scope: string; email: string }) => {
    clear(body);
    const slot = h('div', { role: 'status' });
    const confirm = btn(
      tr({ fr: 'Confirmer la rétractation', en: 'Confirm withdrawal' }),
      () => {
        confirm.setAttribute('aria-busy', 'true');
        confirm.disabled = true;
        clear(slot);
        void post<{ sent_at: string; status: string }>(`/api/cp/orgs/${o.id}/withdrawal`, {
          ...d,
          confirm: true,
        })
          .then((r) => {
            invalidateNav(o.id);
            clear(body);
            append(body, [
              notice(
                'ok',
                tr({
                  fr: `Rétractation enregistrée le ${fmt(r.sent_at)}. Un accusé de réception part à ${d.email}.`,
                  en: `Withdrawal recorded on ${fmt(r.sent_at)}. An acknowledgement is on its way to ${d.email}.`,
                }),
              ),
              h(
                'div',
                { class: 'row' },
                btn(tr({ fr: 'Retour à l’espace', en: 'Back to the workspace' }), () =>
                  navigate(`/orgs/${o.slug}/${r.status === 'deleting' ? 'settings' : 'billing'}`),
                ),
              ),
            ]);
          })
          .catch((e) => {
            confirm.removeAttribute('aria-busy');
            confirm.disabled = false;
            append(slot, [notice('error', e instanceof Error ? e.message : String(e))]);
          });
      },
      'danger',
    );
    append(body, [
      h('p', {}, tr({ fr: 'Vérifiez votre déclaration :', en: 'Check your statement:' })),
      h(
        'dl',
        { class: 'defs' },
        h('div', {}, h('dt', {}, tr({ fr: 'Nom', en: 'Name' })), h('dd', {}, d.name)),
        h(
          'div',
          {},
          h('dt', {}, tr({ fr: 'Contrat', en: 'Contract' })),
          h('dd', {}, `${o.name} (${o.slug})`),
        ),
        h(
          'div',
          {},
          h('dt', {}, tr({ fr: 'Rétractation de', en: 'Withdrawal from' })),
          h('dd', {}, SCOPE[d.scope as 'payg' | 'contract']),
        ),
        h(
          'div',
          {},
          h('dt', {}, tr({ fr: 'Accusé de réception', en: 'Acknowledgement' })),
          h('dd', {}, d.email),
        ),
      ),
      h(
        'div',
        { class: 'row' },
        confirm,
        btn(tr({ fr: 'Modifier', en: 'Edit' }), () => step1(d)),
      ),
      slot,
    ]);
  };
  step1();
  return [head, card(null, body)];
}
