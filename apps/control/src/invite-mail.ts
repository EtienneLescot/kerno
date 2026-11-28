/**
 * E-mails d'invitation (partage d'un dossier ou d'un sujet, invitation à rejoindre un espace).
 *
 * Destinataire qui ne connaît pas forcément Kerno : une phrase d'explication, le lien d'acceptation,
 * une mention discrète « Partagé avec Kerno · kerno.md ». Les deux langues figurent dans le même
 * message (la langue du destinataire est inconnue), celle de l'expéditeur d'abord.
 *
 * Minimisation (RGPD, art. 5.1.c) : l'e-mail ne contient aucune donnée partagée. Seulement le nom de
 * l'expéditeur, celui de son espace et le nom du dossier (ou du sujet) ; ni contenu, ni message libre
 * (le mot de l'expéditeur s'affiche sur la page d'acceptation, après ouverture du lien personnel).
 */
import type { MailMessage } from '@kerno/mail';

export type Lang = 'fr' | 'en';
export type ShareAccess = 'read' | 'append' | 'write';

/** Kerno en une phrase, pour quelqu'un qui n'en a jamais entendu parler. */
export const KERNO_PITCH: Record<Lang, string> = {
  fr: 'Kerno est un espace de travail headless : les projets, documents et décisions d’une équipe, hébergés en France, que chacun lit et modifie depuis son assistant IA (Claude, ChatGPT, Gemini, Codex…). Pour mettre tout le monde à la page.',
  en: 'Kerno is a headless workspace: a team’s projects, documents and decisions, hosted in France, which everyone reads and edits from their own AI assistant (Claude, ChatGPT, Gemini, Codex…). To get everyone on the same page.',
};

const SITE = 'https://kerno.md';
/** Lien du pied de page, marqué pour la mesure d'audience du site (sans identifiant personnel). */
export const siteLink = (lang: Lang, kind: 'share' | 'member') =>
  `${SITE}${lang === 'en' ? '/en/' : '/'}?utm_source=invitation&utm_medium=email&utm_campaign=${kind}`;

const FOOTER: Record<Lang, string> = {
  fr: 'Partagé avec Kerno · kerno.md',
  en: 'Shared with Kerno · kerno.md',
};

const day = (v: string, lang: Lang) =>
  new Date(v).toLocaleDateString(lang === 'en' ? 'en-GB' : 'fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Paris',
  });

/** Nom affichable sans retour à la ligne ni caractère de contrôle (en-têtes et corps de l'e-mail). */
const clean = (s: string, max = 120) =>
  s
    // biome-ignore lint/suspicious/noControlCharactersInRegex: on retire justement les caractères de contrôle
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
    .slice(0, max);

function assemble(order: Lang, parts: Record<Lang, string[]>, kind: 'share' | 'member') {
  const langs: Lang[] = order === 'en' ? ['en', 'fr'] : ['fr', 'en'];
  const blocks = langs.map((l) => [...parts[l], '', `${FOOTER[l]} — ${siteLink(l, kind)}`].join('\n'));
  return blocks.join('\n\n---\n\n');
}

export interface ShareInvite {
  /** Nom de la personne qui partage (ou son adresse si elle n'a pas de nom). */
  from: string;
  /** Nom de son espace. */
  org: string;
  path: string;
  kind: 'folder' | 'topic';
  access: ShareAccess;
  accessExp: string | null;
  inviteExp: string;
  /** Lien d'acceptation personnel (/accept#mbs_…). */
  url: string;
  /** Langue de l'expéditeur, placée en premier. */
  lang?: Lang;
}

export function shareInvitationMail(to: string, d: ShareInvite): MailMessage {
  const from = clean(d.from);
  const org = clean(d.org);
  const path = clean(d.path, 200);
  const level = {
    fr: { read: 'en lecture', append: 'en lecture et ajout', write: 'en lecture et écriture' }[d.access],
    en: { read: 'read-only', append: 'read and add', write: 'read and write' }[d.access],
  };
  const what = {
    fr: d.kind === 'folder' ? `le dossier « ${path} »` : `le sujet « ${path} »`,
    en: d.kind === 'folder' ? `the folder "${path}"` : `the topic "${path}"`,
  };
  const until = {
    fr: d.accessExp ? `, jusqu’au ${day(d.accessExp, 'fr')}` : '',
    en: d.accessExp ? `, until ${day(d.accessExp, 'en')}` : '',
  };
  const text = assemble(
    d.lang ?? 'fr',
    {
      fr: [
        'Bonjour,',
        '',
        `${from} (${org}) vous partage ${what.fr} sur Kerno, ${level.fr}${until.fr}.`,
        '',
        KERNO_PITCH.fr,
        '',
        'Ouvrir le partage (compte gratuit créé en un clic si vous n’en avez pas) :',
        d.url,
        '',
        `Ce lien est personnel et ne sert qu’une fois ; il expire le ${day(d.inviteExp, 'fr')}. Si vous ne connaissez pas l’expéditeur, ignorez ce message.`,
      ],
      en: [
        'Hello,',
        '',
        `${from} (${org}) is sharing ${what.en} with you on Kerno, ${level.en}${until.en}.`,
        '',
        KERNO_PITCH.en,
        '',
        'Open the share (a free account is created in one click if you do not have one):',
        d.url,
        '',
        `This link is personal and works once; it expires on ${day(d.inviteExp, 'en')}. If you do not know the sender, ignore this message.`,
      ],
    },
    'share',
  );
  return {
    to,
    subject:
      d.lang === 'en'
        ? `${from} shared "${path}" with you on Kerno`
        : `${from} vous partage « ${path} » sur Kerno`,
    text,
  };
}

export interface MemberInvite {
  from: string;
  org: string;
  slug?: string | null;
  role: string;
  url: string;
  lang?: Lang;
}

const ROLE: Record<Lang, Record<string, string>> = {
  fr: { owner: 'propriétaire', admin: 'administrateur', member: 'membre' },
  en: { owner: 'owner', admin: 'admin', member: 'member' },
};

export function memberInvitationMail(to: string, d: MemberInvite): MailMessage {
  const from = clean(d.from);
  const org = clean(d.org);
  const slug = d.slug ? ` (@${clean(d.slug, 40)})` : '';
  const role = (l: Lang) => ROLE[l][d.role] ?? clean(d.role, 20);
  const text = assemble(
    d.lang ?? 'fr',
    {
      fr: [
        'Bonjour,',
        '',
        `${from} vous invite à rejoindre l’espace ${org}${slug} sur Kerno, en tant que ${role('fr')}.`,
        '',
        KERNO_PITCH.fr,
        '',
        'Rejoindre l’espace (compte gratuit créé en un clic si vous n’en avez pas) :',
        d.url,
        '',
        'Connectez-vous avec cette adresse e-mail. Si vous ne connaissez pas l’expéditeur, ignorez ce message.',
      ],
      en: [
        'Hello,',
        '',
        `${from} invites you to join the workspace ${org}${slug} on Kerno, as ${/^[aeiou]/.test(role('en')) ? 'an' : 'a'} ${role('en')}.`,
        '',
        KERNO_PITCH.en,
        '',
        'Join the workspace (a free account is created in one click if you do not have one):',
        d.url,
        '',
        'Sign in with this email address. If you do not know the sender, ignore this message.',
      ],
    },
    'member',
  );
  return {
    to,
    subject:
      d.lang === 'en'
        ? `${from} invites you to join ${org} on Kerno`
        : `${from} vous invite à rejoindre ${org} sur Kerno`,
    text,
  };
}
