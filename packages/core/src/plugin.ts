import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Extension facultative d'un service, chargée si le fichier existe à côté du point d'entrée
 * (ex. `cloud.ts` de l'instance hébergée kerno.md : facturation, mesure d'audience). Absent dans
 * la version libre : le service tourne sans.
 */
export async function loadOptional<T>(url: URL): Promise<T | undefined> {
  if (!existsSync(fileURLToPath(url))) return undefined;
  const m = (await import(url.href)) as { default: T };
  return m.default;
}
