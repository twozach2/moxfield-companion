import { and, eq, sql } from 'drizzle-orm';
import {
  classifyFocalResult,
  invalidInput,
  newId,
  trialBalanced24SeatOrder,
} from '@moxfield-companion/domain';
import type { FocalResultClass } from '@moxfield-companion/domain';
import type { DbExecutor } from '../db.js';
import { asExecutor } from '../db.js';
import type {
  GauntletBatchLeaseRow,
  GauntletExperimentRow,
  GauntletExperimentSlotRow,
} from '../schema.js';
import {
  benchmarkScenarios,
  gauntletBatchLeases,
  gauntletExperimentSlots,
  gauntletExperiments,
} from '../schema.js';

export type GauntletExperimentStatus = 'active' | 'paused' | 'canceled';
export type GauntletSlotState = 'pending' | 'leased' | 'resolved' | 'failed';
/** Explicit collection modes recorded at enqueue (see the schema column). */
export type GauntletCollectionMode = 'qualified' | 'exploratory';

/**
 * Effective collection mode a report displays for one experiment row,
 * derived nonmutatively: null (ledger-era rows created before collection
 * modes existed) reads as `ledger-era` — history, not qualification — and
 * an unrecognized stored value reads as `unknown` instead of being
 * silently relabeled. Never persisted back by a read.
 */
export type EffectiveCollectionMode = 'qualified' | 'exploratory' | 'ledger-era' | 'unknown';

export function effectiveCollectionMode(mode: string | null): EffectiveCollectionMode {
  if (mode === 'qualified' || mode === 'exploratory') return mode;
  return mode === null ? 'ledger-era' : 'unknown';
}

/** Infrastructure retries per slot before it parks as `failed`. */
export const MAX_SLOT_ATTEMPTS = 5;

export interface FindOrCreateExperimentInput {
  packId: string;
  packDigest: string;
  focalDeckId: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string;
  engineBuild: string;
  engineHome: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  rulesProfile: Record<string, unknown>;
  adapterVersion: string;
  /** AI pilot era markers (ADR-0010); the key binds them, the row records them. */
  pilotProfile: string;
  pilotMc: string;
  /**
   * Explicit collection mode of the request. The experiment key already
   * binds it (mode-bound keys never pool qualified and exploratory
   * collections); the row records it so later reports can display the
   * mode instead of relabeling exploration qualified.
   */
  collectionMode: GauntletCollectionMode;
  experimentKey: string;
  targetGamesPerArchetype: number;
  now: string;
}

/**
 * Find-or-create the experiment for a compatibility key, raising its
 * allocation target to at least the requested size. Extension is additive:
 * existing slots and results are never touched (remediation brief §4.2).
 */
export function findOrCreateExperiment(
  db: DbExecutor,
  input: FindOrCreateExperimentInput,
): { experiment: GauntletExperimentRow; created: boolean } {
  const existing = db
    .select()
    .from(gauntletExperiments)
    .where(eq(gauntletExperiments.experimentKey, input.experimentKey))
    .get();
  if (existing !== undefined) {
    if (
      existing.status !== 'canceled' &&
      input.targetGamesPerArchetype > existing.targetGamesPerArchetype
    ) {
      db.update(gauntletExperiments)
        .set({ targetGamesPerArchetype: input.targetGamesPerArchetype, updatedAt: input.now })
        .where(eq(gauntletExperiments.id, existing.id))
        .run();
      return {
        experiment: { ...existing, targetGamesPerArchetype: input.targetGamesPerArchetype },
        created: false,
      };
    }
    return { experiment: existing, created: false };
  }
  const row: GauntletExperimentRow = {
    id: newId(),
    packId: input.packId,
    packDigest: input.packDigest,
    focalDeckId: input.focalDeckId,
    focalRevisionId: input.focalRevisionId,
    focalFunctionalHash: input.focalFunctionalHash,
    engineBuild: input.engineBuild,
    engineHome: input.engineHome,
    seatPolicy: input.seatPolicy,
    timeLimitPerGameMs: input.timeLimitPerGameMs,
    rulesProfileJson: JSON.stringify(input.rulesProfile),
    adapterVersion: input.adapterVersion,
    pilotProfile: input.pilotProfile,
    pilotMc: input.pilotMc,
    collectionMode: input.collectionMode,
    experimentKey: input.experimentKey,
    targetGamesPerArchetype: input.targetGamesPerArchetype,
    priority: 0,
    status: 'active',
    createdAt: input.now,
    updatedAt: input.now,
  };
  db.insert(gauntletExperiments).values(row).run();
  return { experiment: row, created: true };
}

/**
 * Materialize the experiment's planned slots: one per (scenario, slotIndex)
 * up to the target, each preassigned its trial-balanced seat permutation.
 * Idempotent — only missing slots are inserted, so extension from a smaller
 * target adds exactly the delta without touching existing state.
 */
