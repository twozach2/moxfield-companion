import { invalidInput } from './errors.js';
import { sha256Hex, stableStringify } from './hashing.js';

/**
 * Seat schedule for the `balanced-24-v1` policy (GAUNTLET-PLAN.md §6.1):
 * trial i runs seat permutation #i (lexicographic, zero-based) of a
 * four-player pod, so over a 24-game cycle every deck occupies every seat
 * and every ordering of the pod occurs exactly once. Pure and deterministic;
 * the engine has no seed control, so balance comes from the schedule.
 */
export const BALANCED_24_SEAT_POLICY = 'balanced-24-v1';
/**
 * Trial-level successor of `balanced-24-v1` (gauntlet remediation brief
 * §3.2): the seat schedule indexes unique trial SLOTS rather than batches,
 * so restarting, extending, or re-batching an allocation never resets the
 * rotation. Slot i uses permutation `TRIAL_SEAT_ARRANGEMENT[i mod 24]`,
 * where the arrangement lists all 24 permutations in an order that rotates
 * the focal seat 1→2→3→4 every four slots; every full 24-slot cycle still
 * covers each permutation exactly once, and every multiple-of-4 prefix
 * (including 1,000 slots) puts the focal deck in each seat equally often.
 */
export const TRIAL_BALANCED_24_SEAT_POLICY = 'trial-balanced-24-v2';
const POD_SIZE = 4;
const CYCLE_LENGTH = 24;

export function seatPolicyCycleLength(policy: string): number {
  if (policy !== BALANCED_24_SEAT_POLICY && policy !== TRIAL_BALANCED_24_SEAT_POLICY) {
    return 0;
  }
  return CYCLE_LENGTH;
}

/**
 * The zero-based trial index's seat order: result[i] is the pod-role index
 * (0 = focal deck, 1..3 = scenario opponents) sitting in seat i+1.
 */
export function balanced24SeatOrder(trialIndex: number): number[] {
  if (!Number.isInteger(trialIndex) || trialIndex < 0) {
    throw new Error(`trialIndex must be a non-negative integer, got ${trialIndex}`);
  }
  const k = ((trialIndex % CYCLE_LENGTH) + CYCLE_LENGTH) % CYCLE_LENGTH;
  // Factoradic decomposition gives the k-th lexicographic permutation.
  const remaining = [0, 1, 2, POD_SIZE - 1];
  let rest = k;
  const order: number[] = [];
  for (let position = POD_SIZE; position >= 1; position--) {
    const radix = position;
    const digit = rest % radix;
    rest = Math.floor(rest / radix);
    const removed = remaining.splice(digit, 1);
    const picked = removed[0];
    if (picked === undefined) {
      throw new Error('seat permutation invariant violated');
    }
    order.push(picked);
  }
  return order;
}

/**
 * Deterministic per-batch seed from the run's seat/seed schedule. The
 * pinned engine build does not reproduce games from seeds (Phase 0), so
 * this is recorded intent rather than a reproducibility guarantee: if a
 * future engine build honors seeds, recorded schedules replay exactly.
 */
export function deriveGauntletSeed(runId: string, scenarioId: string, batchIndex: number): number {
  const digest = sha256Hex(`${runId}|${scenarioId}|${batchIndex}`);
  // First 8 hex chars -> unsigned 32-bit, then fold into signed int range.
  const unsigned = Number.parseInt(digest.slice(0, 8), 16);
  return unsigned | 0;
}

/**
 * The 24 permutation indices ordered so that consecutive slots rotate the
 * focal seat. Built deterministically, never hand-written: rounds pick, for
 * focal seat 1 then 2 then 3 then 4, the lowest-numbered unused permutation
 * whose role-0 (focal) sits in that seat. Every 24-slot window covers all
 * permutations exactly once; every 4-slot window covers all four focal
 * seats exactly once; every multiple-of-4 prefix is perfectly balanced.
 */
const TRIAL_SEAT_ARRANGEMENT: readonly number[] = (() => {
  const focalSeatOf = new Map<number, number>();
  for (let k = 0; k < CYCLE_LENGTH; k++) {
    focalSeatOf.set(k, balanced24SeatOrder(k).indexOf(0) + 1);
  }
  const used = new Set<number>();
  const arrangement: number[] = [];
  for (let round = 0; round < CYCLE_LENGTH / POD_SIZE; round++) {
    for (let seat = 1; seat <= POD_SIZE; seat++) {
      let picked: number | null = null;
      for (let k = 0; k < CYCLE_LENGTH; k++) {
        if (!used.has(k) && focalSeatOf.get(k) === seat) {
          picked = k;
          break;
        }
      }
      if (picked === null) {
        throw new Error('seat arrangement invariant violated: no unused permutation for seat');
      }
      used.add(picked);
      arrangement.push(picked);
    }
  }
  return arrangement;
})();

/**
 * The zero-based trial SLOT index's seat order under the
 * `trial-balanced-24-v2` policy: result[i] is the pod-role index
 * (0 = focal deck, 1..3 = scenario opponents) sitting in seat i+1.
 * Slot identity is stable across batching, pause/resume, and extension —
 * the same slot always receives the same permutation.
 */
export function trialBalanced24SeatOrder(slotIndex: number): number[] {
  if (!Number.isInteger(slotIndex) || slotIndex < 0) {
    throw new Error(`slotIndex must be a non-negative integer, got ${String(slotIndex)}`);
  }
  const k = TRIAL_SEAT_ARRANGEMENT[slotIndex % CYCLE_LENGTH];
  const permutation = k ?? -1;
  if (permutation < 0 || permutation >= CYCLE_LENGTH) {
    throw new Error('seat arrangement invariant violated: permutation index out of range');
  }
  return balanced24SeatOrder(permutation);
}

