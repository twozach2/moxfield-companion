import {
  compareStrings,
  classifyFocalResult,
  resolveRecordedFocalSeat,
} from '@moxfield-companion/domain';
import type { GauntletOutcome } from '@moxfield-companion/contracts';

/**
 * Per-deck evidence report (remediation brief Phase D): one deck's focal
 * evidence partitioned so incompatible classes never merge, its matchup
 * outcomes from the focal seat, and the remaining durable work behind it.
 *
 * Pure function — the CLI assembles inputs from storage and renders.
 */
export interface EvidenceTrial {
  outcome: GauntletOutcome;
  /**
   * Other seats' deck ids in this game's pod (may include mirrors). When
   * omitted, derived from `seats` minus the focal deck id.
   */
  opponentDeckIds?: string[];
  /** Focal-centric classification recorded by the producing run. */
  focalOutcome?: GauntletOutcome | null;
  /** 1-based focal seat recorded by the producing run; null for legacy
   * rows (resolved inside from unique deck-id occupancy, never guessed). */
  focalSeat?: number | null;
  winnerSeat: number | null;
  seats: Array<{ deckId: string }>;
  compatibilityKey?: string | null;
  evidenceClass?: string | null;
}

export interface EvidenceTally {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
}

export interface EvidenceClassTally extends EvidenceTally {
  /** certified | historical_pilot; null when the run predates the column. */
  evidenceClass: string | null;
  /** Compatibility identity; null for legacy trials. */
  compatibilityKey: string | null;
}

export interface EvidenceMatchup extends EvidenceTally {
  opponentDeckId: string;
  evidenceClass: string | null;
  compatibilityKey: string | null;
}

export interface EvidenceExperiment {
  experimentId: string;
  experimentKey: string;
  status: string;
  priority: number;
  targetGamesPerArchetype: number;
  packId: string;
  engineBuild: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  adapterVersion: string;
  rulesetId: string;
  rulesetStatus: string;
  slotsPending: number;
  slotsLeased: number;
  slotsResolved: number;
  slotsFailed: number;
}

export interface DeckEvidence {
  deckId: string;
  /** One tally per (evidence class, compatibility key) pair. */
  tallies: EvidenceClassTally[];
  /**
   * Focal-perspective outcomes per (opponent, class partition). Each row
   * counts opponent-seat exposures, not whole games: a pod with two seats
   * of the same opponent deck contributes two exposures to that matchup,
   * and every exposure carries the focal deck's own result (natural
   * win/loss/draw, censoring timeout, or recorded error). Mirrors count
   * once per occupied seat and never appear in the mirror deck's own
   * report.
   */
  matchups: EvidenceMatchup[];
  /** Durable experiments behind this deck, sorted by priority then id. */
  experiments: EvidenceExperiment[];
}

export interface EvidenceExperimentInput {
  experimentId: string;
  experimentKey: string;
  status: string;
  priority: number;
  targetGamesPerArchetype: number;
  packId: string;
  engineBuild: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  adapterVersion: string;
  rulesProfile: Record<string, unknown> | null;
  slotsPending: number;
  slotsLeased: number;
  slotsResolved: number;
  slotsFailed: number;
}

