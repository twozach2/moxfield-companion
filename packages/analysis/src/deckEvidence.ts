import {
  compareStrings,
  classifyFocalResult,
  resolveRecordedFocalSeat,
} from '@moxfield-companion/domain';
import type { GauntletOutcome } from '@moxfield-companion/contracts';
import type { ExperimentCoverage } from './experimentCoverage.js';

/**
 * Per-deck evidence report (remediation brief Phase D): one deck's focal
 * evidence partitioned so incompatible classes never merge, its matchup
 * outcomes from the focal seat, and the remaining durable work behind it.
 *
 * Tallies partition by their full available provenance (evidence class,
 * compatibility key, pack, tested revision/hash, runtime and schedule
 * era), so legacy rows recorded before compatibility keys existed never
 * silently pool across differing known provenance, and an unknown
 * (null) provenance field is its own bucket — never a wildcard. The
 * existing focal-v3 key binds the exact tested revision (cosmetic
 * revisions included); this partitioning preserves that fence.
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
   * Available tested provenance for the producing run/slot: pack, tested
   * focal revision/functional hash, runtime identity and schedule era.
   * Absent fields partition as unknown (null) — they never merge with a
   * known value or with each other across different rows.
   */
  packId?: string | null;
  focalRevisionId?: string | null;
  focalFunctionalHash?: string | null;
  engineBuild?: string | null;
  adapterVersion?: string | null;
  scheduleVersion?: string | null;
  pilotProfile?: string | null;
  pilotMc?: string | null;
}

/** Provenance identity carried by every tally and matchup partition. */
export interface EvidenceProvenance {
  evidenceClass: string | null;
  compatibilityKey: string | null;
  packId: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string | null;
  engineBuild: string | null;
  adapterVersion: string | null;
  scheduleVersion: string | null;
  pilotProfile: string | null;
  pilotMc: string | null;
}

export interface EvidenceTally {
  games: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
}

export interface EvidenceClassTally extends EvidenceTally, EvidenceProvenance {
  /**
   * K = wins + losses + draws: the natural denominator behind the rate.
   */
  naturalCompletions: number;
  /** Observed wins / naturalCompletions; null when K = 0. */
  observedWinRate: number | null;
  /**
   * Pooled trial tallies have no single planned allocation (allocation is
   * per run/experiment), so bounds stay explicitly unavailable instead of
   * manufacturing an N. Planned-allocation bounds live per experiment.
   */
  plannedAllocation: null;
  missingOutcomeBounds: null;
  /** Every counted row is one focal game/trial. */
  unit: 'focal-trials';
}

export interface EvidenceMatchup extends EvidenceTally, EvidenceProvenance {
  opponentDeckId: string;
}

export interface EvidenceExperiment {
  experimentId: string;
  experimentKey: string;
  status: string;
  priority: number;
  targetGamesPerArchetype: number;
  packId: string;
  packDigest: string;
  /** The exact tested focal revision; never relabeled to the deck's current revision. */
  focalRevisionId: string | null;
  focalFunctionalHash: string;
  engineBuild: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  adapterVersion: string;
  pilotProfile: string;
  pilotMc: string;
  /** Effective collection mode of the experiment (qualified / exploratory /
   * ledger-era / unknown), derived nonmutatively by the storage projection. */
  collectionMode: 'qualified' | 'exploratory' | 'ledger-era' | 'unknown';
  rulesetId: string;
  rulesetStatus: string;
  slotsPending: number;
  slotsLeased: number;
  slotsResolved: number;
  slotsFailed: number;
  /**
   * Planned-versus-natural coverage over the experiment's registered
   * pack scenarios; null when the registered pack no longer matches the
   * experiment's recorded pack digest/scenarios (reported, not guessed).
   */
  coverage: ExperimentCoverage | null;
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
  packDigest: string;
  focalRevisionId: string | null;
  focalFunctionalHash: string;
  engineBuild: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  adapterVersion: string;
  pilotProfile: string;
  pilotMc: string;
  /** Effective collection mode derived by the caller from the stored column. */
  collectionMode: 'qualified' | 'exploratory' | 'ledger-era' | 'unknown';
  rulesProfile: Record<string, unknown> | null;
  slotsPending: number;
  slotsLeased: number;
  slotsResolved: number;
  slotsFailed: number;
  coverage: ExperimentCoverage | null;
}

function emptyTally(): EvidenceTally {
  return { games: 0, wins: 0, losses: 0, draws: 0, timeouts: 0, errors: 0 };
}

