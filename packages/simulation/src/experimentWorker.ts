import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { forgeFocalProgressSchema } from '@moxfield-companion/contracts';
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
import {
  deriveGauntletSeed,
  invalidInput,
  sha256Hex,
  trialBalanced24SeatOrder,
} from '@moxfield-companion/domain';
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
  /** Diagnostics for degraded-but-recoverable conditions (lease trouble). */
  onWarning?: (message: string) => void;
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

/** The killed process may leave one partial line. Only use complete, valid markers. */
function lastFocalProgress(stdout: string) {
  const marker = 'PILOT_PROGRESS ';
  for (let end = stdout.lastIndexOf('\n'); end > 0;) {
    const start = stdout.lastIndexOf('\n', end - 1) + 1;
    if (stdout.startsWith(marker, start)) {
      let json: unknown;
      try {
        json = JSON.parse(stdout.slice(start + marker.length, end));
      } catch {
        json = undefined;
      }
      const parsed = forgeFocalProgressSchema.safeParse(json);
      if (parsed.success) return parsed.data;
    }
    end = start - 1;
  }
  return undefined;
}

/**
 * SQLite write contention is transient by design (WAL, busy_timeout 5s in
 * openDatabase). Drizzle can wrap the driver's error in a query error.
 */
export function isTransientDbError(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ('code' in current && typeof current.code === 'string') {
      if (/^SQLITE_BUSY(?:_|$)/.test(current.code)) {
        return true;
      }
    } else if (/\bSQLITE_BUSY\b|^database is locked$/i.test(current.message)) {
      return true;
    }
  }
  return false;
}

const MAX_CONSECUTIVE_TRANSIENT_ERRORS = 10;
const COMPLETE_BATCH_RETRY_MS = 250;
const COMPLETE_BATCH_MAX_ATTEMPTS = 3;

/**
 * Keep one lease alive while its engine batch runs. Uncaught throws inside
 * setInterval callbacks crash the whole process, so every failure is caught:
 * a transient DB error skips a beat and a lost lease stops the timer.
 * The completion transaction independently checks ownership.
 */
