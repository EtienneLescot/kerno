/**
 * Accès restreint (KERNO_ALLOWED_EMAILS) : seules les adresses autorisées reçoivent un lien de
 * connexion, créent un compte ou ouvrent une session ; les autres reçoivent un refus explicite.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ACCESS_RESTRICTED_MESSAGE, parseAllowedEmails } from '../../apps/control/src/auth.ts';
import { Client, startControl } from '../helpers/control.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
const stamp = Date.now();
const owner = `owner${stamp}@kerno.test`;

beforeAll(async () => {
  h = await iamHarness();
  srv = await startControl(h, undefined, { allowedEmails: [owner.toUpperCase()] });
});
afterAll(async () => {
  await srv.close();
  await h.close();
});

describe('accès restreint', () => {
  it('liste lue depuis la variable : virgules, espaces, casse', () => {
    expect(parseAllowedEmails(' A@x.fr, b@Y.fr;c@z.fr ')).toEqual(['a@x.fr', 'b@y.fr', 'c@z.fr']);
    expect(parseAllowedEmails(undefined)).toEqual([]);
    expect(parseAllowedEmails('')).toEqual([]);
  });

  it('adresse autorisée (casse indifférente) : lien, compte et session', async () => {
    const c = await srv.login(owner);
    const me = await c.get('/api/cp/me');
    expect(me.status).toBe(200);
    expect(me.json.email).toBe(owner);
  });

  it('autre adresse : refus 403 ACCESS_RESTRICTED, aucun courriel envoyé', async () => {
    const other = `intrus${stamp}@kerno.test`;
    const r = await new Client(srv.base).post('/api/auth/sign-in/magic-link', {
      email: other,
      callbackURL: '/',
    });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('ACCESS_RESTRICTED');
    expect(r.json.message).toBe(ACCESS_RESTRICTED_MESSAGE);
    expect(srv.mailer.last(other)).toBeUndefined();
  });

  it('création de compte par une autre voie (OAuth, invitation) refusée', async () => {
    const ctx = await srv.auth.$context;
    await expect(
      ctx.internalAdapter.createUser(
        { email: `oauth${stamp}@kerno.test`, name: 'x', emailVerified: true },
        { method: 'admin' },
      ),
    ).rejects.toThrow(ACCESS_RESTRICTED_MESSAGE);
  });

  it('compte créé avant la restriction : pas de nouvelle session', async () => {
    const ctx = await srv.auth.$context;
    const r = await h.db.pool.query<{ id: string }>(
      `INSERT INTO auth."user"(email, name, email_verified) VALUES ($1, 'ancien', true) RETURNING id`,
      [`ancien${stamp}@kerno.test`],
    );
    await expect(ctx.internalAdapter.createSession(r.rows[0]!.id, false)).rejects.toThrow(
      ACCESS_RESTRICTED_MESSAGE,
    );
  });
});

describe('liste d\u2019attente (accès anticipé)', () => {
  it('annoncée à la console, adresse enregistrée une fois, sans courriel', async () => {
    const opts = (await (await fetch(`${srv.base}/api/login-options`)).json()) as { earlyAccess: boolean };
    expect(opts.earlyAccess).toBe(true);
    const who = `Attente${stamp}@kerno.test`;
    for (let i = 0; i < 2; i++) {
      const r = await new Client(srv.base).post('/api/waitlist', { email: who });
      expect(r.status).toBe(202);
    }
    const rows = await h.db.pool.query('SELECT email FROM auth.waitlist WHERE email = $1', [who]);
    expect(rows.rows).toEqual([{ email: who.toLowerCase() }]);
    expect(srv.mailer.last(who.toLowerCase())).toBeUndefined();
  });

  it('adresse invalide refusée, origine étrangère refusée', async () => {
    expect((await new Client(srv.base).post('/api/waitlist', { email: 'pas-une-adresse' })).status).toBe(400);
    const r = await fetch(`${srv.base}/api/waitlist`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://ailleurs.example' },
      body: JSON.stringify({ email: `x${stamp}@kerno.test` }),
    });
    expect(r.status).toBe(403);
  });

  it('inscriptions de plus de 12 mois purgées', async () => {
    const old = `vieux${stamp}@kerno.test`;
    await h.db.pool.query(
      `INSERT INTO auth.waitlist (email, created_at) VALUES ($1, now() - interval '13 months')`,
      [old],
    );
    await new Client(srv.base).post('/api/waitlist', { email: `neuf${stamp}@kerno.test` });
    const rows = await h.db.pool.query('SELECT 1 FROM auth.waitlist WHERE email = $1', [old]);
    expect(rows.rowCount).toBe(0);
  });

  it('sans restriction : inscription libre, pas de liste d\u2019attente', async () => {
    const open = await startControl(h);
    const o = (await (await fetch(`${open.base}/api/login-options`)).json()) as { earlyAccess: boolean };
    expect(o.earlyAccess).toBe(false);
    expect(
      (await new Client(open.base).post('/api/waitlist', { email: `y${stamp}@kerno.test` })).status,
    ).toBe(404);
    await open.close();
  });
});
