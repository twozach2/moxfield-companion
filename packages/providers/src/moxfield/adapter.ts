import type { NormalizedCardSlot, NormalizedDeck } from '@moxfield-companion/domain';
import type { DiscoveryPage, DeckProvider, SourceDeckRef } from '../types.js';
import {
  forbidden,
  policyBlocked,
  providerInvalidInput,
  providerNotFound,
  rateLimited,
  schemaMismatch,
  transient,
  unauthorized,
  type ProviderError,
} from '../errors.js';
import type { Transport } from './http.js';
import { deckDetailSchema, discoveryEnvelopeSchema, type MoxfieldCardEntry } from './schemas.js';

export interface MoxfieldAdapterConfig {
  /** HTTPS origin only, no path, no credentials (validated in constructor). */
  baseUrl: string;
  /** The provider-approved identification string; required by policy. */
  userAgent: string;
  /** Account-bound username; discovered decks belong to this account scope. */
  username: string;
  timeoutMs: number;
}

/**
 * Provider-stated ceiling (Moxfield support, 2026-12-17; see
 * docs/access-policy.md): at most 1 request per second. Violations risk an
 * IP ban and permanent revocation of the approved User-Agent, so callers
 * must pass this as `maxRequestsPerMinute` to the sync engine.
 */
export const MOXFIELD_MAX_REQUESTS_PER_MINUTE = 60;

export function validateMoxfieldBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw providerInvalidInput(`provider base URL is not a valid URL: "${raw}"`);
  }
  if (url.protocol !== 'https:') {
    throw providerInvalidInput('provider base URL must use https');
  }
  if (url.username !== '' || url.password !== '') {
    throw providerInvalidInput('provider base URL must not embed credentials');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw providerInvalidInput('provider base URL must be an origin only (no path)');
  }
  if (url.search !== '' || url.hash !== '') {
    throw providerInvalidInput('provider base URL must not contain query or fragment');
  }
  return url.origin;
}

const DECK_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

function sanitizeSnippet(text: string, max = 200): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

