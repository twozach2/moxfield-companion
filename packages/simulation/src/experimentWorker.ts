import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  claimNextBatch,
  completeBatch,
  countActiveLeases,
  getBenchmarkPack,
  getExperiment,
  heartbeatLease,
  listBenchmarkScenarios,
  reapExpiredLeases,
  type SlotResult,
} from '@moxfield-companion/storage';
import { deriveGauntletSeed } from '@moxfield-companion/domain';
import type { GauntletDeckInput } from './benchmark.js';
import { stageDeckFile } from './benchmark.js';
import { loadGauntletDeck } from './deckSource.js';
import type { SimulationEngineAdapter } from './adapter.js';
import type { EngineGameRecord } from './consoleParser.js';

/**
 * Global experiment worker (remediation brief §4.1): one long-lived
 * controller owning a bounded pool of engine workers. Workers claim
 * preassigned slot groups — across ALL active experiments and scenarios —
 * so a slow combo batch never starves other decks, and per-scenario
 * scheduling never caps concurrency below the configured worker count.
 *
 * Slots are the durable unit: results persist per slot in short
 * transactions; a crashed, unsupported, or watchdog-killed batch requeues
 * its unresolved slots (bounded by the slot retry budget) instead of
 * fabricating per-game timeouts; the engine-clock classification decides
 * what counts as resolved (outcome semantics v2).
 */
export interface ExperimentWorkerOptions {
  /** Global engine-process cap shared across every experiment. */
  parallel: number;
  /** Maximum slots per engine batch (one same-permutation group). */
  batchSize: number;
  /** Exit when no claimable work remains and no lease is active (default true). */
  drain?: boolean;
  /** Graceful-stop signal: finish active batches, claim nothing new. */
  signal?: AbortSignal;
  /** Directory for staged deck files (per-experiment subdirectories). */
  runDir: string;
  pollIntervalMs?: number;
  workerId?: string;
  now?: () => string;
  /**
   * The worker's own AI pilot configuration (ADR-0010). claimNextBatch only
   * claims experiments whose stored pilot era matches, so a Hardest-era
   * worker can never contaminate default-era evidence by accident.
   */
  pilotProfile: string;
  pilotMc: string;
}

export interface ExperimentWorkerResult {
  batchesRun: number;
  slotsRecorded: number;
  slotsRequeued: number;
  slotsFailed: number;
  stoppedBecause: 'drained' | 'aborted';
}

const HEARTBEAT_INTERVAL_MS = 30_000;
const LEASE_TTL_MS = 150_000;

type ClaimedBatch = NonNullable<Awaited<ReturnType<typeof claimNextBatch>>>;

interface StagedExperiment {
  decksDir: string;
  /** Staged file name per deck id (focal + every scenario opponent). */
  fileByDeckId: Map<string, string>;
}

