/** Icônes 16×16 au trait (décoratives : aria-hidden) et logotype pixel, construits sans innerHTML. */
import { s } from './dom.ts';

declare const __LOGO_MAIN__: string;
declare const __LOGO_ACCENT__: string;

type Shape = [string, Record<string, string | number>];
const p = (d: string): Shape => ['path', { d }];
const dot = (cx: number): Shape => ['circle', { cx, cy: 8, r: 1.1, fill: 'currentColor', stroke: 'none' }];

const ICONS = {
  grid: [
    ['rect', { x: 2.25, y: 2.25, width: 4.5, height: 4.5, rx: 1 }],
    ['rect', { x: 9.25, y: 2.25, width: 4.5, height: 4.5, rx: 1 }],
    ['rect', { x: 2.25, y: 9.25, width: 4.5, height: 4.5, rx: 1 }],
    ['rect', { x: 9.25, y: 9.25, width: 4.5, height: 4.5, rx: 1 }],
  ],
  flag: [p('M3.5 14V2.5M3.5 3h8.25l-1.75 3 1.75 3H3.5')],
  layers: [p('M8 2l6 3-6 3-6-3z'), p('M2 8l6 3 6-3'), p('M2 11l6 3 6-3')],
  key: [['circle', { cx: 5, cy: 11, r: 2.75 }], p('M7 9l6.25-6.25M11 4.75l1.75 1.75M9.25 6.5l1.5 1.5')],
  share: [
    ['circle', { cx: 4, cy: 8, r: 1.75 }],
    ['circle', { cx: 12, cy: 3.75, r: 1.75 }],
    ['circle', { cx: 12, cy: 12.25, r: 1.75 }],
    p('M5.55 7.2l4.9-2.6M5.55 8.8l4.9 2.6'),
  ],
  list: [p('M6 4h7.5M6 8h7.5M6 12h7.5M2.75 4h.01M2.75 8h.01M2.75 12h.01')],
  users: [
    ['circle', { cx: 6, cy: 5.25, r: 2.5 }],
    p(
      'M1.75 13.5c.5-2.3 2.1-3.5 4.25-3.5s3.75 1.2 4.25 3.5M10.75 3a2.5 2.5 0 0 1 0 4.5M12.25 10.25c1.1.5 1.8 1.6 2 3.25',
    ),
  ],
  shield: [p('M8 1.75l5.25 2v4c0 3.1-2.15 5.25-5.25 6.5-3.1-1.25-5.25-3.4-5.25-6.5v-4z')],
  card: [['rect', { x: 1.75, y: 3.25, width: 12.5, height: 9.5, rx: 1.5 }], p('M1.75 6.5h12.5M4.5 10h2.5')],
  sliders: [
    p('M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6'),
    ['circle', { cx: 10, cy: 4.5, r: 1.5 }],
    ['circle', { cx: 6, cy: 11.5, r: 1.5 }],
  ],
  plus: [p('M8 3.25v9.5M3.25 8h9.5')],
  copy: [
    ['rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }],
    p('M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2'),
  ],
  check: [p('M3.25 8.5l3 3 6.5-7')],
  chev: [p('M4.5 6.25L8 9.75l3.5-3.5')],
  updown: [p('M5 6l3-3 3 3M5 10l3 3 3-3')],
  more: [dot(3.5), dot(8), dot(12.5)],
  folder: [
    p('M1.75 4.25a1 1 0 0 1 1-1h3.5l1.5 1.75h5.5a1 1 0 0 1 1 1v6.75a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z'),
  ],
  dl: [p('M8 2.5V10M5 7l3 3 3-3M3 13h10')],
  menu: [p('M2.5 4.5h11M2.5 8h11M2.5 11.5h11')],
  x: [p('M4 4l8 8M12 4l-8 8')],
  out: [p('M6 2.75H3.75a1 1 0 0 0-1 1v8.5a1 1 0 0 0 1 1H6M10.5 5.25L13.25 8l-2.75 2.75M13 8H6.5')],
  arrow: [p('M3 8h10M9 4l4 4-4 4')],
  plug: [p('M6 1.75v3M10 1.75v3M4 4.75h8v2.5a4 4 0 0 1-8 0zM8 11.25v3')],
} satisfies Record<string, Shape[]>;

export type IconName = keyof typeof ICONS;

export function icon(name: IconName) {
  const svg = s('svg', { class: 'i', viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' });
  for (const [tag, attrs] of ICONS[name] as Shape[]) svg.appendChild(s(tag, attrs));
  return svg;
}

/** Logotype pixel « kerno.md » : couleur du texte, pixel d'accent vert (classe .pt). */
export function logo(label = true) {
  const svg = s('svg', {
    class: 'logo',
    viewBox: '0 0 44 7',
    'shape-rendering': 'crispEdges',
    ...(label ? { role: 'img', 'aria-label': 'kerno.md' } : { 'aria-hidden': 'true', focusable: 'false' }),
  });
  svg.appendChild(s('path', { d: __LOGO_MAIN__, fill: 'currentColor' }));
  svg.appendChild(s('path', { d: __LOGO_ACCENT__, class: 'pt' }));
  return svg;
}
