/**
 * Shared focal-result classification (accounting remediation).
 *
 * Raw `outcome=win` means somebody won the pod, not necessarily the focal
 * seat; raw global `loss` is not a real terminal class at all — under the
 * recorded ledger semantics it marks a recorded error. Standings, deck
 * evidence and experiment progress must therefore resolve the focal result
 * from validated focal provenance, and provenance that cannot establish a
 * natural result must stay out of the natural W/L/D denominators: it is
 * counted conservatively as an error, never guessed into a natural loss
 * and never assigned an invented seat.
 */

/** Terminal classes used by every focal tally. */
export type FocalResultClass = 'win' | 'loss' | 'draw' | 'timeout' | 'error';

/** Immutable per-trial provenance needed to classify the focal result. */
export interface FocalTrialProvenance {
  /** Raw global terminal class as recorded by the producing run. */
  outcome: string;
  /** Focal-centric classification recorded by the producing run, if any. */
  focalOutcome: string | null;
  /** 1-based winning seat, or null when nobody won. */
  winnerSeat: number | null;
  /**
   * 1-based focal seat when unambiguously established (recorded by the run,
   * or derived from a unique deck-id occupancy); null when unknown or
   * ambiguous. Never guessed here.
   */
  focalSeat: number | null;
  /**
   * Recorded end reason of the producing run/slot (natural | engine_clock |
   * adapter_watchdog | engine_crash | unknown); null when the producing era
   * recorded none. Available censoring provenance must stay out of natural
   * outcomes even when a recorded outcome looks natural.
   */
  endReason?: string | null;
  /**
   * Effective quality flags of the row (the stored column, or the pure
   * nonmutating derivation for legacy rows whose sweep has not run).
   * `suspect_engine_clock` documents a forced clock ending the legacy
   * parser recorded as a resolved win — censoring, never an invented end
   * reason and never a natural completion.
   */
  qualityFlags?: string | null;
}

/** Whether a comma-joined quality-flags column carries the given flag. */
export function hasQualityFlag(qualityFlags: string | null | undefined, flag: string): boolean {
  return (qualityFlags ?? '').split(',').includes(flag);
}

/**
 * Resolves the focal seat from immutable pod provenance. The recorded seat
 * wins when it is a valid 1-based seat of the recorded pod; otherwise the
 * focal deck must occupy exactly one seat. Mirror occupancy (two or more
 * seats of the same deck id) and missing seat tables are ambiguous and
 * return null instead of a guessed seat.
 */
export function resolveRecordedFocalSeat(
  recorded: number | null,
  focalDeckId: string,
  seats: ReadonlyArray<{ deckId: string }>,
): number | null {
  if (recorded !== null && Number.isInteger(recorded) && recorded >= 1) {
    return recorded <= seats.length ? recorded : null;
  }
  let seat: number | null = null;
  for (let index = 0; index < seats.length; index++) {
    if (seats[index]?.deckId !== focalDeckId) continue;
    if (seat !== null) return null;
    seat = index + 1;
  }
  return seat;
}

/**
 * Classifies one trial's result from the focal deck's perspective:
 *
 * - recorded censoring provenance dominates: an adapter-watchdog or
 *   engine-clock end reason — or the effective legacy suspect flag
 *   documenting the same forced clock ending — is a timeout (the shared
 *   censoring tally class), never a natural completion and never an
 *   invented end reason; any other recorded non-natural end reason
 *   (engine_crash, unknown) is a conservative error. This mirrors the
 *   slot classifier so both perspectives agree on the same recorded
 *   provenance;
 * - the recorded focal outcome is authoritative for global wins;
 * - raw global draw/timeout/error keep their own classes (a timeout is
 *   censoring from the adapter watchdog or engine clock, never a draw);
 * - raw global `loss` is a recorded error under the existing ledger
 *   semantics, never a natural focal loss;
 * - a global win without usable focal provenance (no recorded focal
 *   outcome and no established focal seat or winner seat) is a
 *   conservative error: it never becomes a natural loss and never enters
 *   the natural win/loss/draw denominator;
 * - an unrecognized outcome value is a conservative error.
 */
export function classifyFocalResult(provenance: FocalTrialProvenance): FocalResultClass {
  const { outcome, focalOutcome, winnerSeat, endReason, qualityFlags } = provenance;
  const focalSeat =
    provenance.focalSeat !== null &&
    Number.isInteger(provenance.focalSeat) &&
    provenance.focalSeat >= 1
      ? provenance.focalSeat
      : null;
  if (endReason === 'engine_clock' || endReason === 'adapter_watchdog') return 'timeout';
  if (hasQualityFlag(qualityFlags, 'suspect_engine_clock')) return 'timeout';
  if (focalOutcome === 'timeout') return 'timeout';
  if (endReason !== null && endReason !== undefined && endReason !== 'natural') return 'error';
  if (outcome === 'timeout') return 'timeout';
  if (outcome === 'error' || outcome === 'loss') return 'error';
  if (outcome === 'draw') return 'draw';
  if (outcome === 'win') {
    if (focalOutcome === 'win') return 'win';
    if (focalOutcome === 'loss') return 'loss';
    if (focalSeat !== null && winnerSeat !== null) {
      return winnerSeat === focalSeat ? 'win' : 'loss';
    }
    return 'error';
  }
  return 'error';
}
