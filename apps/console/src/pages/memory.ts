// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/**
 * Mémoire : vue de contrôle de ce que les agents ont enregistré (Kerno reste headless, l'agent reste
 * la vue principale). Arborescence des sujets avec leur résumé, recherche, lecture d'un sujet (version,
 * auteur, date, contenu exact), signaux, historique et changements ligne à ligne, correction et
 * restauration avec expected_version quand la personne a le droit d'écrire. Tout passe par
 * /api/cp/orgs/:id/memory, avec les droits exacts de la personne connectée.
 */
import { ApiError, get, post, put } from '../api.ts';
import { errorText, link, navigate, notice, type Org, pushFlash, refresh, state } from '../app.ts';
import { append, type Child, clear, fmtBytes, fmtNum, h } from '../dom.ts';
import { type Pair, tr } from '../i18n.ts';
import { icon } from '../icons.ts';
import { btn, card, confirmBtn, empty, more, pageHead, submit } from '../ui.ts';
import { dateTime, relTime } from '../words.ts';

interface Ref {
  type: 'api_key' | 'user' | 'service_account' | 'system';
  id: string;
  org: string;
  name?: string;
  /** Libellé lisible fourni par le serveur (« Etienne via Claude », « @slug via Codex »), prioritaire. */
  label?: string;
}
interface Item {
  topic: string;
  version: number;
  summary: string | null;
  updated_at: string | null;
  updated_by: Ref | null;
  size_bytes: number;
  claimed: boolean;
  permissions: string[];
}
interface Ctx {
  o: Org;
  base: string;
  api: string;
  members: any[];
  keys: any[];
}

const enc = encodeURIComponent;
const topicHref = (c: Ctx, t: string, v?: number) => `${c.base}?t=${enc(t)}${v ? `&v=${v}` : ''}#sujet`;

// ------------------------------------------------------------------ auteurs et signaux

/** Qui a écrit : vous, l'e-mail d'un membre, le nom d'une clé, un compte de service, un partenaire. */
export function authorName(r: Ref | null, c: Pick<Ctx, 'o' | 'members' | 'keys'>): string {
  if (!r) return tr({ fr: 'inconnu', en: 'unknown' });
  const mine = r.org === c.o.slug;
  if (r.label && !(mine && r.type === 'user' && r.id === state.me?.user_id)) return r.label;
  let who: string;
  switch (r.type) {
    case 'user':
      who =
        mine && r.id === state.me?.user_id
          ? tr({ fr: 'vous', en: 'you' })
          : (r.name ??
            (mine ? c.members.find((m) => m.user_id === r.id)?.email : undefined) ??
            tr({ fr: 'un membre', en: 'a member' }));
      break;
    case 'api_key': {
      const n = r.name ?? (mine ? c.keys.find((k) => k.key_id === r.id)?.name : undefined);
      who = n ? tr({ fr: `clé « ${n} »`, en: `key “${n}”` }) : tr({ fr: 'une clé', en: 'a key' });
      break;
    }
    case 'service_account':
      who = r.name
        ? tr({ fr: `compte de service ${r.name}`, en: `service account ${r.name}` })
        : tr({ fr: 'un compte de service', en: 'a service account' });
      break;
    default:
      who = 'Kerno';
  }
  return mine ? who : `${who} (${r.org})`;
}

