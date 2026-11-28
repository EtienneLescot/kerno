// Boucle d'invitation : e-mails bilingues sans donnée partagée, aperçu du lien avant connexion,
// partage par e-mail depuis la console, invitations de membres plafonnées, événements de mesure.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ControlShareClient } from '../../apps/bus/src/share-client.ts';
import { slug } from '../helpers/bus.ts';
import { type Client, ORIGIN, startControl } from '../helpers/control.ts';
import { callTool, startApp } from '../helpers/http.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

const SECRET = 'test-internal-secret-test-internal-secret';
const TOKEN = /\/accept#(mbs_[0-9A-Za-z]{43})/;

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let bus: Awaited<ReturnType<typeof startApp>>;
let owner: Client & { userId: string };
let space: { id: string; slug: string };
let key: string;
const events: { event: string; orgId: string; props: Record<string, unknown> }[] = [];
const stamp = Date.now();

beforeAll(async () => {
  h = await iamHarness();
  h.cp.emit = (event, orgId, props = {}) => {
    events.push({ event, orgId, props });
  };
  srv = await startControl(h, undefined, {
    agentShares: { secret: SECRET, limits: { perDay: 20, emailsPerDay: 3 } },
    invitesPerDay: 2,
  });
  bus = await startApp(h as any, { shares: new ControlShareClient({ baseUrl: srv.base, secret: SECRET }) });
  owner = await srv.login(`claire${stamp}@kerno.test`);
  await owner.post('/api/auth/update-user', { name: 'Claire Martin' });
  const o = await owner.post('/api/cp/orgs', {
    name: 'Studio Claire',
    slug: slug('claire'),
    accept_terms: true,
  });
  space = { id: o.json.id, slug: o.json.slug };
  key = (
    await h.key({ id: space.id }, owner.userId, { name: 'Claude', scopes: [{ pattern: '*', perms: 31 }] })
  ).key;
  await callTool(bus.base, key, 'memory_write', {
    topic: 'clients/acme/brief',
    content: 'Budget confidentiel : 40 000 €',
  });
});
afterAll(async () => {
  await bus.close();
  await srv.close();
  await h.close();
});

const preview = (token: unknown, origin = ORIGIN) =>
  fetch(`${srv.base}/api/share-invite`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ token }),
  });

