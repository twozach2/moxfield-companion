import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { openDatabase } from '../db.js';
import type { DatabaseHandle } from '../db.js';
import { decks, deckRevisions, gauntletExperimentSlots, gauntletExperiments } from '../schema.js';
import { listBenchmarkScenarios, registerBenchmarkPack } from './benchmarkPacks.js';
import {
  claimNextBatch,
  completeBatch,
  effectiveCollectionMode,
  ensureExperimentSlots,
  experimentProgress,
  findOrCreateExperiment,
  iterateExperimentDiagnosticSlots,
  listExperiments,
  listExperimentsForDeck,
  listGauntletSlotJoins,
  type ClaimedBatch,
} from './gauntletExperiments.js';
import { TRIAL_BALANCED_24_SEAT_POLICY } from '@moxfield-companion/domain';

const NOW = '2026-01-01T00:00:00.000Z';

interface ClaimedSlot {
  id: string;
  focalSeat: number;
}

function seedMinimalArchive(handle: DatabaseHandle): void {
  const insertDeck = (id: string, hash: string): void => {
    handle.db
      .insert(decks)
      .values({
        id,
        source: 'test',
        externalId: `ext-${id}`,
        name: id,
        visibility: 'public',
        format: 'commander',
        sourceUrl: null,
        status: 'active',
        currentRevisionId: `rev-${id}`,
        lastSeenAt: NOW,
        lastSuccessAt: null,
        createdAt: NOW,
      })
      .run();
    handle.db
      .insert(deckRevisions)
      .values({
        id: `rev-${id}`,
        deckId: id,
        contentHash: `content-${id}`,
        functionalHash: hash,
        printingHash: `printing-${id}`,
        sourceUpdatedAt: null,
        observedAt: NOW,
        normalizationVersion: 'test-v1',
        rawRef: null,
        completeness: 'complete',
      })
      .run();
  };
  insertDeck('focal', 'a'.repeat(64));
  for (const opponent of ['opp-1', 'opp-2', 'opp-3']) {
    insertDeck(opponent, 'b'.repeat(64));
  }
}

/** Registers the 'pack-progress' benchmark pack used by direct experiment inserts. */
function seedProgressPack(handle: DatabaseHandle): void {
  registerBenchmarkPack(handle.db, {
    id: 'pack-progress',
    name: 'Progress pack',
    digest: 'c'.repeat(64),
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    createdAt: NOW,
    scenarios: [
      {
        slug: 'duel',
        archetype: 'aggro',
        opponentDeckIds: ['opp-1', 'opp-2', 'opp-3'],
        opponents: [
          { deckId: 'opp-1', revisionId: 'rev-opp-1', functionalHash: 'b'.repeat(64) },
          { deckId: 'opp-2', revisionId: 'rev-opp-2', functionalHash: 'b'.repeat(64) },
          { deckId: 'opp-3', revisionId: 'rev-opp-3', functionalHash: 'b'.repeat(64) },
        ],
      },
    ],
  });
}

function seedExperiment(handle: DatabaseHandle, target = 8, key = 'progress-key'): string {
  const pack = registerBenchmarkPack(handle.db, {
    id: 'pack-progress',
    name: 'Progress pack',
    digest: 'c'.repeat(64),
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    createdAt: NOW,
    scenarios: [
      {
        slug: 'duel',
        archetype: 'aggro',
        opponentDeckIds: ['opp-1', 'opp-2', 'opp-3'],
        opponents: [
          { deckId: 'opp-1', revisionId: 'rev-opp-1', functionalHash: 'b'.repeat(64) },
          { deckId: 'opp-2', revisionId: 'rev-opp-2', functionalHash: 'b'.repeat(64) },
          { deckId: 'opp-3', revisionId: 'rev-opp-3', functionalHash: 'b'.repeat(64) },
        ],
      },
    ],
  });
  const { experiment } = findOrCreateExperiment(handle.db, {
    packId: pack.id,
    packDigest: pack.digest,
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    focalDeckId: 'focal',
    focalRevisionId: 'rev-focal',
    focalFunctionalHash: 'a'.repeat(64),
    engineBuild: 'test-engine',
    engineHome: '/tmp/forge',
    adapterVersion: '1',
    rulesProfile: {},
    timeLimitPerGameMs: 120_000,
    pilotProfile: 'default',
    pilotMc: 'off',
    collectionMode: 'exploratory',
    now: NOW,
    experimentKey: key,
    targetGamesPerArchetype: target,
  });
  ensureExperimentSlots(handle.db, experiment, listBenchmarkScenarios(handle.db, pack.id), NOW);
  return experiment.id;
}

