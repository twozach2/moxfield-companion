import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryExportEnvelope } from '@moxfield-companion/contracts';
import type {
  ImportReport,
  DecksListReport,
  DeckShowReport,
  DeckDiffReport,
} from '@moxfield-companion/contracts';
import {
  gauntletCompareReportSchema,
  gauntletEvidenceReportSchema,
  gauntletStandingsReportSchema,
  gauntletStatusDetailReportSchema,
  gauntletStatusListReportSchema,
} from '@moxfield-companion/contracts';
import { resetOutputWriters } from './io.js';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';
import {
  claimNextBatch,
  closeDatabase,
  completeBatch,
  deckRevisions,
  ensureExperimentSlots,
  findOrCreateExperiment,
  gauntletExperiments,
  insertGauntletRun,
  insertGauntletTrial,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
} from '@moxfield-companion/storage';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');

beforeEach(() => {
  stubHermeticGateDefaults();
});

afterEach(() => {
  resetOutputWriters();
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

const run = runCli;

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
          collectionMode: 'exploratory',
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

  describe('gauntlet focal accounting reports', () => {
    const SEAT_POLICY = 'trial-balanced-24-v2';
    const NOW = '2026-01-01T00:00:00.000Z';

    interface AccountingFixture {
      dbPath: string;
      focalId: string;
      opponentIds: string[];
      experimentId: string;
      dir: string;
    }

    /** Imports the synthetic library and seeds mixed certified slots plus
     * legacy benchmark trials whose provenance the reports must classify
     * conservatively (global winners, raw losses, unprovable rows). */
    async function seedAccountingFixture(prefix: string): Promise<AccountingFixture> {
      const dir = makeTempDir(prefix);
      const dbPath = path.join(dir, 'library.sqlite');
      const imported = await run(dbPath, [
        'import',
        '--manifest',
        path.join(FIXTURE_DIR, 'manifest.json'),
      ]);
      expect(imported.exitCode).toBe(0);
      const handle = openDatabase(dbPath);
      try {
        const allDecks = listDecks(handle.db);
        const focal = allDecks.find((deck) => deck.externalId === 'sunfall-vanguard');
        const ember = allDecks.find((deck) => deck.externalId === 'ember-brew');
        const tide = allDecks.find((deck) => deck.externalId === 'tide-partners');
        if (!focal?.currentRevisionId || !ember || !tide) throw new Error('fixture decks missing');
        const opponentIds = [ember.id, tide.id];
        const packId = 'pack-accounting';
        registerBenchmarkPack(handle.db, {
          id: packId,
          digest: 'a'.repeat(64),
          name: 'Accounting pack',
          seatPolicy: SEAT_POLICY,
          createdAt: NOW,
          scenarios: [
            {
              slug: 'mixed',
              archetype: 'aggro',
              // Ember occupies two pod roles: repeated-opponent exposures.
              opponentDeckIds: [ember.id, ember.id, tide.id],
              opponents: [ember, ember, tide].map((deck) => ({
                deckId: deck.id,
                revisionId: deck.currentRevisionId ?? 'rev',
                functionalHash: 'c'.repeat(64),
              })),
            },
          ],
        });
        const { experiment } = findOrCreateExperiment(handle.db, {
          packId,
          packDigest: 'a'.repeat(64),
          seatPolicy: SEAT_POLICY,
          focalDeckId: focal.id,
          focalRevisionId: focal.currentRevisionId,
          focalFunctionalHash: 'b'.repeat(64),
          engineBuild: 'test-engine',
          engineHome: '/fake',
          adapterVersion: '1',
          rulesProfile: {},
          timeLimitPerGameMs: 120_000,
          pilotProfile: 'default',
          pilotMc: 'off',
          collectionMode: 'exploratory',
          now: NOW,
          experimentKey: 'accounting-key',
          targetGamesPerArchetype: 10,
        });
        ensureExperimentSlots(
          handle.db,
          experiment,
          listBenchmarkScenarios(handle.db, packId),
          NOW,
        );
        // Claim one slot per lease (each seat order is its own group) and
        // settle through the real lease path. Claim order is independent of
        // slotIndex, so reshaping below keys off the claimed slot ids.
        const claimed: Array<{ id: string; focalSeat: number }> = [];
        const leases: ReturnType<typeof claimNextBatch>[] = [];
        for (let index = 0; index < 8; index++) {
          const claim = claimNextBatch(handle.db, {
            workerId: 'worker-1',
            batchSize: 8,
            leaseTtlMs: 60_000,
            now: NOW,
            pilotProfile: 'default',
            pilotMc: 'off',
          });
          if (claim === null || claim.slots.length !== 1) throw new Error('expected one slot');
          const slot = claim.slots[0];
          if (slot === undefined) throw new Error('missing slot');
          claimed.push({ id: slot.id, focalSeat: slot.focalSeat });
          leases.push(claim);
        }
        claimed.forEach((slot, index) => {
          const winSeat = index === 1 || index >= 4 ? slot.focalSeat : (slot.focalSeat % 4) + 1;
          completeBatch(handle.db, {
            leaseId: leases[index]?.lease.id ?? '',
            now: NOW,
            results: [
              index === 2
                ? {
                    slotId: slot.id,
                    outcome: 'draw' as const,
                    focalOutcome: 'draw' as const,
                    winnerSeat: null,
                    turns: 10,
                    durationMs: 1000,
                    endReason: 'natural',
                    message: null,
                  }
                : index === 3
                  ? {
                      slotId: slot.id,
                      outcome: 'timeout' as const,
                      focalOutcome: 'timeout' as const,
                      winnerSeat: null,
                      turns: null,
                      durationMs: 1000,
                      endReason: 'adapter_watchdog',
                      message: null,
                    }
                  : {
                      slotId: slot.id,
                      outcome: 'win' as const,
                      focalOutcome: index === 0 ? ('loss' as const) : ('win' as const),
                      winnerSeat: winSeat,
                      turns: 10,
                      durationMs: 1000,
                      endReason: 'natural',
                      message: null,
                    },
            ],
            interruptionReason: null,
          });
        });
        // Reshape four settled rows into the historical/defensive forms the
        // reports must classify without inventing results or seats.
        const reshape = (
          slot: { id: string; focalSeat: number } | undefined,
          patch: { outcome: string; focalOutcome: string | null; winnerSeat: number | null },
        ): void => {
          if (slot === undefined) throw new Error('missing claimed slot');
          handle.sqlite
            .prepare(
              'UPDATE gauntlet_experiment_slots SET outcome = ?, focal_outcome = ?, winner_seat = ? WHERE id = ?',
            )
            .run(patch.outcome, patch.focalOutcome, patch.winnerSeat, slot.id);
        };
        reshape(claimed[4], { outcome: 'win', focalOutcome: null, winnerSeat: null }); // unprovable
        reshape(claimed[5], { outcome: 'loss', focalOutcome: 'loss', winnerSeat: 1 }); // raw loss = error
        reshape(claimed[6], { outcome: 'error', focalOutcome: null, winnerSeat: null }); // recorded error
        // Derived focal loss: no recorded focal outcome, another seat won.
        const otherSeat = (seat: number): number => (seat % 4) + 1;
        reshape(claimed[7], {
          outcome: 'win',
          focalOutcome: null,
          winnerSeat: otherSeat(claimed[7]?.focalSeat ?? 1),
        });

        // Legacy benchmark trials (no schedule version, no recorded seat):
        // unique-occupancy derivation, defensive raw loss, ambiguous mirror
        // and a suspect engine-clock timeout.
        const legacyRun = insertGauntletRun(handle.db, {
          packId,
          focalDeckId: focal.id,
          focalRevisionId: focal.currentRevisionId,
          focalFunctionalHash: 'b'.repeat(64),
          requestedGamesPerArchetype: 4,
          configDigest: 'legacy-digest',
          engineBuild: '2.0.17-SNAPSHOT-12.17',
          engineHome: '/fake',
          rulesProfile: {},
          seatPolicy: 'balanced-24-v1',
          timeLimitPerGameMs: 120_000,
          startedAt: NOW,
        });
        const seatsOf = (deckIds: string[]) =>
          deckIds.map((deckId, index) => ({
            seat: index + 1,
            deckId,
            revisionId: `rev-${deckId}`,
            functionalHash: 'c'.repeat(64),
          }));
        const legacyTrials = [
          {
            scenarioId: `${packId}:mixed`,
            trialIndex: 0,
            seats: seatsOf([focal.id, ember.id, tide.id, ember.id]),
            outcome: 'win' as const,
            focalOutcome: null,
            winnerSeat: 3,
            turns: 12,
            durationMs: 30_000,
          },
          {
            scenarioId: `${packId}:mixed`,
            trialIndex: 1,
            seats: seatsOf([focal.id, ember.id, tide.id, ember.id]),
            outcome: 'loss' as const,
            focalOutcome: null,
            winnerSeat: 2,
            turns: 5,
            durationMs: 20_000,
          },
          {
            scenarioId: `${packId}:mixed`,
            trialIndex: 2,
            seats: seatsOf([focal.id, focal.id, ember.id, tide.id]),
            outcome: 'win' as const,
            focalOutcome: null,
            winnerSeat: 2,
            turns: 8,
            durationMs: 25_000,
          },
          {
            scenarioId: `${packId}:mixed`,
            trialIndex: 3,
            seats: seatsOf([focal.id, ember.id, tide.id, ember.id]),
            outcome: 'timeout' as const,
            focalOutcome: null,
            winnerSeat: null,
            turns: null,
            durationMs: 120_082,
            qualityFlags: 'legacy_pilot,suspect_engine_clock',
          },
        ];
        for (const legacyTrial of legacyTrials) {
          insertGauntletTrial(handle.db, {
            runId: legacyRun.id,
            startedAt: NOW,
            finishedAt: NOW,
            message: null,
            ...legacyTrial,
          });
        }
        return { dbPath, focalId: focal.id, opponentIds, experimentId: experiment.id, dir };
      } finally {
        closeDatabase(handle);
      }
    }

    it('emits schema-valid standings with coordinated trial provenance counters', async () => {
      const { dbPath, focalId, opponentIds } = await seedAccountingFixture('mfc-cli-standings-');
      const json = await run(dbPath, ['gauntlet', 'standings', '--json']);
      expect(json.exitCode).toBe(0);
      expect(json.err).toBe('');
      const report = gauntletStandingsReportSchema.parse(JSON.parse(json.out));
      expect(report.legacyTrials).toBe(4);
      expect(report.certifiedTrials).toBe(8);
      expect(report.suspectTrials).toBe(1);
      const focalRows = report.standings.filter((row) => row.deckId === focalId);
      expect(focalRows).toHaveLength(2);
      const certified = focalRows.find((row) => row.evidenceClass === 'certified');
      // Global winners stayed losses, the raw global loss and the
      // unprovable row stayed errors: 1W/2L/1D/1 timeout/3 errors.
      expect(certified?.focal).toEqual({
        games: 8,
        wins: 1,
        losses: 2,
        draws: 1,
        timeouts: 1,
        errors: 3,
      });
      const historical = focalRows.find((row) => row.evidenceClass === 'historical_pilot');
      // Derived legacy loss, defensive raw-loss error, unprovable mirror
      // error and the censored timeout: 0W/1L/0D/1 timeout/2 errors. The
      // legacy-evidence flagger labels null-class runs historical_pilot.
      expect(historical?.focal).toEqual({
        games: 4,
        wins: 0,
        losses: 1,
        draws: 0,
        timeouts: 1,
        errors: 2,
      });
      // Opponent appearances stay separate from focal records and use the
      // winning-seat perspective only on natural appearances: across the
      // four natural slots, one of ember's two pod seats won once (the
      // other seat lost that game), and both drew the natural draw.
      const emberRow = report.standings.find(
        (row) => row.deckId === opponentIds[0] && row.evidenceClass === 'certified',
      );
      expect(emberRow?.opponent).toEqual({
        games: 8,
        wins: 1,
        losses: 5,
        draws: 2,
        timeouts: 0,
        errors: 0,
      });
      const human = await run(dbPath, ['gauntlet', 'standings']);
      expect(human.out).toContain('as opponent (appearances, not focal games)');
      expect(human.out).toContain('8 certified (trial-balanced-24-v2)');
      expect(human.out).toContain('4 legacy pilot');
      expect(human.out).toContain('1 suspect engine-clock');
    });

    it('emits schema-valid evidence with labeled opponent-seat exposures', async () => {
      const { dbPath, focalId, opponentIds } = await seedAccountingFixture('mfc-cli-evidence-');
      const json = await run(dbPath, ['gauntlet', 'evidence', focalId, '--json']);
      expect(json.exitCode).toBe(0);
      expect(json.err).toBe('');
      const report = gauntletEvidenceReportSchema.parse(JSON.parse(json.out));
      // The coverage/provenance extension made the evidence report version 2;
      // carrying each experiment's collection mode into the evidence payload
      // is the version 3 wire change.
      expect(report.schemaVersion).toBe(3);
      expect(typeof report.currentRevisionId).toBe('string');
      expect(report.tallies).toHaveLength(2);
      const certified = report.tallies.find((tally) => tally.evidenceClass === 'certified');
      expect(certified).toMatchObject({
        games: 8,
        wins: 1,
        losses: 2,
        draws: 1,
        timeouts: 1,
        errors: 3,
        // Natural denominator and rate: K = 4, W/K = 0.25. Bounds stay
        // explicitly unavailable on pooled tallies.
        naturalCompletions: 4,
        observedWinRate: 0.25,
        plannedAllocation: null,
        missingOutcomeBounds: null,
        unit: 'focal-trials',
        // Tested provenance rides on the partition; durable slots carry
        // the experiment's pilot era, legacy runs predate pilot columns.
        packId: 'pack-accounting',
        focalRevisionId: report.currentRevisionId,
        focalFunctionalHash: 'b'.repeat(64),
        engineBuild: 'test-engine',
        adapterVersion: '1',
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      const historical = report.tallies.find((tally) => tally.evidenceClass === 'historical_pilot');
      expect(historical).toMatchObject({
        games: 4,
        wins: 0,
        losses: 1,
        draws: 0,
        timeouts: 1,
        errors: 2,
        naturalCompletions: 1,
        observedWinRate: 0,
        scheduleVersion: null,
      });
      const emberCertified = report.matchups.find(
        (matchup) =>
          matchup.opponentDeckId === opponentIds[0] && matchup.evidenceClass === 'certified',
      );
      // Ember occupies two pod roles per game: eight resolved games give
      // sixteen exposures carrying the focal result, errors separate from
      // natural losses.
      expect(emberCertified).toMatchObject({
        games: 16,
        wins: 2,
        losses: 4,
        draws: 2,
        timeouts: 2,
        errors: 6,
        unit: 'opponent-seat-exposures',
      });
      const emberHistorical = report.matchups.find(
        (matchup) =>
          matchup.opponentDeckId === opponentIds[0] && matchup.evidenceClass === 'historical_pilot',
      );
      // Legacy partition: every occupied ember seat carries the focal
      // result per trial — derived loss (2), defensive raw-loss error (2),
      // unprovable mirror error (1) and censored timeout (2).
      expect(emberHistorical).toMatchObject({
        games: 7,
        wins: 0,
        losses: 2,
        draws: 0,
        timeouts: 2,
        errors: 3,
        unit: 'opponent-seat-exposures',
      });
      // The experiment's planned-versus-natural coverage: 10 planned
      // slots, 4 natural (0.25 observed), censoring/errors/pending kept
      // out of the denominator, bounds 0.1–0.7 as sensitivity bounds.
      expect(report.experiments).toHaveLength(1);
      const coverage = report.experiments[0]?.coverage;
      expect(coverage?.totals).toMatchObject({
        planned: 10,
        wins: 1,
        losses: 2,
        draws: 1,
        timeouts: 1,
        errors: 3,
        failed: 0,
        pending: 2,
        leased: 0,
        absentRows: 0,
        missingOutcomes: 6,
        naturalCompletions: 4,
        observedWinRate: 0.25,
        missingOutcomeBounds: { lower: 0.1, upper: 0.7 },
        unit: 'planned-slots',
      });
      expect(coverage?.scenarios).toHaveLength(1);
      // Scenario and seat coverages sum to the totals.
      const scenario = coverage?.scenarios[0];
      expect(scenario?.coverage.planned).toBe(10);
      expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.planned, 0)).toBe(10);
      expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.naturalCompletions, 0)).toBe(
        4,
      );
      const human = await run(dbPath, ['gauntlet', 'evidence', focalId]);
      expect(human.out).toContain('opponent-seat exposures');
      expect(human.out).toContain('16 exposures');
      expect(human.out).toContain('of 4 natural of 10 planned');
      expect(human.out).toContain('bounds 10.0%–70.0% (sensitivity, not confidence)');
      expect(human.out).toContain('absent rows 0 · missing natural outcomes 6');
      expect(human.out).toContain('NOTE: timeouts combine adapter-watchdog and engine-clock');
    });

    it('finds target experiments hidden behind 51 unrelated higher-priority experiments', async () => {
      // VAL-ACC-008: deck scoping happens before the global pagination
      // limit, paused/canceled work stays visible, and ordering is
      // deterministic under tied priorities and reversed insertion.
      const { dbPath, opponentIds } = await seedAccountingFixture('mfc-cli-scoped-');
      const targetDeckId = opponentIds[1];
      if (targetDeckId === undefined) throw new Error('fixture decks missing');
      const handle = openDatabase(dbPath);
      try {
        const insertExperiment = (id: string, status: string): void => {
          handle.db
            .insert(gauntletExperiments)
            .values({
              id,
              packId: 'pack-accounting',
              packDigest: 'a'.repeat(64),
              focalDeckId: targetDeckId,
              focalRevisionId: null,
              focalFunctionalHash: 'd'.repeat(64),
              engineBuild: 'test-engine',
              engineHome: '/fake',
              seatPolicy: SEAT_POLICY,
              timeLimitPerGameMs: 120_000,
              rulesProfileJson: '{}',
              adapterVersion: '1',
              pilotProfile: 'default',
              pilotMc: 'off',
              experimentKey: `key-${id}`,
              targetGamesPerArchetype: 10,
              priority: 0,
              status,
              // Tied priority and timestamp: only a deterministic id
              // tiebreak gives a stable order regardless of insertion.
              createdAt: NOW,
              updatedAt: NOW,
            })
            .run();
        };
        // Larger id first: reversed insertion must not change the order.
        insertExperiment('cli-target-b', 'canceled');
        insertExperiment('cli-target-a', 'paused');
        for (let index = 0; index < 51; index++) {
          handle.db
            .insert(gauntletExperiments)
            .values({
              id: `cli-unrelated-${String(index).padStart(2, '0')}`,
              packId: 'pack-accounting',
              packDigest: 'a'.repeat(64),
              focalDeckId: null,
              focalRevisionId: null,
              focalFunctionalHash: 'd'.repeat(64),
              engineBuild: 'test-engine',
              engineHome: '/fake',
              seatPolicy: SEAT_POLICY,
              timeLimitPerGameMs: 120_000,
              rulesProfileJson: '{}',
              adapterVersion: '1',
              pilotProfile: 'default',
              pilotMc: 'off',
              experimentKey: `key-unrelated-${String(index).padStart(2, '0')}`,
              targetGamesPerArchetype: 10,
              priority: 500 + index,
              status: 'active',
              createdAt: NOW,
              updatedAt: NOW,
            })
            .run();
        }
        // Materialize the canceled experiment's planned work: all ten
        // slots are pending rows. The paused experiment gets no rows at
        // all: its planned slots stay absent rows.
        const targets = handle.db.select().from(gauntletExperiments).all();
        const paused = targets.find((row) => row.id === 'cli-target-a');
        const canceled = targets.find((row) => row.id === 'cli-target-b');
        if (paused === undefined || canceled === undefined) throw new Error('targets missing');
        ensureExperimentSlots(
          handle.db,
          canceled,
          listBenchmarkScenarios(handle.db, 'pack-accounting'),
          NOW,
        );
      } finally {
        closeDatabase(handle);
      }
      const json = await run(dbPath, ['gauntlet', 'evidence', targetDeckId, '--json']);
      expect(json.exitCode).toBe(0);
      expect(json.err).toBe('');
      const report = gauntletEvidenceReportSchema.parse(JSON.parse(json.out));
      // Both target experiments are present, deterministically ordered,
      // with their own correct work; unrelated experiments are excluded.
      expect(report.experiments.map((experiment) => experiment.experimentId)).toEqual([
        'cli-target-a',
        'cli-target-b',
      ]);
      expect(report.experiments.map((experiment) => experiment.status)).toEqual([
        'paused',
        'canceled',
      ]);
      const pausedCoverage = report.experiments[0]?.coverage?.totals;
      // Zero materialized rows: everything is absent rows, not zeros of a
      // manufactured denominator; the bounds still span the allocation.
      expect(pausedCoverage).toMatchObject({
        planned: 10,
        absentRows: 10,
        missingOutcomes: 10,
        pending: 0,
        naturalCompletions: 0,
        observedWinRate: null,
        missingOutcomeBounds: { lower: 0, upper: 1 },
      });
      const canceledCoverage = report.experiments[1]?.coverage?.totals;
      // Pending-only work: null observed rate, full sensitivity bounds.
      expect(canceledCoverage).toMatchObject({
        planned: 10,
        pending: 10,
        absentRows: 0,
        naturalCompletions: 0,
        observedWinRate: null,
        missingOutcomeBounds: { lower: 0, upper: 1 },
      });
      // Direct status resolves either target id without any list.
      for (const targetId of ['cli-target-a', 'cli-target-b']) {
        const statusJson = await run(dbPath, ['gauntlet', 'status', targetId, '--json']);
        expect(statusJson.exitCode).toBe(0);
        const statusReport = gauntletStatusDetailReportSchema.parse(JSON.parse(statusJson.out));
        expect(statusReport.experimentId).toBe(targetId);
      }
    });

    it('cold unflagged reads derive legacy labels without writing anything', async () => {
      // VAL-ACC-007 + read-open boundary: report commands open read-only,
      // so pre-remediation rows the one-time flagger has not reached yet
      // must classify correctly via pure derivation while every source row
      // stays byte-identical. Seeding inserts its legacy rows after the
      // seeding open, so this fixture starts cold/unflagged — no backfill
      // ran first, which a steady-state (post-backfill) test cannot prove.
      const { dbPath, focalId, experimentId } = await seedAccountingFixture('mfc-cli-readonly-');
      // migrate:false skips the flagger so the snapshot itself never
      // rewrites the rows it reads.
      const handle = openDatabase(dbPath, { migrate: false });
      const snapshot = (): string => {
        const tables = [
          'gauntlet_trials',
          'gauntlet_runs',
          'gauntlet_experiment_slots',
          'gauntlet_experiments',
          'gauntlet_batch_leases',
        ];
        return JSON.stringify(
          tables.map((table) => ({
            table,
            rows: handle.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
          })),
        );
      };
      try {
        const before = snapshot();
        // Cold: the legacy run's class is null and its trials carry no
        // derived flags (only the seeder's explicitly flagged suspect
        // trial has one) — no backfill persisted anything yet.
        expect(before).not.toContain('"evidence_class":"historical_pilot"');
        expect(before).toContain('legacy_pilot,suspect_engine_clock');
        const evidence = await run(dbPath, ['gauntlet', 'evidence', focalId, '--json']);
        expect(evidence.exitCode).toBe(0);
        const evidenceReport = gauntletEvidenceReportSchema.parse(JSON.parse(evidence.out));
        // Derived labels match what the sweep would persist: the whole
        // legacy run reports as its historical_pilot partition.
        const historical = evidenceReport.tallies.find(
          (tally) => tally.evidenceClass === 'historical_pilot',
        );
        expect(historical).toMatchObject({ games: 4, timeouts: 1, errors: 2 });
        const status = await run(dbPath, ['gauntlet', 'status', experimentId]);
        expect(status.exitCode).toBe(0);
        const standings = await run(dbPath, ['gauntlet', 'standings', '--json']);
        expect(standings.exitCode).toBe(0);
        const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
        // Effective derivation drives the counters without persisting.
        expect(standingsReport.legacyTrials).toBe(4);
        expect(standingsReport.suspectTrials).toBe(1);
        expect(snapshot()).toBe(before);
      } finally {
        closeDatabase(handle);
      }
    });

    it('already-flagged steady-state reads stay byte-identical too', async () => {
      const { dbPath, focalId, experimentId } = await seedAccountingFixture('mfc-cli-readonly-2-');
      const handle = openDatabase(dbPath, { migrate: false });
      const snapshot = (): string => {
        const tables = [
          'gauntlet_trials',
          'gauntlet_runs',
          'gauntlet_experiment_slots',
          'gauntlet_experiments',
          'gauntlet_batch_leases',
        ];
        return JSON.stringify(
          tables.map((table) => ({
            table,
            rows: handle.sqlite.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
          })),
        );
      };
      try {
        // Pre-apply the documented legacy classification (idempotent
        // flagging): the steady state the sweep has already reached.
        handle.sqlite
          .prepare(
            "UPDATE gauntlet_trials SET quality_flags = 'legacy_pilot' WHERE quality_flags IS NULL AND schedule_version IS NULL",
          )
          .run();
        handle.sqlite
          .prepare(
            "UPDATE gauntlet_runs SET evidence_class = 'historical_pilot' WHERE evidence_class IS NULL AND experiment_key IS NULL",
          )
          .run();
        const before = snapshot();
        expect(before).toContain('"evidence_class":"historical_pilot"');
        const evidence = await run(dbPath, ['gauntlet', 'evidence', focalId]);
        expect(evidence.exitCode).toBe(0);
        const status = await run(dbPath, ['gauntlet', 'status', experimentId]);
        expect(status.exitCode).toBe(0);
        const standings = await run(dbPath, ['gauntlet', 'standings']);
        expect(standings.exitCode).toBe(0);
        expect(snapshot()).toBe(before);
      } finally {
        closeDatabase(handle);
      }
    });

    it('surfaces tested-versus-current revisions and cosmetic fencing', async () => {
      const { dbPath, focalId } = await seedAccountingFixture('mfc-cli-revisions-');
      const handle = openDatabase(dbPath);
      try {
        const focal = listDecks(handle.db).find((deck) => deck.id === focalId);
        if (focal?.currentRevisionId === undefined || focal.currentRevisionId === null) {
          throw new Error('fixture deck missing its current revision');
        }
        // An older exact revision with the SAME functional hash: a
        // cosmetic revision change. Its evidence must stay its own tested
        // partition, labeled by the tested revision, never current cards.
        handle.db
          .insert(deckRevisions)
          .values({
            id: 'rev-older',
            deckId: focalId,
            contentHash: 'content-older',
            functionalHash: 'b'.repeat(64),
            printingHash: 'printing-older',
            sourceUpdatedAt: null,
            observedAt: NOW,
            normalizationVersion: 'test-v1',
            rawRef: null,
            completeness: 'complete',
          })
          .run();
        const legacyRun = insertGauntletRun(handle.db, {
          packId: 'pack-accounting',
          focalDeckId: focalId,
          focalRevisionId: 'rev-older',
          focalFunctionalHash: 'b'.repeat(64),
          requestedGamesPerArchetype: 4,
          configDigest: 'older-digest',
          engineBuild: 'test-engine',
          engineHome: '/fake',
          rulesProfile: {},
          seatPolicy: 'balanced-24-v1',
          timeLimitPerGameMs: 120_000,
          startedAt: NOW,
        });
        insertGauntletTrial(handle.db, {
          runId: legacyRun.id,
          scenarioId: 'pack-accounting:mixed',
          trialIndex: 0,
          seats: [
            { seat: 1, deckId: focalId, revisionId: 'rev-older', functionalHash: 'b'.repeat(64) },
            { seat: 2, deckId: 'opp-x', revisionId: 'rev-opp-x', functionalHash: 'c'.repeat(64) },
            { seat: 3, deckId: 'opp-y', revisionId: 'rev-opp-y', functionalHash: 'c'.repeat(64) },
            { seat: 4, deckId: 'opp-z', revisionId: 'rev-opp-z', functionalHash: 'c'.repeat(64) },
          ],
          outcome: 'win',
          focalOutcome: null,
          winnerSeat: 1,
          turns: 12,
          durationMs: 30_000,
          qualityFlags: 'legacy_pilot',
          startedAt: NOW,
          finishedAt: NOW,
          message: null,
        });
      } finally {
        closeDatabase(handle);
      }
      const json = await run(dbPath, ['gauntlet', 'evidence', focalId, '--json']);
      expect(json.exitCode).toBe(0);
      const report = gauntletEvidenceReportSchema.parse(JSON.parse(json.out));
      // Three tested partitions: certified slots, the fixture's legacy
      // trials, and the older cosmetic revision's trial.
      expect(report.tallies).toHaveLength(3);
      const older = report.tallies.find((tally) => tally.focalRevisionId === 'rev-older');
      expect(older).toMatchObject({
        games: 1,
        wins: 1,
        focalFunctionalHash: 'b'.repeat(64),
      });
      expect(report.warnings.some((warning) => warning.includes('rev-old'))).toBe(true);
      expect(
        report.warnings.some((warning) =>
          warning.includes('differ by exact revision (cosmetic revision change)'),
        ),
      ).toBe(true);
      expect(
        report.warnings.some((warning) =>
          warning.includes('labeled by the revision that was actually tested'),
        ),
      ).toBe(true);
    });

    it('reports focal-perspective progress and rejects unknown selectors', async () => {
      const { dbPath, experimentId } = await seedAccountingFixture('mfc-cli-status-');
      const json = await run(dbPath, ['gauntlet', 'status', experimentId, '--json']);
      expect(json.exitCode).toBe(0);
      expect(json.err).toBe('');
      const report = gauntletStatusDetailReportSchema.parse(JSON.parse(json.out));
      // Two global wins by other seats are focal losses; the raw loss, the
      // recorded error and the unprovable row stay errors.
      expect(report.outcomes).toEqual({ wins: 1, losses: 2, draws: 1, timeouts: 1, errors: 3 });
      expect(report.slots).toEqual({
        total: 10,
        pending: 2,
        leased: 0,
        resolved: 8,
        failed: 0,
      });
      // The plan is verified against the registered pack: the scenario
      // count is persisted metadata, never rounded materialized rows, and
      // the shared coverage reconciles with the status outcomes.
      expect(report.scenarios).toBe(1);
      expect(report.coverage?.totals).toMatchObject({
        planned: 10,
        wins: 1,
        losses: 2,
        draws: 1,
        timeouts: 1,
        errors: 3,
        pending: 2,
        absentRows: 0,
        naturalCompletions: 4,
        observedWinRate: 0.25,
        missingOutcomeBounds: { lower: 0.1, upper: 0.7 },
      });
      expect(report.warnings).toEqual([]);
      const human = await run(dbPath, ['gauntlet', 'status', experimentId]);
      expect(human.out).toContain('outcomes (focal perspective): 1W/2L/1D');
      expect(human.out).toContain('2 pending');

      const listJson = await run(dbPath, ['gauntlet', 'status', '--json']);
      expect(listJson.exitCode).toBe(0);
      const listReport = gauntletStatusListReportSchema.parse(JSON.parse(listJson.out));
      expect(listReport.experiments).toHaveLength(1);
      expect(listReport.experiments[0]).toMatchObject({
        resolved: 8,
        pending: 2,
        failed: 0,
      });

      const unknownExperiment = await run(dbPath, ['gauntlet', 'status', 'no-such-experiment']);
      expect(unknownExperiment.exitCode).toBe(2);
      expect(unknownExperiment.err).toContain('experiment not found');
      expect(unknownExperiment.out).toBe('');

      const unknownDeck = await run(dbPath, ['gauntlet', 'evidence', 'no-such-deck', '--json']);
      expect(unknownDeck.exitCode).toBe(2);
      expect(unknownDeck.out).toBe('');
    });

    it('keeps empty and pending-only archives schema-valid and quiet', async () => {
      const dir = makeTempDir('mfc-cli-empty-');
      const dbPath = path.join(dir, 'library.sqlite');
      await run(dbPath, ['import', '--manifest', path.join(FIXTURE_DIR, 'manifest.json')]);
      const standings = await run(dbPath, ['gauntlet', 'standings', '--json']);
      expect(standings.exitCode).toBe(0);
      const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
      expect(standingsReport.standings).toEqual([]);
      expect(standingsReport.legacyTrials).toBe(0);
      expect(standingsReport.certifiedTrials).toBe(0);
      expect(standingsReport.suspectTrials).toBe(0);
      const standingsHuman = await run(dbPath, ['gauntlet', 'standings']);
      expect(standingsHuman.out).toContain('Decks with recorded evidence: 0');

      const statusList = await run(dbPath, ['gauntlet', 'status', '--json']);
      expect(statusList.exitCode).toBe(0);
      const listReport = gauntletStatusListReportSchema.parse(JSON.parse(statusList.out));
      expect(listReport.experiments).toEqual([]);

      // A pending-only experiment has no outcomes at all — never invented
      // wins or losses.
      const handle = openDatabase(dbPath);
      let pendingExperimentId: string;
      try {
        const allDecks = listDecks(handle.db);
        const focal = allDecks.find((deck) => deck.externalId === 'sunfall-vanguard');
        const ember = allDecks.find((deck) => deck.externalId === 'ember-brew');
        if (!focal?.currentRevisionId || !ember) throw new Error('fixture decks missing');
        registerBenchmarkPack(handle.db, {
          id: 'pack-pending',
          digest: 'd'.repeat(64),
          name: 'Pending pack',
          seatPolicy: SEAT_POLICY,
          createdAt: NOW,
          scenarios: [
            {
              slug: 'quiet',
              archetype: 'control',
              opponentDeckIds: [ember.id, ember.id, ember.id],
              opponents: [ember, ember, ember].map((deck) => ({
                deckId: deck.id,
                revisionId: deck.currentRevisionId ?? 'rev',
                functionalHash: 'e'.repeat(64),
              })),
            },
          ],
        });
        const { experiment } = findOrCreateExperiment(handle.db, {
          packId: 'pack-pending',
          packDigest: 'd'.repeat(64),
          seatPolicy: SEAT_POLICY,
          focalDeckId: focal.id,
          focalRevisionId: focal.currentRevisionId,
          focalFunctionalHash: 'b'.repeat(64),
          engineBuild: 'test-engine',
          engineHome: '/fake',
          adapterVersion: '1',
          rulesProfile: {},
          timeLimitPerGameMs: 120_000,
          pilotProfile: 'default',
          pilotMc: 'off',
          collectionMode: 'exploratory',
          now: NOW,
          experimentKey: 'pending-key',
          targetGamesPerArchetype: 4,
        });
        ensureExperimentSlots(
          handle.db,
          experiment,
          listBenchmarkScenarios(handle.db, 'pack-pending'),
          NOW,
        );
        pendingExperimentId = experiment.id;
      } finally {
        closeDatabase(handle);
      }
      const pendingStatus = await run(dbPath, [
        'gauntlet',
        'status',
        pendingExperimentId,
        '--json',
      ]);
      expect(pendingStatus.exitCode).toBe(0);
      const pendingReport = gauntletStatusDetailReportSchema.parse(JSON.parse(pendingStatus.out));
      expect(pendingReport.slots).toEqual({
        total: 4,
        pending: 4,
        leased: 0,
        resolved: 0,
        failed: 0,
      });
      expect(pendingReport.outcomes).toEqual({
        wins: 0,
        losses: 0,
        draws: 0,
        timeouts: 0,
        errors: 0,
      });
      const evidenceHuman = await run(dbPath, ['gauntlet', 'evidence', 'sunfall-vanguard']);
      expect(evidenceHuman.exitCode).toBe(0);
      // No played games yet: no tally line appears, and the pending-only
      // coverage shows zero natural completions with a null observed rate
      // and full bounds — never an invented win or loss.
      expect(evidenceHuman.out).not.toContain('of natural —');
      expect(evidenceHuman.out).toContain('0 resolved, 4 pending');
      expect(evidenceHuman.out).toContain(
        'coverage: 0W/0L/0D of 0 natural of 4 planned — n/a observed',
      );
      expect(evidenceHuman.out).toContain('absent rows 0 · missing natural outcomes 4');
    });
  });
});
