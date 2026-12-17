import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedCardSlot, NormalizedDeck } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import { openDatabase } from '@moxfield-companion/storage';
import { ingestDeck } from './importService.js';
import { resolveRevisionRef } from './libraryQuery.js';

const tempDirs: string[] = [];

function makeDb(): DatabaseHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-ref-'));
  tempDirs.push(dir);
  return openDatabase(path.join(dir, 'test.sqlite'));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(path.join(dir, 'test.sqlite' + suffix), { force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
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
