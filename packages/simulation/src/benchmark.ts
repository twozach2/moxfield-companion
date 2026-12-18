import fs from 'node:fs';
import path from 'node:path';
import {
  BALANCED_24_SEAT_POLICY,
  balanced24SeatOrder,
  computeGauntletConfigDigest,
  deriveGauntletSeed,
  internalError,
  invalidInput,
  sha256Hex,
} from '@moxfield-companion/domain';
import type {
  GauntletBenchmarkReport,
  GauntletPackManifest,
  GauntletScenarioManifest,
} from '@moxfield-companion/contracts';
import type { DatabaseHandle } from '@moxfield-companion/storage';
import {
  insertGauntletBatch,
  insertGauntletRun,
  insertGauntletTrial,
  registerBenchmarkPack,
  updateGauntletBatch,
  updateGauntletRun,
} from '@moxfield-companion/storage';
import type { ConverterSlot } from './deckConverter.js';
import { sanitizeDeckFileName, toForgeDeckContent } from './deckConverter.js';
import type { SimulationEngineAdapter } from './adapter.js';

/** Adapter contract version — part of the config digest. */
export const SIMULATION_ADAPTER_VERSION = '1';

/** Games per engine process: amortizes JVM boot + card-database load. */
export const DEFAULT_GAMES_PER_BATCH = 50;
/** Boot overhead added to the batch watchdog (card load + JIT warmup). */
const BATCH_BOOT_BUDGET_MS = 180_000;

export interface GauntletDeckInput {
  deckId: string;
  name: string;
  revisionId: string;
  functionalHash: string;
  slots: readonly ConverterSlot[];
}

export interface RunBenchmarkOptions {
  pack: GauntletPackManifest;
  packDigest: string;
  focal: GauntletDeckInput;
  /** Scenario opponent decks keyed by deckId (manifest references resolve here). */
  opponentDecks: Map<string, GauntletDeckInput>;
  gamesPerArchetype: number;
  timeLimitPerGameMs: number;
  rulesProfile: Record<string, unknown>;
  /** Directory where this run's deck files are staged (created if missing). */
  runDir: string;
  gamesPerBatch?: number;
  now?: () => string;
}

export interface ScenarioProgress {
  scenarioId: string;
  archetype: string;
  batchesCompleted: number;
  trialsRecorded: number;
}

export interface BenchmarkRunResult {
  report: GauntletBenchmarkReport;
  status: 'complete' | 'partial' | 'failed';
  scenarioProgress: ScenarioProgress[];
}

interface StagedDeck {
  fileName: string;
  input: GauntletDeckInput;
}

interface ArchetypeAggregate {
  requested: number;
  resolved: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
  wallMs: number;
}

function stageDeckFile(deck: GauntletDeckInput, dir: string): StagedDeck {
  const fileName = sanitizeDeckFileName(deck.name);
  const content = toForgeDeckContent(deck.name, deck.slots);
  fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
  return { fileName, input: deck };
}

function roleDeck(role: number, pod: StagedDeck[]): StagedDeck {
  const deck = pod[role];
  if (deck === undefined) {
    throw internalError(`seat schedule referenced pod role ${role} outside the pod`);
  }
  return deck;
}

function seatRows(
  seatOrder: number[],
  pod: StagedDeck[],
): Array<{ seat: number; deckId: string; revisionId: string; functionalHash: string }> {
  return seatOrder.map((role, seatIdx) => {
    const deck = roleDeck(role, pod);
    return {
      seat: seatIdx + 1,
      deckId: deck.input.deckId,
      revisionId: deck.input.revisionId,
      functionalHash: deck.input.functionalHash,
    };
  });
}

/**
 * Resolve one manifest scenario against the provided decks and stage its
 * opponent deck files. Pinned snapshot refs must still match exactly: a
 * deck that changed since the pack was frozen invalidates the pack.
 */
function resolveScenarioPod(
  manifest: GauntletScenarioManifest,
  opponentDecks: Map<string, GauntletDeckInput>,
  decksDir: string,
  focalStaged: StagedDeck,
): { pod: StagedDeck[] } {
  const pod: StagedDeck[] = [focalStaged];
  for (const ref of manifest.opponents) {
    const deck = opponentDecks.get(ref.deckId);
    if (deck === undefined) {
      throw invalidInput(
        `scenario "${manifest.slug}" references unknown opponent deck ${ref.deckId}`,
      );
    }
    if (deck.revisionId !== ref.revisionId || deck.functionalHash !== ref.functionalHash) {
      throw invalidInput(
        `scenario "${manifest.slug}" opponent deck ${ref.deckId} no longer matches its pinned snapshot; recreate the pack`,
      );
    }
    pod.push(stageDeckFile(deck, decksDir));
  }
  return { pod };
}

