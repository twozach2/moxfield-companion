import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryExportEnvelope } from '@moxfield-companion/contracts';
import type {
  ImportReport,
  DecksListReport,
  DeckShowReport,
  DeckDiffReport,
} from '@moxfield-companion/contracts';
import { gauntletCompareReportSchema } from '@moxfield-companion/contracts';
import { resetOutputWriters, setOutputWriters } from './io.js';
import { buildProgram } from './program.js';
import {
  claimNextBatch,
  closeDatabase,
  completeBatch,
  ensureExperimentSlots,
  findOrCreateExperiment,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
} from '@moxfield-companion/storage';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  // Hermetic gate defaults: the developer's real .env (gitignored) must not
  // leak into CLI tests. dotenv only fills variables that are still unset,
  // so stubbing these defaults pins the offline posture for every test;
  // individual tests override afterwards with their own vi.stubEnv calls.
  vi.stubEnv('MOXFIELD_ENABLED', 'false');
  vi.stubEnv('MOXFIELD_ACCESS_APPROVED', 'false');
  vi.stubEnv('MOXFIELD_APPROVED_USER_AGENT', '');
  vi.stubEnv('MOXFIELD_USERNAME', '');
  vi.stubEnv('MOXFIELD_REQUESTS_PER_MINUTE', '12');
  vi.stubEnv('MOXFIELD_BASE_URL', 'https://api2.moxfield.com');
});

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  vi.unstubAllEnvs();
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
  it('compares persisted focal slots without the Forge execution gate', async () => {
    vi.stubEnv('GAUNTLET_ENABLED', 'false');
    const dbPath = path.join(makeTempDir('mfc-cli-compare-'), 'library.sqlite');
    const imported = await run(dbPath, [
      'import',
      '--manifest',
      path.join(FIXTURE_DIR, 'manifest.json'),
    ]);
    expect(imported.exitCode).toBe(0);
    const handle = openDatabase(dbPath);
    const now = '2026-01-01T00:00:00.000Z';
    const seatPolicy = 'trial-balanced-24-v2';
    const packId = 'pack-test';
    const packDigest = 'a'.repeat(64);
    let ids: string[];
    try {
      const focal = listDecks(handle.db)[0];
      if (!focal?.currentRevisionId) throw new Error('fixture needs a focal revision');
      const ref = {
        deckId: focal.id,
        revisionId: focal.currentRevisionId,
        functionalHash: 'b'.repeat(64),
      };
      registerBenchmarkPack(handle.db, {
        id: packId,
        digest: packDigest,
        name: 'Synthetic pack',
        seatPolicy,
        createdAt: now,
        scenarios: [
          {
            slug: 'synthetic',
            archetype: 'aggro',
            opponentDeckIds: [ref.deckId, ref.deckId, ref.deckId],
            opponents: [ref, ref, ref],
          },
        ],
      });
      const scenarios = listBenchmarkScenarios(handle.db, packId);
      ids = ['default', 'Hardest'].map((pilotProfile) => {
        const { experiment } = findOrCreateExperiment(handle.db, {
          packId,
          packDigest,
          seatPolicy,
          focalDeckId: ref.deckId,
          focalRevisionId: ref.revisionId,
          focalFunctionalHash: ref.functionalHash,
          engineBuild: 'test-engine',
          engineHome: '/fake',
          adapterVersion: '1',
          rulesProfile: {},
          timeLimitPerGameMs: 120_000,
          pilotProfile,
          pilotMc: 'off',
          now,
          experimentKey: `test-${pilotProfile}`,
          targetGamesPerArchetype: 48,
        });
        ensureExperimentSlots(handle.db, experiment, scenarios, now);
        const claim = claimNextBatch(handle.db, {
          workerId: 'test',
          batchSize: 2,
          leaseTtlMs: 60_000,
          now,
          pilotProfile,
          pilotMc: 'off',
        });
        if (claim === null || claim.slots.length !== 2) throw new Error('expected two slots');
        const results = claim.slots.map((slot) => ({
          slotId: slot.id,
          outcome: 'win' as const,
          focalOutcome: pilotProfile === 'default' ? ('loss' as const) : ('win' as const),
          winnerSeat: pilotProfile === 'default' ? (slot.focalSeat % 4) + 1 : slot.focalSeat,
          turns: 10,
          durationMs: 1000,
          endReason: 'natural',
          message: null,
        }));
        expect(
          completeBatch(handle.db, {
            leaseId: claim.lease.id,
            now,
            results,
            interruptionReason: null,
          }).recorded,
        ).toBe(2);
        return experiment.id;
      });
    } finally {
      closeDatabase(handle);
    }
    const args = ['gauntlet', 'compare', ...ids, '--games', '24'];
    const json = await run(dbPath, [...args, '--json']);
    expect(json.exitCode).toBe(0);
    const report = gauntletCompareReportSchema.parse(JSON.parse(json.out));
    // Each lease covered one prefix slot and one later slot. Each engine
    // game had a winner, but the baseline did not win from the focal seat.
    expect(report.baseline.coverage).toMatchObject({
      planned: 24,
      wins: 0,
      losses: 1,
      pending: 23,
    });
    expect(report.candidate.coverage).toMatchObject({
      planned: 24,
      wins: 1,
      losses: 0,
      pending: 23,
    });
    expect(report.conditionalOnCompletion).toBe(true);
    const human = await run(dbPath, args);
    expect(human.out).toContain('conditional on natural completion');
    expect(human.out).toContain('not confidence intervals');
    const invalid = await run(dbPath, ['gauntlet', 'compare', ...ids, '--games', '23']);
    expect(invalid.exitCode).toBe(2);
    expect(invalid.err).toContain('positive multiple of 24');
  });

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

  it('reports a partially migrated database instead of crashing', async () => {
    const dir = makeTempDir('mfc-cli-doctor-partial-');
    const dbPath = path.join(dir, 'library.sqlite');
    // Simulate a database migrated before later migration files existed:
    // journal table present, fewer rows than migration files.
    const handle = openDatabase(dbPath, { migrate: false });
    handle.sqlite.exec(
      'CREATE TABLE __drizzle_migrations (hash TEXT PRIMARY KEY, created_at INTEGER)',
    );
    handle.sqlite.exec(
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('stub-first-migration', 0)",
    );
    closeDatabase(handle);
    const report = await run(dbPath, ['doctor', '--json']);
    expect(report.exitCode).toBe(3);
    expect(report.out).toContain('migrations have not been applied');
    expect(report.err).not.toContain('no such table');
  });

  it('refuses a Moxfield rate configuration faster than the provider ceiling', async () => {
    const dir = makeTempDir('mfc-cli-rpm-');
    const dbPath = path.join(dir, 'library.sqlite');
    vi.stubEnv('MOXFIELD_ENABLED', 'true');
    vi.stubEnv('MOXFIELD_ACCESS_APPROVED', 'true');
    vi.stubEnv('MOXFIELD_APPROVED_USER_AGENT', 'TestAgent/1.0 (offline fixture)');
    vi.stubEnv('MOXFIELD_USERNAME', 'tester');
    vi.stubEnv('MOXFIELD_REQUESTS_PER_MINUTE', '120');
    try {
      const flagged = await run(dbPath, ['decks', 'list', '--json']);
      expect(flagged.exitCode).toBe(2);
      expect(flagged.err).toContain('Moxfield live sync is blocked');
      expect(flagged.err).toContain('exceeds the provider ceiling of 60');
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

  describe('catalog and audit (M2)', () => {
    const REPO_ROOT = path.resolve(FIXTURE_DIR, '../..');
    const ORACLE_BULK = path.join(FIXTURE_DIR, 'catalog/oracle-bulk.json');
    const PRINTINGS_BULK = path.join(FIXTURE_DIR, 'catalog/printings-bulk.json');

    it('imports a catalog version atomically and reports status', async () => {
      const dir = makeTempDir('mfc-cli-cat-');
      const dbPath = path.join(dir, 'library.sqlite');

      const noCatalog = await run(dbPath, ['catalog', 'status', '--json']);
      expect(noCatalog.exitCode).toBe(3);

      const importRun = await run(dbPath, [
        'catalog',
        'import',
        '--oracle',
        ORACLE_BULK,
        '--printings',
        PRINTINGS_BULK,
        '--json',
      ]);
      expect(importRun.exitCode).toBe(0);
      const importReport = JSON.parse(importRun.out) as { cardCount: number; promoted: boolean };
      expect(importReport.promoted).toBe(true);
      expect(importReport.cardCount).toBeGreaterThan(40);

      const status = await run(dbPath, ['catalog', 'status', '--json']);
      expect(status.exitCode).toBe(0);
      const statusReport = JSON.parse(status.out) as {
        activeVersion: { cardCount: number } | null;
      };
      expect(statusReport.activeVersion?.cardCount).toBe(importReport.cardCount);

      // Re-import is a no-op (same combined digest).
      const reimport = await run(dbPath, [
        'catalog',
        'import',
        '--oracle',
        ORACLE_BULK,
        '--printings',
        PRINTINGS_BULK,
        '--json',
      ]);
      const reimportReport = JSON.parse(reimport.out) as { promoted: boolean };
      expect(reimportReport.promoted).toBe(false);

      const invalid = await run(dbPath, ['catalog', 'import']);
      expect(invalid.exitCode).toBe(2);
    });

    it('doctor reports ruleset and catalog readiness', async () => {
      const dir = makeTempDir('mfc-cli-doctor2-');
      const dbPath = path.join(dir, 'library.sqlite');
      vi.stubEnv('RULESETS_DIR', path.join(REPO_ROOT, 'rulesets'));
      try {
        const importRun = await run(dbPath, [
          'catalog',
          'import',
          '--oracle',
          ORACLE_BULK,
          '--json',
        ]);
        expect(importRun.exitCode).toBe(0);
        const doctorRun = await run(dbPath, ['doctor', '--json']);
        expect(doctorRun.exitCode).toBe(0);
        const report = JSON.parse(doctorRun.out) as {
          rulesetStatus: string;
          rulesetId: string | null;
          rulesetVerified: boolean | null;
          catalogVersionId: string | null;
        };
        expect(report.rulesetStatus).toBe('draft');
        expect(report.rulesetId).toBe('commander-2026-12-14');
        expect(report.rulesetVerified).toBe(false);
        expect(report.catalogVersionId).not.toBeNull();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('D03+D07: audits the synthetic deck with the duplicate Icetill printings and the MDFC', async () => {
      const dir = makeTempDir('mfc-cli-audit-');
      const dbPath = path.join(dir, 'library.sqlite');
      vi.stubEnv('RULESETS_DIR', path.join(REPO_ROOT, 'rulesets'));
      try {
        await run(dbPath, ['import', '--manifest', path.join(FIXTURE_DIR, 'manifest.json')]);
        await run(dbPath, [
          'catalog',
          'import',
          '--oracle',
          ORACLE_BULK,
          '--printings',
          PRINTINGS_BULK,
          '--json',
        ]);

        const auditRun = await run(dbPath, [
          'audit',
          '--deck',
          'sunfall-vanguard',
          '--ruleset',
          'commander-2026-12-14',
          '--allow-draft',
          '--json',
        ]);
        // The deck contains a functional duplicate, so the verdict is a
        // failure even though sizes/colors/brackets are clean.
        expect(auditRun.exitCode).toBe(3);
        const report = JSON.parse(
          auditRun.out,
        ) as import('@moxfield-companion/contracts').AuditCollectionReport;
        expect(report.deckCount).toBe(1);
        const deck = report.decks[0];
        if (!deck) throw new Error('expected one audited deck');
        expect(deck.deckName).toBe('Sunfall Vanguard');
        expect(deck.formatLegality).toBe('pass');
        expect(deck.deckSize).toEqual({ count: 100, expected: 100, outcome: 'pass' });
        // D03: regular + extended-art Icetill Explorer share one Oracle ID.
        expect(deck.singletonViolations).toHaveLength(1);
        const duplicate = deck.singletonViolations[0];
        expect(duplicate?.cards.map((card) => card.rawName)).toEqual([
          'Icetill Explorer',
          'Icetill Explorer',
        ]);
        // D07: the MDFC is one slot with its optional land face reported.
        expect(deck.warnings.some((w) => w.includes('optional land faces'))).toBe(true);
        expect(deck.gameChangers.count).toBe(0); // Sol Ring is not a Game Changer
        expect(deck.numericBracketFit.bracket).toBe(4); // targetBracket from the manifest
        expect(deck.numericBracketFit.outcome).toBe('pass');
        expect(deck.declaredBracket).toBe(4);
        // R03 + the official draft status are surfaced, not hidden.
        expect(report.rulesetStatus).toBe('draft');
        expect(report.warnings.some((w) => w.includes('not verified'))).toBe(true);

        // The human output names the violation and the MDFC note.
        const human = await run(dbPath, [
          'audit',
          '--deck',
          'sunfall-vanguard',
          '--ruleset',
          'commander-2026-12-14',
          '--allow-draft',
        ]);
        expect(human.out).toContain('appears 2 times; singleton format allows 1');
        expect(human.out).toContain('not verified');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('R05: the deck target bracket is echoed while the numeric verdict stays independent', async () => {
      const dir = makeTempDir('mfc-cli-audit2-');
      const dbPath = path.join(dir, 'library.sqlite');
      vi.stubEnv('RULESETS_DIR', path.join(REPO_ROOT, 'rulesets'));
      try {
        await run(dbPath, ['import', '--manifest', path.join(FIXTURE_DIR, 'manifest.json')]);
        await run(dbPath, [
          'catalog',
          'import',
          '--oracle',
          ORACLE_BULK,
          '--printings',
          PRINTINGS_BULK,
          '--json',
        ]);
        const auditRun = await run(dbPath, [
          'audit',
          '--all',
          '--ruleset',
          'commander-2026-12-14',
          '--allow-draft',
          '--json',
        ]);
        expect(auditRun.exitCode).toBe(3); // at least one failing deck
        const report = JSON.parse(
          auditRun.out,
        ) as import('@moxfield-companion/contracts').AuditCollectionReport;
        expect(report.deckCount).toBe(3);
        const tide = report.decks.find((deck) => deck.deckName === 'Tide Partners');
        expect(tide).toBeDefined();
        expect(tide?.gameChangers.count).toBe(2); // Rhystic Study + Cyclonic Rift
        expect(tide?.singletonViolations.some((v) => v.cards[0]?.rawName === 'Sol Ring')).toBe(
          true,
        );
        expect(tide?.companionIssue?.code).toBe('companion_restriction_unverified');
        const ember = report.decks.find((deck) => deck.deckName === 'Ember Brew');
        // The stub deck is short of 100 cards with no reviewed data gap.
        expect(ember?.deckSize.outcome).toBe('fail');
        expect(ember?.commanders).toHaveLength(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('refuses draft rulesets without --allow-draft and rejects unknown rulesets', async () => {
      const dir = makeTempDir('mfc-cli-audit3-');
      const dbPath = path.join(dir, 'library.sqlite');
      vi.stubEnv('RULESETS_DIR', path.join(REPO_ROOT, 'rulesets'));
      try {
        await run(dbPath, ['import', '--manifest', path.join(FIXTURE_DIR, 'manifest.json')]);
        const draft = await run(dbPath, ['audit', '--all', '--ruleset', 'commander-2026-12-14']);
        expect(draft.exitCode).toBe(2);
        expect(draft.err).toContain('awaiting human review');

        const unknown = await run(dbPath, ['audit', '--all', '--ruleset', 'commander-9999-01-01']);
        expect(unknown.exitCode).toBe(2);
        expect(unknown.err).toContain('not found');

        const missingTarget = await run(dbPath, [
          'audit',
          '--ruleset',
          'commander-2026-12-14',
          '--allow-draft',
        ]);
        expect(missingTarget.exitCode).toBe(2);
        expect(missingTarget.err).toContain('--all or --deck');
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
