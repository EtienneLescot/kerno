/**
 * Client SMTP minimal (sans dépendance) : Mailpit en local (`smtp://127.0.0.1:1025`), Scaleway TEM
 * en production (`smtps://user:pass@smtp.tem.scaleway.com:465` ou `smtp://…:587` avec STARTTLS).
 */
import net from 'node:net';
import tls from 'node:tls';

export interface SmtpMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
}

function encodeHeader(s: string) {
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`;
}

export async function sendSmtp(url: string, m: SmtpMessage): Promise<void> {
  const u = new URL(url);
  const secure = u.protocol === 'smtps:';
  const port = Number(u.port || (secure ? 465 : 25));
  let sock: net.Socket = secure
    ? tls.connect({ host: u.hostname, port, servername: u.hostname })
    : net.connect({ host: u.hostname, port });
  sock.setTimeout(15_000);
  let buf = '';
  let waiter: ((line: string) => void) | null = null;
  const onData = (d: Buffer) => {
    buf += d.toString('utf8');
    // réponse complète : dernière ligne « NNN texte »
    const lines = buf.split('\r\n');
    for (let i = 0; i < lines.length - 1; i++) {
      if (/^\d{3} /.test(lines[i]!)) {
        const resp = lines.slice(0, i + 1).join('\n');
        buf = lines.slice(i + 1).join('\r\n');
        const w = waiter;
        waiter = null;
        w?.(resp);
        return;
      }
    }
  };
  const attach = (s: net.Socket) => s.on('data', onData);
  attach(sock);
  const read = () =>
    new Promise<string>((res, rej) => {
      waiter = res;
      sock.once('error', rej);
      sock.once('timeout', () => rej(new Error('smtp timeout')));
    });
  const cmd = async (line: string | null, expect: number) => {
    const p = read();
    if (line !== null) sock.write(`${line}\r\n`);
    const r = await p;
    if (!r.startsWith(String(expect))) throw new Error(`smtp: expected ${expect}, got ${r.slice(0, 120)}`);
    return r;
  };
  try {
    await cmd(null, 220);
    let ehlo = await cmd('EHLO kerno.md', 250);
    if (!secure && /STARTTLS/i.test(ehlo) && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') {
      await cmd('STARTTLS', 220);
      sock.removeListener('data', onData);
      sock = tls.connect({ socket: sock, servername: u.hostname });
      attach(sock);
      await new Promise((r) => sock.once('secureConnect', r));
      ehlo = await cmd('EHLO kerno.md', 250);
    }
    if (u.username) {
      const plain = Buffer.from(
        `\0${decodeURIComponent(u.username)}\0${decodeURIComponent(u.password)}`,
      ).toString('base64');
      await cmd(`AUTH PLAIN ${plain}`, 235);
    }
    const from = parseAddress(m.from);
    if (/[\r\n<>]/.test(m.to) || /[\r\n<>]/.test(from.address)) throw new Error('smtp: invalid address');
    await cmd(`MAIL FROM:<${from.address}>`, 250);
    await cmd(`RCPT TO:<${m.to}>`, 250);
    await cmd('DATA', 354);
    const body = [
      `From: ${encodeHeader(from.name)} <${from.address}>`,
      `To: <${m.to}>`,
      `Subject: ${encodeHeader(m.subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: 8bit',
      `Date: ${new Date().toUTCString()}`,
      '',
      m.text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..'),
      '.',
    ].join('\r\n');
    await cmd(body, 250);
    await cmd('QUIT', 221).catch(() => {});
  } finally {
    sock.destroy();
  }
}

/** Accepte « adresse » ou « Nom <adresse> » (forme usuelle de MAIL_FROM). */
export function parseAddress(v: string): { name: string; address: string } {
  const m = /^\s*"?([^"<]*?)"?\s*<([^<>\s]+)>\s*$/.exec(v);
  if (m) return { name: m[1]!.trim() || 'Kerno', address: m[2]! };
  return { name: 'Kerno', address: v.trim() };
}