/**
 * Smallest seat-cycle-aligned target ≥ `requested`: the number of slots per
 * archetype must be a multiple of the 24-permutation cycle so every seat
 * permutation group is full-size. Ragged groups (e.g. 160 → 2–3 slots per
 * permutation) force tiny engine batches, and per-batch JVM boot cost then
 * dominates wall time. Disclose the rounding to the operator; the rounded
 * target is what the experiment key binds to.
 */
export function nextSeatCycleCount(requested: number): number {
  if (!Number.isInteger(requested) || requested <= 0) {
    throw new Error(`requested must be a positive integer, got ${String(requested)}`);
  }
  return Math.ceil(requested / CYCLE_LENGTH) * CYCLE_LENGTH;
}

/** Inputs that fully determine a run's identity (GAUNTLET-PLAN.md §7.5). */
export interface GauntletConfigDigestInput {
  packId: string;
  packDigest: string;
  focalFunctionalHash: string;
  engineBuild: string;
  gamesPerArchetype: number;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  rulesProfile: Record<string, unknown>;
  adapterVersion: string;
  /** AI pilot configuration (ADR-0010); part of the run identity. */
  pilotProfile: string;
  pilotMonteCarlo: string;
}

/**
 * Digest binding a gauntlet run to its exact inputs. Changing any input
 * changes the digest, so recorded trials are never silently compared across
 * differing configurations. Timestamps are deliberately excluded.
 */
export function computeGauntletConfigDigest(input: GauntletConfigDigestInput): string {
  const record = {
    adapterVersion: input.adapterVersion,
    engineBuild: input.engineBuild,
    focalFunctionalHash: input.focalFunctionalHash,
    gamesPerArchetype: input.gamesPerArchetype,
    packDigest: input.packDigest,
    packId: input.packId,
    pilotMonteCarlo: input.pilotMonteCarlo,
    pilotProfile: input.pilotProfile,
    rulesProfile: input.rulesProfile,
    seatPolicy: input.seatPolicy,
    timeLimitPerGameMs: input.timeLimitPerGameMs,
  };
  return sha256Hex(stableStringify(record));
}

/**
 * Inputs that define which experiments are compatible — i.e. which recorded
 * trials may pool into one cumulative evidence set (gauntlet remediation
 * brief §4.2). Deliberately EXCLUDES the requested allocation size: a
 * 100-game experiment extended to 1,000 games keeps its identity, because
 * batch size and target counts are execution metadata, not game semantics.
 * Bump `experimentKeyVersion` (and the schedule/adapter versions it binds)
 * whenever gameplay-affecting semantics change.
 */
export interface GauntletExperimentKeyInput {
  packId: string;
  packDigest: string;
  focalFunctionalHash: string;
  engineBuild: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  rulesProfile: Record<string, unknown>;
  adapterVersion: string;
  /**
   * AI pilot configuration (ADR-0010): engine profile name or 'default'
   * (no -a flag) and Monte-Carlo refinement 'off' | 'on' | 'max'. These
   * change how every seat plays, so they are gameplay-affecting semantics:
   * key version v2 partitions pilot eras exactly like engine builds do.
   */
  pilotProfile: string;
  pilotMonteCarlo: string;
  /**
   * The exact owned archive subject the experiment freezes. Focal launcher
   * eras have always pinned it (v3); a QUALIFIED collection pins it too
   * (v5, QUAL-SCR-016) so a same-hash subject can never extend another
   * experiment's frozen work, even on the default arm without focal flags.
   */
  focalIdentity?: { deckId: string; revisionId: string };
  /**
   * Explicit collection mode of the request ('qualified' | 'exploratory').
   * Mode-bound keys never pool a qualified collection with an exploratory
   * one: an exploratory enqueue can neither extend a qualified experiment
   * nor silently relabel its slots. Exploratory keys are version v4 (the
   * pre-QUAL-SCR-016 mode vocabulary); qualified keys are v5 and REQUIRE
   * the exact focal subject. Omitting the mode preserves the pre-mode
   * v2/v3 keys for legacy callers and tests.
   */
  collectionMode?: 'qualified' | 'exploratory';
}

export function computeGauntletExperimentKey(input: GauntletExperimentKeyInput): string {
  if (input.collectionMode === 'qualified' && input.focalIdentity === undefined) {
    throw invalidInput(
      'a qualified experiment key must bind the exact focal subject (deck and revision); ' +
        'default-arm qualified collections freeze their owned identity too so same-hash ' +
        'subjects cannot extend another frozen experiment',
    );
  }
  const record = {
    adapterVersion: input.adapterVersion,
    engineBuild: input.engineBuild,
    experimentKeyVersion:
      input.collectionMode === undefined
        ? input.focalIdentity === undefined
          ? 'v2'
          : 'v3'
        : input.collectionMode === 'qualified'
          ? 'v5'
          : 'v4',
    ...(input.collectionMode === undefined ? {} : { collectionMode: input.collectionMode }),
    ...(input.focalIdentity === undefined ? {} : { focalIdentity: input.focalIdentity }),
    focalFunctionalHash: input.focalFunctionalHash,
    packDigest: input.packDigest,
    pilotMonteCarlo: input.pilotMonteCarlo,
    pilotProfile: input.pilotProfile,
    rulesProfile: input.rulesProfile,
    seatPolicy: input.seatPolicy,
    timeLimitPerGameMs: input.timeLimitPerGameMs,
  };
  return sha256Hex(stableStringify(record));
}