export async function runExperimentWorker(
  handle: DatabaseHandle,
  adapter: SimulationEngineAdapter,
  options: ExperimentWorkerOptions,
): Promise<ExperimentWorkerResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const drain = options.drain ?? true;
  const workerId =
    options.workerId ?? `worker-${String(process.pid)}-${Math.random().toString(36).slice(2, 8)}`;
  const staged = new Map<string, StagedExperiment>();
  const totals = { batchesRun: 0, slotsRecorded: 0, slotsRequeued: 0, slotsFailed: 0 };

  /** Stage the experiment's deck files once per process (brief §4.1). */
  const stageExperiment = (experimentId: string): StagedExperiment => {
    const cached = staged.get(experimentId);
    if (cached !== undefined) {
      return cached;
    }
    const experiment = getExperiment(handle.db, experimentId);
    if (experiment === undefined || experiment.focalDeckId === null) {
      throw new Error(`experiment ${experimentId} is missing its focal deck`);
    }
    const pack = getBenchmarkPack(handle.db, experiment.packId);
    if (pack === undefined) {
      throw new Error(`experiment ${experimentId} references unknown pack ${experiment.packId}`);
    }
    const scenarios = listBenchmarkScenarios(handle.db, experiment.packId);
    // The engine resolves a relative -D inside its own install directory
    // and silently plays nothing (Phase 0); the staged path must be
    // absolute no matter how the config expressed runDir.
    const decksDir = path.resolve(path.join(options.runDir, 'experiments', experimentId, 'decks'));
    fs.mkdirSync(decksDir, { recursive: true });
    const fileByDeckId = new Map<string, string>();
    const loadAndStage = (deckId: string, revisionId: string | null): void => {
      if (fileByDeckId.has(deckId)) {
        return;
      }
      const deck: GauntletDeckInput = loadGauntletDeck(handle.db, deckId, revisionId ?? undefined);
      const stagedDeck = stageDeckFile(deck, decksDir);
      fileByDeckId.set(deckId, stagedDeck.fileName);
    };
    loadAndStage(experiment.focalDeckId, experiment.focalRevisionId);
    for (const scenario of scenarios) {
      const opponents = JSON.parse(scenario.opponentsJson) as Array<{
        deckId: string;
        revisionId: string;
      }>;
      for (const opponent of opponents) {
        loadAndStage(opponent.deckId, opponent.revisionId);
      }
    }
    const entry: StagedExperiment = { decksDir, fileByDeckId };
    staged.set(experimentId, entry);
    return entry;
  };

  const runOneBatch = async (claimed: ClaimedBatch): Promise<void> => {
    const { lease, experiment, slots } = claimed;
    if (experiment.focalDeckId === null) {
      throw new Error(`experiment ${experiment.id} has no focal deck`);
    }
    const seatOrder = JSON.parse(slots[0]?.seatOrderJson ?? '[]') as number[];
    const stagedExperiment = stageExperiment(experiment.id);
    const scenario = listBenchmarkScenarios(handle.db, experiment.packId).find(
      (candidate) => candidate.id === lease.scenarioId,
    );
    if (scenario === undefined) {
      throw new Error(`lease references unknown scenario ${lease.scenarioId}`);
    }
    const opponents = JSON.parse(scenario.opponentsJson) as Array<{ deckId: string }>;
    // Seat order holds pod-role indexes: role 0 = focal, 1..3 = scenario
    // opponents in manifest order.
    const podFiles = seatOrder.map((role) => {
      const deckId =
        role === 0 ? (experiment.focalDeckId as string) : (opponents[role - 1]?.deckId ?? '');
      const fileName = stagedExperiment.fileByDeckId.get(deckId);
      if (fileName === undefined) {
        throw new Error(`no staged deck for role ${String(role)} (deck ${deckId})`);
      }
      return fileName;
    });

    const heartbeat = setInterval(() => {
      heartbeatLease(handle.db, lease.id, now(), LEASE_TTL_MS);
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const games = slots.length;
    const timeLimit = experiment.timeLimitPerGameMs ?? 120_000;
    const batchTimeoutMs = games * timeLimit + 180_000;
    let interruptionReason: string | null = null;
    let parsedGames: EngineGameRecord[] = [];
    try {
      const batchResult = await adapter.runBatch({
        deckDir: stagedExperiment.decksDir,
        deckFiles: podFiles,
        format: 'Commander',
        games,
        seed: deriveGauntletSeed(experiment.id, lease.scenarioId, slots[0]?.slotIndex ?? 0),
        timeoutMs: batchTimeoutMs,
      });
      if (batchResult.parsed.unsupportedCards.length > 0) {
        const names = batchResult.parsed.unsupportedCards
          .map((card) => `"${card.name}"`)
          .join(', ');
        interruptionReason = `engine reported unsupported cards: ${names}`;
      } else {
        parsedGames = batchResult.parsed.games.slice(0, games);
        if (!batchResult.killed && parsedGames.length === 0) {
          interruptionReason =
            `engine completed no games (exit code ${String(batchResult.exitCode)}); ` +
            `stdout: ${batchResult.stdout.slice(-1500)}`;
        } else if (!batchResult.killed && parsedGames.length < games) {
          interruptionReason = `engine exited with code ${String(batchResult.exitCode)} mid-batch after ${String(parsedGames.length)} game(s)`;
        } else if (batchResult.killed) {
          interruptionReason = 'batch watchdog breach';
        }
      }
    } catch (error) {
      interruptionReason = `engine spawn failed: ${(error as Error).message}`;
    } finally {
      clearInterval(heartbeat);
    }

    const results: SlotResult[] = parsedGames.map((record, index) => {
      const slot = slots[index];
      if (slot === undefined) {
        throw new Error('more parsed games than claimed slots');
      }
      const clockEnded = record.endReason === 'engine_clock';
      const outcome: SlotResult['outcome'] = clockEnded
        ? 'timeout'
        : record.winnerSeat === null
          ? 'draw'
          : 'win';
      const focalOutcome: SlotResult['focalOutcome'] = clockEnded
        ? 'timeout'
        : record.winnerSeat === null
          ? 'draw'
          : record.winnerSeat === slot.focalSeat
            ? 'win'
            : 'loss';
      return {
        slotId: slot.id,
        outcome,
        focalOutcome,
        winnerSeat: record.winnerSeat,
        turns: record.turns,
        durationMs: record.durationMs,
        endReason: record.endReason,
        message: record.resultText,
      };
    });
    const completion = completeBatch(handle.db, {
      leaseId: lease.id,
      now: now(),
      results,
      allSlotIds: slots.map((slot) => slot.id),
      interruptionReason,
    });
    totals.batchesRun += 1;
    totals.slotsRecorded += completion.recorded;
    totals.slotsRequeued += completion.requeued;
    totals.slotsFailed += completion.failed;
  };

  const workerLoop = async (): Promise<void> => {
    for (;;) {
      if (options.signal?.aborted) {
        return;
      }
      reapExpiredLeases(handle.db, now());
      const claimed = claimNextBatch(handle.db, {
        workerId,
        batchSize: options.batchSize,
        now: now(),
        leaseTtlMs: LEASE_TTL_MS,
        pilotProfile: options.pilotProfile,
        pilotMc: options.pilotMc,
      });
      if (claimed === null) {
        if (drain) {
          // Exit only when no other worker still holds a lease: a crashed
          // lease can requeue slots, so an active lease means work may
          // still appear.
          if (countActiveLeases(handle.db) === 0) {
            return;
          }
        }
        await sleep(pollIntervalMs, options.signal);
        continue;
      }
      await runOneBatch(claimed);
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, options.parallel) }, () => workerLoop()));
  return { ...totals, stoppedBecause: options.signal?.aborted ? 'aborted' : 'drained' };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    // The timer must stay ref'd: a loop parked here while other loops hold
    // leases is the only thing keeping the process alive until the next
    // claim round; an unref'd timer let the event loop drain and the
    // process exit silently before Promise.all (and the final report)
    // ever settled. The abort path clears the timer explicitly.
    const timer = setTimeout(resolve, ms);
    if (signal !== undefined) {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}
