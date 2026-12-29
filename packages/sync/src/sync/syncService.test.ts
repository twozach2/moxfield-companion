import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedDeck } from '@moxfield-companion/domain';
import type { DeckProvider, DiscoveryPage, SourceDeckRef } from '@moxfield-companion/providers';
import { ProviderError } from '@moxfield-companion/providers';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  closeDatabase,
  insertSyncRun,
  listDecks,
  listObservations,
  listRevisionsChronologically,
  openDatabase,
} from '@moxfield-companion/storage';
import { ingestDeck } from '../importService.js';
import { dryRunSyncReport, runSync, type SyncRunOptions } from './syncService.js';
import type { Clock } from './rateLimiter.js';

const tempDirs: string[] = [];
// SQLite keeps the database file locked on Windows until every handle is
// closed, so cleanup must close handles before deleting scratch files.
const openHandles: DatabaseHandle[] = [];

function makeDb(): DatabaseHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-sync-'));
  tempDirs.push(dir);
  const handle = openDatabase(path.join(dir, 'test.sqlite'));
  openHandles.push(handle);
  return handle;
}

afterEach(() => {
  for (const handle of openHandles.splice(0)) {
    closeDatabase(handle);
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  }
});

function makeOptions(): SyncRunOptions & { nowTick: () => void } {
  let tick = 0;
  return {
    requestsPerMinute: 60_000_000, // effectively no spacing in tests
    pageSize: 100,
    maxPages: 10,
    maxAttempts: 3,
    backoffBaseMs: 1,
    now: () => new Date(Date.UTC(2026, 11, 17, 12, 0, tick++)).toISOString(),
    nowTick: () => {
      tick += 1;
    },
  };
}

function ref(externalId: string, name: string): SourceDeckRef {
  return { externalId, name, visibility: 'public', format: 'commander', updatedAt: null };
}

function normalizedFor(externalId: string, name: string): NormalizedDeck {
  return {
    source: 'moxfield',
    externalId,
    name,
    format: 'commander',
    visibility: 'public',
    sourceUpdatedAt: null,
    observedAt: new Date().toISOString(),
    declaredBracket: null,
    sourceBracketEstimate: null,
    slots: [
      {
        board: 'commanders',
        quantity: 1,
        rawName: `Boss of ${name}`,
        canonicalName: null,
        oracleId: null,
        printingId: null,
        sourceCardId: null,
        setCode: null,
        collectorNumber: null,
        finish: 'unknown',
        language: null,
        tags: [],
      },
      {
        board: 'mainboard',
        quantity: 1,
        rawName: `${name} Signature Card`,
        canonicalName: null,
        oracleId: null,
        printingId: null,
        sourceCardId: null,
        setCode: null,
        collectorNumber: null,
        finish: 'unknown',
        language: null,
        tags: [],
      },
    ],
    warnings: [],
  };
}

const EMPTY_PAGE: DiscoveryPage = {
  decks: [],
  nextCursor: null,
  reportedTotal: null,
  coverage: 'authorized-account',
};

interface FakeOverrides {
  discover?: (input: { cursor?: string; pageSize: number }) => Promise<DiscoveryPage>;
  fetch?: (externalId: string) => Promise<NormalizedDeck>;
}

interface FakeProviderState {
  discoverCalls: Array<{ cursor?: string; pageSize: number }>;
  fetchCalls: string[];
}

function fakeProvider(overrides: FakeOverrides = {}): {
  provider: DeckProvider;
  state: FakeProviderState;
} {
  const state: FakeProviderState = { discoverCalls: [], fetchCalls: [] };
  const provider: DeckProvider = {
    source: 'moxfield',
    discover: async (input) => {
      state.discoverCalls.push(input);
      if (overrides.discover !== undefined) {
        return overrides.discover(input);
      }
      return EMPTY_PAGE;
    },
    fetchDeck: async (externalId) => {
      state.fetchCalls.push(externalId);
      if (overrides.fetch !== undefined) {
        return overrides.fetch(externalId);
      }
      throw new ProviderError('not_found', `no fixture for ${externalId}`);
    },
  };
  return { provider, state };
}

