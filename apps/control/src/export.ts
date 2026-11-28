/**
 * Export complet d'un espace (portabilité, Data Act) : le control plane signe un jeton de
 * téléchargement court, le data plane sert l'archive (kerno-export/1, jsonl ou zip).
 */
import { KernoError } from '@kerno/core';
import type { ExportTokens } from '@kerno/export';
import type { Hono } from 'hono';
import type { Env, Helpers } from './app.ts';
import type { ControlService } from './service.ts';

export interface OrgExportOptions {
  cp: ControlService;
  /** Secret partagé avec le data plane. */
  tokens: ExportTokens;
  /** URL publique du data plane. */
  busPublicUrl: string;
}

export async function exportOrg(
  o: OrgExportOptions,
  userId: string,
  orgId: string,
  b: { format?: unknown; include_events?: unknown },
) {
  const format = b.format === 'zip' ? 'zip' : 'jsonl';
  await o.cp.orgTx(orgId, userId, 'owner', async (_t, audit) => {
    audit('org.export_requested', null, { format });
  });
  const t = o.tokens.sign({ orgId, keyId: `u:${orgId}:${userId}` } as never, {
    prefix: '*',
    format,
    include_events: b.include_events !== false,
    include_shared: false,
  });
  return {
    download_url: `${o.busPublicUrl.replace(/\/$/, '')}/v1/export/download/${t.token}`,
    expires_at: t.expiresAt,
    format,
  };
}

/** POST /api/cp/orgs/:orgId/export (propriétaire). Sans configuration : 503 UNAVAILABLE. */
export function mountExport(app: Hono<Env>, h: Helpers, o: OrgExportOptions | undefined) {
  app.post('/api/cp/orgs/:orgId/export', (c) =>
    h.json(
      c,
      h.body(c).then((x) => {
        if (!o) throw new KernoError('UNAVAILABLE', 'export is not configured');
        return exportOrg(o, c.get('userId'), c.req.param('orgId'), x as Record<string, unknown>);
      }),
    ),
  );
}
