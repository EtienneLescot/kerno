/** Révocation d'urgence hors console : effet immédiat (cache évincé, aclv), audit `support`, ciblage. */
import { verifyAuditDetailed } from '@kerno/audit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { emergencyRevoke } from '../../apps/worker/src/emergency-revoke.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
beforeAll(async () => {
  h = await iamHarness();
});
afterAll(async () => {
  await h.close();
});

const revokedAt = async (keyId: string) =>
  (await h.db.pool.query('SELECT revoked_at FROM kerno.api_keys WHERE key_id = $1', [keyId])).rows[0]
    .revoked_at;

describe('révocation d’urgence', () => {
  it('par key_id puis par org : refus immédiat, audit chaîné, autres orgs intactes', async () => {
    const a = await h.org();
    const other = await h.org();
    const k1 = await h.ownerKey(a);
    const k2 = await h.ownerKey(a);
    const ko = await h.ownerKey(other);
    await h.bus.write(k1.p, { topic: 'x/a', content: '1' });
    await h.iam.authenticate(k1.key);
    const aclv = await h.redis.get(`kn:{${a.id}}:aclv`);

    const r1 = await emergencyRevoke(h.db.pool, h.redis, { keyIds: [k1.keyId] }, 'fuite sur GitHub', {
      operator: 'etienne',
    });
    expect(r1).toEqual({ revoked: 1, orgs: 1 });
    expect(await h.redis.exists(`kn:auth:${k1.keyId}`)).toBe(0);
    expect(await h.redis.get(`kn:{${a.id}}:aclv`)).not.toBe(aclv);
    const row = (
      await h.db.pool.query('SELECT revoke_reason FROM kerno.api_keys WHERE key_id = $1', [k1.keyId])
    ).rows[0];
    expect(row.revoke_reason).toBe('emergency: fuite sur GitHub');
    expect(await revokedAt(k1.keyId)).not.toBeNull();
    const audit = (
      await h.db.pool.query(
        "SELECT actor_type, actor_id, details FROM kerno.audit_log WHERE org_id = $1 AND action = 'apikey.revoke'",
        [a.id],
      )
    ).rows;
    expect(audit).toEqual([
      {
        actor_type: 'support',
        actor_id: 'etienne',
        details: { reason: 'fuite sur GitHub', emergency: true },
      },
    ]);
    expect((await verifyAuditDetailed(h.db.pool, a.id)).firstBroken).toBeNull();

    const r2 = await emergencyRevoke(h.db.pool, h.redis, { orgId: a.id }, 'compromission');
    expect(r2).toEqual({ revoked: 1, orgs: 1 }); // k2 seulement : k1 déjà révoquée
    expect(await revokedAt(k2.keyId)).not.toBeNull();
    expect(await revokedAt(ko.keyId)).toBeNull();
    await expect(emergencyRevoke(h.db.pool, h.redis, {}, 'x')).rejects.toThrow(/target/);
    await expect(emergencyRevoke(h.db.pool, h.redis, { orgId: a.id }, ' ')).rejects.toThrow(/reason/);
  });
});