describe('collection mode provenance (VAL-QUAL-012)', () => {
  it('records the requested mode on created experiments and keeps it on extension', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      const pack = registerBenchmarkPack(handle.db, {
        id: 'pack-mode',
        name: 'Mode pack',
        digest: 'm'.repeat(64),
        seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
        createdAt: NOW,
        scenarios: [
          {
            slug: 'duel',
            archetype: 'aggro',
            opponentDeckIds: ['opp-1', 'opp-2', 'opp-3'],
            opponents: [
              { deckId: 'opp-1', revisionId: 'rev-opp-1', functionalHash: 'b'.repeat(64) },
              { deckId: 'opp-2', revisionId: 'rev-opp-2', functionalHash: 'b'.repeat(64) },
              { deckId: 'opp-3', revisionId: 'rev-opp-3', functionalHash: 'b'.repeat(64) },
            ],
          },
        ],
      });
      const input = {
        packId: pack.id,
        packDigest: pack.digest,
        seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
        focalDeckId: 'focal',
        focalRevisionId: 'rev-focal',
        focalFunctionalHash: 'a'.repeat(64),
        engineBuild: 'test-engine',
        engineHome: '/tmp/forge',
        adapterVersion: '1',
        rulesProfile: {},
        timeLimitPerGameMs: 120_000,
        pilotProfile: 'default',
        pilotMc: 'off',
        collectionMode: 'qualified' as const,
        now: NOW,
        experimentKey: 'qualified-key',
        targetGamesPerArchetype: 8,
      };
      const created = findOrCreateExperiment(handle.db, input);
      expect(created.created).toBe(true);
      expect(created.experiment.collectionMode).toBe('qualified');
      const extended = findOrCreateExperiment(handle.db, {
        ...input,
        targetGamesPerArchetype: 24,
      });
      expect(extended.created).toBe(false);
      expect(extended.experiment.id).toBe(created.experiment.id);
      expect(extended.experiment.collectionMode).toBe('qualified');
    } finally {
      handle.sqlite.close();
    }
  });

  it('derives the effective label nonmutatively: legacy rows read ledger-era, unknown values stay unknown', () => {
    expect(effectiveCollectionMode(null)).toBe('ledger-era');
    expect(effectiveCollectionMode('qualified')).toBe('qualified');
    expect(effectiveCollectionMode('exploratory')).toBe('exploratory');
    expect(effectiveCollectionMode('something-else')).toBe('unknown');
    // The derivation is a pure read projection: nothing writes the row.
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      seedExperiment(handle);
      const rows = listExperiments(handle.db);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.collectionMode).toBe('exploratory');
      handle.db
        .update(gauntletExperiments)
        .set({ collectionMode: null })
        .where(eq(gauntletExperiments.id, rows[0]?.id ?? ''))
        .run();
      expect(listExperiments(handle.db)[0]?.collectionMode).toBeNull();
      expect(effectiveCollectionMode(listExperiments(handle.db)[0]?.collectionMode ?? null)).toBe(
        'ledger-era',
      );
    } finally {
      handle.sqlite.close();
    }
  });

  it('does not extend a qualified experiment from an exploratory request (separate keys)', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      const seededId = seedExperiment(handle); // key 'progress-key', mode exploratory
      const qualified = findOrCreateExperiment(handle.db, {
        packId: 'pack-progress',
        packDigest: 'c'.repeat(64),
        seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
        focalDeckId: 'focal',
        focalRevisionId: 'rev-focal',
        focalFunctionalHash: 'a'.repeat(64),
        engineBuild: 'test-engine',
        engineHome: '/tmp/forge',
        adapterVersion: '1',
        rulesProfile: {},
        timeLimitPerGameMs: 120_000,
        pilotProfile: 'default',
        pilotMc: 'off',
        collectionMode: 'qualified',
        now: NOW,
        experimentKey: 'progress-key-qualified',
        targetGamesPerArchetype: 8,
      });
      expect(qualified.created).toBe(true);
      expect(qualified.experiment.id).not.toBe(seededId);
      expect(qualified.experiment.collectionMode).toBe('qualified');
      expect(listExperiments(handle.db)).toHaveLength(2);
    } finally {
      handle.sqlite.close();
    }
  });
});

