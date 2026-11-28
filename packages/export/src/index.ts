/**
 * Portabilité (SPEC §4.8) : export JSON Lines `kerno-export/1` et ZIP, import, jetons de
 * téléchargement à usage unique, garde-fous (1 export simultané, 12 par heure et par org).
 * L'export n'est jamais compté (classe d'admission 'x', autorisée même en `suspended`).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { PassThrough, type Readable } from 'node:stream';
import {
  type ActorCache,
  type BusService,
  OrgKeys,
  type Principal,
  type PrincipalRef,
  type Scope,
} from '@kerno/bus';
import { hourId, KernoError, randomToken, splitRef } from '@kerno/core';
import yazl from 'yazl';

export const EXPORT_FORMAT = 'kerno-export/1';

export interface ExportOptions {
  prefix?: string;
  format?: 'zip' | 'jsonl';
  include_events?: boolean;
  include_shared?: boolean;
}

export interface ExportedTopic {
  type: 'topic';
  path: string;
  version: number;
  content_type: string;
  content: string;
  created_at: string | null;
  updated_at: string | null;
  updated_by: PrincipalRef | null;
  expires_at: string | null;
}

export interface ExportedEvent {
  type: 'event';
  path: string;
  id: string;
  kind: 'append' | 'write';
  at: string;
  by: PrincipalRef | null;
  data?: string;
  version?: number;
}

const iso = (v: string | null | undefined) =>
  !v || Number(v) === 0 ? null : new Date(Number(v)).toISOString();

/** Admission d'un export : statut (hors `deleting`) et débit, sans comptage. À appeler avant d'ouvrir le flux. */
export async function admitExport(bus: BusService, p: Principal) {
  await bus.admit(p, 'x', 1, false);
}

/** Garde-fou : 1 export simultané et 12 par heure et par org. Retourne la fonction de libération. */
export async function acquireExportSlot(
  bus: BusService,
  orgId: string,
  now = new Date(),
): Promise<() => Promise<void>> {
  const k = new OrgKeys(orgId);
  const tok = randomToken(8);
  const got = await bus.redis.set(k.exportLock, tok, 'PX', 600_000, 'NX');
  if (got !== 'OK')
    throw new KernoError(
      'RATE_LIMITED',
      'an export is already running for this organization',
      { scope: 'export_concurrency' },
      5000,
    );
  const hk = k.exportHour(hourId(now));
  const n = await bus.redis.incr(hk);
  if (n === 1) await bus.redis.expire(hk, 3700);
  if (n > 12) {
    await bus.redis.del(k.exportLock);
    const msLeft = 3_600_000 - (now.getTime() % 3_600_000);
    throw new KernoError(
      'RATE_LIMITED',
      'export limit reached (12 per hour)',
      { scope: 'export_hourly' },
      msLeft,
    );
  }
  return async () => {
    // Libère uniquement notre verrou.
    if ((await bus.redis.get(k.exportLock)) === tok) await bus.redis.del(k.exportLock);
  };
}

/** Périmètres à exporter : le motif demandé, plus les partages reçus si include_shared et prefix = '*'. */
async function scopesFor(bus: BusService, p: Principal, o: ExportOptions): Promise<Scope[]> {
  const prefix = o.prefix ?? '*';
  const out = [await bus.scopeOf(p, prefix)];
  if (o.include_shared && prefix === '*') {
    for (const s of await bus.auth.sharedWithMe(p)) out.push(await bus.scopeOf(p, `@${s.org}/*`));
  }
  return out;
}