function summarizeIssues(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`)
    .slice(0, 5)
    .join('; ');
}

function pushBoard(
  slots: NormalizedCardSlot[],
  board: NormalizedCardSlot['board'],
  value: Record<string, MoxfieldCardEntry> | MoxfieldCardEntry[] | undefined,
): void {
  if (value === undefined) {
    return;
  }
  const entries: MoxfieldCardEntry[] = Array.isArray(value) ? value : Object.values(value);
  for (const entry of entries) {
    slots.push({
      board,
      quantity: entry.quantity,
      rawName: entry.card.name,
      // Canonical naming is a catalog concern (M2); store the source name only.
      canonicalName: null,
      oracleId: entry.card.oracleId ?? null,
      printingId: entry.card.scryfallId ?? null,
      sourceCardId: entry.card.id ?? null,
      setCode: entry.card.setCode ?? null,
      collectorNumber: entry.card.collectorNumber ?? null,
      finish: entry.card.finish ?? (entry.card.foil === true ? 'foil' : 'unknown'),
      language: entry.card.language ?? null,
      tags: [],
    });
  }
}

/**
 * Moxfield source adapter behind the provider interface (PLAN.md §5.2).
 * Routes are community-documented candidates (§2.2) pending provider
 * confirmation; all construction is bound to the configured origin and
 * account, URLs are fixed-path with encoded segments, and every response
 * passes the guardrails of the transport. No state changes upstream, ever.
 */
export class MoxfieldProvider implements DeckProvider {
  readonly source = 'moxfield';

  private readonly origin: string;

  constructor(
    private readonly config: MoxfieldAdapterConfig,
    private readonly transport: Transport,
  ) {
    this.origin = validateMoxfieldBaseUrl(config.baseUrl);
  }

  async discover(input: { cursor?: string; pageSize: number }): Promise<DiscoveryPage> {
    let page = 1;
    if (input.cursor !== undefined) {
      const match = /^page:(\d+)$/.exec(input.cursor);
      if (match === null) {
        throw providerInvalidInput(`invalid discovery cursor: "${input.cursor}"`);
      }
      page = Number.parseInt(match[1]!, 10);
    }
    const url = this.buildUrl(`/v2/users/${encodeURIComponent(this.config.username)}/decks`, {
      page: String(page),
      pageSize: String(input.pageSize),
    });
    const payload = await this.requestJson(url, `discovery page ${page}`);
    const parsed = discoveryEnvelopeSchema.safeParse(payload);
    if (!parsed.success) {
      throw schemaMismatch(
        `discovery payload failed the candidate schema: ${summarizeIssues(parsed.error)}`,
        {
          diagnostic: sanitizeSnippet(JSON.stringify(payload)),
        },
      );
    }
    const decks: SourceDeckRef[] = parsed.data.data.map((entry) => ({
      externalId: entry.deckId,
      name: entry.name,
      visibility: entry.privacyType ?? 'unknown',
      format: entry.format ?? null,
      updatedAt: entry.updatedAt ?? null,
    }));
    const pagination = parsed.data.pagination;
    const hasNext = pagination?.hasNextPage ?? decks.length >= input.pageSize;
    return {
      decks,
      nextCursor: hasNext ? `page:${page + 1}` : null,
      reportedTotal: pagination?.total ?? null,
      coverage: 'authorized-account',
    };
  }

  async fetchDeck(externalId: string): Promise<NormalizedDeck> {
    if (!DECK_ID_PATTERN.test(externalId)) {
      throw providerInvalidInput(`deck id failed validation: "${externalId}"`);
    }
    const url = this.buildUrl(`/v3/decks/all/${encodeURIComponent(externalId)}`);
    const payload = await this.requestJson(url, `deck ${externalId}`);
    const parsed = deckDetailSchema.safeParse(payload);
    if (!parsed.success) {
      throw schemaMismatch(
        `deck payload failed the candidate schema: ${summarizeIssues(parsed.error)}`,
        {
          diagnostic: sanitizeSnippet(JSON.stringify(payload)),
        },
      );
    }
    const detail = parsed.data;
    const slots: NormalizedCardSlot[] = [];
    pushBoard(slots, 'mainboard', detail.mainBoard);
    pushBoard(slots, 'commanders', detail.commanders);
    pushBoard(slots, 'sideboard', detail.sideBoard);
    pushBoard(slots, 'maybeboard', detail.maybeBoard);
    pushBoard(slots, 'companions', detail.companions);
    return {
      source: this.source,
      externalId,
      name: detail.name,
      format: detail.format ?? null,
      visibility: detail.privacyType ?? 'unknown',
      sourceUpdatedAt: detail.updatedAt ?? null,
      observedAt: new Date().toISOString(),
      declaredBracket: detail.bracketValue ?? null,
      sourceBracketEstimate: detail.bracketEstimate ?? null,
      slots,
      warnings: [],
    };
  }

  private buildUrl(path: string, query: Record<string, string> = {}): string {
    const url = new URL(this.origin + path);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    return url.toString();
  }

  private async requestJson(url: string, label: string): Promise<unknown> {
    const response = await this.transport.request(url, {
      method: 'GET',
      headers: {
        'User-Agent': this.config.userAgent,
        Accept: 'application/json',
      },
      timeoutMs: this.config.timeoutMs,
      allowedOrigin: this.origin,
    });
    if (response.contentType !== null && response.contentType.toLowerCase().includes('text/html')) {
      throw policyBlocked(`received an HTML challenge page instead of JSON for ${label}`, {
        status: response.status,
        diagnostic: sanitizeSnippet(response.body),
      });
    }
    switch (response.status) {
      case 200:
        break;
      case 401:
        throw unauthorized(`provider returned 401 for ${label}`, { status: 401 });
      case 403:
        throw forbidden(`provider returned 403 for ${label}`, {
          status: 403,
          diagnostic: sanitizeSnippet(response.body),
        });
      case 404:
        throw providerNotFound(`provider returned 404 for ${label}`, { status: 404 });
      case 429:
        throw rateLimited(`provider rate limited ${label}`, response.retryAfterSeconds, {
          status: 429,
        });
      default:
        if (response.status >= 500) {
          throw transient(`provider returned ${response.status} for ${label}`, {
            status: response.status,
          });
        }
        throw policyBlocked(`unexpected status ${response.status} for ${label}`, {
          status: response.status,
          diagnostic: sanitizeSnippet(response.body),
        });
    }
    try {
      return JSON.parse(response.body) as unknown;
    } catch (cause) {
      throw schemaMismatch(`response for ${label} is not valid JSON`, { cause });
    }
  }
}

export type { ProviderError };