export function ensureExperimentSlots(
  db: DbExecutor,
  experiment: GauntletExperimentRow,
  scenarios: Array<{ id: string }>,
  now: string,
): number {
  const rows: Array<typeof gauntletExperimentSlots.$inferInsert> = [];
  let inserted = 0;
  const flush = (): void => {
    if (rows.length === 0) return;
    db.insert(gauntletExperimentSlots).values(rows).run();
    inserted += rows.length;
    rows.length = 0;
  };
  for (const { id } of scenarios) {
    const scope = sql`${gauntletExperimentSlots.experimentId} = ${experiment.id}
        AND ${gauntletExperimentSlots.scenarioId} = ${id}
        AND ${gauntletExperimentSlots.slotIndex} < ${experiment.targetGamesPerArchetype}`;
    const existing = db
      .select({
        count: sql<number>`COUNT(*)`,
        last: sql<number>`COALESCE(MAX(${gauntletExperimentSlots.slotIndex}), -1)`,
      })
      .from(gauntletExperimentSlots)
      .where(scope)
      .get()!;
    const contiguous = existing.last + 1 === existing.count;
    const occupied = contiguous
      ? null
      : new Set(
          db
            .select({ index: gauntletExperimentSlots.slotIndex })
            .from(gauntletExperimentSlots)
            .where(scope)
            .all()
            .map(({ index }) => index),
        );
    for (
      let slotIndex = contiguous ? existing.count : 0;
      slotIndex < experiment.targetGamesPerArchetype;
      slotIndex++
    ) {
      if (occupied?.has(slotIndex)) continue;
      const seatOrder = trialBalanced24SeatOrder(slotIndex);
      rows.push({
        id: newId(),
        experimentId: experiment.id,
        scenarioId: id,
        slotIndex,
        seatOrderJson: JSON.stringify(seatOrder),
        focalSeat: seatOrder.indexOf(0) + 1,
        state: 'pending',
        attempts: 0,
        createdAt: now,
      });
      // Large allocations exceed SQLite's bind-variable limit in one INSERT.
      if (rows.length === 1_000) flush();
    }
  }
  flush();
  return inserted;
}

export function getExperiment(
  db: DbExecutor,
  experimentId: string,
): GauntletExperimentRow | undefined {
  return db
    .select()
    .from(gauntletExperiments)
    .where(eq(gauntletExperiments.id, experimentId))
    .get();
}

export function listExperiments(db: DbExecutor, limit = 50): GauntletExperimentRow[] {
  return db
    .select()
    .from(gauntletExperiments)
    .orderBy(
      sql`${gauntletExperiments.priority} DESC, ${gauntletExperiments.createdAt} ASC, ${gauntletExperiments.id} ASC`,
    )
    .limit(limit)
    .all();
}

/**
 * One deck's experiments, scoped in SQL BEFORE the limit so a deck's work
 * is never lost behind the global experiment pagination (assertion
 * VAL-ACC-008). Every status is included: paused/canceled experiments are
 * recorded work and provenance, not invisible. Ordering is deterministic
 * even for tied priorities and identical timestamps (id tiebreak).
 */
export function listExperimentsForDeck(
  db: DbExecutor,
  focalDeckId: string,
  {
    limit = 50,
    revisionId,
    packId,
    pilot,
    collectionMode,
  }: {
    limit?: number;
    revisionId?: string;
    packId?: string;
    pilot?: string;
    collectionMode?: GauntletCollectionMode;
  } = {},
): GauntletExperimentRow[] {
  return db
    .select()
    .from(gauntletExperiments)
    .where(
      and(
        eq(gauntletExperiments.focalDeckId, focalDeckId),
        revisionId === undefined ? undefined : eq(gauntletExperiments.focalRevisionId, revisionId),
        packId === undefined ? undefined : eq(gauntletExperiments.packId, packId),
        pilot === undefined
          ? undefined
          : pilot === 'custom'
            ? sql`${gauntletExperiments.pilotProfile} GLOB 'focal:custom:*'`
            : eq(gauntletExperiments.pilotProfile, pilot === 'stock' ? 'focal:stock' : pilot),
        collectionMode === undefined
          ? undefined
          : eq(gauntletExperiments.collectionMode, collectionMode),
      ),
    )
    .orderBy(
      sql`${gauntletExperiments.priority} DESC, ${gauntletExperiments.createdAt} ASC, ${gauntletExperiments.id} ASC`,
    )
    .limit(limit)
    .all();
}

/** Active experiments whose stored pilot era differs from the given config. */
export function countPilotMismatchedExperiments(
  db: DbExecutor,
  pilot: { profile: string; mc: string; adapterVersion?: string },
): number {
  const row = db
    .select({ n: sql<number>`count(*)` })
    .from(gauntletExperiments)
    .where(
      sql`${gauntletExperiments.status} = 'active'
          AND (${gauntletExperiments.pilotProfile} != ${pilot.profile}
               OR ${gauntletExperiments.pilotMc} != ${pilot.mc}
               ${pilot.adapterVersion === undefined ? sql`` : sql`OR ${gauntletExperiments.adapterVersion} != ${pilot.adapterVersion}`})`,
    )
    .get();
  return row?.n ?? 0;
}

