/**
 * Différence ligne à ligne (algorithme de Myers, O((N+M)·D)) et rendu en diff unifié, sans dépendance.
 * Sert memory_diff : montrer à un humain ce qui a changé entre deux versions d'un topic.
 */

export type DiffOp = { t: ' ' | '-' | '+'; line: string };

/** Découpe un contenu en lignes (le saut de ligne final ne crée pas de ligne vide). */
export function splitLines(s: string): string[] {
  if (s === '') return [];
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Script d'édition minimal de a vers b. Au-delà de maxD modifications, repli sur « tout retiré puis
 * tout ajouté » (le diff reste exact, seulement moins fin), pour borner temps et mémoire.
 */
export function diffLines(a: string[], b: string[], maxD = 2000): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf])
    suf++;
  const ma = a.slice(pre, a.length - suf);
  const mb = b.slice(pre, b.length - suf);
  const head: DiffOp[] = a.slice(0, pre).map((line) => ({ t: ' ', line }));
  const tail: DiffOp[] = a.slice(a.length - suf).map((line) => ({ t: ' ', line }));
  const mid = myers(ma, mb, maxD) ?? [
    ...ma.map((line): DiffOp => ({ t: '-', line })),
    ...mb.map((line): DiffOp => ({ t: '+', line })),
  ];
  return [...head, ...mid, ...tail];
}

function myers(a: string[], b: string[], maxD: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((line) => ({ t: '+', line }));
  if (m === 0) return a.map((line) => ({ t: '-', line }));
  const trace: Int32Array[] = [];
  let prev = new Int32Array(1);
  const limit = Math.min(n + m, maxD);
  for (let d = 0; d <= limit; d++) {
    const cur = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && prev[k - 1 + d - 1]! < prev[k + 1 + d - 1]!)) x = prev[k + 1 + d - 1]!;
      else x = prev[k - 1 + d - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      cur[k + d] = x;
      if (x >= n && y >= m) {
        trace.push(cur);
        return backtrack(trace, a, b);
      }
    }
    trace.push(cur);
    prev = cur;
  }
  return null;
}

function backtrack(trace: Int32Array[], a: string[], b: string[]): DiffOp[] {
  const out: DiffOp[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && prev[k - 1 + d - 1]! < prev[k + 1 + d - 1]!);
    const pk = down ? k + 1 : k - 1;
    const px = prev[pk + d - 1]!;
    const py = px - pk;
    while (x > px && y > py) {
      out.push({ t: ' ', line: a[x - 1]! });
      x--;
      y--;
    }
    if (down) out.push({ t: '+', line: b[py]! });
    else out.push({ t: '-', line: a[px]! });
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) {
    out.push({ t: ' ', line: a[x - 1]! });
    x--;
    y--;
  }
  return out.reverse();
}

export interface UnifiedDiff {
  unified: string;
  added: number;
  removed: number;
  hunks: number;
  truncated: boolean;
}

/** Rendu en diff unifié (en-têtes ---/+++, blocs @@ avec `context` lignes de contexte). */
export function unifiedDiff(
  before: string,
  after: string,
  o: { fromLabel: string; toLabel: string; context?: number; maxBytes?: number },
): UnifiedDiff {
  const ctx = Math.max(0, o.context ?? 3);
  const maxBytes = o.maxBytes ?? 256 * 1024;
  const ops = diffLines(splitLines(before), splitLines(after));
  let added = 0;
  let removed = 0;
  const changed: number[] = [];
  ops.forEach((op, i) => {
    if (op.t === '+') added++;
    if (op.t === '-') removed++;
    if (op.t !== ' ') changed.push(i);
  });
  if (!changed.length) return { unified: '', added, removed, hunks: 0, truncated: false };
  // Plages [début, fin) de blocs, fusionnées quand leurs contextes se touchent.
  const ranges: [number, number][] = [];
  for (const i of changed) {
    const s = Math.max(0, i - ctx);
    const e = Math.min(ops.length, i + ctx + 1);
    const last = ranges[ranges.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else ranges.push([s, e]);
  }
  // Numéros de ligne (base 1) avant chaque opération.
  const aAt = new Int32Array(ops.length + 1);
  const bAt = new Int32Array(ops.length + 1);
  for (let i = 0, la = 1, lb = 1; i <= ops.length; i++) {
    aAt[i] = la;
    bAt[i] = lb;
    const op = ops[i];
    if (op && op.t !== '+') la++;
    if (op && op.t !== '-') lb++;
  }
  const parts = [`--- ${o.fromLabel}`, `+++ ${o.toLabel}`];
  let size = parts.join('\n').length;
  let truncated = false;
  let hunks = 0;
  for (const [s, e] of ranges) {
    const slice = ops.slice(s, e);
    const aLen = slice.filter((x) => x.t !== '+').length;
    const bLen = slice.filter((x) => x.t !== '-').length;
    const aStart = aLen ? aAt[s]! : aAt[s]! - 1;
    const bStart = bLen ? bAt[s]! : bAt[s]! - 1;
    const block = [
      `@@ -${aStart},${aLen} +${bStart},${bLen} @@`,
      ...slice.map((x) => `${x.t}${x.line}`),
    ].join('\n');
    if (size + block.length + 1 > maxBytes) {
      truncated = true;
      break;
    }
    parts.push(block);
    size += block.length + 1;
    hunks++;
  }
  return { unified: `${parts.join('\n')}\n`, added, removed, hunks, truncated };
}
