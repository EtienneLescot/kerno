// Tests unitaires de packages/core (M1-CA-10 : couverture).
import {
  crc32,
  dayId,
  generateApiKey,
  hashSecret,
  hourId,
  isKernoError,
  KernoError,
  monthEndUnix,
  monthId,
  parseApiKey,
  perms,
  randomToken,
  rollId,
  safeEqual,
  sha256hex,
  UUID_RE,
  uuidv7,
} from '@kerno/core';
import { describe, expect, it } from 'vitest';

describe('api keys', () => {
  it('generate → parse roundtrip; CRC detects typos', () => {
    const k = generateApiKey('live');
    expect(k.key).toMatch(/^mb_live_[a-z2-7]{16}_[0-9A-Za-z]{43}[0-9A-Za-z]{6}$/);
    expect(parseApiKey(k.key)).toEqual({ env: 'live', keyId: k.keyId, secret: k.secret });
    const typo = k.key.slice(0, 30) + (k.key[30] === 'a' ? 'b' : 'a') + k.key.slice(31);
    expect(parseApiKey(typo)).toBeNull();
    expect(parseApiKey('nope')).toBeNull();
    expect(parseApiKey(generateApiKey('test').key)?.env).toBe('test');
  });
  it('HMAC hashing and constant-time comparison', () => {
    const a = hashSecret('s', 'pepper');
    expect(a).toHaveLength(32);
    expect(safeEqual(a, hashSecret('s', 'pepper'))).toBe(true);
    expect(safeEqual(a, hashSecret('s', 'other'))).toBe(false);
    expect(safeEqual(a, Buffer.alloc(3))).toBe(false);
    expect(crc32('123456789')).toBe(0xcbf43926);
    expect(sha256hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('ids and time', () => {
  it('uuidv7 is valid, time-ordered and unique', () => {
    const a = uuidv7(1_000);
    const b = uuidv7(2_000);
    expect(a).toMatch(UUID_RE);
    expect(a[14]).toBe('7');
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => uuidv7())).size).toBe(1000);
    expect(randomToken(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
  it('UTC window ids and month end', () => {
    const d = new Date('2026-11-25T14:47:12Z');
    expect(monthId(d)).toBe('202611');
    expect(dayId(d)).toBe('20261125');
    expect(hourId(d)).toBe('2026112514');
    expect(rollId(d)).toBe('20261125T1445');
    expect(monthEndUnix(d)).toBe(Date.UTC(2026, 11, 1) / 1000);
    expect(monthEndUnix(new Date('2026-12-31T23:59:59Z'))).toBe(Date.UTC(2027, 0, 1) / 1000);
  });
});

describe('errors and perms', () => {
  it('KernoError serialises per §4.4', () => {
    const e = new KernoError('RATE_LIMITED', 'slow down', { scope: 'org' }, 120);
    expect(e.http).toBe(429);
    expect(e.retryable).toBe(true);
    expect(e.toJSON()).toEqual({
      code: 'RATE_LIMITED',
      message: 'slow down',
      retryable: true,
      retry_after_ms: 120,
      details: { scope: 'org' },
    });
    expect(new KernoError('NOT_FOUND', 'x').toJSON()).toEqual({
      code: 'NOT_FOUND',
      message: 'x',
      retryable: false,
    });
    expect(isKernoError(e)).toBe(true);
    expect(isKernoError(new Error('x'))).toBe(false);
  });
  it('permission bits', () => {
    expect(perms.toNames(perms.fromNames(['read', 'claim']))).toEqual(['read', 'claim']);
    expect(perms.normalize(16)).toBe(31);
    expect(perms.has(16, 'write')).toBe(true);
    expect(perms.has(1, 'write')).toBe(false);
  });
});