/** Provenance fields that partition tallies and matchups. */
const PROVENANCE_KEYS = [
  'evidenceClass',
  'compatibilityKey',
  'packId',
  'focalRevisionId',
  'focalFunctionalHash',
  'engineBuild',
  'adapterVersion',
  'scheduleVersion',
  'pilotProfile',
  'pilotMc',
] as const;

/**
 * The exact partition identity of a trial: every available provenance
 * field must match for rows to pool, and null (unknown) matches only
 * null — an unknown identity is never a wildcard that pools with known
 * provenance. Keyed rows already bind pack/runtime/pilot/revisions via
 * the compatibility key, so this only makes the identity explicit; for
 * legacy null-key rows it prevents silent pooling across differing
 * known provenance.
 */
function provenanceOf(trial: EvidenceTrial): EvidenceProvenance {
  return {
    evidenceClass: trial.evidenceClass ?? null,
    compatibilityKey: trial.compatibilityKey ?? null,
    packId: trial.packId ?? null,
    focalRevisionId: trial.focalRevisionId ?? null,
    focalFunctionalHash: trial.focalFunctionalHash ?? null,
    engineBuild: trial.engineBuild ?? null,
    adapterVersion: trial.adapterVersion ?? null,
    scheduleVersion: trial.scheduleVersion ?? null,
    pilotProfile: trial.pilotProfile ?? null,
    pilotMc: trial.pilotMc ?? null,
  };
}

function partitionKey(provenance: EvidenceProvenance): string {
  return JSON.stringify(PROVENANCE_KEYS.map((key) => provenance[key]));
}

export function computeDeckEvidence(
  deckId: string,
  trials: EvidenceTrial[],
  experiments: EvidenceExperimentInput[],
): DeckEvidence {
  const tallyByKey = new Map<string, EvidenceClassTally>();
  const matchupByKey = new Map<string, EvidenceMatchup>();

  for (const trial of trials) {
    const provenance = provenanceOf(trial);
    const partition = partitionKey(provenance);
    let tally = tallyByKey.get(partition);
    if (tally === undefined) {
      tally = {
        ...provenance,
        ...emptyTally(),
        naturalCompletions: 0,
        observedWinRate: null,
        plannedAllocation: null,
        missingOutcomeBounds: null,
        unit: 'focal-trials',
      };
      tallyByKey.set(partition, tally);
    }
    tally.games += 1;

    // The recorded focal outcome is authoritative; without it the seat
    // table resolves the focal seat only when the focal deck occupies
    // exactly one seat. Unprovable provenance is a conservative error,
    // never a natural loss (accounting remediation), and recorded
    // censoring provenance (end reason, effective suspect flag) stays
    // out of natural outcomes.
    const result = classifyFocalResult({
      outcome: trial.outcome,
      focalOutcome: trial.focalOutcome ?? null,
      winnerSeat: trial.winnerSeat,
      focalSeat: resolveRecordedFocalSeat(trial.focalSeat ?? null, deckId, trial.seats),
      endReason: trial.endReason ?? null,
      qualityFlags: trial.qualityFlags ?? null,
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
        matchup = { opponentDeckId, ...provenance, ...emptyTally() };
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

  // Natural denominators and observed rates are derived once per tally
  // after all rows are pooled: K = W+L+D, and the rate is null when K = 0.
  const tallies = [...tallyByKey.values()].map((tally) => {
    const naturalCompletions = tally.wins + tally.losses + tally.draws;
    return {
      ...tally,
      naturalCompletions,
      observedWinRate: naturalCompletions === 0 ? null : tally.wins / naturalCompletions,
    };
  });
  return {
    deckId,
    tallies: tallies.sort((a, b) => {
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
        packDigest: experiment.packDigest,
        focalRevisionId: experiment.focalRevisionId,
        focalFunctionalHash: experiment.focalFunctionalHash,
        engineBuild: experiment.engineBuild,
        seatPolicy: experiment.seatPolicy,
        timeLimitPerGameMs: experiment.timeLimitPerGameMs,
        adapterVersion: experiment.adapterVersion,
        pilotProfile: experiment.pilotProfile,
        pilotMc: experiment.pilotMc,
        collectionMode: experiment.collectionMode,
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
        coverage: experiment.coverage,
      }))
      .sort((a, b) => {
        if (a.priority !== b.priority) return b.priority - a.priority;
        return compareStrings(a.experimentId, b.experimentId);
      }),
  };
}
