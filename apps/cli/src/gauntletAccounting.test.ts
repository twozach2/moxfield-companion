import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gauntletCompareReportSchema,
  gauntletEvidenceReportSchema,
  gauntletStandingsReportSchema,
  gauntletStatusDetailReportSchema,
  gauntletStatusListReportSchema,
  gauntletQueueControlReportSchema,
} from '@moxfield-companion/contracts';
import {
  claimNextBatch,
  closeDatabase,
  completeBatch,
  ensureExperimentSlots,
  findOrCreateExperiment,
  gauntletExperiments,
  insertGauntletRun,
  insertGauntletTrial,
  listBenchmarkScenarios,
  listDecks,
  openDatabase,
  registerBenchmarkPack,
  setExperimentTarget,
} from '@moxfield-companion/storage';
import type { DatabaseHandle, GauntletExperimentSlotRow } from '@moxfield-companion/storage';
import { resetOutputWriters } from './io.js';
import { cleanTempDirs, makeTempDir, runCli, stubHermeticGateDefaults } from './testSupport.js';

const FIXTURE_DIR = path.resolve(import.meta.dirname, '../../../fixtures/synthetic');
const SEAT_POLICY = 'trial-balanced-24-v2';
const NOW = '2026-01-01T00:00:00.000Z';
const PACK_ID = 'pack-fixture-a';
const DIGEST = 'a'.repeat(64);

beforeEach(() => {
  stubHermeticGateDefaults();
});

afterEach(() => {
  resetOutputWriters();
  vi.useRealTimers();
  process.exitCode = 0;
  vi.unstubAllEnvs();
  cleanTempDirs();
});

interface FixtureA {
  dbPath: string;
  focalId: string;
  emberId: string;
  tideId: string;
  baselineId: string;
  candidateId: string;
}

type SlotResult = Parameters<typeof completeBatch>[1]['results'][number];

/**
 * Settles one claimed slot through the real lease path. The settled
 * shapes are exactly fixture A's six resolved classes: two focal wins,
 * one derived focal loss, one natural draw, one watchdog timeout and one
 * engine-crash recorded error.
 */
function settleSlot(
  handle: DatabaseHandle,
  leaseId: string,
  slot: GauntletExperimentSlotRow,
  kind: 'win' | 'loss' | 'draw' | 'timeout' | 'error',
): void {
  const result: SlotResult =
    kind === 'win'
      ? {
          slotId: slot.id,
          outcome: 'win',
          focalOutcome: 'win',
          winnerSeat: slot.focalSeat,
          turns: 10,
          durationMs: 1000,
          endReason: 'natural',
          message: null,
        }
      : kind === 'loss'
        ? {
            slotId: slot.id,
            outcome: 'win',
            focalOutcome: 'loss',
            winnerSeat: (slot.focalSeat % 4) + 1,
            turns: 10,
            durationMs: 1000,
            endReason: 'natural',
            message: null,
          }
        : kind === 'draw'
          ? {
              slotId: slot.id,
              outcome: 'draw',
              focalOutcome: 'draw',
              winnerSeat: null,
              turns: 10,
              durationMs: 1000,
              endReason: 'natural',
              message: null,
            }
          : kind === 'timeout'
            ? {
                slotId: slot.id,
                outcome: 'timeout',
                focalOutcome: 'timeout',
                winnerSeat: null,
                turns: null,
                durationMs: 1000,
                endReason: 'adapter_watchdog',
                message: null,
              }
            : {
                // Raw global `loss` is the recorded-error class under the
                // existing ledger semantics; the crash end reason keeps it
                // out of natural completions.
                slotId: slot.id,
                outcome: 'loss',
                focalOutcome: 'loss',
                winnerSeat: null,
                turns: null,
                durationMs: 1000,
                endReason: 'engine_crash',
                message: null,
              };
  expect(
    completeBatch(handle.db, { leaseId, now: NOW, results: [result], interruptionReason: null })
      .recorded,
  ).toBe(1);
}

/**
 * The contract's exact persisted Fixture A (VAL-ACC-005/009): one
 * experiment per arm over one registered scenario, 24 planned slots —
 * 2W/1L/1D/1T/1E/1failed/16pending/1leased. Settled slots and the failed
 * retry go through the real claim/settle path (each 24-cycle permutation
 * is its own lease group, so one slot per lease); one slot is left under
 * an open lease. A cold legacy benchmark trial (near-cap recorded win,
 * unflagged) gives the reports a historical partition to derive.
 */