/** Phrase d'un signal (memory_history), dans la langue de la console ; null : code inconnu. */
function flagText(code: string, x: any, c: Ctx): string | null {
  switch (code) {
    case 'claimed': {
      const who = authorName(x.claim?.holder ?? null, c);
      const until = x.claim ? dateTime(x.claim.expires_at) : '?';
      return tr({
        fr: `En cours d’édition : réservé par ${who} jusqu’au ${until}.`,
        en: `Being edited: claimed by ${who} until ${until}.`,
      });
    }
    case 'log_newer_than_state': {
      const n = x.log?.entries_since_last_write ?? 0;
      return tr({
        fr: `${n} entrée(s) du journal sont plus récentes que l’état : il est peut-être en retard.`,
        en: `${n} log entr(ies) are newer than the state: it may be out of date.`,
      });
    }
    case 'stale': {
      const since = x.updated_at ? dateTime(x.updated_at) : '?';
      return tr({
        fr: `Pas modifié depuis le ${since} : peut-être obsolète.`,
        en: `Not updated since ${since}: it may be obsolete.`,
      });
    }
    case 'expires_soon': {
      const at = x.expires_at ? dateTime(x.expires_at) : '?';
      return tr({ fr: `Expire le ${at}.`, en: `Expires on ${at}.` });
    }
    case 'concurrent_writers':
      return tr({
        fr: 'Plusieurs auteurs ont modifié ce sujet en moins de 24 heures : vérifiez qu’aucun changement ne s’est perdu.',
        en: 'Several writers changed this topic within 24 hours: check that no change was lost.',
      });
    case 'history_truncated': {
      const d = x.retention_days ?? '?';
      return tr({
        fr: `Les versions plus anciennes ne sont plus conservées (rétention : ${d} jours).`,
        en: `Older versions are no longer retained (retention: ${d} days).`,
      });
    }
    case 'no_state':
      return tr({
        fr: 'Ce sujet n’a pas d’état courant, seulement des entrées de journal.',
        en: 'This topic has no current state, only log entries.',
      });
    case 'history_unavailable':
      return tr({
        fr: 'Les versions précédentes ne sont pas disponibles sur ce serveur.',
        en: 'Earlier versions are not available on this server.',
      });
    default:
      return null;
  }
}
const FLAG_SHORT: Record<string, Pair<string>> = {
  claimed: { fr: 'réservé', en: 'claimed' },
  log_newer_than_state: { fr: 'journal plus récent', en: 'newer log' },
  stale: { fr: 'peut-être obsolète', en: 'maybe stale' },
  expires_soon: { fr: 'expire bientôt', en: 'expires soon' },
  concurrent_writers: { fr: 'écritures concurrentes', en: 'concurrent writers' },
};

const claimedText = () =>
  tr({
    fr: 'Un agent a réservé ce sujet pour le modifier : rien n’a été écrit. Réessayez quand la réservation sera terminée.',
    en: 'An agent has claimed this topic to edit it: nothing was written. Try again once the claim has ended.',
  });

// ------------------------------------------------------------------ arborescence

interface Node {
  name: string;
  path: string;
  dirs: Map<string, Node>;
  items: Item[];
}
const count = (n: Node): number => n.items.length + [...n.dirs.values()].reduce((s, d) => s + count(d), 0);

function buildTree(items: Item[], strip = '') {
  const root: Node = { name: '', path: '', dirs: new Map(), items: [] };
  for (const it of items) {
    const parts = it.topic.slice(strip.length).split('/');
    let n = root;
    for (const seg of parts.slice(0, -1)) {
      let d = n.dirs.get(seg);
      if (!d) {
        d = { name: seg, path: n.path ? `${n.path}/${seg}` : seg, dirs: new Map(), items: [] };
        n.dirs.set(seg, d);
      }
      n = d;
    }
    n.items.push(it);
  }
  return root;
}

function topicRow(c: Ctx, it: Item, label: string, selected: string | null) {
  const cur = it.topic === selected;
  return h(
    'li',
    { class: cur ? 'mem-leaf cur' : 'mem-leaf' },
    link(
      topicHref(c, it.topic),
      h('span', { class: 'mem-name' }, label),
      cur ? { 'aria-current': 'true' } : {},
    ),
    h('span', { class: 'tag' }, `v${it.version}`),
    h(
      'p',
      { class: 'meta' },
      it.summary ? h('span', { class: 'mem-sum' }, it.summary) : null,
      h(
        'span',
        { class: 'mem-when' },
        it.updated_at ? relTime(it.updated_at) : '',
        it.claimed ? h('span', { class: 'tag warn' }, tr(FLAG_SHORT.claimed!)) : null,
      ),
    ),
  );
}

