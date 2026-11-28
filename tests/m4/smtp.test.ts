import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'vitest';
import { parseAddress, sendSmtp } from '../../packages/mail/src/smtp.ts';

/** Serveur SMTP strict : refuse un MAIL FROM qui n'est pas une adresse nue (comme Mailpit). */
async function strictSmtp() {
  const lines: string[] = [];
  const server = net.createServer((s) => {
    let data = false;
    let buf = '';
    s.write('220 test\r\n');
    s.on('data', (d) => {
      buf += d.toString('utf8');
      let i = buf.indexOf('\r\n');
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        lines.push(line);
        if (data) {
          if (line === '.') {
            data = false;
            s.write('250 queued\r\n');
          }
        } else if (line.startsWith('EHLO')) s.write('250 ok\r\n');
        else if (line.startsWith('MAIL FROM:'))
          s.write(
            /^MAIL FROM:<[^<>\s]+@[^<>\s]+>$/.test(line)
              ? '250 ok\r\n'
              : '501 5.5.4 invalid FROM parameter\r\n',
          );
        else if (line.startsWith('RCPT TO:')) s.write('250 ok\r\n');
        else if (line === 'DATA') {
          data = true;
          s.write('354 go\r\n');
        } else if (line === 'QUIT') s.end('221 bye\r\n');
        i = buf.indexOf('\r\n');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return { url: `smtp://127.0.0.1:${port}`, lines, close: () => server.close() };
}

test('parseAddress accepte « Nom <adresse> » et une adresse nue', () => {
  assert.deepEqual(parseAddress('Kerno <no-reply@kerno.md>'), {
    name: 'Kerno',
    address: 'no-reply@kerno.md',
  });
  assert.deepEqual(parseAddress('"Équipe Kerno" <a@b.fr>'), { name: 'Équipe Kerno', address: 'a@b.fr' });
  assert.deepEqual(parseAddress('no-reply@kerno.md'), { name: 'Kerno', address: 'no-reply@kerno.md' });
});

test('MAIL_FROM au format « Kerno <adresse> » est accepté par un serveur strict', async () => {
  const srv = await strictSmtp();
  try {
    await sendSmtp(srv.url, {
      from: 'Kerno <no-reply@kerno.md>',
      to: 'x@example.com',
      subject: 'Lien',
      text: 'ok',
    });
    assert.ok(srv.lines.includes('MAIL FROM:<no-reply@kerno.md>'));
    assert.ok(srv.lines.includes('From: Kerno <no-reply@kerno.md>'));
  } finally {
    srv.close();
  }
});

test('une adresse avec retour à la ligne est refusée avant tout envoi', async () => {
  const srv = await strictSmtp();
  try {
    await assert.rejects(
      sendSmtp(srv.url, { from: 'a@b.fr', to: 'x@example.com>\r\nRCPT TO:<y@z.fr', subject: 's', text: 't' }),
      /invalid address/,
    );
  } finally {
    srv.close();
  }
});
