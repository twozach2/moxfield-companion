import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedCardSlot, NormalizedDeck } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import { closeDatabase, openDatabase, trackQueries } from '@moxfield-companion/storage';
import { ingestDeck } from './importService.js';
import {
  getDeckDetail,
  getLibrarySummaries,
  resolveDeckRow,
  resolveRevisionRef,
} from './libraryQuery.js';

const tempDirs: string[] = [];
// File-based handles must be closed before scratch deletion: SQLite keeps the
// database file locked on Windows until every handle is closed.
const openFileHandles: DatabaseHandle[] = [];

function makeDb(): DatabaseHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-ref-'));
  tempDirs.push(dir);
  const handle = openDatabase(path.join(dir, 'test.sqlite'));
  openFileHandles.push(handle);
  return handle;
}

/**
 * In-memory variant for the query-counting regression tests: no temp files,
 * so the suite stays deterministic on platforms where temp-file cleanup hits
 * Windows EPERM. Handles are closed in afterEach below.
 */
const openMemoryHandles: DatabaseHandle[] = [];
function makeMemoryDb(): DatabaseHandle {
  const handle = openDatabase(':memory:');
  openMemoryHandles.push(handle);
  return handle;
}

afterEach(() => {
  for (const handle of openMemoryHandles.splice(0)) {
    closeDatabase(handle);
  }
  for (const handle of openFileHandles.splice(0)) {
    closeDatabase(handle);
  }
  for (const dir of tempDirs.splice(0)) {
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(path.join(dir, 'test.sqlite' + suffix), { force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  }
});

function slot(rawName: string): NormalizedCardSlot {
  return {
    board: 'mainboard',
    quantity: 1,
    rawName,
    canonicalName: rawName.toLowerCase(),
    oracleId: null,
    printingId: null,
    sourceCardId: null,
    setCode: null,
    collectorNumber: null,
    finish: 'nonfoil',
    language: 'en',
    tags: [],
  };
}

function deck(externalId: string, slots: NormalizedCardSlot[], observedAt: string): NormalizedDeck {
  return {
    source: 'import',
    externalId,
    name: 'Ref Deck',
    format: 'commander',
    visibility: 'private',
    sourceUpdatedAt: null,
    observedAt,
    declaredBracket: null,
    sourceBracketEstimate: null,
    slots,
    warnings: [],
  };
}

describe('resolveRevisionRef', () => {
  it('treats integer refs as ordinals even when they prefix-match a revision id', () => {
    const handle = makeDb();
    const first = ingestDeck(
      handle,
      deck('ref-deck', [slot('Forest')], '2026-01-01T00:00:00.000Z'),
      {
        observationSource: 'import:manifest',
      },
    );
    const second = ingestDeck(
      handle,
      deck('ref-deck', [slot('Island')], '2026-01-02T00:00:00.000Z'),
      {
        observationSource: 'import:manifest',
      },
    );
    const firstRevisionId = first.revisionId ?? '';
    const secondRevisionId = second.revisionId ?? '';
    // Regression: a ref of "1" must resolve to the FIRST revision even if the
    // second revision's UUID happens to start with the digit "1".
    expect(resolveRevisionRef(handle, first.deckId, '1').id).toBe(firstRevisionId);
    expect(resolveRevisionRef(handle, first.deckId, '2').id).toBe(secondRevisionId);
  });

  it('resolves exact ids and unique prefixes but rejects ambiguity', () => {
    const handle = makeDb();
    const first = ingestDeck(
      handle,
      deck('ref-deck', [slot('Forest')], '2026-01-01T00:00:00.000Z'),
      {
        observationSource: 'import:manifest',
      },
    );
    const second = ingestDeck(
      handle,
      deck('ref-deck', [slot('Island')], '2026-01-02T00:00:00.000Z'),
      {
        observationSource: 'import:manifest',
      },
    );
    const secondRevisionId = second.revisionId ?? '';
    const firstRevisionId = first.revisionId ?? '';
    expect(resolveRevisionRef(handle, first.deckId, secondRevisionId).id).toBe(secondRevisionId);
    expect(resolveRevisionRef(handle, first.deckId, secondRevisionId.slice(0, 10)).id).toBe(
      secondRevisionId,
    );
    expect(() => resolveRevisionRef(handle, first.deckId, 'zzz')).toThrow(/not found/);
    // A numeric ref beyond the revision count falls through to prefix
    // matching, so a literal digit would flake whenever a random revision
    // UUID happens to start with it (about one run in eight for "9" with two
    // revisions). Assert with a hex digit that is out of range as an ordinal
    // and prefixes neither revision id, which always exists (at most two of
    // the fourteen candidates are taken).
    const safeDigit = '3456789abcdef'
      .split('')
      .find((digit) => !firstRevisionId.startsWith(digit) && !secondRevisionId.startsWith(digit));
    expect(safeDigit).toBeDefined();
    expect(() => resolveRevisionRef(handle, first.deckId, safeDigit!)).toThrow(/not found/);
  });
});

describe('getLibrarySummaries (N+1 regression)', () => {
  function ingestNamedDeck(handle: DatabaseHandle, index: number, observedAt: string): void {
    ingestDeck(
      handle,
      deck(`n-plus-one-${String(index).padStart(3, '0')}`, [slot('Forest')], observedAt),
      { observationSource: 'import:manifest' },
    );
  }

  it('keeps the statement count constant as the library grows', () => {
    const handle = makeMemoryDb();
    for (let index = 0; index < 5; index += 1) {
      ingestNamedDeck(handle, index, `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`);
    }
    const smallTracking = trackQueries(handle);
    const smallSummaries = getLibrarySummaries(handle);
    const smallExecutions = smallTracking.count.executions;
    smallTracking.stop();
    expect(smallSummaries).toHaveLength(5);
    // Semantic parity of the set-based read model with the per-deck one.
    for (const summary of smallSummaries) {
      expect(summary.revisionCount).toBe(1);
      expect(summary.mainCount).toBe(1);
      expect(summary.unresolvedCount).toBe(1);
      expect(summary.buildStatus).toBe('unknown');
    }
    for (let index = 5; index < 50; index += 1) {
      ingestNamedDeck(handle, index, `2026-01-01T00:01:${String(index).padStart(2, '0')}.000Z`);
    }
    const largeTracking = trackQueries(handle);
    const largeSummaries = getLibrarySummaries(handle);
    const largeExecutions = largeTracking.count.executions;
    largeTracking.stop();
    expect(largeSummaries).toHaveLength(50);
    // Ten times the decks must cost the same number of statements: the
    // library read model stays set-based (this is the assertion that fails
    // if a per-deck query loop creeps back in).
    expect(largeExecutions).toBe(smallExecutions);
    expect(smallExecutions).toBeLessThanOrEqual(8);
  });

  it('summarizes a single deck without querying per revision', () => {
    const handle = makeMemoryDb();
    ingestDeck(handle, deck('small-detail', [slot('Forest')], '2026-01-01T00:00:00.000Z'), {
      observationSource: 'import:manifest',
    });
    for (let index = 1; index < 3; index += 1) {
      ingestDeck(
        handle,
        deck('small-detail', [slot(`Growth ${index}`)], `2026-01-0${index + 1}T00:00:00.000Z`),
        { observationSource: 'import:manifest' },
      );
    }
    for (let index = 0; index < 30; index += 1) {
      ingestDeck(
        handle,
        deck(
          'large-detail',
          [slot(`Island ${index}`)],
          `2026-02-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        ),
        { observationSource: 'import:manifest' },
      );
    }
    const smallRow = resolveDeckRow(handle, 'import:small-detail');
    const largeRow = resolveDeckRow(handle, 'import:large-detail');
    const tracking = trackQueries(handle);
    const smallDetail = getDeckDetail(handle, smallRow!);
    const smallExecutions = tracking.count.executions;
    tracking.stop();
    const largeTracking = trackQueries(handle);
    const largeDetail = getDeckDetail(handle, largeRow!);
    const largeExecutions = largeTracking.count.executions;
    largeTracking.stop();
    expect(smallDetail.revisionCount).toBe(3);
    expect(largeDetail.revisionCount).toBe(30);
    expect(smallDetail.cards).toHaveLength(1);
    expect(largeDetail.cards).toHaveLength(1);
    // The detail read model must not scale with the revision count either.
    expect(largeExecutions).toBe(smallExecutions);
    expect(smallExecutions).toBeLessThanOrEqual(8);
  });
});