/**
 * Claims all eight planned slots one lease at a time (the claimer takes a
 * single seat-order group per lease, and leasing removes the slot from the
 * pending pool, so sequential claims visit distinct groups). Settling happens
 * only after every lease exists, so a requeueing settlement cannot be
 * re-claimed mid-loop.
 */
function claimAll(handle: DatabaseHandle): ClaimedBatch[] {
  const leases: ClaimedBatch[] = [];
  for (let index = 0; index < 8; index++) {
    const claim = claimNextBatch(handle.db, {
      workerId: 'worker-1',
      batchSize: 8,
      leaseTtlMs: 60_000,
      now: NOW,
      pilotProfile: 'default',
      pilotMc: 'off',
    });
    if (claim === null || claim.slots.length !== 1) throw new Error('expected one slot per lease');
    leases.push(claim);
  }
  return leases;
}

/** Resolves a win seat that never equals the scheduled focal seat. */
function otherSeat(focalSeat: number): number {
  return (focalSeat % 4) + 1;
}

it('claims larger seat groups on a coverage tie and then advances the experiment with fewer results', () => {
  const handle = openDatabase(':memory:');
  try {
    seedMinimalArchive(handle);
    const smaller = seedExperiment(handle, 24, 'one-per-group');
    const larger = seedExperiment(handle, 48, 'two-per-group');
    const claim = () =>
      claimNextBatch(handle.db, {
        workerId: 'selection-test',
        batchSize: 1,
        now: NOW,
        leaseTtlMs: 60_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
    const first = claim();
    const slot = first?.slots[0];
    if (!first || !slot) throw new Error('expected a claim from the tied experiments');
    expect(first.experiment.id).toBe(larger);
    completeBatch(handle.db, {
      leaseId: first.lease.id,
      now: NOW,
      results: [
        {
          slotId: slot.id,
          outcome: 'win',
          focalOutcome: 'win',
          winnerSeat: slot.focalSeat,
          turns: 2,
          durationMs: 1_000,
          endReason: 'natural',
          message: null,
        },
      ],
      interruptionReason: null,
    });
    expect(claim()?.experiment.id).toBe(smaller);
  } finally {
    handle.sqlite.close();
  }
});

describe('experimentProgress focal outcome accounting', () => {
  it('counts resolved slots from the focal perspective with conservative errors', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      const experimentId = seedExperiment(handle);
      const leases = claimAll(handle);
      leases.forEach((claim, index) => {
        const slot = claim.slots[0];
        if (slot === undefined) throw new Error('missing slot');
        let results: Parameters<typeof completeBatch>[1]['results'] = [
          {
            slotId: slot.id,
            outcome: 'win' as const,
            focalOutcome: 'win' as const,
            winnerSeat: slot.focalSeat,
            turns: 10,
            durationMs: 1000,
            endReason: 'natural',
            message: null,
          },
        ];
        if (index === 0) {
          // A global win by another seat: a focal loss, never a focal win.
          results = [
            {
              slotId: slot.id,
              outcome: 'win' as const,
              focalOutcome: 'loss' as const,
              winnerSeat: (slot.focalSeat % 4) + 1,
              turns: 10,
              durationMs: 1000,
              endReason: 'natural',
              message: null,
            },
          ];
        } else if (index === 2) {
          results = [
            {
              slotId: slot.id,
              outcome: 'draw' as const,
              focalOutcome: 'draw' as const,
              winnerSeat: null,
              turns: 10,
              durationMs: 1000,
              endReason: 'natural',
              message: null,
            },
          ];
        } else if (index === 3) {
          results = [
            {
              slotId: slot.id,
              outcome: 'timeout' as const,
              focalOutcome: 'timeout' as const,
              winnerSeat: null,
              turns: null,
              durationMs: 1000,
              endReason: 'adapter_watchdog',
              message: null,
            },
          ];
        }
        completeBatch(handle.db, {
          leaseId: claim.lease.id,
          now: NOW,
          results,
          interruptionReason: null,
        });
      });

      // Shape the last four resolved rows into the historical and defensive
      // forms the reader must classify without inventing seats.
      const shape = (
        slot: ClaimedSlot | undefined,
        patch: { outcome: string; focalOutcome: string | null; winnerSeat: number | null },
      ): void => {
        if (slot === undefined) throw new Error('missing slot');
        handle.db
          .update(gauntletExperimentSlots)
          .set(patch)
          .where(eq(gauntletExperimentSlots.id, slot.id))
          .run();
      };
      const claimed = handle.db
        .select({ id: gauntletExperimentSlots.id, focalSeat: gauntletExperimentSlots.focalSeat })
        .from(gauntletExperimentSlots)
        .where(eq(gauntletExperimentSlots.experimentId, experimentId))
        .orderBy(gauntletExperimentSlots.slotIndex)
        .all();
      // Legacy row: no recorded focal outcome; the immutable winner/seat
      // provenance derives a focal win.
      shape(claimed[4], {
        outcome: 'win',
        focalOutcome: null,
        winnerSeat: claimed[4]?.focalSeat ?? null,
      });
      // Legacy row: focal seat lost to another seat's global win.
      shape(claimed[5], {
        outcome: 'win',
        focalOutcome: null,
        winnerSeat: otherSeat(claimed[5]?.focalSeat ?? 1),
      });
      // Defensive raw global loss: a recorded error, never a natural loss.
      shape(claimed[6], { outcome: 'loss', focalOutcome: 'loss', winnerSeat: 1 });
      // Recorded error row.
      shape(claimed[7], { outcome: 'error', focalOutcome: null, winnerSeat: null });

      const progress = experimentProgress(handle.db, experimentId);
      if (progress === null) throw new Error('experiment missing');
      expect(progress.slots).toEqual({ total: 8, pending: 0, leased: 0, resolved: 8, failed: 0 });
      expect(progress.outcomes).toEqual({ wins: 2, losses: 2, draws: 1, timeouts: 1, errors: 2 });
      // Seat coverage reconciles with the resolved slot count.
      const covered = progress.seatCoverage.reduce((sum, row) => sum + row.resolved, 0);
      expect(covered).toBe(8);
      // Repeated reads are deterministic.
      const again = experimentProgress(handle.db, experimentId);
      expect(again?.outcomes).toEqual(progress.outcomes);
    } finally {
      handle.sqlite.close();
    }
  });

  it('never counts pending or failed slots as played outcomes', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      const experimentId = seedExperiment(handle);
      // Everything requeues: an interruption never invents results. All
      // leases exist before any settlement, so no slot is re-claimed
      // mid-loop.
      const leases = claimAll(handle);
      for (const claim of leases) {
        completeBatch(handle.db, {
          leaseId: claim.lease.id,
          now: NOW,
          results: [],
          interruptionReason: 'test interruption',
        });
      }
      const progress = experimentProgress(handle.db, experimentId);
      if (progress === null) throw new Error('experiment missing');
      expect(progress.slots.pending).toBe(8);
      expect(progress.outcomes).toEqual({ wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 });

      // A slot that exhausts its retry budget parks in `failed`: still no
      // played outcome.
      handle.db
        .update(gauntletExperimentSlots)
        .set({ state: 'failed', attempts: 99, lastError: 'retry budget exhausted' })
        .where(
          and(
            eq(gauntletExperimentSlots.experimentId, experimentId),
            eq(gauntletExperimentSlots.state, 'pending'),
            sql`${gauntletExperimentSlots.slotIndex} = 0`,
          ),
        )
        .run();
      const after = experimentProgress(handle.db, experimentId);
      if (after === null) throw new Error('experiment missing');
      expect(after.slots).toEqual({ total: 8, pending: 7, leased: 0, resolved: 0, failed: 1 });
      expect(after.outcomes).toEqual({ wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 });
    } finally {
      handle.sqlite.close();
    }
  });
});

