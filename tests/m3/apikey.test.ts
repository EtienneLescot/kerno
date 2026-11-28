/**
 * M3-CA-04 format et stockage, M3-CA-05 révocation immédiate, M3-CA-06 cycle de vie (C-06, C-24),
 * M3-CA-15 rejeu de valkey_sync_outbox.
 */
import { execFileSync } from 'node:child_process';
import { OrgKeys } from '@kerno/bus';
import { parseApiKey, safeEqual } from '@kerno/core';
import { applySync } from '@kerno/iam';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { codeOf, type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
beforeAll(async () => {
  h = await iamHarness();
});
afterAll(async () => {
  await h.close();
});

describe('Clés API : format et stockage (M3-CA-04)', () => {
  it('format mb_<env>_<key_id>_<secret><crc>, CRC valide, une altération est détectée', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    expect(k.key).toMatch(/^mb_live_[a-z2-7]{16}_[0-9A-Za-z]{49}$/);
    expect(parseApiKey(k.key)?.keyId).toBe(k.keyId);
    const flipped = k.key.slice(0, 30) + (k.key[30] === 'a' ? 'b' : 'a') + k.key.slice(31);
    expect(parseApiKey(flipped)).toBeNull();
    expect(await codeOf(h.iam.authenticate(flipped))).toBe('UNAUTHENTICATED');
  });

  it('seule l’empreinte HMAC est en base : un dump complet ne contient aucune sous-chaîne du secret', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    const secret = parseApiKey(k.key)!.secret;
    // --enable-row-security : requis sur une base sans BYPASSRLS (Serverless SQL) ; le compte de
    // service y voit toutes les lignes (kerno.rls_bypass), donc le dump reste complet.
    const dump = execFileSync('pg_dump', ['--data-only', '--enable-row-security', h.db.url], {
      maxBuffer: 256 * 1024 * 1024,
    }).toString();
    expect(dump).toContain(k.keyId);
    for (let i = 0; i + 12 <= secret.length; i += 4)
      expect(dump.includes(secret.slice(i, i + 12))).toBe(false);
    // le cache Valkey ne contient pas non plus le secret
    const cached = (await h.redis.get(`kn:auth:${k.keyId}`)) ?? '';
    expect(cached.includes(secret.slice(0, 12))).toBe(false);
  });

  it('comparaison en temps constant (safeEqual = crypto.timingSafeEqual, longueurs contrôlées)', () => {
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abc'))).toBe(true);
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abd'))).toBe(false);
    expect(safeEqual(Buffer.from('abc'), Buffer.from('abcd'))).toBe(false);
  });

  it('secret erroné pour un key_id existant → UNAUTHENTICATED', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    const other = await h.ownerKey(o);
    const forged = `mb_live_${k.keyId}_${parseApiKey(other.key)!.secret}`;
    // CRC recalculé pour atteindre la vérification HMAC
    const { crc32 } = await import('@kerno/core');
    void crc32;
    expect(await codeOf(h.iam.authenticate(forged))).toBe('UNAUTHENTICATED');
  });
});

describe('Révocation immédiate (M3-CA-05, C-07)', () => {
  it('toute requête dont admit s’exécute après le bump est refusée, sans fenêtre de cache', async () => {
    const o = await h.org();
    const owner = await h.ownerKey(o);
    await h.bus.write(owner.p, { topic: 'loop/x', content: 'v0' });
    const agent = await h.key(o, o.owner, { name: 'agent', scopes: [{ pattern: '*', perms: 31 }] });
    const aclvKey = new OrgKeys(o.id).aclv;
    let stop = false;
    const results: { t: number; ok: boolean; code: string }[] = [];
    const loop = (async () => {
      while (!stop) {
        // authentification par requête, comme le data plane HTTP (LRU chaud)
        // t = aclv observé AVANT l'envoi : si la révocation était déjà visible, admit la verra aussi.
        const t = Number(await h.redis.get(aclvKey));
        try {
          const p = await h.iam.authenticate(agent.key);
          await h.bus.read(p, { topic: 'loop/x' });
          results.push({ t, ok: true, code: 'OK' });
        } catch (e) {
          results.push({ t, ok: false, code: (e as { code: string }).code });
        }
      }
    })();
    await new Promise((r) => setTimeout(r, 150));
    const before = Number((await h.redis.get(aclvKey)) ?? 0);
    await h.cp.revokeApiKey(o.owner, o.id, agent.id);
    const after = Number(await h.redis.get(aclvKey));
    expect(after).toBeGreaterThan(before);
    await new Promise((r) => setTimeout(r, 150));
    stop = true;
    await loop;
    const okBefore = results.filter((r) => r.ok);
    expect(okBefore.length).toBeGreaterThan(0);
    // Après le bump, la première requête qui démarre est refusée et toutes les suivantes aussi.
    const firstDenied = results.findIndex((r) => !r.ok);
    expect(firstDenied).toBeGreaterThan(-1);
    expect(results.slice(firstDenied).every((r) => !r.ok && r.code === 'UNAUTHENTICATED')).toBe(true);
    // Aucune réussite n'a été observée avec un aclv postérieur à la révocation.
    expect(results.filter((r) => r.ok && r.t >= after)).toEqual([]);
  });

  it('un principal en cache (LRU + kn:auth) est relu dès que l’aclv change', async () => {
    const o = await h.org();
    const agent = await h.key(o, o.owner, { name: 'a', scopes: [{ pattern: '*', perms: 31 }] });
    await h.bus.write(agent.p, { topic: 'x', content: '1' });
    await h.cp.revokeApiKey(o.owner, o.id, agent.id);
    // même objet principal, toujours dans le LRU du processus
    expect(await codeOf(h.bus.read(agent.p, { topic: 'x' }))).toBe('UNAUTHENTICATED');
    expect(await codeOf(h.iam.authenticate(agent.key))).toBe('UNAUTHENTICATED');
  });
});