export function setExperimentStatus(
  db: DbExecutor,
  experimentId: string,
  status: GauntletExperimentStatus,
  now: string,
): void {
  db.update(gauntletExperiments)
    .set({ status, updatedAt: now })
    .where(eq(gauntletExperiments.id, experimentId))
    .run();
}

export function prioritizeExperiment(db: DbExecutor, experimentId: string, now: string): void {
  const maxPriority =
    db
      .select({ max: sql<number | null>`MAX(${gauntletExperiments.priority})` })
      .from(gauntletExperiments)
      .get()?.max ?? 0;
  db.update(gauntletExperiments)
    .set({ priority: maxPriority + 1, updatedAt: now })
    .where(eq(gauntletExperiments.id, experimentId))
    .run();
}

/**
 * Expire leases whose worker stopped heartbeating, handing their
 * unresolved slots back to pending — or parking them as `failed` once the
 * retry budget is spent. Safe to call from any process before claiming;
 * resolved slots are never touched.
 */
export function reapExpiredLeases(
  db: DbExecutor,
  now: string,
): { expiredLeases: number; requeuedSlots: number; failedSlots: number } {
  return db.transaction((tx) => {
    const executor = asExecutor(tx);
    const cutoff = new Date(now).toISOString();
    const expired = executor
      .select()
      .from(gauntletBatchLeases)
      .where(
        sql`${gauntletBatchLeases.state} = 'active' AND ${gauntletBatchLeases.expiresAt} <= ${cutoff}`,
      )
      .all();
    let requeued = 0;
    let failed = 0;
    for (const lease of expired) {
      executor
        .update(gauntletBatchLeases)
        .set({ state: 'expired', finishedAt: now })
        .where(eq(gauntletBatchLeases.id, lease.id))
        .run();
      const slotIds = JSON.parse(lease.slotIdsJson) as string[];
      for (const slotId of slotIds) {
        const updated = executor
          .update(gauntletExperimentSlots)
          .set({
            state: sql`CASE WHEN ${gauntletExperimentSlots.attempts} >= ${MAX_SLOT_ATTEMPTS} THEN 'failed' ELSE 'pending' END`,
            lastError: sql`CASE WHEN ${gauntletExperimentSlots.attempts} >= ${MAX_SLOT_ATTEMPTS}
              THEN 'retry budget exhausted across expired leases'
              ELSE 'lease expired before the batch finished' END`,
          })
          .where(
            sql`${gauntletExperimentSlots.id} = ${slotId} AND ${gauntletExperimentSlots.state} = 'leased'`,
          )
          .run();
        if (updated.changes > 0) {
          const state = executor
            .select({ state: gauntletExperimentSlots.state })
            .from(gauntletExperimentSlots)
            .where(eq(gauntletExperimentSlots.id, slotId))
            .get()?.state;
          if (state === 'failed') {
            failed += 1;
          } else {
            requeued += 1;
          }
        }
      }
    }
    return { expiredLeases: expired.length, requeuedSlots: requeued, failedSlots: failed };
  });
}

export interface ClaimedBatch {
  lease: GauntletBatchLeaseRow;
  experiment: GauntletExperimentRow;
  slots: GauntletExperimentSlotRow[];
}

/**
 * Atomically claim the next executable batch: the largest pending
 * same-permutation slot group from the highest-priority active experiment
 * with the fewest resolved slots (coverage first, then throughput), capped
 * at batchSize. Two concurrent claimers can never receive the same slot —
 * the state flip happens inside one transaction.
 */
