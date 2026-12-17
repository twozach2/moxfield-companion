import type { SyncReport } from '@moxfield-companion/contracts';
import type { DeckProvider, ProviderError, SourceDeckRef } from '@moxfield-companion/providers';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  findRunningSyncRun,
  insertSyncItem,
  insertSyncRun,
  listDecks,
  setDeckStatus,
  updateSyncRun,
} from '@moxfield-companion/storage';
import { ingestDeck } from '../importService.js';
import { RateLimiter, realClock, type Clock } from './rateLimiter.js';

export const SYNC_SOURCES = ['moxfield'] as const;

export interface SyncRunOptions {
  requestsPerMinute: number;
  /**
   * Provider-stated ceiling (requests/minute). When set, request spacing is
   * never shorter than 60s/ceiling regardless of `requestsPerMinute` —
   * Moxfield support (2026-12-17): violations risk IP ban and permanent
   * user-agent revocation.
   */
  maxRequestsPerMinute?: number;
  pageSize?: number;
  maxPages?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
  clock?: Clock;
  now?: () => string;
}

const LEASE_TTL_MS = 30 * 60_000;

interface ItemRecord {
  externalId: string;
  deckId: string | null;
  status: 'fetched' | 'unchanged' | 'skipped' | 'failed' | 'not_seen';
  attempts: number;
  errorCode: string | null;
  message: string | null;
}

function asProviderError(cause: unknown): ProviderError | null {
  return cause instanceof Error && cause.name === 'ProviderError' ? (cause as ProviderError) : null;
}

/**
 * Run one sync against a provider (PLAN.md §7.1/§7.2). Single-writer lease,
 * bounded discovery, per-deck atomic ingest, §7.3 error semantics, and a
 * recorded run/item trail. `not_seen` is applied only after a complete scan.
 * For Moxfield, `rate_limited` is terminal (docs/access-policy.md): the
 * scope stops immediately instead of retrying.
 */
