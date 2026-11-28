// biome-ignore-all lint/suspicious/noExplicitAny: réponses JSON de l’API, validées côté serveur
/** Client de l'API du control plane : cookie de session + jeton CSRF double-soumission. */
import { lang } from './i18n.ts';

let csrf = '';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

async function ensureCsrf() {
  if (csrf) return;
  const r = await fetch('/api/cp/csrf', { credentials: 'same-origin' });
  csrf = ((await r.json()) as { token: string }).token;
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  if (method !== 'GET') await ensureCsrf();
  const r = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      // Langue de la console : e-mails (lien de connexion, invitation) et messages du serveur.
      'x-kerno-lang': lang,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { message: text };
  }
  if (!r.ok) {
    if (r.status === 401 && path.startsWith('/api/cp/')) {
      window.dispatchEvent(new CustomEvent('kerno:unauthenticated'));
    }
    throw new ApiError(
      r.status,
      json?.code ?? String(r.status),
      json?.detail ?? json?.message ?? r.statusText,
      json?.details ?? {},
    );
  }
  return json as T;
}

export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const put = <T = any>(p: string, b: unknown = {}) => api<T>('PUT', p, b);
export const patch = <T = any>(p: string, b: unknown = {}) => api<T>('PATCH', p, b);
export const del = <T = any>(p: string) => api<T>('DELETE', p);
