/**
 * Appels internes data plane → control plane (outils de partage MCP) : le bus a authentifié la
 * clé, le control plane exécute l'opération pour son propriétaire. Requête signée HMAC-SHA-256 avec
 * une clé dérivée du secret partagé (EXPORT_TOKEN_SECRET, déjà présent des deux côtés), horodatée
 * (fenêtre de 60 s) ; la signature couvre l'opération, l'org, la clé et le corps.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const CONTEXT = 'kerno-internal-call/v1';
export const INTERNAL_MAX_SKEW_MS = 60_000;

export interface InternalCall {
  op: string;
  orgId: string;
  keyId: string;
  ts: number;
  body: string;
}

const derive = (secret: string) => createHmac('sha256', secret).update(CONTEXT).digest();

export function signInternal(secret: string, c: InternalCall): string {
  return createHmac('sha256', derive(secret))
    .update(`${c.ts}\n${c.op}\n${c.orgId}\n${c.keyId}\n${c.body}`)
    .digest('base64url');
}

export function verifyInternal(secret: string, c: InternalCall, sig: string, now = Date.now()): boolean {
  if (!Number.isFinite(c.ts) || Math.abs(now - c.ts) > INTERNAL_MAX_SKEW_MS) return false;
  const a = Buffer.from(signInternal(secret, c));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}
