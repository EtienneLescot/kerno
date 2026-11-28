import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Format des clés API (SPEC §4.1) : mb_<env>_<key_id>_<secret><crc>
 *  key_id : 16 caractères base32 minuscules ; secret : 32 octets en base62 (43 car.) ;
 *  crc : CRC32 de « mb_<env>_<key_id>_<secret> » en base62 sur 6 caractères.
 */
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const KEY_RE = /^mb_(live|test)_([a-z2-7]{16})_([0-9A-Za-z]{43})([0-9A-Za-z]{6})$/;

function toBase62(buf: Buffer, len: number): string {
  let n = BigInt(`0x${buf.toString('hex') || '0'}`);
  let s = '';
  while (n > 0n) {
    s = B62[Number(n % 62n)]! + s;
    n /= 62n;
  }
  return s.padStart(len, '0').slice(-len);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(s: string): number {
  let c = 0xffffffff;
  for (const b of Buffer.from(s, 'utf8')) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function crc62(s: string): string {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(crc32(s));
  return toBase62(b, 6);
}

export interface GeneratedKey {
  key: string;
  keyId: string;
  secret: string;
  env: 'live' | 'test';
}

export function generateApiKey(env: 'live' | 'test' = 'live'): GeneratedKey {
  const keyId = Array.from(randomBytes(16), (b) => B32[b % 32]).join('');
  const secret = toBase62(randomBytes(32), 43);
  const body = `mb_${env}_${keyId}_${secret}`;
  return { key: body + crc62(body), keyId, secret, env };
}

export interface ParsedKey {
  env: 'live' | 'test';
  keyId: string;
  secret: string;
}

/** Vérifie le format et le CRC sans base de données (détection de secrets). */
export function parseApiKey(key: string): ParsedKey | null {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  const body = key.slice(0, -6);
  if (crc62(body) !== m[4]) return null;
  return { env: m[1] as 'live' | 'test', keyId: m[2]!, secret: m[3]! };
}

/** HMAC-SHA-256(pepper, secret) — seule empreinte stockée. */
export function hashSecret(secret: string, pepper: string): Buffer {
  return createHmac('sha256', pepper).update(secret).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
