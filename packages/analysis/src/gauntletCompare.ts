import { REPORT_SCHEMA_VERSION } from '@moxfield-companion/contracts';
import type {
  GauntletCompareReport,
  GauntletComparisonCoverage,
} from '@moxfield-companion/contracts';
import {
  incompleteData,
  invalidInput,
  stableStringify,
  TRIAL_BALANCED_24_SEAT_POLICY,
  trialBalanced24SeatOrder,
} from '@moxfield-companion/domain';

interface ComparisonExperiment {
  id: string;
  experimentKey: string;
  pilotProfile: string;
  pilotMc: string;
  packId: string;
  packDigest: string;
  focalDeckId: string | null;
  focalRevisionId: string | null;
  focalFunctionalHash: string;
  engineBuild: string;
  adapterVersion: string;
  seatPolicy: string;
  timeLimitPerGameMs: number | null;
  rulesProfileJson: string;
  targetGamesPerArchetype: number;
}

interface ComparisonSlot {
  scenarioId: string;
  slotIndex: number;
  focalSeat: number;
  seatOrderJson: string;
  state: string;
  endReason: string | null;
  focalOutcome: string | null;
}

interface ComparisonArm {
  experiment: ComparisonExperiment;
  slots: ComparisonSlot[];
}

type Scenario = { id: string; slug: string };
type ArmReport = GauntletCompareReport['baseline'];

function parseRulesProfile(json: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw incompleteData('experiment rules profile is invalid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw incompleteData('experiment rules profile must be an object');
  }
  return value as Record<string, unknown>;
}

function emptyCounts(planned: number) {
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
    missing: planned,
  };
}

type Counts = ReturnType<typeof emptyCounts>;
type SlotClass = Exclude<keyof Counts, 'planned' | 'missing'>;

function slotClass(slot: ComparisonSlot): SlotClass {
  switch (slot.state) {
    case 'pending':
    case 'leased':
    case 'failed':
      return slot.state;
    case 'resolved':
      if (slot.endReason === 'engine_clock' || slot.focalOutcome === 'timeout') return 'timeouts';
      if (slot.endReason !== 'natural') return 'errors';
      if (slot.focalOutcome === 'win') return 'wins';
      if (slot.focalOutcome === 'loss') return 'losses';
      if (slot.focalOutcome === 'draw') return 'draws';
      return 'errors';
    default:
      throw incompleteData('unrecognized experiment slot state');
  }
}

function coverage(counts: Counts): GauntletComparisonCoverage {
  const naturalCompletions = counts.wins + counts.losses + counts.draws;
  return {
    ...counts,
    naturalCompletions,
    observedWinRate: naturalCompletions === 0 ? null : counts.wins / naturalCompletions,
    missingOutcomeBounds: {
      lower: counts.wins / counts.planned,
      upper: (counts.wins + (counts.planned - naturalCompletions)) / counts.planned,
    },
  };
}

function summarizeArm(
  { experiment, slots }: ComparisonArm,
  scenarios: Scenario[],
  gamesPerScenario: number,
): ArmReport {
  const total = emptyCounts(scenarios.length * gamesPerScenario);
  const byScenario = new Map(
    scenarios.map(({ id, slug }) => [
      id,
      {
        scenarioId: id,
        slug,
        counts: emptyCounts(gamesPerScenario),
        seats: Array.from({ length: 4 }, () => emptyCounts(gamesPerScenario / 4)),
        seen: new Set<number>(),
      },
    ]),
  );
  for (const slot of slots) {
    if (!Number.isSafeInteger(slot.slotIndex) || slot.slotIndex < 0) {
      throw incompleteData('invalid experiment slot index');
    }
    if (slot.slotIndex >= gamesPerScenario) continue;

    const scenario = byScenario.get(slot.scenarioId);
    if (scenario === undefined || scenario.seen.has(slot.slotIndex)) {
      throw incompleteData('experiment slots do not match the registered scenarios');
    }
    scenario.seen.add(slot.slotIndex);
    const order = trialBalanced24SeatOrder(slot.slotIndex);
    const seat = scenario.seats[slot.focalSeat - 1];
    if (
      seat === undefined ||
      order[slot.focalSeat - 1] !== 0 ||
      JSON.stringify(order) !== slot.seatOrderJson
    ) {
      throw incompleteData('recorded seat order does not match the planned schedule');
    }
    const result = slotClass(slot);
    for (const counts of [total, scenario.counts, seat]) {
      counts[result] += 1;
      counts.missing -= 1;
    }
  }
  return {
    experimentId: experiment.id,
    experimentKey: experiment.experimentKey,
    pilotProfile: experiment.pilotProfile,
    pilotMc: experiment.pilotMc,
    coverage: coverage(total),
    scenarios: [...byScenario.values()].map(({ scenarioId, slug, counts, seats }) => ({
      scenarioId,
      slug,
      coverage: coverage(counts),
      seats: seats.map((counts, index) => ({ focalSeat: index + 1, coverage: coverage(counts) })),
    })),
  };
}

