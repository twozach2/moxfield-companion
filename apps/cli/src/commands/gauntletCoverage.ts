import type { ExperimentCoverage } from '@moxfield-companion/analysis';
import { computeExperimentCoverage } from '@moxfield-companion/analysis';
import type { DbExecutor, GauntletExperimentRow } from '@moxfield-companion/storage';
import {
  getBenchmarkPack,
  listBenchmarkScenarios,
  listExperimentComparisonSlots,
} from '@moxfield-companion/storage';

/**
 * One experiment's verified planned allocation: the registered pack's
 * frozen scenario metadata (digest, seat policy, persisted scenario
 * count, actual scenario ids) checked against the experiment's recorded
 * identity, and the shared planned-versus-natural coverage over that
 * verified plan. This is the only sanctioned source of a planned N —
 * materialized slot rows are never rounded into a scenario count and
 * never called planned work.
 */
export interface VerifiedPlan {
  /** Verified registered scenario count; null when the plan is unknown. */
  scenarioCount: number | null;
  /** Shared coverage over the verified plan; null when unknown. */
  coverage: ExperimentCoverage | null;
  /** Why the plan could not be verified; null when verified. */
  unknownReason: string | null;
}

/**
 * Verifies the plan and derives coverage, or reports explicitly unknown:
 * an unregistered/mutated pack, a digest or seat-policy mismatch, or slot
 * rows naming scenarios outside the registered pack leave both fields
 * null with the reason filled in — unknown/incompleteData, never a
 * guessed denominator.
 */
export function verifiedExperimentPlan(
  db: DbExecutor,
  experiment: GauntletExperimentRow,
): VerifiedPlan {
  const pack = getBenchmarkPack(db, experiment.packId);
  const scenarios = listBenchmarkScenarios(db, experiment.packId);
  const slots = listExperimentComparisonSlots(
    db,
    experiment.id,
    experiment.targetGamesPerArchetype,
  );
  const knownScenarios = new Set(scenarios.map((scenario) => scenario.id));
  const planKnown =
    pack !== undefined &&
    pack.digest === experiment.packDigest &&
    pack.seatPolicy === experiment.seatPolicy &&
    pack.scenarioCount === scenarios.length &&
    slots.every((slot) => knownScenarios.has(slot.scenarioId));
  if (!planKnown) {
    return {
      scenarioCount: null,
      coverage: null,
      unknownReason:
        "the registered pack no longer matches the experiment's recorded digest/seat policy/scenario set",
    };
  }
  return {
    scenarioCount: scenarios.length,
    coverage: computeExperimentCoverage({
      experimentId: experiment.id,
      scenarios: scenarios.map((scenario) => ({ id: scenario.id })),
      gamesPerScenario: experiment.targetGamesPerArchetype,
      slots,
      seatPolicy: experiment.seatPolicy,
    }),
    unknownReason: null,
  };
}

export function formatRate(rate: number | null): string {
  return rate === null ? 'n/a' : `${(100 * rate).toFixed(1)}%`;
}

/** Human lines for one experiment's coverage block (totals + scenarios). */
export function formatCoverageLines(coverage: ExperimentCoverage, indent = '      '): string[] {
  const totals = coverage.totals;
  const bounds = totals.missingOutcomeBounds;
  const lines = [
    `${indent}coverage: ${String(totals.wins)}W/${String(totals.losses)}L/${String(totals.draws)}D` +
      ` of ${String(totals.naturalCompletions)} natural of ${String(totals.planned)} planned` +
      ` — ${formatRate(totals.observedWinRate)} observed` +
      (bounds === null
        ? ' · bounds unavailable (zero planned allocation)'
        : ` · bounds ${formatRate(bounds.lower)}–${formatRate(bounds.upper)} (sensitivity, not confidence)`) +
      `\n${indent}  absent rows ${String(totals.absentRows)} · missing natural outcomes ${String(totals.missingOutcomes)}` +
      ` · pending ${String(totals.pending)} · leased ${String(totals.leased)} · failed ${String(totals.failed)}` +
      ` · timeouts ${String(totals.timeouts)} · errors ${String(totals.errors)}`,
  ];
  for (const scenario of coverage.scenarios) {
    const seats = scenario.seats
      .map(
        (seat) =>
          `s${String(seat.focalSeat)} ${String(seat.coverage.naturalCompletions)}/${String(seat.coverage.planned)}`,
      )
      .join(', ');
    lines.push(
      `${indent}  scenario ${scenario.scenarioId}: ` +
        `${String(scenario.coverage.wins)}W/${String(scenario.coverage.losses)}L/${String(scenario.coverage.draws)}D` +
        ` of ${String(scenario.coverage.naturalCompletions)} natural of ${String(scenario.coverage.planned)} planned` +
        (scenario.seats.length === 0 ? '' : ` · seats ${seats}`),
    );
  }
  return lines;
}