async function seedFixtureA(prefix: string): Promise<FixtureA> {
  const dir = makeTempDir(prefix);
  const dbPath = path.join(dir, 'library.sqlite');
  const imported = await runCli(dbPath, [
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
    registerBenchmarkPack(handle.db, {
      id: PACK_ID,
      digest: DIGEST,
      name: 'Fixture A pack',
      seatPolicy: SEAT_POLICY,
      createdAt: NOW,
      scenarios: [
        {
          slug: 'fixture-a',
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
    const scenarios = listBenchmarkScenarios(handle.db, PACK_ID);

    // The candidate arm is created only after the baseline arm is fully
    // seeded: claims prefer the experiment with the fewest resolved slots,
    // so an active second arm would steal every lease mid-seeding.
    const seedArm = (
      pilotProfile: string,
      experimentKey: string,
      kinds: ReadonlyArray<'win' | 'loss' | 'draw' | 'timeout' | 'error'>,
    ): string => {
      const { experiment } = findOrCreateExperiment(handle.db, {
        packId: PACK_ID,
        packDigest: DIGEST,
        seatPolicy: SEAT_POLICY,
        focalDeckId: focal.id,
        focalRevisionId: focal.currentRevisionId,
        focalFunctionalHash: 'b'.repeat(64),
        engineBuild: 'test-engine',
        engineHome: '/fake',
        adapterVersion: '1',
        rulesProfile: {},
        timeLimitPerGameMs: 120_000,
        pilotProfile,
        pilotMc: 'off',
        collectionMode: 'exploratory',
        now: NOW,
        experimentKey,
        targetGamesPerArchetype: 24,
      });
      ensureExperimentSlots(handle.db, experiment, scenarios, NOW);
      const claim = (): { leaseId: string; slot: GauntletExperimentSlotRow } => {
        const claimed = claimNextBatch(handle.db, {
          workerId: 'fixture-seeder',
          batchSize: 1,
          leaseTtlMs: 60_000,
          now: NOW,
          pilotProfile,
          pilotMc: 'off',
        });
        if (claimed === null || claimed.slots.length !== 1 || claimed.slots[0] === undefined) {
          throw new Error('expected exactly one claimed slot per lease group');
        }
        return { leaseId: claimed.lease.id, slot: claimed.slots[0] };
      };
      // Six settled slots through the real lease path (fixture A: 2W/1L/
      // 1D/1T/1E; the candidate arm swaps its loss for a third win).
      for (const kind of kinds) {
        const claimed = claim();
        settleSlot(handle, claimed.leaseId, claimed.slot, kind);
      }
      // One failed slot: exhaust the real retry budget with result-less
      // completions (no outcome, no extra played game).
      for (let attempt = 0; attempt < 5; attempt++) {
        const claimed = claim();
        const outcome = completeBatch(handle.db, {
          leaseId: claimed.leaseId,
          now: NOW,
          results: [],
          interruptionReason: 'seeded retry-budget exhaustion',
        });
        expect(outcome.recorded).toBe(0);
      }
      // One leased slot: claim and leave the lease open.
      claim();
      return experiment.id;
    };

    const baselineId = seedArm('default', 'fixture-a-baseline', [
      'win',
      'win',
      'loss',
      'draw',
      'timeout',
      'error',
    ]);
    const candidateId = seedArm('candidate', 'fixture-a-candidate', [
      'win',
      'win',
      'win',
      'draw',
      'timeout',
      'error',
    ]);

    // Cold historical benchmark trial: legacy era (no schedule version,
    // unflagged) whose near-cap recorded "win" derives the suspect
    // engine-clock flag at read time and never enters experiment progress.
    const legacyRun = insertGauntletRun(handle.db, {
      packId: PACK_ID,
      focalDeckId: focal.id,
      focalRevisionId: focal.currentRevisionId,
      focalFunctionalHash: 'b'.repeat(64),
      requestedGamesPerArchetype: 1,
      configDigest: 'legacy-digest',
      engineBuild: 'legacy-engine',
      engineHome: '/fake',
      rulesProfile: {},
      seatPolicy: 'balanced-24-v1',
      timeLimitPerGameMs: 120_000,
      startedAt: NOW,
    });
    insertGauntletTrial(handle.db, {
      runId: legacyRun.id,
      scenarioId: `${PACK_ID}:fixture-a`,
      trialIndex: 0,
      seats: [focal, ember, tide, ember].map((deck, index) => ({
        seat: index + 1,
        deckId: deck.id,
        revisionId: deck.currentRevisionId ?? 'rev',
        functionalHash: 'c'.repeat(64),
      })),
      outcome: 'win',
      focalOutcome: null,
      winnerSeat: 3,
      turns: 12,
      durationMs: 120_100,
      startedAt: NOW,
      finishedAt: NOW,
      message: 'Ai(1)-focal has won!',
    });
    return {
      dbPath,
      focalId: focal.id,
      emberId: ember.id,
      tideId: tide.id,
      baselineId,
      candidateId,
    };
  } finally {
    closeDatabase(handle);
  }
}

/** Ledger-row snapshot for byte-identical read assertions. */
function snapshotRows(dbPath: string): string {
  const handle = openDatabase(dbPath, { migrate: false });
  try {
    const tables = [
      'gauntlet_trials',
      'gauntlet_runs',
      'gauntlet_experiment_slots',
      'gauntlet_experiments',
      'gauntlet_batch_leases',
      '__drizzle_migrations',
    ];
    return JSON.stringify(
      tables.map((table) => ({
        table,
        rows: handle.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
      })),
    );
  } finally {
    closeDatabase(handle);
  }
}

describe('persisted contract Fixture A (N=24)', () => {
  it('reconciles status, evidence, standings and pilot compare (VAL-ACC-005/009)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-');
    const status = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      fixture.baselineId,
      '--json',
    ]);
    expect(status.exitCode).toBe(0);
    expect(status.err).toBe('');
    const statusReport = gauntletStatusDetailReportSchema.parse(JSON.parse(status.out));
    expect(statusReport).toMatchObject({
      schemaVersion: 5,
      league: 'reference',
      throughputWindowMinutes: 60,
    });
    expect(statusReport.scenarios).toBe(1);
    expect(statusReport.warnings).toEqual([]);
    expect(statusReport.slots).toEqual({
      total: 24,
      pending: 16,
      leased: 1,
      resolved: 6,
      failed: 1,
    });
    expect(statusReport.coverage?.totals).toEqual({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 16,
      leased: 1,
      absentRows: 0,
      missingOutcomes: 20,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
      unit: 'planned-slots',
    });
    expect(statusReport.outcomes).toEqual({ wins: 2, losses: 1, draws: 1, timeouts: 1, errors: 1 });
    const human = await runCli(fixture.dbPath, ['gauntlet', 'status', fixture.baselineId]);
    expect(human.out).toContain(
      'planned allocation: 24 planned slots over 1 registered scenario(s)',
    );
    expect(human.out).toContain('bounds 8.3%–91.7% (sensitivity, not confidence)');
    expect(human.out).toContain('materialized ledger rows: 24');
    expect(human.out).toContain('outcomes (focal perspective): 2W/1L/1D');

    // Candidate arm: 3W/0L/1D — rate 0.75, bounds [3/24, 23/24].
    const candidateStatus = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      fixture.candidateId,
      '--json',
    ]);
    expect(candidateStatus.exitCode).toBe(0);
    const candidateReport = gauntletStatusDetailReportSchema.parse(JSON.parse(candidateStatus.out));
    expect(candidateReport.coverage?.totals).toMatchObject({
      planned: 24,
      wins: 3,
      losses: 0,
      draws: 1,
      naturalCompletions: 4,
      observedWinRate: 0.75,
      missingOutcomeBounds: { lower: 3 / 24, upper: 23 / 24 },
    });

    // Pilot compare over the selected 24-slot prefix.
    const compare = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      fixture.baselineId,
      fixture.candidateId,
      '--games',
      '24',
      '--json',
    ]);
    expect(compare.exitCode).toBe(0);
    const compareReport = gauntletCompareReportSchema.parse(JSON.parse(compare.out));
    expect(compareReport.baseline.coverage).toMatchObject({
      planned: 24,
      wins: 2,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    expect(compareReport.candidate.coverage).toMatchObject({
      planned: 24,
      wins: 3,
      naturalCompletions: 4,
      observedWinRate: 0.75,
      missingOutcomeBounds: { lower: 3 / 24, upper: 23 / 24 },
    });
    expect(compareReport.observedWinRateDelta).toBe(0.25);
    expect(compareReport.conditionalOnCompletion).toBe(true);
    const selectedCompare = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      '--deck',
      'sunfall-vanguard',
      '--revision',
      'current',
      '--baseline-pilot',
      'default',
      '--candidate-pilot',
      'candidate',
      '--pack',
      PACK_ID,
      '--games',
      '24',
      '--json',
    ]);
    expect(selectedCompare).toEqual(compare);

    // Evidence: the certified tally and the experiment coverage match the
    // status numbers exactly; the legacy trial stays in its own partition.
    const evidence = await runCli(fixture.dbPath, [
      'gauntlet',
      'evidence',
      fixture.focalId,
      '--json',
    ]);
    expect(evidence.exitCode).toBe(0);
    const evidenceReport = gauntletEvidenceReportSchema.parse(JSON.parse(evidence.out));
    const certified = evidenceReport.tallies.find((tally) => tally.evidenceClass === 'certified');
    expect(certified).toMatchObject({
      games: 6,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      unit: 'focal-trials',
    });
    // The suspect clock "win" is censoring in the historical partition.
    const historical = evidenceReport.tallies.find(
      (tally) => tally.evidenceClass === 'historical_pilot',
    );
    expect(historical).toMatchObject({
      games: 1,
      wins: 0,
      losses: 0,
      draws: 0,
      timeouts: 1,
      errors: 0,
      engineBuild: 'legacy-engine',
    });
    expect(evidenceReport.experiments).toHaveLength(2);
    const baselineEvidence = evidenceReport.experiments.find(
      (experiment) => experiment.experimentId === fixture.baselineId,
    );
    expect(baselineEvidence?.coverage?.totals).toEqual(statusReport.coverage?.totals);
    const candidateEvidence = evidenceReport.experiments.find(
      (experiment) => experiment.experimentId === fixture.candidateId,
    );
    expect(candidateEvidence?.coverage?.totals).toEqual(candidateReport.coverage?.totals);
    const evidenceHuman = await runCli(fixture.dbPath, ['gauntlet', 'evidence', fixture.focalId]);
    expect(evidenceHuman.out).toContain('of 4 natural of 24 planned');
    expect(evidenceHuman.out).toContain('bounds 8.3%–91.7% (sensitivity, not confidence)');

    // Standings: same cohort partitioning as evidence, with opponent rows
    // labeled by the producing focal cohort and the derived suspect count.
    const standings = await runCli(fixture.dbPath, ['gauntlet', 'standings', '--json']);
    expect(standings.exitCode).toBe(0);
    const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
    expect(standingsReport.league).toBe('reference');
    const selected = await runCli(fixture.dbPath, [
      'gauntlet',
      'standings',
      '--pack',
      PACK_ID,
      '--pilot',
      'candidate',
      '--revision',
      evidenceReport.currentRevisionId!,
      '--mode',
      'exploratory',
      '--sort',
      'sample',
      '--json',
    ]);
    expect(selected.exitCode, selected.err).toBe(0);
    const filteredStandings = gauntletStandingsReportSchema.parse(JSON.parse(selected.out));
    expect(filteredStandings).toMatchObject({
      schemaVersion: 4,
      legacyTrials: 0,
      certifiedTrials: 6,
      suspectTrials: 0,
    });
    expect(
      filteredStandings.standings.map(({ collectionMode, pilotProfile }) => [
        collectionMode,
        pilotProfile,
      ]),
    ).toEqual(Array.from({ length: 3 }, () => ['exploratory', 'candidate']));
    expect(
      filteredStandings.standings.find((row) => row.deckId === fixture.focalId)?.focal,
    ).toMatchObject({ wins: 3, losses: 0, draws: 1 });
    const empty = await runCli(fixture.dbPath, [
      'gauntlet',
      'standings',
      '--revision',
      evidenceReport.currentRevisionId!.slice(0, 8),
    ]);
    expect(empty.out).toContain('No recorded evidence matches the selection.');
    expect(
      gauntletStandingsReportSchema.safeParse({ ...standingsReport, league: 'competitive' })
        .success,
    ).toBe(false);
    expect(standingsReport.legacyTrials).toBe(1);
    expect(standingsReport.certifiedTrials).toBe(12);
    expect(standingsReport.suspectTrials).toBe(1);
    const focalRows = standingsReport.standings.filter((row) => row.deckId === fixture.focalId);
    // One row per producing cohort, never pooled: the two arms differ by
    // pilot era and the legacy trial by engine build.
    expect(focalRows).toHaveLength(3);
    const certifiedStandings = focalRows.filter((row) => row.evidenceClass === 'certified');
    expect(certifiedStandings).toHaveLength(2);
    const focalByArm = new Map(certifiedStandings.map((row) => [row.pilotProfile, row.focal]));
    // Baseline arm: 2W/1L/1D/1T/1E; candidate arm: 3W/0L/1D/1T/1E — one
    // row each, never pooled across the pilot-era difference.
    expect(focalByArm.get('default')).toEqual({
      games: 6,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
    });
    expect(focalByArm.get('candidate')).toEqual({
      games: 6,
      wins: 3,
      losses: 0,
      draws: 1,
      timeouts: 1,
      errors: 1,
    });
    for (const row of certifiedStandings) {
      expect(row.provenancePerspective).toBe('producing-focal-cohort');
    }
    expect(new Set(certifiedStandings.map((row) => row.pilotProfile))).toEqual(
      new Set(['default', 'candidate']),
    );
    const historicalStanding = focalRows.find((row) => row.evidenceClass === 'historical_pilot');
    expect(historicalStanding?.focal).toMatchObject({ games: 1, wins: 0, timeouts: 1 });
    // Opponent rows carry the producing focal cohort's tested revision and
    // runtime, never the opponent deck's own identity.
    const emberCertified = standingsReport.standings.find(
      (row) => row.deckId === fixture.emberId && row.evidenceClass === 'certified',
    );
    expect(emberCertified?.provenancePerspective).toBe('producing-focal-cohort');
    expect(emberCertified?.focalRevisionId).toBe(evidenceReport.currentRevisionId);
    expect(emberCertified?.engineBuild).toBe('test-engine');
    expect(emberCertified?.pilotProfile).toBe('default');

    // The cold near-cap historical "win" (winner seat 3, 120100 ms) is
    // effective suspect_engine_clock censoring: it creates no natural
    // opponent counters, so no historical row exists for the decks that
    // rode in that pod — the legacy trial was their only appearance there.
    // Its three opponent seats (ember twice, tide once) are never credited.
    const historicalRows = standingsReport.standings.filter(
      (row) => row.evidenceClass === 'historical_pilot',
    );
    expect(historicalRows.map((row) => row.deckId)).toEqual([fixture.focalId]);
    expect(historicalRows[0]?.focal).toMatchObject({ games: 1, wins: 0, timeouts: 1 });

    // Certified natural appearances: each natural certified slot exposes
    // every occupied opponent seat once — ember twice per pod (repeated
    // seat), tide once — while the watchdog timeout and the engine-crash
    // recorded error expose nobody. Both arms settle four natural slots
    // (2 raw wins + 1 derived loss + 1 draw, or 3 wins + 1 draw), so each
    // arm shows ember 8 appearances (2 draws from the natural draw) and
    // tide 4 (1 draw); wins/losses split by which seat won each game.
    const certifiedOpponentRows = standingsReport.standings.filter(
      (row) => row.evidenceClass === 'certified' && row.deckId !== fixture.focalId,
    );
    expect(certifiedOpponentRows.map((row) => row.deckId).sort()).toEqual(
      [fixture.emberId, fixture.emberId, fixture.tideId, fixture.tideId].sort(),
    );
    for (const row of certifiedOpponentRows) {
      expect(row.opponent).toEqual({
        games: row.opponent.wins + row.opponent.losses + row.opponent.draws,
        wins: row.opponent.wins,
        losses: row.opponent.losses,
        draws: row.opponent.draws,
        timeouts: 0,
        errors: 0,
      });
    }
    for (const row of certifiedOpponentRows.filter((row) => row.deckId === fixture.emberId)) {
      expect(row.opponent.games).toBe(8);
      expect(row.opponent.draws).toBe(2);
    }
    for (const row of certifiedOpponentRows.filter((row) => row.deckId === fixture.tideId)) {
      expect(row.opponent.games).toBe(4);
      expect(row.opponent.draws).toBe(1);
    }

    // Human output identifies opponent appearances and the producing-
    // focal-cohort provenance of every row.
    const standingsHuman = await runCli(fixture.dbPath, ['gauntlet', 'standings']);
    expect(standingsHuman.exitCode).toBe(0);
    expect(standingsHuman.out).toContain('as opponent (appearances, not focal games):');
    expect(standingsHuman.out).toContain("deck's appearances never carry its own revision");
  });

  it('lists ambiguous deck experiments without guessing, and reads one when filtered', async () => {
    const fixture = await seedFixtureA('mfc-cli-selector-');
    const before = fs.readFileSync(fixture.dbPath);
    const args = ['gauntlet', 'status', '--deck', 'import:sunfall-vanguard', '--json'];
    const ambiguous = await runCli(fixture.dbPath, args);
    expect(ambiguous).toMatchObject({ exitCode: 2, out: '' });
    expect(ambiguous.err).toContain('multiple experiments match');
    for (const [id, pilot] of [
      [fixture.baselineId, 'default'],
      [fixture.candidateId, 'candidate'],
    ]) {
      expect(ambiguous.err).toContain(`${id} · revision`);
      expect(ambiguous.err).toContain(
        `pack ${PACK_ID} · pilot ${pilot} (MC off) · exploratory · active`,
      );
    }
    const filtered = await runCli(fixture.dbPath, [...args, '--pilot', 'candidate']);
    const direct = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      fixture.candidateId,
      '--json',
    ]);
    expect(filtered.exitCode, filtered.err).toBe(0);
    expect(filtered).toEqual(direct);
    const none = await runCli(fixture.dbPath, [...args, '--pack', 'another-pack']);
    expect(none).toMatchObject({ exitCode: 2, out: '' });
    expect(none.err).toContain('no experiments match');
    const missingDeck = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      '--pilot',
      'candidate',
      '--json',
    ]);
    expect(missingDeck).toMatchObject({ exitCode: 2, out: '' });
    expect(missingDeck.err).toContain('provide an experiment ID or --deck');
    expect(fs.readFileSync(fixture.dbPath).equals(before)).toBe(true);
  });

  it('measures all queue work and controls one selected experiment without rewriting its history', async () => {
    vi.setSystemTime(new Date(NOW));
    const fixture = await seedFixtureA('mfc-cli-queue-');
    const { dbPath, candidateId } = fixture;
    const selector = [
      '--deck',
      'sunfall-vanguard',
      '--revision',
      'current',
      '--pack',
      PACK_ID,
      '--pilot',
      'candidate',
    ];
    const status = async () => {
      const output = await runCli(dbPath, ['gauntlet', 'status', '--json']);
      expect(output.exitCode, output.err).toBe(0);
      return gauntletStatusListReportSchema.parse(JSON.parse(output.out));
    };
    const initial = await status();
    expect(initial.throughputWindowMinutes).toBe(60);
    expect(initial.queue).toMatchObject({
      total: 48,
      pending: 32,
      leased: 2,
      resolved: 12,
      failed: 2,
      censored: 2,
      errors: 2,
      resolvedLastHour: 12,
      activeRemaining: 34,
      etaHours: 2.8,
    });
    expect(initial.decks).toEqual([
      { deckId: fixture.focalId, deckName: initial.experiments[0]?.deckName, ...initial.queue },
    ]);
    const ctl = async (action: string, extra: string[] = []) => {
      const output = await runCli(dbPath, ['gauntlet', action, ...selector, ...extra, '--json']);
      expect(output.exitCode, output.err).toBe(0);
      return gauntletQueueControlReportSchema.parse(JSON.parse(output.out));
    };
    const ambiguous = await runCli(dbPath, [
      'gauntlet',
      'pause',
      '--deck',
      'sunfall-vanguard',
      '--json',
    ]);
    expect(ambiguous).toMatchObject({ exitCode: 2, out: '' });
    expect((await status()).queue.activeRemaining).toBe(34);
    expect(await ctl('pause')).toMatchObject({ status: 'paused', experimentId: candidateId });
    expect((await status()).queue).toMatchObject({
      pending: 32,
      leased: 2,
      activeRemaining: 17,
      etaHours: 2.8,
    });
    const invalid = await runCli(dbPath, ['gauntlet', 'extend', ...selector, '--games', '25junk']);
    expect(invalid).toMatchObject({ exitCode: 2, out: '' });
    const ledger = openDatabase(dbPath, { migrate: false });
    const existing = ledger.sqlite.prepare(
      "SELECT id, state, attempts, outcome FROM gauntlet_experiment_slots WHERE experiment_id = ? AND state != 'pending' ORDER BY slot_index",
    );
    try {
      const before = existing.all(candidateId);
      const claim = () =>
        claimNextBatch(ledger.db, {
          workerId: 'queue-test',
          batchSize: 1,
          leaseTtlMs: 60_000,
          now: NOW,
          pilotProfile: 'candidate',
          pilotMc: 'off',
        });
      expect(claim()).toBeNull();
      // A missing planned row below existing indices must not collide on extension.
      ledger.sqlite
        .prepare(
          `DELETE FROM gauntlet_experiment_slots WHERE id = (
        SELECT id FROM gauntlet_experiment_slots WHERE experiment_id = ? AND state = 'pending' ORDER BY slot_index LIMIT 1
      )`,
        )
        .run(candidateId);
      expect(await ctl('extend', ['--games', '25'])).toMatchObject({
        status: 'paused',
        targetGamesPerScenario: 48,
        addedSlots: 25,
      });
      expect(existing.all(candidateId)).toEqual(before);
      expect(await ctl('resume')).toMatchObject({ status: 'active' });
      expect(await ctl('prioritize')).toMatchObject({ status: 'active' });
      expect((await status()).experiments[0]?.experimentId).toBe(candidateId);
      const live = claim();
      expect(live?.slots[0]?.experimentId).toBe(candidateId);
      expect(await ctl('cancel')).toMatchObject({ status: 'canceled' });
      expect(claim()).toBeNull();
      if (!live?.slots[0]) throw new Error('expected a pre-cancellation lease');
      settleSlot(ledger, live.lease.id, live.slots[0], 'win');
    } finally {
      closeDatabase(ledger);
    }
    const resumeCanceled = await runCli(dbPath, ['gauntlet', 'resume', ...selector, '--json']);
    expect(resumeCanceled).toMatchObject({ exitCode: 2, out: '' });
    expect(resumeCanceled.err).toContain('cancellation is terminal');
    const final = await status();
    expect(final.queue).toMatchObject({ resolved: 13, failed: 2, activeRemaining: 17 });
    expect(final.experiments[0]).toMatchObject({
      status: 'canceled',
      etaHours: null,
      target: 48,
      total: 48,
      resolved: 7,
    });
    vi.setSystemTime(new Date('2026-01-01T02:00:00.000Z'));
    expect((await status()).queue).toMatchObject({ resolvedLastHour: 0, etaHours: null });
  });

  it('removing one pending row changes absent rows only (VAL-ACC-005)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-absent-');
    const handle = openDatabase(fixture.dbPath);
    try {
      // Any one pending row: settled/failed/leased indices depend on the
      // lease-group claim order, so target the lowest pending slot.
      const removed = handle.sqlite
        .prepare(
          `DELETE FROM gauntlet_experiment_slots
           WHERE experiment_id = ? AND state = 'pending'
             AND id = (
               SELECT id FROM gauntlet_experiment_slots
               WHERE experiment_id = ? AND state = 'pending'
               ORDER BY slot_index LIMIT 1
             )`,
        )
        .run(fixture.baselineId, fixture.baselineId);
      expect(removed.changes).toBe(1);
    } finally {
      closeDatabase(handle);
    }
    const status = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      fixture.baselineId,
      '--json',
    ]);
    expect(status.exitCode).toBe(0);
    const statusReport = gauntletStatusDetailReportSchema.parse(JSON.parse(status.out));
    expect(statusReport.coverage?.totals).toMatchObject({
      planned: 24,
      absentRows: 1,
      pending: 15,
      wins: 2,
      losses: 1,
      draws: 1,
      naturalCompletions: 4,
      missingOutcomes: 20,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    // Evidence coverage agrees with status on the absent row.
    const evidence = await runCli(fixture.dbPath, [
      'gauntlet',
      'evidence',
      fixture.focalId,
      '--json',
    ]);
    expect(evidence.exitCode).toBe(0);
    const evidenceReport = gauntletEvidenceReportSchema.parse(JSON.parse(evidence.out));
    const baseline = evidenceReport.experiments.find(
      (experiment) => experiment.experimentId === fixture.baselineId,
    );
    expect(baseline?.coverage?.totals.absentRows).toBe(1);
    expect(baseline?.coverage?.totals.observedWinRate).toBe(0.5);
    // The comparison's rate, bounds and delta are untouched; only the
    // pending/missing row counts move with the removed row.
    const compare = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      fixture.baselineId,
      fixture.candidateId,
      '--games',
      '24',
      '--json',
    ]);
    expect(compare.exitCode).toBe(0);
    const compareReport = gauntletCompareReportSchema.parse(JSON.parse(compare.out));
    expect(compareReport.baseline.coverage).toMatchObject({
      wins: 2,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    expect(compareReport.observedWinRateDelta).toBe(0.25);
  });

  it('extension and out-of-prefix outcomes never change the 24-slot comparison (VAL-ACC-009)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-prefix-');
    const before = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      fixture.baselineId,
      fixture.candidateId,
      '--games',
      '24',
      '--json',
    ]);
    expect(before.exitCode).toBe(0);
    const beforeReport = gauntletCompareReportSchema.parse(JSON.parse(before.out));

    // Extend both arms to 48 slots and settle one win outside the selected
    // prefix on each. Direct updates on those two rows only: the lease
    // group machinery cannot reach slot indices >= 24 without burning the
    // retry budget of in-prefix pending slots, and out-of-prefix noise is
    // exactly what this check proves the comparison ignores.
    const handle = openDatabase(fixture.dbPath);
    try {
      for (const experimentId of [fixture.baselineId, fixture.candidateId]) {
        const experiment = handle.db
          .select()
          .from(gauntletExperiments)
          .all()
          .find((row) => row.id === experimentId);
        if (!experiment) throw new Error('experiment missing');
        setExperimentTarget(handle.db, experimentId, 48, NOW);
        ensureExperimentSlots(
          handle.db,
          { ...experiment, targetGamesPerArchetype: 48 },
          listBenchmarkScenarios(handle.db, PACK_ID),
          NOW,
        );
      }
      for (const experimentId of [fixture.baselineId, fixture.candidateId]) {
        const updated = handle.sqlite
          .prepare(
            `UPDATE gauntlet_experiment_slots
             SET state = 'resolved', outcome = 'win', focal_outcome = 'win',
                 winner_seat = focal_seat, turns = 10, duration_ms = 1000,
                 end_reason = 'natural', resolved_at = ?
             WHERE experiment_id = ? AND slot_index >= 24 AND state = 'pending'
               AND id = (
                 SELECT id FROM gauntlet_experiment_slots
                 WHERE experiment_id = ? AND slot_index >= 24 AND state = 'pending'
                 ORDER BY slot_index LIMIT 1
               )`,
          )
          .run(NOW, experimentId, experimentId);
        expect(updated.changes).toBe(1);
      }
    } finally {
      closeDatabase(handle);
    }
    const after = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      fixture.baselineId,
      fixture.candidateId,
      '--games',
      '24',
      '--json',
    ]);
    expect(after.exitCode).toBe(0);
    const afterReport = gauntletCompareReportSchema.parse(JSON.parse(after.out));
    // The whole report is byte-identical: prefix invariance.
    expect(afterReport).toEqual(beforeReport);
    expect(afterReport.baseline.coverage.wins).toBe(2);
    expect(afterReport.candidate.coverage.wins).toBe(3);
    expect(afterReport.observedWinRateDelta).toBe(0.25);
  });

  /**
   * Shared assertions for the two single-row provenance variants below:
   * every report that consumes slot rows must still show the exact
   * fixture baseline (2W/1L/1D/1T/1E, K=4, rate 0.5, bounds
   * [2/24, 22/24], candidate 0.75, delta +0.25) with reconciling
   * scenario/seat partitions. Each variant seeds its own database so the
   * two opposite mistakes can never cancel in one aggregate.
   */
  async function expectVariantReconciliation(fixture: FixtureA): Promise<void> {
    // Status coverage, progress outcomes and the scenario/seat partitions.
    const status = await runCli(fixture.dbPath, [
      'gauntlet',
      'status',
      fixture.baselineId,
      '--json',
    ]);
    expect(status.exitCode).toBe(0);
    const statusReport = gauntletStatusDetailReportSchema.parse(JSON.parse(status.out));
    expect(statusReport.coverage?.totals).toEqual({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 16,
      leased: 1,
      absentRows: 0,
      missingOutcomes: 20,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
      unit: 'planned-slots',
    });
    expect(statusReport.outcomes).toEqual({ wins: 2, losses: 1, draws: 1, timeouts: 1, errors: 1 });
    const scenario = statusReport.coverage?.scenarios[0];
    expect(scenario?.coverage).toMatchObject({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      naturalCompletions: 4,
    });
    expect(scenario?.seats.map((seat) => seat.coverage.planned)).toEqual([6, 6, 6, 6]);
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.naturalCompletions, 0)).toBe(
      4,
    );
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.wins, 0)).toBe(2);
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.losses, 0)).toBe(1);
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.errors, 0)).toBe(1);

    // Evidence tallies and per-experiment coverage agree with status.
    const evidence = await runCli(fixture.dbPath, [
      'gauntlet',
      'evidence',
      fixture.focalId,
      '--json',
    ]);
    expect(evidence.exitCode).toBe(0);
    const evidenceReport = gauntletEvidenceReportSchema.parse(JSON.parse(evidence.out));
    const certifiedTallies = evidenceReport.tallies.filter(
      (tally) => tally.evidenceClass === 'certified',
    );
    expect(certifiedTallies).toHaveLength(2);
    const baselineTally = certifiedTallies.find((tally) => tally.pilotProfile === 'default');
    expect(baselineTally).toMatchObject({
      games: 6,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      naturalCompletions: 4,
      observedWinRate: 0.5,
    });
    const baselineEvidence = evidenceReport.experiments.find(
      (experiment) => experiment.experimentId === fixture.baselineId,
    );
    expect(baselineEvidence?.coverage?.totals).toEqual(statusReport.coverage?.totals);

    // Focal standings keep the corrected cohort tally.
    const standings = await runCli(fixture.dbPath, ['gauntlet', 'standings', '--json']);
    expect(standings.exitCode).toBe(0);
    const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
    const defaultStanding = standingsReport.standings.find(
      (row) => row.deckId === fixture.focalId && row.pilotProfile === 'default',
    );
    expect(defaultStanding?.focal).toEqual({
      games: 6,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
    });

    // The strict comparison still reports rates 0.5/0.75, bounds
    // [2/24, 22/24] / [3/24, 23/24] and delta +0.25 over the selected
    // prefix, with per-seat planned coverage intact.
    const compare = await runCli(fixture.dbPath, [
      'gauntlet',
      'compare',
      fixture.baselineId,
      fixture.candidateId,
      '--games',
      '24',
      '--json',
    ]);
    expect(compare.exitCode).toBe(0);
    const compareReport = gauntletCompareReportSchema.parse(JSON.parse(compare.out));
    expect(compareReport.baseline.coverage).toMatchObject({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    expect(compareReport.candidate.coverage).toMatchObject({
      planned: 24,
      wins: 3,
      losses: 0,
      draws: 1,
      naturalCompletions: 4,
      observedWinRate: 0.75,
      missingOutcomeBounds: { lower: 3 / 24, upper: 23 / 24 },
    });
    expect(compareReport.observedWinRateDelta).toBe(0.25);
    expect(compareReport.baseline.scenarios[0]?.seats.map((seat) => seat.coverage.planned)).toEqual(
      [6, 6, 6, 6],
    );
    const compareScenario = compareReport.baseline.scenarios[0];
    expect(
      compareScenario?.seats.reduce((sum, seat) => sum + seat.coverage.naturalCompletions, 0),
    ).toBe(4);
    expect(compareScenario?.seats.reduce((sum, seat) => sum + seat.coverage.wins, 0)).toBe(2);
  }

  it('a raw global loss stays a recorded error even with a natural-looking ending (VAL-ACC-002/005/009)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-raw-loss-');
    const handle = openDatabase(fixture.dbPath);
    try {
      // Single-row mutation (the user-testing reproduction): the recorded
      // error's end reason becomes natural-looking while the immutable
      // raw global loss and focal perspective are retained. A natural
      // ending must not relabel the recorded error into a focal loss.
      const updated = handle.sqlite
        .prepare(
          `UPDATE gauntlet_experiment_slots SET end_reason = 'natural'
           WHERE experiment_id = ? AND end_reason = 'engine_crash'`,
        )
        .run(fixture.baselineId);
      expect(updated.changes).toBe(1);
    } finally {
      closeDatabase(handle);
    }
    await expectVariantReconciliation(fixture);
  });

  it('a proven winning seat derives the focal win when the recorded focal outcome is missing (VAL-ACC-002/005/009)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-derived-win-');
    const handle = openDatabase(fixture.dbPath);
    try {
      // Single-row mutation (the user-testing reproduction): drop one
      // settled focal win's recorded focal outcome while the immutable
      // raw win and winning/focal seats stay. Proven provenance must
      // derive the natural win, not a conservative error. Kept in its own
      // seeded database so the opposite raw-loss defect can never cancel
      // this one's counts.
      const updated = handle.sqlite
        .prepare(
          `UPDATE gauntlet_experiment_slots SET focal_outcome = NULL
           WHERE experiment_id = ? AND state = 'resolved' AND outcome = 'win'
             AND focal_outcome = 'win'
             AND id = (
               SELECT id FROM gauntlet_experiment_slots
               WHERE experiment_id = ? AND state = 'resolved'
                 AND outcome = 'win' AND focal_outcome = 'win'
               ORDER BY slot_index LIMIT 1
             )`,
        )
        .run(fixture.baselineId, fixture.baselineId);
      expect(updated.changes).toBe(1);
    } finally {
      closeDatabase(handle);
    }
    await expectVariantReconciliation(fixture);
  });

  it('cold unflagged report reads stay byte-identical and derive legacy labels', async () => {
    // Cold fixture: the legacy run was never flagged (no backfill ran) —
    // seeding inserts its rows after the seeding open, so this starts
    // unflagged exactly like an untouched pre-remediation archive.
    const fixture = await seedFixtureA('mfc-cli-fixture-a-cold-');
    const coldBefore = snapshotRows(fixture.dbPath);
    expect(coldBefore).not.toContain('"evidence_class":"historical_pilot"');
    const commands: string[][] = [
      ['gauntlet', 'status', fixture.baselineId, '--json'],
      ['gauntlet', 'evidence', fixture.focalId, '--json'],
      ['gauntlet', 'standings', '--json'],
      ['gauntlet', 'compare', fixture.baselineId, fixture.candidateId, '--games', '24', '--json'],
    ];
    for (const args of commands) {
      const result = await runCli(fixture.dbPath, args);
      expect(result.exitCode).toBe(0);
    }
    expect(snapshotRows(fixture.dbPath)).toBe(coldBefore);
    // The reports derived the legacy labels from cold rows.
    const standings = await runCli(fixture.dbPath, ['gauntlet', 'standings', '--json']);
    const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
    expect(standingsReport.legacyTrials).toBe(1);
    expect(standingsReport.suspectTrials).toBe(1);
  });

  it('already-flagged steady-state reads stay byte-identical too', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-flagged-');
    const flagger = openDatabase(fixture.dbPath);
    try {
      flagger.sqlite
        .prepare(
          "UPDATE gauntlet_trials SET quality_flags = 'legacy_pilot' WHERE quality_flags IS NULL AND schedule_version IS NULL",
        )
        .run();
      flagger.sqlite
        .prepare(
          "UPDATE gauntlet_runs SET evidence_class = 'historical_pilot' WHERE evidence_class IS NULL AND experiment_key IS NULL",
        )
        .run();
    } finally {
      closeDatabase(flagger);
    }
    const before = snapshotRows(fixture.dbPath);
    expect(before).toContain('"evidence_class":"historical_pilot"');
    for (const args of [
      ['gauntlet', 'status', fixture.baselineId, '--json'],
      ['gauntlet', 'evidence', fixture.focalId, '--json'],
      ['gauntlet', 'standings', '--json'],
      ['gauntlet', 'compare', fixture.baselineId, fixture.candidateId, '--games', '24', '--json'],
    ]) {
      const result = await runCli(fixture.dbPath, args);
      expect(result.exitCode).toBe(0);
    }
    expect(snapshotRows(fixture.dbPath)).toBe(before);
    // Stored flags and derived counters agree in the steady state.
    const standings = await runCli(fixture.dbPath, ['gauntlet', 'standings', '--json']);
    const standingsReport = gauntletStandingsReportSchema.parse(JSON.parse(standings.out));
    expect(standingsReport.suspectTrials).toBe(1);
  });

  it('missing archives fail without creating files or directories (all report commands)', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-missing-');
    const missingPath = path.join(path.dirname(fixture.dbPath), 'absent', 'library.sqlite');
    expect(fs.existsSync(missingPath)).toBe(false);
    for (const args of [
      ['gauntlet', 'status', fixture.baselineId, '--json'],
      ['gauntlet', 'evidence', fixture.focalId, '--json'],
      ['gauntlet', 'standings', '--json'],
      ['gauntlet', 'compare', fixture.baselineId, fixture.candidateId, '--games', '24', '--json'],
    ]) {
      const result = await runCli(missingPath, args);
      expect(result.exitCode).toBe(2);
      expect(result.err).toContain('database not found');
      expect(result.out).toBe('');
      expect(fs.existsSync(missingPath)).toBe(false);
      expect(fs.existsSync(path.dirname(missingPath))).toBe(false);
    }
  });

  it('uninitialized and prior-schema archives fail with migrate guidance without migrating', async () => {
    const fixture = await seedFixtureA('mfc-cli-fixture-a-schema-');
    const emptyPath = path.join(path.dirname(fixture.dbPath), 'empty.sqlite');
    fs.writeFileSync(emptyPath, '');
    for (const args of [
      ['gauntlet', 'status', fixture.baselineId, '--json'],
      ['gauntlet', 'standings', '--json'],
    ]) {
      const result = await runCli(emptyPath, args);
      expect(result.exitCode).toBe(3);
      expect(result.err).toContain('companion db migrate');
      expect(fs.statSync(emptyPath).size).toBe(0);
    }
    // Prior schema: a journal with fewer rows than migration files.
    const priorPath = path.join(path.dirname(fixture.dbPath), 'prior.sqlite');
    fs.copyFileSync(fixture.dbPath, priorPath);
    const prior = openDatabase(priorPath);
    try {
      prior.sqlite.prepare('DELETE FROM __drizzle_migrations WHERE rowid > 1').run();
    } finally {
      closeDatabase(prior);
    }
    const priorResult = await runCli(priorPath, [
      'gauntlet',
      'status',
      fixture.baselineId,
      '--json',
    ]);
    expect(priorResult.exitCode).toBe(3);
    expect(priorResult.err).toContain('companion db migrate');
    // The prior-schema database was not migrated by the failed read.
    const verify = openDatabase(priorPath, { migrate: false });
    try {
      const journalRows = (
        verify.sqlite.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as {
          n: number;
        }
      ).n;
      expect(journalRows).toBe(1);
    } finally {
      closeDatabase(verify);
    }
  });
});
