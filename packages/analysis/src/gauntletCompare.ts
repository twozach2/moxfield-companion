import { GAUNTLET_COMPARE_REPORT_VERSION } from '@moxfield-companion/contracts';
import type {
  GauntletCompareReport,
  GauntletComparisonCoverage,
  GauntletRevisionCompareReport,
  SnapshotRef,
} from '@moxfield-companion/contracts';
import {
  incompleteData,
  invalidInput,
  stableStringify,
  TRIAL_BALANCED_24_SEAT_POLICY,
  trialBalanced24SeatOrder,
  type NormalizedCardSlot,
} from '@moxfield-companion/domain';
import { diffRevisionSlots } from './compare.js';
import { classifySlotRecord } from './experimentCoverage.js';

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
  /**
   * Raw global terminal class as recorded by the producing run; null when
   * the era recorded none. Raw global `loss` is the recorded-error class,
   * so comparison classification needs this immutable column: a
   * natural-looking ending must not relabel a recorded error into a
   * focal loss.
   */
  outcome: string | null;
  /** 1-based winning seat as recorded, or null when nobody won. */
  winnerSeat: number | null;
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
    const result = classifySlotRecord(slot);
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

interface ComparisonInput {
  baseline: ComparisonArm;
  candidate: ComparisonArm;
  gamesPerScenario: number;
  scenarios: Scenario[];
}

