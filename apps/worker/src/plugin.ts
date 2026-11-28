/**
 * Points d'extension du worker. La version libre n'en fournit aucun ; l'instance hébergée
 * (kerno.md) y branche la facturation Stripe et la mesure d'audience (fichier `cloud.ts`, hors du
 * dépôt public).
 */
import type { ScriptRun } from '@kerno/bus';
import type { pg } from '@kerno/db';
import type { Redis } from 'iovalkey';
import type { StorageRoller } from './jobs.ts';
import type { SubscriptionApi } from './retention.ts';

export interface WorkerJob {
  name: string;
  /** Période de la boucle continue (mode non serverless). */
  everyMs: number;
  /** Passe unique (cron serverless, mode `once`). */
  run: () => Promise<unknown>;
  /** Passage de la boucle continue (défaut : `run`). */
  tick?: () => Promise<unknown>;
}

export interface WorkerPlugin {
  /** Tâches globales, exécutées seulement sur le shard 0, avant la rétention. */
  jobs?: WorkerJob[];
  /** Résiliation des abonnements avant la purge d'une org. */
  subscriptions?: SubscriptionApi;
  flush?: () => Promise<unknown>;
}

export type WorkerPluginFactory = (o: {
  env: NodeJS.ProcessEnv;
  log: (o: Record<string, unknown>) => void;
  pool: pg.Pool;
  redis: Redis;
  run: ScriptRun;
  roller: StorageRoller;
  role?: string;
}) => WorkerPlugin;
