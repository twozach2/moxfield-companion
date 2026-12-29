import {
  TRIAL_BALANCED_24_SEAT_POLICY,
  classifyFocalResult,
  incompleteData,
  trialBalanced24SeatOrder,
  type FocalResultClass,
} from '@moxfield-companion/domain';

/**
 * Planned-versus-natural slot coverage (accounting assertion VAL-ACC-005):
 * one pure reducer shared by experiment coverage reporting and strict
 * comparison. A planned slot counts into exactly one lifecycle class, so
 * planned = absent rows + pending + leased + failed + resolved classes,
 * and the per-scenario/per-seat coverages always sum to the totals.
 *
 * Natural completions K = wins + losses + draws. Errors, watchdog/engine
 * censoring, failed, pending and leased slots never inflate K, and the
 * missing-outcome bounds are sensitivity bounds over the known planned
 * allocation (W/N .. (W+N-K)/N), never confidence intervals.
 */

/** The lifecycle/outcome class of one recorded slot row. */
export type SlotClass =
  'wins' | 'losses' | 'draws' | 'timeouts' | 'errors' | 'failed' | 'pending' | 'leased';

export interface SlotRecord {
  state: string;
  /** natural | engine_clock | adapter_watchdog | engine_crash | unknown. */
  endReason: string | null;
  focalOutcome: string | null;
  /**
   * Raw global terminal class as recorded by the producing run
   * (win | loss | draw | timeout); null when the era recorded none. Raw
   * global `loss` is the recorded-error class, never a natural focal
   * loss, so this immutable column must travel with the row instead of
   * being inferred from the focal perspective.
   */
  outcome: string | null;
  /** 1-based winning seat as recorded, or null when nobody won. */
  winnerSeat: number | null;
  /** 1-based focal seat of the recorded slot; null when unknown. */
  focalSeat: number | null;
}

/** Maps the shared focal-result classes onto the coverage tally classes. */
const FOCAL_RESULT_SLOT_CLASSES: Record<FocalResultClass, SlotClass> = {
  win: 'wins',
  loss: 'losses',
  draw: 'draws',
  timeout: 'timeouts',
  error: 'errors',
};

/**
 * Classify one recorded slot row. Pending/leased/failed stay lifecycle
 * classes and unknown states are corruption, not silence. Resolved rows
 * delegate to the shared `classifyFocalResult` — the same conservative
 * policy used by status outcomes, evidence tallies and standings, over
 * the same immutable provenance (raw global outcome, recorded winning
 * seat, focal seat, focal outcome and end reason): recorded censoring
 * stays out of natural completions, raw global `loss` stays a recorded
 * error even under a natural-looking ending, a proven winning/focal-seat
 * pair derives a missing focal outcome, recorded focal outcomes keep
 * priority over seat derivation, and unprovable provenance is a
 * conservative error — never a guessed natural result.
 */
export function classifySlotRecord(slot: SlotRecord): SlotClass {
  switch (slot.state) {
    case 'pending':
    case 'leased':
    case 'failed':
      return slot.state;
    case 'resolved':
      return FOCAL_RESULT_SLOT_CLASSES[
        classifyFocalResult({
          outcome: slot.outcome ?? '',
          focalOutcome: slot.focalOutcome ?? null,
          winnerSeat: slot.winnerSeat ?? null,
          focalSeat: slot.focalSeat ?? null,
          endReason: slot.endReason ?? null,
        })
      ];
    default:
      throw incompleteData('unrecognized experiment slot state');
  }
}

export interface CoverageSlotRow extends SlotRecord {
  scenarioId: string;
  slotIndex: number;
  focalSeat: number;
  seatOrderJson: string;
}

/** Counts for one planned cohort (overall, scenario, or single seat). */
export interface SlotCoverage {
  /** Planned allocation for the cohort. */
  planned: number;
  wins: number;
  losses: number;
  draws: number;
  timeouts: number;
  errors: number;
  failed: number;
  pending: number;
  leased: number;
  /** Planned slots with no row at all: never materialized. */
  absentRows: number;
  /**
   * Planned slots without a natural outcome yet: absent rows + pending +
   * leased + failed + censoring/errors. This is the bound's missing
   * numerator and is deliberately a different count from absent rows.
   */
  missingOutcomes: number;
  /** K = wins + losses + draws: the natural denominator. */
  naturalCompletions: number;
  /** Observed W/K; null when K = 0 (never invented from other classes). */
  observedWinRate: number | null;
  /**
   * Sensitivity bounds W/N .. (W+N-K)/N over the planned allocation;
   * null when N = 0. Not a confidence interval.
   */
  missingOutcomeBounds: { lower: number; upper: number } | null;
  /** Stable unit label for every count in this coverage block. */
  unit: 'planned-slots';
}

export interface ScenarioCoverage {
  scenarioId: string;
  coverage: SlotCoverage;
  seats: Array<{ focalSeat: number; coverage: SlotCoverage }>;
}

export interface ExperimentCoverage {
  totals: SlotCoverage;
  scenarios: ScenarioCoverage[];
}

const CLASS_KEYS: readonly SlotClass[] = [
  'wins',
  'losses',
  'draws',
  'timeouts',
  'errors',
  'failed',
  'pending',
  'leased',
];

