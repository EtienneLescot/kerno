/** Mini-DOM sans innerHTML (aucune injection possible) : h('tag', attrs, ...enfants). */
import { locale, tr } from './i18n.ts';

export type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

export function append(el: Node, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else
      el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

const SVG = 'http://www.w3.org/2000/svg';
export function s(tag: string, attrs: Record<string, string | number> = {}, ...children: (Node | string)[]) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  for (const c of children) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return el;
}

export function clear(el: Element) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export const fmtDate = (v: string | Date | null | undefined) =>
  v ? new Date(v).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) : '—';
export const fmtEur = (cents: number) =>
  (cents / 100).toLocaleString(locale, { style: 'currency', currency: 'EUR' });
export const fmtBytes = (b: number) => {
  const u = tr({ fr: ['o', 'Kio', 'Mio', 'Gio', 'Tio'], en: ['B', 'KiB', 'MiB', 'GiB', 'TiB'] });
  let i = 0;
  let x = b;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x.toLocaleString(locale, { maximumFractionDigits: 1 })} ${u[i]}`;
};
export const fmtNum = (n: number) => n.toLocaleString(locale);

/** Formulaire → objet (champs nommés). */
export function formData(f: HTMLFormElement): Record<string, string> {
  const o: Record<string, string> = {};
  for (const [k, v] of new FormData(f).entries()) o[k] = String(v);
  return o;
}

/**
 * Redirection vers une adresse renvoyée par l'API (fournisseur OAuth, Stripe, export) : seules
 * http(s) sont suivies, jamais javascript: ni data: (défense en profondeur contre l'injection).
 */
export function redirectTo(url: string) {
  const u = new URL(url, location.href);
  if (u.protocol !== 'https:' && u.protocol !== 'http:')
    throw new Error(tr({ fr: 'Adresse de redirection refusée', en: 'Redirect address refused' }));
  // Protocole vérifié ci-dessus ; l'adresse vient de notre API (Semgrep js-open-redirect).
  // nosemgrep
  location.href = u.href;
}
