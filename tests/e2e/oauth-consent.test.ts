/**
 * E2E consentement OAuth (connecteur MCP) : un client lance l'autorisation, l'utilisateur non
 * connecté passe par la connexion, crée son espace (case « professionnel + conditions ») puis
 * revient sur la page de consentement, autorise, et le navigateur repart vers l'application avec le
 * code. Contrôles : aucune violation CSP, axe-core
 * sans violation « serious »/« critical ».
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startControl } from '../helpers/control.ts';
import { type IamHarness, iamHarness } from '../helpers/iam.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const dist = join(root, 'apps/console/dist');
const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const REDIRECT = 'https://client.example.test/callback';

let h: IamHarness;
let srv: Awaited<ReturnType<typeof startControl>>;
let browser: Browser;

beforeAll(async () => {
  execFileSync('npx', ['tsx', 'apps/console/build.ts'], { cwd: root, stdio: 'ignore' });
  h = await iamHarness();
  srv = await startControl(h, undefined, {
    consoleDir: dist,
    oauth: { resource: 'https://api.kerno.test/mcp' },
  });
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await srv?.close();
  await h?.close();
});

/** Textes attendus du parcours, par langue de la console. */
const TEXT = {
  fr: {
    locale: 'fr-FR',
    email: 'Adresse e-mail',
    send: 'Recevoir un lien de connexion',
    sent: 'Un lien de connexion a été envoyé',
    welcome: 'Bienvenue sur Kerno',
    first: 'Pour connecter Claude, créez d’abord votre espace',
    terms: /J’accepte les conditions générales/,
    create: 'Créer mon espace',
    title: 'Connecter Claude à Kerno',
    unverified: 'Application non vérifiée',
    write: 'Lire et enregistrer',
    allow: 'Autoriser',
    choose: 'Choisir un espace',
    signedIn: 'Connecté en tant que',
    switchAccount: 'Changer de compte',
  },
  en: {
    locale: 'en-US',
    email: 'Email address',
    send: 'Email me a sign-in link',
    sent: 'A sign-in link has been sent',
    welcome: 'Welcome to Kerno',
    first: 'To connect Claude, first create your workspace',
    terms: /I accept the terms of service/,
    create: 'Create my workspace',
    title: 'Connect Claude to Kerno',
    unverified: 'This application has not been verified by Kerno',
    write: 'Read and save',
    allow: 'Authorize',
    choose: 'Choose a workspace',
    signedIn: 'Signed in as',
    switchAccount: 'Switch account',
  },
} as const;

