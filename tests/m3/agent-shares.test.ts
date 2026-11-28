// Partages depuis un agent : memory_share, memory_shares, memory_share_update, memory_unshare
// (data plane → route interne signée du control plane), scénario « dossier Peugeot partagé avec Tom ».

import { signInternal } from '@kerno/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControlShareClient } from '../../apps/bus/src/share-client.ts';
import { slug } from '../helpers/bus.ts';
import { type Client, startControl } from '../helpers/control.ts';
import { callTool, startApp } from '../helpers/http.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

const SECRET = 'test-internal-secret-test-internal-secret';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let bus: Awaited<ReturnType<typeof startApp>>;
let etienne: Client & { userId: string };
let tom: Client & { userId: string };
let eOrg: { id: string; slug: string };
let tOrg: { id: string; slug: string };
let eKey: string;
let eKeyId: string;
let tKey: string;
const tomEmail = `tom${Date.now()}@kerno.test`;

beforeAll(async () => {
  h = await iamHarness();
  srv = await startControl(h, undefined, {
    agentShares: { secret: SECRET, limits: { perDay: 6, emailsPerDay: 3 } },
  });
  bus = await startApp(h as any, { shares: new ControlShareClient({ baseUrl: srv.base, secret: SECRET }) });
  etienne = await srv.login(`etienne${Date.now()}@kerno.test`);
  const o = await etienne.post('/api/cp/orgs', {
    name: 'Atelier Etienne',
    slug: slug('etienne'),
    accept_terms: true,
  });
  expect(o.status).toBe(201);
  eOrg = { id: o.json.id, slug: o.json.slug };
  // Clé personnelle d'Etienne (comme un connecteur OAuth : propriétaire humain, tous droits).
  const k = await h.key({ id: eOrg.id }, etienne.userId, {
    name: 'Claude',
    scopes: [{ pattern: '*', perms: 31 }],
  });
  eKey = k.key;
  eKeyId = k.keyId;
  tom = await srv.login(tomEmail);
  const t = await tom.post('/api/cp/orgs', { name: 'Tom', slug: slug('tom'), accept_terms: true });
  tOrg = { id: t.json.id, slug: t.json.slug };
  tKey = (
    await h.key({ id: tOrg.id }, tom.userId, {
      name: 'Claude',
      scopes: [
        { pattern: '*', perms: 31 },
        { pattern: `@${eOrg.slug}/*`, perms: 15 },
      ],
    })
  ).key;
  await callTool(bus.base, eKey, 'memory_write', {
    topic: 'peugeot/contrat',
    content: '# Contrat Peugeot\n\nV2 signée.',
  });
  await callTool(bus.base, eKey, 'memory_write', { topic: 'renault/notes', content: 'confidentiel' });
});
afterAll(async () => {
  await bus.close();
  await srv.close();
  await h.close();
});

const ok = async (key: string, name: string, args: Record<string, unknown>) => {
  const r = await callTool(bus.base, key, name, args);
  expect(r.isError, JSON.stringify(r.structuredContent)).toBe(false);
  return r;
};
const fail = async (key: string, name: string, args: Record<string, unknown>) => {
  const r = await callTool(bus.base, key, name, args);
  expect(r.isError).toBe(true);
  return r.structuredContent.error as { code: string; message: string };
};

