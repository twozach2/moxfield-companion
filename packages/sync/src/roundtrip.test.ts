import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  closeDatabase,
  getDeckMetadata,
  getRevisionCards,
  openDatabase,
} from '@moxfield-companion/storage';
import { buildLibraryExport } from './exportService.js';
import { runExportImport, runManifestImport } from './importRunner.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');

const tempDirs: string[] = [];
// SQLite keeps the database file locked on Windows until every handle is
// closed, so cleanup must close handles before deleting scratch files.
const openHandles: DatabaseHandle[] = [];

function makeDb(): DatabaseHandle {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-roundtrip-'));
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

describe('library export round-trip', () => {
  it('restores revisions, hashes, quantities and chronology into a fresh database', () => {
    const source = makeDb();
    const report = runManifestImport(source, path.join(FIXTURE_DIR, 'manifest.json'), {
      dryRun: false,
    });
    expect(report.ok).toBe(true);

    const envelope = buildLibraryExport(source, { includeNotes: true });
    const exportPath = path.join(tempDirs[0] ?? '.', 'library.json');
    fs.writeFileSync(exportPath, JSON.stringify(envelope, null, 2));

    expect(envelope.kind).toBe('moxfield-companion/library');
    expect(envelope.coverage).toEqual({ expectedCount: 3, exportedCount: 3, missingCount: 0 });

    const restored = makeDb();
    const reimport = runExportImport(restored, exportPath, { dryRun: false });
    expect(reimport.ok).toBe(true);
    expect(reimport.failedCount).toBe(0);

    const restoredEnvelope = buildLibraryExport(restored, { includeNotes: true });
    expect(restoredEnvelope.coverage).toEqual(envelope.coverage);
    expect(restoredEnvelope.decks).toHaveLength(envelope.decks.length);

    for (const [index, originalDeck] of envelope.decks.entries()) {
      const restoredDeck = restoredEnvelope.decks[index];
      expect(restoredDeck?.externalId).toBe(originalDeck.externalId);
      expect(restoredDeck?.revisions).toHaveLength(originalDeck.revisions.length);
      expect(restoredDeck?.observations).toHaveLength(originalDeck.observations.length);
      for (const [revisionIndex, originalRevision] of originalDeck.revisions.entries()) {
        const restoredRevision = restoredDeck?.revisions[revisionIndex];
        // Revision ids are preserved by the export round-trip.
        expect(restoredRevision?.revisionId).toBe(originalRevision.revisionId);
        expect(restoredRevision?.functionalHash).toBe(originalRevision.functionalHash);
        expect(restoredRevision?.printingHash).toBe(originalRevision.printingHash);
        const originalQuantities = originalRevision.slots.map((slot) => [
          slot.board,
          slot.quantity,
          slot.rawName,
        ]);
        const restoredQuantities = (restoredRevision?.slots ?? []).map((slot) => [
          slot.board,
          slot.quantity,
          slot.rawName,
        ]);
        expect(restoredQuantities).toEqual(originalQuantities);
      }
    }

    // Private notes: excluded by default, restored with --include-notes.
    const defaultEnvelope = buildLibraryExport(source);
    const sunfallDefault = defaultEnvelope.decks.find(
      (deck) => deck.externalId === 'sunfall-vanguard',
    );
    expect(sunfallDefault?.metadata.notes).toBeNull();
    expect(
      defaultEnvelope.warnings.some((warning) => warning.includes('private notes excluded')),
    ).toBe(true);

    const sunfallMeta = getDeckMetadata(
      restored.db,
      restoredEnvelope.decks.find((deck) => deck.externalId === 'sunfall-vanguard')?.deckId ?? '',
    );
    expect(sunfallMeta?.notes).toBe('synthetic family note for round-trip testing');

    // Current pointers survive: restored current revisions match the source's.
    const restoredCurrent = restoredEnvelope.decks.find(
      (deck) => deck.externalId === 'sunfall-vanguard',
    );
    const sourceCurrent = envelope.decks.find((deck) => deck.externalId === 'sunfall-vanguard');
    expect(restoredCurrent?.revisions.at(-1)?.revisionId).toBe(
      sourceCurrent?.revisions.at(-1)?.revisionId,
    );
    expect(
      getRevisionCards(restored.db, restoredCurrent?.revisions.at(-1)?.revisionId ?? ''),
    ).toHaveLength(16);
  });
});