function emptyCoverage(planned: number): SlotCoverage {
  return {
    planned,
    wins: 0,
    losses: 0,
    draws: 0,
    timeouts: 0,
    errors: 0,
    failed: 0,
    pending: 0,
    leased: 0,
    absentRows: 0,
    missingOutcomes: 0,
    naturalCompletions: 0,
    observedWinRate: null,
    missingOutcomeBounds: null,
    unit: 'planned-slots',
  };
}

/** Derive the accounting sums from the recorded class counts. */
function finishCoverage(counts: SlotCoverage): SlotCoverage {
  counts.naturalCompletions = counts.wins + counts.losses + counts.draws;
  const materialized = CLASS_KEYS.reduce((sum, key) => sum + counts[key], 0);
  counts.absentRows = counts.planned - materialized;
  counts.missingOutcomes = counts.planned - counts.naturalCompletions;
  counts.observedWinRate =
    counts.naturalCompletions === 0 ? null : counts.wins / counts.naturalCompletions;
  counts.missingOutcomeBounds =
    counts.planned === 0
      ? null
      : {
          lower: counts.wins / counts.planned,
          upper: (counts.wins + counts.missingOutcomes) / counts.planned,
        };
  return counts;
}

/**
 * Planned-versus-natural coverage of one experiment's full allocation.
 * `scenarios` are the registered scenarios of the experiment's pack and
 * `gamesPerScenario` its planned slots per scenario; planned slots without
 * a recorded row stay absent rows instead of being silently dropped.
 * Under the `trial-balanced-24-v2` policy every recorded row is validated
 * against its planned seat permutation, so corrupt provenance fails
 * closed; other policies count without a seat breakdown.
 */
export function computeExperimentCoverage(input: {
  experimentId: string;
  scenarios: Array<{ id: string }>;
  gamesPerScenario: number;
  slots: CoverageSlotRow[];
  seatPolicy: string;
}): ExperimentCoverage {
  const { scenarios, gamesPerScenario, slots, seatPolicy, experimentId } = input;
  if (
    !Number.isSafeInteger(gamesPerScenario) ||
    gamesPerScenario < 0 ||
    !Number.isSafeInteger(scenarios.length * gamesPerScenario)
  ) {
    throw incompleteData('experiment coverage needs a non-negative planned allocation');
  }
  const validatesSchedule = seatPolicy === TRIAL_BALANCED_24_SEAT_POLICY;
  // Per-seat planned allocation comes from the planned schedule so ragged
  // targets (not multiples of the 24-slot cycle) stay exact instead of
  // being divided evenly.
  const seatPlanned = validatesSchedule
    ? Array.from({ length: 4 }, (_, seat) =>
        Array.from({ length: gamesPerScenario }, (_, slotIndex) =>
          trialBalanced24SeatOrder(slotIndex).indexOf(0) === seat ? 1 : 0,
        ).reduce((sum: number, n) => sum + n, 0),
      )
    : [];
  const scenarioState = new Map(
    scenarios.map(({ id }) => [
      id,
      {
        coverage: emptyCoverage(gamesPerScenario),
        seats: Array.from({ length: validatesSchedule ? 4 : 0 }, (_, seat) =>
          emptyCoverage(seatPlanned[seat] ?? 0),
        ),
        seen: new Set<number>(),
      },
    ]),
  );
  for (const slot of slots) {
    if (!Number.isSafeInteger(slot.slotIndex) || slot.slotIndex < 0) {
      throw incompleteData('invalid experiment slot index');
    }
    if (slot.slotIndex >= gamesPerScenario) {
      throw incompleteData(
        `experiment ${experimentId} has slot rows outside the planned allocation`,
      );
    }
    const scenario = scenarioState.get(slot.scenarioId);
    if (scenario === undefined || scenario.seen.has(slot.slotIndex)) {
      throw incompleteData('experiment slots do not match the registered scenarios');
    }
    scenario.seen.add(slot.slotIndex);
    if (validatesSchedule) {
      const order = trialBalanced24SeatOrder(slot.slotIndex);
      const seat = scenario.seats[slot.focalSeat - 1];
      if (
        seat === undefined ||
        order[slot.focalSeat - 1] !== 0 ||
        JSON.stringify(order) !== slot.seatOrderJson
      ) {
        throw incompleteData('recorded seat order does not match the planned schedule');
      }
      const counted = scenario.seats[slot.focalSeat - 1];
      if (counted === undefined) throw incompleteData('recorded focal seat is out of range');
      counted[classifySlotRecord(slot)] += 1;
    }
    scenario.coverage[classifySlotRecord(slot)] += 1;
  }
  // Totals are the sum of the scenario cohorts, so planned versus natural
  // counts reconcile across seat/scenario/overall by construction.
  const totals = emptyCoverage(scenarios.length * gamesPerScenario);
  const scenarioCohorts = [...scenarioState.entries()].map(([scenarioId, state]) => {
    for (const key of CLASS_KEYS) totals[key] += state.coverage[key];
    return {
      scenarioId,
      coverage: finishCoverage(state.coverage),
      seats: state.seats.map((seatCohort, index) => ({
        focalSeat: index + 1,
        coverage: finishCoverage(seatCohort),
      })),
    };
  });
  return { totals: finishCoverage(totals), scenarios: scenarioCohorts };
}
