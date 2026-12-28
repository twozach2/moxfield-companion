import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../db.js';
import { gauntletTrials } from '../schema.js';
import { registerBenchmarkPack } from './benchmarkPacks.js';
import { insertGauntletBatch, insertGauntletRun, insertGauntletTrial } from './gauntletRuns.js';
import {
  deriveEffectiveGauntletEvidence,
  flagLegacyGauntletEvidence,
  SUSPECT_ENGINE_CLOCK_MIN_MS,
} from './gauntletLegacy.js';
import type { GauntletRunRow, GauntletTrialRow } from '../schema.js';

function seedTrial(
  handle: ReturnType<typeof openDatabase>,
  run: GauntletRunRow,
  scenarioId: string,
  overrides: Partial<Parameters<typeof insertGauntletTrial>[1]> = {},
): GauntletTrialRow {
  return insertGauntletTrial(handle.db, {
    runId: run.id,
    scenarioId,
    trialIndex: 0,
    seats: [
      { seat: 1, deckId: 'focal', revisionId: 'r1', functionalHash: 'h1' },
      { seat: 2, deckId: 'opp', revisionId: 'r2', functionalHash: 'h2' },
      { seat: 3, deckId: 'opp2', revisionId: 'r3', functionalHash: 'h3' },
      { seat: 4, deckId: 'opp3', revisionId: 'r4', functionalHash: 'h4' },
    ],
    outcome: 'win',
    focalOutcome: 'win',
    winnerSeat: 1,
    turns: 12,
    durationMs: 30_000,
    startedAt: '2026-12-18T00:00:00.000Z',
    finishedAt: '2026-12-18T00:00:30.000Z',
    message: 'Ai(1)-focal has won!',
    ...overrides,
  });
}

describe('flagLegacyGauntletEvidence', () => {
  it('flags pre-remediation rows without touching certified rows, idempotently', () => {
    const handle = openDatabase(`:memory:`);
    try {
      const pack = registerBenchmarkPack(handle.db, {
        id: 'pack-test',
        name: 'Test pack',
        digest: 'd'.repeat(64),
        seatPolicy: 'balanced-24-v1',
        createdAt: '2026-12-18T00:00:00.000Z',
        scenarios: [
          {
            slug: 'aggro-1',
            archetype: 'aggro',
            opponentDeckIds: ['opp', 'opp2', 'opp3'],
            opponents: [
              { deckId: 'opp', revisionId: 'r2', functionalHash: 'h2' },
              { deckId: 'opp2', revisionId: 'r3', functionalHash: 'h3' },
              { deckId: 'opp3', revisionId: 'r4', functionalHash: 'h4' },
            ],
          },
        ],
      });
      const legacyRun = insertGauntletRun(handle.db, {
        packId: pack.id,
        focalDeckId: null,
        focalRevisionId: null,
        focalFunctionalHash: null,
        requestedGamesPerArchetype: 2,
        configDigest: 'legacy-digest',
        engineBuild: '2.0.17-SNAPSHOT-12.17',
        engineHome: '/tmp/forge',
        rulesProfile: {},
        seatPolicy: 'balanced-24-v1',
        timeLimitPerGameMs: 120_000,
        startedAt: '2026-12-18T00:00:00.000Z',
      });
      const certifiedRun = insertGauntletRun(handle.db, {
        packId: pack.id,
        focalDeckId: null,
        focalRevisionId: null,
        focalFunctionalHash: null,
        requestedGamesPerArchetype: 2,
        configDigest: 'certified-digest',
        experimentKey: 'exp-key',
        evidenceClass: 'certified',
        engineBuild: '2.0.17-SNAPSHOT-12.17',
        engineHome: '/tmp/forge',
        rulesProfile: {},
        seatPolicy: 'trial-balanced-24-v2',
        timeLimitPerGameMs: 120_000,
        startedAt: '2026-12-18T00:01:00.000Z',
      });
      insertGauntletBatch(handle.db, {
        runId: legacyRun.id,
        scenarioId: 'pack-test:aggro-1',
        batchIndex: 0,
        requestedGames: 2,
        startedAt: '2026-12-18T00:00:00.000Z',
      });
      insertGauntletBatch(handle.db, {
        runId: certifiedRun.id,
        scenarioId: 'pack-test:aggro-1',
        batchIndex: 0,
        requestedGames: 2,
        startedAt: '2026-12-18T00:01:00.000Z',
      });

      const naturalLegacy = seedTrial(handle, legacyRun, 'pack-test:aggro-1', {
        trialIndex: 0,
        durationMs: 30_000,
      });
      const nearCapLegacy = seedTrial(handle, legacyRun, 'pack-test:aggro-1', {
        trialIndex: 1,
        durationMs: 120_082,
      });
      const certifiedTrial = seedTrial(handle, certifiedRun, 'pack-test:aggro-1', {
        trialIndex: 0,
        durationMs: 120_082,
        scheduleVersion: 'trial-balanced-24-v2',
        endReason: 'natural',
      });

      flagLegacyGauntletEvidence(handle.db);
      // Second pass must be a no-op (idempotence under repeated opens).
      flagLegacyGauntletEvidence(handle.db);

      const readFlag = (trial: GauntletTrialRow): string | null =>
        handle.db
          .select({ flag: gauntletTrials.qualityFlags })
          .from(gauntletTrials)
          .where(eq(gauntletTrials.id, trial.id))
          .get()?.flag ?? null;
      expect(readFlag(naturalLegacy)).toBe('legacy_pilot');
      expect(readFlag(nearCapLegacy)).toBe('legacy_pilot,suspect_engine_clock');
      expect(readFlag(certifiedTrial)).toBeNull();
      expect(certifiedTrial.scheduleVersion).toBe('trial-balanced-24-v2');
    } finally {
      handle.sqlite.close();
    }
  });
});

