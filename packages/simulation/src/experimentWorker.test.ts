import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  RunBatchRequest,
  BatchRunResult,
  EngineProbeResult,
  ValidateDeckRequest,
} from './adapter.js';
import type { SimulationEngineAdapter } from './adapter.js';
import type { DeckForgeValidation } from './cardsfolder.js';
import type { ParsedSimOutput } from './consoleParser.js';
import {
  isTransientDbError,
  runExperimentWorker,
  startLeaseHeartbeat,
} from './experimentWorker.js';
import {
  claimNextBatch,
  closeDatabase,
  completeBatch,
  deckCards,
  deckRevisions,
  decks,
  ensureExperimentSlots,
  findOrCreateExperiment,
  getExperiment,
  heartbeatLease,
  listBenchmarkScenarios,
  openDatabase,
  reapExpiredLeases,
  registerBenchmarkPack,
  setExperimentStatus,
  setExperimentTarget,
  type DatabaseHandle,
} from '@moxfield-companion/storage';
import {
  computeGauntletExperimentKey,
  TRIAL_BALANCED_24_SEAT_POLICY,
} from '@moxfield-companion/domain';

const FOCAL_ID = 'focal-1';
const FOCAL_REV = 'rev-focal-1';
const FOCAL_HASH = 'a'.repeat(64);
const OPP_HASH = 'b'.repeat(64);
const OPPONENTS = ['opp-1', 'opp-2', 'opp-3'];

interface SeedOptions {
  scenarioCount: number;
  target: number;
  /** Distinguishes packs when a test seeds more than one experiment. */
  digestSuffix?: string;
  binding?: { adapterVersion: string; pilotProfile: string };
  opponents?: Array<{ deckId: string; revisionId: string; functionalHash: string }>;
}

function seedArchive(handle: DatabaseHandle): void {
  const insertDeck = (id: string, name: string, hash: string): void => {
    handle.db
      .insert(decks)
      .values({
        id,
        source: 'test',
        externalId: `ext-${id}`,
        name,
        visibility: 'public',
        format: 'commander',
        sourceUrl: null,
        status: 'active',
        currentRevisionId: `rev-${id}`,
        lastSeenAt: '2026-01-01T00:00:00Z',
        lastSuccessAt: null,
        createdAt: '2026-01-01T00:00:00Z',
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
        observedAt: '2026-01-01T00:00:00Z',
        normalizationVersion: 'test-v1',
        rawRef: null,
        completeness: 'complete',
      })
      .run();
    // The converter refuses a deck without a commander board; give every
    // deck a legal minimal shape (1 commander + 1 mainboard card).
    handle.db
      .insert(deckCards)
      .values([
        {
          id: `card-${id}-cmd`,
          revisionId: `rev-${id}`,
          board: 'commanders',
          quantity: 1,
          oracleId: null,
          printingId: null,
          rawName: `Commander of ${name}`,
          canonicalName: null,
          setCode: 'dds',
          collectorNumber: null,
        },
        {
          id: `card-${id}-mb`,
          revisionId: `rev-${id}`,
          board: 'mainboard',
          quantity: 99,
          oracleId: null,
          printingId: null,
          rawName: 'Island',
          canonicalName: null,
          setCode: 'dds',
          collectorNumber: null,
        },
      ])
      .run();
  };
  insertDeck(FOCAL_ID, 'Focal Deck', FOCAL_HASH);
  OPPONENTS.forEach((id, index) => insertDeck(id, `Opp ${String(index + 1)}`, OPP_HASH));
}

