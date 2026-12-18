import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../db.js';
import { gauntletTrials } from '../schema.js';
import { registerBenchmarkPack } from './benchmarkPacks.js';
import { insertGauntletBatch, insertGauntletRun, insertGauntletTrial } from './gauntletRuns.js';
import { flagLegacyGauntletEvidence } from './gauntletLegacy.js';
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
