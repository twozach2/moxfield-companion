import { describe, expect, it } from 'vitest';
import {
  gauntletCompareReportSchema,
  gauntletRevisionCompareReportSchema,
  type GauntletCompareReport,
} from '@moxfield-companion/contracts';
import { trialBalanced24SeatOrder } from '@moxfield-companion/domain';
import { computeGauntletComparison, computeGauntletRevisionComparison } from './gauntletCompare.js';

const scenarios = [
  { id: 'scenario-a', slug: 'first' },
  { id: 'scenario-b', slug: 'second' },
];
const experiment = {
  id: 'baseline',
  experimentKey: 'one',
  packId: 'pack',
  packDigest: 'pack-digest',
  focalDeckId: 'deck',
  focalRevisionId: 'revision',
  focalFunctionalHash: 'deck-hash',
  engineBuild: 'engine',
  adapterVersion: '1',
  seatPolicy: 'trial-balanced-24-v2',
  timeLimitPerGameMs: 120_000,
  rulesProfileJson: '{"rulesetId":"test","allowDraft":true}',
  targetGamesPerArchetype: 48,
  pilotProfile: 'default',
  pilotMc: 'off',
};
const candidate = {
  ...experiment,
  id: 'candidate',
  experimentKey: 'two',
  pilotProfile: 'Hardest',
  rulesProfileJson: '{"allowDraft":true,"rulesetId":"test"}',
};
const prefix = (focalOutcome: 'win' | 'loss' | 'draw') =>
  scenarios.flatMap(({ id }) =>
    Array.from({ length: 24 }, (_, slotIndex) => {
      const order = trialBalanced24SeatOrder(slotIndex);
      const focalSeat = order.indexOf(0) + 1;
      return {
        scenarioId: id,
        slotIndex,
        focalSeat,
        seatOrderJson: JSON.stringify(order),
        state: 'resolved',
        endReason: 'natural',
        focalOutcome,
        // Realistic raw producer columns: a focal loss is a pod win by an
        // opponent seat, a draw has no winner, a focal win is the focal
        // seat's own win. Raw global `loss` is only ever a recorded error.
        outcome: focalOutcome === 'draw' ? 'draw' : 'win',
        winnerSeat:
          focalOutcome === 'draw' ? null : focalOutcome === 'win' ? focalSeat : (focalSeat % 4) + 1,
      };
    }),
  );

const singleScenario = [{ id: 'scenario-a', slug: 'only' }];

function revisionComparison() {
  const first = {
    ...experiment,
    pilotProfile: 'focal:stock',
    adapterVersion: `forge-focal-v1:${'a'.repeat(64)}`,
    collectionMode: 'exploratory',
  };
  const second = {
    ...first,
    id: 'candidate',
    experimentKey: 'two',
    focalRevisionId: 'updated-revision',
    focalFunctionalHash: 'updated-hash',
  };
  const arm = (experiment: typeof first, slots: CompareSlot[]) => ({
    experiment,
    revision: {
      id: experiment.focalRevisionId,
      deckId: experiment.focalDeckId,
      functionalHash: experiment.focalFunctionalHash,
      normalizationVersion: '1',
      cards: [],
    },
    slots,
  });
  return {
    gamesPerScenario: 24,
    scenarios: singleScenario.map((scenario) => ({
      ...scenario,
      opponents: [1, 2, 3].map((n) => ({
        deckId: `opp-${String(n)}`,
        revisionId: `opp-revision-${String(n)}`,
        functionalHash: String(n).repeat(64),
      })),
    })),
    baseline: arm(first, fixtureASlots()),
    candidate: arm(second, [
      ...fixtureCandidateSlots(),
      fixtureSlot('scenario-a', 24, { focalOutcome: 'loss' }),
    ]),
  };
}