/** Itère topics et événements lisibles (cohérence par topic : MULTI HMGET + XRANGE). */
export async function* exportRecords(
  bus: BusService,
  p: Principal,
  o: ExportOptions,
): AsyncGenerator<ExportedTopic | ExportedEvent> {
  const withEvents = o.include_events ?? true;
  // Auteurs lisibles (updated_by.label, by.label) : résolus une fois par auteur pour tout l'export.
  const actors: ActorCache = new Map();
  for (const scope of await scopesFor(bus, p, o)) {
    if (!scope.patterns.length) continue;
    const k = new OrgKeys(scope.ownerOrgId);
    for await (const t of bus.readable(p, scope)) {
      const m = bus.redis.multi();
      m.hmget(k.t(t.path), 'v', 'c', 'ct', 'ca', 'ua', 'ub', 'uo', 'ex');
      if (withEvents) m.xrange(k.e(t.path), '-', '+');
      const r = (await m.exec()) ?? [];
      const h = (r[0]?.[1] as (string | null)[]) ?? [];
      const v = Number(h[0] ?? 0);
      const out: (ExportedTopic | ExportedEvent)[] = [];
      if (v > 0 && h[1] !== null && h[1] !== undefined) {
        out.push({
          type: 'topic',
          path: t.ref,
          version: v,
          content_type: h[2] ?? 'text/markdown',
          content: h[1],
          created_at: iso(h[3]),
          updated_at: iso(h[4]),
          updated_by: await bus.principalRef(h[5] ?? null, h[6] ?? null),
          expires_at: iso(h[7]),
        });
      }
      if (withEvents) {
        for (const [id, fl] of (r[1]?.[1] as [string, string[]][]) ?? []) {
          const f: Record<string, string> = {};
          for (let j = 0; j < fl.length; j += 2) f[fl[j]!] = fl[j + 1]!;
          const ev: ExportedEvent = {
            type: 'event',
            path: t.ref,
            id,
            kind: f.k === 'append' ? 'append' : 'write',
            at: new Date(Number(id.split('-')[0])).toISOString(),
            by: await bus.principalRef(f.by ?? null, f.bo ?? null),
          };
          if (f.d !== undefined) ev.data = f.d;
          if (f.v !== undefined) ev.version = Number(f.v);
          out.push(ev);
        }
      }
      await bus.labelRefs(
        p,
        out.map((x) => (x.type === 'topic' ? x.updated_by : x.by)),
        actors,
      );
      yield* out;
    }
  }
}

/** Flux JSON Lines `kerno-export/1` (manifest … end{sha256}). */
export async function* exportJsonl(
  bus: BusService,
  p: Principal,
  o: ExportOptions,
  now = new Date(),
): AsyncGenerator<string> {
  const sha = createHash('sha256');
  const emit = (obj: unknown) => {
    const line = `${JSON.stringify(obj)}\n`;
    sha.update(line);
    return line;
  };
  yield emit({
    type: 'manifest',
    format: EXPORT_FORMAT,
    org: p.orgSlug,
    prefix: o.prefix ?? '*',
    generated_at: now.toISOString(),
    snapshot: 'per-topic',
  });
  let topics = 0;
  let events = 0;
  for await (const r of exportRecords(bus, p, o)) {
    if (r.type === 'topic') topics++;
    else events++;
    yield emit(r);
  }
  yield `${JSON.stringify({ type: 'end', topics, events, sha256: sha.digest('hex') })}\n`;
}

const EXT: Record<string, string> = {
  'text/markdown': 'md',
  'application/json': 'json',
  'text/plain': 'txt',
};

