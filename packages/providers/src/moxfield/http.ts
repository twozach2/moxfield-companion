import { policyBlocked, transient } from '../errors.js';

export interface TransportRequest {
  method: 'GET';
  headers: Record<string, string>;
  timeoutMs: number;
  /** When set, same-origin redirects may be followed (max 3 hops). */
  allowedOrigin?: string;
}

export interface TransportResponse {
  status: number;
  contentType: string | null;
  retryAfterSeconds: number | null;
  body: string;
}

export interface Transport {
  request(url: string, request: TransportRequest): Promise<TransportResponse>;
}

export function parseRetryAfter(value: string | null): number | null {
  if (value === null || value.trim() === '') {
    return null;
  }
  const asSeconds = Number.parseInt(value, 10);
  if (Number.isInteger(asSeconds) && `${asSeconds}` === value.trim()) {
    return Math.max(0, asSeconds);
  }
  const asDate = Date.parse(value);
  if (!Number.isNaN(asDate)) {
    return Math.max(0, Math.round((asDate - Date.now()) / 1000));
  }
  return null;
}

/**
 * Fetch-based transport with the guardrails PLAN.md §5.2 requires:
 * hard request timeouts, redirects disabled by default (same-origin
 * redirection followed only when `allowedOrigin` is set, max 3 hops).
 */
export function fetchTransport(fetchImpl: typeof fetch = globalThis.fetch): Transport {
  return {
    async request(url: string, request: TransportRequest): Promise<TransportResponse> {
      let currentUrl = url;
      let hops = 0;
      for (;;) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), request.timeoutMs);
        let response: Response;
        try {
          response = await fetchImpl(currentUrl, {
            method: request.method,
            headers: request.headers,
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch (cause) {
          throw transient(`request failed: ${(cause as Error).message}`, { cause });
        } finally {
          clearTimeout(timer);
        }
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (request.allowedOrigin === undefined || location === null || hops >= 3) {
            throw policyBlocked(
              `refusing to follow redirect (status ${response.status}, location ${location ?? 'unknown'})`,
            );
          }
          let next: URL;
          try {
            next = new URL(location, currentUrl);
          } catch {
            throw policyBlocked(`redirect location is not a valid URL: ${location}`);
          }
          if (next.origin !== request.allowedOrigin) {
            throw policyBlocked(
              `redirect target origin ${next.origin} differs from the configured provider origin`,
            );
          }
          currentUrl = next.toString();
          hops += 1;
          continue;
        }
        const contentType = response.headers.get('content-type');
        return {
          status: response.status,
          contentType,
          retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after')),
          body: await response.text(),
        };
      }
    },
  };
}
