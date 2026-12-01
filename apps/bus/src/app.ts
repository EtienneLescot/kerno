/**
 * Data plane HTTP (SPEC §4.2 et §4.3) : POST /mcp (Streamable HTTP sans état) et API REST /v1.
 */
import { Readable } from 'node:stream';
import type { BusService, Principal } from '@kerno/bus';
import { isKernoError, KernoError, type Metrics, randomToken } from '@kerno/core';
import {
  acquireExportSlot,
  type ExportOptions,
  type ExportTokens,
  exportJsonl,
  exportZip,
  importJsonl,
  splitLines,
} from '@kerno/export';
import { McpServer, type ShareGateway } from '@kerno/mcp';
import { type Context, Hono } from 'hono';

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as J) : undefined;
const short = (v: unknown, n = 80) => (typeof v === 'string' ? v.slice(0, n) : undefined);
const keys = (v: unknown) => {
  const x = obj(v);
  return x ? Object.keys(x).slice(0, 20) : undefined;
};

/**
 * Trace technique d'une requête MCP (journaux Cockpit, 7 jours) : méthode, version de protocole,
 * client et capacités annoncés, statut. Jamais d'argument, de contenu, de nom de sujet ni d'identité.
 */
export function mcpTrace(
  msg: unknown,
  header: string | undefined,
  ua: string | undefined,
  status: number,
  rid: string,
) {
  const m = obj(msg) ?? {};
  const params = obj(m.params) ?? {};
  const meta = obj(params._meta) ?? {};
  const client = obj(params.clientInfo) ?? obj(meta['io.modelcontextprotocol/clientInfo']);
  const caps = params.capabilities ?? meta['io.modelcontextprotocol/clientCapabilities'];
  return {
    msg: 'mcp',
    rid,
    method: short(m.method, 64),
    tool: m.method === 'tools/call' ? short(params.name, 64) : undefined,
    uri: m.method === 'resources/read' || m.method === 'skills/get' ? short(params.uri, 120) : undefined,
    hdr_version: short(header, 32),
    meta_version: short(meta['io.modelcontextprotocol/protocolVersion'], 32),
    init_version: m.method === 'initialize' ? short(params.protocolVersion, 32) : undefined,
    client: client ? `${short(client.name, 40) ?? '?'}/${short(client.version, 24) ?? '?'}` : undefined,
    caps: keys(caps),
    ext: keys(obj(caps)?.extensions),
    ua: short(ua, 120),
    status,
  };
}

export interface AppOptions {
  bus: BusService;
  exportTokens: ExportTokens;
  publicBaseUrl: string;
  /** Origines navigateur autorisées sur /mcp (toute autre origine présente → 403). */
  allowedOrigins?: string[];
  resourceMetadataUrl?: string;
  /** Serveurs d'autorisation OAuth publiés dans les métadonnées de ressource (console). */
  authorizationServers?: string[];
  log?: (o: Record<string, unknown>) => void;
  metrics?: Metrics;
  /** Outils MCP de partage (control plane) ; absent : ils répondent UNAVAILABLE. */
  shares?: ShareGateway;
}

type Env = { Variables: { rid: string; principal: Principal } };

/** Motif de route à cardinalité bornée (aucun chemin de topic ni identifiant client). */
export function routeOf(path: string) {
  if (path === '/mcp') return '/mcp';
  const m = /^\/v1\/([a-z-]+)/.exec(path);
  return m ? `/v1/${m[1]}` : ['/healthz', '/readyz'].includes(path) ? path : 'other';
}

const RID_RE = /^[A-Za-z0-9._-]{8,64}$/;
const slugOf = (code: string) => code.toLowerCase().replace(/_/g, '-');
const TITLES: Record<string, string> = {
  INVALID_ARGUMENT: 'Invalid argument',
  UNAUTHENTICATED: 'Unauthenticated',
  PAYMENT_REQUIRED: 'Payment required',
  SPEND_CAP_REACHED: 'Spend cap reached',
  FORBIDDEN: 'Forbidden',
  ORG_SUSPENDED: 'Organization suspended',
  NOT_FOUND: 'Not found',
  VERSION_CONFLICT: 'Version conflict',
  NOT_CLAIMED: 'Not claimed',
  PAYLOAD_TOO_LARGE: 'Payload too large',
  CLAIMED: 'Claimed',
  RATE_LIMITED: 'Rate limited',
  QUOTA_EXCEEDED: 'Quota exceeded',
  INTERNAL: 'Internal error',
  UNAVAILABLE: 'Unavailable',
};

