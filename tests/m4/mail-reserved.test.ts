/** Aucun envoi réel vers un domaine réservé (adresses du parcours e2e), sauf vers Mailpit en local. */
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isReservedMailDomain, SmtpMailer } from '../../packages/mail/src/mail.ts';

describe('domaines réservés', () => {
  it('reconnaît les domaines sans boîte possible', () => {
    for (const a of [
      'e2e-1@parcours.kerno.test',
      'x@example.com',
      'y@foo.invalid',
      'z@example',
      'a@localhost',
    ])
      expect(isReservedMailDomain(a), a).toBe(true);
    for (const a of ['etienne@kerno.md', 'x@gmail.com', 'x@test.fr', 'x@example.fr', 'x@mytest.com'])
      expect(isReservedMailDomain(a), a).toBe(false);
  });

  it('le relais réel ne reçoit aucune connexion pour une adresse réservée', async () => {
    let connections = 0;
    const srv = createServer((s) => {
      connections++;
      s.destroy();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    // nom d'hôte non local qui résout vers le serveur de test : seul le filtre doit empêcher l'envoi
    const m = new SmtpMailer(`smtp://relay.example.org:${port}`, 'Kerno <no-reply@kerno.md>');
    await m.send({ to: 'e2e-1@parcours.kerno.test', subject: 's', text: 't' });
    expect(connections).toBe(0);
    srv.close();
  });
});
