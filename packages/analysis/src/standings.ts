import { compareStrings } from '@moxfield-companion/domain';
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
  focal: StandingTally;
  opponent: StandingTally;
}

function emptyTally(): StandingTally {
  return { games: 0, wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
}

export function computeStandings(trials: StandingTrial[]): DeckStanding[] {
  const byKey = new Map<string, DeckStanding>();
  const rowFor = (packId: string, deckId: string): DeckStanding => {
    const key = `${packId}\u0000${deckId}`;
    let row = byKey.get(key);
    if (row === undefined) {
      row = { packId, deckId, focal: emptyTally(), opponent: emptyTally() };
      byKey.set(key, row);
    }
    return row;
  };

  for (const trial of trials) {
    const focal = rowFor(trial.packId, trial.focalDeckId);
    focal.focal.games += 1;
    if (trial.outcome === 'timeout') {
      focal.focal.timeouts += 1;
    } else if (trial.outcome === 'error' || trial.outcome === 'loss') {
      // 'loss' is not a raw outcome; treat defensively as an unresolved slot.
      focal.focal.errors += 1;
    } else if (trial.outcome === 'draw') {
      focal.focal.draws += 1;
    } else {
      // A resolved win/loss from the focal deck's perspective.
      const focalSeat = trial.seats.findIndex((seat) => seat.deckId === trial.focalDeckId);
      const focalWon = trial.winnerSeat !== null && trial.winnerSeat === focalSeat + 1;
      if (focalWon) {
        focal.focal.wins += 1;
      } else {
        focal.focal.losses += 1;
      }
    }

    if (trial.outcome !== 'win' && trial.outcome !== 'draw') {
      continue;
    }
    for (let index = 0; index < trial.seats.length; index++) {
      const deckId = trial.seats[index]?.deckId;
      if (deckId === undefined || deckId === trial.focalDeckId) {
        continue;
      }
      const opponent = rowFor(trial.packId, deckId);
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
