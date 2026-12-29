import {
  compareStrings,
  classifyFocalResult,
  isNaturalSourceRecord,
  resolveRecordedFocalSeat,
} from '@moxfield-companion/domain';
import type { GauntletOutcome } from '@moxfield-companion/contracts';

/**
 * Per-deck outcome aggregation across all recorded trials (GAUNTLET-PLAN.md
 * §6.1: raw trial outcomes are authoritative; summaries are derived).
 *
 * Every game records all four seats' decks and the winning seat, so each
 * deck accumulates evidence in two separate classes:
 *
 * - **as focal**: the deck was the benchmark subject. Its scheduled slots
 *   include timeouts and errors; wins/losses/draws come from its own
 *   designed experiment (focal-centric classification).
 * - **as opponent**: the deck rode in someone else's benchmark pod. Only
 *   natural global results contribute (censoring, errors and timeouts are
 *   evidence for nobody); the opponent mix was chosen for the focal deck's
 *   scenario, so these counts are supplementary observations and must
 *   never be merged into the focal benchmark score (§3.4).
 */
export interface StandingTrial {
  runId: string;
  packId: string;
  focalDeckId: string;
  /** Seat index (1-based) → deck id occupying that seat. */
  seats: Array<{ deckId: string }>;
  winnerSeat: number | null;
  outcome: GauntletOutcome;
  /**
   * Focal-centric classification recorded by the run that played the game
   * (authoritative — it knew its own seat schedule). Legacy rows always
   * carry it; when absent the seat table resolves the focal seat, which is
   * only correct when the focal deck occupies a unique deck id.
   */
  focalOutcome?: GauntletOutcome | null;
  /** 1-based focal seat recorded by the run; null for legacy trials. */
  focalSeat?: number | null;
  /** Seat-schedule version; null = legacy batch-indexed rotation. */
  scheduleVersion?: string | null;
  /**
   * Allocation-independent compatibility identity of the producing runs
   * (engine build, rules profile, seat policy, adapter version). Null for
   * legacy trials recorded before the key existed. Trials with different
   * keys must never merge into one tally (remediation brief Phase D).
   */
  compatibilityKey?: string | null;
  /** certified | historical_pilot; null when the run predates the column. */
  evidenceClass?: string | null;
  /**
   * Recorded end reason of the producing run/slot; available censoring
   * provenance must stay out of natural outcomes (never guessed for rows
   * whose era recorded none).
   */
  endReason?: string | null;
  /**
   * Effective quality flags (the stored column, or the pure nonmutating
   * derivation for legacy rows whose sweep has not run); a suspect
   * historical clock flag is censoring provenance, never an end reason.
   */
  qualityFlags?: string | null;
  /**
   * Exact tested focal revision of the producing cohort; null when the
   * row predates recording. Unknown is never a wildcard that pools with
   * known provenance.
   */
  focalRevisionId?: string | null;
  focalFunctionalHash?: string | null;
  engineBuild?: string | null;
  adapterVersion?: string | null;
  pilotProfile?: string | null;
  pilotMc?: string | null;
}

/**
 * Full provenance identity of one standings cohort: the same fields that
 * partition deck evidence, so both reports pool rows identically and a
 * partition can never silently merge incompatible evidence. Every field
 * must match exactly; null matches only null (unknown is not a wildcard).
 */
export interface CohortProvenance {
  evidenceClass: string | null;
  compatibilityKey: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string | null;
  engineBuild: string | null;
  adapterVersion: string | null;
  scheduleVersion: string | null;
  pilotProfile: string | null;
  pilotMc: string | null;
}

const COHORT_PROVENANCE_KEYS = [
  'evidenceClass',
  'compatibilityKey',
  'focalRevisionId',
  'focalFunctionalHash',
  'engineBuild',
  'adapterVersion',
  'scheduleVersion',
  'pilotProfile',
  'pilotMc',
] as const;

function provenanceOf(trial: StandingTrial): CohortProvenance {
  return {
    evidenceClass: trial.evidenceClass ?? null,
    compatibilityKey: trial.compatibilityKey ?? null,
    focalRevisionId: trial.focalRevisionId ?? null,
    focalFunctionalHash: trial.focalFunctionalHash ?? null,
    engineBuild: trial.engineBuild ?? null,
    adapterVersion: trial.adapterVersion ?? null,
    scheduleVersion: trial.scheduleVersion ?? null,
    pilotProfile: trial.pilotProfile ?? null,
    pilotMc: trial.pilotMc ?? null,
  };
}

/**
 * Constant label on every standing row: the provenance fields name the
 * producing focal cohort — the run or experiment that actually played the
 * recorded games. On opponent rows this is the producing focal cohort's
 * tested revision/runtime/pilot era, never the opponent deck's own tested
 * revision or qualification.
 */
