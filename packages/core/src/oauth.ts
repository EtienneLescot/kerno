import { createHash, randomBytes } from 'node:crypto';

/**
 * Jetons OAuth 2.1 émis par le control plane (connecteurs MCP) : opaques, 256 bits d'aléa en
 * base64url, préfixés pour la détection de secrets. Seule l'empreinte SHA-256 est stockée.
 *  mb_oat_… : jeton d'accès (1 h) ; mb_ort_… : jeton de rafraîchissement ; mb_oac_… : code.
 */
export const OAUTH_ACCESS_PREFIX = 'mb_oat_';
export const OAUTH_REFRESH_PREFIX = 'mb_ort_';
export const OAUTH_CODE_PREFIX = 'mb_oac_';
const TOKEN_RE = /^mb_o(at|rt|ac)_[A-Za-z0-9_-]{43}$/;

export function generateOAuthToken(prefix: string): string {
  return prefix + randomBytes(32).toString('base64url');
}

export function isOAuthToken(v: string, prefix: string): boolean {
  return v.startsWith(prefix) && TOKEN_RE.test(v);
}

export function hashOAuthToken(v: string): Buffer {
  return createHash('sha256').update(v).digest();
}