function seedExperiment(handle: DatabaseHandle, options: SeedOptions): string {
  const opponents =
    options.opponents ??
    OPPONENTS.map((deckId) => ({
      deckId,
      revisionId: `rev-${deckId}`,
      functionalHash: OPP_HASH,
    }));
  const scenarios = Array.from({ length: options.scenarioCount }, (_, index) => ({
    slug: `scenario-${String(index)}`,
    archetype: 'aggro',
    opponentDeckIds: opponents.map(({ deckId }) => deckId),
    opponents,
  }));
  const pack = registerBenchmarkPack(handle.db, {
    id: `pack-worker-${String(options.scenarioCount)}x${String(options.target)}${options.digestSuffix ?? ''}`,
    name: 'Worker test pack',
    digest: `d${options.digestSuffix ?? ''}`.padEnd(64, 'd'),
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    createdAt: '2026-01-01T00:00:00Z',
    scenarios,
  });
  const { pilotProfile, adapterVersion } = options.binding ?? {
    pilotProfile: 'default',
    adapterVersion: '1',
  };
  const { experiment } = findOrCreateExperiment(handle.db, {
    packId: pack.id,
    packDigest: pack.digest,
    focalDeckId: FOCAL_ID,
    focalRevisionId: FOCAL_REV,
    focalFunctionalHash: FOCAL_HASH,
    engineBuild: 'test-engine',
    engineHome: '/fake',
    seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
    timeLimitPerGameMs: 120_000,
    rulesProfile: {},
    adapterVersion,
    pilotProfile,
    pilotMc: 'off',
    collectionMode: 'exploratory',
    experimentKey: computeGauntletExperimentKey({
      packId: pack.id,
      packDigest: pack.digest,
      focalFunctionalHash: FOCAL_HASH,
      engineBuild: 'test-engine',
      seatPolicy: TRIAL_BALANCED_24_SEAT_POLICY,
      timeLimitPerGameMs: 120_000,
      rulesProfile: {},
      adapterVersion,
      pilotProfile,
      pilotMonteCarlo: 'off',
    }),
    targetGamesPerArchetype: options.target,
    now: '2026-01-01T00:00:00Z',
  });
  ensureExperimentSlots(
    handle.db,
    experiment,
    listBenchmarkScenarios(handle.db, pack.id),
    '2026-01-01T00:00:00Z',
  );
  return experiment.id;
}

interface FakeAdapterOptions {
  /** Play only this many games per call, then exit nonzero (crash shape). */
  crashAfter?: number;
  /** Apply crashAfter only to the first call (mid-batch crash once). */
  crashFirstCallOnly?: boolean;
  /** Milliseconds the fake batch occupies a worker. */
  delayMs?: number;
  /** Delay only the first call (straggler shape: one long batch). */
  slowFirstCallMs?: number;
}

function workerFakeAdapter(options: FakeAdapterOptions = {}): SimulationEngineAdapter & {
  calls: RunBatchRequest[];
  maxConcurrent: () => number;
} {
  const calls: RunBatchRequest[] = [];
  let active = 0;
  let peak = 0;
  const probe: EngineProbeResult = {
    ok: true,
    home: '/fake',
    jar: '/fake/forge.jar',
    build: 'test-engine',
    cardFiles: 10,
    detail: null,
  };
  const validation: DeckForgeValidation = { valid: true, unknownCards: [], unknownSets: [] };
  const adapter = {
    engineLocation: { home: '/fake', jar: '/fake/forge.jar', jarVersion: 'test-engine' },
    pilotOptions: { profile: '', monteCarlo: 'off' as const },
    probe: async (): Promise<EngineProbeResult> => probe,
    validateDeck: async (_request: ValidateDeckRequest): Promise<DeckForgeValidation> => validation,
    runBatch: async (request: RunBatchRequest): Promise<BatchRunResult> => {
      calls.push(request);
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (options.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        if (options.slowFirstCallMs !== undefined && calls.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, options.slowFirstCallMs));
        }
        const effectiveCrash =
          options.crashAfter !== undefined &&
          options.crashFirstCallOnly === true &&
          calls.length > 1
            ? undefined
            : options.crashAfter;
        const played =
          effectiveCrash === undefined ? request.games : Math.min(effectiveCrash, request.games);
        const lines: string[] = [];
        for (let i = 0; i < played; i++) {
          const winnerSeat = (((request.seed ?? 0) + i) % 4) + 1;
          lines.push(
            `Game Result: Game ${String(i + 1)} ended in ${String(1000 + i)} ms. Ai(${String(winnerSeat)})-Winner has won!`,
          );
        }
        const parsed: ParsedSimOutput = {
          engineBuild: 'test-engine',
          games: lines.map((line, index) => {
            const match = /Game (\d+) ended in (\d+) ms\. Ai\((\d+)\)/.exec(line);
            return {
              gameNumber: Number(match?.[1] ?? index + 1),
              winnerSeat: Number(match?.[3] ?? 1),
              winnerLabel: 'Winner',
              seatLabels: [],
              turns: 10,
              durationMs: Number(match?.[2] ?? 1000),
              resultText: line,
              endReason: 'natural' as const,
            };
          }),
          unsupportedCards: [],
          incompleteBlocks: 0,
        };
        const crashed = effectiveCrash !== undefined && played < request.games;
        return {
          parsed,
          exitCode: crashed ? 1 : 0,
          killed: false,
          wallMs: played * 10,
          stdout: '',
          stderr: '',
        };
      } finally {
        active -= 1;
      }
    },
    stop: (): void => {},
    calls,
    maxConcurrent: (): number => peak,
  };
  return adapter;
}

