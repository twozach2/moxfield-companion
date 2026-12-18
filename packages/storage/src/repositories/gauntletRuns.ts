import { and, eq, sql } from 'drizzle-orm';
import { newId } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import type { GauntletBatchRow, GauntletRunRow, GauntletTrialRow } from '../schema.js';
import { gauntletBatches, gauntletRuns, gauntletTrials } from '../schema.js';

export type GauntletRunStatus = 'running' | 'complete' | 'partial' | 'failed' | 'canceled';
export type GauntletBatchStatus = 'running' | 'complete' | 'failed';
/**
 * Terminal classes per GAUNTLET-PLAN.md §5.6: win/loss/draw from the engine,
 * timeout from the adapter watchdog (the engine clock is never used), error
 * from spawn/crash conditions. W/L/D and timeouts/errors stay separate.
 */
export type GauntletOutcome = 'win' | 'loss' | 'draw' | 'timeout' | 'error';

export interface TrialSeatRef {
  seat: number;
  deckId: string;
  revisionId: string;
  functionalHash: string;
}

export interface InsertGauntletRunInput {
  packId: string;
  focalDeckId: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string | null;
  requestedGamesPerArchetype: number;
  configDigest: string;
  engineBuild: string;
  engineHome: string;
  rulesProfile: Record<string, unknown>;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  startedAt: string;
}

export function insertGauntletRun(db: DbExecutor, input: InsertGauntletRunInput): GauntletRunRow {
  const row: GauntletRunRow = {
    id: newId(),
    packId: input.packId,
    focalDeckId: input.focalDeckId,
    focalRevisionId: input.focalRevisionId,
    focalFunctionalHash: input.focalFunctionalHash,
    requestedGamesPerArchetype: input.requestedGamesPerArchetype,
    configDigest: input.configDigest,
    engineBuild: input.engineBuild,
    engineHome: input.engineHome,
    rulesProfileJson: JSON.stringify(input.rulesProfile),
    seatPolicy: input.seatPolicy,
    timeLimitPerGameMs: input.timeLimitPerGameMs,
    status: 'running',
    startedAt: input.startedAt,
    finishedAt: null,
    errorCode: null,
    message: null,
  };
  db.insert(gauntletRuns).values(row).run();
  return row;
}

export function updateGauntletRun(
  db: DbExecutor,
  runId: string,
  patch: {
    status: GauntletRunStatus;
    finishedAt?: string;
    errorCode?: string | null;
    message?: string | null;
  },
): void {
  db.update(gauntletRuns)
    .set({
      status: patch.status,
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.message !== undefined ? { message: patch.message } : {}),
    })
    .where(eq(gauntletRuns.id, runId))
    .run();
}

export function getGauntletRun(db: DbExecutor, runId: string): GauntletRunRow | undefined {
  return db.select().from(gauntletRuns).where(eq(gauntletRuns.id, runId)).get();
}

/** One trial with its run's pack and focal identity, for standings-style
 * aggregation (the seats JSON already records every deck in the game).
 * focalDeckId is null only for placeholder runs with no focal deck. */
export interface GauntletTrialJoin {
  packId: string;
  focalDeckId: string | null;
  seatsJson: string;
  outcome: string;
  winnerSeat: number | null;
}

export function listGauntletTrialJoins(db: DbExecutor): GauntletTrialJoin[] {
  return db
    .select({
      packId: gauntletRuns.packId,
      focalDeckId: gauntletRuns.focalDeckId,
      seatsJson: gauntletTrials.seatsJson,
      outcome: gauntletTrials.outcome,
      winnerSeat: gauntletTrials.winnerSeat,
    })
    .from(gauntletTrials)
    .innerJoin(gauntletRuns, eq(gauntletTrials.runId, gauntletRuns.id))
    .all();
}

export function findRunningGauntletRun(db: DbExecutor): GauntletRunRow | undefined {
  return db.select().from(gauntletRuns).where(eq(gauntletRuns.status, 'running')).get();
}

