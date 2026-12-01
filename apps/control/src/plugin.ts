/**
 * Points d'extension du control plane. La version libre n'en fournit aucun ; l'instance hébergée
 * (kerno.md) y branche la facturation Stripe, la mesure d'audience et la confirmation de contrat
 * (fichier `cloud.ts`, hors du dépôt public).
 */
import type { Mailer } from '@kerno/mail';
import type { Redis } from 'iovalkey';
import type pg from 'pg';
import type { ControlAppOptions } from './app.ts';
import type { SignupMethod } from './auth.ts';
import type { ControlService } from './service.ts';

export type Log = (o: unknown) => void;
type Props = Record<string, string | number | boolean>;

export interface ControlRuntime {
  env: NodeJS.ProcessEnv;
  log: Log;
  pool: pg.Pool;
  redis: Redis;
  cp: ControlService;
  mailer: Mailer;
  publicUrl: string;
  controlRole?: string;
}

export interface ControlPlugin {
  /** Événements produit (création d'espace, de clé…), par org. */
  events?: (event: string, orgId: string, props?: Props, userId?: string) => void;
  /** Compte créé ; `method` : moyen d'inscription (email, github, google, other). */
  onUserCreated?: (userId: string, method: SignupMethod) => void;
  /** Options supplémentaires de l'application (routes, mesure de la console, crochets). */
  app?: (rt: ControlRuntime) => Partial<ControlAppOptions>;
  stop?: () => void;
}

export type ControlPluginFactory = (o: { env: NodeJS.ProcessEnv; log: Log }) => ControlPlugin;
