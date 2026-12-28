import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NormalizedCardSlot } from '@moxfield-companion/domain';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  closeDatabase,
  getDeckMetadata,
  getRevisionCards,
  listObservations,
  listRevisionsChronologically,
  openDatabase,
} from '@moxfield-companion/storage';
import { runFileImport, runManifestImport } from './importRunner.js';
import { ingestDeck } from './importService.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');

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
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(path.join(dir, 'test.sqlite' + suffix), { force: true });
    }
    fs.rmSync(dir, { recursive: true, force: true });
    expect(fs.existsSync(dir)).toBe(false);
  }
});

function cardsByBoard(
  handle: DatabaseHandle,
  revisionId: string,
): Map<string, NormalizedCardSlot[]> {
  const byBoard = new Map<string, NormalizedCardSlot[]>();
  for (const row of getRevisionCards(handle.db, revisionId)) {
    const slot: NormalizedCardSlot = {
      board: row.board as NormalizedCardSlot['board'],
      quantity: row.quantity,
      rawName: row.rawName,
      canonicalName: row.canonicalName,
      oracleId: row.oracleId,
      printingId: row.printingId,
      sourceCardId: row.sourceCardId,
      setCode: row.setCode,
      collectorNumber: row.collectorNumber,
      finish: row.finish as NormalizedCardSlot['finish'],
      language: row.language,
      tags: JSON.parse(row.tagsJson) as string[],
    };
    const group = byBoard.get(slot.board) ?? [];
    group.push(slot);
    byBoard.set(slot.board, group);
  }
  return byBoard;
}

function totalQuantities(slots: NormalizedCardSlot[]): number {
  return slots.reduce((sum, slot) => sum + slot.quantity, 0);
}