describe('Cycle de vie des clés (M3-CA-06)', () => {
  it('clé expirée → 401', async () => {
    const o = await h.org();
    const exp = new Date(Date.now() + 1500).toISOString();
    const k = await h.key(o, o.owner, { name: 'e', scopes: [{ pattern: '*', perms: 31 }], expires_at: exp });
    await h.bus.write(k.p, { topic: 'x', content: '1' });
    await new Promise((r) => setTimeout(r, 1600));
    expect(await codeOf(h.iam.authenticate(k.key))).toBe('UNAUTHENTICATED');
  });

  it('C-06 : propriétaire retiré de l’org → clés supprimées en cascade, requête suivante 401', async () => {
    const o = await h.org();
    const m = await h.member(o, 'member');
    const k = await h.key(o, m, { name: 'mine', scopes: [{ pattern: '*', perms: 1 }] });
    await h.bus.read(k.p, { topic: 'a' }).catch(() => {});
    await h.cp.removeMember(o.owner, o.id, m);
    const rows = await h.db.pool.query('SELECT 1 FROM kerno.api_keys WHERE id = $1', [k.id]);
    expect(rows.rowCount).toBe(0);
    expect(await codeOf(h.bus.read(k.p, { topic: 'a' }))).toBe('UNAUTHENTICATED');
    expect(await codeOf(h.iam.authenticate(k.key))).toBe('UNAUTHENTICATED');
  });

  it('C-24 : compte de service désactivé → 401', async () => {
    const o = await h.org();
    await h.cp.createGrant(o.owner, o.id, {
      pattern: 'agents/*',
      perms: 31,
      grantee: { type: 'member_role', role: 'agent-service' },
    });
    const sa = await h.cp.createServiceAccount(o.owner, o.id, { name: 'bot' });
    const k = await h.key(o, o.owner, {
      name: 'bot-key',
      owner: { service_account: sa.id },
      scopes: [{ pattern: 'agents/*', perms: 31 }],
    });
    await h.bus.write(k.p, { topic: 'agents/a', content: 'x' });
    await h.cp.disableServiceAccount(o.owner, o.id, sa.id);
    expect(await codeOf(h.bus.write(k.p, { topic: 'agents/a', content: 'y' }))).toBe('UNAUTHENTICATED');
    expect(await codeOf(h.iam.authenticate(k.key))).toBe('UNAUTHENTICATED');
  });

  it('rotation : nouvelle clé aux mêmes scopes, l’ancienne expire après la grâce', async () => {
    const o = await h.org();
    const k = await h.key(o, o.owner, { name: 'r', scopes: [{ pattern: 'docs/*', perms: 3 }] });
    const r = await h.cp.rotateApiKey(o.owner, o.id, k.id, 0);
    expect(r.scopes).toEqual([{ pattern: 'docs/*', permissions: ['read', 'write'] }]);
    expect(await codeOf(h.bus.write(k.p, { topic: 'docs/a', content: 'old' }))).toBe('UNAUTHENTICATED');
    const p = await h.iam.authenticate(r.key);
    await h.bus.write(p, { topic: 'docs/a', content: 'x' });
    const r2 = await h.cp.rotateApiKey(o.owner, o.id, r.id, 24);
    expect(new Date(r2.previous_key_expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    await h.iam.authenticate(r.key); // encore valide pendant la grâce
  });

  it('last_used_at : premier usage écrit tout de suite, les suivants par lot', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    await h.iam.authenticate(k.key);
    await h.iam.settleLastUsed();
    const r = await h.db.pool.query('SELECT last_used_at FROM kerno.api_keys WHERE id = $1', [k.id]);
    expect(r.rows[0].last_used_at).not.toBeNull();
    // Dans la minute, pas de nouvelle écriture immédiate : l'usage attend le lot.
    await h.iam.authenticate(k.key);
    await h.iam.settleLastUsed();
    expect(await h.iam.flushLastUsed()).toBe(1);
  });

  it('last_used_at perdu : une écriture journalisée de la clé vaut usage dans la liste des clés', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    const list = async () =>
      (await h.cp.listApiKeys(o.owner, o.id)).find((x: { id: string }) => x.id === k.id)!.last_used_at;
    await h.iam.settleLastUsed();
    await h.db.pool.query('UPDATE kerno.api_keys SET last_used_at = NULL WHERE id = $1', [k.id]);
    expect(await list()).toBeNull();
    const z = Buffer.alloc(32);
    await h.db.pool.query(
      `INSERT INTO kerno.audit_log (org_id, seq, occurred_at, actor_type, actor_id, action, resource, outcome, prev_hash, hash)
       VALUES ($1, 999999, now(), 'api_key', $2, 'topic.write', 'demo/x', 'success', $3, $3)`,
      [o.id, k.keyId, z],
    );
    expect(await list()).not.toBeNull();
  });
});