export function claimNextBatch(
  db: DbExecutor,
  options: {
    workerId: string;
    batchSize: number;
    now: string;
    leaseTtlMs: number;
    /** The worker's own AI pilot configuration (ADR-0010): experiments from
     * a different pilot era are never claimed, so mixed-era evidence cannot
     * happen by accident. */
    pilotProfile: string;
    pilotMc: string;
    adapterVersion?: string;
  },
): ClaimedBatch | null {
  return db.transaction((tx) => {
    const executor = asExecutor(tx);
    const group = executor.all<{
      experimentId: string;
      scenarioId: string;
      seatOrderJson: string;
      pending: number;
    }>(sql`
        WITH eligible AS MATERIALIZED (
          SELECT e.id, e.priority,
                 (SELECT COUNT(*) FROM gauntlet_experiment_slots r
                   WHERE r.experiment_id = e.id AND r.state = 'resolved') AS resolved
          FROM gauntlet_experiments e
          WHERE e.status = 'active'
            AND e.pilot_profile = ${options.pilotProfile}
            AND e.pilot_mc = ${options.pilotMc}
            ${options.adapterVersion === undefined ? sql`` : sql`AND e.adapter_version = ${options.adapterVersion}`}
            AND EXISTS (SELECT 1 FROM gauntlet_experiment_slots p
              WHERE p.experiment_id = e.id AND p.state = 'pending')
        )
        SELECT s.experiment_id AS experimentId, s.scenario_id AS scenarioId,
               s.seat_order_json AS seatOrderJson, COUNT(*) AS pending
        FROM gauntlet_experiment_slots s
        JOIN eligible e ON e.id = s.experiment_id
        WHERE s.state = 'pending'
        GROUP BY s.experiment_id, s.scenario_id, s.seat_order_json
        ORDER BY e.priority DESC, e.resolved ASC, pending DESC,
          s.experiment_id, s.scenario_id, s.seat_order_json
        LIMIT 1
      `)[0];
    if (group === undefined) {
      return null;
    }
    const claimed = executor
      .select()
      .from(gauntletExperimentSlots)
      .where(
        sql`${gauntletExperimentSlots.experimentId} = ${group.experimentId}
            AND ${gauntletExperimentSlots.scenarioId} = ${group.scenarioId}
            AND ${gauntletExperimentSlots.seatOrderJson} = ${group.seatOrderJson}
            AND ${gauntletExperimentSlots.state} = 'pending'`,
      )
      .orderBy(gauntletExperimentSlots.slotIndex)
      .limit(options.batchSize)
      .all();
    if (claimed.length === 0) {
      return null;
    }
    const slotIds = claimed.map((slot) => slot.id);
    executor
      .update(gauntletExperimentSlots)
      .set({ state: 'leased', attempts: sql`${gauntletExperimentSlots.attempts} + 1` })
      .where(
        sql`${gauntletExperimentSlots.id} IN (${sql.join(
          slotIds.map((id) => sql`${id}`),
          sql`, `,
        )})`,
      )
      .run();
    const now = options.now;
    const lease: GauntletBatchLeaseRow = {
      id: newId(),
      experimentId: group.experimentId,
      scenarioId: group.scenarioId,
      slotIdsJson: JSON.stringify(slotIds),
      workerId: options.workerId,
      attempt: 1,
      state: 'active',
      claimedAt: now,
      heartbeatAt: now,
      expiresAt: new Date(Date.parse(now) + options.leaseTtlMs).toISOString(),
      finishedAt: null,
    };
    executor.insert(gauntletBatchLeases).values(lease).run();
    const experiment = executor
      .select()
      .from(gauntletExperiments)
      .where(eq(gauntletExperiments.id, group.experimentId))
      .get();
    if (experiment === undefined) {
      throw new Error(`experiment ${group.experimentId} vanished mid-claim`);
    }
    return { lease, experiment, slots: claimed };
  });
}

export function heartbeatLease(
  db: DbExecutor,
  leaseId: string,
  now: string,
  leaseTtlMs: number,
): boolean {
  const cutoff = new Date(now).toISOString();
  const updated = db
    .update(gauntletBatchLeases)
    .set({
      heartbeatAt: now,
      expiresAt: new Date(Date.parse(now) + leaseTtlMs).toISOString(),
    })
    .where(
      sql`${gauntletBatchLeases.id} = ${leaseId} AND ${gauntletBatchLeases.state} = 'active'
        AND ${gauntletBatchLeases.expiresAt} > ${cutoff}`,
    )
    .run();
  // An expired lease cannot be revived, even before the reaper sees it.
  return updated.changes > 0;
}

export interface SlotResult {
  slotId: string;
  outcome: 'win' | 'loss' | 'draw' | 'timeout';
  focalOutcome: 'win' | 'loss' | 'draw' | 'timeout';
  winnerSeat: number | null;
  turns: number | null;
  durationMs: number | null;
  endReason: string;
  message: string | null;
}

export interface CompleteBatchInput {
  leaseId: string;
  now: string;
  /** Terminal results in engine play order; missing slot ids are unfinished. */
  results: SlotResult[];
  /** Why unresolved slots exist (crash/watchdog); they requeue for retry. */
  interruptionReason: string | null;
}

export interface CompleteBatchOutcome {
  leaseLost: boolean;
  recorded: number;
  duplicates: number;
  requeued: number;
  failed: number;
}

/**
 * Only an active, unexpired lease may settle the slots listed on that
 * lease. A late delivery must not touch slots claimed by a newer lease.
 * Duplicate deliveries are no-ops; unfinished slots requeue until the
 * retry budget is spent.
 */