describe('runManifestImport (integration)', () => {
  it('imports the synthetic manifest with exact board quantities (D01, D02, D04, D05, D06)', () => {
    const handle = makeDb();
    const report = runManifestImport(handle, path.join(FIXTURE_DIR, 'manifest.json'), {
      dryRun: false,
    });
    expect(report.ok).toBe(true);
    expect(report.failedCount).toBe(0);
    expect(report.deckCount).toBe(3);

    const sunfall = report.decks.find((deck) => deck.localKey === 'sunfall-vanguard');
    expect(sunfall?.status).toBe('imported');
    expect(sunfall?.revisionCount).toBe(2);
    expect(sunfall?.cardCount).toBe(100); // 1 commander + 99 mainboard (D01)
    expect(sunfall?.unresolvedCount).toBe(16); // outcome reports the latest (v2) revision: 15 mainboard slots + 1 commander

    const tide = report.decks.find((deck) => deck.localKey === 'tide-partners');
    expect(tide?.cardCount).toBe(103); // 2 partner commanders + 98 mainboard + 1 companion + 2 sideboard
    expect(tide?.unresolvedCount).toBe(25); // 20 mainboard slots + 2 commanders + 1 companion + 2 sideboard

    // Verify board-level counts from storage: commanders + mainboard = 100 for both,
    // and the sideboard/maybeboard never fill the main count (D05, D06).
    const sunfallDeck = report.decks.find((deck) => deck.localKey === 'sunfall-vanguard');
    const tideDeck = report.decks.find((deck) => deck.localKey === 'tide-partners');
    const sunfallRevisions = listRevisionsChronologically(handle.db, sunfallDeck?.deckId ?? '');
    const tideRevisions = listRevisionsChronologically(handle.db, tideDeck?.deckId ?? '');
    expect(sunfallRevisions).toHaveLength(2);
    expect(tideRevisions).toHaveLength(1);

    const tideBoards = cardsByBoard(handle, tideRevisions[0]?.id ?? '');
    expect(totalQuantities(tideBoards.get('commanders') ?? [])).toBe(2);
    expect(totalQuantities(tideBoards.get('companions') ?? [])).toBe(1);
    expect(totalQuantities(tideBoards.get('mainboard') ?? [])).toBe(98);
    expect(totalQuantities(tideBoards.get('sideboard') ?? [])).toBe(2);

    const sunfallCurrent = cardsByBoard(handle, sunfallRevisions[1]?.id ?? '');
    expect(totalQuantities(sunfallCurrent.get('mainboard') ?? [])).toBe(99);
    expect(totalQuantities(sunfallCurrent.get('commanders') ?? [])).toBe(1);

    // Basic land quantities are preserved exactly (D04)
    const forests = (tideBoards.get('mainboard') ?? []).filter((slot) => slot.rawName === 'Forest');
    expect(forests).toHaveLength(1);
    expect(forests[0]?.quantity).toBe(5);
    // Duplicate Sol Ring lines in the source aggregate into one slot (quantity aggregation)
    const solRings = (tideBoards.get('mainboard') ?? []).filter(
      (slot) => slot.rawName === 'Sol Ring',
    );
    expect(solRings).toHaveLength(1);
    expect(solRings[0]?.quantity).toBe(2);

    // Local metadata recorded from the manifest
    const sunfallMeta = getDeckMetadata(handle.db, sunfallDeck?.deckId ?? '');
    expect(sunfallMeta).toMatchObject({
      familyId: 'sunfall',
      targetBracket: 4,
      buildStatus: 'built',
    });

    // expectedDeckCount is stored as a reconciliation target
    expect(report.expectedDeckCount).toBe(3);
  });

  it('captures malformed-line warnings with line numbers from ember-brew', () => {
    const handle = makeDb();
    const report = runManifestImport(handle, path.join(FIXTURE_DIR, 'manifest.json'), {
      dryRun: false,
    });
    const ember = report.decks.find((deck) => deck.localKey === 'ember-brew');
    expect(ember?.status).toBe('imported');
    expect(ember?.cardCount).toBe(8);
    const warningLines = (ember?.warnings ?? []).map((warning) => warning.line);
    expect(warningLines).toContain(9);
    expect(warningLines).toContain(10);
    expect(warningLines).toContain(14);
    expect(
      (ember?.warnings ?? []).some((warning) => warning.message.includes('unknown finish marker')),
    ).toBe(true);
  });

  it('is idempotent: re-importing the same manifest adds observations, not revisions (S01)', () => {
    const handle = makeDb();
    const manifestPath = path.join(FIXTURE_DIR, 'manifest.json');
    const first = runManifestImport(handle, manifestPath, { dryRun: false });
    const sunfallId =
      first.decks.find((deck) => deck.localKey === 'sunfall-vanguard')?.deckId ?? '';
    expect(listRevisionsChronologically(handle.db, sunfallId)).toHaveLength(2);
    const observationsFirst = listObservations(handle.db, sunfallId).length;

    const second = runManifestImport(handle, manifestPath, { dryRun: false });
    expect(second.decks.every((deck) => deck.status === 'unchanged')).toBe(true);
    expect(listRevisionsChronologically(handle.db, sunfallId)).toHaveLength(2);
    expect(listObservations(handle.db, sunfallId).length).toBe(observationsFirst + 2);
  });

  it('separates cosmetic from functional changes and records reversions (S02, S03)', () => {
    const handle = makeDb();
    const tidePath = path.join(FIXTURE_DIR, 'decks', 'tide-partners.txt');
    const base = {
      dryRun: false,
      name: 'Tide Partners',
      commanders: [],
      format: 'commander',
      visibility: 'unknown' as const,
    };
    const first = runFileImport(handle, tidePath, { ...base, localKey: 'tide-partners' });
    const firstDeckId = first.decks[0]?.deckId ?? '';
    const [revisionOne] = listRevisionsChronologically(handle.db, firstDeckId);
    expect(revisionOne).toBeDefined();

    // Printing-only change: swap one printing of Ponder, same functional identity (S02)
    const modified = fs
      .readFileSync(tidePath, 'utf8')
      .replace('1 Ponder (STA) 21', '1 Ponder (DMU) 68');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-rev-'));
    tempDirs.push(tempDir);
    const modifiedPath = path.join(tempDir, 'tide-partners-v2.txt');
    fs.writeFileSync(modifiedPath, modified);
    tempDirs.push(tempDir);
    const second = runFileImport(handle, modifiedPath, { ...base, localKey: 'tide-partners' });
    expect(second.decks[0]?.status).toBe('imported');
    const revisions = listRevisionsChronologically(handle.db, firstDeckId);
    expect(revisions).toHaveLength(2);
    expect(revisions[1]?.functionalHash).toBe(revisions[0]?.functionalHash);
    expect(revisions[1]?.printingHash).not.toBe(revisions[0]?.printingHash);

    // Reversion to the first content: revision is reused, chronology is kept (S03)
    fs.writeFileSync(modifiedPath, fs.readFileSync(tidePath, 'utf8'));
    const third = runFileImport(handle, modifiedPath, { ...base, localKey: 'tide-partners' });
    expect(third.decks[0]?.status).toBe('unchanged'); // content was already known; a new observation is recorded
    expect(listRevisionsChronologically(handle.db, firstDeckId)).toHaveLength(2);
    const observations = listObservations(handle.db, firstDeckId);
    expect(observations.at(-1)?.revisionId).toBe(revisions[0]?.id);
  });

  it('orders same-instant revisions by the source version, not by generated ids', () => {
    const handle = makeDb();
    const observedAt = '2026-12-01T10:00:00.000Z'; // both revisions first observed in the same instant
    const baseDeck = {
      source: 'import' as const,
      externalId: 'tie-deck',
      name: 'Tie Deck',
      format: 'commander' as const,
      visibility: 'private' as const,
      observedAt,
      declaredBracket: null,
      sourceBracketEstimate: null,
      warnings: [],
    };
    const slot = (rawName: string): NormalizedCardSlot => ({
      board: 'mainboard',
      quantity: 1,
      rawName,
      canonicalName: rawName.toLowerCase(),
      oracleId: null,
      printingId: null,
      sourceCardId: null,
      setCode: null,
      collectorNumber: null,
      finish: 'nonfoil' as const,
      language: 'en',
      tags: [],
    });
    // Deliberately ingest the NEWER source version first: only the source
    // timestamp can disambiguate the identical first-seen instants.
    const newer = ingestDeck(
      handle,
      { ...baseDeck, sourceUpdatedAt: '2026-12-01T10:00:00Z', slots: [slot('Island')] },
      { observationSource: 'import:manifest', observationAt: observedAt },
    );
    ingestDeck(
      handle,
      { ...baseDeck, sourceUpdatedAt: '2026-11-02T10:00:00Z', slots: [slot('Forest')] },
      { observationSource: 'import:manifest', observationAt: observedAt },
    );
    const revisions = listRevisionsChronologically(handle.db, newer.deckId);
    expect(revisions).toHaveLength(2);
    expect(revisions[0]?.sourceUpdatedAt).toBe('2026-11-02T10:00:00Z');
    expect(revisions[1]?.sourceUpdatedAt).toBe('2026-12-01T10:00:00Z');
  });
});
