/**
 * Serveur d'autorisation OAuth 2.1 pour les clients MCP (connecteurs Claude, ChatGPT, Codex,
 * Cursor…) : métadonnées RFC 8414, enregistrement dynamique RFC 7591, documents de métadonnées
 * de client (CIMD, client_id = URL https), code d'autorisation + PKCE S256 obligatoire, jetons
 * opaques à rotation (réutilisation d'un jeton de rafraîchissement = autorisation révoquée),
 * révocation RFC 7009, indicateur de ressource RFC 8707 (une seule ressource : le serveur MCP).
 *
 * Le consentement se fait dans la console (session Better Auth) : l'utilisateur choisit l'espace par
 * défaut et le niveau d'accès. À l'échange du code, une clé API ordinaire est créée pour lui avec ces
 * scopes : le data plane traite ensuite le jeton d'accès comme cette clé (droits, débit, audit,
 * facturation), et révoquer la clé dans la console coupe la connexion.
 *
 * Le connecteur accède aussi aux autres espaces dont l'utilisateur est membre (adressés '@slug/…') :
 * chacun reçoit sa propre clé (mêmes scopes, ou lecture seule si le rôle ne permet pas plus),
 * enregistrée dans kerno.oauth_grant_spaces. Synchronisation à l'échange du code et à chaque
 * rafraîchissement (espaces rejoints depuis) ; quitter un espace supprime sa clé en cascade ; révoquer
 * dans la console la clé d'un espace secondaire retire seulement cet espace.
 */
import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import {
  generateOAuthToken,
  hashOAuthToken,
  isOAuthToken,
  KernoError,
  OAUTH_ACCESS_PREFIX,
  OAUTH_CODE_PREFIX,
  OAUTH_REFRESH_PREFIX,
} from '@kerno/core';
import { type pg, withOrg } from '@kerno/db';
import type { Context, Hono } from 'hono';
import type { Env, Helpers } from './app.ts';
import type { ControlService, ScopeInput } from './service.ts';

export interface OAuthOptions {
  cp: ControlService;
  pool: pg.Pool;
  /** Rôle PostgreSQL du control plane (kerno_control). */
  role?: string;
  /** Émetteur : origine publique de la console (https://console.kerno.md). */
  issuer: string;
  /** Ressource protégée : URL publique du serveur MCP (https://api.kerno.md/mcp). */
  resource: string;
  /** Lecture d'un document de métadonnées de client (CIMD) ; par défaut, HTTPS durci (anti-SSRF). */
  fetchClientMetadata?: (url: string) => Promise<unknown>;
  clock?: () => Date;
  log?: (e: unknown) => void;
}

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 60 * 86_400;
const CODE_TTL_S = 60;
const REQUEST_TTL_S = 600;
const CIMD_TTL_S = 86_400;
const CIMD_STALE_S = 7 * 86_400;

/** Niveaux d'accès proposés au consentement, sur tout l'espace choisi. */
export const ACCESS_LEVELS: Record<'write' | 'read', ScopeInput[]> = {
  write: [{ pattern: '*', perms: ['read', 'write', 'append', 'claim'] }],
  read: [{ pattern: '*', perms: ['read'] }],
};

/**
 * Famille d'assistant d'un client OAuth, pour la mesure d'usage : le nom déclaré par le client est
 * libre, seule une famille connue est transmise (jamais le nom ni l'URL du client).
 */
const AGENT_FAMILIES: [string, RegExp][] = [
  ['claude', /claude|anthropic/i],
  ['chatgpt', /chatgpt|openai|codex/i],
  ['gemini', /gemini|antigravity|google/i],
  ['cursor', /cursor/i],
  ['vscode', /vs ?code|visual studio|copilot/i],
  ['windsurf', /windsurf|codeium/i],
  ['mistral', /mistral|le ?chat/i],
  ['meta', /\bmeta\b|muse/i],
];
export function agentFamily(name: string, clientId = ''): string {
  for (const [family, re] of AGENT_FAMILIES) if (re.test(name) || re.test(clientId)) return family;
  return 'other';
}

// ------------------------------------------------------------------ validation

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const FORBIDDEN_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ftp:']);

/**
 * URI de redirection acceptable : https, http en boucle locale (RFC 8252 §7.3) ou schéma privé
 * d'application (cursor://, vscode://…, RFC 8252 §7.1). Jamais de fragment.
 */
export function validRedirectUri(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (u.hash || v.includes('#')) return false;
  if (u.protocol === 'https:') return !!u.hostname;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname);
  if (FORBIDDEN_SCHEMES.has(u.protocol)) return false;
  return /^[a-z][a-z0-9+.-]{1,63}:$/.test(u.protocol);
}