describe('deriveEffectiveGauntletEvidence', () => {
  it('matches the persisted sweep on identical cold rows without persisting anything', () => {
    const packScenarios = [
      {
        slug: 'aggro-1',
        archetype: 'aggro' as const,
        opponentDeckIds: ['opp', 'opp2', 'opp3'],
        opponents: [
          { deckId: 'opp', revisionId: 'r2', functionalHash: 'h2' },
          { deckId: 'opp2', revisionId: 'r3', functionalHash: 'h3' },
          { deckId: 'opp3', revisionId: 'r4', functionalHash: 'h4' },
        ],
      },
    ];
    const seedRows = (
      handle: ReturnType<typeof openDatabase>,
    ): { legacyRun: GauntletRunRow; trials: GauntletTrialRow[] } => {
      const pack = registerBenchmarkPack(handle.db, {
        id: 'pack-derive',
        name: 'Derive pack',
        digest: 'd'.repeat(64),
        seatPolicy: 'balanced-24-v1',
        createdAt: '2026-12-18T00:00:00.000Z',
        scenarios: packScenarios,
      });
      const legacyRun = insertGauntletRun(handle.db, {
        packId: pack.id,
        focalDeckId: null,
        focalRevisionId: null,
        focalFunctionalHash: null,
        requestedGamesPerArchetype: 4,
        configDigest: 'legacy-digest',
        engineBuild: '2.0.17-SNAPSHOT-12.17',
        engineHome: '/tmp/forge',
        rulesProfile: {},
        seatPolicy: 'balanced-24-v1',
        timeLimitPerGameMs: 120_000,
        startedAt: '2026-12-18T00:00:00.000Z',
      });
      const trialRows = [
        { durationMs: 30_000, outcome: 'win' as const, focalOutcome: 'win' as const },
        {
          durationMs: SUSPECT_ENGINE_CLOCK_MIN_MS - 1,
          outcome: 'win' as const,
          focalOutcome: 'win' as const,
        },
        {
          durationMs: SUSPECT_ENGINE_CLOCK_MIN_MS,
          outcome: 'win' as const,
          focalOutcome: 'win' as const,
        },
        { durationMs: 120_082, outcome: 'loss' as const, focalOutcome: null },
        { durationMs: null, outcome: 'win' as const, focalOutcome: 'win' as const },
      ];
      const trials = trialRows.map((row, index) =>
        insertGauntletTrial(handle.db, {
          runId: legacyRun.id,
          scenarioId: 'pack-derive:aggro-1',
          trialIndex: index,
          seats: [
            { seat: 1, deckId: 'focal', revisionId: 'r1', functionalHash: 'h1' },
            { seat: 2, deckId: 'opp', revisionId: 'r2', functionalHash: 'h2' },
            { seat: 3, deckId: 'opp2', revisionId: 'r3', functionalHash: 'h3' },
            { seat: 4, deckId: 'opp3', revisionId: 'r4', functionalHash: 'h4' },
          ],
          winnerSeat: 1,
          turns: 12,
          startedAt: '2026-12-18T00:00:00.000Z',
          finishedAt: '2026-12-18T00:00:30.000Z',
          message: null,
          ...row,
        }),
      );
      return { legacyRun, trials };
    };

    // Cold archive: rows stay unflagged because the sweep only runs on open.
    const cold = openDatabase(`:memory:`);
    const warm = openDatabase(`:memory:`);
    try {
      const coldSeed = seedRows(cold);
      const warmSeed = seedRows(warm);
      flagLegacyGauntletEvidence(warm.db);
      for (let index = 0; index < coldSeed.trials.length; index++) {
        const coldRow = coldSeed.trials[index];
        const warmRow = warmSeed.trials[index];
        if (coldRow === undefined || warmRow === undefined) throw new Error('missing trial');
        const derived = deriveEffectiveGauntletEvidence({
          scheduleVersion: coldRow.scheduleVersion,
          qualityFlags: coldRow.qualityFlags,
          evidenceClass: null,
          experimentKey: null,
          outcome: coldRow.outcome,
          durationMs: coldRow.durationMs,
        });
        const persisted = warm.db
          .select({ flag: gauntletTrials.qualityFlags })
          .from(gauntletTrials)
          .where(eq(gauntletTrials.id, warmRow.id))
          .get()?.flag;
        expect(derived.qualityFlags).toBe(persisted);
      }
      const persistedRunClass = coldSeed.legacyRun.evidenceClass;
      // The cold run row itself was never written: derivation supplies the
      // label at read time only.
      expect(persistedRunClass).toBeNull();
      expect(
        deriveEffectiveGauntletEvidence({
          scheduleVersion: null,
          qualityFlags: null,
          evidenceClass: null,
          experimentKey: null,
          outcome: null,
          durationMs: null,
        }),
      ).toEqual({ evidenceClass: 'historical_pilot', qualityFlags: 'legacy_pilot' });
      // Cold rows stay untouched by derivation: the source values remain.
      const stillCold = cold.db
        .select({ flag: gauntletTrials.qualityFlags })
        .from(gauntletTrials)
        .all()
        .map((row) => row.flag);
      expect(stillCold.every((flag) => flag === null)).toBe(true);
    } finally {
      cold.sqlite.close();
      warm.sqlite.close();
    }
  });

  it('preserves explicit stored values and never fabricates end reasons', () => {
    // Explicit non-legacy flags pass through untouched.
    expect(
      deriveEffectiveGauntletEvidence({
        scheduleVersion: 'trial-balanced-24-v2',
        qualityFlags: null,
        evidenceClass: 'certified',
        experimentKey: 'key-1',
        outcome: 'win',
        durationMs: 200_000,
      }),
    ).toEqual({ evidenceClass: 'certified', qualityFlags: null });
    // An explicit legacy flag without the suspect shape stays as stored.
    expect(
      deriveEffectiveGauntletEvidence({
        scheduleVersion: null,
        qualityFlags: 'legacy_pilot',
        evidenceClass: null,
        experimentKey: null,
        outcome: 'win',
        durationMs: SUSPECT_ENGINE_CLOCK_MIN_MS - 1,
      }),
    ).toEqual({ evidenceClass: 'historical_pilot', qualityFlags: 'legacy_pilot' });
    // A null duration can never trigger the suspect predicate.
    expect(
      deriveEffectiveGauntletEvidence({
        scheduleVersion: null,
        qualityFlags: 'legacy_pilot',
        evidenceClass: null,
        experimentKey: null,
        outcome: 'win',
        durationMs: null,
      }),
    ).toEqual({ evidenceClass: 'historical_pilot', qualityFlags: 'legacy_pilot' });
    // A run with a compatibility key keeps its null class (unknown, not
    // historical) — the flagger only labels keyless runs — but its trials
    // still derive the legacy pilot flag from their null schedule.
    expect(
      deriveEffectiveGauntletEvidence({
        scheduleVersion: null,
        qualityFlags: null,
        evidenceClass: null,
        experimentKey: 'key-2',
        outcome: 'loss',
        durationMs: 10_000,
      }),
    ).toEqual({ evidenceClass: null, qualityFlags: 'legacy_pilot' });
    // Derivation only produces flags: it never invents an end reason.
    const derived = deriveEffectiveGauntletEvidence({
      scheduleVersion: null,
      qualityFlags: null,
      evidenceClass: null,
      experimentKey: null,
      outcome: 'win',
      durationMs: SUSPECT_ENGINE_CLOCK_MIN_MS,
    });
    expect(derived).toEqual({
      evidenceClass: 'historical_pilot',
      qualityFlags: 'legacy_pilot,suspect_engine_clock',
    });
    expect(Object.hasOwn(derived, 'endReason')).toBe(false);
  });
});