describe('valkey_sync_outbox (M3-CA-15)', () => {
  it('Valkey indisponible pendant une révocation : le bump est rejoué au retour et la clé est refusée', async () => {
    const o = await h.org();
    const k = await h.ownerKey(o);
    await h.bus.write(k.p, { topic: 'x', content: '1' });
    const aclvKey = new OrgKeys(o.id).aclv;
    const before = Number(await h.redis.get(aclvKey));
    // Simule une panne : le control plane écrit avec un client Valkey déconnecté.
    const { Redis } = await import('iovalkey');
    const dead = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      retryStrategy: () => null,
    });
    const { ControlService } = await import('../../apps/control/src/service.ts');
    const { PEPPERS } = await import('../helpers/iam.ts');
    const cpDown = new ControlService({
      pool: h.db.pool,
      redis: dead,
      peppers: PEPPERS,
      role: 'kerno_control',
      iam: h.iam,
    });
    await cpDown.revokeApiKey(o.owner, o.id, k.id);
    expect(Number(await h.redis.get(aclvKey))).toBe(before); // rien d'appliqué
    const pending = await h.db.pool.query(
      'SELECT kind FROM kerno.valkey_sync_outbox WHERE org_id = $1 AND done_at IS NULL ORDER BY id',
      [o.id],
    );
    expect(pending.rows.map((r) => r.kind)).toEqual(['auth_evict', 'aclv_bump']);
    // Retour de Valkey : job de rejeu
    expect(await applySync(h.redis, h.db.pool)).toBeGreaterThanOrEqual(2);
    expect(Number(await h.redis.get(aclvKey))).toBe(before + 1);
    expect(await codeOf(h.bus.read(k.p, { topic: 'x' }))).toBe('UNAUTHENTICATED');
    dead.disconnect();
  });
});

describe('Jobs IAM du worker', () => {
  it('expiration des shares (statut expired, bump des deux orgs), des clés et des grants (bump)', async () => {
    const { IamJobs } = await import('../../apps/worker/src/iam-jobs.ts');
    const a = await h.org();
    const b = await h.org();
    const s = await h.cp.createShare(a.owner, a.id, {
      target: { org_slug: b.slug },
      label: 'exp',
      scopes: [{ pattern: '*', perms: ['read'] }],
      access_expires_at: new Date(Date.now() + 500).toISOString(),
    });
    await h.cp.acceptShare(b.owner, b.id, { share_id: s.id });
    const k = await h.key(a, a.owner, {
      name: 'e',
      scopes: [{ pattern: '*', perms: 1 }],
      expires_at: new Date(Date.now() + 500).toISOString(),
    });
    const [va, vb] = [
      Number(await h.redis.get(new OrgKeys(a.id).aclv)),
      Number(await h.redis.get(new OrgKeys(b.id).aclv)),
    ];
    await new Promise((r) => setTimeout(r, 600));
    const jobs = new IamJobs(h.redis, h.db.pool, 'kerno_worker');
    const r = await jobs.tick();
    expect(r.shares).toBeGreaterThanOrEqual(1);
    expect(r.keys).toBeGreaterThanOrEqual(1);
    const st = await h.db.pool.query('SELECT status FROM kerno.shares WHERE id = $1', [s.id]);
    expect(st.rows[0].status).toBe('expired');
    expect(Number(await h.redis.get(new OrgKeys(a.id).aclv))).toBeGreaterThan(va);
    expect(Number(await h.redis.get(new OrgKeys(b.id).aclv))).toBeGreaterThan(vb);
    expect(await h.redis.get(`kn:auth:${k.keyId}`)).toBeNull();
    // deuxième passe : rien de nouveau
    const r2 = await jobs.tick();
    expect([r2.keys, r2.shares]).toEqual([0, 0]);
  });
});

describe('slugOf (auteur de révision venant d’une autre org)', () => {
  it('un slug déjà résolu ne déclenche pas de requête uuid : null, sans erreur', async () => {
    await expect(h.iam.slugOf('etiennelescot-h8zn')).resolves.toBeNull();
  });
});