/** Compare independent outcome samples over the same planned scenarios and rotations. */
export function computeGauntletComparison(input: {
  baseline: ComparisonArm;
  candidate: ComparisonArm;
  gamesPerScenario: number;
  scenarios: Scenario[];
}): GauntletCompareReport {
  const { baseline, candidate, gamesPerScenario, scenarios } = input;
  const a = baseline.experiment;
  const b = candidate.experiment;
  if (a.id === b.id) throw invalidInput('choose two distinct experiment IDs');
  const bindings = [
    'packId',
    'packDigest',
    'focalDeckId',
    'focalRevisionId',
    'focalFunctionalHash',
    'engineBuild',
    'adapterVersion',
    'seatPolicy',
    'timeLimitPerGameMs',
  ] as const;
  const mismatches: string[] = bindings.filter((field) => a[field] !== b[field]);
  const rulesProfile = parseRulesProfile(a.rulesProfileJson);
  if (stableStringify(rulesProfile) !== stableStringify(parseRulesProfile(b.rulesProfileJson))) {
    mismatches.push('rulesProfile');
  }
  if (mismatches.length > 0) {
    throw invalidInput(`experiments differ in non-pilot settings: ${mismatches.join(', ')}`);
  }
  if (
    a.focalDeckId === null ||
    a.focalRevisionId === null ||
    a.seatPolicy !== TRIAL_BALANCED_24_SEAT_POLICY ||
    scenarios.length === 0
  ) {
    throw incompleteData(
      'comparison needs a pinned focal revision and trial-balanced-24-v2 scenarios',
    );
  }
  if (
    !Number.isSafeInteger(gamesPerScenario) ||
    gamesPerScenario < 24 ||
    gamesPerScenario % 24 !== 0 ||
    !Number.isSafeInteger(scenarios.length * gamesPerScenario)
  ) {
    throw invalidInput('--games must be a positive multiple of 24 per scenario');
  }
  if (gamesPerScenario > Math.min(a.targetGamesPerArchetype, b.targetGamesPerArchetype)) {
    throw invalidInput('--games exceeds the planned allocation of one or both experiments');
  }
  const baselineReport = summarizeArm(baseline, scenarios, gamesPerScenario);
  const candidateReport = summarizeArm(candidate, scenarios, gamesPerScenario);
  const before = baselineReport.coverage;
  const after = candidateReport.coverage;
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    command: 'gauntlet-compare',
    ok: true,
    gamesPerScenario,
    packId: a.packId,
    packDigest: a.packDigest,
    focalDeckId: a.focalDeckId,
    focalRevisionId: a.focalRevisionId,
    focalFunctionalHash: a.focalFunctionalHash,
    engineBuild: a.engineBuild,
    adapterVersion: a.adapterVersion,
    seatPolicy: a.seatPolicy,
    timeLimitPerGameMs: a.timeLimitPerGameMs,
    rulesProfile,
    baseline: baselineReport,
    candidate: candidateReport,
    observedWinRateDelta:
      before.observedWinRate === null || after.observedWinRate === null
        ? null
        : after.observedWinRate - before.observedWinRate,
    conditionalOnCompletion:
      before.naturalCompletions < before.planned || after.naturalCompletions < after.planned,
  };
}