/** Correspondance exacte, sauf le port des redirections http en boucle locale (RFC 8252 §7.3). */
export function redirectMatches(registered: string, asked: string): boolean {
  if (registered === asked) return true;
  try {
    const a = new URL(registered);
    const b = new URL(asked);
    return (
      a.protocol === 'http:' &&
      b.protocol === 'http:' &&
      // localhost, 127.0.0.1 et [::1] sont interchangeables (Claude Code s'enregistre avec l'un
      // et peut revenir par l'autre), le port est libre (RFC 8252 §7.3).
      LOOPBACK.has(a.hostname) &&
      LOOPBACK.has(b.hostname) &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

/** client_id CIMD : URL https avec un chemin, sans fragment ni identifiants. */
export function isCimdClientId(v: string): boolean {
  if (!v.startsWith('https://') || v.length > 2048) return false;
  try {
    const u = new URL(v);
    return u.pathname.length > 1 && !u.hash && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

/** Adresse IP publique (refuse boucle locale, privées, lien local, CGNAT, multicast, réservées). */
export function isPublicAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && (b === 168 || ip.startsWith('192.0.0.') || ip.startsWith('192.0.2.'))) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    if (ip.startsWith('198.51.100.') || ip.startsWith('203.0.113.')) return false;
    return true;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return false;
    const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (m) return isPublicAddress(m[1]!);
    if (/^(fc|fd|fe[89ab]|ff)/.test(s)) return false;
    if (s.startsWith('2001:db8') || s.startsWith('64:ff9b') || s.startsWith('100:')) return false;
    return true;
  }
  return false;
}

/**
 * Résolution DNS figée sur une adresse déjà vérifiée (anti-SSRF). Node ≥ 20 (autoSelectFamily)
 * appelle lookup avec { all: true } et attend alors un tableau : on répond dans les deux formes.
 */
export function pinnedLookup(address: string, family: number) {
  return (_h: string, o: { all?: boolean } | undefined, cb: (...a: unknown[]) => void) =>
    o?.all ? cb(null, [{ address, family }]) : cb(null, address, family);
}

/**
 * Lecture d'un document CIMD : HTTPS uniquement, adresse résolue vérifiée puis épinglée (pas de
 * rebinding DNS), sans redirection, 5 s et 64 Ko au plus.
 */
export async function fetchClientMetadataSafely(url: string): Promise<unknown> {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await dnsLookup(host, { all: true });
  const ok = addrs.find((a) => isPublicAddress(a.address));
  if (!ok || addrs.some((a) => !isPublicAddress(a.address)))
    throw new Error('client metadata host resolves to a non-public address');
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      u,
      {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': 'Kerno-OAuth/1.0 (+https://kerno.md)' },
        timeout: 5000,
        lookup: pinnedLookup(ok.address, ok.family) as never,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`client metadata: HTTP ${res.statusCode}`));
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 65_536) {
            req.destroy(new Error('client metadata too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            reject(new Error('client metadata is not JSON'));
          }
        });
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('client metadata timeout')));
    req.on('error', reject);
    req.end();
  });
}

// ------------------------------------------------------------------ assertions signées (RFC 7523)

const JWT_BEARER_ASSERTION = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const JWT_ALGS = ['RS256', 'PS256', 'ES256'];
const ASSERTION_MAX_S = 600;
const JWKS_TTL_MS = 3_600_000;

type Jwk = { kty?: string; kid?: string; use?: string; alg?: string; crv?: string; [k: string]: unknown };

/** sub (à défaut iss) d'une assertion, sans la vérifier : sert seulement à trouver le client. */
export function jwtSubject(jwt: string): string | undefined {
  try {
    const c = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8'));
    const v = c?.sub ?? c?.iss;
    return typeof v === 'string' && v.length <= 2048 ? v : undefined;
  } catch {
    return undefined;
  }
}

function jwkFits(k: Jwk, alg: string) {
  if (k.use && k.use !== 'sig') return false;
  if (k.alg && k.alg !== alg) return false;
  return alg === 'ES256' ? k.kty === 'EC' && k.crv === 'P-256' : k.kty === 'RSA';
}

export function verifyJws(alg: string, jwk: Jwk, data: Buffer, sig: Buffer): boolean {
  const key = createPublicKey({ key: jwk as never, format: 'jwk' });
  if (alg === 'ES256') return cryptoVerify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, sig);
  if (alg === 'PS256')
    return cryptoVerify('sha256', data, { key, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: 32 }, sig);
  return cryptoVerify('sha256', data, key, sig);
}

const b64urlSha256 = (s: string) => createHash('sha256').update(s).digest('base64url');
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

interface ClientRow {
  client_id: string;
  kind: 'dcr' | 'cimd';
  client_name: string;
  client_uri: string | null;
  redirect_uris: string[];
  auth_method: 'none' | 'client_secret_post' | 'client_secret_basic' | 'private_key_jwt';
  secret_hash: Buffer | null;
  jwks_uri: string | null;
  public_ok: boolean;
  fetched_at: Date | null;
}

const esc = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const str = (v: unknown, max = 2048) => (typeof v === 'string' && v.length <= max ? v : undefined);

// ------------------------------------------------------------------ serveur

export class OAuthServer {
  readonly issuer: string;
  readonly resource: string;
  private readonly now: () => Date;
  private readonly fetchMeta: (url: string) => Promise<unknown>;
  private readonly jwksCache = new Map<string, { at: number; keys: Jwk[] }>();
  private readonly seenJti = new Map<string, number>();

  constructor(private readonly o: OAuthOptions) {
    this.issuer = o.issuer.replace(/\/+$/, '');
    this.resource = o.resource.replace(/\/+$/, '');
    this.now = o.clock ?? (() => new Date());
    this.fetchMeta = o.fetchClientMetadata ?? fetchClientMetadataSafely;
  }

  private q<T>(fn: (c: pg.PoolClient) => Promise<T>) {
    return withOrg(this.o.pool, null, fn, this.o.role);
  }

  metadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: `${this.issuer}/oauth/authorize`,
      token_endpoint: `${this.issuer}/oauth/token`,
      registration_endpoint: `${this.issuer}/oauth/register`,
      revocation_endpoint: `${this.issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
        'private_key_jwt',
      ],
      token_endpoint_auth_signing_alg_values_supported: JWT_ALGS,
      revocation_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
        'private_key_jwt',
      ],
      revocation_endpoint_auth_signing_alg_values_supported: JWT_ALGS,
      scopes_supported: ['kerno'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      service_documentation: 'https://kerno.md',
    };
  }

  /** Ressource demandée (RFC 8707) : absente, ou l'URL du serveur MCP (barre finale tolérée). */
  private checkResource(v: unknown) {
    if (v === undefined || v === null || v === '') return this.resource;
    if (typeof v === 'string' && v.replace(/\/+$/, '') === this.resource) return this.resource;
    throw new OAuthError('invalid_target', 'unknown resource');
  }

  // ---------------------------------------------------------- clients

  async register(b: Record<string, unknown>) {
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(validRedirectUri))
      throw new OAuthError('invalid_redirect_uri', 'redirect_uris must be 1 to 10 valid redirect URIs');
    const method = (b.token_endpoint_auth_method ?? 'none') as string;
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method))
      throw new OAuthError('invalid_client_metadata', 'unsupported token_endpoint_auth_method');
    const grants = (b.grant_types ?? ['authorization_code', 'refresh_token']) as unknown;
    if (!Array.isArray(grants) || !grants.every((g) => g === 'authorization_code' || g === 'refresh_token'))
      throw new OAuthError('invalid_client_metadata', 'unsupported grant_types');
    const responses = (b.response_types ?? ['code']) as unknown;
    if (!Array.isArray(responses) || !responses.every((r) => r === 'code'))
      throw new OAuthError('invalid_client_metadata', 'unsupported response_types');
    const name = (str(b.client_name, 200) ?? '').trim() || 'Client MCP';
    const clientUri = str(b.client_uri);
    if (clientUri !== undefined && !/^https:\/\//.test(clientUri))
      throw new OAuthError('invalid_client_metadata', 'client_uri must be https');
    const clientId = `mcp_${randomBytes(18).toString('base64url')}`;
    const secret = method === 'none' ? null : `mb_ocs_${randomBytes(32).toString('base64url')}`;
    await this.q((c) =>
      c.query(
        `INSERT INTO kerno.oauth_clients (client_id, kind, client_name, client_uri, redirect_uris, auth_method, secret_hash)
         VALUES ($1, 'dcr', $2, $3, $4, $5, $6)`,
        [clientId, name, clientUri ?? null, uris, method, secret ? hashOAuthToken(secret) : null],
      ),
    );
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(this.now().getTime() / 1000),
      client_name: name,
      ...(clientUri ? { client_uri: clientUri } : {}),
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    };
  }

  /** Client enregistré, ou document CIMD lu (et mis en cache 24 h). */
  async client(clientId: unknown): Promise<ClientRow> {
    if (typeof clientId !== 'string' || !clientId)
      throw new OAuthError('invalid_client', 'missing client_id', 401);
    const r = await this.q((c) =>
      c.query<ClientRow>('SELECT * FROM kerno.oauth_clients WHERE client_id = $1', [clientId]),
    );
    const row = r.rows[0];
    if (row?.kind === 'dcr') return row;
    if (!isCimdClientId(clientId)) throw new OAuthError('invalid_client', 'unknown client', 401);
    const age = row?.fetched_at ? (this.now().getTime() - row.fetched_at.getTime()) / 1000 : Infinity;
    if (row && age < CIMD_TTL_S) return row;
    let doc: Record<string, unknown>;
    try {
      doc = (await this.fetchMeta(clientId)) as Record<string, unknown>;
    } catch (e) {
      this.o.log?.({ msg: 'cimd fetch failed', client_id: clientId, err: String(e) });
      if (row && age < CIMD_STALE_S) return row;
      throw new OAuthError('invalid_client', 'client metadata document could not be fetched', 401);
    }
    if (!doc || typeof doc !== 'object' || doc.client_id !== clientId)
      throw new OAuthError('invalid_client', 'client metadata client_id mismatch', 401);
    const uris = doc.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(validRedirectUri))
      throw new OAuthError('invalid_client', 'client metadata has invalid redirect_uris', 401);
    const method = (doc.token_endpoint_auth_method ?? 'none') as string;
    if (method !== 'none' && method !== 'private_key_jwt')
      throw new OAuthError(
        'invalid_client',
        'metadata documents must use token_endpoint_auth_method none or private_key_jwt',
        401,
      );
    const jwksUri = method === 'private_key_jwt' ? str(doc.jwks_uri) : undefined;
    if (method === 'private_key_jwt' && !(jwksUri && isCimdClientId(jwksUri)))
      throw new OAuthError('invalid_client', 'private_key_jwt requires an https jwks_uri', 401);
    const alg = doc.token_endpoint_auth_signing_alg;
    if (alg !== undefined && !(JWT_ALGS as unknown[]).includes(alg))
      throw new OAuthError('invalid_client', 'unsupported token_endpoint_auth_signing_alg', 401);
    const supported = doc.token_endpoint_auth_methods_supported;
    const publicOk = method === 'none' || (Array.isArray(supported) && supported.includes('none'));
    const name = (str(doc.client_name, 200) ?? '').trim() || new URL(clientId).hostname;
    const clientUri = str(doc.client_uri);
    const up = await this.q((c) =>
      c.query<ClientRow>(
        `INSERT INTO kerno.oauth_clients
           (client_id, kind, client_name, client_uri, redirect_uris, auth_method, jwks_uri, public_ok, fetched_at)
         VALUES ($1, 'cimd', $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (client_id) DO UPDATE SET client_name = EXCLUDED.client_name, client_uri = EXCLUDED.client_uri,
           redirect_uris = EXCLUDED.redirect_uris, auth_method = EXCLUDED.auth_method,
           jwks_uri = EXCLUDED.jwks_uri, public_ok = EXCLUDED.public_ok, fetched_at = EXCLUDED.fetched_at
         WHERE kerno.oauth_clients.kind = 'cimd'
         RETURNING *`,
        [
          clientId,
          name,
          clientUri && /^https:\/\//.test(clientUri) ? clientUri : null,
          uris,
          method,
          jwksUri ?? null,
          publicOk,
          this.now(),
        ],
      ),
    );
    if (!up.rows[0]) throw new OAuthError('invalid_client', 'unknown client', 401);
    return up.rows[0];
  }

  /** Authentification du client au point de jeton / de révocation. */
  private async authClient(c: Context<Env>, b: Record<string, string>): Promise<ClientRow> {
    let id = b.client_id;
    let secret = b.client_secret;
    const h = c.req.header('authorization');
    if (h?.startsWith('Basic ')) {
      const raw = Buffer.from(h.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i > 0) {
        id = decodeURIComponent(raw.slice(0, i));
        secret = decodeURIComponent(raw.slice(i + 1));
      }
    }
    const assertion = b.client_assertion;
    if (assertion !== undefined || b.client_assertion_type !== undefined) {
      if (b.client_assertion_type !== JWT_BEARER_ASSERTION || typeof assertion !== 'string')
        throw new OAuthError('invalid_client', 'unsupported client_assertion_type', 401);
      const claimed = jwtSubject(assertion);
      if (!claimed || (id && id !== claimed))
        throw new OAuthError('invalid_client', 'client authentication failed', 401);
      const cl = await this.client(claimed);
      if (cl.auth_method !== 'private_key_jwt' || !cl.jwks_uri)
        throw new OAuthError('invalid_client', 'client authentication failed', 401);
      await this.verifyAssertion(cl, assertion);
      return cl;
    }
    const cl = await this.client(id);
    if (cl.auth_method === 'none') return cl;
    if (cl.auth_method === 'private_key_jwt') {
      if (cl.public_ok) return cl;
      throw new OAuthError('invalid_client', 'client_assertion is required', 401);
    }
    if (!secret || !cl.secret_hash)
      throw new OAuthError('invalid_client', 'client authentication failed', 401);
    const got = hashOAuthToken(secret);
    if (!timingSafeEqual(got, cl.secret_hash))
      throw new OAuthError('invalid_client', 'client authentication failed', 401);
    return cl;
  }

  /**
   * Assertion du client (RFC 7523 §3) : iss = sub = client_id, aud = point de jeton ou émetteur,
   * expiration courte, jti à usage unique (mémoire de l'instance), signature vérifiée avec les clés
   * publiques du jwks_uri déclaré (lues comme les documents CIMD, cache 1 h, relues si kid inconnu).
   */
  private async verifyAssertion(cl: ClientRow, jwt: string) {
    const fail = (why: string): never => {
      this.o.log?.({ msg: 'client assertion rejected', client_id: cl.client_id, why });
      throw new OAuthError('invalid_client', 'client authentication failed', 401);
    };
    const parts = jwt.split('.');
    if (parts.length !== 3) fail('malformed');
    let header: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8'));
      claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    } catch {
      return fail('malformed');
    }
    const alg = header.alg as string;
    if (!(JWT_ALGS as string[]).includes(alg)) fail('alg');
    const now = Math.floor(this.now().getTime() / 1000);
    if (claims.iss !== cl.client_id || claims.sub !== cl.client_id) fail('iss/sub');
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    const okAud = new Set([this.issuer, `${this.issuer}/oauth/token`, `${this.issuer}/oauth/revoke`]);
    if (!auds.some((a) => typeof a === 'string' && okAud.has(a.replace(/\/+$/, '')))) fail('aud');
    const exp = claims.exp;
    if (typeof exp !== 'number' || exp < now - 30 || exp > now + ASSERTION_MAX_S) fail('exp');
    if (typeof claims.iat === 'number' && claims.iat > now + 60) fail('iat');
    if (typeof claims.nbf === 'number' && claims.nbf > now + 60) fail('nbf');
    const jti = claims.jti;
    if (typeof jti !== 'string' || !jti || jti.length > 256) fail('jti');
    const kid = typeof header.kid === 'string' ? header.kid : undefined;
    let keys = await this.jwks(cl.jwks_uri!, false);
    if (kid && !keys.some((k) => k.kid === kid)) keys = await this.jwks(cl.jwks_uri!, true);
    const candidates = keys.filter((k) => (!kid || k.kid === kid) && jwkFits(k, alg));
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2]!, 'base64url');
    const valid = candidates.some((k) => {
      try {
        return verifyJws(alg, k, data, sig);
      } catch {
        return false;
      }
    });
    if (!valid) fail('signature');
    const seenKey = `${cl.client_id} ${jti}`;
    for (const [k, until] of this.seenJti) if (until < now) this.seenJti.delete(k);
    if (this.seenJti.has(seenKey)) fail('replay');
    this.seenJti.set(seenKey, (exp as number) + 30);
  }

  private async jwks(uri: string, force: boolean): Promise<Jwk[]> {
    const hit = this.jwksCache.get(uri);
    const now = this.now().getTime();
    if (hit && !force && now - hit.at < JWKS_TTL_MS) return hit.keys;
    if (hit && force && now - hit.at < 30_000) return hit.keys;
    try {
      const doc = (await this.fetchMeta(uri)) as { keys?: unknown };
      const keys = Array.isArray(doc?.keys)
        ? (doc.keys.filter((k) => k && typeof k === 'object') as Jwk[])
        : [];
      this.jwksCache.set(uri, { at: now, keys });
      return keys;
    } catch (e) {
      this.o.log?.({ msg: 'jwks fetch failed', jwks_uri: uri, err: String(e) });
      if (hit) return hit.keys;
      throw new OAuthError('invalid_client', 'client keys could not be fetched', 401);
    }
  }

  // ---------------------------------------------------------- autorisation

  /**
   * GET /oauth/authorize. Erreur sur le client ou l'URI de redirection : page d'erreur (jamais de
   * redirection vers une adresse non vérifiée). Autres erreurs : redirection avec `error`.
   */
  async authorize(q: Record<string, string | undefined>): Promise<{ redirect: string } | { page: string }> {
    let cl: ClientRow;
    try {
      cl = await this.client(q.client_id);
    } catch (e) {
      return { page: e instanceof OAuthError ? e.description : 'unknown client' };
    }
    let redirect = q.redirect_uri;
    if (!redirect) {
      if (cl.redirect_uris.length !== 1) return { page: 'redirect_uri is required' };
      redirect = cl.redirect_uris[0]!;
    } else if (!cl.redirect_uris.some((r) => redirectMatches(r, redirect!)) || !validRedirectUri(redirect))
      return { page: 'redirect_uri is not registered for this client' };
    const back = (error: string, description: string) => ({
      redirect: this.withParams(redirect!, { error, error_description: description, state: q.state }),
    });
    if (q.response_type !== 'code') return back('unsupported_response_type', 'response_type must be code');
    if (!q.code_challenge || !CHALLENGE_RE.test(q.code_challenge))
      return back('invalid_request', 'code_challenge (S256) is required');
    if (q.code_challenge_method !== 'S256')
      return back('invalid_request', 'code_challenge_method must be S256');
    let resource: string;
    try {
      resource = this.checkResource(q.resource);
    } catch {
      return back('invalid_target', 'unknown resource');
    }
    if (q.state !== undefined && q.state.length > 2048) return back('invalid_request', 'state is too long');
    const id = randomBytes(24).toString('base64url');
    await this.q(async (c) => {
      await c.query('DELETE FROM kerno.oauth_requests WHERE expires_at < now()');
      await c.query(
        `INSERT INTO kerno.oauth_requests (id, client_id, redirect_uri, state, code_challenge, resource, scope, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          cl.client_id,
          redirect,
          q.state ?? null,
          q.code_challenge,
          resource,
          q.scope?.slice(0, 500) ?? null,
          new Date(this.now().getTime() + REQUEST_TTL_S * 1000),
        ],
      );
    });
    return { redirect: `${this.issuer}/autoriser/${id}` };
  }

  private withParams(uri: string, p: Record<string, string | undefined>) {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(p)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set('iss', this.issuer);
    return u.toString();
  }

  private async pending(id: string) {
    const r = await this.q((c) =>
      c.query<{
        id: string;
        client_id: string;
        redirect_uri: string;
        state: string | null;
        code_challenge: string;
        resource: string;
        expires_at: Date;
        client_name: string;
        client_uri: string | null;
        kind: 'dcr' | 'cimd';
      }>(
        `SELECT r.*, c.client_name, c.client_uri, c.kind FROM kerno.oauth_requests r
           JOIN kerno.oauth_clients c ON c.client_id = r.client_id
          WHERE r.id = $1 AND r.expires_at > $2`,
        [id, this.now()],
      ),
    );
    const row = r.rows[0];
    if (!row) throw new KernoError('NOT_FOUND', 'authorization request not found or expired');
    return row;
  }

  /** Demande en attente, telle que présentée à l'utilisateur sur la page de consentement. */
  async describe(userId: string, id: string) {
    const r = await this.pending(id);
    const redirectHost = (() => {
      const u = new URL(r.redirect_uri);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : u.protocol.replace(/:$/, '');
    })();
    return {
      client: {
        name: r.client_name,
        uri: r.client_uri,
        // CIMD : l'identité du client est un domaine qui publie lui-même ses métadonnées.
        verified_domain: r.kind === 'cimd' ? new URL(r.client_id).hostname : null,
      },
      redirect_host: redirectHost,
      expires_at: r.expires_at.toISOString(),
      orgs: await this.o.cp.listMyOrgs(userId),
    };
  }

  async approve(userId: string, id: string, b: Record<string, unknown>) {
    const r = await this.pending(id);
    const orgId = b.org_id;
    const access = b.access === 'read' ? 'read' : b.access === 'write' ? 'write' : null;
    if (typeof orgId !== 'string' || !access)
      throw new KernoError('INVALID_ARGUMENT', 'org_id and access are required');
    const scopes = ACCESS_LEVELS[access];
    await this.o.cp.checkOwnKeyScopes(userId, orgId, scopes);
    const code = generateOAuthToken(OAUTH_CODE_PREFIX);
    const now = this.now();
    await this.q(async (c) => {
      const del = await c.query('DELETE FROM kerno.oauth_requests WHERE id = $1', [id]);
      if (!del.rowCount) throw new KernoError('NOT_FOUND', 'authorization request not found or expired');
      await c.query(
        `INSERT INTO kerno.oauth_grants (client_id, user_id, org_id, scopes, resource, code_hash, code_challenge,
           redirect_uri, code_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          r.client_id,
          userId,
          orgId,
          JSON.stringify(scopes),
          r.resource,
          hashOAuthToken(code),
          r.code_challenge,
          r.redirect_uri,
          new Date(now.getTime() + CODE_TTL_S * 1000),
        ],
      );
    });
    return { redirect_to: this.withParams(r.redirect_uri, { code, state: r.state ?? undefined }) };
  }

  async deny(id: string) {
    const r = await this.pending(id);
    await this.q((c) => c.query('DELETE FROM kerno.oauth_requests WHERE id = $1', [id]));
    return {
      redirect_to: this.withParams(r.redirect_uri, {
        error: 'access_denied',
        error_description: 'the user denied the request',
        state: r.state ?? undefined,
      }),
    };
  }

  // ---------------------------------------------------------- jetons

  async token(c: Context<Env>, b: Record<string, string>) {
    const cl = await this.authClient(c, b);
    if (b.grant_type === 'authorization_code') return this.exchangeCode(cl, b);
    if (b.grant_type === 'refresh_token') return this.refresh(cl, b);
    throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
  }

  private async exchangeCode(cl: ClientRow, b: Record<string, string>) {
    const bad = (d: string) => new OAuthError('invalid_grant', d);
    if (!b.code || !isOAuthToken(b.code, OAUTH_CODE_PREFIX)) throw bad('invalid code');
    if (!b.code_verifier || !VERIFIER_RE.test(b.code_verifier)) throw bad('invalid code_verifier');
    const now = this.now();
    const g = (
      await this.q((c) =>
        c.query<{
          id: string;
          client_id: string;
          user_id: string;
          org_id: string;
          scopes: ScopeInput[];
          resource: string;
          code_challenge: string;
          redirect_uri: string;
          code_expires_at: Date;
          code_used_at: Date | null;
          revoked_at: Date | null;
        }>('SELECT * FROM kerno.oauth_grants WHERE code_hash = $1', [hashOAuthToken(b.code!)]),
      )
    ).rows[0];
    if (!g || g.client_id !== cl.client_id) throw bad('invalid code');
    if (g.code_used_at || g.revoked_at) {
      // Code rejoué : tout ce qui a été émis avec lui est révoqué (OAuth 2.1 §4.1.3).
      await this.revokeGrant(g.id);
      throw bad('code already used');
    }
    if (g.code_expires_at <= now) throw bad('code expired');
    if (b.redirect_uri !== undefined && b.redirect_uri !== g.redirect_uri) throw bad('redirect_uri mismatch');
    if (b.resource !== undefined && this.checkResource(b.resource) !== g.resource)
      throw new OAuthError('invalid_target', 'resource mismatch');
    const expected = Buffer.from(g.code_challenge);
    const got = Buffer.from(b64urlSha256(b.code_verifier));
    if (expected.length !== got.length || !timingSafeEqual(expected, got))
      throw bad('PKCE verification failed');
    const used = await this.q((c) =>
      c.query('UPDATE kerno.oauth_grants SET code_used_at = $2 WHERE id = $1 AND code_used_at IS NULL', [
        g.id,
        now,
      ]),
    );
    if (!used.rowCount) {
      await this.revokeGrant(g.id);
      throw bad('code already used');
    }
    let key: { id: string };
    try {
      key = await this.o.cp.createApiKey(g.user_id, g.org_id, {
        name: `Connecteur ${cl.client_name}`.slice(0, 100),
        scopes: g.scopes,
      });
    } catch (e) {
      this.o.log?.({ msg: 'oauth key creation failed', err: String(e) });
      await this.revokeGrant(g.id);
      throw bad('the authorization is no longer valid');
    }
    await this.q(async (c) => {
      await c.query('UPDATE kerno.oauth_grants SET api_key_id = $2 WHERE id = $1', [g.id, key.id]);
      await c.query(
        `INSERT INTO kerno.oauth_grant_spaces (grant_id, org_id, api_key_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [g.id, g.org_id, key.id],
      );
    });
    await this.syncSpaces({ ...g, client_name: cl.client_name });
    await this.measureConnection(g, cl).catch(() => {});
    return this.issue(g.id);
  }

  /** Mesure d'usage : assistant branché (famille seulement) et s'il s'agit du premier de la personne. */
  private async measureConnection(
    g: { id: string; user_id: string; org_id: string; scopes: ScopeInput[] },
    cl: ClientRow,
  ) {
    const prev = await this.q((c) =>
      c.query(
        'SELECT 1 FROM kerno.oauth_grants WHERE user_id = $1 AND id <> $2 AND api_key_id IS NOT NULL LIMIT 1',
        [g.user_id, g.id],
      ),
    );
    const write = g.scopes.some((s) => !Array.isArray(s.perms) || s.perms.includes('write'));
    this.o.cp.emit(
      'agent_connected',
      g.org_id,
      {
        agent: agentFamily(cl.client_name, cl.client_id),
        first: !prev.rowCount,
        access: write ? 'write' : 'read',
      },
      g.user_id,
    );
  }

  /**
   * Espaces de l'autorisation : crée une clé dans chaque espace dont l'utilisateur est membre et qui
   * n'a pas encore de ligne. Le niveau choisi s'applique partout ; si le rôle de l'utilisateur dans un
   * espace ne le permet pas, la clé y est en lecture seule, sinon l'espace est ignoré (réessayé au
   * prochain rafraîchissement). Une clé révoquée garde sa ligne : l'espace n'est pas recréé.
   */
  private async syncSpaces(g: {
    id: string;
    user_id: string;
    org_id: string;
    scopes: ScopeInput[];
    client_name: string;
  }) {
    try {
      const have = new Set(
        (
          await this.q((c) =>
            c.query<{ org_id: string }>('SELECT org_id FROM kerno.oauth_grant_spaces WHERE grant_id = $1', [
              g.id,
            ]),
          )
        ).rows.map((r) => r.org_id),
      );
      const orgs = (await this.o.cp.listMyOrgs(g.user_id)) as { id: string }[];
      for (const o of orgs) {
        if (o.id === g.org_id || have.has(o.id)) continue;
        const key = await this.spaceKey(g, o.id);
        if (!key) continue;
        const ins = await this.q((c) =>
          c.query(
            `INSERT INTO kerno.oauth_grant_spaces (grant_id, org_id, api_key_id)
             SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM kerno.oauth_grants WHERE id = $1 AND revoked_at IS NULL)
             ON CONFLICT DO NOTHING`,
            [g.id, o.id, key.id],
          ),
        );
        // Synchronisation concurrente ou autorisation révoquée entre-temps : clé superflue.
        if (!ins.rowCount) await this.o.cp.revokeApiKey(g.user_id, o.id, key.id, 'oauth').catch(() => {});
      }
    } catch (e) {
      // Les espaces secondaires sont un complément : l'espace par défaut reste utilisable.
      this.o.log?.({ msg: 'oauth spaces sync failed', err: String(e) });
    }
  }

  private async spaceKey(g: { user_id: string; scopes: ScopeInput[]; client_name: string }, orgId: string) {
    const name = `Connecteur ${g.client_name}`.slice(0, 100);
    for (const scopes of [g.scopes, ACCESS_LEVELS.read]) {
      try {
        return await this.o.cp.createApiKey(g.user_id, orgId, { name, scopes });
      } catch (e) {
        if (!(e instanceof KernoError && e.code === 'FORBIDDEN')) {
          this.o.log?.({ msg: 'oauth space key creation failed', err: String(e) });
          return null;
        }
      }
    }
    return null;
  }

  private async refresh(cl: ClientRow, b: Record<string, string>) {
    const bad = (d: string) => new OAuthError('invalid_grant', d);
    if (!b.refresh_token || !isOAuthToken(b.refresh_token, OAUTH_REFRESH_PREFIX))
      throw bad('invalid refresh_token');
    const now = this.now();
    const t = (
      await this.q((c) =>
        c.query<{
          id: string;
          grant_id: string;
          refresh_expires_at: Date;
          rotated_at: Date | null;
          client_id: string;
          user_id: string;
          org_id: string;
          scopes: ScopeInput[];
          revoked_at: Date | null;
          api_key_id: string | null;
        }>(
          `SELECT t.id, t.grant_id, t.refresh_expires_at, t.rotated_at, g.client_id, g.user_id, g.org_id,
                  g.scopes, g.revoked_at, g.api_key_id
             FROM kerno.oauth_tokens t
             JOIN kerno.oauth_grants g ON g.id = t.grant_id
            WHERE t.refresh_hash = $1`,
          [hashOAuthToken(b.refresh_token!)],
        ),
      )
    ).rows[0];
    if (!t || t.client_id !== cl.client_id) throw bad('invalid refresh_token');
    // Clé adossée lue dans le contexte de son org (RLS des clés API).
    const key = t.api_key_id
      ? (
          await withOrg(
            this.o.pool,
            t.org_id,
            (c) =>
              c.query<{ revoked_at: Date | null; expires_at: Date | null }>(
                'SELECT revoked_at, expires_at FROM kerno.api_keys WHERE id = $1',
                [t.api_key_id],
              ),
            this.o.role,
          )
        ).rows[0]
      : undefined;
    if (t.revoked_at || !key || key.revoked_at || (key.expires_at && key.expires_at <= now)) {
      // Clé de l'espace par défaut révoquée ou disparue : les clés des autres espaces tombent avec elle.
      if (!t.revoked_at) await this.revokeGrant(t.grant_id);
      throw bad('the authorization has been revoked');
    }
    if (t.rotated_at) {
      // Jeton de rafraîchissement déjà utilisé : vol probable, l'autorisation entière est révoquée.
      await this.revokeGrant(t.grant_id);
      throw bad('refresh_token already used');
    }
    if (t.refresh_expires_at <= now) throw bad('refresh_token expired');
    if (b.resource !== undefined) this.checkResource(b.resource);
    const rot = await this.q((c) =>
      c.query('UPDATE kerno.oauth_tokens SET rotated_at = $2 WHERE id = $1 AND rotated_at IS NULL', [
        t.id,
        now,
      ]),
    );
    if (!rot.rowCount) {
      await this.revokeGrant(t.grant_id);
      throw bad('refresh_token already used');
    }
    // Espaces rejoints depuis le consentement ou le dernier rafraîchissement.
    await this.syncSpaces({
      id: t.grant_id,
      user_id: t.user_id,
      org_id: t.org_id,
      scopes: t.scopes,
      client_name: cl.client_name,
    });
    return this.issue(t.grant_id);
  }

  private async issue(grantId: string) {
    const access = generateOAuthToken(OAUTH_ACCESS_PREFIX);
    const refresh = generateOAuthToken(OAUTH_REFRESH_PREFIX);
    const now = this.now().getTime();
    await this.q(async (c) => {
      // Ménage : jetons de l'autorisation entièrement expirés.
      await c.query('DELETE FROM kerno.oauth_tokens WHERE grant_id = $1 AND refresh_expires_at < $2', [
        grantId,
        new Date(now),
      ]);
      await c.query(
        `INSERT INTO kerno.oauth_tokens (grant_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          grantId,
          hashOAuthToken(access),
          new Date(now + ACCESS_TTL_S * 1000),
          hashOAuthToken(refresh),
          new Date(now + REFRESH_TTL_S * 1000),
        ],
      );
    });
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope: 'kerno',
    };
  }

  /** Révoque l'autorisation, ses jetons et les clés API adossées (tous ses espaces). */
  async revokeGrant(grantId: string) {
    const g = (
      await this.q((c) =>
        c.query<{ user_id: string; org_id: string; api_key_id: string | null }>(
          `UPDATE kerno.oauth_grants SET revoked_at = coalesce(revoked_at, $2) WHERE id = $1
           RETURNING user_id, org_id, api_key_id`,
          [grantId, this.now()],
        ),
      )
    ).rows[0];
    await this.q((c) => c.query('DELETE FROM kerno.oauth_tokens WHERE grant_id = $1', [grantId]));
    if (!g) return;
    const keys = new Map<string, string>(); // api_key_id → org_id
    if (g.api_key_id) keys.set(g.api_key_id, g.org_id);
    const sp = await this.q((c) =>
      c.query<{ org_id: string; api_key_id: string }>(
        'SELECT org_id, api_key_id FROM kerno.oauth_grant_spaces WHERE grant_id = $1',
        [grantId],
      ),
    );
    for (const r of sp.rows) keys.set(r.api_key_id, r.org_id);
    for (const [keyId, orgId] of keys)
      await this.o.cp.revokeApiKey(g.user_id, orgId, keyId, 'oauth').catch((e) => {
        // Propriétaire sorti de l'espace : la clé a déjà disparu avec son appartenance.
        this.o.log?.({ msg: 'oauth key revoke failed', err: String(e) });
      });
  }

  async revoke(c: Context<Env>, b: Record<string, string>) {
    const cl = await this.authClient(c, b);
    const tok = b.token;
    if (!tok) throw new OAuthError('invalid_request', 'token is required');
    const isAccess = isOAuthToken(tok, OAUTH_ACCESS_PREFIX);
    if (!isAccess && !isOAuthToken(tok, OAUTH_REFRESH_PREFIX)) return;
    const r = await this.q((c2) =>
      c2.query<{ grant_id: string; client_id: string }>(
        `SELECT t.grant_id, g.client_id FROM kerno.oauth_tokens t JOIN kerno.oauth_grants g ON g.id = t.grant_id
          WHERE ${isAccess ? 't.access_hash' : 't.refresh_hash'} = $1`,
        [hashOAuthToken(tok)],
      ),
    );
    const row = r.rows[0];
    // RFC 7009 §2.2 : réponse 200 même pour un jeton inconnu ; jamais la révocation d'un autre client.
    if (row && row.client_id === cl.client_id) await this.revokeGrant(row.grant_id);
  }
}

// ------------------------------------------------------------------ routes

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-max-age': '600',
};

async function formOrJson(c: Context<Env>): Promise<Record<string, string>> {
  const ct = c.req.header('content-type') ?? '';
  const out: Record<string, string> = {};
  if (ct.includes('application/json')) {
    const j = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    for (const [k, v] of Object.entries(j ?? {})) if (typeof v === 'string') out[k] = v;
    return out;
  }
  const text = await c.req.text();
  if (text.length > 16_384) throw new OAuthError('invalid_request', 'request too large');
  for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  return out;
}

function errorPage(message: string) {
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Autorisation impossible — Kerno</title></head><body><main><h1>Autorisation impossible</h1><p>L’application qui vous a envoyé ici n’a pas pu être vérifiée : ${esc(message)}.</p><p>Retournez dans l’application et relancez la connexion à Kerno.</p></main></body></html>`;
}

export function mountOAuth(app: Hono<Env>, s: OAuthServer, h: Helpers, log?: (e: unknown) => void) {
  const fail = (c: Context<Env>, e: unknown) => {
    if (e instanceof OAuthError)
      return c.json({ error: e.error, error_description: e.description }, e.status as 400, {
        ...CORS,
        'cache-control': 'no-store',
      });
    log?.(e);
    return c.json({ error: 'server_error', error_description: 'internal error' }, 500, CORS);
  };

  for (const p of [
    '/.well-known/oauth-authorization-server',
    '/oauth/register',
    '/oauth/token',
    '/oauth/revoke',
  ])
    app.options(p, (c) => c.body(null, 204, CORS));

  app.get('/.well-known/oauth-authorization-server', (c) =>
    c.json(s.metadata(), 200, { ...CORS, 'cache-control': 'public, max-age=3600' }),
  );

  app.post('/oauth/register', async (c) => {
    try {
      const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!b || typeof b !== 'object' || Array.isArray(b))
        throw new OAuthError('invalid_client_metadata', 'body must be a JSON object');
      return c.json(await s.register(b), 201, { ...CORS, 'cache-control': 'no-store' });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get('/oauth/authorize', async (c) => {
    try {
      const r = await s.authorize(c.req.query());
      if ('page' in r)
        return c.html(errorPage(r.page), 400, {
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
        });
      return c.redirect(r.redirect, 302);
    } catch (e) {
      log?.(e);
      return c.html(errorPage('erreur interne'), 500);
    }
  });

  app.post('/oauth/token', async (c) => {
    try {
      return c.json(await s.token(c, await formOrJson(c)), 200, {
        ...CORS,
        'cache-control': 'no-store',
        pragma: 'no-cache',
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post('/oauth/revoke', async (c) => {
    try {
      await s.revoke(c, await formOrJson(c));
      return c.body(null, 200, CORS);
    } catch (e) {
      return fail(c, e);
    }
  });

  // Consentement : routes de session de la console (CSRF et origine vérifiés par /api/cp/*).
  app.get('/api/cp/oauth/requests/:id', (c) => h.json(c, s.describe(c.get('userId'), c.req.param('id'))));
  app.post('/api/cp/oauth/requests/:id/approve', (c) =>
    h.json(
      c,
      h.body(c).then((b) => s.approve(c.get('userId'), c.req.param('id'), b)),
    ),
  );
  app.post('/api/cp/oauth/requests/:id/deny', (c) => h.json(c, s.deny(c.req.param('id'))));
}
