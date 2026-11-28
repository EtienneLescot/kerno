/** Composants de la console : en-têtes, boutons, champs, segments, interrupteurs, cartes, tableaux,
 *  panneau latéral, onglets, copie. Accessibles au clavier et aux lecteurs d'écran, sans style en ligne. */
import { announce } from './app.ts';
import { append, type Child, clear, h } from './dom.ts';
import { tr } from './i18n.ts';
import { type IconName, icon } from './icons.ts';

let uid = 0;
export const uidOf = (p = 'u') => `${p}-${++uid}`;

export function pageHead(title: string, sub?: Child, actions: Child[] = []) {
  return h(
    'div',
    { class: 'head' },
    h('div', {}, h('h1', { tabindex: '-1' }, title), sub ? h('p', { class: 'sub' }, sub) : null),
    actions.filter(Boolean).length ? h('div', { class: 'actions' }, actions) : null,
  );
}

export type BtnKind = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-ghost' | 'link';
type Attrs = Record<string, string | boolean | undefined>;

export function btn(
  label: Child,
  onclick: (e: MouseEvent) => void,
  kind: BtnKind = 'secondary',
  attrs: Attrs = {},
) {
  return h(
    'button',
    {
      type: 'button',
      ...attrs,
      class: `btn ${kind} ${attrs.class ?? ''}`.trim(),
      onclick: onclick as EventListener,
    },
    label,
  );
}
export const submit = (label: Child, kind: BtnKind = 'primary') =>
  h('button', { type: 'submit', class: `btn ${kind}` }, label);
export function iconBtn(name: IconName, label: string, onclick: (e: MouseEvent) => void, attrs: Attrs = {}) {
  return h(
    'button',
    {
      type: 'button',
      class: 'btn icon',
      'aria-label': label,
      title: label,
      ...attrs,
      onclick: onclick as EventListener,
    },
    icon(name),
  );
}

// ------------------------------------------------------------------ champs

export const input = (name: string, attrs: Attrs = {}) => h('input', { name, type: 'text', ...attrs });

export function select(name: string, options: [string, string][], value?: string, attrs: Attrs = {}) {
  return h(
    'select',
    { name, ...attrs },
    options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)),
  );
}

export function field(label: string, control: HTMLElement, hint?: Child) {
  const target = control.matches('input, select, textarea')
    ? control
    : control.querySelector('input, select, textarea');
  const cid = target?.id || uidOf('f');
  if (target) target.id = cid;
  const hid = hint ? uidOf('h') : undefined;
  if (hid) target?.setAttribute('aria-describedby', hid);
  return h(
    'div',
    { class: 'field' },
    h('label', { for: cid }, label),
    control,
    hint ? h('span', { class: 'hint', id: hid }, hint) : null,
  );
}

/** Groupe de contrôles (segments, choix, cases) nommé par un libellé visible. */
export function group(label: string, control: HTMLElement, hint?: Child) {
  const lid = uidOf('l');
  control.setAttribute('aria-labelledby', lid);
  const hid = hint ? uidOf('h') : undefined;
  if (hid) control.setAttribute('aria-describedby', hid);
  return h(
    'div',
    { class: 'field' },
    h('span', { class: 'label', id: lid }, label),
    control,
    hint ? h('span', { class: 'hint', id: hid }, hint) : null,
  );
}

export function segmented(
  name: string,
  options: [string, string][],
  value: string,
  onchange?: (v: string) => void,
) {
  return h(
    'div',
    { class: 'seg', role: 'radiogroup' },
    options.map(([v, l]) =>
      h(
        'label',
        {},
        h('input', { type: 'radio', name, value: v, checked: v === value, onchange: () => onchange?.(v) }),
        h('span', {}, l),
      ),
    ),
  );
}

export interface ChoiceOpt {
  value: string;
  label: string;
  desc?: string;
}
export function choices(name: string, opts: ChoiceOpt[], value: string, onchange?: (v: string) => void) {
  return h(
    'div',
    { class: 'choices', role: 'radiogroup' },
    opts.map((o) => {
      const t = uidOf('c');
      const d = uidOf('d');
      return h(
        'label',
        { class: 'choice' },
        h('input', {
          type: 'radio',
          name,
          value: o.value,
          checked: o.value === value,
          'aria-labelledby': t,
          'aria-describedby': o.desc ? d : undefined,
          onchange: () => onchange?.(o.value),
        }),
        h('span', {}, h('b', { id: t }, o.label), o.desc ? h('span', { class: 'd', id: d }, o.desc) : null),
      );
    }),
  );
}