function treeList(c: Ctx, n: Node, selected: string | null, open: boolean, strip: string): HTMLElement {
  const dirs = [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name));
  const items = [...n.items].sort((a, b) => a.topic.localeCompare(b.topic));
  return h(
    'ul',
    { class: 'mem-tree' },
    dirs.map((d) => {
      const inside = !!selected && selected.slice(strip.length).startsWith(`${d.path}/`);
      return h(
        'li',
        {},
        h(
          'details',
          { class: 'mem-dir', open: open || inside },
          h(
            'summary',
            {},
            icon('folder'),
            h('span', { class: 'mem-name' }, d.name),
            h('span', { class: 'mem-count' }, fmtNum(count(d))),
          ),
          treeList(c, d, selected, false, strip),
        ),
      );
    }),
    items.map((it) => topicRow(c, it, it.topic.slice(strip.length).split('/').pop()!, selected)),
  );
}

async function listAll(c: Ctx, prefix: string) {
  const items: Item[] = [];
  let shared: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const r: any = await get(
      `${c.api}/topics?prefix=${enc(prefix)}&limit=500${cursor ? `&cursor=${enc(cursor)}` : ''}`,
    );
    items.push(...r.items);
    if (r.shared_with_me) shared = r.shared_with_me;
    cursor = r.next_cursor;
    if (!cursor) break;
  }
  return { items, shared, more: !!cursor };
}

function treeCard(c: Ctx, title: string, items: Item[], selected: string | null, strip = '', id?: string) {
  const root = buildTree(items, strip);
  return card(
    title,
    items.length
      ? treeList(c, root, selected, items.length <= 40, strip)
      : empty(
          strip
            ? tr({ fr: 'Rien de lisible dans ce partage.', en: 'Nothing readable in this share.' })
            : tr({
                fr: 'Aucun sujet pour l’instant. Vos agents en créent dès qu’ils enregistrent une décision ou un état.',
                en: 'No topics yet. Your agents create them as soon as they save a decision or a status.',
              }),
        ),
    {
      flush: true,
      cls: 'mem-list',
      ...(id ? { id } : {}),
      actions: h(
        'span',
        { class: 'st' },
        tr({
          fr: `${fmtNum(items.length)} sujet${items.length > 1 ? 's' : ''}`,
          en: `${fmtNum(items.length)} topic${items.length > 1 ? 's' : ''}`,
        }),
      ),
    },
  );
}

// ------------------------------------------------------------------ changements

function diffView(d: any): HTMLElement {
  const lines = String(d.unified ?? '')
    .split('\n')
    .filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const body = lines
    .filter((l) => !l.startsWith('--- ') && !l.startsWith('+++ '))
    .map((l) =>
      h(
        'span',
        {
          class: l.startsWith('@@')
            ? 'dl hunk'
            : l.startsWith('+')
              ? 'dl add'
              : l.startsWith('-')
                ? 'dl del'
                : 'dl',
        },
        l || ' ',
      ),
    );
  return h(
    'div',
    { class: 'mem-diff' },
    h(
      'p',
      { class: 'meta' },
      d.identical
        ? tr({ fr: 'Contenus identiques.', en: 'Identical content.' })
        : tr({
            fr: `v${d.from_version} → v${d.to_version} : ${fmtNum(d.added_lines)} ligne(s) ajoutée(s) (+), ${fmtNum(d.removed_lines)} retirée(s) (−).`,
            en: `v${d.from_version} → v${d.to_version}: ${fmtNum(d.added_lines)} line(s) added (+), ${fmtNum(d.removed_lines)} removed (−).`,
          }),
      d.truncated ? tr({ fr: ' Différence tronquée.', en: ' Diff truncated.' }) : null,
    ),
    body.length
      ? h(
          'pre',
          {
            class: 'code mem-pre',
            tabindex: '0',
            'aria-label': tr({ fr: 'Changements ligne à ligne', en: 'Line-by-line changes' }),
          },
          body,
        )
      : null,
  );
}

