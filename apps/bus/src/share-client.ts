/**
 * Outils MCP de partage : le data plane transmet l'appel au control plane, qui possède les partages,
 * l'envoi des invitations et les droits de console. Appel signé (signInternal), une tentative,
 * délai borné (le control plane peut démarrer à froid en serverless).
 */
import type { Principal } from '@kerno/bus';
import { ERRORS, type ErrorCode, KernoError, signInternal } from '@kerno/core';
import type { ShareGateway, ShareOp } from '@kerno/mcp';

export class ControlShareClient implements ShareGateway {
  constructor(
    private readonly o: {
      /** Base du control plane, ex. https://console.kerno.md */
      baseUrl: string;
      secret: string;
      timeoutMs?: number;
      fetch?: typeof fetch;
    },
  ) {}

  async call(p: Principal, op: ShareOp, args: Record<string, unknown>) {
    const body = JSON.stringify(args);
    const ts = Date.now();
    const sig = signInternal(this.o.secret, { op, orgId: p.orgId, keyId: p.keyId, ts, body });
    let res: Response;
    try {
      res = await (this.o.fetch ?? fetch)(
        `${this.o.baseUrl.replace(/\/+$/, '')}/internal/agent-shares/${op}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-kerno-org': p.orgId,
            'x-kerno-key': p.keyId,
            'x-kerno-ts': String(ts),
            'x-kerno-signature': sig,
          },
          body,
          signal: AbortSignal.timeout(this.o.timeoutMs ?? 20_000),
        },
      );
    } catch {
      throw new KernoError('UNAVAILABLE', 'sharing service unreachable, try again', {}, 2_000);
    }
    const j = (await res.json().catch(() => null)) as {
      result?: Record<string, unknown>;
      error?: { code?: string; message?: string; details?: Record<string, unknown>; retry_after_ms?: number };
    } | null;
    if (j?.result && res.ok) return j.result;
    const e = j?.error;
    if (e?.code && e.code in ERRORS && e.code !== 'UNAUTHENTICATED')
      throw new KernoError(e.code as ErrorCode, e.message ?? e.code, e.details ?? {}, e.retry_after_ms);
    // Signature refusée ou réponse illisible : panne de configuration, pas une faute de l'appelant.
    throw new KernoError(
      e?.code === 'UNAUTHENTICATED' && res.ok ? 'UNAUTHENTICATED' : 'UNAVAILABLE',
      e?.message ?? 'sharing service unavailable',
    );
  }
}