describe('« mets ça dans le dossier Peugeot et partage-le avec Tom »', () => {
  let shareId: string;

  it('memory_share by email: invitation emailed with a single-use link, nothing visible before acceptance', async () => {
    const r = await ok(eKey, 'memory_share', {
      path: 'peugeot',
      email: tomEmail.toUpperCase(),
      message: 'Le dossier du client.',
      confirmed_by_user: true,
    });
    shareId = r.structuredContent.share_id;
    expect(r.structuredContent).toMatchObject({
      status: 'pending',
      with: tomEmail,
      paths: ['peugeot/*'],
      access: 'read',
      invitation: 'emailed',
    });
    expect(r.structuredContent).not.toHaveProperty('token');
    expect(r.content[0]!.text).toContain('invitation emailed');
    const mail = srv.mailer.last(tomEmail)!;
    expect(mail.subject).toContain('peugeot');
    // Minimisation : ni contenu ni mot libre dans l'e-mail (le mot s'affiche après ouverture du lien).
    expect(mail.text).not.toContain('Le dossier du client.');
    expect(mail.text).not.toContain('V2 signée');
    expect(mail.text).toContain('en lecture');
    expect(mail.text).toContain('Partagé avec Kerno · kerno.md');
    const token = /\/accept#(mbs_[0-9A-Za-z]{43})/.exec(mail.text)![1]!;
    // Avant acceptation, Tom ne voit rien.
    expect((await fail(tKey, 'memory_read', { topic: `@${eOrg.slug}/peugeot/contrat` })).code).toMatch(
      /NOT_FOUND|FORBIDDEN/,
    );
    const acc = await tom.post(`/api/cp/orgs/${tOrg.id}/shares/accept`, { token });
    expect(acc.status).toBe(200);
  });

  it('Tom reads the Peugeot folder (and only it), read-only', async () => {
    const r = await ok(tKey, 'memory_read', { topic: `@${eOrg.slug}/peugeot/contrat` });
    expect(r.structuredContent.content).toContain('V2 signée');
    expect((await fail(tKey, 'memory_read', { topic: `@${eOrg.slug}/renault/notes` })).code).toMatch(
      /NOT_FOUND|FORBIDDEN/,
    );
    expect(
      (await fail(tKey, 'memory_write', { topic: `@${eOrg.slug}/peugeot/contrat`, content: 'x' })).code,
    ).toBe('FORBIDDEN');
  });

  it('memory_shares lists the share on both sides', async () => {
    const e = await ok(eKey, 'memory_shares', {});
    const mine = e.structuredContent.shares.find((x: any) => x.share_id === shareId);
    expect(mine).toMatchObject({
      direction: 'outbound',
      status: 'active',
      with: `@${tOrg.slug} (${tomEmail})`,
      paths: ['peugeot/*'],
      access: 'read',
    });
    expect(e.content[0]!.text).toContain('peugeot/*');
    const t = await ok(tKey, 'memory_shares', { direction: 'inbound' });
    expect(t.structuredContent.shares).toEqual([
      expect.objectContaining({
        share_id: shareId,
        direction: 'inbound',
        with: `@${eOrg.slug}`,
        access: 'read',
      }),
    ]);
  });

  it('memory_share_update: read → write takes effect immediately', async () => {
    const r = await ok(eKey, 'memory_share_update', {
      share_id: shareId,
      access: 'write',
      confirmed_by_user: true,
    });
    expect(r.structuredContent).toMatchObject({ share_id: shareId, access: 'write', paths: ['peugeot/*'] });
    await ok(tKey, 'memory_write', {
      topic: `@${eOrg.slug}/peugeot/contrat`,
      content: '# Contrat Peugeot\n\nV3.',
    });
    const back = await ok(eKey, 'memory_read', { topic: 'peugeot/contrat' });
    expect(back.structuredContent.content).toContain('V3');
  });

  it('every operation is in the audit log with via: mcp and the key', async () => {
    const r = await h.db.pool.query<{ action: string; details: any }>(
      "SELECT action, details FROM kerno.audit_log WHERE org_id = $1 AND action LIKE 'share.%' ORDER BY occurred_at",
      [eOrg.id],
    );
    const create = r.rows.find((x) => x.action === 'share.create')!;
    expect(create.details).toMatchObject({ via: 'mcp', api_key_id: eKeyId, invite_email: tomEmail });
    expect(r.rows.find((x) => x.action === 'share.scopes')!.details).toMatchObject({ via: 'mcp' });
  });

  it('memory_unshare stops access immediately', async () => {
    const r = await ok(eKey, 'memory_unshare', { share_id: shareId, confirmed_by_user: true });
    expect(r.structuredContent).toMatchObject({ share_id: shareId, status: 'revoked' });
    expect((await fail(tKey, 'memory_read', { topic: `@${eOrg.slug}/peugeot/contrat` })).code).toMatch(
      /NOT_FOUND|FORBIDDEN/,
    );
    const e = await ok(eKey, 'memory_shares', { direction: 'outbound' });
    expect(e.structuredContent.shares.find((x: any) => x.share_id === shareId)).toBeUndefined();
    const all = await ok(eKey, 'memory_shares', { direction: 'outbound', include_ended: true });
    expect(all.structuredContent.shares.find((x: any) => x.share_id === shareId).status).toBe('revoked');
  });

  it('share with an organization: invitation waits in its console; the recipient can leave it', async () => {
    const r = await ok(eKey, 'memory_share', {
      path: 'peugeot/contrat',
      kind: 'topic',
      org: `@${tOrg.slug}`,
      access: 'append',
      expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
      confirmed_by_user: true,
    });
    expect(r.structuredContent).toMatchObject({
      invitation: 'in_console',
      paths: ['peugeot/contrat'],
      access: 'append',
    });
    const id = r.structuredContent.share_id;
    const inbound = await ok(tKey, 'memory_shares', { direction: 'inbound' });
    expect(inbound.structuredContent.shares.find((x: any) => x.share_id === id).status).toBe('pending');
    // Refus de l'invitation par le destinataire, depuis son propre agent.
    const d = await ok(tKey, 'memory_unshare', { share_id: id, confirmed_by_user: true });
    expect(d.structuredContent.status).toBe('declined');
  });
});