describe('runSync (offline, fake provider)', () => {
  it('syncs a complete discovery and records the run (PLAN.md §7.2)', async () => {
    const handle = makeDb();
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Deck Alpha'), ref('deck-bbbbbbbb-2', 'Deck Beta')],
        nextCursor: null,
        reportedTotal: 2,
        coverage: 'authorized-account',
      }),
      fetch: async (id) => normalizedFor(id, id === 'deck-aaaaaaaa-1' ? 'Alpha' : 'Beta'),
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('complete');
    expect(report.ok).toBe(true);
    expect(report.discoveredCount).toBe(2);
    expect(report.fetchedCount).toBe(2);
    const decks = listDecks(handle.db).filter((deck) => deck.source === 'moxfield');
    expect(decks).toHaveLength(2);
    expect(decks.every((deck) => deck.status === 'active')).toBe(true);
    expect(listObservations(handle.db, decks[0]?.id ?? '')[0]?.source).toBe('sync:moxfield');

    // Second run: same content -> unchanged, no new revisions (S01)
    const second = await runSync(handle, provider, makeOptions());
    expect(second.status).toBe('complete');
    expect(second.unchangedCount).toBe(2);
    for (const deck of decks) {
      expect(listRevisionsChronologically(handle.db, deck.id)).toHaveLength(1);
    }
  });

  it('stops the scope on forbidden and skips the remaining decks (PLAN.md §7.3)', async () => {
    const handle = makeDb();
    const { provider, state } = fakeProvider({
      discover: async () => ({
        decks: [
          ref('deck-aaaaaaaa-1', 'Alpha'),
          ref('deck-bbbbbbbb-2', 'Beta'),
          ref('deck-cccccccc-3', 'Gamma'),
        ],
        nextCursor: null,
        reportedTotal: 3,
        coverage: 'authorized-account',
      }),
      fetch: async (id) => {
        if (id === 'deck-bbbbbbbb-2') {
          throw new ProviderError('forbidden', 'provider returned 403');
        }
        return normalizedFor(id, id);
      },
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('blocked');
    expect(report.ok).toBe(false);
    expect(report.fetchedCount).toBe(1);
    expect(report.failedCount).toBe(1);
    expect(report.skippedCount).toBe(1);
    expect(state.fetchCalls).toEqual(['deck-aaaaaaaa-1', 'deck-bbbbbbbb-2']); // third never attempted
    expect(report.warnings.some((warning) => warning.includes('remaining decks skipped'))).toBe(
      true,
    );
  });

  it('quarantines schema mismatches and retains the previous snapshot', async () => {
    const handle = makeDb();
    const seed = ingestDeck(handle, normalizedFor('deck-aaaaaaaa-1', 'Alpha'), {
      observationSource: 'import:manifest',
    });
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha')],
        nextCursor: null,
        reportedTotal: 1,
        coverage: 'authorized-account',
      }),
      fetch: async () => {
        throw new ProviderError('schema_mismatch', 'deck payload failed the candidate schema', {
          diagnostic: 'mainBoard: required',
        });
      },
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('partial');
    expect(report.failedCount).toBe(1);
    expect(listRevisionsChronologically(handle.db, seed.deckId)).toHaveLength(1);
    expect(report.warnings.some((warning) => warning.includes('quarantined'))).toBe(true);
  });

  it('treats 404 as inaccessible and retains the snapshot', async () => {
    const handle = makeDb();
    const seed = ingestDeck(handle, normalizedFor('deck-aaaaaaaa-1', 'Alpha'), {
      observationSource: 'import:manifest',
    });
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha')],
        nextCursor: null,
        reportedTotal: 1,
        coverage: 'authorized-account',
      }),
      fetch: async () => {
        throw new ProviderError('not_found', 'provider returned 404');
      },
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('partial');
    expect(listRevisionsChronologically(handle.db, seed.deckId)).toHaveLength(1);
    expect(report.warnings.some((warning) => warning.includes('nothing deleted'))).toBe(true);
  });

  it('never marks not_seen when discovery was incomplete (S07, S08)', async () => {
    const handle = makeDb();
    const missing = ingestDeck(handle, normalizedFor('deck-zzzzzzzz-9', 'Mystery'), {
      observationSource: 'import:manifest',
    });
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha')],
        nextCursor: 'page:2',
        reportedTotal: 5,
        coverage: 'authorized-account',
      }),
      fetch: async (id) => normalizedFor(id, id),
    });
    const report = await runSync(handle, provider, { ...makeOptions(), maxPages: 1 });
    expect(report.status).toBe('partial');
    expect(report.notSeenCount).toBe(0);
    const deckRow = listDecks(handle.db).find((deck) => deck.id === missing.deckId);
    expect(deckRow?.status).toBe('active');
  });

  it('marks undiscovered decks not_seen only after a complete scan (PLAN.md §7.2 step 7)', async () => {
    const handle = makeDb();
    const missing = ingestDeck(handle, normalizedFor('deck-zzzzzzzz-9', 'Mystery'), {
      observationSource: 'import:manifest',
    });
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha')],
        nextCursor: null,
        reportedTotal: 1,
        coverage: 'authorized-account',
      }),
      fetch: async (id) => normalizedFor(id, id),
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('complete');
    expect(report.notSeenCount).toBe(1);
    const deckRow = listDecks(handle.db).find((deck) => deck.id === missing.deckId);
    expect(deckRow?.status).toBe('not_seen');
  });

  it('exits cleanly when another run holds the lease', async () => {
    const handle = makeDb();
    insertSyncRun(handle.db, 'moxfield', new Date().toISOString());
    const { provider, state } = fakeProvider();
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('blocked');
    expect(report.runId).toBeNull();
    expect(state.discoverCalls).toHaveLength(0);
    expect(state.fetchCalls).toHaveLength(0);
  });

  it('stops the scope on rate_limited and never retries (Moxfield policy)', async () => {
    const handle = makeDb();
    let fetchAttempts = 0;
    const { provider, state } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha'), ref('deck-aaaaaaaa-2', 'Beta')],
        nextCursor: null,
        reportedTotal: 2,
        coverage: 'authorized-account',
      }),
      fetch: async () => {
        fetchAttempts += 1;
        throw new ProviderError('rate_limited', 'provider rate limited', {
          retryAfterSeconds: 5,
        });
      },
    });
    // Fake clock: honoring Retry-After would advance time by 5000 ms.
    let time = 0;
    const clock: Clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const report = await runSync(handle, provider, { ...makeOptions(), clock });
    expect(report.status).toBe('blocked');
    expect(fetchAttempts).toBe(1); // no retry
    expect(state.fetchCalls).toHaveLength(1); // remaining decks skipped
    expect(report.failedCount).toBe(1);
    expect(report.skippedCount).toBe(1);
    expect(time).toBeLessThan(1000); // Retry-After not honored by waiting
    expect(report.warnings.some((warning) => warning.includes('stops instead of retrying'))).toBe(
      true,
    );
  });

  it('stops discovery on rate_limited without any fetches', async () => {
    const handle = makeDb();
    const { provider, state } = fakeProvider({
      discover: async () => {
        throw new ProviderError('rate_limited', 'provider rate limited');
      },
    });
    const report = await runSync(handle, provider, makeOptions());
    expect(report.status).toBe('blocked');
    expect(report.pagesFetched).toBe(0);
    expect(state.fetchCalls).toHaveLength(0);
    expect(
      report.warnings.some((warning) =>
        warning.includes('rate limit was exceeded during discovery'),
      ),
    ).toBe(true);
  });

  it('enforces the provider ceiling floor over a faster configured rate', async () => {
    const handle = makeDb();
    const { provider } = fakeProvider({
      discover: async () => ({
        decks: [ref('deck-aaaaaaaa-1', 'Alpha'), ref('deck-aaaaaaaa-2', 'Beta')],
        nextCursor: null,
        reportedTotal: 2,
        coverage: 'authorized-account',
      }),
      fetch: async (id) => normalizedFor(id, id),
    });
    let time = 0;
    const clock: Clock = {
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    // Configured rate is effectively unlimited; the ceiling forces 1 rps.
    const report = await runSync(handle, provider, {
      ...makeOptions(),
      clock,
      maxRequestsPerMinute: 60,
    });
    expect(report.status).toBe('complete');
    expect(report.fetchedCount).toBe(2);
    // Two acquires after the first (one per fetch), each spaced at least
    // 1000 ms by the ceiling floor.
    expect(time).toBeGreaterThanOrEqual(2000);
  });

  it('dry run plans without touching the provider', async () => {
    const handle = makeDb();
    ingestDeck(handle, normalizedFor('deck-aaaaaaaa-1', 'Alpha'), {
      observationSource: 'import:manifest',
    });
    const { state } = fakeProvider();
    const report = dryRunSyncReport(handle, 'moxfield', ['runtime warning']);
    expect(report.dryRun).toBe(true);
    expect(report.status).toBe('complete');
    expect(state.discoverCalls).toHaveLength(0);
    expect(state.fetchCalls).toHaveLength(0);
    expect(report.warnings.some((warning) => warning.includes('1 deck(s) currently known'))).toBe(
      true,
    );
  });
});