export function startLeaseHeartbeat(
  db: DatabaseHandle['db'],
  leaseId: string,
  options: {
    ttlMs: number;
    intervalMs: number;
    now: () => string;
    onWarning: (message: string) => void;
  },
): () => void {
  let failures = 0;
  const timer = setInterval(() => {
    let extended: boolean;
    try {
      extended = heartbeatLease(db, leaseId, options.now(), options.ttlMs);
    } catch (error) {
      failures += 1;
      options.onWarning(
        `lease ${leaseId}: heartbeat failed ${String(failures)} time(s) in a row: ${String(error)}`,
      );
      return;
    }
    failures = 0;
    if (!extended) {
      clearInterval(timer);
      options.onWarning(`lease ${leaseId} is no longer active; late results will be discarded`);
    }
  }, options.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

type ClaimedBatch = NonNullable<Awaited<ReturnType<typeof claimNextBatch>>>;

interface StagedExperiment {
  decksDir: string;
  fileByRevision: Map<string, string>;
}

const deckKey = (deckId: string, revisionId: string | null) => JSON.stringify([deckId, revisionId]);

export async function runExperimentWorker(
  handle: DatabaseHandle,
  adapter: SimulationEngineAdapter,
  options: ExperimentWorkerOptions,
): Promise<ExperimentWorkerResult> {
  const focal = adapter.focalExecution;
  if (
    (focal?.pilotProfile ?? (adapter.pilotOptions.profile || 'default')) !== options.pilotProfile ||
    adapter.pilotOptions.monteCarlo !== options.pilotMc ||
    (focal === undefined && options.pilotProfile.startsWith('focal:')) ||
    (focal !== undefined && options.batchSize !== 1)
  ) {
    throw invalidInput('worker options do not match the adapter pilot era and batch size');
  }
  const now = options.now ?? (() => new Date().toISOString());
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const onWarning = options.onWarning ?? (() => {});
  const stopOnError = new AbortController();
  const signal =
    options.signal === undefined
      ? stopOnError.signal
      : AbortSignal.any([options.signal, stopOnError.signal]);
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
    if (pack === undefined || pack.digest !== experiment.packDigest) {
      throw invalidInput(`experiment ${experimentId} does not match its registered pack`);
    }
    const scenarios = listBenchmarkScenarios(handle.db, experiment.packId);
    // The engine resolves a relative -D inside its own install directory
    // and silently plays nothing (Phase 0); the staged path must be
    // absolute no matter how the config expressed runDir.
    const decksDir = path.resolve(path.join(options.runDir, 'experiments', experimentId, 'decks'));
    fs.mkdirSync(decksDir, { recursive: true });
    const fileByRevision = new Map<string, string>();
    const loadAndStage = (
      deckId: string,
      revisionId: string | null,
      functionalHash: string,
    ): void => {
      const key = deckKey(deckId, revisionId);
      const deck: GauntletDeckInput = loadGauntletDeck(handle.db, deckId, revisionId ?? undefined);
      if (deck.functionalHash !== functionalHash) {
        throw invalidInput(`deck ${deckId} does not match the experiment's frozen functional hash`);
      }
      if (fileByRevision.has(key)) return;
      const fileName = `deck-${sha256Hex(deckKey(deckId, deck.revisionId))}.dck`;
      // Use atomic publication in case another worker stages this same revision.
      const staging = fs.mkdtempSync(path.join(decksDir, '.stage-'));
      try {
        stageDeckFile(deck, staging, fileName);
        fs.renameSync(path.join(staging, fileName), path.join(decksDir, fileName));
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      fileByRevision.set(key, fileName);
    };
    loadAndStage(
      experiment.focalDeckId,
      experiment.focalRevisionId,
      experiment.focalFunctionalHash,
    );
    for (const scenario of scenarios) {
      const opponents = JSON.parse(scenario.opponentsJson) as Array<{
        deckId: string;
        revisionId: string;
        functionalHash: string;
      }>;
      for (const opponent of opponents) {
        loadAndStage(opponent.deckId, opponent.revisionId, opponent.functionalHash);
      }
    }
    const entry: StagedExperiment = { decksDir, fileByRevision };
    staged.set(experimentId, entry);
    return entry;
  };

  const runOneBatch = async (claimed: ClaimedBatch): Promise<void> => {
    const { lease, experiment, slots } = claimed;
    const stopHeartbeat = startLeaseHeartbeat(handle.db, lease.id, {
      ttlMs: LEASE_TTL_MS,
      intervalMs: HEARTBEAT_INTERVAL_MS,
      now,
      onWarning,
    });

    try {
      let binding: { deckDir: string; podFiles: string[]; focalSeat: number } | undefined;
      let bindingError: string | null = null;
      try {
        if (
          experiment.focalDeckId === null ||
          (focal !== undefined &&
            (experiment.adapterVersion !== focal.adapterVersion ||
              experiment.focalRevisionId === null ||
              experiment.engineBuild !== adapter.engineLocation.jarVersion ||
              experiment.seatPolicy !== 'trial-balanced-24-v2' ||
              experiment.timeLimitPerGameMs === null))
        ) {
          throw invalidInput(
            `experiment ${experiment.id} is missing its pinned launcher or deck binding`,
          );
        }
        const first = slots[0];
        if (first === undefined) throw invalidInput('empty claim');
        const seatOrder = trialBalanced24SeatOrder(first.slotIndex);
        const focalSeat = seatOrder.indexOf(0) + 1;
        const seatOrderJson = JSON.stringify(seatOrder);
        if (
          slots.some(
            (slot) =>
              slot.seatOrderJson !== seatOrderJson ||
              slot.focalSeat !== focalSeat ||
              slot.scenarioId !== lease.scenarioId ||
              JSON.stringify(trialBalanced24SeatOrder(slot.slotIndex)) !== seatOrderJson,
          )
        ) {
          throw invalidInput('claimed slots do not match their scheduled seat permutation');
        }
        const scenario = listBenchmarkScenarios(handle.db, experiment.packId).find(
          (candidate) => candidate.id === lease.scenarioId,
        );
        if (scenario === undefined)
          throw invalidInput(`lease references unknown scenario ${lease.scenarioId}`);
        const opponents = JSON.parse(scenario.opponentsJson) as Array<{
          deckId: string;
          revisionId: string;
        }>;
        if (opponents.length !== 3) throw invalidInput('scenario must pin exactly three opponents');
        const stagedExperiment = stageExperiment(experiment.id);
        const keys = [
          deckKey(experiment.focalDeckId, experiment.focalRevisionId),
          ...opponents.map((opponent) => deckKey(opponent.deckId, opponent.revisionId)),
        ];
        const podFiles = seatOrder.map((role) => {
          const fileName = stagedExperiment.fileByRevision.get(keys[role] ?? '');
          if (fileName === undefined) throw invalidInput(`no staged deck for role ${String(role)}`);
          return fileName;
        });
        binding = { deckDir: stagedExperiment.decksDir, podFiles, focalSeat };
      } catch (error) {
        // Do not retry database contention as if it were a bad binding.
        if (isTransientDbError(error)) throw error;
        bindingError = `cannot bind scheduled pod: ${(error as Error).message}`;
      }
      await playAndRecord(claimed, binding, bindingError);
    } finally {
      stopHeartbeat();
    }
  };

  const playAndRecord = async (
    { lease, experiment, slots }: ClaimedBatch,
    binding: { deckDir: string; podFiles: string[]; focalSeat: number } | undefined,
    bindingError: string | null,
  ): Promise<void> => {
    const games = slots.length;
    const timeLimit = experiment.timeLimitPerGameMs ?? 120_000;
    const batchTimeoutMs = games * timeLimit + 180_000;
    let interruptionReason = bindingError;
    let parsedGames: EngineGameRecord[] = [];
    let watchdog: SlotResult | undefined;
    try {
      const batchResult =
        binding === undefined
          ? undefined
          : await adapter.runBatch({
              deckDir: binding.deckDir,
              deckFiles: binding.podFiles,
              focalSeat: binding.focalSeat,
              timeLimitPerGameMs: timeLimit,
              format: 'Commander',
              games,
              seed: deriveGauntletSeed(experiment.id, lease.scenarioId, slots[0]?.slotIndex ?? 0),
              timeoutMs: batchTimeoutMs,
            });
      if (batchResult === undefined) {
        // A binding failure settles no outcome and uses the normal retry budget.
      } else if (
        focal !== undefined &&
        batchResult.slotWatchdogExpired === true &&
        slots[0] !== undefined
      ) {
        const progress = lastFocalProgress(batchResult.stdout);
        const reason = 'focal slot wall-clock watchdog expired';
        watchdog = {
          slotId: slots[0].id,
          outcome: 'timeout',
          focalOutcome: 'timeout',
          winnerSeat: null,
          turns: progress?.turn ?? null,
          durationMs: batchResult.wallMs,
          endReason: 'watchdog',
          message: progress === undefined ? reason : JSON.stringify({ reason, progress }),
        };
      } else if (batchResult.parsed.unsupportedCards.length > 0) {
        const names = batchResult.parsed.unsupportedCards
          .map((card) => `"${card.name}"`)
          .join(', ');
        interruptionReason = `engine reported unsupported cards: ${names}`;
      } else {
        parsedGames = batchResult.parsed.games.slice(0, games);
        if (!batchResult.killed && parsedGames.length === 0) {
          interruptionReason =
            `engine completed no games (exit code ${String(batchResult.exitCode)}); ` +
            (batchResult.stderr || batchResult.stdout).slice(-1500);
        } else if (!batchResult.killed && parsedGames.length < games) {
          interruptionReason = `engine exited with code ${String(batchResult.exitCode)} mid-batch after ${String(parsedGames.length)} game(s)`;
        } else if (batchResult.killed) {
          interruptionReason = 'batch watchdog breach';
        }
      }
    } catch (error) {
      interruptionReason = `engine execution failed: ${(error as Error).message}`;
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
    if (watchdog !== undefined) results.push(watchdog);
    // Recording results is the one write whose loss destroys computed
    // games: retry transient contention briefly before giving up (a lost
    // write is recoverable — slots requeue via reap — but wasteful).
    for (let attempt = 1; ; attempt += 1) {
      try {
        const completion = completeBatch(handle.db, {
          leaseId: lease.id,
          now: now(),
          results,
          interruptionReason,
        });
        if (completion.leaseLost) {
          onWarning(`lease ${lease.id} no longer owns its slots; batch results discarded`);
        }
        totals.batchesRun += 1;
        totals.slotsRecorded += completion.recorded;
        totals.slotsRequeued += completion.requeued;
        totals.slotsFailed += completion.failed;
        return;
      } catch (error) {
        if (!isTransientDbError(error) || attempt === COMPLETE_BATCH_MAX_ATTEMPTS) {
          throw error;
        }
        onWarning(
          `completeBatch hit transient contention (attempt ${String(attempt)}/${String(COMPLETE_BATCH_MAX_ATTEMPTS)}): ${String(error)}`,
        );
        // Graceful shutdown still records games that have already finished.
        await delay(COMPLETE_BATCH_RETRY_MS);
      }
    }
  };

  const workerLoop = async (): Promise<void> => {
    let consecutiveTransient = 0;
    while (!signal.aborted) {
      // Only the cheap scheduling reads/writes tolerate transient DB
      // contention. Batch execution (runOneBatch) stays outside: a failed
      // batch is a real error, and "retrying" it would re-run engine games.
      let claimed: ClaimedBatch | null;
      let drained = false;
      try {
        reapExpiredLeases(handle.db, now());
        claimed = claimNextBatch(handle.db, {
          workerId,
          batchSize: options.batchSize,
          now: now(),
          leaseTtlMs: LEASE_TTL_MS,
          pilotProfile: options.pilotProfile,
          pilotMc: options.pilotMc,
          ...(focal === undefined ? {} : { adapterVersion: focal.adapterVersion }),
        });
        // A crashed lease can requeue slots, so an active lease means work
        // may still appear.
        drained = claimed === null && drain && countActiveLeases(handle.db) === 0;
        consecutiveTransient = 0;
      } catch (error) {
        consecutiveTransient += 1;
        if (
          !isTransientDbError(error) ||
          consecutiveTransient >= MAX_CONSECUTIVE_TRANSIENT_ERRORS
        ) {
          throw error;
        }
        onWarning(
          `transient database error while claiming work ` +
            `(${String(consecutiveTransient)}/${String(MAX_CONSECUTIVE_TRANSIENT_ERRORS)}): ${(error as Error).message}`,
        );
        await sleep(Math.min(pollIntervalMs * consecutiveTransient, 30_000), signal);
        continue;
      }
      if (drained) {
        return;
      }
      if (claimed === null) {
        await sleep(pollIntervalMs, signal);
        continue;
      }
      await runOneBatch(claimed);
    }
  };

  // On a fatal error, stop claiming but let peers settle their batches
  // before the CLI closes the shared database handle.
  const settled = await Promise.allSettled(
    Array.from({ length: Math.max(1, options.parallel) }, async () => {
      try {
        await workerLoop();
      } catch (error) {
        stopOnError.abort();
        throw error;
      }
    }),
  );
  for (const result of settled) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
  }
  return { ...totals, stoppedBecause: options.signal?.aborted ? 'aborted' : 'drained' };
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  try {
    // Keep the timer ref'd so an idle worker stays alive until the next poll.
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) {
      throw error;
    }
  }
}