/** Archive ZIP lisible par un humain (SPEC §4.8.3). */
export function exportZip(bus: BusService, p: Principal, o: ExportOptions, now = new Date()): Readable {
  const zip = new yazl.ZipFile();
  const out = new PassThrough();
  const root = `kerno-${p.orgSlug}-${now.toISOString().slice(0, 10)}`;
  zip.outputStream.pipe(out);
  (async () => {
    let topics = 0;
    let events = 0;
    const logs = new Map<string, string[]>();
    const fileOf = (ref: string) => {
      const r = splitRef(ref);
      return r.slug ? `shared/@${r.slug}/${r.path}` : r.path;
    };
    const flush = (ref: string) => {
      const lines = logs.get(ref);
      if (lines?.length) zip.addBuffer(Buffer.from(lines.join('')), `${root}/events/${fileOf(ref)}.jsonl`);
      logs.delete(ref);
    };
    for await (const r of exportRecords(bus, p, o)) {
      const base = fileOf(r.path);
      const top = r.path.startsWith('@') ? `${root}/${base}` : `${root}/topics/${base}`;
      if (r.type === 'topic') {
        topics++;
        for (const ref of [...logs.keys()]) if (ref !== r.path) flush(ref);
        zip.addBuffer(Buffer.from(r.content), `${top}.${EXT[r.content_type] ?? 'txt'}`);
        const { content: _c, type: _t, ...meta } = r;
        zip.addBuffer(Buffer.from(JSON.stringify(meta, null, 2)), `${top}.meta.json`);
      } else {
        events++;
        const { type: _t, ...ev } = r;
        const l = logs.get(r.path) ?? [];
        l.push(`${JSON.stringify(ev)}\n`);
        logs.set(r.path, l);
      }
    }
    for (const ref of [...logs.keys()]) flush(ref);
    zip.addBuffer(
      Buffer.from(
        JSON.stringify(
          {
            format: EXPORT_FORMAT,
            org: p.orgSlug,
            prefix: o.prefix ?? '*',
            generated_at: now.toISOString(),
            snapshot: 'per-topic',
            topics,
            events,
          },
          null,
          2,
        ),
      ),
      `${root}/manifest.json`,
    );
    zip.end();
  })().catch((e) => out.destroy(e as Error));
  return out;
}

// ------------------------------------------------------------------ import

export interface ImportReport {
  topics_created: number;
  topics_updated: number;
  topics_skipped: number;
  events_imported: number;
  errors: { line: number; code: string }[];
}

/**
 * Import d'un flux `kerno-export/1`. Chaque ligne topic/event passe par memory_write/memory_append
 * (donc comptée comme une écriture). Les topics partagés ('@org/…') ne sont pas réimportés.
 */
export async function importJsonl(
  bus: BusService,
  p: Principal,
  lines: AsyncIterable<string> | Iterable<string>,
  mode: 'create_only' | 'overwrite' = 'create_only',
): Promise<ImportReport> {
  const rep: ImportReport = {
    topics_created: 0,
    topics_updated: 0,
    topics_skipped: 0,
    events_imported: 0,
    errors: [],
  };
  const sha = createHash('sha256');
  let n = 0;
  let sawManifest = false;
  const skippedPaths = new Set<string>();
  for await (const raw of lines) {
    n++;
    if (!raw.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      rep.errors.push({ line: n, code: 'INVALID_ARGUMENT' });
      continue;
    }
    if (rec.type === 'end') {
      if (rec.sha256 !== sha.digest('hex')) rep.errors.push({ line: n, code: 'CHECKSUM_MISMATCH' });
      break;
    }
    sha.update(`${raw.endsWith('\n') ? raw.slice(0, -1) : raw}\n`);
    if (rec.type === 'manifest') {
      if (rec.format !== EXPORT_FORMAT) {
        rep.errors.push({ line: n, code: 'UNSUPPORTED_FORMAT' });
        return rep;
      }
      sawManifest = true;
      continue;
    }
    if (!sawManifest) {
      rep.errors.push({ line: n, code: 'MISSING_MANIFEST' });
      return rep;
    }
    const path = String(rec.path ?? '');
    try {
      if (path.startsWith('@')) {
        if (rec.type === 'topic') rep.topics_skipped++;
        continue;
      }
      if (rec.type === 'topic') {
        const input = {
          topic: path,
          content: String(rec.content),
          content_type: String(rec.content_type ?? 'text/markdown'),
        };
        if (mode === 'create_only') {
          try {
            await bus.write(p, { ...input, expected_version: 0 });
            rep.topics_created++;
          } catch (e) {
            if (e instanceof KernoError && e.code === 'VERSION_CONFLICT') {
              rep.topics_skipped++;
              skippedPaths.add(path);
            } else throw e;
          }
        } else {
          const cur = await bus.read(p, { topic: path, limit: 0 }).catch((e) => {
            if (e instanceof KernoError && e.code === 'NOT_FOUND') return null;
            throw e;
          });
          const r = await bus.write(p, { ...input, expected_version: cur?.version ?? 0 });
          if (r.previous_version === 0) rep.topics_created++;
          else rep.topics_updated++;
        }
      } else if (rec.type === 'event') {
        if (rec.kind !== 'append' || typeof rec.data !== 'string') continue; // les événements 'write' sont dérivés
        if (skippedPaths.has(path)) continue;
        await bus.append(p, { topic: path, entry: rec.data, idempotency_key: `import:${String(rec.id)}` });
        rep.events_imported++;
      }
    } catch (e) {
      rep.errors.push({ line: n, code: e instanceof KernoError ? e.code : 'INTERNAL' });
      if (
        e instanceof KernoError &&
        ['SPEND_CAP_REACHED', 'PAYMENT_REQUIRED', 'ORG_SUSPENDED'].includes(e.code)
      )
        break;
    }
  }
  return rep;
}

