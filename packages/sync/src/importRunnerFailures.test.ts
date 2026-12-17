import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closeDatabase,
  getRevision,
  listDecks,
  listObservations,
  openDatabase,
} from '@moxfield-companion/storage';
import { runManifestImport } from './importRunner.js';

const tempDirs: string[] = [];

function makeWorkspace(): { dir: string; manifestPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mfc-fail-'));
  tempDirs.push(dir);
  const manifestPath = path.join(dir, 'manifest.json');
  return { dir, manifestPath };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('import failure isolation and placeholders', () => {
  it('imports placeholder entries without inventing contents (PLAN.md §2.4)', () => {
    const { dir, manifestPath } = makeWorkspace();
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        decks: [
          {
            localKey: 'ghost-deck',
            name: 'Ghost Deck',
            format: 'commander',
            visibility: 'private',
            buildStatus: 'planned',
          },
        ],
      }),
    );
    const handle = openDatabase(path.join(dir, 'test.sqlite'));
    try {
      const report = runManifestImport(handle, manifestPath, { dryRun: false });
      expect(report.ok).toBe(true);
      expect(report.placeholderCount).toBe(1);
      const deck = listDecks(handle.db).find((row) => row.externalId === 'ghost-deck');
      expect(deck?.status).toBe('placeholder');
      expect(deck?.currentRevisionId).toBeNull();
      expect(listObservations(handle.db, deck?.id ?? '')).toHaveLength(1);
      expect(listObservations(handle.db, deck?.id ?? '')[0]?.revisionId).toBeNull();
    } finally {
      closeDatabase(handle);
    }
  });

  it('fails a commander deck with no commander, while other decks still import', () => {
    const { dir, manifestPath } = makeWorkspace();
    fs.writeFileSync(path.join(dir, 'headless.txt'), 'Deck\n1 Sol Ring (C21) 310\n1 Island\n');
    fs.writeFileSync(
      path.join(dir, 'valid.txt'),
      'Commander\n1 Atraxa, Grand Unifier\nDeck\n1 Sol Ring\n',
    );
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        decks: [
          { localKey: 'headless', name: 'Headless', file: 'headless.txt', format: 'commander' },
          { localKey: 'valid', name: 'Valid', file: 'valid.txt', format: 'commander' },
        ],
      }),
    );
    const handle = openDatabase(path.join(dir, 'test.sqlite'));
    try {
      const report = runManifestImport(handle, manifestPath, { dryRun: false });
      expect(report.ok).toBe(false);
      expect(report.failedCount).toBe(1);
      const headless = report.decks.find((deck) => deck.localKey === 'headless');
      expect(headless?.status).toBe('failed');
      expect(headless?.error).toMatch(/no commander was identified/);
      const valid = report.decks.find((deck) => deck.localKey === 'valid');
      expect(valid?.status).toBe('imported');
      // A failed deck creates no deck row at all — only the report records it.
      expect(listDecks(handle.db)).toHaveLength(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('does not require a commander for non-commander formats', () => {
    const { dir, manifestPath } = makeWorkspace();
    fs.writeFileSync(path.join(dir, 'brawl.txt'), 'Deck\n1 Sol Ring (C21) 310\n');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        decks: [{ localKey: 'brawl-deck', name: 'Brawl Deck', file: 'brawl.txt', format: 'brawl' }],
      }),
    );
    const handle = openDatabase(path.join(dir, 'test.sqlite'));
    try {
      const report = runManifestImport(handle, manifestPath, { dryRun: false });
      expect(report.ok).toBe(true);
      expect(report.decks[0]?.status).toBe('imported');
      expect(report.decks[0]?.cardCount).toBe(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('warns when expectedDeckCount does not match the manifest contents', () => {
    const { dir, manifestPath } = makeWorkspace();
    fs.writeFileSync(path.join(dir, 'deck.txt'), 'Commander\n1 Atraxa\nDeck\n1 Sol Ring\n');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        expectedDeckCount: 61,
        decks: [{ localKey: 'one', name: 'One', file: 'deck.txt', format: 'commander' }],
      }),
    );
    const handle = openDatabase(path.join(dir, 'test.sqlite'));
    try {
      const report = runManifestImport(handle, manifestPath, { dryRun: false });
      expect(report.ok).toBe(true);
      expect(
        report.warnings.some((warning) => warning.message.includes('expectedDeckCount 61')),
      ).toBe(true);
      // The declared target is stored for later coverage reporting.
      const deck = listDecks(handle.db)[0];
      expect(getRevision(handle.db, deck?.currentRevisionId ?? '')).toBeDefined();
    } finally {
      closeDatabase(handle);
    }
  });
});