interface SlotRow {
  id: string;
  slot_index: number;
  state: string;
  focal_seat: number;
  outcome: string | null;
  attempts: number;
}

function slotRows(handle: DatabaseHandle): SlotRow[] {
  return handle.sqlite
    .prepare(
      'SELECT id, slot_index, state, focal_seat, outcome, attempts FROM gauntlet_experiment_slots ORDER BY slot_index',
    )
    .all() as SlotRow[];
}

describe('runExperimentWorker', () => {
  it('keeps the last complete progress snapshot on a focal watchdog without inventing a winner', async () => {
    const handle = openDatabase(':memory:');
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-worker-progress-'));
    try {
      seedArchive(handle);
      const binding = {
        adapterVersion: 'forge-focal-v1:exact',
        pilotProfile: 'focal:custom:exact',
      };
      seedExperiment(handle, { scenarioCount: 1, target: 1, binding });
      const progress = {
        turn: 32,
        phase: 'MAIN1',
        activePlayer: 'Seat 2',
        priorityPlayer: 'Seat 1',
        stackEventsThisPhase: 6,
        lastStackAction: { turn: 32, phase: 'MAIN1', kind: 'resolved', card: 'Dark Ritual' },
        recastRejections: [
          {
            turn: 32,
            phase: 'MAIN1',
            planId: 'recipe',
            kind: 'CAST_RESTRICTION',
            card: 'Sphere of Resistance',
          },
        ],
        engineExits: [
          {
            turn: 31,
            phase: 'MAIN2',
            card: 'Forensic Gadgeteer',
            to: 'Graveyard',
            resolvingCard: 'Diabolic Edict',
          },
        ],
        lastPilotAction: {
          turn: 29,
          phase: 'MAIN2',
          decision: { planId: 'recipe', kind: 'RECAST_DEPLOY', card: "Sensei's Divining Top" },
        },
        verifiedActions: [
          {
            turn: 27,
            phase: 'UPKEEP',
            decision: {
              planId: 'recipe',
              kind: 'LOOP_RECOVERY_UPKEEP_RESOLVED',
              card: 'Basalt Monolith',
            },
          },
          {
            turn: 27,
            phase: 'MAIN1',
            decision: { planId: 'recipe', kind: 'LOOP_PAYOFF_RESOLVED', card: 'Walking Ballista' },
          },
        ],
        setup: [
          {
            turn: 32,
            phase: 'MAIN1',
            planId: 'recipe',
            stage: 'DEPLOY',
            status: 'ENGINE_OFFERED',
            card: 'Basalt Monolith',
          },
          {
            turn: 31,
            phase: 'MAIN1',
            planId: 'recipe',
            stage: 'TUTOR',
            status: 'ENGINE_SEED_OFFERED',
            card: 'Basalt Monolith',
          },
        ],
      };
      const adapter = {
        ...workerFakeAdapter(),
        focalExecution: binding,
        async runBatch(): Promise<BatchRunResult> {
          return {
            parsed: {
              engineBuild: 'test-engine',
              games: [],
              unsupportedCards: [],
              incompleteBlocks: 0,
            },
            exitCode: null,
            killed: true,
            slotWatchdogExpired: true,
            stdout: [
              'PILOT_PROGRESS {"turn":20,"stackEventsThisPhase":0}',
              `PILOT_PROGRESS ${JSON.stringify(progress)}`,
              'PILOT_PROGRESS {"turn":33}',
              'PILOT_PROGRESS {"turn":34,"stackEventsThisPhase":0}', // killed before newline
            ].join('\n'),
            stderr: '',
            wallMs: 120_000,
          };
        },
      };
      await runExperimentWorker(handle, adapter, {
        parallel: 1,
        batchSize: 1,
        runDir,
        pilotProfile: binding.pilotProfile,
        pilotMc: 'off',
      });
      const row = handle.sqlite
        .prepare(
          'SELECT focal_outcome, winner_seat, turns, end_reason, message FROM gauntlet_experiment_slots',
        )
        .get() as { message: string };
      expect(row).toMatchObject({
        focal_outcome: 'timeout',
        winner_seat: null,
        turns: 32,
        end_reason: 'watchdog',
      });
      expect(JSON.parse(row.message)).toMatchObject({ progress });
    } finally {
      closeDatabase(handle);
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('only claims the matching focal runtime and stages both revisions of a mirrored deck for every seat', async () => {
    const handle = openDatabase(':memory:');
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-worker-binding-'));
    try {
      seedArchive(handle);
      const historical = 'historical-focal';
      const oldHash = 'c'.repeat(64);
      handle.sqlite
        .prepare(
          `INSERT INTO deck_revisions
        (id, deck_id, content_hash, functional_hash, printing_hash, observed_at, normalization_version, completeness)
        SELECT ?, deck_id, 'old-content', ?, 'old-printing', observed_at, normalization_version, completeness
        FROM deck_revisions WHERE id = ?`,
        )
        .run(historical, oldHash, FOCAL_REV);
      handle.sqlite
        .prepare(
          `INSERT INTO deck_cards
        (id, revision_id, board, quantity, raw_name)
        SELECT 'old-' || id, ?, board, quantity, CASE WHEN board = 'mainboard' THEN 'Swamp' ELSE raw_name END
        FROM deck_cards WHERE revision_id = ?`,
        )
        .run(historical, FOCAL_REV);
      const binding = {
        adapterVersion: 'forge-focal-v1:exact',
        pilotProfile: 'focal:custom:exact',
      };
      seedExperiment(handle, {
        scenarioCount: 1,
        target: 4,
        binding,
        opponents: [
          { deckId: FOCAL_ID, revisionId: historical, functionalHash: oldHash },
          ...OPPONENTS.slice(1).map((deckId) => ({
            deckId,
            revisionId: `rev-${deckId}`,
            functionalHash: OPP_HASH,
          })),
        ],
      });
      const opts = {
        parallel: 2,
        batchSize: 1,
        runDir,
        pilotProfile: binding.pilotProfile,
        pilotMc: 'off',
      };
      await expect(
        runExperimentWorker(handle, workerFakeAdapter(), { ...opts, pilotProfile: 'default' }),
      ).resolves.toMatchObject({ slotsRecorded: 0 });
      for (const other of [
        { ...binding, adapterVersion: 'changed-launcher' },
        { ...binding, pilotProfile: 'focal:custom:changed-recipes' },
        { ...binding, pilotProfile: 'focal:stock' },
      ]) {
        await expect(
          runExperimentWorker(
            handle,
            { ...workerFakeAdapter(), focalExecution: other },
            { ...opts, pilotProfile: other.pilotProfile },
          ),
        ).resolves.toMatchObject({ slotsRecorded: 0 });
      }
      const captured: number[] = [];
      const adapter = {
        ...workerFakeAdapter(),
        focalExecution: binding,
        async runBatch(request: RunBatchRequest): Promise<BatchRunResult> {
          const seat = request.focalSeat ?? 0;
          captured.push(seat);
          const inputs = request.deckFiles.map((file) =>
            fs.readFileSync(path.join(request.deckDir, file), 'utf8'),
          );
          expect(inputs[seat - 1]).toContain('99 Island');
          expect(inputs.filter((input) => input.includes('99 Swamp'))).toHaveLength(1);
          expect(new Set(request.deckFiles).size).toBe(4);
          expect(request.games).toBe(1);
          expect(request.timeLimitPerGameMs).toBe(120_000);
          return {
            parsed: {
              engineBuild: 'test-engine',
              games: [],
              unsupportedCards: [],
              incompleteBlocks: 0,
            },
            exitCode: null,
            killed: true,
            slotWatchdogExpired: true,
            stdout: '',
            stderr: '',
            wallMs: 120_000,
          };
        },
      };
      const result = await runExperimentWorker(handle, adapter, opts);
      expect(result).toMatchObject({ slotsRecorded: 4, slotsRequeued: 0 });
      expect(captured.sort()).toEqual([1, 2, 3, 4]);
      expect(
        handle.sqlite
          .prepare(
            `SELECT DISTINCT outcome, focal_outcome, winner_seat, end_reason, attempts
        FROM gauntlet_experiment_slots`,
          )
          .all(),
      ).toEqual([
        {
          outcome: 'timeout',
          focal_outcome: 'timeout',
          winner_seat: null,
          end_reason: 'watchdog',
          attempts: 1,
        },
      ]);
    } finally {
      closeDatabase(handle);
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('resolves every slot, recording its preassigned seat and rotation provenance', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 8 });
      const adapter = workerFakeAdapter();
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 2,
        batchSize: 2,
        runDir: '/tmp/worker-test-a',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.stoppedBecause).toBe('drained');
      expect(result.slotsRecorded).toBe(8);
      const rows = slotRows(handle);
      expect(rows).toHaveLength(8);
      expect(rows.every((row) => row.state === 'resolved')).toBe(true);
      // 8 slots cycle through 8 distinct permutations: focal seats pair up.
      expect(rows.map((row) => row.focal_seat).sort()).toEqual([1, 1, 2, 2, 3, 3, 4, 4]);
      expect(rows.every((row) => row.outcome !== null)).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });

  it('exceeds scenario-count concurrency when pending groups allow it', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 24 });
      const adapter = workerFakeAdapter({ delayMs: 25 });
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 8,
        batchSize: 1,
        runDir: '/tmp/worker-test-b',
        pollIntervalMs: 5,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.slotsRecorded).toBe(24);
      // One scenario would cap a per-scenario scheduler at 1; the global
      // pool reaches the configured 8 (remediation brief §8).
      expect(adapter.maxConcurrent()).toBe(8);
    } finally {
      closeDatabase(handle);
    }
  });

  it('groups same-permutation slots into fixed-order batches of the requested size', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 96 });
      const adapter = workerFakeAdapter();
      await runExperimentWorker(handle, adapter, {
        parallel: 4,
        batchSize: 50,
        runDir: '/tmp/worker-test-c',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      // 96 slots → 24 permutation groups × 4 slots each; batch size 50
      // never splits a group below its natural size here.
      expect(adapter.calls).toHaveLength(24);
      for (const call of adapter.calls) {
        expect(call.games).toBe(4);
        expect(call.deckFiles).toHaveLength(4);
      }
    } finally {
      closeDatabase(handle);
    }
  });

  it('requeues unresolved slots after a mid-batch crash, then completes them', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      // 96 slots → permutation groups of 4; the first batch crashes after
      // 2 games: 2 slots resolve, 2 requeue and succeed on retry.
      seedExperiment(handle, { scenarioCount: 1, target: 96 });
      const crashingOnce = workerFakeAdapter({ crashAfter: 2, crashFirstCallOnly: true });
      const result = await runExperimentWorker(handle, crashingOnce, {
        parallel: 1,
        batchSize: 50,
        runDir: '/tmp/worker-test-d',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.slotsRecorded).toBe(96);
      expect(result.slotsRequeued).toBe(2);
      const rows = slotRows(handle);
      expect(rows.every((row) => row.state === 'resolved')).toBe(true);
      expect(rows.filter((row) => row.attempts === 2)).toHaveLength(2);
      expect(rows.filter((row) => row.attempts === 1)).toHaveLength(94);
    } finally {
      closeDatabase(handle);
    }
  });

  it('a straggler batch does not stop other workers from claiming queued work', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      // Deck A contributes one slot whose batch stalls 400ms (a long combo
      // game); deck B queues eight fast slots. With parallel 2 the second
      // loop must keep resolving B's batches while A's straggler runs.
      seedExperiment(handle, { scenarioCount: 1, target: 1, digestSuffix: '-a' });
      seedExperiment(handle, { scenarioCount: 1, target: 8, digestSuffix: '-b' });
      const adapter = workerFakeAdapter({ slowFirstCallMs: 400 });
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 2,
        batchSize: 4,
        runDir: '/tmp/worker-test-g',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.slotsRecorded).toBe(9);
      expect(result.slotsFailed).toBe(0);
      expect(slotRows(handle).every((row) => row.state === 'resolved')).toBe(true);
      // The pool's peak concurrency proves the straggler did not serialize
      // the workers: both loops held batches at the same time.
      expect(adapter.maxConcurrent()).toBe(2);
    } finally {
      closeDatabase(handle);
    }
  });

  it('never records the same slot twice (duplicate delivery is a no-op)', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 2 });
      // Two slots carry two different seat permutations, so each claim
      // takes one slot; deliver every lease's results twice.
      let totalRecorded = 0;
      let totalDuplicates = 0;
      for (let round = 0; round < 2; round++) {
        const claimed = claimNextBatch(handle.db, {
          workerId: 'test-worker',
          batchSize: 2,
          now: '2026-01-01T00:00:00Z',
          leaseTtlMs: 60_000,
          pilotProfile: 'default',
          pilotMc: 'off',
        });
        expect(claimed).not.toBeNull();
        const lease = claimed?.lease;
        const slots = claimed?.slots ?? [];
        if (lease === undefined || slots.length !== 1) {
          throw new Error('claim failed in test setup');
        }
        const results = slots.map((slot) => ({
          slotId: slot.id,
          outcome: 'win' as const,
          focalOutcome: 'win' as const,
          winnerSeat: slot.focalSeat,
          turns: 5,
          durationMs: 1000,
          endReason: 'natural',
          message: 'test',
        }));
        const first = completeBatch(handle.db, {
          leaseId: lease.id,
          now: '2026-01-01T00:00:59Z',
          results,
          interruptionReason: null,
        });
        expect(first.recorded).toBe(1);
        const second = completeBatch(handle.db, {
          leaseId: lease.id,
          now: '2026-01-01T00:02:00Z',
          results,
          interruptionReason: null,
        });
        expect(second.recorded).toBe(0);
        expect(second.duplicates).toBe(1);
        totalRecorded += first.recorded;
        totalDuplicates += second.duplicates;
      }
      expect(totalRecorded).toBe(2);
      expect(totalDuplicates).toBe(2);
      expect(slotRows(handle).every((row) => row.state === 'resolved')).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });

  it('never claims experiments from a different AI pilot era (ADR-0010)', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      // seedExperiment stores pilot_profile 'default' / pilot_mc 'off'.
      seedExperiment(handle, { scenarioCount: 1, target: 2 });
      const otherEra = claimNextBatch(handle.db, {
        workerId: 'hardest-worker',
        batchSize: 2,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 60_000,
        pilotProfile: 'Hardest',
        pilotMc: 'off',
      });
      expect(otherEra).toBeNull();
      const ownEra = claimNextBatch(handle.db, {
        workerId: 'default-worker',
        batchSize: 2,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 60_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(ownEra).not.toBeNull();
      // A same-era worker makes progress; the other-era worker got nothing.
      expect(ownEra?.slots.length ?? 0).toBeGreaterThan(0);
    } finally {
      closeDatabase(handle);
    }
  });

  it('reclaims expired leases and leaves exactly one terminal result per slot', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 1 });
      const claimed = claimNextBatch(handle.db, {
        workerId: 'dead-worker',
        batchSize: 1,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 1_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(claimed).not.toBeNull();
      // Simulate the worker dying: time passes, the lease expires.
      const reap = reapExpiredLeases(handle.db, '2026-01-01T01:00:00Z');
      expect(reap.expiredLeases).toBe(1);
      expect(reap.requeuedSlots).toBe(1);
      expect(slotRows(handle)[0]?.state).toBe('pending');

      const adapter = workerFakeAdapter();
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 1,
        batchSize: 1,
        runDir: '/tmp/worker-test-e',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.slotsRecorded).toBe(1);
      const rows = slotRows(handle);
      expect(rows.filter((row) => row.state === 'resolved')).toHaveLength(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('parks a slot as failed once its retry budget is exhausted', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 1 });
      // Every batch plays zero games: slots requeue until the budget is
      // spent, then park as failed and the drain exits.
      for (let round = 0; round < 3; round++) {
        await runExperimentWorker(handle, workerFakeAdapter({ crashAfter: 0 }), {
          parallel: 1,
          batchSize: 1,
          runDir: '/tmp/worker-test-f',
          pollIntervalMs: 10,
          pilotProfile: 'default',
          pilotMc: 'off',
        });
      }
      const rows = slotRows(handle);
      expect(rows[0]?.state).toBe('failed');
      // The budget case evaluates at requeue time: five claims bump the
      // counter to 5, and the fifth requeue parks the slot.
      expect(rows[0]?.attempts).toBe(5);
    } finally {
      closeDatabase(handle);
    }
  });

  it('skips paused experiments while draining other work', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      const pausedId = seedExperiment(handle, { scenarioCount: 1, target: 4 });
      setExperimentStatus(handle.db, pausedId, 'paused', '2026-01-01T00:00:30Z');
      const adapter = workerFakeAdapter();
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 2,
        batchSize: 2,
        runDir: '/tmp/worker-test-g',
        pollIntervalMs: 10,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      expect(result.batchesRun).toBe(0);
      expect(slotRows(handle).every((row) => row.state === 'pending')).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });

  it('adds only missing slots when an experiment extends', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      const experimentId = seedExperiment(handle, { scenarioCount: 2, target: 4 });
      const experiment = getExperiment(handle.db, experimentId);
      if (experiment === undefined) {
        throw new Error('seed failed');
      }
      const before = slotRows(handle);
      expect(before).toHaveLength(8); // 2 scenarios × 4 slots
      const firstIds = new Set(before.map((row) => row.id));

      setExperimentTarget(handle.db, experimentId, 6, '2026-01-01T01:00:00Z');
      const inserted = ensureExperimentSlots(
        handle.db,
        { ...experiment, targetGamesPerArchetype: 6 },
        listBenchmarkScenarios(handle.db, experiment.packId),
        '2026-01-01T01:00:00Z',
      );
      expect(inserted).toBe(4); // 2 scenarios × 2 new slots
      const after = slotRows(handle);
      expect(after).toHaveLength(12);
      expect(after.filter((row) => firstIds.has(row.id))).toHaveLength(8);
      // The original slots keep their indices and seat assignments.
      for (const original of before) {
        const still = after.find((row) => row.id === original.id);
        expect(still?.slot_index).toBe(original.slot_index);
        expect(still?.focal_seat).toBe(original.focal_seat);
      }
    } finally {
      closeDatabase(handle);
    }
  });

  it('materializes standard-scale slot counts beyond the SQLite bind limit', () => {
    // 2 scenarios × 2,000 slots = 4,000 rows ≈ 36,000 bind variables: a
    // single INSERT would fail with "too many SQL variables"; chunked
    // inserts must materialize every slot exactly once.
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      const experimentId = seedExperiment(handle, { scenarioCount: 2, target: 2_000 });
      expect(slotRows(handle)).toHaveLength(4_000);

      // Idempotent: a second pass inserts nothing.
      const experiment = getExperiment(handle.db, experimentId);
      if (experiment === undefined) {
        throw new Error('seed failed');
      }
      const again = ensureExperimentSlots(
        handle.db,
        experiment,
        listBenchmarkScenarios(handle.db, experiment.packId),
        '2026-01-01T01:00:00Z',
      );
      expect(again).toBe(0);
      expect(slotRows(handle)).toHaveLength(4_000);
    } finally {
      closeDatabase(handle);
    }
  });
});

