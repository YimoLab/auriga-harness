/**
 * Normalized provider errors. Adapters map transport, HTTP and payload
 * failures into these categories so the kernel and future retry policy can
 * decide without knowing which provider produced them.
 */
export type ProviderErrorKind = "aborted" | "timeout" | "network" | "http" | "parse";

export interface ProviderErrorOptions {
  readonly kind: ProviderErrorKind;
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;
  readonly cause?: unknown;
}

export class ProviderError extends Error {
  readonly kind: ProviderErrorKind;
  readonly code: string;
  readonly retryable: boolean;
  readonly status?: number;

  constructor(message: string, options: ProviderErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderError";
    this.kind = options.kind;
    this.code = options.code;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
  }
}

/** 429 and 5xx are retryable; other HTTP statuses are not. */
export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}
