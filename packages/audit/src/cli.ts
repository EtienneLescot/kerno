#!/usr/bin/env node
/**
 * kerno-audit-verify : vérifie hors ligne un export NDJSON du journal d'audit Kerno.
 * Usage : kerno-audit-verify <fichier.ndjson | -> [--anchor <hash hex>]
 * Code de sortie 0 si la chaîne est intacte, 1 sinon, 2 en cas d'usage incorrect.
 * Avec --anchor, la première ligne doit s'enchaîner sur ce hash (ex. dernier hash d'un export précédent).
 */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { verifyNdjson } from './index.ts';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const ai = args.indexOf('--anchor');
const anchor = ai >= 0 ? args[ai + 1] : undefined;
if (!file) {
  process.stderr.write('usage: kerno-audit-verify <export.ndjson | -> [--anchor <hex>]\n');
  process.exit(2);
}
const lines: string[] = [];
const rl = createInterface({
  input: file === '-' ? process.stdin : createReadStream(file),
  crlfDelay: Infinity,
});
for await (const l of rl) lines.push(l);
const r = verifyNdjson(lines);
if (r.ok && anchor && r.anchor !== anchor) {
  r.ok = false;
  r.reason = 'first line does not chain on the given anchor';
  r.firstBrokenSeq = r.firstSeq ?? 0;
}
process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
process.exit(r.ok ? 0 : 1);