describe('invitation to a shared folder', () => {
  const to = `paul${stamp}@kerno.test`;
  let token = '';

  it('the email explains Kerno in both languages, with only the sender, space and folder names', async () => {
    const r = await callTool(bus.base, key, 'memory_share', {
      path: 'clients/acme',
      email: to,
      message: 'Le brief : budget 40 000 €',
      confirmed_by_user: true,
    });
    expect(r.isError).toBe(false);
    const mail = srv.mailer.last(to)!;
    expect(mail.subject).toBe('Claire Martin vous partage « clients/acme » sur Kerno');
    expect(mail.text).toContain('Claire Martin (Studio Claire) vous partage le dossier « clients/acme »');
    expect(mail.text).toContain('Claire Martin (Studio Claire) is sharing the folder "clients/acme"');
    expect(mail.text).toContain('Kerno est une mémoire partagée pour les assistants IA');
    expect(mail.text).toContain('Kerno is a shared memory for AI assistants');
    expect(mail.text).toContain('Partagé avec Kerno · kerno.md');
    expect(mail.text).toContain('Shared with Kerno · kerno.md');
    expect(mail.text).toContain('utm_source=invitation');
    // Aucune donnée partagée : ni contenu, ni mot libre de l'expéditeur.
    expect(mail.text).not.toContain('40 000');
    expect(mail.text).not.toContain('brief');
    token = TOKEN.exec(mail.text)![1]!;
    expect(events).toContainEqual({
      event: 'invitation_sent',
      orgId: space.id,
      props: { type: 'share', channel: 'mcp', access: 'read' },
    });
  });

  it('the link shows who shares what before sign-in, without any content', async () => {
    const r = await preview(token);
    expect(r.status).toBe(200);
    const p = await r.json();
    expect(p).toMatchObject({
      from: 'Claire Martin',
      org: { name: 'Studio Claire', slug: space.slug },
      paths: ['clients/acme/*'],
      access: 'read',
      message: 'Le brief : budget 40 000 €',
      access_expires_at: null,
    });
    expect(JSON.stringify(p)).not.toContain('confidentiel');
    // Autre origine, jeton invalide ou inconnu : refusé.
    expect((await preview(token, 'https://evil.example')).status).toBe(403);
    expect((await preview('nope')).status).toBe(404);
    expect((await preview(`mbs_${'a'.repeat(43)}`)).status).toBe(404);
  });

  it('a newcomer creates a space and accepts: counted as a signup from an invitation', async () => {
    const paul = await srv.login(to);
    const o = await paul.post('/api/cp/orgs', { name: 'Paul', slug: slug('paul'), accept_terms: true });
    const acc = await paul.post(`/api/cp/orgs/${o.json.id}/shares/accept`, { token });
    expect(acc.status).toBe(200);
    expect(events).toContainEqual({
      event: 'invitation_accepted',
      orgId: space.id,
      props: { type: 'share', target: 'token', by_email: true, new_user: true },
    });
    expect(events).toContainEqual({
      event: 'signup_from_invitation',
      orgId: o.json.id,
      props: { type: 'share', by_email: true },
    });
    // Le lien a servi : plus d'aperçu.
    expect((await preview(token)).status).toBe(404);
  });

  it('from the console: a link share sent by email, the token stays out of the console', async () => {
    const mailTo = `lea${stamp}@kerno.test`;
    const r = await owner.post(`/api/cp/orgs/${space.id}/shares`, {
      target: { token: true },
      invite_email: mailTo,
      label: 'clients',
      scopes: [
        { pattern: 'clients', perms: ['read', 'append'], effect: 'allow' },
        { pattern: 'clients/*', perms: ['read', 'append'], effect: 'allow' },
      ],
    });
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ status: 'pending', invitation: 'emailed' });
    expect(r.json).not.toHaveProperty('token');
    const mail = srv.mailer.last(mailTo)!;
    expect(mail.text).toContain('le dossier « clients »');
    expect(mail.text).toContain('en lecture et ajout');
    expect(events).toContainEqual({
      event: 'invitation_sent',
      orgId: space.id,
      props: { type: 'share', channel: 'console', access: 'append' },
    });
    const list = await owner.get(`/api/cp/orgs/${space.id}/shares`);
    expect(list.json.find((x: any) => x.id === r.json.id).invite_email).toBe(mailTo);
  });

  it('email invitations share one daily quota per space (agents and console)', async () => {
    // Déjà 2 invitations par e-mail aujourd'hui ; plafond : 3.
    const send = (n: number) =>
      owner.post(`/api/cp/orgs/${space.id}/shares`, {
        target: { token: true },
        invite_email: `quota${n}${stamp}@kerno.test`,
        label: 'q',
        scopes: [{ pattern: 'clients/*', perms: ['read'], effect: 'allow' }],
      });
    expect((await send(1)).status).toBe(201);
    const r = await send(2);
    expect(r.status).toBe(429);
    expect(r.json.code).toBe('RATE_LIMITED');
    expect(srv.mailer.last(`quota2${stamp}@kerno.test`)).toBeUndefined();
    const a = await callTool(bus.base, key, 'memory_share', {
      path: 'clients',
      email: `quota3${stamp}@kerno.test`,
      confirmed_by_user: true,
    });
    expect(a.structuredContent.error.code).toBe('RATE_LIMITED');
  });

  it('an invalid email address is refused before anything is shared', async () => {
    const r = await owner.post(`/api/cp/orgs/${space.id}/shares`, {
      target: { token: true },
      invite_email: 'not-an-email',
      label: 'x',
      scopes: [{ pattern: 'clients/*', perms: ['read'], effect: 'allow' }],
    });
    expect(r.status).toBe(400);
  });
});

describe('invitation to join a space', () => {
  it('bilingual email with the Kerno pitch, and at most N invitations per space per day', async () => {
    const invite = (email: string) =>
      owner.post('/api/auth/organization/invite-member', {
        email,
        role: 'member',
        organizationId: space.id,
      });
    const a = `ines${stamp}@kerno.test`;
    expect((await invite(a)).status).toBe(200);
    const mail = srv.mailer.last(a)!;
    expect(mail.subject).toBe('Claire Martin vous invite à rejoindre Studio Claire sur Kerno');
    expect(mail.text).toContain(`l’espace Studio Claire (@${space.slug}) sur Kerno, en tant que membre`);
    expect(mail.text).toContain(`the workspace Studio Claire (@${space.slug}) on Kerno, as a member`);
    expect(mail.text).toContain('Kerno is a shared memory for AI assistants');
    expect(mail.text).toContain('Partagé avec Kerno · kerno.md');
    expect(mail.text).toMatch(/\/invitations\/[0-9a-f-]{36}/);
    expect(events).toContainEqual({
      event: 'invitation_sent',
      orgId: space.id,
      props: { type: 'member', channel: 'console', role: 'member' },
    });
    expect((await invite(`jules${stamp}@kerno.test`)).status).toBe(200);
    const third = await invite(`karim${stamp}@kerno.test`);
    expect(third.status).toBe(429);
    expect(srv.mailer.last(`karim${stamp}@kerno.test`)).toBeUndefined();

    // Acceptation par une nouvelle venue : inscription issue d'une invitation.
    const id = /\/invitations\/([0-9a-f-]{36})/.exec(mail.text)![1]!;
    const ines = await srv.login(a);
    const acc = await ines.post('/api/auth/organization/accept-invitation', { invitationId: id });
    expect(acc.status).toBe(200);
    expect(events).toContainEqual({
      event: 'invitation_accepted',
      orgId: space.id,
      props: { type: 'member', new_user: true },
    });
    expect(events).toContainEqual({
      event: 'signup_from_invitation',
      orgId: space.id,
      props: { type: 'member' },
    });
  });
});