export function completeBatch(db: DbExecutor, input: CompleteBatchInput): CompleteBatchOutcome {
  return db.transaction((tx) => {
    const executor = asExecutor(tx);
    const lease = executor
      .select()
      .from(gauntletBatchLeases)
      .where(eq(gauntletBatchLeases.id, input.leaseId))
      .get();
    if (lease?.state === 'completed') {
      return {
        leaseLost: false,
        recorded: 0,
        duplicates: input.results.length,
        requeued: 0,
        failed: 0,
      };
    }
    if (lease?.state !== 'active' || lease.expiresAt <= new Date(input.now).toISOString()) {
      return { leaseLost: true, recorded: 0, duplicates: 0, requeued: 0, failed: 0 };
    }
    const ownedSlots = new Set(JSON.parse(lease.slotIdsJson) as string[]);
    let recorded = 0;
    let duplicates = 0;
    for (const result of input.results) {
      if (!ownedSlots.has(result.slotId)) {
        throw invalidInput(`slot ${result.slotId} is not covered by lease ${input.leaseId}`);
      }
      const updated = executor
        .update(gauntletExperimentSlots)
        .set({
          state: 'resolved',
          outcome: result.outcome,
          focalOutcome: result.focalOutcome,
          winnerSeat: result.winnerSeat,
          turns: result.turns,
          durationMs: result.durationMs,
          endReason: result.endReason,
          message: result.message,
          resolvedAt: input.now,
          lastError: null,
        })
        .where(
          sql`${gauntletExperimentSlots.id} = ${result.slotId} AND ${gauntletExperimentSlots.state} = 'leased'`,
        )
        .run();
      if (updated.changes > 0) {
        recorded += 1;
      } else {
        duplicates += 1;
      }
    }
    const resultSet = new Set(input.results.map((result) => result.slotId));
    let requeued = 0;
    let failed = 0;
    const reason = input.interruptionReason ?? 'batch returned no terminal result for the slot';
    for (const slotId of ownedSlots) {
      if (resultSet.has(slotId)) {
        continue;
      }
      const updated = executor
        .update(gauntletExperimentSlots)
        .set({
          state: sql`CASE WHEN ${gauntletExperimentSlots.attempts} >= ${MAX_SLOT_ATTEMPTS} THEN 'failed' ELSE 'pending' END`,
          lastError: sql`CASE WHEN ${gauntletExperimentSlots.attempts} >= ${MAX_SLOT_ATTEMPTS}
              THEN ${'retry budget exhausted: ' + reason}
              ELSE ${reason} END`,
        })
        .where(
          sql`${gauntletExperimentSlots.id} = ${slotId} AND ${gauntletExperimentSlots.state} = 'leased'`,
        )
        .run();
      if (updated.changes > 0) {
        const state = executor
          .select({ state: gauntletExperimentSlots.state })
          .from(gauntletExperimentSlots)
          .where(eq(gauntletExperimentSlots.id, slotId))
          .get()?.state;
        if (state === 'failed') {
          failed += 1;
        } else {
          requeued += 1;
        }
      } else {
        duplicates += 1;
      }
    }
    executor
      .update(gauntletBatchLeases)
      .set({ state: 'completed', finishedAt: input.now })
      .where(eq(gauntletBatchLeases.id, input.leaseId))
      .run();
    return { leaseLost: false, recorded, duplicates, requeued, failed };
  });
}

/** Raise an experiment's allocation target (extension only grows). */
export function setExperimentTarget(
  db: DbExecutor,
  experimentId: string,
  targetGamesPerArchetype: number,
  now: string,
): void {
  db.update(gauntletExperiments)
    .set({ targetGamesPerArchetype, updatedAt: now })
    .where(eq(gauntletExperiments.id, experimentId))
    .run();
}

/** Number of leases currently held active across all workers. */
export function countActiveLeases(db: DbExecutor): number {
  return (
    db
      .select({ n: sql<number>`COUNT(*)` })
      .from(gauntletBatchLeases)
      .where(eq(gauntletBatchLeases.state, 'active'))
      .get()?.n ?? 0
  );
}

/** Abort an active lease (pause/cancel path): unresolved slots requeue. */
export function abortLease(db: DbExecutor, leaseId: string, now: string, reason: string): void {
  db.transaction((tx) => {
    const executor = asExecutor(tx);
    const lease = executor
      .select()
      .from(gauntletBatchLeases)
      .where(eq(gauntletBatchLeases.id, leaseId))
      .get();
    if (lease === undefined || lease.state !== 'active') {
      return;
    }
    executor
      .update(gauntletBatchLeases)
      .set({ state: 'aborted', finishedAt: now })
      .where(eq(gauntletBatchLeases.id, leaseId))
      .run();
    for (const slotId of JSON.parse(lease.slotIdsJson) as string[]) {
      executor
        .update(gauntletExperimentSlots)
        .set({ state: 'pending', lastError: reason })
        .where(
          sql`${gauntletExperimentSlots.id} = ${slotId} AND ${gauntletExperimentSlots.state} = 'leased'`,
        )
        .run();
    }
  });
}

