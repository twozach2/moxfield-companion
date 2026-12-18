import { sha256Hex, stableStringify } from './hashing.js';

/**
 * Seat schedule for the `balanced-24-v1` policy (GAUNTLET-PLAN.md §6.1):
 * trial i runs seat permutation #i (lexicographic, zero-based) of a
 * four-player pod, so over a 24-game cycle every deck occupies every seat
 * and every ordering of the pod occurs exactly once. Pure and deterministic;
 * the engine has no seed control, so balance comes from the schedule.
 */
export const BALANCED_24_SEAT_POLICY = 'balanced-24-v1';
const POD_SIZE = 4;
const CYCLE_LENGTH = 24;

export function seatPolicyCycleLength(policy: string): number {
  if (policy !== BALANCED_24_SEAT_POLICY) {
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
    rulesProfile: input.rulesProfile,
    seatPolicy: input.seatPolicy,
    timeLimitPerGameMs: input.timeLimitPerGameMs,
  };
  return sha256Hex(stableStringify(record));
}
