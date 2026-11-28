/** Identifiants de période (UTC) utilisés par les compteurs de facturation (SPEC §2.1). */
const pad = (n: number, w = 2) => String(n).padStart(w, '0');

export function monthId(d: Date): string {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}`;
}

export function hourId(d: Date): string {
  return `${monthId(d)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}`;
}

export function dayId(d: Date): string {
  return `${monthId(d)}${pad(d.getUTCDate())}`;
}

/** Identifiant de roulement aligné sur le quart d'heure : YYYYMMDDTHHMM. */
export function rollId(d: Date): string {
  const q = Math.floor(d.getUTCMinutes() / 15) * 15;
  return `${dayId(d)}T${pad(d.getUTCHours())}${pad(q)}`;
}

/** Fin du mois UTC en secondes Unix (expiration du drapeau capx). */
export function monthEndUnix(d: Date): number {
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000);
}
