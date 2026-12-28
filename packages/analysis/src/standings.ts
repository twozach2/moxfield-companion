import {
  compareStrings,
  classifyFocalResult,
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
 *   resolved games contribute (a timeout is evidence for nobody); the
 *   opponent mix was chosen for the focal deck's scenario, so these counts
 *   are supplementary observations and must never be merged into the
 *   focal benchmark score (§3.4).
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
}

export interface StandingTally {
  /** Scheduled slots in this class (focal) or resolved games (opponent). */
  games: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
}

export interface DeckStanding {
  packId: string;
  deckId: string;
  /**
   * Compatibility identity of the trials behind this row (null = legacy
   * trials). One deck may hold several rows under the same pack when its
   * evidence spans incompatible configurations; consumers must never sum
   * across rows.
   */
  compatibilityKey: string | null;
  /** certified | historical_pilot; null when the runs predate the column. */
  evidenceClass: string | null;
  focal: StandingTally;
  opponent: StandingTally;
}

function emptyTally(): StandingTally {
  return { games: 0, wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
}

export function computeStandings(trials: StandingTrial[]): DeckStanding[] {
  const byKey = new Map<string, DeckStanding>();
  const rowFor = (
    packId: string,
    deckId: string,
    compatibilityKey: string | null,
    evidenceClass: string | null,
  ): DeckStanding => {
    const key = `${packId}\u0000${deckId}\u0000${compatibilityKey ?? ''}\u0000${evidenceClass ?? ''}`;
    let row = byKey.get(key);
    if (row === undefined) {
      row = {
        packId,
        deckId,
        compatibilityKey,
        evidenceClass,
        focal: emptyTally(),
        opponent: emptyTally(),
      };
      byKey.set(key, row);
    }
    return row;
  };

  for (const trial of trials) {
    const focal = rowFor(
      trial.packId,
      trial.focalDeckId,
      trial.compatibilityKey ?? null,
      trial.evidenceClass ?? null,
    );
    focal.focal.games += 1;
    // The recorded focal outcome is authoritative; without it, the seat
    // table resolves the focal seat only when the focal deck occupies
    // exactly one seat (mirror rows stay unguessed). Unprovable provenance
    // counts as a conservative error: never a natural loss and never in
    // the natural win/loss/draw denominator (accounting remediation).
    const result = classifyFocalResult({
      outcome: trial.outcome,
      focalOutcome: trial.focalOutcome ?? null,
      winnerSeat: trial.winnerSeat,
      focalSeat: resolveRecordedFocalSeat(trial.focalSeat ?? null, trial.focalDeckId, trial.seats),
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

    if (trial.outcome !== 'win' && trial.outcome !== 'draw') {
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
      const opponent = rowFor(
        trial.packId,
        deckId,
        trial.compatibilityKey ?? null,
        trial.evidenceClass ?? null,
      );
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
    return compareStrings(a.deckId, b.deckId);
  });
}