// ------------------------------------------------------------------ sujet

async function topicCard(c: Ctx, topic: string, version: number | null): Promise<Child> {
  let r: any;
  let hist: any = null;
  try {
    [r, hist] = await Promise.all([
      get(`${c.api}/topic?path=${enc(topic)}${version ? `&version=${version}` : ''}&limit=50`),
      get(`${c.api}/history?path=${enc(topic)}&limit=20`).catch((e) => ({ error: e })),
    ]);
  } catch (e) {
    return card(
      topic,
      notice(
        'error',
        e instanceof ApiError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')
          ? tr({
              fr: 'Ce sujet n’existe pas, n’est plus conservé, ou vous n’avez pas le droit de le lire.',
              en: 'This topic does not exist, is no longer retained, or you are not allowed to read it.',
            })
          : errorText(e),
      ),
      { id: 'sujet', cls: 'mem-topic' },
    );
  }
  const old = r.current_version !== undefined && r.current_version !== r.version;
  const current = old ? r.current_version : r.version;
  const canWrite = (r.permissions as string[]).includes('write');
  const flags: any[] = hist && !hist.error ? hist.flags : [];
  const slot = h('div');

  const facts = h(
    'dl',
    { class: 'facts' },
    h('dt', {}, tr({ fr: 'Version', en: 'Version' })),
    h(
      'dd',
      {},
      `v${r.version}`,
      old ? tr({ fr: ` (actuelle : v${current})`, en: ` (current: v${current})` }) : null,
    ),
    h('dt', {}, tr({ fr: 'Auteur', en: 'Author' })),
    h('dd', {}, authorName(r.updated_by, c)),
    h('dt', {}, tr({ fr: 'Modifié', en: 'Changed' })),
    h(
      'dd',
      {},
      r.updated_at
        ? h('time', { datetime: r.updated_at }, dateTime(r.updated_at))
        : tr({ fr: 'inconnu', en: 'unknown' }),
    ),
    h('dt', {}, tr({ fr: 'Taille', en: 'Size' })),
    h('dd', {}, `${fmtBytes(r.size_bytes ?? 0)} · ${r.content_type ?? tr({ fr: 'inconnu', en: 'unknown' })}`),
    r.expires_at ? h('dt', {}, tr({ fr: 'Expire', en: 'Expires' })) : null,
    r.expires_at ? h('dd', {}, dateTime(r.expires_at)) : null,
    h('dt', {}, tr({ fr: 'Vos droits', en: 'Your rights' })),
    h(
      'dd',
      {},
      canWrite
        ? tr({ fr: 'lecture et modification', en: 'read and write' })
        : tr({ fr: 'lecture seule', en: 'read only' }),
    ),
  );

  const flagList = flags.length
    ? h(
        'ul',
        {
          class: 'mem-flags',
          'aria-label': tr({ fr: 'Signaux', en: 'Signals' }),
        },
        flags.map((f) => {
          return h('li', {}, icon('flag'), flagText(f.code, { ...hist, claim: r.claim }, c) ?? f.message);
        }),
      )
    : null;

  const content = h(
    'pre',
    {
      class: 'code mem-pre',
      tabindex: '0',
      'aria-label': tr({ fr: `Contenu de la v${r.version}`, en: `Content of v${r.version}` }),
    },
    r.content ?? '',
  );
  const contentBox = h('div', { class: 'mem-content' }, content);

  let actionsRow: HTMLElement | null = null;
  /** Correction en place : nouvelle version, refusée si quelqu'un a écrit depuis la version affichée. */
  const edit = () => {
    const ta = h('textarea', {
      name: 'content',
      rows: '16',
      spellcheck: 'false',
      class: 'mem-edit',
      'aria-describedby': 'mem-edit-hint',
    }) as HTMLTextAreaElement;
    ta.value = r.content ?? '';
    const err = h('div');
    const form: HTMLFormElement = h(
      'form',
      {
        onsubmit: (async (e: Event) => {
          e.preventDefault();
          clear(err);
          try {
            const w = await put(`${c.api}/topic`, {
              path: topic,
              content: ta.value,
              content_type: r.content_type ?? 'text/markdown',
              expected_version: r.version,
            });
            pushFlash(notice('ok', tr({ fr: `Enregistré : v${w.version}.`, en: `Saved: v${w.version}.` })));
            await refresh();
          } catch (x) {
            append(err, [
              notice(
                'error',
                x instanceof ApiError && x.code === 'CLAIMED'
                  ? claimedText()
                  : x instanceof ApiError && x.code === 'VERSION_CONFLICT'
                    ? tr({
                        fr: `Quelqu’un a enregistré la v${x.details.current_version ?? '?'} entre-temps. Rien n’a été écrasé : rechargez pour voir ses changements, puis refaites les vôtres.`,
                        en: `Someone saved v${x.details.current_version ?? '?'} in the meantime. Nothing was overwritten: reload to see their changes, then redo yours.`,
                      })
                    : errorText(x),
              ),
            ]);
          }
        }) as EventListener,
      },
      h(
        'label',
        { class: 'label', for: 'mem-edit' },
        tr({ fr: `Contenu (à partir de la v${r.version})`, en: `Content (from v${r.version})` }),
      ),
      ta,
      h(
        'p',
        { class: 'hint', id: 'mem-edit-hint' },
        tr({
          fr: `Enregistré comme nouvelle version, seulement si personne n’a écrit depuis la v${r.version}. Les versions précédentes restent consultables.`,
          en: `Saved as a new version, only if nobody has written since v${r.version}. Earlier versions remain available.`,
        }),
      ),
      err,
      h(
        'div',
        { class: 'row' },
        submit(tr({ fr: 'Enregistrer', en: 'Save' })),
        btn(tr({ fr: 'Annuler', en: 'Cancel' }), () => void refresh(), 'ghost'),
      ),
    );
    ta.id = 'mem-edit';
    actionsRow?.remove();
    clear(contentBox);
    append(contentBox, [form]);
    ta.focus();
  };

  const restore = (v: number) =>
    post(`${c.api}/restore`, { path: topic, version: v, expected_version: current })
      .then((w) => {
        pushFlash(
          notice(
            'ok',
            tr({
              fr: `v${v} restaurée : elle devient la v${w.version}.`,
              en: `v${v} restored: it is now v${w.version}.`,
            }),
          ),
        );
        navigate(topicHref(c, topic));
      })
      .catch((x) => {
        clear(slot);
        append(slot, [
          notice(
            'error',
            x instanceof ApiError && x.code === 'CLAIMED'
              ? claimedText()
              : x instanceof ApiError && x.code === 'VERSION_CONFLICT'
                ? tr({
                    fr: 'Le sujet a changé entre-temps : rechargez la page avant de restaurer.',
                    en: 'The topic changed in the meantime: reload the page before restoring.',
                  })
                : errorText(x),
          ),
        ]);
      });

  const actions: Child[] = [];
  if (old) {
    actions.push(
      link(topicHref(c, topic), tr({ fr: 'Version actuelle', en: 'Current version' }), {
        class: 'btn secondary sm',
      }),
    );
    if (canWrite)
      actions.push(
        confirmBtn(
          tr({ fr: `Restaurer la v${r.version}`, en: `Restore v${r.version}` }),
          tr({
            fr: `Remplacer la v${current} par ce contenu ?`,
            en: `Replace v${current} with this content?`,
          }),
          () => restore(r.version),
          { kind: 'secondary', sm: true, yes: tr({ fr: 'Restaurer', en: 'Restore' }) },
        ),
      );
  } else if (canWrite && r.exists)
    actions.push(btn(tr({ fr: 'Modifier', en: 'Edit' }), edit, 'secondary', { class: 'sm' }));

  actionsRow = actions.length ? h('div', { class: 'row mem-actions' }, actions) : null;

  // Historique des versions : voir, comparer à la précédente, restaurer.
  const diffSlot = h('div', { class: 'mem-diff-slot' });
  const showDiff = async (from: number, to: number, opener: HTMLElement) => {
    clear(diffSlot);
    try {
      const d = await get(`${c.api}/diff?path=${enc(topic)}&from_version=${from}&to_version=${to}`);
      append(diffSlot, [
        h('h3', { tabindex: '-1', id: 'mem-diff-h' }, tr({ fr: 'Changements', en: 'Changes' })),
        diffView(d),
        btn(
          tr({ fr: 'Masquer les changements', en: 'Hide changes' }),
          () => {
            clear(diffSlot);
            opener.focus();
          },
          'ghost',
          { class: 'sm' },
        ),
      ]);
      diffSlot.querySelector<HTMLElement>('#mem-diff-h')?.focus();
    } catch (e) {
      append(diffSlot, [notice('error', errorText(e))]);
    }
  };
  const revRow = (x: any) => {
    const cmp: HTMLElement = btn(
      tr({ fr: 'Changements', en: 'Changes' }),
      () => void showDiff(x.previous_version, x.version, cmp),
      'ghost',
      {
        class: 'sm',
        'aria-label': tr({
          fr: `Changements de la v${x.version}`,
          en: `Changes in v${x.version}`,
        }),
      },
    );
    return h(
      'li',
      {},
      h(
        'div',
        {},
        h(
          'p',
          {},
          x.version === r.version
            ? h('b', {}, `v${x.version}`)
            : link(topicHref(c, topic, x.current ? undefined : x.version), `v${x.version}`),
          x.current ? h('span', { class: 'tag' }, tr({ fr: 'actuelle', en: 'current' })) : null,
        ),
        h(
          'p',
          { class: 'meta' },
          authorName(x.written_by, c),
          ' · ',
          h('time', { datetime: x.written_at, title: dateTime(x.written_at) }, relTime(x.written_at)),
          x.size_bytes !== null ? ` · ${fmtBytes(x.size_bytes)}` : null,
        ),
      ),
      h(
        'div',
        { class: 'end' },
        cmp,
        canWrite && !x.current
          ? confirmBtn(
              tr({ fr: 'Restaurer', en: 'Restore' }),
              tr({ fr: `Restaurer la v${x.version} ?`, en: `Restore v${x.version}?` }),
              () => restore(x.version),
              { kind: 'ghost', sm: true, yes: tr({ fr: 'Restaurer', en: 'Restore' }) },
            )
          : null,
      ),
    );
  };
  const revisions: any[] = hist && !hist.error ? hist.revisions : [];
  const revList = h('ul', { class: 'list mem-revs' }, revisions.map(revRow));
  let nextBefore: number | null = hist && !hist.error ? hist.next_before_version : null;
  const olderBtn: HTMLElement = btn(
    tr({ fr: 'Versions plus anciennes', en: 'Older versions' }),
    async () => {
      if (!nextBefore) return;
      try {
        const more2: any = await get(
          `${c.api}/history?path=${enc(topic)}&limit=20&before_version=${nextBefore}`,
        );
        append(revList, more2.revisions.map(revRow));
        nextBefore = more2.next_before_version;
        if (!nextBefore) olderBtn.remove();
      } catch (e) {
        append(slot, [notice('error', errorText(e))]);
      }
    },
    'secondary',
    { class: 'sm' },
  );

  const log = (r.history as any[]).filter((e) => e.kind === 'append');

  return card(
    null,
    [
      h(
        'div',
        { class: 'card-h mem-topic-h' },
        h('h2', { tabindex: '-1' }, h('code', {}, topic)),
        h(
          'span',
          { class: 'row' },
          flags
            .filter((f) => FLAG_SHORT[f.code])
            .map((f) => h('span', { class: 'tag warn' }, tr(FLAG_SHORT[f.code]!))),
        ),
      ),
      h(
        'div',
        { class: 'card-b' },
        old
          ? notice(
              'info',
              tr({
                fr: `Vous regardez la v${r.version}, une version antérieure. La version actuelle est la v${current}.`,
                en: `You are viewing v${r.version}, an earlier version. The current version is v${current}.`,
              }),
            )
          : null,
        facts,
        flagList,
        slot,
        actionsRow,
        r.exists || old
          ? contentBox
          : notice('info', tr({ fr: 'Aucun état courant.', en: 'No current state.' })),
        h('h3', { class: 'mem-h3' }, tr({ fr: 'Historique', en: 'History' })),
        hist?.error
          ? notice('error', errorText(hist.error))
          : revisions.length
            ? revList
            : h('p', { class: 'meta' }, tr({ fr: 'Aucune version conservée.', en: 'No retained versions.' })),
        nextBefore ? h('div', { class: 'row' }, olderBtn) : null,
        diffSlot,
        log.length
          ? more(
              tr({ fr: 'Journal', en: 'Log' }),
              tr({
                fr: `${fmtNum(log.length)} entrée(s) récente(s) ajoutée(s) au sujet`,
                en: `${fmtNum(log.length)} recent entr(ies) appended to the topic`,
              }),
              h(
                'ul',
                { class: 'list mem-log' },
                log.map((e) =>
                  h(
                    'li',
                    {},
                    h(
                      'div',
                      {},
                      h(
                        'p',
                        { class: 'meta' },
                        authorName(e.by, c),
                        ' · ',
                        h('time', { datetime: e.at, title: dateTime(e.at) }, relTime(e.at)),
                      ),
                      h('p', { class: 'mem-entry' }, e.data ?? ''),
                    ),
                  ),
                ),
              ),
            )
          : null,
      ),
    ],
    { id: 'sujet', cls: 'mem-topic', flush: true },
  );
}