describe('safeguards', () => {
  it('confirmed_by_user is mandatory', async () => {
    expect((await fail(eKey, 'memory_share', { path: 'peugeot', email: tomEmail })).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      (await fail(eKey, 'memory_share', { path: 'peugeot', email: tomEmail, confirmed_by_user: false })).code,
    ).toBe('INVALID_ARGUMENT');
  });

  it('exactly one recipient; no whole space; no re-sharing of an @org topic', async () => {
    expect((await fail(eKey, 'memory_share', { path: 'peugeot', confirmed_by_user: true })).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(
      (
        await fail(eKey, 'memory_share', {
          path: 'peugeot',
          email: tomEmail,
          org: tOrg.slug,
          confirmed_by_user: true,
        })
      ).code,
    ).toBe('INVALID_ARGUMENT');
    expect(
      (await fail(eKey, 'memory_share', { path: '*', email: tomEmail, confirmed_by_user: true })).code,
    ).toBe('INVALID_ARGUMENT');
    expect(
      (
        await fail(tKey, 'memory_share', {
          path: `@${eOrg.slug}/peugeot`,
          email: 'x@kerno.test',
          confirmed_by_user: true,
        })
      ).code,
    ).toBe('INVALID_ARGUMENT');
    expect(
      (await fail(eKey, 'memory_share', { path: 'peugeot', org: 'no-such-org-x', confirmed_by_user: true }))
        .code,
    ).toBe('NOT_FOUND');
  });

  it('members (not admins) and service-account keys cannot share; a key cannot share what it cannot read', async () => {
    const member = await h.member({ id: eOrg.id, owner: etienne.userId }, 'member');
    const mk = await h.key({ id: eOrg.id }, member, {
      name: 'm',
      scopes: [{ pattern: 'peugeot/*', perms: 1 }],
    });
    expect(
      (await fail(mk.key, 'memory_share', { path: 'peugeot', email: tomEmail, confirmed_by_user: true }))
        .code,
    ).toBe('FORBIDDEN');
    expect((await fail(mk.key, 'memory_shares', {})).code).toBe('FORBIDDEN');
    const narrow = await h.key({ id: eOrg.id }, etienne.userId, {
      name: 'narrow',
      scopes: [{ pattern: 'peugeot/*', perms: 15 }],
    });
    const e = await fail(narrow.key, 'memory_share', {
      path: 'renault',
      email: tomEmail,
      confirmed_by_user: true,
    });
    expect(e.code).toBe('FORBIDDEN');
    expect(e.message).toContain('cannot read');
  });

  it('daily quotas (shares and email invitations)', async () => {
    const codes: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await callTool(bus.base, eKey, 'memory_share', {
        path: `quota/f${i}`,
        email: `q${i}@kerno.test`,
        confirmed_by_user: true,
      });
      codes.push(r.isError ? r.structuredContent.error.code : 'OK');
    }
    // 2 partages déjà créés aujourd'hui (dont 1 par e-mail) ; plafond e-mail : 3.
    expect(codes).toEqual(['OK', 'OK', 'RATE_LIMITED', 'RATE_LIMITED']);
  });

  it('the internal route rejects unsigned, stale or forged calls', async () => {
    const body = JSON.stringify({});
    const post = (headers: Record<string, string>) =>
      fetch(`${srv.base}/internal/agent-shares/shares`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
      });
    expect((await post({})).status).toBe(401);
    const ts = Date.now();
    const good = signInternal(SECRET, { op: 'shares', orgId: eOrg.id, keyId: eKeyId, ts, body });
    const base = { 'x-kerno-org': eOrg.id, 'x-kerno-key': eKeyId, 'x-kerno-ts': String(ts) };
    expect((await post({ ...base, 'x-kerno-signature': good })).status).toBe(200);
    // Autre org avec la même signature, signature d'un autre secret, horodatage périmé.
    expect((await post({ ...base, 'x-kerno-org': tOrg.id, 'x-kerno-signature': good })).status).toBe(401);
    const forged = signInternal('another-secret-another-secret-0000', {
      op: 'shares',
      orgId: eOrg.id,
      keyId: eKeyId,
      ts,
      body,
    });
    expect((await post({ ...base, 'x-kerno-signature': forged })).status).toBe(401);
    const old = ts - 120_000;
    const stale = signInternal(SECRET, { op: 'shares', orgId: eOrg.id, keyId: eKeyId, ts: old, body });
    expect((await post({ ...base, 'x-kerno-ts': String(old), 'x-kerno-signature': stale })).status).toBe(401);
  });

  it('without a control plane configured, the tools answer UNAVAILABLE', async () => {
    const lone = await startApp(h as any);
    try {
      await ok(eKey, 'memory_shares', {});
      const r = await callTool(lone.base, eKey, 'memory_shares', {});
      expect(r.structuredContent.error.code).toBe('UNAVAILABLE');
    } finally {
      await lone.close();
    }
  });
});