function verifyComparison(input: ComparisonInput, varying: 'pilot' | 'revision') {
  const { baseline, candidate, gamesPerScenario, scenarios } = input;
  const a = baseline.experiment;
  const b = candidate.experiment;
  if (a.id === b.id) throw invalidInput('choose two distinct experiment IDs');
  const bindings = [
    'packId',
    'packDigest',
    'focalDeckId',
    ...(varying === 'pilot'
      ? (['focalRevisionId', 'focalFunctionalHash'] as const)
      : (['pilotProfile', 'pilotMc'] as const)),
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
    throw invalidInput(`experiments differ in non-${varying} settings: ${mismatches.join(', ')}`);
  }
  if (
    a.focalDeckId === null ||
    a.focalRevisionId === null ||
    b.focalRevisionId === null ||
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
  return {
    focalRevisionId: a.focalRevisionId,
    field: {
      gamesPerScenario,
      packId: a.packId,
      packDigest: a.packDigest,
      focalDeckId: a.focalDeckId,
      engineBuild: a.engineBuild,
      adapterVersion: a.adapterVersion,
      seatPolicy: a.seatPolicy,
      timeLimitPerGameMs: a.timeLimitPerGameMs,
      rulesProfile,
    } as const,
  };
}

function summarizeComparison({
  baseline,
  candidate,
  scenarios,
  gamesPerScenario,
}: ComparisonInput) {
  const baselineReport = summarizeArm(baseline, scenarios, gamesPerScenario);
  const candidateReport = summarizeArm(candidate, scenarios, gamesPerScenario);
  const before = baselineReport.coverage;
  const after = candidateReport.coverage;
  return {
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

/** Compare independent outcome samples over the same planned scenarios and rotations. */
export function computeGauntletComparison(input: ComparisonInput): GauntletCompareReport {
  const { field, focalRevisionId } = verifyComparison(input, 'pilot');
  return {
    schemaVersion: GAUNTLET_COMPARE_REPORT_VERSION,
    command: 'gauntlet-compare',
    league: 'reference',
    ok: true,
    ...field,
    focalRevisionId,
    focalFunctionalHash: input.baseline.experiment.focalFunctionalHash,
    ...summarizeComparison(input),
  };
}

interface RevisionComparisonArm extends ComparisonArm {
  experiment: ComparisonExperiment & { collectionMode: string | null };
  revision: {
    id: string;
    deckId: string;
    functionalHash: string;
    normalizationVersion: string;
    cards: readonly NormalizedCardSlot[];
  };
}

/** Compare exact deck edits without treating a different pilot or runtime as a deck change. */
export function computeGauntletRevisionComparison(input: {
  baseline: RevisionComparisonArm;
  candidate: RevisionComparisonArm;
  gamesPerScenario: number;
  scenarios: (Scenario & { opponents: SnapshotRef[] })[];
}): GauntletRevisionCompareReport {
  const { baseline, candidate, scenarios } = input;
  const a = baseline.experiment;
  const b = candidate.experiment;
  const { field } = verifyComparison(input, 'revision');
  for (const { experiment, revision } of [baseline, candidate]) {
    if (
      revision.id !== experiment.focalRevisionId ||
      revision.deckId !== experiment.focalDeckId ||
      revision.functionalHash !== experiment.focalFunctionalHash
    ) {
      throw incompleteData(`archived focal snapshot does not match experiment ${experiment.id}`);
    }
  }
  if (baseline.revision.id === candidate.revision.id) {
    throw invalidInput(
      'revision comparison needs two distinct revisions; use gauntlet compare for pilot A/B',
    );
  }
  if (baseline.revision.normalizationVersion !== candidate.revision.normalizationVersion) {
    throw invalidInput('revision comparison needs the same normalization version');
  }
  if (a.focalFunctionalHash === b.focalFunctionalHash) {
    throw invalidInput(
      'revisions have the same functional deck hash; use deck diff for printing-only changes',
    );
  }
  const mode = a.collectionMode;
  if ((mode !== 'qualified' && mode !== 'exploratory') || mode !== b.collectionMode) {
    throw invalidInput(
      'revision comparison needs two experiments in the same explicit collection mode',
    );
  }
  // A desktop jar version alone can label multiple different SNAPSHOT builds.
  // The focal adapter identity pins actual engine, launcher and resource bytes.
  if (!/^forge-focal-v1:[0-9a-f]{64}$/.test(a.adapterVersion) || a.timeLimitPerGameMs === null) {
    throw invalidInput(
      'revision comparison needs fingerprinted focal experiments with a pinned watchdog',
    );
  }
  const recipesDigest = /^focal:custom:([0-9a-f]{64})$/.exec(a.pilotProfile)?.[1] ?? null;
  if (
    a.pilotProfile !== 'focal:stock' &&
    (mode !== 'qualified' || (recipesDigest === null && a.pilotProfile !== 'focal:custom:reviewed'))
  ) {
    throw invalidInput(
      'revision comparison needs focal stock or two qualified custom arms with the same recorded pilot binding',
    );
  }
  for (const scenario of scenarios) {
    if (scenario.opponents.length !== 3) {
      throw incompleteData(`scenario ${scenario.slug} does not pin three opponents`);
    }
    if (scenario.opponents.some((opponent) => opponent.deckId === a.focalDeckId)) {
      throw invalidInput(`revision comparison refuses focal mirrors in scenario ${scenario.slug}`);
    }
  }
  const allocation = summarizeComparison(input);
  const minimumNaturalCompletionRate = 0.95;
  function revisionArm(report: ArmReport, { revision }: RevisionComparisonArm) {
    return {
      ...report,
      focalRevisionId: revision.id,
      focalFunctionalHash: revision.functionalHash,
      clearsNaturalCoverageGate:
        report.coverage.naturalCompletions >=
        Math.ceil(report.coverage.planned * minimumNaturalCompletionRate),
    };
  }
  return {
    schemaVersion: GAUNTLET_COMPARE_REPORT_VERSION,
    command: 'gauntlet-compare-revisions',
    league: 'reference',
    ok: true,
    ...field,
    ...allocation,
    collectionMode: mode,
    recipesDigest,
    minimumNaturalCompletionRate,
    baseline: revisionArm(allocation.baseline, baseline),
    candidate: revisionArm(allocation.candidate, candidate),
    opponentsByScenario: scenarios.map(({ id, opponents }) => ({ scenarioId: id, opponents })),
    functional: diffRevisionSlots(baseline.revision.cards, candidate.revision.cards).functional,
  };
}
