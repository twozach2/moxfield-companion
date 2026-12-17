import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LibraryExportEnvelope } from '@moxfield-companion/contracts';
import type {
  ImportReport,
  DecksListReport,
  DeckShowReport,
  DeckDiffReport,
} from '@moxfield-companion/contracts';
import { resetOutputWriters, setOutputWriters } from './io.js';
import { buildProgram } from './program.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface RunResult {
  out: string;
  err: string;
  exitCode: number;
}

async function run(dbPath: string, args: string[]): Promise<RunResult> {
  let out = '';
  let err = '';
  setOutputWriters(
    (text) => {
      out += text;
    },
    (text) => {
      err += text;
    },
  );
  const program = buildProgram();
  try {
    await program.parseAsync(['--db', dbPath, ...args], { from: 'user' });
  } finally {
    resetOutputWriters();
  }
  const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
  process.exitCode = 0;
  return { out, err, exitCode };
}

describe('companion CLI (end-to-end, in-process)', () => {
  it('imports a manifest, lists, shows, diffs and exports; exit codes follow the contract', async () => {
    const dir = makeTempDir('mfc-cli-');
    const dbPath = path.join(dir, 'library.sqlite');

    const importRun = await run(dbPath, [
      'import',
      '--manifest',
      path.join(FIXTURE_DIR, 'manifest.json'),
    ]);
    expect(importRun.exitCode).toBe(0);
    expect(importRun.out).toContain('✓ sunfall-vanguard');
    expect(importRun.out).toContain('Summary: 3 deck(s)');
    expect(importRun.out).toContain('warning: [line 9]'); // ember-brew malformed lines surface

    const listRun = await run(dbPath, ['decks', 'list', '--json']);
    expect(listRun.exitCode).toBe(0);
    const listReport = JSON.parse(listRun.out) as DecksListReport;
    expect(listReport.decks).toHaveLength(3);
    const sunfall = listReport.decks.find((deck) => deck.externalId === 'sunfall-vanguard');
    expect(sunfall).toMatchObject({
      mainCount: 100,
      revisionCount: 2,
      status: 'active',
      buildStatus: 'built',
      targetBracket: 4,
    });

    const filteredRun = await run(dbPath, ['decks', 'list', '--format', 'legacy', '--json']);
    expect((JSON.parse(filteredRun.out) as DecksListReport).decks).toHaveLength(0);

    const showRun = await run(dbPath, ['deck', 'show', '--id', 'sunfall-vanguard', '--json']);
    expect(showRun.exitCode).toBe(0);
    const showReport = JSON.parse(showRun.out) as DeckShowReport;
    expect(showReport.cards).toHaveLength(16); // current (v2) slots: 15 mainboard + 1 commander
    expect(showReport.totals).toContainEqual({ board: 'mainboard', distinct: 15, quantity: 99 });
    expect(showReport.deck.mainCount).toBe(100);
    expect(showReport.revision?.functionalHash).toMatch(/^[0-9a-f]{64}$/);

    const showHuman = await run(dbPath, ['deck', 'show', '--id', 'import:sunfall-vanguard']);
    expect(showHuman.out).toContain('Mainboard (15 card(s), 99 copies)');

    const diffRun = await run(dbPath, [
      'deck',
      'diff',
      '--id',
      'sunfall-vanguard',
      '--from',
      '1',
      '--to',
      '2',
      '--json',
    ]);
    expect(diffRun.exitCode).toBe(0);
    const diffReport = JSON.parse(diffRun.out) as DeckDiffReport;
    expect(diffReport.functional.added.some((slot) => slot.rawName === 'Beast Within')).toBe(true);
    expect(diffReport.functional.quantityChanged).toContainEqual(
      expect.objectContaining({ rawName: 'Snow-Covered Forest', before: 10, after: 9 }),
    );
    expect(diffReport.printingChanges).toContainEqual(
      expect.objectContaining({ rawName: 'Ponder', before: 'STA 22', after: 'M3C 336' }),
    );
    expect(diffReport.mainCountBefore).toBe(100);
    expect(diffReport.mainCountAfter).toBe(100);

    const diffHuman = await run(dbPath, [
      'deck',
      'diff',
      '--id',
      'sunfall-vanguard',
      '--functional-only',
    ]);
    expect(diffHuman.out).not.toContain('Printing-only changes');
    expect(diffHuman.out).toContain('Functional changes (2)');

    const exportPath = path.join(dir, 'exports', 'library.json');
    const exportRun = await run(dbPath, [
      'export',
      '--format',
      'json',
      '--out',
      exportPath,
      '--json',
    ]);
    expect(exportRun.exitCode).toBe(0);
    const receipt = JSON.parse(exportRun.out) as {
      ok: boolean;
      deckCount: number;
      outPath: string;
    };
    expect(receipt).toMatchObject({ ok: true, deckCount: 3 });
    const envelope = JSON.parse(fs.readFileSync(exportPath, 'utf8')) as LibraryExportEnvelope;
    expect(envelope.kind).toBe('moxfield-companion/library');
    expect(envelope.decks).toHaveLength(3);

    const exportStdout = await run(dbPath, ['export', '--format', 'json']);
    const stdoutEnvelope = JSON.parse(exportStdout.out) as LibraryExportEnvelope;
    expect(stdoutEnvelope.coverage).toEqual({
      expectedCount: 3,
      exportedCount: 3,
      missingCount: 0,
    });

    // Round-trip: restore the export into a fresh database via the CLI.
    const restoredDb = path.join(dir, 'restored.sqlite');
    const restoreRun = await run(restoredDb, ['import', '--library-export', exportPath, '--json']);
    expect(restoreRun.exitCode).toBe(0);
    const restoreReport = JSON.parse(restoreRun.out) as ImportReport;
    expect(restoreReport.ok).toBe(true);
    expect(restoreReport.failedCount).toBe(0);
    const restoredList = await run(restoredDb, ['decks', 'list', '--json']);
    const restoredDecks = JSON.parse(restoredList.out) as DecksListReport;
    expect(restoredDecks.decks).toHaveLength(3);
    const restoredSunfall = restoredDecks.decks.find(
      (deck) => deck.externalId === 'sunfall-vanguard',
    );
    expect(restoredSunfall).toMatchObject({ mainCount: 100, revisionCount: 2 });
    expect(restoredSunfall?.currentRevisionId).toBe(sunfall?.currentRevisionId); // revision ids survive

    const doctorRun = await run(dbPath, ['doctor', '--json']);
    expect(doctorRun.exitCode).toBe(0);
    expect(JSON.parse(doctorRun.out)).toMatchObject({
      ok: true,
      deckCount: 3,
      expectedDeckCount: 3,
    });
  });

  it('previews imports with --dry-run without touching the database', async () => {
    const dir = makeTempDir('mfc-cli-dry-');
    const dbPath = path.join(dir, 'library.sqlite');
    const dryRun = await run(dbPath, [
      'import',
      '--manifest',
      path.join(FIXTURE_DIR, 'manifest.json'),
      '--dry-run',
      '--json',
    ]);
    expect(dryRun.exitCode).toBe(0);
    const report = JSON.parse(dryRun.out) as ImportReport;
    expect(report.dryRun).toBe(true);
    expect(report.decks.every((deck) => deck.deckId === null)).toBe(true);

    const listRun = await run(dbPath, ['decks', 'list', '--json']);
    expect((JSON.parse(listRun.out) as DecksListReport).decks).toHaveLength(0);
  });

  it('returns exit code 2 for invalid input and not-found ids', async () => {
    const dir = makeTempDir('mfc-cli-err-');
    const dbPath = path.join(dir, 'library.sqlite');

    const unknownDeck = await run(dbPath, ['deck', 'show', '--id', 'nope']);
    expect(unknownDeck.exitCode).toBe(2);
    expect(unknownDeck.err).toContain('deck not found');

    const badManifest = await run(dbPath, [
      'import',
      '--manifest',
      path.join(FIXTURE_DIR, 'decks', 'sunfall-v1.txt'),
    ]);
    expect(badManifest.exitCode).toBe(2);
    expect(badManifest.err).toContain('error [invalid_input]');

    const missingBoth = await run(dbPath, ['import']);
    expect(missingBoth.exitCode).toBe(2);
    expect(missingBoth.err).toContain('nothing to import');

    await expect(run(dbPath, ['deck', 'show'])).rejects.toThrow(); // commander: missing required option
  });

  it('fails closed when a provider is enabled without approval metadata', async () => {
    const dir = makeTempDir('mfc-cli-flag-');
    const dbPath = path.join(dir, 'library.sqlite');
    vi.stubEnv('MOXFIELD_ENABLED', 'true');
    try {
      const flagged = await run(dbPath, ['decks', 'list', '--json']);
      expect(flagged.exitCode).toBe(2);
      expect(flagged.err).toContain('Moxfield live sync is blocked');
      expect(flagged.err).toContain('MOXFIELD_ACCESS_APPROVED=true is not set');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses live sync and live doctor while unapproved, and dry-runs offline', async () => {
    const dir = makeTempDir('mfc-cli-sync-');
    const dbPath = path.join(dir, 'library.sqlite');

    const liveSync = await run(dbPath, ['sync', '--source', 'moxfield']);
    expect(liveSync.exitCode).toBe(4);
    expect(liveSync.err).toContain('live sync requires');

    const liveDoctor = await run(dbPath, [
      'doctor',
      '--live',
      '--deck-id',
      'deck-aaaaaaaa-1',
      '--json',
    ]);
    expect(liveDoctor.exitCode).toBe(4);
    const doctorReport = JSON.parse(liveDoctor.out) as { live: { outcome: string } | null };
    expect(doctorReport.live?.outcome).toBe('blocked');

    const unknownSource = await run(dbPath, ['sync', '--source', 'scryfall']);
    expect(unknownSource.exitCode).toBe(2);
    expect(unknownSource.err).toContain('unsupported sync source');
  });
});