export function switchRow(
  name: string,
  checked: boolean,
  label: string,
  desc?: string,
  onchange?: (v: boolean) => void,
) {
  const t = uidOf('s');
  const d = uidOf('d');
  return h(
    'label',
    { class: 'switch' },
    h('input', {
      type: 'checkbox',
      role: 'switch',
      name,
      checked,
      'aria-labelledby': t,
      'aria-describedby': desc ? d : undefined,
      onchange: ((e: Event) => onchange?.((e.target as HTMLInputElement).checked)) as EventListener,
    }),
    h('span', { class: 'sw', 'aria-hidden': 'true' }),
    h('span', {}, h('b', { id: t }, label), desc ? h('span', { class: 'd', id: d }, desc) : null),
  );
}

export function checks(prefix: string, opts: [string, string][], checked: string[], onchange?: () => void) {
  return h(
    'div',
    { class: 'checks', role: 'group' },
    opts.map(([v, l]) =>
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          name: `${prefix}${v}`,
          value: v,
          checked: checked.includes(v),
          onchange,
        }),
        l,
      ),
    ),
  );
}
export const checked = (root: ParentNode, prefix: string) =>
  [...root.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][name^="${prefix}"]`)]
    .filter((x) => x.checked)
    .map((x) => x.value);
export const radio = (root: ParentNode, name: string) =>
  root.querySelector<HTMLInputElement>(`input[type="radio"][name="${name}"]:checked`)?.value ?? '';
export const val = (root: ParentNode, name: string) =>
  (root.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement | null)?.value.trim() ?? '';
export const isOn = (root: ParentNode, name: string) =>
  (root.querySelector(`input[name="${name}"]`) as HTMLInputElement | null)?.checked ?? false;

/** Options repliées (élément details natif). */
export function more(title: string, desc: string, body: Child, open = false) {
  return h(
    'details',
    { class: 'more', open },
    h('summary', {}, icon('chev'), h('span', {}, h('b', {}, title), h('span', { class: 'd' }, desc))),
    h('div', { class: 'more-b' }, body),
  );
}

// ------------------------------------------------------------------ cartes, listes, tableaux

export function card(
  title: string | null,
  body: Child,
  o: { actions?: Child; cls?: string; id?: string; flush?: boolean } = {},
) {
  return h(
    'section',
    { class: `card ${o.cls ?? ''}`.trim(), id: o.id },
    title ? h('div', { class: 'card-h' }, h('h2', {}, title), o.actions ?? null) : null,
    o.flush ? body : h('div', { class: 'card-b' }, body),
  );
}

export const empty = (text: Child, action?: Child) =>
  h('div', { class: 'empty' }, h('p', {}, text), action ?? null);

export interface Col {
  label: string;
  cls?: string;
  sr?: boolean;
}
export function table(cols: Col[], rows: Child[][], caption: string) {
  const wrap = h(
    'div',
    { class: 'table-wrap', 'data-label': caption },
    h(
      'table',
      { class: 'table' },
      h('caption', { class: 'sr-only' }, caption),
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          cols.map((c) =>
            h(
              'th',
              { scope: 'col', class: c.cls },
              c.sr ? h('span', { class: 'sr-only' }, c.label) : c.label,
            ),
          ),
        ),
      ),
      h(
        'tbody',
        {},
        rows.map((r) =>
          h(
            'tr',
            {},
            r.map((cell, i) => h('td', { class: cols[i]?.cls }, cell)),
          ),
        ),
      ),
    ),
  );
  return wrap;
}

/** Les tableaux qui débordent deviennent défilables au clavier (WCAG 2.1.1) ; les autres restent hors tabulation. */
export function checkOverflow() {
  for (const w of document.querySelectorAll<HTMLElement>('.table-wrap')) {
    if (w.scrollWidth > w.clientWidth + 1) {
      w.tabIndex = 0;
      w.setAttribute('role', 'region');
      w.setAttribute(
        'aria-label',
        tr({ fr: `Tableau : ${w.dataset.label ?? ''}`, en: `Table: ${w.dataset.label ?? ''}` }),
      );
    } else {
      w.removeAttribute('tabindex');
      w.removeAttribute('role');
      w.removeAttribute('aria-label');
    }
  }
}
let resizeTimer = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(checkOverflow, 150);
});
void document.fonts?.ready.then(checkOverflow);

/** Bouton à confirmer sur place (actions destructrices). */
export function confirmBtn(
  label: string,
  question: string,
  run: () => unknown,
  o: { kind?: BtnKind; yes?: string; sm?: boolean } = {},
) {
  const wrap = h('span', { class: 'row' });
  const sm = o.sm ? 'sm' : undefined;
  const start = btn(
    label,
    () => {
      clear(wrap);
      const yes = btn(o.yes ?? tr({ fr: 'Confirmer', en: 'Confirm' }), () => void run(), 'danger', {
        class: sm,
      });
      append(wrap, [
        h('span', {}, question),
        yes,
        btn(
          tr({ fr: 'Annuler', en: 'Cancel' }),
          () => {
            clear(wrap);
            append(wrap, [start]);
            start.focus();
          },
          'ghost',
          { class: sm },
        ),
      ]);
      yes.focus();
    },
    o.kind ?? 'danger-ghost',
    { class: sm },
  );
  append(wrap, [start]);
  return wrap;
}

export function copyBtn(
  text: () => string,
  label = tr({ fr: 'Copier', en: 'Copy' }),
  done = tr({ fr: 'Copié', en: 'Copied' }),
) {
  const lab = h('span', {}, label);
  let timer = 0;
  return h(
    'button',
    {
      type: 'button',
      class: 'btn secondary',
      onclick: (async () => {
        try {
          await navigator.clipboard.writeText(text());
          lab.textContent = done;
          announce(done);
          clearTimeout(timer);
          timer = window.setTimeout(() => {
            lab.textContent = label;
          }, 2000);
        } catch {
          announce(
            tr({
              fr: 'Copie impossible : sélectionnez le texte puis copiez-le.',
              en: 'Copy failed: select the text and copy it manually.',
            }),
          );
        }
      }) as EventListener,
    },
    icon('copy'),
    lab,
  );
}

// ------------------------------------------------------------------ panneau latéral

export interface Sheet {
  el: HTMLElement;
  open: (title: string, sub: string | null, body: Child, from?: HTMLElement | null) => void;
  close: () => void;
}

/** Zone principale + panneau latéral (formulaire ou détail), à côté sur grand écran, au-dessus sinon. */
export function withSheet(...main: Child[]): Sheet {
  const box = h('div', { class: 'with-sheet' }, h('div', { class: 'col' }, main));
  let cur: HTMLElement | null = null;
  let opener: HTMLElement | null = null;
  const close = () => {
    cur?.remove();
    cur = null;
    box.classList.remove('open');
    checkOverflow();
    if (opener?.isConnected) opener.focus();
    opener = null;
  };
  const open = (title: string, sub: string | null, body: Child, from?: HTMLElement | null) => {
    cur?.remove();
    const tid = uidOf('t');
    const heading = h('h2', { id: tid, tabindex: '-1' }, title);
    cur = h(
      'section',
      {
        class: 'sheet',
        'aria-labelledby': tid,
        onkeydown: ((e: KeyboardEvent) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            close();
          }
        }) as EventListener,
      },
      h(
        'div',
        { class: 'sheet-h' },
        heading,
        iconBtn('x', tr({ fr: 'Fermer le panneau', en: 'Close panel' }), close),
      ),
      h('p', { class: 'sub' }, sub ?? ''),
      body,
    );
    opener = from ?? (document.activeElement as HTMLElement | null);
    box.appendChild(cur);
    box.classList.add('open');
    checkOverflow();
    const first = cur.querySelector<HTMLElement>(
      'form input:not([type="hidden"]), form select, form textarea',
    );
    (first ?? heading).focus();
  };
  return { el: box, open, close };
}

// ------------------------------------------------------------------ onglets

export interface TabItem {
  label: string;
  panel: () => Child;
}
export function tabs(label: string, items: TabItem[], initial = 0) {
  const base = uidOf('tab');
  const panel = h('div', { class: 'card-b tabpanel', role: 'tabpanel', id: `${base}-p` });
  const list = h('div', { class: 'tabs', role: 'tablist', 'aria-label': label });
  const buttons: HTMLButtonElement[] = [];
  const pick = (i: number, focus = false) => {
    buttons.forEach((b, j) => {
      b.setAttribute('aria-selected', String(i === j));
      b.tabIndex = i === j ? 0 : -1;
    });
    panel.setAttribute('aria-labelledby', buttons[i]!.id);
    clear(panel);
    append(panel, [items[i]!.panel()]);
    if (focus) buttons[i]!.focus();
  };
  items.forEach((it, i) => {
    const b = h(
      'button',
      {
        type: 'button',
        role: 'tab',
        class: 'tab',
        id: `${base}-${i}`,
        'aria-controls': `${base}-p`,
        onclick: () => pick(i),
        onkeydown: ((e: KeyboardEvent) => {
          const n = items.length;
          const j =
            e.key === 'ArrowRight'
              ? (i + 1) % n
              : e.key === 'ArrowLeft'
                ? (i - 1 + n) % n
                : e.key === 'Home'
                  ? 0
                  : e.key === 'End'
                    ? n - 1
                    : -1;
          if (j < 0) return;
          e.preventDefault();
          pick(j, true);
        }) as EventListener,
      },
      it.label,
    );
    buttons.push(b);
  });
  append(list, buttons);
  pick(initial);
  return [list, panel];
}

/** Jauge (barre de progression décorative, la valeur est dite dans le texte voisin). */
export function bar(ratio: number, full = false) {
  const fill = h('span');
  fill.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
  return h('div', { class: full ? 'bar full' : 'bar', 'aria-hidden': 'true' }, fill);
}