// ------------------------------------------------------------------ recherche

async function searchCard(c: Ctx, q: string, shared: any[], selected: string | null): Promise<Child> {
  const prefixes = ['*', ...shared.map((s) => `@${s.org}/*`)];
  const all = await Promise.all(
    prefixes.map((p) =>
      get<any>(`${c.api}/search?q=${enc(q)}&prefix=${enc(p)}&limit=20`)
        .then((r) => r.results as any[])
        .catch(() => []),
    ),
  );
  const results = all.flat().sort((a, b) => b.score - a.score);
  return card(
    tr({ fr: `Résultats pour « ${q} »`, en: `Results for “${q}”` }),
    results.length
      ? h(
          'ul',
          { class: 'list mem-results' },
          results.map((x) =>
            h(
              'li',
              { class: x.topic === selected ? 'cur' : undefined },
              h(
                'div',
                {},
                h(
                  'p',
                  {},
                  link(
                    topicHref(c, x.topic),
                    h('code', {}, x.topic),
                    x.topic === selected ? { 'aria-current': 'true' } : {},
                  ),
                  h('span', { class: 'tag' }, `v${x.version}`),
                ),
                x.snippet || x.summary ? h('p', { class: 'meta' }, x.snippet ?? x.summary) : null,
              ),
              h(
                'span',
                { class: 'st' },
                h('time', { datetime: x.updated_at, title: dateTime(x.updated_at) }, relTime(x.updated_at)),
              ),
            ),
          ),
        )
      : empty(tr({ fr: 'Aucun sujet ne correspond.', en: 'No topic matches.' })),
    {
      flush: true,
      actions: link(c.base, tr({ fr: 'Effacer la recherche', en: 'Clear search' }), {
        class: 'btn ghost sm',
      }),
    },
  );
}