describe('lease heartbeat resilience', () => {
  it('extends a live lease but cannot revive it at its expiry', () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 2 });
      const claimed = claimNextBatch(handle.db, {
        workerId: 'heartbeat-test',
        batchSize: 1,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 60_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      const leaseId = claimed?.lease.id;
      if (leaseId === undefined) {
        throw new Error('claim failed in test setup');
      }
      expect(heartbeatLease(handle.db, leaseId, '2026-01-01T00:00:10Z', 60_000)).toBe(true);
      expect(heartbeatLease(handle.db, leaseId, '2026-01-01T00:01:10Z', 60_000)).toBe(false);
      expect(reapExpiredLeases(handle.db, '2026-01-01T00:01:10Z').requeuedSlots).toBe(1);
    } finally {
      closeDatabase(handle);
    }
  });

  it('keeps ticking and warns through transient heartbeat failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 1 });
      const claimed = claimNextBatch(handle.db, {
        workerId: 'heartbeat-test',
        batchSize: 1,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 60_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      });
      const leaseId = claimed?.lease.id;
      if (leaseId === undefined) {
        throw new Error('claim failed in test setup');
      }
      // The first two update calls throw (contention), then recover.
      const busy = (): never => {
        throw new Error('database is locked');
      };
      const update = vi
        .spyOn(handle.db, 'update')
        .mockImplementationOnce(busy)
        .mockImplementationOnce(busy);
      const warnings: string[] = [];
      const stopHeartbeat = startLeaseHeartbeat(handle.db, leaseId, {
        ttlMs: 60_000,
        intervalMs: 10,
        now: () => new Date(Date.now()).toISOString(),
        onWarning: (message) => warnings.push(message),
      });
      await vi.advanceTimersByTimeAsync(35);
      expect(warnings.length).toBe(2);
      expect(update).toHaveBeenCalledTimes(3);
      // Complete the lease behind the heartbeat's back: the next tick must
      // report the lost lease instead of silently extending nothing.
      const settlement = completeBatch(handle.db, {
        leaseId,
        now: new Date().toISOString(),
        results: [],
        interruptionReason: 'test teardown',
      });
      expect(settlement.requeued).toBe(1);
      update.mockClear();
      await vi.advanceTimersByTimeAsync(15);
      expect(update).toHaveBeenCalledTimes(1);
      expect(warnings.some((message) => message.includes('no longer active'))).toBe(true);
      stopHeartbeat();
    } finally {
      vi.useRealTimers();
      closeDatabase(handle);
    }
  });

  it('rejects late results after another worker reclaims the slot', () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 1 });
      const options = {
        workerId: 'lost-lease-test',
        batchSize: 1,
        now: '2026-01-01T00:00:00Z',
        leaseTtlMs: 60_000,
        pilotProfile: 'default',
        pilotMc: 'off',
      };
      const original = claimNextBatch(handle.db, options);
      const slot = original?.slots[0];
      if (original === null || slot === undefined) {
        throw new Error('claim failed in test setup');
      }
      expect(reapExpiredLeases(handle.db, '2026-01-01T01:00:00Z').expiredLeases).toBe(1);
      const current = claimNextBatch(handle.db, {
        ...options,
        workerId: 'replacement-worker',
        now: '2026-01-01T01:00:00Z',
      });
      if (current === null) {
        throw new Error('reclaim failed in test setup');
      }
      expect(current.slots.map((row) => row.id)).toEqual([slot.id]);
      const delivery = {
        now: '2026-01-01T01:00:30Z',
        results: [
          {
            slotId: slot.id,
            outcome: 'win' as const,
            focalOutcome: 'win' as const,
            winnerSeat: slot.focalSeat,
            turns: 5,
            durationMs: 1000,
            endReason: 'natural',
            message: null,
          },
        ],
        interruptionReason: null,
      };
      expect(completeBatch(handle.db, { ...delivery, leaseId: original.lease.id })).toMatchObject({
        leaseLost: true,
        recorded: 0,
      });
      expect(slotRows(handle)[0]).toMatchObject({ state: 'leased', outcome: null, attempts: 2 });
      expect(completeBatch(handle.db, { ...delivery, leaseId: current.lease.id }).recorded).toBe(1);
      expect(slotRows(handle)[0]).toMatchObject({ state: 'resolved', outcome: 'win' });
    } finally {
      closeDatabase(handle);
    }
  });
});