/**
 * Run one benchmark: register the (immutable) pack, validate every deck
 * against the engine's own card database, then execute scenario after
 * scenario in engine-process batches, recording one trial per game.
 *
 * Trials are classified focal-centrically (GAUNTLET-PLAN.md §5.6):
 * win/loss relative to the focal deck, with genuine draws, adapter-watchdog
 * timeouts, and engine errors kept separate. The engine's clock flag is
 * never used; unfinished games are timeouts, never fabricated results.
 */
export async function runBenchmark(
  handle: DatabaseHandle,
  adapter: SimulationEngineAdapter,
  options: RunBenchmarkOptions,
): Promise<BenchmarkRunResult> {
  const now = options.now ?? (() => new Date().toISOString());
  const gamesPerBatch = options.gamesPerBatch ?? DEFAULT_GAMES_PER_BATCH;
  if (options.pack.seatPolicy !== BALANCED_24_SEAT_POLICY) {
    throw invalidInput(`unsupported seat policy: "${String(options.pack.seatPolicy)}"`);
  }
  if (!Number.isInteger(options.gamesPerArchetype) || options.gamesPerArchetype <= 0) {
    throw invalidInput(
      `gamesPerArchetype must be a positive integer, got ${String(options.gamesPerArchetype)}`,
    );
  }
  if (options.timeLimitPerGameMs <= 0) {
    throw invalidInput('timeLimitPerGameMs must be positive');
  }

  // Fail closed before any spawn: every pod deck's card names must resolve
  // in the engine's card database (Forge silently drops unknown cards).
  // Unknown set codes are tolerated by the engine (it falls back to any
  // printing), so they do not block a run.
  const allDecks = [options.focal, ...options.opponentDecks.values()];
  const validationFailures: string[] = [];
  for (const deck of allDecks) {
    const validation = await adapter.validateDeck({ deckName: deck.name, slots: deck.slots });
    if (!validation.valid) {
      for (const card of validation.unknownCards) {
        validationFailures.push(`deck "${deck.name}": engine does not know card "${card}"`);
      }
    }
  }
  if (validationFailures.length > 0) {
    throw invalidInput(`deck validation failed: ${validationFailures.join('; ')}`);
  }

  // Immutable pack registration; a digest change means a new pack id.
  const packRow = registerBenchmarkPack(handle.db, {
    id: options.pack.packId,
    name: options.pack.name,
    digest: options.packDigest,
    seatPolicy: options.pack.seatPolicy,
    createdAt: now(),
    scenarios: options.pack.scenarios.map((scenario) => ({
      slug: scenario.slug,
      archetype: scenario.archetype,
      opponentDeckIds: scenario.opponents.map((ref) => ref.deckId),
      opponents: scenario.opponents.map((ref) => ({
        deckId: ref.deckId,
        revisionId: ref.revisionId,
        functionalHash: ref.functionalHash,
      })),
    })),
  });

  const configDigest = computeGauntletConfigDigest({
    packId: packRow.id,
    packDigest: options.packDigest,
    focalFunctionalHash: options.focal.functionalHash,
    engineBuild: adapter.engineLocation.jarVersion ?? 'unknown',
    gamesPerArchetype: options.gamesPerArchetype,
    seatPolicy: options.pack.seatPolicy,
    timeLimitPerGameMs: options.timeLimitPerGameMs,
    rulesProfile: options.rulesProfile,
    adapterVersion: SIMULATION_ADAPTER_VERSION,
  });

  const run = insertGauntletRun(handle.db, {
    packId: packRow.id,
    focalDeckId: options.focal.deckId,
    focalRevisionId: options.focal.revisionId,
    focalFunctionalHash: options.focal.functionalHash,
    requestedGamesPerArchetype: options.gamesPerArchetype,
    configDigest,
    engineBuild: adapter.engineLocation.jarVersion ?? 'unknown',
    engineHome: adapter.engineLocation.home,
    rulesProfile: options.rulesProfile,
    seatPolicy: options.pack.seatPolicy,
    timeLimitPerGameMs: options.timeLimitPerGameMs,
    startedAt: now(),
  });

  const decksDir = path.join(options.runDir, run.id, 'decks');
  fs.mkdirSync(decksDir, { recursive: true });
  // The engine process runs with a different cwd; the deck directory must
  // be absolute or the engine resolves it inside its own install directory
  // and silently prints usage instead of playing games (observed).
  const absoluteDecksDir = path.resolve(decksDir);
  const focalStaged = stageDeckFile(options.focal, absoluteDecksDir);

  const warnings: string[] = [];
  const scenarioProgress: ScenarioProgress[] = [];
  const aggregates = new Map<string, ArchetypeAggregate>();
  let engineAbortMessage: string | null = null;
  let anyTrialsRecorded = false;
  // Real epoch wall clock for the report's wallMs; now() is for records.
  const wallStartEpoch = Date.now();

  for (const scenarioManifest of options.pack.scenarios) {
    if (engineAbortMessage !== null) {
      break;
    }
    const scenarioId = `${packRow.id}:${scenarioManifest.slug}`;
    const { pod } = resolveScenarioPod(
      scenarioManifest,
      options.opponentDecks,
      absoluteDecksDir,
      focalStaged,
    );
    const aggregate: ArchetypeAggregate = {
      requested: options.gamesPerArchetype,
      resolved: 0,
      wins: 0,
      losses: 0,
      draws: 0,
      timeouts: 0,
      errors: 0,
      wallMs: 0,
    };
    const existing = aggregates.get(scenarioManifest.archetype);
    if (existing) {
      existing.requested += options.gamesPerArchetype;
    } else {
      aggregates.set(scenarioManifest.archetype, aggregate);
    }

    let nextTrialIndex = 0;
    let batchIndex = 0;
    while (nextTrialIndex < options.gamesPerArchetype && engineAbortMessage === null) {
      const games = Math.min(gamesPerBatch, options.gamesPerArchetype - nextTrialIndex);
      const batch = insertGauntletBatch(handle.db, {
        runId: run.id,
        scenarioId,
        batchIndex,
        requestedGames: games,
        startedAt: now(),
      });
      const seatOrder = balanced24SeatOrder(batchIndex);
      const batchTimeoutMs = games * options.timeLimitPerGameMs + BATCH_BOOT_BUDGET_MS;
      let batchResult;
      try {
        batchResult = await adapter.runBatch({
          deckDir: absoluteDecksDir,
          deckFiles: seatOrder.map((role) => roleDeck(role, pod).fileName),
          format: 'Commander',
          games,
          seed: deriveGauntletSeed(run.id, scenarioId, batchIndex),
          timeoutMs: batchTimeoutMs,
        });
      } catch (error) {
        engineAbortMessage = (error as Error).message;
        updateGauntletBatch(handle.db, batch.id, {
          status: 'failed',
          finishedAt: now(),
          errorCode: 'engine_spawn_failed',
          message: engineAbortMessage,
        });
        break;
      }
      aggregate.wallMs += batchResult.wallMs;

      if (batchResult.parsed.unsupportedCards.length > 0) {
        const names = batchResult.parsed.unsupportedCards.map((c) => `"${c.name}"`).join(', ');
        engineAbortMessage = `engine reported unsupported cards in batch ${batchIndex}: ${names}`;
        updateGauntletBatch(handle.db, batch.id, {
          status: 'failed',
          finishedAt: now(),
          errorCode: 'unsupported_cards',
          message: engineAbortMessage,
        });
        break;
      }

      const completedRecords = batchResult.parsed.games.slice(0, games);
      const completed = completedRecords.length;
      if (!batchResult.killed && completed === 0) {
        // Zero completed games without a watchdog kill means the engine
        // never played (bad arguments, missing decks, engine failure) —
        // its exit code can still be 0 (usage error path).
        engineAbortMessage =
          `engine completed no games in batch ${batchIndex} ` +
          `(exit code ${String(batchResult.exitCode)}); ` +
          `stdout: ${batchResult.stdout.slice(-2500)}`;
        updateGauntletBatch(handle.db, batch.id, {
          status: 'failed',
          finishedAt: now(),
          errorCode: 'engine_no_games',
          message: engineAbortMessage,
        });
        break;
      }

      // Completed games: each trial's startedAt is the batch start; per-game
      // durations are recorded separately from the engine's own timing.
      for (const record of completedRecords) {
        const trialIndex = nextTrialIndex;
        // Raw game shape vs focal-centric classification.
        const rawOutcome = record.winnerSeat === null ? 'draw' : 'win';
        const focalSeat = seatOrder.indexOf(0) + 1;
        const focalOutcome =
          record.winnerSeat === null ? 'draw' : record.winnerSeat === focalSeat ? 'win' : 'loss';
        insertGauntletTrial(handle.db, {
          runId: run.id,
          scenarioId,
          trialIndex,
          seats: seatRows(seatOrder, pod),
          outcome: rawOutcome,
          focalOutcome,
          winnerSeat: record.winnerSeat,
          turns: record.turns,
          durationMs: record.durationMs,
          startedAt: batch.startedAt,
          finishedAt: now(),
          message: record.resultText,
        });
        aggregate.resolved += 1;
        if (focalOutcome === 'win') {
          aggregate.wins += 1;
        } else if (focalOutcome === 'loss') {
          aggregate.losses += 1;
        } else {
          aggregate.draws += 1;
        }
        nextTrialIndex += 1;
      }

      // Anything the watchdog killed is a timeout; anything the engine lost
      // mid-batch (crash, nonzero exit) is an error. Never fabricated.
      const unfinished = games - completed;
      if (unfinished > 0) {
        const unfinishedOutcome: 'timeout' | 'error' = batchResult.killed ? 'timeout' : 'error';
        for (let i = 0; i < unfinished; i++) {
          insertGauntletTrial(handle.db, {
            runId: run.id,
            scenarioId,
            trialIndex: nextTrialIndex,
            seats: seatRows(seatOrder, pod),
            outcome: unfinishedOutcome,
            focalOutcome: unfinishedOutcome,
            winnerSeat: null,
            turns: null,
            durationMs: null,
            startedAt: now(),
            finishedAt: now(),
            message: batchResult.killed
              ? 'batch watchdog breach'
              : `engine exited with code ${String(batchResult.exitCode)} mid-batch`,
          });
          if (unfinishedOutcome === 'timeout') {
            aggregate.timeouts += 1;
          } else {
            aggregate.errors += 1;
          }
          nextTrialIndex += 1;
        }
        if (unfinishedOutcome === 'error') {
          engineAbortMessage = `engine exited with code ${String(batchResult.exitCode)} mid-batch after ${completed} game(s)`;
          warnings.push(engineAbortMessage);
        }
      }

      updateGauntletBatch(handle.db, batch.id, {
        status: 'complete',
        completedGames: completed + unfinished,
        finishedAt: now(),
      });
      batchIndex += 1;
    }

    if (nextTrialIndex > 0) {
      anyTrialsRecorded = true;
    }
    scenarioProgress.push({
      scenarioId,
      archetype: scenarioManifest.archetype,
      batchesCompleted: batchIndex,
      trialsRecorded: nextTrialIndex,
    });
    if (nextTrialIndex < options.gamesPerArchetype && engineAbortMessage === null) {
      warnings.push(
        `scenario "${scenarioManifest.slug}" recorded ${nextTrialIndex}/${options.gamesPerArchetype} trials`,
      );
    }
  }

  const status: BenchmarkRunResult['status'] =
    engineAbortMessage !== null ? (anyTrialsRecorded ? 'partial' : 'failed') : 'complete';
  updateGauntletRun(handle.db, run.id, {
    status,
    finishedAt: now(),
    errorCode: engineAbortMessage === null ? null : 'engine_aborted',
    message: engineAbortMessage,
  });
  if (engineAbortMessage !== null) {
    warnings.push(engineAbortMessage);
  }

  const archetypes = [...aggregates.entries()].map(([archetype, agg]) => ({
    archetype: archetype as GauntletBenchmarkReport['archetypes'][number]['archetype'],
    requested: agg.requested,
    resolved: agg.resolved,
    wins: agg.wins,
    losses: agg.losses,
    draws: agg.draws,
    timeouts: agg.timeouts,
    errors: agg.errors,
    wallMs: agg.wallMs,
  }));

  const report: GauntletBenchmarkReport = {
    schemaVersion: 1,
    command: 'gauntlet-benchmark',
    ok: status !== 'failed',
    status,
    runId: run.id,
    packId: packRow.id,
    focalDeckId: options.focal.deckId,
    engineBuild: adapter.engineLocation.jarVersion ?? 'unknown',
    configDigest,
    gamesPerArchetype: options.gamesPerArchetype,
    archetypes,
    wallMs: Math.max(0, Date.now() - wallStartEpoch),
    warnings,
  };
  return { report, status, scenarioProgress };
}

/** Digest over a pack manifest file's exact bytes — the pack's identity. */
export function packManifestDigest(manifestJson: string): string {
  return sha256Hex(manifestJson);
}