/** Découpe un flux d'octets en lignes. */
export async function* splitLines(src: AsyncIterable<Uint8Array | string>): AsyncGenerator<string> {
  let buf = '';
  const dec = new TextDecoder('utf-8');
  for await (const chunk of src) {
    buf += typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true });
    let i = buf.indexOf('\n');
    while (i >= 0) {
      yield buf.slice(0, i);
      buf = buf.slice(i + 1);
      i = buf.indexOf('\n');
    }
  }
  buf += dec.decode();
  if (buf) yield buf;
}

// ------------------------------------------------------------------ jetons de téléchargement

export interface ExportTokenPayload {
  o: string;
  k: string;
  p: string;
  f: 'zip' | 'jsonl';
  e: boolean;
  s: boolean;
  exp: number;
  jti: string;
}

/** Jetons HMAC-SHA-256 à usage unique (15 min, `SET P xp:<jti> NX EX 900`). */
export class ExportTokens {
  constructor(
    private readonly secret: string,
    private readonly ttlS = 900,
  ) {
    if (secret.length < 32) throw new Error('export token secret must be >= 32 chars');
  }

  sign(
    p: Principal,
    o: ExportOptions,
    now = Date.now(),
  ): { token: string; expiresAt: Date; payload: ExportTokenPayload } {
    const payload: ExportTokenPayload = {
      o: p.orgId,
      k: p.keyId,
      p: o.prefix ?? '*',
      f: o.format ?? 'jsonl',
      e: o.include_events ?? true,
      s: o.include_shared ?? false,
      exp: Math.floor(now / 1000) + this.ttlS,
      jti: randomToken(12),
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(body).digest('base64url');
    return { token: `${body}.${sig}`, expiresAt: new Date(payload.exp * 1000), payload };
  }

  verify(token: string, now = Date.now()): ExportTokenPayload {
    const [body, sig] = token.split('.');
    if (!body || !sig) throw new KernoError('NOT_FOUND', 'invalid download token');
    const want = createHmac('sha256', this.secret).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want))
      throw new KernoError('NOT_FOUND', 'invalid download token');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ExportTokenPayload;
    if (payload.exp * 1000 < now) throw new KernoError('NOT_FOUND', 'download token expired');
    return payload;
  }

  /** Vérifie, consomme (usage unique) et réévalue les droits du porteur. */
  async redeem(bus: BusService, token: string): Promise<{ principal: Principal; options: ExportOptions }> {
    const t = this.verify(token);
    const ok = await bus.redis.set(new OrgKeys(t.o).xp(t.jti), '1', 'EX', this.ttlS, 'NX');
    if (ok !== 'OK') throw new KernoError('NOT_FOUND', 'download token already used');
    const principal = await bus.auth.principalByKeyId(t.k);
    if (!principal || principal.orgId !== t.o)
      throw new KernoError('UNAUTHENTICATED', 'the key that requested this export was revoked');
    return { principal, options: { prefix: t.p, format: t.f, include_events: t.e, include_shared: t.s } };
  }
}

/** Estimation rapide du nombre de topics (pour `estimated_topics`). */
export async function estimateTopics(bus: BusService, p: Principal, o: ExportOptions): Promise<number> {
  let n = 0;
  for (const s of await scopesFor(bus, p, o)) {
    if (s.patterns.length) n += (await bus.candidates(s.ownerOrgId, s.patterns, null, 100_000)).length;
  }
  return n;
}