function emptyTally(): EvidenceTally {
  return { games: 0, wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
}

export function computeDeckEvidence(
  deckId: string,
  trials: EvidenceTrial[],
  experiments: EvidenceExperimentInput[],
): DeckEvidence {
  const tallyByKey = new Map<string, EvidenceClassTally>();
  const matchupByKey = new Map<string, EvidenceMatchup>();

  for (const trial of trials) {
    const evidenceClass = trial.evidenceClass ?? null;
    const compatibilityKey = trial.compatibilityKey ?? null;
    const partition = `${evidenceClass ?? ''}\u0000${compatibilityKey ?? ''}`;
    let tally = tallyByKey.get(partition);
    if (tally === undefined) {
      tally = { evidenceClass, compatibilityKey, ...emptyTally() };
      tallyByKey.set(partition, tally);
    }
    tally.games += 1;

    // The recorded focal outcome is authoritative; without it the seat
    // table resolves the focal seat only when the focal deck occupies
    // exactly one seat. Unprovable provenance is a conservative error,
    // never a natural loss (accounting remediation).
    const result = classifyFocalResult({
      outcome: trial.outcome,
      focalOutcome: trial.focalOutcome ?? null,
      winnerSeat: trial.winnerSeat,
      focalSeat: resolveRecordedFocalSeat(trial.focalSeat ?? null, deckId, trial.seats),
    });

    if (result === 'timeout') {
      tally.timeouts += 1;
    } else if (result === 'error') {
      tally.errors += 1;
    } else if (result === 'draw') {
      tally.draws += 1;
    } else if (result === 'win') {
      tally.wins += 1;
    } else {
      tally.losses += 1;
    }

    const opponents =
      trial.opponentDeckIds ??
      trial.seats.filter((seat) => seat.deckId !== deckId).map((seat) => seat.deckId);
    for (const opponentDeckId of opponents) {
      if (opponentDeckId === deckId) continue;
      const key = `${partition}\u0000${opponentDeckId}`;
      let matchup = matchupByKey.get(key);
      if (matchup === undefined) {
        matchup = {
          opponentDeckId,
          evidenceClass,
          compatibilityKey,
          ...emptyTally(),
        };
        matchupByKey.set(key, matchup);
      }
      // One exposure per occupied opponent seat: repeated opponents
      // contribute multiple exposures, and every exposure is a game the
      // focal deck played against that opponent id — never the opponent's
      // own focal record.
      matchup.games += 1;
      if (result === 'timeout') {
        matchup.timeouts += 1;
      } else if (result === 'error') {
        // Recorded errors (including the defensive raw global loss) are
        // error exposures, never natural matchup losses.
        matchup.errors += 1;
      } else if (result === 'draw') {
        matchup.draws += 1;
      } else if (result === 'win') {
        matchup.wins += 1;
      } else {
        matchup.losses += 1;
      }
    }
  }

  return {
    deckId,
    tallies: [...tallyByKey.values()].sort((a, b) => {
      const byClass = compareStrings(a.evidenceClass ?? '', b.evidenceClass ?? '');
      if (byClass !== 0) return byClass;
      return compareStrings(a.compatibilityKey ?? '', b.compatibilityKey ?? '');
    }),
    matchups: [...matchupByKey.values()].sort((a, b) => {
      const byClass = compareStrings(a.evidenceClass ?? '', b.evidenceClass ?? '');
      if (byClass !== 0) return byClass;
      const byOpponent = compareStrings(a.opponentDeckId, b.opponentDeckId);
      if (byOpponent !== 0) return byOpponent;
      return compareStrings(a.compatibilityKey ?? '', b.compatibilityKey ?? '');
    }),
    experiments: experiments
      .map((experiment) => ({
        experimentId: experiment.experimentId,
        experimentKey: experiment.experimentKey,
        status: experiment.status,
        priority: experiment.priority,
        targetGamesPerArchetype: experiment.targetGamesPerArchetype,
        packId: experiment.packId,
        engineBuild: experiment.engineBuild,
        seatPolicy: experiment.seatPolicy,
        timeLimitPerGameMs: experiment.timeLimitPerGameMs,
        adapterVersion: experiment.adapterVersion,
        rulesetId:
          typeof experiment.rulesProfile?.rulesetId === 'string'
            ? experiment.rulesProfile.rulesetId
            : 'unknown',
        rulesetStatus:
          typeof experiment.rulesProfile?.rulesetStatus === 'string'
            ? experiment.rulesProfile.rulesetStatus
            : 'unknown',
        slotsPending: experiment.slotsPending,
        slotsLeased: experiment.slotsLeased,
        slotsResolved: experiment.slotsResolved,
        slotsFailed: experiment.slotsFailed,
      }))
      .sort((a, b) => {
        if (a.priority !== b.priority) return b.priority - a.priority;
        return compareStrings(a.experimentId, b.experimentId);
      }),
  };
}
