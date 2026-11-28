/** Envoi d'e-mails (Magic Link, alertes de dépenses, relances d'impayé). */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface Mailer {
  send(m: MailMessage): Promise<void>;
}

/** Boîte d'envoi en mémoire (tests, dev sans Mailpit). */
export class MemoryMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  async send(m: MailMessage) {
    this.sent.push(m);
  }
  last(to: string) {
    return [...this.sent].reverse().find((m) => m.to === to);
  }
}

/**
 * Domaines réservés (RFC 2606 et 6761) : aucune boîte n'y existe. Un envoi vers eux ne ferait que
 * produire un rebond et dégrader la réputation de l'expéditeur ; c'est le cas des adresses du parcours
 * de bout en bout (tests/journey), qui lit le lien magique en base.
 */
export const isReservedMailDomain = (to: string) =>
  /@(?:[^@]+\.)?(?:test|invalid|example|localhost|example\.(?:com|net|org))$/i.test(to.trim());

const isLocalRelay = (url: string) => {
  try {
    return /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\]|mailpit|[^.]+)$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
};

/** Envoi SMTP minimal (Mailpit en local, Scaleway TEM en production via relais SMTP). */
export class SmtpMailer implements Mailer {
  constructor(
    private readonly url: string,
    private readonly from: string,
  ) {}
  async send(m: MailMessage) {
    // Relais réel (TEM) seulement : en local, Mailpit capture tout, adresses réservées comprises.
    if (isReservedMailDomain(m.to) && !isLocalRelay(this.url)) return;
    const { sendSmtp } = await import('./smtp.ts');
    await sendSmtp(this.url, { from: this.from, to: m.to, subject: m.subject, text: m.text });
  }
}
