/**
 * Discriminated provider errors (PLAN.md §5.1). The sync engine maps these to
 * per-item failures or scope-level stops per PLAN.md §7.3; nothing here is
 * ever retried blindly.
 */
export type ProviderErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'transient'
  | 'schema_mismatch'
  | 'policy_blocked'
  | 'invalid_input';

export interface ProviderErrorOptions {
  status?: number;
  retryAfterSeconds?: number | null;
  /** Sanitized diagnostic snippet safe for quarantine (never credentials). */
  diagnostic?: string;
  cause?: unknown;
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  readonly diagnostic: string | null;

  constructor(kind: ProviderErrorKind, message: string, options: ProviderErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProviderError';
    this.kind = kind;
    this.status = options.status ?? null;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
    this.diagnostic = options.diagnostic ?? null;
  }
}

export function unauthorized(message: string, options: ProviderErrorOptions = {}): ProviderError {
  return new ProviderError('unauthorized', message, options);
}

export function forbidden(message: string, options: ProviderErrorOptions = {}): ProviderError {
  return new ProviderError('forbidden', message, options);
}

export function providerNotFound(
  message: string,
  options: ProviderErrorOptions = {},
): ProviderError {
  return new ProviderError('not_found', message, options);
}

export function rateLimited(
  message: string,
  retryAfterSeconds: number | null,
  options: ProviderErrorOptions = {},
): ProviderError {
  return new ProviderError('rate_limited', message, { retryAfterSeconds, ...options });
}

export function transient(message: string, options: ProviderErrorOptions = {}): ProviderError {
  return new ProviderError('transient', message, options);
}

export function schemaMismatch(message: string, options: ProviderErrorOptions = {}): ProviderError {
  return new ProviderError('schema_mismatch', message, options);
}

export function policyBlocked(message: string, options: ProviderErrorOptions = {}): ProviderError {
  return new ProviderError('policy_blocked', message, options);
}

export function providerInvalidInput(
  message: string,
  options: ProviderErrorOptions = {},
): ProviderError {
  return new ProviderError('invalid_input', message, options);
}
