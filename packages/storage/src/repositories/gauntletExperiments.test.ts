import { describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { openDatabase } from '../db.js';
import type { DatabaseHandle } from '../db.js';
import { decks, deckRevisions, gauntletExperimentSlots } from '../schema.js';
import { listBenchmarkScenarios, registerBenchmarkPack } from './benchmarkPacks.js';
import {
  claimNextBatch,
  completeBatch,
  ensureExperimentSlots,
  experimentProgress,
  findOrCreateExperiment,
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

function seedExperiment(handle: DatabaseHandle): string {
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
    now: NOW,
    experimentKey: 'progress-key',
    targetGamesPerArchetype: 8,
  });
  ensureExperimentSlots(handle.db, experiment, listBenchmarkScenarios(handle.db, pack.id), NOW);
  return experiment.id;
}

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
