/**
 * PUT S3 minimal signé SigV4 (Scaleway Object Storage fr-par, MinIO en local), avec Object Lock
 * (mode GOVERNANCE ou COMPLIANCE + date de rétention) pour l'archive quotidienne de l'audit (SPEC §1.8).
 */
import { createHash, createHmac } from 'node:crypto';

/** GOVERNANCE : levable par un compte autorisé ; COMPLIANCE : définitif jusqu'à l'échéance. */
export type LockMode = 'GOVERNANCE' | 'COMPLIANCE';

export interface S3Options {
  endpoint: string; // https://s3.fr-par.scw.cloud
  region: string; // fr-par
  bucket: string;
  accessKey: string;
  secretKey: string;
  /** Adressage par chemin (MinIO) ; défaut : true. */
  pathStyle?: boolean;
  fetch?: typeof fetch;
}

const sha256hex = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
const enc = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export async function s3Put(
  o: S3Options,
  key: string,
  body: Buffer,
  opts: { contentType?: string; retainUntil?: Date; lockMode?: LockMode; now?: Date } = {},
): Promise<void> {
  const url = new URL(o.endpoint);
  const pathStyle = o.pathStyle ?? true;
  const host = pathStyle ? url.host : `${o.bucket}.${url.host}`;
  const path = `${pathStyle ? `/${o.bucket}` : ''}/${key.split('/').map(enc).join('/')}`;
  const now = opts.now ?? new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    host,
    'content-type': opts.contentType ?? 'application/x-ndjson',
    'content-md5': createHash('md5').update(body).digest('base64'),
    'x-amz-content-sha256': sha256hex(body),
    'x-amz-date': amzDate,
  };
  if (opts.retainUntil) {
    headers['x-amz-object-lock-mode'] = opts.lockMode ?? 'GOVERNANCE';
    headers['x-amz-object-lock-retain-until-date'] = opts.retainUntil.toISOString();
  }
  const names = Object.keys(headers).sort();
  const canonical = [
    'PUT',
    path,
    '',
    ...names.map((n) => `${n}:${headers[n]!.trim()}`),
    '',
    names.join(';'),
    headers['x-amz-content-sha256'],
  ].join('\n');
  const scope = `${date}/${o.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${o.secretKey}`, date);
  const kSign = hmac(hmac(hmac(kDate, o.region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', kSign).update(toSign).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${o.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
  const { host: _h, ...send } = headers;
  const res = await (o.fetch ?? fetch)(`${url.protocol}//${host}${path}`, {
    method: 'PUT',
    headers: { ...send, authorization: auth },
    body,
  });
  if (!res.ok) throw new Error(`s3 put ${key}: ${res.status} ${(await res.text()).slice(0, 300)}`);
}