/** Inserts one experiment row directly (pack FK already registered). */
function insertExperimentRow(
  handle: DatabaseHandle,
  overrides: Partial<typeof gauntletExperiments.$inferInsert> & { id: string; focalDeckId: string },
): void {
  handle.db
    .insert(gauntletExperiments)
    .values({
      packId: 'pack-progress',
      packDigest: 'c'.repeat(64),
      focalRevisionId: `rev-${overrides.focalDeckId}`,
      focalFunctionalHash: 'a'.repeat(64),
      engineBuild: 'test-engine',
      engineHome: '/tmp/forge',
      seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
      timeLimitPerGameMs: 120_000,
      rulesProfileJson: '{}',
      adapterVersion: '1',
      pilotProfile: 'default',
      pilotMc: 'off',
      experimentKey: `key-${overrides.id}`,
      targetGamesPerArchetype: 8,
      priority: 0,
      status: 'active',
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides,
    })
    .run();
}

describe('deck-scoped experiment reads', () => {
  it('scopes before the limit: targets behind 51 unrelated experiments are found', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      seedProgressPack(handle);
      handle.db
        .insert(decks)
        .values({
          id: 'target-deck',
          source: 'test',
          externalId: 'ext-target-deck',
          name: 'target-deck',
          visibility: 'public',
          format: 'commander',
          sourceUrl: null,
          status: 'active',
          currentRevisionId: 'rev-target-deck',
          lastSeenAt: NOW,
          lastSuccessAt: null,
          createdAt: NOW,
        })
        .run();
      handle.db
        .insert(deckRevisions)
        .values({
          id: 'rev-target-deck',
          deckId: 'target-deck',
          contentHash: 'content-target',
          functionalHash: 'd'.repeat(64),
          printingHash: 'printing-target',
          sourceUpdatedAt: null,
          observedAt: NOW,
          normalizationVersion: 'test-v1',
          rawRef: null,
          completeness: 'complete',
        })
        .run();
      // Two target experiments share priority and timestamp; the
      // lexicographically larger id is inserted first so only a
      // deterministic id tiebreak yields a stable order.
      insertExperimentRow(handle, {
        id: 'target-b',
        focalDeckId: 'target-deck',
        status: 'canceled',
      });
      insertExperimentRow(handle, {
        id: 'target-a',
        focalDeckId: 'target-deck',
        status: 'paused',
      });
      // 51 unrelated experiments, every one higher-priority than the targets.
      for (let index = 0; index < 51; index++) {
        insertExperimentRow(handle, {
          id: `unrelated-${String(index).padStart(2, '0')}`,
          focalDeckId: 'focal',
          priority: 500 + index,
        });
      }
      // The global list's default page hides both targets behind the
      // unrelated work.
      const globalPage = listExperiments(handle.db);
      expect(globalPage).toHaveLength(50);
      expect(globalPage.some((row) => row.focalDeckId === 'target-deck')).toBe(false);
      // The deck-scoped read filters in SQL BEFORE the limit and includes
      // paused/canceled work, with the id tiebreak making insertion order
      // irrelevant.
      const scoped = listExperimentsForDeck(handle.db, 'target-deck');
      expect(scoped.map((row) => row.id)).toEqual(['target-a', 'target-b']);
      expect(scoped.map((row) => row.status)).toEqual(['paused', 'canceled']);
      // A filter must see a matching row after a higher-priority page boundary.
      insertExperimentRow(handle, {
        id: 'hidden-match',
        focalDeckId: 'focal',
        pilotProfile: 'focal:custom:fixture',
      });
      expect(
        listExperimentsForDeck(handle.db, 'focal', { limit: 1, pilot: 'custom' }).map(
          (row) => row.id,
        ),
      ).toEqual(['hidden-match']);
      // An unrelated deck sees none of the target work.
      expect(
        listExperimentsForDeck(handle.db, 'focal').some((row) => row.id.startsWith('target')),
      ).toBe(false);
      // Direct identity resolution still reaches any experiment by id.
      expect(experimentProgress(handle.db, 'target-b')?.experiment.id).toBe('target-b');
      expect(experimentProgress(handle.db, 'target-a')?.experiment.id).toBe('target-a');
    } finally {
      handle.sqlite.close();
    }
  });

  it('global experiment ordering survives tied priorities and reversed insertion', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      seedProgressPack(handle);
      insertExperimentRow(handle, { id: 'zz-tied', focalDeckId: 'focal' });
      insertExperimentRow(handle, { id: 'aa-tied', focalDeckId: 'focal' });
      const rows = listExperiments(handle.db);
      const tied = rows.filter((row) => row.id.endsWith('-tied'));
      expect(tied.map((row) => row.id)).toEqual(['aa-tied', 'zz-tied']);
    } finally {
      handle.sqlite.close();
    }
  });

  it('allocation extension keeps one compatible key and its recorded slots', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      const experimentId = seedExperiment(handle);
      const before = experimentProgress(handle.db, experimentId);
      if (before === null) throw new Error('experiment missing');
      const input = {
        packId: 'pack-progress',
        packDigest: 'c'.repeat(64),
        seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
        focalDeckId: 'focal',
        focalRevisionId: 'rev-focal',
        focalFunctionalHash: 'a'.repeat(64),
        engineBuild: 'test-engine',
        engineHome: '/tmp/forge',
        adapterVersion: '1',
        rulesProfile: {},
        timeLimitPerGameMs: 120_000,
        pilotProfile: 'default',
        pilotMc: 'off',
        collectionMode: 'exploratory' as const,
        now: NOW,
        experimentKey: 'progress-key',
      };
      const extended = findOrCreateExperiment(handle.db, {
        ...input,
        targetGamesPerArchetype: 24,
      });
      expect(extended.created).toBe(false);
      expect(extended.experiment.id).toBe(experimentId);
      expect(extended.experiment.experimentKey).toBe('progress-key');
      expect(extended.experiment.targetGamesPerArchetype).toBe(24);
      // The recorded rows are untouched by extension.
      const after = experimentProgress(handle.db, experimentId);
      expect(after?.slots).toEqual(before.slots);
      expect(after?.outcomes).toEqual(before.outcomes);
    } finally {
      handle.sqlite.close();
    }
  });
});