describe('computeGauntletRevisionComparison (M08)', () => {
  it('uses the frozen prefix, exposes sensitivity bounds, and leaves pilot A/B strict', () => {
    const input = revisionComparison();
    const report = gauntletRevisionCompareReportSchema.parse(
      computeGauntletRevisionComparison(input),
    );
    expect(report.baseline.coverage).toMatchObject({
      naturalCompletions: 4,
      planned: 24,
      wins: 2,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    expect(report.candidate.coverage).toMatchObject({
      naturalCompletions: 4,
      planned: 24,
      wins: 3,
    });
    expect(report.observedWinRateDelta).toBe(0.25);
    expect(report.baseline.scenarios[0]?.seats.map(({ coverage }) => coverage.planned)).toEqual([
      6, 6, 6, 6,
    ]);
    expect(report.candidate.clearsNaturalCoverageGate).toBe(false);
    expect(() => computeGauntletComparison(input)).toThrow('focalRevisionId');
  });

  it.each([
    ['packId', 'another-pack'],
    ['packDigest', 'another-digest'],
    ['focalDeckId', 'another-deck'],
    ['engineBuild', 'another-build'],
    ['adapterVersion', `forge-focal-v1:${'b'.repeat(64)}`],
    ['seatPolicy', 'another-policy'],
    ['timeLimitPerGameMs', 240_000],
    ['pilotProfile', 'focal:custom:reviewed'],
    ['pilotMc', 'max'],
    ['rulesProfileJson', '{"rulesetId":"another"}'],
  ] as const)('rejects a changed %s rather than attributing it to the deck edit', (key, value) => {
    const input = revisionComparison();
    Object.assign(input.candidate.experiment, { [key]: value });
    expect(() => computeGauntletRevisionComparison(input)).toThrow(
      key === 'rulesProfileJson' ? 'rulesProfile' : key,
    );
  });

  it('requires 23 natural finishes in a 24-slot cycle to clear the screen', () => {
    const input = revisionComparison();
    const games = prefix('draw').filter((slot) => slot.scenarioId === 'scenario-a');
    input.baseline.slots = games.slice(0, 23);
    input.candidate.slots = games.slice(0, 22);
    const report = computeGauntletRevisionComparison(input);
    expect(report.baseline.clearsNaturalCoverageGate).toBe(true);
    expect(report.candidate.clearsNaturalCoverageGate).toBe(false);
  });

  it('rejects out-of-allocation counts and a field containing the subject', () => {
    const input = revisionComparison();
    expect(() => computeGauntletRevisionComparison({ ...input, gamesPerScenario: 72 })).toThrow(
      'exceeds the planned allocation',
    );
    expect(() => computeGauntletRevisionComparison({ ...input, gamesPerScenario: 23 })).toThrow(
      'multiple of 24',
    );
    input.scenarios[0]!.opponents[0]!.deckId = input.baseline.experiment.focalDeckId;
    expect(() => computeGauntletRevisionComparison(input)).toThrow('refuses focal mirrors');
  });

  it('requires verified exact revisions, consistent normalization, and a functional change', () => {
    const input = revisionComparison();
    const candidate = input.candidate;
    expect(() =>
      computeGauntletRevisionComparison({
        ...input,
        candidate: { ...candidate, revision: input.baseline.revision },
      }),
    ).toThrow('archived focal snapshot');
    expect(() =>
      computeGauntletRevisionComparison({
        ...input,
        candidate: {
          ...candidate,
          revision: { ...candidate.revision, normalizationVersion: 'other' },
        },
      }),
    ).toThrow('normalization version');
    const sameRevision = {
      ...input.baseline,
      experiment: { ...input.baseline.experiment, id: candidate.experiment.id },
    };
    expect(() => computeGauntletRevisionComparison({ ...input, candidate: sameRevision })).toThrow(
      'distinct revisions',
    );
    candidate.revision.functionalHash = candidate.experiment.focalFunctionalHash =
      input.baseline.revision.functionalHash;
    expect(() => computeGauntletRevisionComparison(input)).toThrow('same functional deck hash');
  });

  it('requires a content-pinned runtime and like-for-like qualified custom recipes', () => {
    const input = revisionComparison();
    const a = input.baseline.experiment;
    const b = input.candidate.experiment;
    const adapter = a.adapterVersion;
    a.adapterVersion = b.adapterVersion = 'forge-v1';
    expect(() => computeGauntletRevisionComparison(input)).toThrow(
      'fingerprinted focal experiments',
    );
    a.adapterVersion = b.adapterVersion = adapter;
    const digest = 'b'.repeat(64);
    a.pilotProfile = b.pilotProfile = `focal:custom:${digest}`;
    expect(() => computeGauntletRevisionComparison(input)).toThrow('qualified custom');
    a.collectionMode = 'qualified';
    expect(() => computeGauntletRevisionComparison(input)).toThrow('same explicit collection mode');
    b.collectionMode = 'qualified';
    expect(computeGauntletRevisionComparison(input)).toMatchObject({
      recipesDigest: digest,
      collectionMode: 'qualified',
    });
    b.pilotProfile = `focal:custom:${'c'.repeat(64)}`;
    expect(() => computeGauntletRevisionComparison(input)).toThrow('pilotProfile');
  });
});

const fixtureSlot = (
  scenarioId: string,
  slotIndex: number,
  patch: Record<string, unknown> = {},
) => {
  const order = trialBalanced24SeatOrder(slotIndex);
  const focalSeat = order.indexOf(0) + 1;
  const focalOutcome = (patch as { focalOutcome?: string | null }).focalOutcome ?? 'win';
  const raw =
    focalOutcome === 'draw'
      ? { outcome: 'draw', winnerSeat: null }
      : focalOutcome === 'timeout'
        ? { outcome: 'timeout', winnerSeat: null }
        : focalOutcome === 'loss'
          ? { outcome: 'win', winnerSeat: (focalSeat % 4) + 1 }
          : focalOutcome === 'win'
            ? { outcome: 'win', winnerSeat: focalSeat }
            : { outcome: null, winnerSeat: null };
  return {
    scenarioId,
    slotIndex,
    focalSeat,
    seatOrderJson: JSON.stringify(order),
    state: 'resolved',
    endReason: 'natural',
    focalOutcome: 'win',
    ...raw,
    ...patch,
  };
};

/**
 * The contract's exact Fixture A baseline arm over one scenario:
 * 2W/1L/1D/1T/1E/1failed/16pending/1leased (K = 4, rate 0.5). The error
 * row is the persisted recorded-error shape: raw global `loss` with the
 * producing era's focal perspective under a non-natural crash ending.
 */
const fixtureASlots = () => [
  fixtureSlot('scenario-a', 0, { focalOutcome: 'win' }),
  fixtureSlot('scenario-a', 1, { focalOutcome: 'win' }),
  fixtureSlot('scenario-a', 2, { focalOutcome: 'loss' }),
  fixtureSlot('scenario-a', 3, { focalOutcome: 'draw' }),
  fixtureSlot('scenario-a', 4, {
    endReason: 'adapter_watchdog',
    state: 'resolved',
    focalOutcome: 'timeout',
  }),
  fixtureSlot('scenario-a', 5, {
    endReason: 'engine_crash',
    state: 'resolved',
    focalOutcome: 'loss',
    outcome: 'loss',
    winnerSeat: null,
  }),
  fixtureSlot('scenario-a', 6, { state: 'failed', endReason: null, focalOutcome: null }),
  fixtureSlot('scenario-a', 7, { state: 'leased', endReason: null, focalOutcome: null }),
  ...Array.from({ length: 16 }, (_, index) =>
    fixtureSlot('scenario-a', index + 8, { state: 'pending', endReason: null, focalOutcome: null }),
  ),
];

/** Fixture A's candidate arm: same allocation, 3W/0L/1D natural record. */
const fixtureCandidateSlots = () =>
  fixtureASlots().map((slot) =>
    slot.slotIndex === 2
      ? {
          ...slot,
          state: 'resolved',
          endReason: 'natural',
          focalOutcome: 'win',
          outcome: 'win',
          winnerSeat: slot.focalSeat,
        }
      : slot,
  );

/** One slot row as computeGauntletComparison consumes it, so provenance
 * variants below can retype mutated rows without weakening fixtures. */
type CompareSlot = Parameters<typeof computeGauntletComparison>[0]['baseline']['slots'][number];

const compareFixtureA = (baselineSlots: CompareSlot[], candidateSlots: CompareSlot[]) =>
  computeGauntletComparison({
    gamesPerScenario: 24,
    scenarios: singleScenario,
    baseline: { experiment: { ...experiment, targetGamesPerArchetype: 24 }, slots: baselineSlots },
    candidate: {
      experiment: { ...candidate, targetGamesPerArchetype: 24 },
      slots: candidateSlots,
    },
  });

/**
 * Both provenance variants (raw-loss-as-error and derived-winner) must
 * retain the exact fixture baseline arm and the +0.25 delta against the
 * untouched candidate: 2W/1L/1D/1T/1E, K=4, rate 0.5, bounds [2/24,22/24].
 */
function expectVariantBaseline(report: GauntletCompareReport): void {
  expect(gauntletCompareReportSchema.parse(report)).toEqual(report);
  expect(report.baseline.coverage).toMatchObject({
    wins: 2,
    losses: 1,
    draws: 1,
    timeouts: 1,
    errors: 1,
    naturalCompletions: 4,
    observedWinRate: 0.5,
    missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
  });
  expect(report.candidate.coverage.observedWinRate).toBe(0.75);
  expect(report.observedWinRateDelta).toBe(0.25);
}

describe('computeGauntletComparison', () => {
  it('contract Fixture A: rates 0.5/0.75, delta +0.25, four natural each (VAL-ACC-009)', () => {
    const report = compareFixtureA(fixtureASlots(), fixtureCandidateSlots());
    expect(gauntletCompareReportSchema.parse(report)).toEqual(report);
    expect(report.baseline.coverage).toMatchObject({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 16,
      leased: 1,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
    expect(report.candidate.coverage).toMatchObject({
      planned: 24,
      wins: 3,
      losses: 0,
      draws: 1,
      naturalCompletions: 4,
      observedWinRate: 0.75,
      missingOutcomeBounds: { lower: 3 / 24, upper: 23 / 24 },
    });
    expect(report.observedWinRateDelta).toBe(0.25);
    expect(report.conditionalOnCompletion).toBe(true);
  });

  it('a raw global loss stays a recorded error even with a natural-looking ending (VAL-ACC-009)', () => {
    // Flip only the recorded error's end reason to `natural`, retaining
    // the immutable raw loss and focal perspective. The comparison must
    // still count a recorded error: K=4, rate 0.5, bounds [2/24, 22/24],
    // delta +0.25 — never a fifth natural completion.
    expectVariantBaseline(
      compareFixtureA(
        fixtureASlots().map((slot) =>
          slot.endReason === 'engine_crash' ? { ...slot, endReason: 'natural' } : slot,
        ),
        fixtureCandidateSlots(),
      ),
    );
  });

  it('a proven winning seat derives the focal win when the recorded focal outcome is missing (VAL-ACC-009)', () => {
    // Remove only one settled focal win's recorded focal outcome; the raw
    // win and winning/focal seats stay. The comparison must still see the
    // derived natural win: K=4, rate 0.5, bounds [2/24, 22/24], delta
    // +0.25 — never a conservative-error exclusion.
    expectVariantBaseline(
      compareFixtureA(
        fixtureASlots().map((slot) =>
          slot.slotIndex === 0 ? { ...slot, focalOutcome: null } : slot,
        ),
        fixtureCandidateSlots(),
      ),
    );
  });

  it('rows outside the selected 24-slot prefix never change the comparison', () => {
    const untouched = compareFixtureA(fixtureASlots(), fixtureCandidateSlots());
    // Both allocations were extended and extra outcomes landed outside the
    // selected prefix; the --games 24 comparison must not move.
    const extendedBaseline = [
      ...fixtureASlots(),
      fixtureSlot('scenario-a', 24, { focalOutcome: 'win' }),
      fixtureSlot('scenario-a', 25, { focalOutcome: 'win' }),
    ];
    const extendedCandidate = [
      ...fixtureCandidateSlots(),
      fixtureSlot('scenario-a', 24, { focalOutcome: 'loss' }),
      fixtureSlot('scenario-a', 25, { focalOutcome: 'loss' }),
    ];
    const extended = compareFixtureA(extendedBaseline, extendedCandidate);
    expect(extended).toEqual(untouched);
    expect(extended.baseline.coverage.wins).toBe(2);
    expect(extended.candidate.coverage.wins).toBe(3);
    expect(extended.observedWinRateDelta).toBe(0.25);
  });

  it('only samples the requested scenario prefix and reports equal planned seat coverage', () => {
    const baselineSlots = prefix('loss').map((row) =>
      row.slotIndex % 4 === 0 ? { ...row, focalOutcome: 'win', winnerSeat: row.focalSeat } : row,
    );
    const candidateSlots = prefix('draw').map((row) =>
      row.slotIndex % 2 === 0
        ? { ...row, focalOutcome: 'win', outcome: 'win', winnerSeat: row.focalSeat }
        : row,
    );
    const laterWins = baselineSlots.map((slot) => ({
      ...slot,
      slotIndex: slot.slotIndex + 24,
      focalOutcome: 'win',
      winnerSeat: slot.focalSeat,
    }));
    const report = computeGauntletComparison({
      gamesPerScenario: 24,
      scenarios,
      baseline: { experiment, slots: [...baselineSlots, ...laterWins] },
      candidate: { experiment: candidate, slots: candidateSlots },
    });
    expect(gauntletCompareReportSchema.parse(report)).toEqual(report);
    expect(report.baseline.coverage).toMatchObject({
      wins: 12,
      losses: 36,
      naturalCompletions: 48,
      observedWinRate: 0.25,
      missingOutcomeBounds: { lower: 0.25, upper: 0.25 },
    });
    expect(report.candidate.coverage).toMatchObject({ wins: 24, draws: 24, observedWinRate: 0.5 });
    expect(report.observedWinRateDelta).toBe(0.25);
    expect(report.conditionalOnCompletion).toBe(false);
    expect(report.baseline.scenarios[0]?.seats.map((seat) => seat.coverage.planned)).toEqual([
      6, 6, 6, 6,
    ]);
    expect(report.baseline.scenarios[0]?.seats.map((seat) => seat.coverage.wins)).toEqual([
      6, 0, 0, 0,
    ]);
  });

  it('separates non-natural and missing games without fabricating wins or losses', () => {
    const slots = prefix('loss')
      .slice(0, 7)
      .map((slot, i) => {
        if (i === 0) return { ...slot, focalOutcome: 'win', winnerSeat: slot.focalSeat };
        if (i === 1) return { ...slot, endReason: 'engine_clock', focalOutcome: 'win' };
        if (i === 2) return { ...slot, state: 'failed' };
        if (i === 3) return { ...slot, state: 'pending' };
        if (i === 4) return { ...slot, state: 'leased' };
        if (i === 5) return { ...slot, endReason: 'unknown', focalOutcome: 'win' };
        return slot;
      });
    const report = computeGauntletComparison({
      gamesPerScenario: 24,
      scenarios,
      baseline: { experiment, slots },
      candidate: { experiment: candidate, slots: [] },
    });
    expect(report.baseline.coverage).toMatchObject({
      planned: 48,
      wins: 1,
      losses: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 1,
      leased: 1,
      missing: 41,
      naturalCompletions: 2,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 1 / 48, upper: 47 / 48 },
    });
    expect(report.candidate.coverage).toMatchObject({
      observedWinRate: null,
      missingOutcomeBounds: { lower: 0, upper: 1 },
    });
    expect(report.observedWinRateDelta).toBeNull();
    expect(report.conditionalOnCompletion).toBe(true);
  });

  it.each([
    ['packDigest', 'different'],
    ['focalRevisionId', 'different'],
    ['engineBuild', 'different'],
    ['adapterVersion', 'different'],
    ['timeLimitPerGameMs', 300_000],
  ])('rejects a difference in %s', (field, value) => {
    expect(() =>
      computeGauntletComparison({
        gamesPerScenario: 24,
        scenarios,
        baseline: { experiment, slots: [] },
        candidate: { experiment: { ...candidate, [field]: value }, slots: [] },
      }),
    ).toThrow(String(field));
  });

  it('rejects partial rotations and corrupt seat provenance', () => {
    const input = {
      gamesPerScenario: 24,
      scenarios,
      baseline: { experiment, slots: [] },
      candidate: {
        experiment: candidate,
        slots: prefix('win').map((slot) => ({ ...slot, seatOrderJson: '[]' })),
      },
    };
    expect(() => computeGauntletComparison({ ...input, gamesPerScenario: 25 })).toThrow(
      /multiple of 24/,
    );
    expect(() => computeGauntletComparison(input)).toThrow(/seat order/);
    expect(() => computeGauntletComparison({ ...input, gamesPerScenario: 72 })).toThrow(
      /exceeds the planned allocation/,
    );
  });
});
