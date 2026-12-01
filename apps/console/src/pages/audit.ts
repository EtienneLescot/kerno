// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Journal : chaque action en une ligne (quand, qui, quoi), filtres repliés, vérification de la chaîne. */
import { get } from '../api.ts';
import { errorText, link, navigate, notice, type Org } from '../app.ts';
import { append, type Child, clear, fmtNum, h } from '../dom.ts';
import { type Pair, tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import { btn, card, empty, field, input, more, pageHead, select, submit, table } from '../ui.ts';
import { dateTime, relTime } from '../words.ts';

const ACTIONS_FR = {
  'topic.write': 'a écrit',
  'topic.append': 'a ajouté à',
  'topic.delete': 'a supprimé',
  'topic.claim': 'a réservé',
  'topic.claim_renew': 'a prolongé la réservation de',
  'topic.release': 'a libéré',
  'topic.expire': 'a vu expirer',
  'topic.read_external': 'a lu, par un partage,',
  'topic.read': 'a lu',
  'topic.list': 'a listé',
  'topic.denied': 'a tenté d’accéder à',
  'apikey.create': 'a créé une clé',
  'apikey.revoke': 'a révoqué une clé',
  'apikey.rotate': 'a remplacé une clé',
  'grant.create': 'a ajouté un droit',
  'grant.revoke': 'a retiré un droit',
  'member.add': 'a ajouté un membre',
  'member.remove': 'a retiré un membre',
  'member.update': 'a changé un rôle',
  'org.create': 'a créé l’espace',
  'org.update': 'a modifié les paramètres de l’espace',
  'org.delete_request': 'a demandé la suppression de l’espace',
  'org.delete_cancel': 'a annulé la suppression de l’espace',
  'org.export_requested': 'a demandé un export complet',
  'share.create': 'a créé un partage',
  'share.accept': 'a accepté un partage',
  'share.decline': 'a refusé un partage',
  'share.revoke': 'a coupé un partage',
  'share.terminate': 'a résilié un partage',
  'share.scopes': 'a modifié un partage',
  'team.create': 'a créé une équipe',
  'team.delete': 'a supprimé une équipe',
  'team.member_add': 'a ajouté un membre à une équipe',
  'team.member_remove': 'a retiré un membre d’une équipe',
  'service_account.create': 'a créé un compte de service',
  'service_account.disable': 'a désactivé un compte de service',
  'domain.add': 'a ajouté un domaine',
  'domain.verify': 'a vérifié un domaine',
  'billing.cap_changed': 'a modifié le plafond de dépenses',
  'billing.checkout_started': 'a lancé l’activation du paiement',
  'billing.activated': 'a activé le paiement à l’usage',
  'billing.alert': 'a envoyé une alerte de dépenses',
  'billing.payment_failed': 'a signalé un paiement refusé',
  'billing.restored': 'a rétabli l’espace',
  'billing.downgraded': 'a repassé l’espace en gratuit',
  'billing.period_closed': 'a clôturé la période',
  'billing.subscription_updated': 'a mis à jour l’abonnement',
  'billing.stripe_alert': 'a signalé le plafond atteint',
  'billing.dunning': 'a relancé un paiement refusé',
  'billing.duplicate_subscription_canceled': 'a annulé un abonnement en double',
};
const ACTIONS_EN: Record<keyof typeof ACTIONS_FR, string> = {
  'topic.write': 'wrote',
  'topic.append': 'appended to',
  'topic.delete': 'deleted',
  'topic.claim': 'claimed',
  'topic.claim_renew': 'renewed the claim on',
  'topic.release': 'released',
  'topic.expire': 'saw the claim expire on',
  'topic.read_external': 'read, through a share,',
  'topic.read': 'read',
  'topic.list': 'listed',
  'topic.denied': 'tried to access',
  'apikey.create': 'created a key',
  'apikey.revoke': 'revoked a key',
  'apikey.rotate': 'replaced a key',
  'grant.create': 'added a grant',
  'grant.revoke': 'removed a grant',
  'member.add': 'added a member',
  'member.remove': 'removed a member',
  'member.update': 'changed a role',
  'org.create': 'created the workspace',
  'org.update': 'changed the workspace settings',
  'org.delete_request': 'requested deletion of the workspace',
  'org.delete_cancel': 'canceled deletion of the workspace',
  'org.export_requested': 'requested a full export',
  'share.create': 'created a share',
  'share.accept': 'accepted a share',
  'share.decline': 'declined a share',
  'share.revoke': 'revoked a share',
  'share.terminate': 'terminated a share',
  'share.scopes': 'changed a share',
  'team.create': 'created a team',
  'team.delete': 'deleted a team',
  'team.member_add': 'added a member to a team',
  'team.member_remove': 'removed a member from a team',
  'service_account.create': 'created a service account',
  'service_account.disable': 'disabled a service account',
  'domain.add': 'added a domain',
  'domain.verify': 'verified a domain',
  'billing.cap_changed': 'changed the spending cap',
  'billing.checkout_started': 'started payment activation',
  'billing.activated': 'activated pay-as-you-go billing',
  'billing.alert': 'sent a spending alert',
  'billing.payment_failed': 'reported a declined payment',
  'billing.restored': 'restored the workspace',
  'billing.downgraded': 'moved the workspace back to the free plan',
  'billing.period_closed': 'closed the billing period',
  'billing.subscription_updated': 'updated the subscription',
  'billing.stripe_alert': 'reported that the cap was reached',
  'billing.dunning': 'sent a reminder about a declined payment',
  'billing.duplicate_subscription_canceled': 'canceled a duplicate subscription',
};
/** Verbe de chaque action, dans la langue de la console (les deux tables ont les mêmes clés). */
const ACTIONS: Record<string, string> = tr<Record<string, string>>({ fr: ACTIONS_FR, en: ACTIONS_EN });
const OUTCOME: Record<string, Pair<string>> = {
  denied: { fr: 'refusé', en: 'denied' },
  conflict: { fr: 'conflit', en: 'conflict' },
  error: { fr: 'erreur', en: 'error' },
};
/** Outil MCP qui a servi une lecture (memory_read par défaut, non affiché). */
const VIA: Record<string, Pair<string>> = {
  history: { fr: 'historique', en: 'history' },
  diff: { fr: 'comparaison', en: 'diff' },
  assemble: { fr: 'assemblage', en: 'assemble' },
  search: { fr: 'recherche', en: 'search' },
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Nom d'une personne : son nom, à défaut la partie locale de son e-mail (comme le bus). */
const personName = (m: any): string | undefined =>
  (typeof m?.name === 'string' && m.name.trim()) || (m?.email ? String(m.email).split('@')[0] : undefined);
/** Outil d'une clé : son nom sans le préfixe « Connecteur » des clés OAuth (« Connecteur Claude » → « Claude »). */
const toolOf = (name: string): string =>
  name
    .trim()
    .replace(/^connecteur\s+/i, '')
    .trim() || name.trim();

/**
 * Qui, au format des outils MCP : « Etienne via Claude » (personne et outil d'une clé), le compte
 * de service et son outil, l'outil seul, le nom d'un membre, Kerno, partenaire.
 */
export function actorName(x: any, o: Org, members: any[], keys: any[], sas: any[] = []): string {
  if (x.actor_org_id && x.actor_org_id !== o.id)
    return tr({ fr: 'Organisation partenaire', en: 'Partner organization' });
  switch (x.actor_type) {
    case 'user':
      return (
        personName(members.find((m) => m.user_id === x.actor_id)) ??
        tr({ fr: 'Ancien membre', en: 'Former member' })
      );
    case 'api_key': {
      const k = keys.find((k) => k.id === x.actor_id || k.key_id === x.actor_id);
      if (!k) return tr({ fr: 'Une clé', en: 'A key' });
      const who = k.owner_user_id
        ? personName(members.find((m) => m.user_id === k.owner_user_id))
        : k.owner_service_account_id
          ? sas.find((s) => s.id === k.owner_service_account_id)?.name
          : undefined;
      const tool = toolOf(String(k.name ?? ''));
      return who && tool ? `${who} via ${tool}` : (who ?? tool) || tr({ fr: 'Une clé', en: 'A key' });
    }
    case 'service_account':
      return (
        sas.find((s) => s.id === x.actor_id)?.name ?? tr({ fr: 'Compte de service', en: 'Service account' })
      );
    case 'stripe':
      return 'Stripe';
    case 'support':
      return tr({ fr: 'Support Kerno', en: 'Kerno support' });
    default:
      return 'Kerno';
  }
}

/** Quoi : verbe et objet (chemin de sujet ou identifiant lisible ; jamais d'UUID brut). */
export function auditSentence(x: any, keys: any[] = []): Child {
  const verb = ACTIONS[x.action];
  // Une clé se désigne par son nom, pas par son identifiant technique.
  const key = /^apikey\./.test(x.action ?? '')
    ? keys.find((k) => k.key_id === x.resource || k.id === x.resource)
    : undefined;
  const res = key ? key.name : x.resource && !UUID.test(x.resource) ? x.resource : null;
  return [
    verb ?? h('code', {}, x.action),
    res ? [' ', h('code', {}, res)] : null,
    VIA[x.details?.via] ? h('span', { class: 'tag' }, tr(VIA[x.details.via]!)) : null,
    x.action === 'topic.list' && typeof x.details?.count === 'number'
      ? h('span', { class: 'tag' }, tr({ fr: `${x.details.count} sujets`, en: `${x.details.count} topics` }))
      : null,
    x.outcome && x.outcome !== 'success'
      ? h('span', { class: 'tag warn' }, OUTCOME[x.outcome] ? tr(OUTCOME[x.outcome]!) : x.outcome)
      : null,
  ];
}

export async function auditPage(o: Org): Promise<Child[]> {
  const q = new URLSearchParams(location.search);
  const params = new URLSearchParams();
  for (const k of ['from', 'to', 'action', 'actor', 'resource', 'cursor'])
    if (q.get(k)) params.set(k, q.get(k)!);
  const [r, members, keys, sas] = await Promise.all([
    get<{ items: any[]; next_cursor: string | null }>(`/api/cp/orgs/${o.id}/audit?${params}`),
    get<any[]>(`/api/cp/orgs/${o.id}/members`),
    get<any[]>(`/api/cp/orgs/${o.id}/api-keys`),
    get<any[]>(`/api/cp/orgs/${o.id}/service-accounts`).catch(() => []),
  ]);
  const slot = h('div');
  const local = (v: string | null) => {
    if (!v) return '';
    const d = new Date(v);
    return Number.isNaN(d.getTime())
      ? ''
      : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  };
  const form: HTMLFormElement = h(
    'form',
    {
      class: 'filters',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const p = new URLSearchParams();
        for (const [k, v] of new FormData(form).entries())
          if (v) p.set(k, k === 'from' || k === 'to' ? new Date(String(v)).toISOString() : String(v));
        navigate(`${location.pathname}${p.toString() ? `?${p}` : ''}`);
      }) as EventListener,
    },
    h(
      'div',
      { class: 'filter-grid' },
      field(
        tr({ fr: 'Depuis', en: 'From' }),
        input('from', { type: 'datetime-local', value: local(q.get('from')) }),
      ),
      field(
        tr({ fr: 'Jusqu’à', en: 'To' }),
        input('to', { type: 'datetime-local', value: local(q.get('to')) }),
      ),
      field(
        tr({ fr: 'Action', en: 'Action' }),
        select(
          'action',
          [
            ['', tr({ fr: 'Toutes', en: 'All' })],
            ...Object.entries(ACTIONS).map(([k, v]): [string, string] => [k, `${k} (${v})`]),
          ],
          q.get('action') ?? '',
        ),
      ),
      field(
        tr({ fr: 'Auteur', en: 'Actor' }),
        select(
          'actor',
          [
            ['', tr({ fr: 'Tous', en: 'All' })],
            ...members.map((m): [string, string] => [m.user_id, m.email]),
            // Une clé = un assistant ou un outil : ce que chacun a lu, écrit ou s'est vu refuser.
            ...keys.map((k): [string, string] => [
              k.key_id,
              tr({ fr: `Clé : ${k.name}`, en: `Key: ${k.name}` }),
            ]),
          ],
          q.get('actor') ?? '',
        ),
      ),
      field(
        tr({ fr: 'Ressource', en: 'Resource' }),
        input('resource', {
          value: q.get('resource') ?? '',
          placeholder: tr({ fr: 'projet-x/spec', en: 'project-x/spec' }),
          spellcheck: 'false',
        }),
      ),
    ),
    h(
      'div',
      { class: 'row' },
      submit(tr({ fr: 'Filtrer', en: 'Filter' }), 'secondary'),
      params.toString()
        ? link(location.pathname, tr({ fr: 'Effacer les filtres', en: 'Clear filters' }), {
            class: 'btn ghost',
          })
        : null,
    ),
  );
  const active = ['from', 'to', 'action', 'actor', 'resource'].filter((k) => q.get(k)).length;
  const exportHref = `/api/cp/orgs/${o.id}/audit/export?${new URLSearchParams([...params].filter(([k]) => k === 'from' || k === 'to'))}`;
  const verify = btn(
    [icon('check'), tr({ fr: 'Vérifier l’intégrité', en: 'Verify integrity' })],
    () =>
      void get(`/api/cp/orgs/${o.id}/audit/verify`)
        .then((v) => {
          clear(slot);
          append(slot, [
            v.ok
              ? notice(
                  'ok',
                  tr({
                    fr: `Chaîne intacte : ${fmtNum(v.checked)} lignes vérifiées.`,
                    en: `Chain intact: ${fmtNum(v.checked)} entries verified.`,
                  }),
                )
              : notice(
                  'error',
                  tr({
                    fr: `Chaîne rompue à la ligne ${v.first_broken_seq}. Contactez le support.`,
                    en: `Chain broken at entry ${v.first_broken_seq}. Please contact support.`,
                  }),
                ),
          ]);
        })
        .catch((e) => {
          clear(slot);
          append(slot, [notice('error', errorText(e))]);
        }),
    'secondary',
  );
  return [
    pageHead(
      tr({ fr: 'Journal', en: 'Audit log' }),
      tr({
        fr: 'Chaque action sur l’espace, horodatée et chaînée : une ligne modifiée se verrait.',
        en: 'Every action on the workspace, timestamped and chained: any altered entry would show.',
      }),
      [
        verify,
        o.role === 'owner'
          ? h(
              'a',
              {
                class: 'btn secondary',
                href: exportHref,
                download: tr({ fr: `journal-${o.slug}.ndjson`, en: `audit-log-${o.slug}.ndjson` }),
              },
              icon('dl'),
              tr({ fr: 'Exporter', en: 'Export' }),
            )
          : null,
      ],
    ),
    slot,
    more(
      tr({ fr: 'Filtrer', en: 'Filter' }),
      active
        ? tr({
            fr: `${active} filtre${active > 1 ? 's' : ''} actif${active > 1 ? 's' : ''}`,
            en: `${active} active filter${active > 1 ? 's' : ''}`,
          })
        : tr({ fr: 'Période, action, auteur, ressource', en: 'Period, action, actor, resource' }),
      form,
      active > 0,
    ),
    card(
      null,
      r.items.length
        ? table(
            [
              { label: tr({ fr: 'Quand', en: 'When' }), cls: 'when' },
              { label: tr({ fr: 'Qui', en: 'Who' }) },
              { label: tr({ fr: 'Quoi', en: 'What' }) },
            ],
            r.items.map((x) => [
              h('time', { datetime: x.occurred_at, title: dateTime(x.occurred_at) }, relTime(x.occurred_at)),
              h('span', { class: 'who' }, actorName(x, o, members, keys, sas)),
              auditSentence(x, keys),
            ]),
            tr({ fr: 'Journal des actions', en: 'Audit log entries' }),
          )
        : empty(
            params.toString()
              ? tr({
                  fr: 'Aucune action ne correspond à ces filtres.',
                  en: 'No actions match these filters.',
                })
              : tr({ fr: 'Aucune action pour l’instant.', en: 'No actions yet.' }),
          ),
      { flush: true, cls: 'journal' },
    ),
    r.next_cursor
      ? h(
          'div',
          { class: 'row pager' },
          link(
            `${location.pathname}?${new URLSearchParams({ ...Object.fromEntries(params), cursor: r.next_cursor })}`,
            tr({ fr: 'Actions plus anciennes', en: 'Older actions' }),
            {
              class: 'btn secondary',
            },
          ),
        )
      : null,
  ];
}
