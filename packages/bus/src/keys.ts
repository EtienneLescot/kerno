import { isValidPath, KernoError, UUID_RE } from '@kerno/core';

/**
 * Construction des clés Valkey. Le préfixe d'org est TOUJOURS dérivé d'un org_id validé
 * (jamais du chemin) et le chemin est revalidé : aucune entrée ne peut sortir du hash tag.
 */
export class OrgKeys {
  readonly p: string;
  constructor(readonly orgId: string) {
    if (!UUID_RE.test(orgId)) throw new Error(`invalid org id ${orgId}`);
    this.p = `kn:{${orgId}}:`;
  }
  private path(path: string): string {
    if (!isValidPath(path)) throw new KernoError('INVALID_ARGUMENT', `invalid topic path '${path}'`);
    return path;
  }
  t = (path: string) => `${this.p}t:${this.path(path)}`;
  e = (path: string) => `${this.p}e:${this.path(path)}`;
  l = (path: string) => `${this.p}l:${this.path(path)}`;
  /** Commentaires d'un topic (hash : id → JSON), à part du contenu et de ses versions. */
  cm = (path: string) => `${this.p}cm:${this.path(path)}`;
  get idx() {
    return `${this.p}idx`;
  }
  get exp() {
    return `${this.p}exp`;
  }
  get seq() {
    return `${this.p}seq`;
  }
  get ob() {
    return `${this.p}ob`;
  }
  get cfg() {
    return `${this.p}cfg`;
  }
  get capx() {
    return `${this.p}capx`;
  }
  get mst() {
    return `${this.p}m:st`;
  }
  get aclv() {
    return `${this.p}aclv`;
  }
  get ro() {
    return `${this.p}ro`;
  }
  get rlOrg() {
    return `${this.p}rl:o`;
  }
  rlKey = (keyId: string) => `${this.p}rl:k:${keyId}`;
  opsMonth = (month: string) => `${this.p}m:ops:${month}`;
  opsHour = (hour: string) => `${this.p}m:ops:h:${hour}`;
  idem = (h: string) => `${this.p}idem:${h}`;
  xp = (jti: string) => `${this.p}xp:${jti}`;
  get exportLock() {
    return `${this.p}xl`;
  }
  exportHour = (hour: string) => `${this.p}xh:${hour}`;
}

export const EXP_ORGS = 'kn:exp:orgs';
export const INVAL_CHANNEL = 'kn:inval';