/** All durable experiments; no per-experiment scans and no global list limit. */
export function readExperimentQueue(db: DbExecutor, now: Date) {
  const experiments = db
    .select({
      id: gauntletExperiments.id,
      deckId: gauntletExperiments.focalDeckId,
      revisionId: gauntletExperiments.focalRevisionId,
      packId: gauntletExperiments.packId,
      pilotProfile: gauntletExperiments.pilotProfile,
      pilotMc: gauntletExperiments.pilotMc,
      status: gauntletExperiments.status,
      collectionMode: gauntletExperiments.collectionMode,
      priority: gauntletExperiments.priority,
      target: gauntletExperiments.targetGamesPerArchetype,
    })
    .from(gauntletExperiments)
    .orderBy(
      sql`${gauntletExperiments.priority} DESC, ${gauntletExperiments.createdAt} ASC, ${gauntletExperiments.id} ASC`,
    )
    .all();
  const start = new Date(now.getTime() - 3_600_000).toISOString();
  const groups = db.all<{
    experimentId: string;
    state: string;
    outcome: string | null;
    focalOutcome: string | null;
    winnerSeat: number | null;
    focalSeat: number | null;
    endReason: string | null;
    count: number;
    recent: number;
  }>(sql`
    SELECT experiment_id AS experimentId, state, outcome, focal_outcome AS focalOutcome,
           winner_seat AS winnerSeat, focal_seat AS focalSeat, end_reason AS endReason,
           COUNT(*) AS count,
           SUM(CASE WHEN state = 'resolved' AND resolved_at >= ${start}
                     AND resolved_at <= ${now.toISOString()} THEN 1 ELSE 0 END) AS recent
    FROM gauntlet_experiment_slots
    GROUP BY experiment_id, state, outcome, focal_outcome, winner_seat, focal_seat, end_reason
  `);
  const rows = experiments.map((experiment) => ({
    ...experiment,
    total: 0,
    pending: 0,
    leased: 0,
    resolved: 0,
    failed: 0,
    censored: 0,
    errors: 0,
    resolvedLastHour: 0,
  }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const group of groups) {
    const row = byId.get(group.experimentId);
    if (row === undefined) continue;
    row.total += group.count;
    switch (group.state) {
      case 'pending':
        row.pending += group.count;
        break;
      case 'leased':
        row.leased += group.count;
        break;
      case 'failed':
        row.failed += group.count;
        break;
      case 'resolved': {
        row.resolved += group.count;
        row.resolvedLastHour += group.recent;
        const result = classifyFocalResult({ ...group, outcome: group.outcome ?? '' });
        if (result === 'timeout') row.censored += group.count;
        else if (result === 'error') row.errors += group.count;
        break;
      }
    }
  }
  return rows;
}

/** One experiment's progress: durable counts, no invented completions. */
export interface ExperimentProgress {
  experiment: GauntletExperimentRow;
  slots: { total: number; pending: number; leased: number; resolved: number; failed: number };
  /**
   * Resolved slots from the focal deck's perspective: the recorded focal
   * outcome is authoritative, a global win resolves from the winner seat
   * vs the slot's scheduled focal seat, and a raw global `loss` stays a
   * recorded error under the existing ledger semantics. Unprovable
   * provenance counts as a conservative error — never a natural loss and
   * never a natural completion.
   */
  outcomes: { wins: number; losses: number; draws: number; timeouts: number; errors: number };
  /** Resolved slot counts per (scenario, focal seat) — seat coverage. */
  seatCoverage: Array<{ scenarioId: string; focalSeat: number; resolved: number }>;
  resolvedLastHour: number;
}

/** Plural tally keys of the progress outcome record, by classified result. */
const PROGRESS_OUTCOME_KEYS: Record<
  FocalResultClass,
  'wins' | 'losses' | 'draws' | 'timeouts' | 'errors'
> = {
  win: 'wins',
  loss: 'losses',
  draw: 'draws',
  timeout: 'timeouts',
  error: 'errors',
};

export function experimentProgress(
  db: DbExecutor,
  experimentId: string,
): ExperimentProgress | null {
  const experiment = getExperiment(db, experimentId);
  if (experiment === undefined) {
    return null;
  }
  const stateRows = db
    .select({ state: gauntletExperimentSlots.state, n: sql<number>`COUNT(*)` })
    .from(gauntletExperimentSlots)
    .where(eq(gauntletExperimentSlots.experimentId, experimentId))
    .groupBy(gauntletExperimentSlots.state)
    .all();
  const slots = { total: 0, pending: 0, leased: 0, resolved: 0, failed: 0 };
  for (const row of stateRows) {
    slots.total += row.n;
    if (row.state === 'pending') slots.pending += row.n;
    else if (row.state === 'leased') slots.leased += row.n;
    else if (row.state === 'resolved') slots.resolved += row.n;
    else if (row.state === 'failed') slots.failed += row.n;
  }
  const outcomeRows = db
    .select({
      outcome: gauntletExperimentSlots.outcome,
      focalOutcome: gauntletExperimentSlots.focalOutcome,
      winnerSeat: gauntletExperimentSlots.winnerSeat,
      focalSeat: gauntletExperimentSlots.focalSeat,
      endReason: gauntletExperimentSlots.endReason,
      n: sql<number>`COUNT(*)`,
    })
    .from(gauntletExperimentSlots)
    .where(
      sql`${gauntletExperimentSlots.experimentId} = ${experimentId} AND ${gauntletExperimentSlots.state} = 'resolved'`,
    )
    .groupBy(
      gauntletExperimentSlots.outcome,
      gauntletExperimentSlots.focalOutcome,
      gauntletExperimentSlots.winnerSeat,
      gauntletExperimentSlots.focalSeat,
      gauntletExperimentSlots.endReason,
    )
    .all();
  const outcomes = { wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
  for (const row of outcomeRows) {
    // Raw global outcomes are not focal results: a global win only counts
    // for the focal deck when the focal seat won, unprovable provenance
    // stays a conservative error, never a natural loss, and the recorded
    // end reason keeps censoring out of natural completions.
    outcomes[
      PROGRESS_OUTCOME_KEYS[
        classifyFocalResult({
          outcome: row.outcome ?? '',
          focalOutcome: row.focalOutcome ?? null,
          winnerSeat: row.winnerSeat ?? null,
          focalSeat: row.focalSeat ?? null,
          endReason: row.endReason ?? null,
        })
      ]
    ] += row.n;
  }
  const seatCoverage = db.all<{ scenarioId: string; focalSeat: number; resolved: number }>(sql`
      SELECT scenario_id AS scenarioId, focal_seat AS focalSeat, COUNT(*) AS resolved
      FROM gauntlet_experiment_slots
      WHERE experiment_id = ${experimentId} AND state = 'resolved'
      GROUP BY scenario_id, focal_seat
      ORDER BY scenario_id, focal_seat
    `);
  const now = new Date();
  const resolvedLastHour =
    db
      .select({ n: sql<number>`COUNT(*)` })
      .from(gauntletExperimentSlots)
      .where(
        sql`${gauntletExperimentSlots.experimentId} = ${experimentId}
            AND ${gauntletExperimentSlots.state} = 'resolved'
            AND ${gauntletExperimentSlots.resolvedAt} >= ${new Date(now.getTime() - 3_600_000).toISOString()}
            AND ${gauntletExperimentSlots.resolvedAt} <= ${now.toISOString()}`,
      )
      .get()?.n ?? 0;
  return { experiment, slots, outcomes, seatCoverage, resolvedLastHour };
}

/**
 * Focal outcomes and planned coverage from the common zero-based prefix.
 * The immutable raw global outcome and recorded winning seat travel with
 * each row so coverage and comparison classification can reuse the shared
 * focal-result policy (validated provenance derivation, raw `loss` as a
 * recorded error) instead of a second slot-local one.
 */
export function listExperimentComparisonSlots(
  db: DbExecutor,
  experimentId: string,
  gamesPerScenario: number,
) {
  return db
    .select({
      scenarioId: gauntletExperimentSlots.scenarioId,
      slotIndex: gauntletExperimentSlots.slotIndex,
      focalSeat: gauntletExperimentSlots.focalSeat,
      seatOrderJson: gauntletExperimentSlots.seatOrderJson,
      state: gauntletExperimentSlots.state,
      outcome: gauntletExperimentSlots.outcome,
      focalOutcome: gauntletExperimentSlots.focalOutcome,
      winnerSeat: gauntletExperimentSlots.winnerSeat,
      endReason: gauntletExperimentSlots.endReason,
    })
    .from(gauntletExperimentSlots)
    .where(
      sql`${gauntletExperimentSlots.experimentId} = ${experimentId}
          AND ${gauntletExperimentSlots.slotIndex} < ${gamesPerScenario}`,
    )
    .all();
}

/**
 * Read retained telemetry from the same prefix as comparison coverage.
 * Keyset paging bounds retained message data using the unique slot position.
 * Use inside the report's read transaction so coverage and telemetry see
 * the same snapshot even if a worker commits results during the scan.
 */
export function* iterateExperimentDiagnosticSlots(
  db: DbExecutor,
  experimentId: string,
  gamesPerScenario: number,
) {
  const slots = gauntletExperimentSlots;
  const pageSize = 128;
  let cursor: { scenarioId: string; slotIndex: number } | undefined;
  while (true) {
    const after =
      cursor === undefined
        ? sql``
        : sql`AND (${slots.scenarioId}, ${slots.slotIndex}) > (${cursor.scenarioId}, ${cursor.slotIndex})`;
    const page = db
      .select({
        scenarioId: slots.scenarioId,
        slotIndex: slots.slotIndex,
        focalSeat: slots.focalSeat,
        state: slots.state,
        outcome: slots.outcome,
        focalOutcome: slots.focalOutcome,
        winnerSeat: slots.winnerSeat,
        endReason: slots.endReason,
        turns: slots.turns,
        message: slots.message,
      })
      .from(slots)
      .where(
        sql`${slots.experimentId} = ${experimentId}
          AND ${slots.slotIndex} < ${gamesPerScenario} AND ${slots.state} = 'resolved' ${after}`,
      )
      .orderBy(slots.scenarioId, slots.slotIndex)
      .limit(pageSize)
      .all();
    yield* page;
    if (page.length < pageSize) return;
    cursor = page.at(-1);
  }
}

/** One resolved worker slot shaped like a trial for standings/evidence
 * aggregation. The pod composition is reconstructed from the pack's
 * scenario definition (role 0 = focal, role r = scenario opponent r-1)
 * and the slot's recorded seat order; provenance columns mirror the
 * gauntlet_trials shape so the reporting layer can union both streams
 * without ever merging incompatible evidence. Tested revision/hash,
 * pack/runtime/pilot identity and the recorded end reason travel with
 * each row so watchdog-versus-engine-clock censoring stays inspectable
 * outside storage. */
export interface GauntletSlotJoin {
  slotId: string;
  scenarioId: string;
  packId: string;
  packDigest: string;
  focalDeckId: string | null;
  /** Exact tested focal revision of the owning experiment. */
  focalRevisionId: string | null;
  focalFunctionalHash: string;
  seatsJson: string;
  outcome: string;
  focalOutcome: string | null;
  focalSeat: number | null;
  scheduleVersion: string | null;
  /**
   * End-reason provenance from the slot row (natural | engine_clock |
   * adapter_watchdog | engine_crash | unknown); slots carry no quality
   * flags column, so that side of the trial provenance stays null here.
   */
  endReason: string | null;
  qualityFlags: string | null;
  evidenceClass: string;
  experimentKey: string;
  engineBuild: string;
  adapterVersion: string;
  pilotProfile: string;
  pilotMc: string;
  collectionMode: string | null;
  winnerSeat: number | null;
  /** Recorded duration; input to the effective legacy clock-suspect derivation. */
  durationMs: number | null;
  resolvedAt: string | null;
}

export function listGauntletSlotJoins(db: DbExecutor): GauntletSlotJoin[] {
  const rows = db
    .select({
      slotId: gauntletExperimentSlots.id,
      packId: gauntletExperiments.packId,
      packDigest: gauntletExperiments.packDigest,
      focalDeckId: gauntletExperiments.focalDeckId,
      focalRevisionId: gauntletExperiments.focalRevisionId,
      focalFunctionalHash: gauntletExperiments.focalFunctionalHash,
      scenarioId: gauntletExperimentSlots.scenarioId,
      seatOrderJson: gauntletExperimentSlots.seatOrderJson,
      outcome: gauntletExperimentSlots.outcome,
      focalOutcome: gauntletExperimentSlots.focalOutcome,
      focalSeat: gauntletExperimentSlots.focalSeat,
      scheduleVersion: gauntletExperiments.seatPolicy,
      endReason: gauntletExperimentSlots.endReason,
      experimentKey: gauntletExperiments.experimentKey,
      engineBuild: gauntletExperiments.engineBuild,
      adapterVersion: gauntletExperiments.adapterVersion,
      pilotProfile: gauntletExperiments.pilotProfile,
      pilotMc: gauntletExperiments.pilotMc,
      collectionMode: gauntletExperiments.collectionMode,
      durationMs: gauntletExperimentSlots.durationMs,
      winnerSeat: gauntletExperimentSlots.winnerSeat,
      resolvedAt: gauntletExperimentSlots.resolvedAt,
    })
    .from(gauntletExperimentSlots)
    .innerJoin(
      gauntletExperiments,
      eq(gauntletExperimentSlots.experimentId, gauntletExperiments.id),
    )
    .innerJoin(benchmarkScenarios, eq(gauntletExperimentSlots.scenarioId, benchmarkScenarios.id))
    .where(eq(gauntletExperimentSlots.state, 'resolved'))
    .all();
  const opponentsByScenario = new Map<string, Array<{ deckId: string }>>();
  for (const scenario of db
    .select({
      id: benchmarkScenarios.id,
      opponentsJson: benchmarkScenarios.opponentsJson,
    })
    .from(benchmarkScenarios)
    .all()) {
    opponentsByScenario.set(
      scenario.id,
      JSON.parse(scenario.opponentsJson) as Array<{ deckId: string }>,
    );
  }
  const joins: GauntletSlotJoin[] = [];
  for (const row of rows) {
    const seatOrder = JSON.parse(row.seatOrderJson) as number[];
    const opponents = opponentsByScenario.get(row.scenarioId) ?? [];
    const seats = seatOrder.map((role) => ({
      deckId: role === 0 ? (row.focalDeckId ?? '') : (opponents[role - 1]?.deckId ?? ''),
    }));
    joins.push({
      slotId: row.slotId,
      scenarioId: row.scenarioId,
      packId: row.packId,
      packDigest: row.packDigest,
      focalDeckId: row.focalDeckId,
      focalRevisionId: row.focalRevisionId,
      focalFunctionalHash: row.focalFunctionalHash,
      seatsJson: JSON.stringify(seats),
      outcome: row.outcome ?? '',
      focalOutcome: row.focalOutcome,
      focalSeat: row.focalSeat,
      scheduleVersion: row.scheduleVersion,
      endReason: row.endReason,
      qualityFlags: null,
      evidenceClass: 'certified',
      experimentKey: row.experimentKey,
      engineBuild: row.engineBuild,
      adapterVersion: row.adapterVersion,
      pilotProfile: row.pilotProfile,
      pilotMc: row.pilotMc,
      collectionMode: row.collectionMode,
      durationMs: row.durationMs,
      winnerSeat: row.winnerSeat,
      resolvedAt: row.resolvedAt,
    });
  }
  return joins;
}