export const PRODUCING_FOCAL_COHORT_PERSPECTIVE = 'producing-focal-cohort' as const;

export interface StandingTally {
  /** Scheduled slots in this class (focal) or natural appearances (opponent). */
  games: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
}

export interface DeckStanding extends CohortProvenance {
  packId: string;
  deckId: string;
  /**
   * Marks what the provenance fields identify: the producing focal cohort
   * behind the row. One deck may hold several rows under the same pack
   * when its evidence spans incompatible cohorts; consumers must never
   * sum across rows. On opponent rows the provenance is the producing
   * focal cohort's identity, never the opponent deck's own.
   */
  provenancePerspective: typeof PRODUCING_FOCAL_COHORT_PERSPECTIVE;
  focal: StandingTally;
  opponent: StandingTally;
}

function emptyTally(): StandingTally {
  return { games: 0, wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
}

export function computeStandings(trials: StandingTrial[]): DeckStanding[] {
  const byKey = new Map<string, DeckStanding>();
  const rowFor = (packId: string, deckId: string, provenance: CohortProvenance): DeckStanding => {
    const key = JSON.stringify([packId, deckId, COHORT_PROVENANCE_KEYS.map((k) => provenance[k])]);
    let row = byKey.get(key);
    if (row === undefined) {
      row = {
        packId,
        deckId,
        ...provenance,
        provenancePerspective: PRODUCING_FOCAL_COHORT_PERSPECTIVE,
        focal: emptyTally(),
        opponent: emptyTally(),
      };
      byKey.set(key, row);
    }
    return row;
  };

  for (const trial of trials) {
    const provenance = provenanceOf(trial);
    const focal = rowFor(trial.packId, trial.focalDeckId, provenance);
    focal.focal.games += 1;
    // The recorded focal outcome is authoritative; without it, the seat
    // table resolves the focal seat only when the focal deck occupies
    // exactly one seat (mirror rows stay unguessed). Unprovable provenance
    // counts as a conservative error: never a natural loss and never in
    // the natural win/loss/draw denominator (accounting remediation).
    // Recorded censoring provenance (end reason, effective suspect flag)
    // stays out of natural outcomes.
    const result = classifyFocalResult({
      outcome: trial.outcome,
      focalOutcome: trial.focalOutcome ?? null,
      winnerSeat: trial.winnerSeat,
      focalSeat: resolveRecordedFocalSeat(trial.focalSeat ?? null, trial.focalDeckId, trial.seats),
      endReason: trial.endReason ?? null,
      qualityFlags: trial.qualityFlags ?? null,
    });
    if (result === 'timeout') {
      focal.focal.timeouts += 1;
    } else if (result === 'error') {
      focal.focal.errors += 1;
    } else if (result === 'draw') {
      focal.focal.draws += 1;
    } else if (result === 'win') {
      focal.focal.wins += 1;
    } else {
      focal.focal.losses += 1;
    }

    // Opponent appearances need a natural global source result, checked
    // independently of focal-seat certainty (accounting remediation): a
    // natural win whose focal seat is unknown or ambiguous still
    // attributes opponents from the recorded winning seat, while recorded
    // engine-clock/watchdog censoring, the effective suspect flag, other
    // non-natural endings and raw timeout/error/loss records are evidence
    // for nobody and never create opponent appearances.
    if (!isNaturalSourceRecord(trial)) {
      continue;
    }
    if (trial.outcome === 'win' && trial.winnerSeat === null) {
      // A global win with no recorded winner cannot attribute any
      // opponent result; appearances stay unattributed rather than guessed.
      continue;
    }
    for (let index = 0; index < trial.seats.length; index++) {
      const deckId = trial.seats[index]?.deckId;
      if (deckId === undefined || deckId === trial.focalDeckId) {
        continue;
      }
      const opponent = rowFor(trial.packId, deckId, provenance);
      opponent.opponent.games += 1;
      if (trial.outcome === 'draw') {
        opponent.opponent.draws += 1;
      } else if (trial.winnerSeat === index + 1) {
        opponent.opponent.wins += 1;
      } else {
        opponent.opponent.losses += 1;
      }
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const byPack = compareStrings(a.packId, b.packId);
    if (byPack !== 0) return byPack;
    const byDeck = compareStrings(a.deckId, b.deckId);
    if (byDeck !== 0) return byDeck;
    // Deterministic full-cohort order after pack/deck: provenance fields
    // in the evidence partition's key order, code-unit compared.
    for (const field of COHORT_PROVENANCE_KEYS) {
      const byField = compareStrings(a[field] ?? '', b[field] ?? '');
      if (byField !== 0) return byField;
    }
    return 0;
  });
}