describe('transient database errors', () => {
  it('recognizes contention errors and nothing else', () => {
    expect(isTransientDbError(new Error('SQLITE_BUSY: database is locked'))).toBe(true);
    expect(isTransientDbError(new Error('database is locked'))).toBe(true);
    const cause = Object.assign(new Error('wrapped SQLite error'), {
      code: 'SQLITE_BUSY_SNAPSHOT',
    });
    expect(isTransientDbError(new Error('Failed query', { cause }))).toBe(true);
    expect(isTransientDbError(new Error('no such table: gauntlet_experiments'))).toBe(false);
    expect(isTransientDbError(new Error('constraint failed'))).toBe(false);
  });

  it('retries SQLite contention in scheduling and settlement without replaying games', async () => {
    const handle = openDatabase(':memory:');
    try {
      seedArchive(handle);
      seedExperiment(handle, { scenarioCount: 1, target: 2 });
      const busy = (): never => {
        throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
      };
      const transaction = vi.spyOn(handle.db, 'transaction').mockImplementationOnce(busy);
      const adapter = workerFakeAdapter();
      const runBatch = adapter.runBatch.bind(adapter);
      vi.spyOn(adapter, 'runBatch').mockImplementationOnce(async (request) => {
        const result = await runBatch(request);
        transaction.mockImplementationOnce(busy);
        return result;
      });
      const warnings: string[] = [];
      const result = await runExperimentWorker(handle, adapter, {
        parallel: 1,
        batchSize: 1,
        runDir: '/tmp/worker-test-busy',
        pollIntervalMs: 1,
        pilotProfile: 'default',
        pilotMc: 'off',
        onWarning: (message) => warnings.push(message),
      });
      expect(result.stoppedBecause).toBe('drained');
      expect(result.slotsRecorded).toBe(2);
      expect(adapter.calls).toHaveLength(2);
      expect(slotRows(handle).map((row) => row.attempts)).toEqual([1, 1]);
      expect(warnings.some((message) => message.includes('transient database error'))).toBe(true);
      expect(
        warnings.some((message) => message.includes('completeBatch hit transient contention')),
      ).toBe(true);
    } finally {
      closeDatabase(handle);
    }
  });
});