describe('consentement OAuth e2e', () => {
  for (const lang of ['fr', 'en'] as const)
    it(`connexion, consentement, retour vers l’application avec le code (${lang})`, async () => {
      const t = TEXT[lang];
      const reg = await fetch(`${srv.base}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }),
      });
      const { client_id } = (await reg.json()) as { client_id: string };
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const u = new URL(`${srv.base}/oauth/authorize`);
      for (const [k, v] of Object.entries({
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'xyz',
      }))
        u.searchParams.set(k, v);

      const ctx = await browser.newContext({ locale: t.locale });
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on('console', (m) => {
        if (m.type() === 'error' && /Content Security Policy|Refused to/i.test(m.text()))
          errors.push(m.text());
      });
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      let callback = '';
      await page.route('https://client.example.test/**', (r) => {
        callback = r.request().url();
        return r.fulfill({ status: 200, contentType: 'text/html', body: '<p>ok</p>' });
      });

      await page.goto(u.toString());
      await page.waitForURL(/\/login\?next=%2Fautoriser%2F/);
      const email = `consent-${lang}-${Date.now()}@kerno.test`;
      expect(await page.locator('html').getAttribute('lang')).toBe(lang);
      await page.getByLabel(t.email).fill(email);
      await page.getByRole('button', { name: t.send }).click();
      await expect.poll(() => page.getByText(t.sent).count()).toBe(1);
      await page.goto(/https?:\/\/\S+/.exec(srv.mailer.last(email)!.text)![0]);
      await page.waitForURL(/\/autoriser\//);
      // Première connexion : l'espace se crée d'abord, case « professionnel + conditions » cochée.
      await page.getByRole('heading', { level: 1, name: t.welcome }).waitFor();
      expect(await page.getByText(t.first).count()).toBe(1);
      await page.getByRole('checkbox', { name: t.terms }).check();
      await page.getByRole('button', { name: t.create }).click();
      await page.getByRole('heading', { name: t.title }).waitFor();
      expect(await page.getByText(t.unverified).count()).toBe(1);
      // Le compte connecté est visible, avec de quoi en changer avant d'autoriser.
      expect(await page.locator('.card').getByText(t.signedIn).count()).toBe(1);
      expect(await page.getByRole('button', { name: t.switchAccount }).count()).toBe(1);
      expect(await page.getByRole('radio', { name: t.write }).isChecked()).toBe(true);
      // L'espace se choisit dans le formulaire : pas de sélecteur latéral « Choisir un espace ».
      expect(await page.locator('details.org').count()).toBe(0);
      expect(await page.getByText(t.choose).count()).toBe(0);

      await page.evaluate(axeSource);
      const violations = await page.evaluate(async () => {
        const g = globalThis as any;
        const r = await g.axe.run(g.document, { resultTypes: ['violations'] });
        return r.violations.map((v: any) => ({ id: v.id, impact: v.impact }));
      });
      expect(
        violations.filter((v: { impact: string }) => v.impact === 'serious' || v.impact === 'critical'),
      ).toEqual([]);
      if (process.env.KERNO_SCREENSHOTS)
        await page.screenshot({ path: process.env.KERNO_SCREENSHOTS, fullPage: true });

      await page.getByRole('button', { name: t.allow }).click();
      await expect.poll(() => callback).toMatch(/^https:\/\/client\.example\.test\/callback\?/);
      const back = new URL(callback);
      expect(back.searchParams.get('code')).toMatch(/^mb_oac_/);
      expect(back.searchParams.get('state')).toBe('xyz');
      expect(errors).toEqual([]);
      await ctx.close();
    });

  it('un espace en suppression programmée n’est pas proposé au consentement', async () => {
    const reg = await fetch(`${srv.base}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [REDIRECT] }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const authorizeUrl = () => {
      const u = new URL(`${srv.base}/oauth/authorize`);
      const challenge = createHash('sha256')
        .update(randomBytes(32).toString('base64url'))
        .digest('base64url');
      for (const [k, v] of Object.entries({
        response_type: 'code',
        client_id,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: 'del',
      }))
        u.searchParams.set(k, v);
      return u.toString();
    };
    const ctx = await browser.newContext({ locale: 'fr-FR' });
    const page = await ctx.newPage();
    await page.goto(authorizeUrl());
    await page.waitForURL(/\/login\?next=%2Fautoriser%2F/);
    const email = `consent-suppr-${Date.now()}@kerno.test`;
    await page.getByLabel('Adresse e-mail').fill(email);
    await page.getByRole('button', { name: 'Recevoir un lien de connexion' }).click();
    await expect.poll(() => page.getByText('Un lien de connexion a été envoyé').count()).toBe(1);
    await page.goto(/https?:\/\/\S+/.exec(srv.mailer.last(email)!.text)![0]);
    await page.waitForURL(/\/autoriser\//);
    await page.getByRole('checkbox', { name: /J’accepte les conditions générales/ }).check();
    await page.getByRole('button', { name: 'Créer mon espace' }).click();
    await page.getByRole('heading', { name: 'Connecter Claude à Kerno' }).waitFor();
    const slug = (
      await h.db.pool.query<{ slug: string }>(
        `SELECT o.slug::text AS slug FROM auth.organization o JOIN auth.member m ON m.organization_id = o.id
         JOIN auth.user u ON u.id = m.user_id WHERE u.email = $1`,
        [email],
      )
    ).rows[0]!.slug;
    await h.db.pool.query(
      "UPDATE kerno.orgs SET status = 'deleting' WHERE id = (SELECT id FROM auth.organization WHERE slug = $1)",
      [slug],
    );
    // Nouvelle connexion : le seul espace est en suppression, la page propose d'en créer un neuf.
    await page.goto(authorizeUrl());
    await page.waitForURL(/\/autoriser\//);
    await expect
      .poll(() => page.getByText('Pour connecter Claude, créez d’abord votre espace').count())
      .toBe(1);
    expect(await page.getByRole('button', { name: 'Autoriser' }).count()).toBe(0);
    await page.getByRole('checkbox', { name: /J’accepte les conditions générales/ }).check();
    await page.getByRole('button', { name: 'Créer mon espace' }).click();
    await page.getByRole('heading', { name: 'Connecter Claude à Kerno' }).waitFor();
    expect(await page.getByText(`@${slug}`).count()).toBe(0);
    expect(await page.locator('main').innerText()).not.toContain(slug);
    await ctx.close();
  });
});