export async function runSync(
  handle: DatabaseHandle,
  provider: DeckProvider,
  options: SyncRunOptions,
): Promise<SyncReport> {
  const clock = options.clock ?? realClock();
  const nowFn = options.now ?? (() => new Date().toISOString());
  const pageSize = options.pageSize ?? 100;
  const maxPages = options.maxPages ?? 10;
  const maxAttempts = options.maxAttempts ?? 3;
  const backoffBaseMs = options.backoffBaseMs ?? 1000;
  const warnings: string[] = [];
  const maxRpm = options.maxRequestsPerMinute;
  if (maxRpm !== undefined && (!Number.isFinite(maxRpm) || maxRpm <= 0)) {
    throw new Error('maxRequestsPerMinute must be a positive finite number');
  }
  const limiter = new RateLimiter(
    options.requestsPerMinute,
    clock,
    maxRpm === undefined ? 0 : 60_000 / maxRpm,
  );

  // ---- single-writer lease (PLAN.md §7.2 step 1) ----
  const nowMs = Date.parse(nowFn());
  const running = findRunningSyncRun(handle.db, provider.source);
  if (running !== undefined && Date.parse(running.startedAt) + LEASE_TTL_MS > nowMs) {
    warnings.push('another sync run is in progress; this run exited cleanly without changes');
    return reportFrom('blocked', {
      dryRun: false,
      source: provider.source,
      runId: null,
      pagesFetched: 0,
      discoveredCount: 0,
      fetchedCount: 0,
      unchangedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      notSeenCount: 0,
      warnings,
    });
  }
  if (running !== undefined) {
    updateSyncRun(handle.db, running.id, {
      status: 'failed',
      finishedAt: nowFn(),
      errorCode: 'lease_expired',
      warnings: ['lease expired; reclaimed by a later run'],
    });
  }
  const run = insertSyncRun(handle.db, provider.source, nowFn());

  const items: ItemRecord[] = [];
  let pagesFetched = 0;
  let discoveredCount = 0;
  let fetchedCount = 0;
  let unchangedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let notSeenCount = 0;
  let discoveryBlocked: string | null = null;
  let discoveryIncomplete = false;
  let reportedTotal: number | null = null;

  try {
    // ---- discovery with cursor tracking (step 2) ----
    const discovered = new Map<string, SourceDeckRef>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    const attempt = async <T>(
      label: string,
      action: () => Promise<T>,
    ): Promise<
      | { ok: true; value: T; attempts: number }
      | { ok: false; kind: string; attempts: number; error: ProviderError | null }
    > => {
      for (let current = 1; current <= maxAttempts; current++) {
        try {
          return { ok: true, value: await action(), attempts: current };
        } catch (cause) {
          const providerError = asProviderError(cause);
          if (providerError === null) {
            throw cause;
          }
          if (providerError.kind === 'rate_limited') {
            // Moxfield policy (docs/access-policy.md): a 429 means the strict
            // 1 request/second limit was crossed and the penalty is permanent
            // user-agent revocation. Never retry — stop and surface.
            return {
              ok: false,
              kind: 'rate_limited',
              attempts: current,
              error: providerError,
            };
          }
          if (providerError.kind === 'transient') {
            if (current < maxAttempts) {
              await clock.sleep(backoffBaseMs * 2 ** (current - 1));
              warnings.push(
                `transient error while ${label}; backing off (attempt ${current}/${maxAttempts})`,
              );
              continue;
            }
            return {
              ok: false,
              kind: 'transient_exhausted',
              attempts: current,
              error: providerError,
            };
          }
          return { ok: false, kind: providerError.kind, attempts: current, error: providerError };
        }
      }
      return { ok: false, kind: 'transient_exhausted', attempts: maxAttempts, error: null };
    };

    while (discoveryBlocked === null) {
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) {
          discoveryIncomplete = true;
          warnings.push('pagination repeated a cursor; discovery marked incomplete');
          break;
        }
        seenCursors.add(cursor);
      }
      if (pagesFetched >= maxPages) {
        discoveryIncomplete = true;
        warnings.push(`discovery stopped at maxPages=${maxPages}; discovery marked incomplete`);
        break;
      }
      const result = await attempt(
        `discovering decks (page after ${cursor ?? 'start'})`,
        async () => {
          await limiter.acquire();
          return provider.discover({ cursor, pageSize });
        },
      );
      if (!result.ok) {
        const message = result.error?.message ?? result.kind;
        if (
          result.kind === 'unauthorized' ||
          result.kind === 'forbidden' ||
          result.kind === 'policy_blocked' ||
          result.kind === 'rate_limited'
        ) {
          if (result.kind === 'rate_limited') {
            warnings.push(
              'provider rate limit was exceeded during discovery; per provider policy the sync stops instead of retrying',
            );
          }
          discoveryBlocked = `discovery ${result.kind}: ${message}`;
          break;
        }
        discoveryIncomplete = true;
        warnings.push(`discovery failed (${result.kind}): ${message}; discovery marked incomplete`);
        break;
      }
      pagesFetched += 1;
      if (result.value.reportedTotal !== null) {
        reportedTotal = result.value.reportedTotal;
      }
      for (const ref of result.value.decks) {
        if (!discovered.has(ref.externalId)) {
          discovered.set(ref.externalId, ref);
        }
      }
      if (result.value.nextCursor === null) {
        break;
      }
      cursor = result.value.nextCursor;
    }
    discoveredCount = discovered.size;

    // ---- fetch + ingest (steps 3-6); fetch-all is the v1 policy ----
    let blocked = false;
    for (const ref of discovered.values()) {
      if (blocked) {
        skippedCount += 1;
        items.push({
          externalId: ref.externalId,
          deckId: null,
          status: 'skipped',
          attempts: 0,
          errorCode: null,
          message: 'scope blocked before this deck',
        });
        continue;
      }
      const result = await attempt(`fetching deck ${ref.externalId}`, async () => {
        await limiter.acquire();
        return provider.fetchDeck(ref.externalId);
      });
      if (!result.ok) {
        const message = result.error?.message ?? result.kind;
        if (
          result.kind === 'unauthorized' ||
          result.kind === 'forbidden' ||
          result.kind === 'policy_blocked' ||
          result.kind === 'rate_limited'
        ) {
          blocked = true;
          failedCount += 1;
          items.push({
            externalId: ref.externalId,
            deckId: null,
            status: 'failed',
            attempts: result.attempts,
            errorCode: result.kind,
            message,
          });
          warnings.push(
            `sync blocked after ${result.kind} on deck ${ref.externalId}: ${message}; remaining decks skipped`,
          );
          if (result.kind === 'rate_limited') {
            warnings.push(
              'provider rate limit was exceeded; per provider policy the sync stops instead of retrying (repeated violations risk permanent user-agent revocation)',
            );
          }
          continue;
        }
        // not_found / schema_mismatch / invalid_input / transient_exhausted:
        // fail the item, retain the previous snapshot (PLAN.md §7.3).
        failedCount += 1;
        items.push({
          externalId: ref.externalId,
          deckId: null,
          status: 'failed',
          attempts: result.attempts,
          errorCode: result.kind,
          message,
        });
        if (result.kind === 'schema_mismatch' && result.error?.diagnostic !== null) {
          warnings.push(
            `schema mismatch for deck ${ref.externalId}; diagnostic quarantined in the run record; previous snapshot retained`,
          );
        } else if (result.kind === 'not_found') {
          warnings.push(
            `deck ${ref.externalId} not found; previous snapshot retained, nothing deleted`,
          );
        }
        continue;
      }
      const normalized = result.value;
      try {
        const ingest = ingestDeck(handle, normalized, {
          observationSource: `sync:${provider.source}`,
        });
        if (ingest.status === 'unchanged') {
          unchangedCount += 1;
        } else {
          fetchedCount += 1;
        }
        items.push({
          externalId: ref.externalId,
          deckId: ingest.deckId,
          status: ingest.status === 'imported' ? 'fetched' : 'unchanged',
          attempts: result.attempts,
          errorCode: null,
          message: null,
        });
      } catch (cause) {
        if (cause instanceof Error && cause.name === 'AppError') {
          failedCount += 1;
          items.push({
            externalId: ref.externalId,
            deckId: null,
            status: 'failed',
            attempts: result.attempts,
            errorCode: 'invalid_input',
            message: cause.message,
          });
          warnings.push(`deck ${ref.externalId} could not be ingested: ${cause.message}`);
        } else {
          throw cause;
        }
      }
    }

    // ---- not_seen reconciliation only after a complete scan (step 7) ----
    const completeScan = discoveryBlocked === null && !discoveryIncomplete && !blocked;
    if (completeScan) {
      for (const deck of listDecks(handle.db)) {
        if (deck.source !== provider.source) {
          continue;
        }
        if (!discovered.has(deck.externalId)) {
          setDeckStatus(handle.db, deck.id, 'not_seen');
          notSeenCount += 1;
          items.push({
            externalId: deck.externalId,
            deckId: deck.id,
            status: 'not_seen',
            attempts: 0,
            errorCode: null,
            message: 'absent from the latest complete discovery scan',
          });
        }
      }
    }

    if (reportedTotal !== null && discoveredCount !== reportedTotal) {
      warnings.push(
        `discovered ${discoveredCount} deck(s) but the provider reported a total of ${reportedTotal}`,
      );
    }

    const status: SyncReport['status'] =
      blocked || discoveryBlocked !== null
        ? 'blocked'
        : !completeScan || failedCount > 0 || skippedCount > 0
          ? 'partial'
          : 'complete';

    for (const item of items) {
      insertSyncItem(handle.db, {
        runId: run.id,
        deckId: item.deckId,
        externalId: item.externalId,
        status: item.status,
        attempts: item.attempts,
        errorCode: item.errorCode,
        message: item.message,
        observedAt: nowFn(),
      });
    }
    updateSyncRun(handle.db, run.id, {
      status,
      finishedAt: nowFn(),
      errorCode: discoveryBlocked ?? (blocked ? 'fetch_blocked' : null),
      discoveredCount,
      fetchedCount,
      unchangedCount,
      skippedCount,
      failedCount,
      notSeenCount,
      warnings,
    });

    return reportFrom(status, {
      dryRun: false,
      source: provider.source,
      runId: run.id,
      pagesFetched,
      discoveredCount,
      fetchedCount,
      unchangedCount,
      skippedCount,
      failedCount,
      notSeenCount,
      warnings,
    });
  } catch (cause) {
    updateSyncRun(handle.db, run.id, {
      status: 'failed',
      finishedAt: nowFn(),
      errorCode: 'internal',
      discoveredCount,
      fetchedCount,
      unchangedCount,
      skippedCount,
      failedCount,
      notSeenCount,
      warnings,
    });
    throw cause;
  }
}

/** Local dry-run plan: no upstream requests, no mutation (PLAN.md §4.2). */
export function dryRunSyncReport(
  handle: DatabaseHandle,
  source: string,
  runtimeWarnings: string[] = [],
): SyncReport {
  const known = listDecks(handle.db).filter((deck) => deck.source === source).length;
  return reportFrom('complete', {
    dryRun: true,
    source,
    runId: null,
    pagesFetched: 0,
    discoveredCount: 0,
    fetchedCount: 0,
    unchangedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    notSeenCount: 0,
    warnings: [
      'dry run: no upstream requests were made and nothing was written',
      `${known} deck(s) currently known from source "${source}" (a live run would re-fetch every discovered deck)`,
      ...runtimeWarnings,
    ],
  });
}

function reportFrom(
  status: SyncReport['status'],
  fields: Omit<SyncReport, 'schemaVersion' | 'command' | 'ok' | 'status'>,
): SyncReport {
  return {
    schemaVersion: 1,
    command: 'sync',
    ok: status === 'complete',
    status,
    ...fields,
  };
}
