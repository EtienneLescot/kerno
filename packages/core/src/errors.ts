/** Catalogue d'erreurs standardisées (SPEC §4.4). */
export const ERRORS = {
  INVALID_ARGUMENT: { http: 400, retryable: false },
  UNAUTHENTICATED: { http: 401, retryable: false },
  PAYMENT_REQUIRED: { http: 402, retryable: false },
  SPEND_CAP_REACHED: { http: 402, retryable: false },
  FORBIDDEN: { http: 403, retryable: false },
  ORG_SUSPENDED: { http: 403, retryable: false },
  NOT_FOUND: { http: 404, retryable: false },
  VERSION_CONFLICT: { http: 409, retryable: true },
  ALREADY_EXISTS: { http: 409, retryable: false },
  NOT_CLAIMED: { http: 409, retryable: false },
  PAYLOAD_TOO_LARGE: { http: 413, retryable: false },
  /** Gros changement fait par un agent (suppression, réécriture massive) : accord explicite requis. */
  CONFIRMATION_REQUIRED: { http: 428, retryable: false },
  CLAIMED: { http: 423, retryable: true },
  RATE_LIMITED: { http: 429, retryable: true },
  QUOTA_EXCEEDED: { http: 507, retryable: false },
  INTERNAL: { http: 500, retryable: true },
  UNAVAILABLE: { http: 503, retryable: true },
} as const;

export type ErrorCode = keyof typeof ERRORS;

export class KernoError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;
  readonly retryAfterMs: number | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'KernoError';
    this.code = code;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
  }

  get http(): number {
    return ERRORS[this.code].http;
  }

  get retryable(): boolean {
    return ERRORS[this.code].retryable;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs !== undefined ? { retry_after_ms: this.retryAfterMs } : {}),
      ...(Object.keys(this.details).length ? { details: this.details } : {}),
    };
  }
}

export const isKernoError = (e: unknown): e is KernoError => e instanceof KernoError;
