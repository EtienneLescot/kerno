// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Facturation : la dépense du mois face au plafond, les opérations par jour, le détail du coût,
 *  puis le plafond et les alertes à côté. L'historique brut des fenêtres reste replié. */
import { get, post, put } from '../api.ts';
import { act, errorText, every, notice, type Org, pushFlash, refresh } from '../app.ts';
import { append, type Child, clear, fmtBytes, fmtEur, fmtNum, h, redirectTo, s } from '../dom.ts';
import { fmtPercent, lang, locale, tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import {
  bar,
  btn,
  card,
  checked,
  checks,
  field,
  group,
  input,
  isOn,
  more,
  pageHead,
  submit,
  switchRow,
  table,
  val,
} from '../ui.ts';
import { dayBare, joinList, monthName } from '../words.ts';
import { statusNotice } from './overview.ts';

const DAY = 86_400_000;
const BARS = 30;
const OPS = tr({ fr: 'Opérations', en: 'Operations' });
const MEMORY = tr({ fr: 'Mémoire', en: 'Memory' });
const NONE = tr({ fr: 'Aucun', en: 'None' });
const SAVE = tr({ fr: 'Enregistrer', en: 'Save' });
const PAYG_ON = tr({ fr: 'Paiement à l’usage activé.', en: 'Pay as you go is now active.' });
const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
const utcDay = (t: number, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short' }) =>
  new Date(t).toLocaleDateString(locale, { ...opts, timeZone: 'UTC' });

/** Graduation haute : 1, 2 ou 5 × 10^n au-dessus du maximum. */
function niceTop(max: number) {
  if (max <= 0) return 0;
  const p = 10 ** Math.floor(Math.log10(max));
  return ([1, 2, 5, 10].find((m) => m * p >= max) ?? 10) * p;
}

/** Opérations des 30 derniers jours (UTC), heure en cours comprise. Barres en SVG, axes en HTML. */
function opsChart(u: any): HTMLElement {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Array.from({ length: BARS }, (_, i) => ({ t: today - (BARS - 1 - i) * DAY, v: 0 }));
  for (const p of u.operations ?? []) {
    const i = Math.round((Date.parse(p.t) - days[0]!.t) / DAY);
    if (i >= 0 && i < BARS) days[i]!.v += Number(p.value) || 0;
  }
  days[BARS - 1]!.v += Number(u.current_hour?.operations) || 0;
  const total = days.reduce((a, d) => a + d.v, 0);
  const peak = days.reduce((a, d) => (d.v > a.v ? d : a), days[0]!);
  const top = niceTop(peak.v);
  const head = h(
    'div',
    { class: 'top' },
    h('h2', {}, tr({ fr: 'Opérations par jour', en: 'Operations per day' })),
    h(
      'p',
      { class: 'hint' },
      total
        ? tr({ fr: `${fmtNum(total)} sur 30 jours`, en: `${fmtNum(total)} over 30 days` })
        : tr({ fr: 'Aucune sur 30 jours', en: 'None over 30 days' }),
    ),
  );
  if (!total)
    return h(
      'section',
      { class: 'card chart' },
      head,
      h(
        'p',
        { class: 'sec' },
        tr({
          fr: 'Les barres apparaîtront à la première requête d’un agent.',
          en: 'The bars will appear with the first request from an agent.',
        }),
      ),
    );
  const svg = s(
    'svg',
    {
      class: 'bars',
      viewBox: `0 0 ${BARS * 10} 100`,
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    ...[0, 50, 100].map((y) => s('line', { x1: 0, x2: BARS * 10, y1: y, y2: y })),
    ...days
      .map((d, i) => {
        if (!d.v) return null;
        const hgt = Math.max(1.5, (d.v / top) * 100);
        const attrs: Record<string, string | number> = {
          x: i * 10 + 2,
          y: 100 - hgt,
          width: 6,
          height: hgt,
          rx: 1,
        };
        if (i === BARS - 1) attrs.class = 'today';
        return s('rect', attrs);
      })
      .filter((x): x is SVGElement => x !== null),
  );
  const first = utcDay(days[0]!.t);
  const last = utcDay(today);
  return h(
    'section',
    { class: 'card chart' },
    head,
    h(
      'div',
      {
        class: 'plot',
        role: 'img',
        'aria-label': tr({
          fr: `Opérations par jour du ${first} au ${last} : ${fmtNum(total)} au total, au plus ${fmtNum(peak.v)} le ${utcDay(peak.t, { day: 'numeric', month: 'long' })}.`,
          en: `Operations per day from ${first} to ${last}: ${fmtNum(total)} in total, peaking at ${fmtNum(peak.v)} on ${utcDay(peak.t, { day: 'numeric', month: 'long' })}.`,
        }),
      },
      h(
        'div',
        { class: 'yax', 'aria-hidden': 'true' },
        h('span', {}, compact.format(top)),
        h('span', {}, compact.format(top / 2)),
        h('span', {}, '0'),
      ),
      svg,
    ),
    h(
      'div',
      { class: 'xax', 'aria-hidden': 'true' },
      h('span', {}, first),
      h('span', {}, utcDay(days[BARS / 2]!.t)),
      h('span', {}, tr({ fr: 'aujourd’hui', en: 'today' })),
    ),
  );
}

export async function billingPage(o: Org): Promise<Child[]> {
  const [b, u] = await Promise.all([
    get<any>(`/api/cp/orgs/${o.id}/billing`),
    get<any>(`/api/cp/orgs/${o.id}/billing/usage?granularity=day`).catch(() => ({ operations: [] })),
  ]);
  const owner = o.role === 'owner';
  const free = b.mode === 'free';
  const slot = h('div');
  const fail = (e: unknown) => {
    clear(slot);
    append(slot, [notice('error', errorText(e))]);
    slot.scrollIntoView({ block: 'nearest' });
  };

  // Retour de Stripe : message une fois, puis attente de l'activation (webhook) pour réafficher la page.
  const back = new URLSearchParams(location.search).get('checkout');
  if (back) history.replaceState(null, '', location.pathname);
  if (back === 'success' && free) {
    let tries = 0;
    every(3000, async () => {
      const x = await get<any>(`/api/cp/orgs/${o.id}/billing`);
      if (x.mode !== 'free') {
        pushFlash(notice('ok', PAYG_ON));
        await refresh();
        return true;
      }
      return ++tries >= 20;
    });
  }

  const cap: number | null = b.spend_cap.monthly_spend_cap_cents;
  const spent: number = b.estimated_cost_cents;
  const now = new Date();
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthDays = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const elapsed = (now.getTime() - monthStart) / DAY;
  const projected = elapsed >= 3 && spent > 0 ? Math.round((spent * monthDays) / elapsed) : null;
  const month = monthName();
  const prices = b.unit_prices
    ? {
        ops: fmtEur((b.unit_prices.op_ucents * 1000) / 1e6),
        gb: fmtEur((b.unit_prices.mib_hour_ucents * 1024 * 720) / 1e6),
      }
    : null;

  // ---------------------------------------------------------------- dépense ou offre gratuite
  const figure = free
    ? h(
        'section',
        { class: 'card figure' },
        h('h2', { class: 'stat-h' }, tr({ fr: `Offre gratuite de ${month}`, en: `Free plan for ${month}` })),
        h('span', { class: 'big' }, fmtNum(b.usage.operations)),
        bar(
          b.usage.operations / Math.max(1, b.free_tier.operations),
          b.usage.operations >= b.free_tier.operations,
        ),
        h(
          'p',
          { class: 'hint' },
          tr({
            fr: `opérations sur ${fmtNum(b.free_tier.operations)} offertes · mémoire : ${fmtBytes(b.usage.storage_bytes_now)} sur ${fmtBytes(b.free_tier.storage_bytes_hard)}`,
            en: `operations out of ${fmtNum(b.free_tier.operations)} free · memory: ${fmtBytes(b.usage.storage_bytes_now)} of ${fmtBytes(b.free_tier.storage_bytes_hard)}`,
          }),
        ),
      )
    : h(
        'section',
        { class: 'card figure' },
        h('h2', { class: 'stat-h' }, tr({ fr: `Dépenses de ${month}`, en: `Spending for ${month}` })),
        h('span', { class: 'big' }, fmtEur(spent)),
        cap !== null ? bar(cap > 0 ? spent / cap : 1, spent >= cap) : null,
        h(
          'p',
          { class: 'hint' },
          [
            cap !== null
              ? tr({
                  fr: `sur un plafond de ${fmtEur(cap)}`,
                  en: `out of a ${fmtEur(cap)} cap`,
                })
              : tr({ fr: 'sans plafond', en: 'no cap' }),
            projected !== null
              ? tr({
                  fr: `environ ${fmtEur(projected)} en fin de mois au rythme actuel`,
                  en: `about ${fmtEur(projected)} by the end of the month at the current rate`,
                })
              : null,
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      );

  // ---------------------------------------------------------------- détail du coût
  const detail = free
    ? null
    : card(
        tr({ fr: 'Détail du mois', en: 'This month in detail' }),
        h(
          'div',
          { class: 'rows' },
          h(
            'div',
            {},
            h(
              'span',
              {},
              OPS,
              h(
                'span',
                { class: 'd' },
                [
                  b.usage.operations > b.free_tier.operations
                    ? tr({
                        fr: `${fmtNum(b.usage.operations)}, dont ${fmtNum(b.free_tier.operations)} offertes`,
                        en: `${fmtNum(b.usage.operations)}, including ${fmtNum(b.free_tier.operations)} free`,
                      })
                    : tr({
                        fr: `${fmtNum(b.usage.operations)} sur ${fmtNum(b.free_tier.operations)} offertes`,
                        en: `${fmtNum(b.usage.operations)} out of ${fmtNum(b.free_tier.operations)} free`,
                      }),
                  prices
                    ? tr({ fr: `${prices.ops} les 1 000 au-delà`, en: `${prices.ops} per 1,000 beyond that` })
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
            h('span', {}, fmtEur(b.cost_cents?.operations ?? 0)),
          ),
          h(
            'div',
            {},
            h(
              'span',
              {},
              MEMORY,
              h(
                'span',
                { class: 'd' },
                [
                  tr({
                    fr: `${fmtBytes(b.usage.storage_avg_bytes)} en moyenne`,
                    en: `${fmtBytes(b.usage.storage_avg_bytes)} on average`,
                  }),
                  prices
                    ? tr({ fr: `≈ ${prices.gb} le Go par mois`, en: `≈ ${prices.gb} per GB per month` })
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · '),
              ),
            ),
            h('span', {}, fmtEur(b.cost_cents?.storage ?? 0)),
          ),
          b.waived_units.ops + b.waived_units.storage > 0
            ? h(
                'div',
                {},
                h(
                  'span',
                  {},
                  tr({ fr: 'Au-delà du plafond', en: 'Beyond the cap' }),
                  h(
                    'span',
                    { class: 'd' },
                    tr({
                      fr: `${fmtNum(b.waived_units.ops + b.waived_units.storage)} unités non facturées`,
                      en: `${fmtNum(b.waived_units.ops + b.waived_units.storage)} units not billed`,
                    }),
                  ),
                ),
                h('span', {}, fmtEur(0)),
              )
            : null,
          h(
            'div',
            { class: 'tot' },
            h('span', {}, tr({ fr: 'Total (TVA non applicable)', en: 'Total (VAT not applicable)' })),
            h('span', {}, fmtEur(spent)),
          ),
        ),
        { flush: true },
      );

  // ---------------------------------------------------------------- plafond, ou passage au paiement à l'usage
  const capCard = free
    ? upgradeCard(o, owner, prices, fail, b.customer_kind === 'consumer')
    : capForm(o, owner, cap, b.spend_cap.cap_mode);
  const alerts = alertsCard(
    o,
    owner,
    free,
    cap,
    b.spend_cap.alert_thresholds ?? [],
    b.spend_cap.alert_emails ?? [],
  );

  // ---------------------------------------------------------------- historique brut
  const rollups: any[] = b.rollups ?? [];
  const past = rollups.length
    ? more(
        tr({ fr: 'Historique détaillé', en: 'Detailed history' }),
        tr({
          fr: 'Fenêtres de mesure et leur transmission à Stripe',
          en: 'Metering windows and their transmission to Stripe',
        }),
        card(
          null,
          table(
            [
              { label: tr({ fr: 'Période', en: 'Period' }) },
              { label: tr({ fr: 'Mesure', en: 'Meter' }) },
              { label: tr({ fr: 'Quantité', en: 'Quantity' }), cls: 'num' },
              { label: tr({ fr: 'Facturation', en: 'Billing' }), cls: 'hide-s' },
            ],
            rollups.slice(0, 48).map((r) => [
              r.granularity === 'day'
                ? dayBare(r.window_start)
                : tr({
                    fr: `${dayBare(r.window_start)}, ${new Date(r.window_start).getHours()} h`,
                    en: `${dayBare(r.window_start)}, ${String(new Date(r.window_start).getHours()).padStart(2, '0')}:00`,
                  }),
              r.meter === 'ops' ? OPS : MEMORY,
              r.meter === 'ops' ? fmtNum(Number(r.quantity)) : fmtBytes(r.avg_bytes ?? 0),
              r.reported
                ? tr({ fr: 'transmise', en: 'sent' })
                : free
                  ? '—'
                  : tr({ fr: 'en attente', en: 'pending' }),
            ]),
            tr({ fr: 'Historique des fenêtres de mesure', en: 'Metering window history' }),
          ),
          { flush: true },
        ),
      )
    : null;

  const portal =
    owner && b.has_payment_method
      ? btn(
          [icon('card'), tr({ fr: 'Factures et paiement', en: 'Invoices and payment' })],
          () =>
            void post<{ url: string }>(`/api/cp/orgs/${o.id}/billing/portal`)
              .then((r) => {
                redirectTo(r.url);
              })
              .catch(fail),
          'secondary',
        )
      : null;
  const blocked = b.spend_cap.blocked?.reason as string | undefined;
  return [
    pageHead(
      tr({ fr: 'Facturation', en: 'Billing' }),
      free
        ? tr({
            fr: `Offre gratuite : ${fmtNum(b.free_tier.operations)} opérations et ${fmtBytes(b.free_tier.storage_bytes_hard)} de mémoire chaque mois.`,
            en: `Free plan: ${fmtNum(b.free_tier.operations)} operations and ${fmtBytes(b.free_tier.storage_bytes_hard)} of memory each month.`,
          })
        : b.mode === 'payg'
          ? tr({
              fr: 'Paiement à l’usage, facturé au début de chaque mois. Montants définitifs : TVA non applicable, article 293 B du CGI.',
              en: 'Pay as you go, billed at the start of each month. Final amounts: VAT not applicable, article 293 B of the French General Tax Code.',
            })
          : tr({
              fr: 'Contrat entreprise. Montants définitifs : TVA non applicable, article 293 B du CGI.',
              en: 'Enterprise contract. Final amounts: VAT not applicable, article 293 B of the French General Tax Code.',
            }),
      [portal],
    ),
    statusNotice(b.status),
    back === 'success'
      ? notice(
          'ok',
          free
            ? tr({
                fr: 'Paiement enregistré : l’activation prend quelques secondes, la page se mettra à jour.',
                en: 'Payment recorded: activation takes a few seconds, and the page will update.',
              })
            : PAYG_ON,
        )
      : back === 'cancel'
        ? notice(
            'info',
            tr({
              fr: 'Activation annulée : rien n’a été prélevé.',
              en: 'Activation canceled: nothing has been charged.',
            }),
          )
        : null,
    blocked
      ? notice(
          'error',
          blocked === 'free_tier'
            ? tr({
                fr: 'Offre gratuite épuisée : les opérations sont refusées jusqu’au 1er du mois. Passez au paiement à l’usage pour reprendre tout de suite.',
                en: 'Free plan used up: operations are refused until the 1st of the month. Switch to pay as you go to resume right away.',
              })
            : tr({
                fr: 'Plafond atteint : les opérations facturables sont refusées. Relevez le plafond pour reprendre tout de suite.',
                en: 'Cap reached: billable operations are refused. Raise the cap to resume right away.',
              }),
        )
      : null,
    slot,
    h(
      'div',
      { class: 'bill' },
      h('div', { class: 'col' }, figure, opsChart(u), detail, past),
      h('div', { class: 'col' }, capCard, alerts),
    ),
  ];
}

/** Euros saisis (virgule ou point) en centimes ; null si vide, NaN si invalide. */
function cents(v: string): number | null {
  // En anglais, la virgule sépare les milliers (1,000.50) ; en français, elle marque les décimales.
  const raw = v.replace(/[\s €]/g, '');
  const x = lang === 'en' ? raw.replace(/,/g, '') : raw.replace(',', '.');
  if (!x) return null;
  return /^\d+(\.\d{1,2})?$/.test(x) ? Math.round(Number(x) * 100) : Number.NaN;
}

function capForm(o: Org, owner: boolean, cap: number | null, mode: string) {
  const fslot = h('div');
  const amount = input('cap', {
    inputmode: 'decimal',
    autocomplete: 'off',
    value:
      cap === null
        ? ''
        : (cap / 100).toLocaleString(locale, {
            minimumFractionDigits: cap % 100 ? 2 : 0,
            useGrouping: lang !== 'en',
          }),
    placeholder: NONE,
  });
  const form: HTMLFormElement = h(
    'form',
    {
      class: 'stack-16',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        clear(fslot);
        const c = cents(amount.value);
        if (Number.isNaN(c)) {
          append(fslot, [
            notice(
              'error',
              tr({
                fr: 'Montant invalide : un nombre d’euros, par exemple 50 ou 49,90.',
                en: 'Invalid amount: enter a number of euros, for example 50 or 49.90.',
              }),
            ),
          ]);
          amount.focus();
          return;
        }
        void act(
          fslot,
          () =>
            put(`/api/cp/orgs/${o.id}/billing/cap`, {
              monthly_spend_cap_cents: c,
              cap_mode: isOn(form, 'hard') ? 'hard' : 'notify',
            }),
          c === null
            ? tr({ fr: 'Plafond retiré.', en: 'Cap removed.' })
            : tr({ fr: `Plafond fixé à ${fmtEur(c)} par mois.`, en: `Cap set to ${fmtEur(c)} per month.` }),
        );
      }) as EventListener,
    },
    field(
      tr({ fr: 'Montant mensuel (€)', en: 'Monthly amount (€)' }),
      amount,
      tr({ fr: 'Vide : aucun plafond.', en: 'Leave empty for no cap.' }),
    ),
    switchRow(
      'hard',
      mode === 'hard',
      tr({ fr: 'Bloquer au plafond', en: 'Block at the cap' }),
      tr({
        fr: 'Sinon, une alerte par e-mail et les opérations continuent',
        en: 'Otherwise, an email alert is sent and operations continue',
      }),
    ),
    fslot,
    h('div', {}, submit(SAVE, 'secondary')),
  );
  return card(tr({ fr: 'Plafond', en: 'Spending cap' }), [
    h(
      'p',
      { class: 'capv' },
      cap === null ? NONE : [fmtEur(cap), ' ', h('span', {}, tr({ fr: 'par mois', en: 'per month' }))],
    ),
    h(
      'p',
      { class: 'hint' },
      cap === null
        ? tr({
            fr: 'Toutes les opérations passent et sont facturées.',
            en: 'All operations go through and are billed.',
          })
        : mode === 'hard'
          ? tr({
              fr: 'Au plafond, les opérations facturables sont refusées jusqu’au mois suivant.',
              en: 'At the cap, billable operations are refused until the following month.',
            })
          : tr({
              fr: 'Au plafond, vous êtes prévenu et les opérations continuent.',
              en: 'At the cap, you are notified and operations continue.',
            }),
    ),
    owner
      ? h('div', { class: 'card-sep' }, form)
      : h(
          'p',
          { class: 'hint' },
          tr({
            fr: 'Seul le propriétaire de l’espace modifie le plafond.',
            en: 'Only the workspace owner can change the cap.',
          }),
        ),
  ]);
}

function upgradeCard(
  o: Org,
  owner: boolean,
  prices: { ops: string; gb: string } | null,
  fail: (e: unknown) => void,
  consumer = false,
) {
  // Consommateur : demande expresse d'exécution avant la fin du délai de rétractation (article
  // L. 221-25 du code de la consommation), case à cocher non pré-cochée, exigée par le serveur.
  const consent = h('input', { type: 'checkbox', name: 'immediate_start', required: true });
  const consentBox = consumer
    ? h(
        'label',
        { class: 'check terms' },
        consent,
        h(
          'span',
          {},
          tr({
            fr: 'Je demande que l’offre à l’usage commence dès maintenant, avant la fin de mon délai de rétractation de 14 jours. Si je me rétracte, je paierai la consommation facturable jusqu’à ma rétractation.',
            en: 'I request that the pay-as-you-go plan start now, before the end of my 14-day withdrawal period. If I withdraw, I will pay for billable usage up to my withdrawal.',
          }),
        ),
      )
    : null;
  const go = btn(
    tr({ fr: 'Passer au paiement à l’usage', en: 'Switch to pay as you go' }),
    () => {
      if (consumer && !(consent as HTMLInputElement).checked) {
        (consent as HTMLInputElement).reportValidity();
        return;
      }
      go.setAttribute('aria-busy', 'true');
      go.disabled = true;
      void post<{ url: string }>(
        `/api/cp/orgs/${o.id}/billing/checkout`,
        consumer ? { immediate_start: true } : {},
      )
        .then((r) => {
          redirectTo(r.url);
        })
        .catch((e) => {
          go.removeAttribute('aria-busy');
          go.disabled = false;
          fail(e);
        });
    },
    'primary',
    { class: 'block' },
  );
  return card(tr({ fr: 'Paiement à l’usage', en: 'Pay as you go' }), [
    h(
      'p',
      {},
      tr({
        fr: 'Au-delà de l’offre gratuite, les opérations sont refusées jusqu’au mois suivant. Avec le paiement à l’usage, elles continuent.',
        en: 'Beyond the free plan, operations are refused until the following month. With pay as you go, they continue.',
      }),
    ),
    prices
      ? h(
          'p',
          { class: 'hint' },
          tr({
            fr: `${prices.ops} les 1 000 opérations et environ ${prices.gb} le Go de mémoire par mois, au-delà de l’offre gratuite. Prix définitifs : TVA non applicable, article 293 B du CGI. Pas d’abonnement. Plafond réglable.`,
            en: `${prices.ops} per 1,000 operations and about ${prices.gb} per GB of memory per month, beyond the free plan. Final prices: VAT not applicable, article 293 B of the French General Tax Code. No subscription. Adjustable cap.`,
          }),
        )
      : null,
    owner
      ? h('div', { class: 'card-sep' }, consentBox, go)
      : h(
          'p',
          { class: 'hint' },
          tr({
            fr: 'Le propriétaire de l’espace peut l’activer.',
            en: 'The workspace owner can turn it on.',
          }),
        ),
  ]);
}

function alertsCard(
  o: Org,
  owner: boolean,
  free: boolean,
  cap: number | null,
  thresholds: number[],
  emails: string[],
) {
  const fslot = h('div');
  const steps = [...new Set([50, 80, 90, 100, ...thresholds])].sort((a, b) => a - b);
  const to = input('emails', {
    value: emails.join(', '),
    placeholder: tr({ fr: 'Propriétaire et administrateurs', en: 'Owner and admins' }),
    autocomplete: 'off',
    spellcheck: 'false',
  });
  const form: HTMLFormElement = h(
    'form',
    {
      class: 'stack-16',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const list = val(form, 'emails')
          .split(/[\s,;]+/)
          .filter(Boolean);
        void act(
          fslot,
          () =>
            put(`/api/cp/orgs/${o.id}/billing/cap`, {
              alert_emails: list,
              ...(free
                ? {}
                : {
                    alert_thresholds: checked(form, 't_')
                      .map(Number)
                      .sort((a, b) => a - b),
                  }),
            }),
          tr({ fr: 'Alertes enregistrées.', en: 'Alerts saved.' }),
        );
      }) as EventListener,
    },
    free
      ? null
      : group(
          tr({ fr: 'Seuils du plafond', en: 'Cap thresholds' }),
          checks(
            't_',
            steps.map((t): [string, string] => [String(t), fmtPercent(t)]),
            thresholds.map(String),
          ),
          cap === null
            ? tr({
                fr: 'Ils s’appliqueront dès qu’un plafond sera fixé.',
                en: 'They will apply as soon as a cap is set.',
              })
            : undefined,
        ),
    field(
      tr({ fr: 'Destinataires', en: 'Recipients' }),
      to,
      tr({
        fr: 'Adresses séparées par des virgules. Vide : le propriétaire et les administrateurs.',
        en: 'Addresses separated by commas. Leave empty for the owner and admins.',
      }),
    ),
    fslot,
    h('div', {}, submit(SAVE, 'secondary')),
  );
  return card(tr({ fr: 'Alertes', en: 'Alerts' }), [
    h(
      'p',
      {},
      free
        ? tr({
            fr: 'Un e-mail à 80 % puis à 100 % de l’offre gratuite.',
            en: 'An email at 80% and then at 100% of the free plan.',
          })
        : thresholds.length
          ? tr({
              fr: `Un e-mail à ${joinList(thresholds.map(fmtPercent))} du plafond.`,
              en: `An email at ${joinList(thresholds.map(fmtPercent))} of the cap.`,
            })
          : tr({ fr: 'Aucune alerte avant le plafond.', en: 'No alerts before the cap.' }),
    ),
    owner
      ? h('div', { class: 'card-sep' }, form)
      : h(
          'p',
          { class: 'hint' },
          emails.length
            ? tr({ fr: `Destinataires : ${emails.join(', ')}.`, en: `Recipients: ${emails.join(', ')}.` })
            : tr({
                fr: 'Envoyées au propriétaire et aux administrateurs.',
                en: 'Sent to the owner and admins.',
              }),
        ),
  ]);
}