// ------------------------------------------------------------------ page

export async function memoryPage(o: Org): Promise<Child[]> {
  const qs = new URLSearchParams(location.search);
  const selected = qs.get('t');
  const vParam = Number(qs.get('v') ?? '');
  const version = Number.isInteger(vParam) && vParam > 0 ? vParam : null;
  const q = (qs.get('q') ?? '').trim();
  const c: Ctx = {
    o,
    base: `/orgs/${o.slug}/memory`,
    api: `/api/cp/orgs/${o.id}/memory`,
    members: [],
    keys: [],
  };
  const [own, members, keys] = await Promise.all([
    listAll(c, '*'),
    get<any[]>(`/api/cp/orgs/${o.id}/members`).catch(() => []),
    get<any[]>(`/api/cp/orgs/${o.id}/api-keys`).catch(() => []),
  ]);
  c.members = members;
  c.keys = keys;
  const shared = (own.shared as any[]) ?? [];
  const [sharedLists, detail, found] = await Promise.all([
    Promise.all(
      shared.map((s) =>
        listAll(c, `@${s.org}/*`)
          .then((l) => ({ org: s.org, items: l.items }))
          .catch(() => ({ org: s.org, items: [] as Item[] })),
      ),
    ),
    selected ? topicCard(c, selected, version) : Promise.resolve(null),
    q ? searchCard(c, q, shared, selected) : Promise.resolve(null),
  ]);

  const search: HTMLFormElement = h(
    'form',
    {
      class: 'inline-form mem-search',
      role: 'search',
      onsubmit: ((e: Event) => {
        e.preventDefault();
        const v = (search.querySelector('input') as HTMLInputElement).value.trim();
        navigate(v ? `${c.base}?q=${enc(v)}` : c.base);
      }) as EventListener,
    },
    h(
      'div',
      { class: 'field' },
      h('label', { for: 'mem-q' }, tr({ fr: 'Rechercher dans la mémoire', en: 'Search memory' })),
      h('input', {
        id: 'mem-q',
        name: 'q',
        type: 'search',
        value: q,
        spellcheck: 'false',
        placeholder: tr({ fr: 'décision, client, version…', en: 'decision, customer, release…' }),
      }),
    ),
    submit(tr({ fr: 'Rechercher', en: 'Search' }), 'secondary'),
  );

  const left: Child[] = [
    found,
    treeCard(c, tr({ fr: 'Sujets de l’espace', en: 'Workspace topics' }), own.items, selected),
    own.more
      ? notice(
          'info',
          tr({
            fr: 'Liste limitée aux 10 000 premiers sujets : utilisez la recherche pour les autres.',
            en: 'List limited to the first 10,000 topics: use search for the others.',
          }),
        )
      : null,
    sharedLists.map((s) =>
      treeCard(
        c,
        tr({ fr: `Partagé par ${s.org}`, en: `Shared by ${s.org}` }),
        s.items,
        selected,
        `@${s.org}/`,
      ),
    ),
  ];
  const right: Child =
    detail ??
    card(
      null,
      empty(
        tr({
          fr: 'Choisissez un sujet pour voir son contenu exact, son auteur, ses versions et ce qui a changé.',
          en: 'Pick a topic to see its exact content, author, versions and what changed.',
        }),
      ),
      { cls: 'mem-topic', id: 'sujet' },
    );

  return [
    pageHead(
      tr({ fr: 'Mémoire', en: 'Memory' }),
      tr({
        fr: 'Ce que vos agents ont enregistré dans Kerno, avec vos droits : vérifiez, comparez, corrigez.',
        en: 'What your agents saved in Kerno, with your rights: check, compare, correct.',
      }),
    ),
    search,
    h(
      'div',
      { class: 'mem-grid' },
      h('div', { class: 'mem-col' }, left),
      h('div', { class: 'mem-col' }, right),
    ),
    h(
      'p',
      { class: 'hint mem-foot' },
      tr({
        fr: `Kerno · ${fmtNum(own.items.length + sharedLists.reduce((s, x) => s + x.items.length, 0))} sujets · lu ${relTime(new Date())}`,
        en: `Kerno · ${fmtNum(own.items.length + sharedLists.reduce((s, x) => s + x.items.length, 0))} topics · read ${relTime(new Date())}`,
      }),
    ),
  ];
}