export function listGauntletRuns(db: DbExecutor, limit = 20): GauntletRunRow[] {
  return db
    .select()
    .from(gauntletRuns)
    .orderBy(sql`${gauntletRuns.startedAt} DESC`)
    .limit(limit)
    .all();
}

export interface InsertGauntletTrialInput {
  runId: string;
  scenarioId: string;
  trialIndex: number;
  seats: TrialSeatRef[];
  outcome: GauntletOutcome;
  focalOutcome: GauntletOutcome | null;
  winnerSeat: number | null;
  turns: number | null;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
  message: string | null;
}

export function insertGauntletTrial(
  db: DbExecutor,
  input: InsertGauntletTrialInput,
): GauntletTrialRow {
  const row: GauntletTrialRow = {
    id: newId(),
    runId: input.runId,
    scenarioId: input.scenarioId,
    trialIndex: input.trialIndex,
    seatsJson: JSON.stringify(input.seats),
    outcome: input.outcome,
    focalOutcome: input.focalOutcome,
    winnerSeat: input.winnerSeat,
    turns: input.turns,
    durationMs: input.durationMs,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    message: input.message,
  };
  db.insert(gauntletTrials).values(row).run();
  return row;
}

export function countGauntletTrials(db: DbExecutor, runId: string, scenarioId?: string): number {
  const where =
    scenarioId === undefined
      ? eq(gauntletTrials.runId, runId)
      : and(eq(gauntletTrials.runId, runId), eq(gauntletTrials.scenarioId, scenarioId));
  const row = db
    .select({ n: sql<number>`COUNT(*)` })
    .from(gauntletTrials)
    .where(where)
    .get();
  return row?.n ?? 0;
}

export function maxGauntletTrialIndex(
  db: DbExecutor,
  runId: string,
  scenarioId: string,
): number | null {
  const row = db
    .select({ max: sql<number | null>`MAX(${gauntletTrials.trialIndex})` })
    .from(gauntletTrials)
    .where(and(eq(gauntletTrials.runId, runId), eq(gauntletTrials.scenarioId, scenarioId)))
    .get();
  return row?.max ?? null;
}

export interface InsertGauntletBatchInput {
  runId: string;
  scenarioId: string;
  batchIndex: number;
  requestedGames: number;
  startedAt: string;
}

export function insertGauntletBatch(
  db: DbExecutor,
  input: InsertGauntletBatchInput,
): GauntletBatchRow {
  const row: GauntletBatchRow = {
    id: newId(),
    runId: input.runId,
    scenarioId: input.scenarioId,
    batchIndex: input.batchIndex,
    status: 'running',
    requestedGames: input.requestedGames,
    completedGames: 0,
    startedAt: input.startedAt,
    finishedAt: null,
    errorCode: null,
    message: null,
  };
  db.insert(gauntletBatches).values(row).run();
  return row;
}

export function updateGauntletBatch(
  db: DbExecutor,
  batchId: string,
  patch: {
    status: GauntletBatchStatus;
    completedGames?: number;
    finishedAt?: string;
    errorCode?: string | null;
    message?: string | null;
  },
): void {
  db.update(gauntletBatches)
    .set({
      status: patch.status,
      ...(patch.completedGames !== undefined ? { completedGames: patch.completedGames } : {}),
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.errorCode !== undefined ? { errorCode: patch.errorCode } : {}),
      ...(patch.message !== undefined ? { message: patch.message } : {}),
    })
    .where(eq(gauntletBatches.id, batchId))
    .run();
}

export function findRunningGauntletBatch(
  db: DbExecutor,
  runId: string,
  scenarioId: string,
): GauntletBatchRow | undefined {
  return db
    .select()
    .from(gauntletBatches)
    .where(
      and(
        eq(gauntletBatches.runId, runId),
        eq(gauntletBatches.scenarioId, scenarioId),
        eq(gauntletBatches.status, 'running'),
      ),
    )
    .get();
}