export function problem(c: Context<Env>, e: KernoError) {
  const body: Record<string, unknown> = {
    type: `https://docs.kerno.md/errors/${slugOf(e.code)}`,
    title: TITLES[e.code] ?? e.code,
    status: e.http,
    code: e.code,
    detail: e.message,
    request_id: c.get('rid'),
    retryable: e.retryable,
    ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}),
    ...e.details,
  };
  const headers: Record<string, string> = { 'content-type': 'application/problem+json' };
  if (e.retryAfterMs !== undefined && (e.http === 429 || e.http === 503 || e.http === 423)) {
    headers['retry-after'] = String(Math.max(1, Math.ceil(e.retryAfterMs / 1000)));
  }
  return new Response(JSON.stringify(body), { status: e.http, headers });
}

/**
 * Chemin HTTP **brut** (tel que reçu). Les adaptateurs Fetch normalisent `..`, `%2e%2e` et `.`
 * (WHATWG URL) : s'en remettre à c.req.url ferait silencieusement adresser un autre topic,
 * contraire à C-19 (« jamais de normalisation »). On lit donc la ligne de requête d'origine.
 */
function rawPath(c: Context<Env>): string {
  const incoming = (c.env as { incoming?: { url?: string } } | undefined)?.incoming?.url;
  const raw = incoming ?? new URL(c.req.url).pathname;
  const q = raw.indexOf('?');
  return q >= 0 ? raw.slice(0, q) : raw;
}

/** Décode une fois le chemin `{topic}` depuis l'URL brute (après /v1/topics/). */
function topicFromUrl(
  c: Context<Env>,
  suffix: '' | '/events' | '/claim' | '/restore',
  base: '/v1/topics/' | '/v1/history/' | '/v1/diff/' = '/v1/topics/',
): string {
  const raw = rawPath(c).slice(base.length);
  const trimmed = suffix ? raw.slice(0, -suffix.length) : raw;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    throw new KernoError('INVALID_ARGUMENT', 'invalid topic encoding');
  }
}

async function jsonBody(c: Context<Env>): Promise<Record<string, unknown>> {
  const t = await c.req.text();
  if (!t) return {};
  try {
    const v = JSON.parse(t) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch {
    throw new KernoError('INVALID_ARGUMENT', 'request body must be a JSON object');
  }
}

const intParam = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined || v === '') return undefined;
  if (!/^\d{1,9}$/.test(v))
    throw new KernoError('INVALID_ARGUMENT', `${name} must be a non-negative integer`);
  return Number(v);
};
const boolParam = (v: string | undefined): boolean | undefined =>
  v === undefined ? undefined : v === 'true' || v === '1';