it('retains all resolved telemetry across page boundaries but not outside the requested prefix', () => {
  const handle = openDatabase(':memory:');
  try {
    seedMinimalArchive(handle);
    const experimentId = seedExperiment(handle, 270);
    const slots = gauntletExperimentSlots;
    handle.db
      .update(slots)
      .set({ state: 'resolved', turns: 7, message: sql`'trace-' || ${slots.slotIndex}` })
      .where(and(eq(slots.experimentId, experimentId), sql`${slots.slotIndex} != 5`))
      .run();

    const observations = Array.from(iterateExperimentDiagnosticSlots(handle.db, experimentId, 265));
    expect(observations.map(({ message }) => message)).toEqual(
      Array.from({ length: 265 }, (_, index) => index)
        .filter((index) => index !== 5)
        .map((index) => `trace-${index}`),
    );
    expect(observations.find(({ message }) => message === 'trace-264')?.turns).toBe(7);
  } finally {
    handle.sqlite.close();
  }
});

describe('slot join provenance', () => {
  it('carries end reason and tested revision/runtime identity per row', () => {
    const handle = openDatabase(':memory:');
    try {
      seedMinimalArchive(handle);
      seedExperiment(handle);
      const leases = claimAll(handle);
      const endReasons = ['natural', 'adapter_watchdog', 'engine_clock', 'engine_crash'] as const;
      leases.forEach((claim, index) => {
        const slot = claim.slots[0];
        if (slot === undefined) throw new Error('missing slot');
        const endReason = endReasons[index % endReasons.length];
        if (endReason === undefined) throw new Error('missing end reason');
        completeBatch(handle.db, {
          leaseId: claim.lease.id,
          now: NOW,
          results: [
            endReason === 'natural'
              ? {
                  slotId: slot.id,
                  outcome: 'win' as const,
                  focalOutcome: 'win' as const,
                  winnerSeat: slot.focalSeat,
                  turns: 10,
                  durationMs: 1000,
                  endReason,
                  message: null,
                }
              : endReason === 'engine_crash'
                ? {
                    slotId: slot.id,
                    outcome: 'loss' as const,
                    focalOutcome: 'loss' as const,
                    winnerSeat: null,
                    turns: null,
                    durationMs: null,
                    endReason,
                    message: 'crash',
                  }
                : {
                    slotId: slot.id,
                    outcome: 'timeout' as const,
                    focalOutcome: 'timeout' as const,
                    winnerSeat: null,
                    turns: null,
                    durationMs: 120_000,
                    endReason,
                    message: null,
                  },
          ],
          interruptionReason: null,
        });
      });
      const joins = listGauntletSlotJoins(handle.db);
      expect(joins).toHaveLength(8);
      for (const join of joins) {
        expect(join.experimentKey).toBe('progress-key');
        expect(join.focalRevisionId).toBe('rev-focal');
        expect(join.focalFunctionalHash).toBe('a'.repeat(64));
        expect(join.packId).toBe('pack-progress');
        expect(join.packDigest).toBe('c'.repeat(64));
        expect(join.engineBuild).toBe('test-engine');
        expect(join.adapterVersion).toBe('1');
        expect(join.pilotProfile).toBe('default');
        expect(join.pilotMc).toBe('off');
        // Slots record end reasons; the quality-flags side of trial
        // provenance simply does not exist for slots and stays null.
        expect(join.qualityFlags).toBeNull();
        expect(join.endReason).not.toBeNull();
      }
      const byEndReason = new Map(joins.map((join) => [join.endReason, join]));
      expect(byEndReason.get('natural')?.focalOutcome).toBe('win');
      expect(byEndReason.get('adapter_watchdog')?.focalOutcome).toBe('timeout');
      expect(byEndReason.get('engine_clock')?.focalOutcome).toBe('timeout');
      // A crash records the ledger's raw-loss error signal under an
      // explicit engine_crash end reason; coverage classes it as an error.
      expect(byEndReason.get('engine_crash')?.focalOutcome).toBe('loss');
      expect(byEndReason.get('engine_crash')?.outcome).toBe('loss');
      // Watchdog versus engine-clock censoring stays distinguishable.
      expect(byEndReason.has('adapter_watchdog')).toBe(true);
      expect(byEndReason.has('engine_clock')).toBe(true);
    } finally {
      handle.sqlite.close();
    }
  });
});
