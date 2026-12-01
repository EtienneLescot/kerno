// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Vue d'ensemble : état de l'espace, consommation du mois, clés et activité récente. */
import { get } from '../api.ts';
import { can, link, notice, type Org } from '../app.ts';
import { type Child, fmtBytes, fmtEur, fmtNum, h } from '../dom.ts';
import { tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import { card, empty, pageHead } from '../ui.ts';
import { monthName, relTime } from '../words.ts';
import { actorName, auditSentence } from './audit.ts';
import { CONNECT_LABEL } from './connect.ts';

export function statusNotice(status: string): Child {
  return status === 'past_due'
    ? notice(
        'error',
        tr({
          fr: 'Un paiement a échoué : mettez à jour votre moyen de paiement dans Facturation.',
          en: 'A payment failed: update your payment method in Billing.',
        }),
      )
    : status === 'restricted'
      ? notice(
          'error',
          tr({
            fr: 'Écritures suspendues pour impayé. Lectures, suppressions et export restent possibles.',
            en: 'Writes are suspended due to non-payment. Reads, deletions and export remain available.',
          }),
        )
      : status === 'suspended'
        ? notice(
            'error',
            tr({
              fr: 'Espace suspendu : seul l’export reste possible.',
              en: 'Workspace suspended: only export remains available.',
            }),
          )
        : status === 'deleting'
          ? notice(
              'error',
              tr({
                fr: 'Suppression programmée. Elle reste annulable depuis Paramètres pendant 30 jours.',
                en: 'Deletion scheduled. You can still cancel it from Settings for 30 days.',
              }),
            )
          : null;
}

const stat = (label: string, big: string, hint: Child) =>
  h(
    'section',
    { class: 'card stat' },
    h('h2', { class: 'sec stat-h' }, label),
    h('span', { class: 'big' }, big),
    h('p', { class: 'hint' }, hint),
  );

export async function overviewPage(o: Org): Promise<Child[]> {
  const admin = can(o, 'admin');
  const base = `/orgs/${o.slug}`;
  const [org, keys, members, bill, audit] = await Promise.all([
    get<any>(`/api/cp/orgs/${o.id}`),
    get<any[]>(`/api/cp/orgs/${o.id}/api-keys`),
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
    admin ? get<any>(`/api/cp/orgs/${o.id}/billing`).catch(() => null) : Promise.resolve(null),
    admin ? get<any>(`/api/cp/orgs/${o.id}/audit?limit=6`).catch(() => null) : Promise.resolve(null),
  ]);
  const live = keys.filter((k) => !k.revoked_at);
  const last = live
    .map((k) => k.last_used_at as string | null)
    .filter(Boolean)
    .sort()
    .at(-1);
  const month = monthName();

  const stats: Child[] = [];
  if (bill) {
    stats.push(
      stat(
        tr({ fr: `Opérations en ${month}`, en: `Operations in ${month}` }),
        fmtNum(bill.usage.operations),
        bill.mode === 'free'
          ? tr({
              fr: `sur ${fmtNum(bill.free_tier.operations)} offertes chaque mois`,
              en: `out of ${fmtNum(bill.free_tier.operations)} free each month`,
            })
          : tr({
              fr: `${fmtEur(bill.estimated_cost_cents)} ce mois-ci`,
              en: `${fmtEur(bill.estimated_cost_cents)} this month`,
            }),
      ),
      stat(
        tr({ fr: 'Stockage utilisé', en: 'Storage used' }),
        fmtBytes(bill.usage.storage_bytes_now),
        tr({
          fr: `${fmtBytes(bill.usage.storage_avg_bytes)} en moyenne ce mois-ci`,
          en: `${fmtBytes(bill.usage.storage_avg_bytes)} on average this month`,
        }),
      ),
    );
  }
  stats.push(
    stat(
      tr({ fr: 'Clés actives', en: 'Active keys' }),
      fmtNum(live.length),
      last
        ? tr({ fr: `dernière requête ${relTime(last)}`, en: `last request ${relTime(last)}` })
        : tr({ fr: 'aucune requête pour l’instant', en: 'no requests yet' }),
    ),
  );
  if (!bill)
    stats.push(
      stat(
        tr({ fr: 'Membres', en: 'Members' }),
        fmtNum(members.length),
        tr({ fr: 'dans cet espace', en: 'in this workspace' }),
      ),
    );

  const keyList = card(
    tr({ fr: 'Clés', en: 'Keys' }),
    live.length
      ? h(
          'ul',
          { class: 'list' },
          live
            .slice(0, 5)
            .map((k) =>
              h(
                'li',
                {},
                h('span', { class: 'nm' }, k.name),
                h(
                  'span',
                  { class: 'st' },
                  h('span', { class: k.last_used_at ? 'dot live' : 'dot', 'aria-hidden': 'true' }),
                  k.last_used_at ? relTime(k.last_used_at) : tr({ fr: 'jamais utilisée', en: 'never used' }),
                ),
              ),
            ),
        )
      : empty(
          tr({ fr: 'Aucune clé active.', en: 'No active keys.' }),
          link(`${base}/keys?nouvelle`, tr({ fr: 'Créer une clé', en: 'Create a key' }), {
            class: 'btn secondary',
          }),
        ),
    {
      flush: true,
      actions: link(`${base}/keys`, tr({ fr: 'Toutes les clés', en: 'All keys' }), { class: 'btn ghost' }),
    },
  );

  const activity = audit
    ? card(
        tr({ fr: 'Activité récente', en: 'Recent activity' }),
        audit.items.length
          ? h(
              'ul',
              { class: 'list' },
              audit.items.map((x: any) =>
                h(
                  'li',
                  {},
                  h(
                    'div',
                    {},
                    h('p', {}, h('b', {}, actorName(x, o, members, keys)), ' ', auditSentence(x, keys)),
                  ),
                  h('span', { class: 'st' }, relTime(x.occurred_at)),
                ),
              ),
            )
          : empty(tr({ fr: 'Rien pour l’instant.', en: 'Nothing yet.' })),
        {
          flush: true,
          actions: link(`${base}/audit`, tr({ fr: 'Tout le journal', en: 'Full audit log' }), {
            class: 'btn ghost',
          }),
        },
      )
    : null;

  return [
    pageHead(
      tr({ fr: 'Vue d’ensemble', en: 'Overview' }),
      [org.name, ' · ', h('code', {}, `@${org.slug}`)],
      [
        link(`${base}/keys?nouvelle`, [icon('plus'), tr({ fr: 'Nouvelle clé', en: 'New key' })], {
          class: 'btn secondary',
        }),
        link(`${base}/connect`, [icon('plug'), CONNECT_LABEL], { class: 'btn primary' }),
      ],
    ),
    statusNotice(org.status),
    h('div', { class: 'grid-3' }, stats),
    h(
      'div',
      { class: 'grid-2' },
      keyList,
      activity ??
        card(
          tr({ fr: 'Pour aller plus loin', en: 'Next steps' }),
          h(
            'p',
            {},
            tr({
              fr: 'Chacun travaille sur l’espace depuis son assistant (Claude, ChatGPT, Codex…). ',
              en: 'Everyone works on the workspace from their own assistant (Claude, ChatGPT, Codex…). ',
            }),
            link(`${base}/connect`, CONNECT_LABEL),
            '.',
          ),
        ),
    ),
  ];
}