export function createApp(o: AppOptions) {
  const { bus } = o;
  const mcp = new McpServer({
    bus,
    exportTokens: o.exportTokens,
    publicBaseUrl: o.publicBaseUrl,
    ...(o.shares ? { shares: o.shares } : {}),
    onInternalError: (e, rid) =>
      o.log?.({ level: 'error', msg: 'mcp internal', rid, err: String((e as Error)?.stack ?? e) }),
  });
  const allowed = new Set(o.allowedOrigins ?? []);
  const resourceMeta =
    o.resourceMetadataUrl ?? `${o.publicBaseUrl.replace(/\/$/, '')}/.well-known/oauth-protected-resource/mcp`;
  const app = new Hono<Env>();

  app.use('*', async (c, next) => {
    const inRid = c.req.header('x-request-id');
    c.set('rid', inRid && RID_RE.test(inRid) ? inRid : randomToken(12));
    const t0 = performance.now();
    await next();
    o.metrics?.observe(c.req.method, routeOf(c.req.path), c.res.status, (performance.now() - t0) / 1000);
    c.res.headers.set('x-request-id', c.get('rid'));
    // API uniquement en HTTPS (le domaine personnalisé Scaleway termine le TLS).
    c.res.headers.set('strict-transport-security', 'max-age=63072000; includeSubDomains');
    if (!c.res.headers.has('x-content-type-options')) c.res.headers.set('x-content-type-options', 'nosniff');
  });

  // C-19 : un chemin contenant des segments « . » / « .. » (encodés ou non) est refusé, jamais normalisé.
  app.use('*', async (c, next) => {
    const segs = rawPath(c)
      .split('/')
      .map((x) => x.replace(/%2e/gi, '.'));
    if (segs.some((x) => x === '.' || x === '..'))
      throw new KernoError('INVALID_ARGUMENT', 'dot segments are not allowed in paths');
    return next();
  });

  app.onError((e, c) => {
    if (isKernoError(e)) return problem(c, e);
    o.log?.({ level: 'error', msg: 'unhandled', rid: c.get('rid'), err: String((e as Error)?.stack ?? e) });
    return problem(c, new KernoError('INTERNAL', 'internal error'));
  });

  const authenticate = async (c: Context<Env>) => {
    const h = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(\S+)$/i.exec(h);
    if (!m) throw new KernoError('UNAUTHENTICATED', 'missing bearer token');
    return bus.auth.authenticate(m[1]!);
  };

  // ------------------------------------------------------------------ santé
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.get('/readyz', async (c) => {
    try {
      await bus.redis.ping();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  // Métadonnées de ressource protégée (RFC 9728), à la racine et au chemin de la ressource
  // (/.well-known/oauth-protected-resource/mcp) : les clients MCP y découvrent le serveur
  // d'autorisation OAuth (console). Les clés API restent acceptées en en-tête Bearer.
  const prm = () => ({
    resource: `${o.publicBaseUrl.replace(/\/$/, '')}/mcp`,
    bearer_methods_supported: ['header'],
    authorization_servers: o.authorizationServers ?? [],
    scopes_supported: ['kerno'],
    resource_name: 'Kerno',
    resource_documentation: 'https://kerno.md',
  });
  const prmHeaders = { 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=3600' };
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    app.get(path, (c) => c.json(prm(), 200, prmHeaders));
    app.options(path, (c) =>
      c.body(null, 204, {
        ...prmHeaders,
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'mcp-protocol-version',
      }),
    );
  }

  // ------------------------------------------------------------------ MCP
  app.get('/mcp', (c) => c.body(null, 405, { allow: 'POST' }));
  app.delete('/mcp', (c) => c.body(null, 405, { allow: 'POST' }));
  app.post('/mcp', async (c) => {
    const origin = c.req.header('origin');
    if (origin && !allowed.has(origin)) return c.json({ error: 'origin not allowed' }, 403);
    let p: Principal;
    try {
      p = await authenticate(c);
    } catch (e) {
      if (isKernoError(e) && e.code === 'UNAUTHENTICATED') {
        // tools/list seul est servi sans jeton (définitions publiques, cf. McpServer.handlePublic).
        if (Number(c.req.header('content-length') ?? 0) <= 65_536) {
          let pub: unknown;
          try {
            const t = await c.req.text();
            pub = Buffer.byteLength(t) <= 65_536 ? JSON.parse(t) : undefined;
          } catch {
            pub = undefined;
          }
          const r =
            McpServer.checkProtocolHeader(c.req.header('mcp-protocol-version')) &&
            (await mcp.handlePublic(pub, c.get('rid'), {
              protocolVersion: c.req.header('mcp-protocol-version'),
              method: c.req.header('mcp-method'),
              name: c.req.header('mcp-name'),
            }));
          if (r && r.status === 200) return c.json(r.body as object, 200);
        }
        return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: e.message } }, 401, {
          'www-authenticate': `Bearer resource_metadata="${resourceMeta}"`,
        });
      }
      throw e;
    }
    if (!McpServer.checkProtocolHeader(c.req.header('mcp-protocol-version'))) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'unsupported MCP-Protocol-Version' } },
        400,
      );
    }
    const cfg = await bus.cfgOf(p.orgId);
    const max = Number(cfg.mtb ?? 1_048_576) + 65_536;
    const declared = Number(c.req.header('content-length') ?? 0);
    if (declared > max)
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request too large' } }, 413);
    const text = await c.req.text();
    if (Buffer.byteLength(text) > max)
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request too large' } }, 413);
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, 400);
    }
    const r = await mcp.handle(p, msg, c.get('rid'), {
      protocolVersion: c.req.header('mcp-protocol-version'),
      method: c.req.header('mcp-method'),
      name: c.req.header('mcp-name'),
    });
    o.log?.(
      mcpTrace(msg, c.req.header('mcp-protocol-version'), c.req.header('user-agent'), r.status, c.get('rid')),
    );
    if (r.status === 202) return c.body(null, 202);
    return c.json(r.body as object, r.status as 200 | 400 | 404);
  });

  // ------------------------------------------------------------------ REST /v1
  const v1 = new Hono<Env>();
  v1.use('*', async (c, next) => {
    if (rawPath(c).startsWith('/v1/export/download/')) return next();
    try {
      c.set('principal', await authenticate(c));
    } catch (e) {
      if (isKernoError(e)) {
        const r = problem(c, e);
        r.headers.set('www-authenticate', `Bearer resource_metadata="${resourceMeta}"`);
        return r;
      }
      throw e;
    }
    return next();
  });

  v1.get('/me', async (c) => c.json(await bus.me(c.get('principal'))));

  v1.get('/topics', async (c) => {
    const q = c.req.query();
    const limit = intParam(q.limit, 'limit');
    return c.json(
      await bus.list(c.get('principal'), {
        ...(q.prefix !== undefined ? { prefix: q.prefix } : {}),
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(q.type !== undefined ? { type: q.type } : {}),
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.include_superseded === 'true' ? { include_superseded: true } : {}),
      }),
    );
  });

  v1.post('/topics/*', async (c) => {
    const p = c.get('principal');
    if (rawPath(c).endsWith('/events')) {
      const b = await jsonBody(c);
      const idem = c.req.header('idempotency-key');
      if (idem !== undefined && (idem.length < 8 || idem.length > 128))
        throw new KernoError('INVALID_ARGUMENT', 'Idempotency-Key must be 8-128 chars');
      if (typeof b.entry !== 'string') throw new KernoError('INVALID_ARGUMENT', 'entry must be a string');
      const r = await bus.append(p, {
        topic: topicFromUrl(c, '/events'),
        entry: b.entry,
        ...(idem ? { idempotency_key: idem } : {}),
      });
      return c.json(r, r.replayed ? 200 : 201);
    }
    if (rawPath(c).endsWith('/restore')) {
      const b = await jsonBody(c);
      if (typeof b.version !== 'number') throw new KernoError('INVALID_ARGUMENT', 'version is required');
      return c.json(
        await bus.restore(p, {
          topic: topicFromUrl(c, '/restore'),
          version: b.version,
          ...(typeof b.expected_version === 'number' ? { expected_version: b.expected_version } : {}),
          ...(typeof b.claim_token === 'string' ? { claim_token: b.claim_token } : {}),
        }),
      );
    }
    if (rawPath(c).endsWith('/claim')) {
      const b = await jsonBody(c);
      if (typeof b.ttl_seconds !== 'number')
        throw new KernoError('INVALID_ARGUMENT', 'ttl_seconds is required');
      return c.json(
        await bus.claim(p, {
          topic: topicFromUrl(c, '/claim'),
          ttl_seconds: b.ttl_seconds,
          ...(typeof b.claim_token === 'string' ? { claim_token: b.claim_token } : {}),
        }),
      );
    }
    return c.json({ error: 'not found' }, 404);
  });

  v1.get('/topics/*', async (c) => {
    const p = c.get('principal');
    const q = c.req.query();
    if (rawPath(c).endsWith('/events')) {
      const limit = intParam(q.limit, 'limit');
      return c.json(
        await bus.events(p, {
          topic: topicFromUrl(c, '/events'),
          ...(limit !== undefined ? { limit } : {}),
          ...(q.before ? { before: q.before } : {}),
        }),
      );
    }
    const limit = intParam(q.limit, 'limit');
    const version = intParam(q.version, 'version');
    if (version !== undefined && version < 1)
      throw new KernoError('INVALID_ARGUMENT', 'version must be >= 1');
    const r = await bus.read(p, {
      topic: topicFromUrl(c, ''),
      ...(limit !== undefined ? { limit } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(q.history_before ? { history_before: q.history_before } : {}),
      ...(q.include_log !== undefined ? { include_log: q.include_log === 'true' } : {}),
      ...(q.as_of ? { as_of: q.as_of } : {}),
    });
    return c.json(r, 200, { etag: `"v${r.current_version ?? r.version}"` });
  });

  // Commentaires sur un document (memory_comment).
  v1.post('/comments', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') throw new KernoError('INVALID_ARGUMENT', 'JSON body expected');
    return c.json(await bus.comment(c.get('principal'), body as never));
  });

  // Import en lot par l'agent (memory_import) ; /v1/import reste la réimportation d'une archive Kerno.
  v1.post('/import/documents', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object') throw new KernoError('INVALID_ARGUMENT', 'JSON body expected');
    return c.json(await bus.importTopics(c.get('principal'), body as never));
  });

  // Chronologie d'un projet (memory_timeline).
  v1.get('/timeline', async (c) => {
    const q = c.req.query();
    return c.json(
      await bus.timeline(c.get('principal'), {
        ...(q.prefix ? { prefix: q.prefix } : {}),
        ...(q.from ? { from: q.from } : {}),
        ...(q.to ? { to: q.to } : {}),
        ...(q.include_updates !== undefined ? { include_updates: q.include_updates !== 'false' } : {}),
        ...(q.include_superseded === 'true' ? { include_superseded: true } : {}),
      }),
    );
  });

  // Ce qui a changé depuis la dernière visite (memory_changes).
  v1.get('/changes', async (c) => {
    const q = c.req.query();
    return c.json(
      await bus.changes(c.get('principal'), {
        ...(q.prefix ? { prefix: q.prefix } : {}),
        ...(q.since ? { since: q.since } : {}),
        ...(q.exclude_mine === 'true' ? { exclude_mine: true } : {}),
      }),
    );
  });

  // Ménage sans IA (memory_review).
  v1.get('/review', async (c) => {
    const q = c.req.query();
    return c.json(await bus.review(c.get('principal'), { ...(q.prefix ? { prefix: q.prefix } : {}) }));
  });

  // Recherche dans le contenu (memory_search).
  v1.get('/search', async (c) => {
    const q = c.req.query();
    if (!q.q) throw new KernoError('INVALID_ARGUMENT', 'q is required');
    const limit = intParam(q.limit, 'limit');
    return c.json(
      await bus.search(c.get('principal'), {
        query: q.q,
        ...(q.prefix ? { prefix: q.prefix } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    );
  });

  // Historique des versions d'un topic et différences (memory_history / memory_diff).
  v1.get('/history/*', async (c) => {
    const q = c.req.query();
    const limit = intParam(q.limit, 'limit');
    const before = intParam(q.before_version, 'before_version');
    return c.json(
      await bus.history(c.get('principal'), {
        topic: topicFromUrl(c, '', '/v1/history/'),
        ...(limit !== undefined ? { limit } : {}),
        ...(before !== undefined ? { before_version: before } : {}),
      }),
    );
  });

  v1.get('/diff/*', async (c) => {
    const q = c.req.query();
    const from = intParam(q.from_version, 'from_version');
    const to = intParam(q.to_version, 'to_version');
    const ctx = intParam(q.context, 'context');
    const r = await bus.diff(c.get('principal'), {
      topic: topicFromUrl(c, '', '/v1/diff/'),
      ...(from !== undefined ? { from_version: from } : {}),
      ...(to !== undefined ? { to_version: to } : {}),
      ...(ctx !== undefined ? { context: ctx } : {}),
    });
    if ((c.req.header('accept') ?? '').includes('text/x-diff'))
      return c.body(r.unified, 200, { 'content-type': 'text/x-diff; charset=utf-8' });
    return c.json(r);
  });

  v1.put('/topics/*', async (c) => {
    const p = c.get('principal');
    const b = await jsonBody(c);
    let expected = typeof b.expected_version === 'number' ? b.expected_version : undefined;
    const ifMatch = c.req.header('if-match');
    const ifNone = c.req.header('if-none-match');
    let fromHeader: number | undefined;
    if (ifMatch) {
      const m = /^"v(\d+)"$/.exec(ifMatch.trim());
      if (!m) throw new KernoError('INVALID_ARGUMENT', 'If-Match must be "v<version>"');
      fromHeader = Number(m[1]);
    } else if (ifNone?.trim() === '*') fromHeader = 0;
    if (fromHeader !== undefined) {
      if (expected !== undefined && expected !== fromHeader)
        throw new KernoError('INVALID_ARGUMENT', 'If-Match and expected_version differ');
      expected = fromHeader;
    }
    if (typeof b.content !== 'string') throw new KernoError('INVALID_ARGUMENT', 'content must be a string');
    const r = await bus.write(p, {
      topic: topicFromUrl(c, ''),
      content: b.content,
      ...(typeof b.content_type === 'string' ? { content_type: b.content_type } : {}),
      ...(expected !== undefined ? { expected_version: expected } : {}),
      ...(typeof b.ttl_seconds === 'number' ? { ttl_seconds: b.ttl_seconds } : {}),
      ...(typeof b.claim_token === 'string' ? { claim_token: b.claim_token } : {}),
      ...(b.override_claim === true ? { override_claim: true } : {}),
      ...(b.meta !== undefined ? { meta: b.meta as Record<string, unknown> } : {}),
      ...(typeof b.consolidated_through === 'string' ? { consolidated_through: b.consolidated_through } : {}),
      ...(Array.isArray(b.supersedes) ? { supersedes: b.supersedes as string[] } : {}),
    });
    return c.json(r, r.previous_version === 0 ? 201 : 200, { etag: `"v${r.version}"` });
  });

  v1.delete('/topics/*', async (c) => {
    const p = c.get('principal');
    if (rawPath(c).endsWith('/claim')) {
      const b = await jsonBody(c);
      return c.json(
        await bus.release(p, {
          topic: topicFromUrl(c, '/claim'),
          ...(typeof b.claim_token === 'string' ? { claim_token: b.claim_token } : {}),
          ...(b.override === true ? { override: true } : {}),
        }),
      );
    }
    const ifMatch = c.req.header('if-match');
    let expected: number | undefined;
    if (ifMatch) {
      const m = /^"v(\d+)"$/.exec(ifMatch.trim());
      if (!m) throw new KernoError('INVALID_ARGUMENT', 'If-Match must be "v<version>"');
      expected = Number(m[1]);
    }
    const tok = c.req.query('claim_token');
    return c.json(
      await bus.delete(p, {
        topic: topicFromUrl(c, ''),
        ...(expected !== undefined ? { expected_version: expected } : {}),
        ...(tok ? { claim_token: tok } : {}),
        ...(c.req.query('override_claim') === 'true' ? { override_claim: true } : {}),
      }),
    );
  });

  v1.get('/assemble', async (c) => {
    const q = c.req.query();
    if (!q.prefix) throw new KernoError('INVALID_ARGUMENT', 'prefix is required');
    const max = intParam(q.max_topics, 'max_topics');
    const hd = boolParam(q.headings);
    const im = boolParam(q.include_metadata);
    const r = await bus.assemble(c.get('principal'), {
      prefix: q.prefix,
      ...(max !== undefined ? { max_topics: max } : {}),
      ...(hd !== undefined ? { headings: hd } : {}),
      ...(im !== undefined ? { include_metadata: im } : {}),
    });
    if ((c.req.header('accept') ?? '').includes('text/markdown')) {
      return c.body(r.markdown, 200, {
        'content-type': 'text/markdown; charset=utf-8',
        'x-kerno-truncated': String(r.truncated),
      });
    }
    return c.json(r);
  });

  /** Libère le créneau d'export avant d'émettre la dernière ligne : un client qui enchaîne deux
   * exports ne voit jamais le verrou du précédent, quel que soit le stockage. */
  async function* releaseBeforeLast(src: AsyncGenerator<string>, release: () => Promise<void>) {
    let prev: string | undefined;
    for await (const chunk of src) {
      if (prev !== undefined) yield prev;
      prev = chunk;
    }
    await release();
    if (prev !== undefined) yield prev;
  }

  const streamExport = async (c: Context<Env>, p: Principal, opts: ExportOptions) => {
    const release = await acquireExportSlot(bus, p.orgId);
    const fmt = opts.format ?? 'jsonl';
    const date = new Date().toISOString().slice(0, 10);
    let node: Readable;
    try {
      if (fmt === 'zip') node = exportZip(bus, p, opts);
      else {
        // Petit export (≤ 256 Kio) : lu entièrement et créneau libéré AVANT la réponse, donc un
        // client qui enchaîne deux exports ne voit jamais le verrou du précédent. Au-delà : flux.
        const src = exportJsonl(bus, p, opts);
        const head: string[] = [];
        let size = 0;
        let done = false;
        while (size < 256 * 1024) {
          const n = await src.next();
          if (n.done) {
            done = true;
            break;
          }
          head.push(n.value);
          size += n.value.length;
        }
        if (done) await release();
        node = Readable.from(
          done
            ? head
            : releaseBeforeLast(
                (async function* () {
                  yield* head;
                  yield* src;
                })(),
                release,
              ),
        );
      }
    } catch (e) {
      await release();
      throw e;
    }
    node.once('close', () => void release());
    node.once('error', () => void release());
    return new Response(Readable.toWeb(node) as ReadableStream, {
      status: 200,
      headers: {
        'content-type': fmt === 'zip' ? 'application/zip' : 'application/x-ndjson',
        'content-disposition': `attachment; filename="kerno-${p.orgSlug}-${date}.${fmt === 'zip' ? 'zip' : 'jsonl'}"`,
        'x-request-id': c.get('rid'),
      },
    });
  };

  const exportOpts = (q: Record<string, string>): ExportOptions => {
    if (q.format && q.format !== 'zip' && q.format !== 'jsonl')
      throw new KernoError('INVALID_ARGUMENT', 'format must be zip or jsonl');
    const o: ExportOptions = { prefix: q.prefix ?? '*', format: (q.format as 'zip' | 'jsonl') ?? 'jsonl' };
    const ie = boolParam(q.include_events);
    const is = boolParam(q.include_shared);
    if (ie !== undefined) o.include_events = ie;
    if (is !== undefined) o.include_shared = is;
    return o;
  };

  v1.get('/export', async (c) => {
    const p = c.get('principal');
    const opts = exportOpts(c.req.query());
    await bus.scopeOf(p, opts.prefix ?? '*'); // validation du motif avant d'ouvrir le flux
    await bus.admit(p, 'x', 1, false);
    return streamExport(c, p, opts);
  });

  v1.get('/export/download/:token', async (c) => {
    const { principal, options } = await o.exportTokens.redeem(bus, c.req.param('token'));
    await bus.admit(principal, 'x', 1, false);
    return streamExport(c, principal, options);
  });

  v1.post('/import', async (c) => {
    const mode = c.req.query('mode') ?? 'create_only';
    if (mode !== 'create_only' && mode !== 'overwrite')
      throw new KernoError('INVALID_ARGUMENT', 'mode must be create_only or overwrite');
    const body = c.req.raw.body;
    if (!body) throw new KernoError('INVALID_ARGUMENT', 'empty body');
    const rep = await importJsonl(
      bus,
      c.get('principal'),
      splitLines(body as unknown as AsyncIterable<Uint8Array>),
      mode,
    );
    return c.json(rep);
  });

  app.route('/v1', v1);
  return app;
}
