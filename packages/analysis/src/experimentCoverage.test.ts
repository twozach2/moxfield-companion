import { describe, expect, it } from 'vitest';
import { trialBalanced24SeatOrder } from '@moxfield-companion/domain';
import {
  classifySlotRecord,
  computeExperimentCoverage,
  type CoverageSlotRow,
  type ExperimentCoverage,
} from './experimentCoverage.js';

const SCENARIOS = [{ id: 'scenario-a' }, { id: 'scenario-b' }];

/**
 * Raw global provenance exactly as the real settle path records it
 * (packages/simulation/src/experimentWorker.ts derives both the pod-wide
 * outcome and the focal perspective from the recorded winning seat).
 * Fixtures mirror that producer mapping so rows carry realistic immutable
 * columns; the classifier itself never infers a raw outcome from the
 * focal perspective.
 */
function realisticRawProvenance(
  focalOutcome: string | null,
  focalSeat: number,
): { outcome: string | null; winnerSeat: number | null } {
  switch (focalOutcome) {
    case 'win':
      return { outcome: 'win', winnerSeat: focalSeat };
    case 'loss':
      // A natural focal loss is a pod win by an opponent seat; raw global
      // `loss` is reserved for recorded errors.
      return { outcome: 'win', winnerSeat: (focalSeat % 4) + 1 };
    case 'draw':
      return { outcome: 'draw', winnerSeat: null };
    case 'timeout':
      return { outcome: 'timeout', winnerSeat: null };
    default:
      // Lifecycle rows (pending/leased/failed) carry no outcome at all.
      return { outcome: null, winnerSeat: null };
  }
}

/** One recorded slot row with its planned trial-balanced seat identity. */
function slotRow(
  scenarioId: string,
  slotIndex: number,
  patch: Partial<CoverageSlotRow> = {},
): CoverageSlotRow {
  const order = trialBalanced24SeatOrder(slotIndex);
  const focalSeat = order.indexOf(0) + 1;
  const row: CoverageSlotRow = {
    scenarioId,
    slotIndex,
    focalSeat,
    seatOrderJson: JSON.stringify(order),
    state: 'resolved',
    endReason: 'natural',
    focalOutcome: 'win',
    outcome: 'win',
    winnerSeat: focalSeat,
    ...patch,
  };
  // Keep the raw columns realistic for the effective focal perspective
  // unless the patch pins them explicitly.
  if (patch.outcome === undefined && patch.winnerSeat === undefined) {
    const raw = realisticRawProvenance(row.focalOutcome, focalSeat);
    row.outcome = raw.outcome;
    row.winnerSeat = raw.winnerSeat;
  }
  return row;
}

/** The recorded-error shape the persisted fixture settles through the
 * real lease path: raw global `loss` (the recorded-error class) with the
 * producing era's focal perspective and a non-natural crash end reason. */
function recordedErrorRow(scenarioId: string, slotIndex: number): CoverageSlotRow {
  return slotRow(scenarioId, slotIndex, {
    endReason: 'engine_crash',
    focalOutcome: 'loss',
    outcome: 'loss',
    winnerSeat: null,
  });
}

/**
 * Accounting fixture A (VAL-ACC-005): eight planned slots — two focal
 * wins, one loss, one draw (K = 4 natural completions, W = 2), one
 * watchdog timeout, one engine crash error, one failed retry and one
 * pending slot.
 */
function fixtureASlots(scenarioId = 'scenario-a'): CoverageSlotRow[] {
  return [
    slotRow(scenarioId, 0, { focalOutcome: 'win' }),
    slotRow(scenarioId, 1, { focalOutcome: 'win' }),
    slotRow(scenarioId, 2, { focalOutcome: 'loss' }),
    slotRow(scenarioId, 3, { focalOutcome: 'draw' }),
    slotRow(scenarioId, 4, { endReason: 'adapter_watchdog', focalOutcome: 'timeout' }),
    recordedErrorRow(scenarioId, 5),
    slotRow(scenarioId, 6, { state: 'failed', endReason: null, focalOutcome: null }),
    slotRow(scenarioId, 7, { state: 'pending', endReason: null, focalOutcome: null }),
  ];
}

/**
 * The contract's exact Fixture A (VAL-ACC-005/009): N = 24 planned slots —
 * 2W/1L/1D/1T/1E/1failed/16pending/1leased. K = 4 natural completions,
 * W = 2, rate 0.5, sensitivity bounds [2/24, 22/24].
 */
function contractFixtureASlots(scenarioId = 'scenario-a'): CoverageSlotRow[] {
  const rows: CoverageSlotRow[] = [
    slotRow(scenarioId, 0, { focalOutcome: 'win' }),
    slotRow(scenarioId, 1, { focalOutcome: 'win' }),
    slotRow(scenarioId, 2, { focalOutcome: 'loss' }),
    slotRow(scenarioId, 3, { focalOutcome: 'draw' }),
    slotRow(scenarioId, 4, { endReason: 'adapter_watchdog', focalOutcome: 'timeout' }),
    recordedErrorRow(scenarioId, 5),
    slotRow(scenarioId, 6, { state: 'failed', endReason: null, focalOutcome: null }),
    slotRow(scenarioId, 7, { state: 'leased', endReason: null, focalOutcome: null }),
  ];
  for (let slotIndex = 8; slotIndex < 24; slotIndex++) {
    rows.push(
      slotRow(scenarioId, slotIndex, { state: 'pending', endReason: null, focalOutcome: null }),
    );
  }
  return rows;
}

/** Fixture A's candidate arm: same allocation, 3W/0L/1D natural record. */
function contractCandidateSlots(scenarioId = 'scenario-a'): CoverageSlotRow[] {
  return contractFixtureASlots(scenarioId).map((row) =>
    row.slotIndex === 2
      ? {
          ...row,
          state: 'resolved',
          endReason: 'natural',
          focalOutcome: 'win',
          outcome: 'win',
          winnerSeat: row.focalSeat,
        }
      : row,
  );
}

/** Coverage over one 24-slot contract-fixture variant. */
function coverageOf(slots: CoverageSlotRow[]): ExperimentCoverage {
  return computeExperimentCoverage({
    experimentId: 'exp-variant',
    scenarios: [{ id: 'scenario-a' }],
    gamesPerScenario: 24,
    slots,
    seatPolicy: 'trial-balanced-24-v2',
  });
}

/**
 * Both provenance variants (raw-loss-as-error and derived-winner) must
 * retain the exact fixture baseline: 2W/1L/1D/1T/1E, K=4, rate 0.5,
 * bounds [2/24, 22/24], with the scenario and seat partitions
 * reconciling against the totals.
 */
function expectContractBaseline(coverage: ExperimentCoverage): void {
  expect(coverage.totals).toMatchObject({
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
  const scenario = coverage.scenarios[0];
  expect(scenario?.coverage).toMatchObject({ naturalCompletions: 4, wins: 2, errors: 1 });
  expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.naturalCompletions, 0)).toBe(4);
  expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.wins, 0)).toBe(2);
}

describe('computeExperimentCoverage', () => {
  it('fixture A: exact rates, natural denominators and sensitivity bounds', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-a',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 8,
      slots: fixtureASlots(),
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 8,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 1,
      leased: 0,
      absentRows: 0,
      naturalCompletions: 4,
      missingOutcomes: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 0.25, upper: 0.75 },
      unit: 'planned-slots',
    });
  });

  it('absent rows and missing natural outcomes are different counts', () => {
    // Same planned allocation, but the error and failed rows were never
    // materialized: two planned slots have no row at all.
    const slots = fixtureASlots().filter(
      (row) => row.endReason !== 'engine_crash' && row.state !== 'failed',
    );
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-a',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 8,
      slots,
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 8,
      absentRows: 2,
      naturalCompletions: 4,
      // Bound numerator: everything not yet a natural completion
      // (two absent rows + one timeout + one pending).
      missingOutcomes: 4,
      missingOutcomeBounds: { lower: 0.25, upper: 0.75 },
    });
    expect(coverage.totals.absentRows).not.toBe(coverage.totals.missingOutcomes);
  });

  it('contract Fixture A (N=24): K=4, rate 0.5, bounds [2/24, 22/24]', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-contract-a',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 24,
      slots: contractFixtureASlots(),
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toEqual({
      planned: 24,
      wins: 2,
      losses: 1,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 16,
      leased: 1,
      absentRows: 0,
      missingOutcomes: 20,
      naturalCompletions: 4,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
      unit: 'planned-slots',
    });
    // The one scenario carries the whole allocation; its own counts and
    // the per-seat plans reconcile with the totals by construction.
    expect(coverage.scenarios).toHaveLength(1);
    const scenario = coverage.scenarios[0];
    expect(scenario?.coverage.planned).toBe(24);
    expect(scenario?.coverage.naturalCompletions).toBe(4);
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.planned, 0)).toBe(24);
    expect(scenario?.seats.reduce((sum, seat) => sum + seat.coverage.naturalCompletions, 0)).toBe(
      4,
    );
  });

  it('contract Fixture A absent-pending variant: removing one pending row changes absentRows only', () => {
    const withoutOnePending = contractFixtureASlots().filter((row) => row.slotIndex !== 8);
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-contract-a',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 24,
      slots: withoutOnePending,
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 24,
      absentRows: 1,
      pending: 15,
      // Natural record, rate and bounds are untouched by the removed
      // pending row: absent rows and missing natural outcomes stay
      // different counts.
      wins: 2,
      losses: 1,
      draws: 1,
      naturalCompletions: 4,
      missingOutcomes: 20,
      observedWinRate: 0.5,
      missingOutcomeBounds: { lower: 2 / 24, upper: 22 / 24 },
    });
  });

  it('contract Fixture A candidate arm: rate 0.75, bounds [3/24, 23/24]', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-contract-candidate',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 24,
      slots: contractCandidateSlots(),
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 24,
      wins: 3,
      losses: 0,
      draws: 1,
      timeouts: 1,
      errors: 1,
      failed: 1,
      pending: 16,
      leased: 1,
      absentRows: 0,
      naturalCompletions: 4,
      missingOutcomes: 20,
      observedWinRate: 0.75,
      missingOutcomeBounds: { lower: 3 / 24, upper: 23 / 24 },
    });
  });

  it('zero planned work: null bounds and null rate, never invented zeros', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-empty',
      scenarios: [],
      gamesPerScenario: 0,
      slots: [],
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 0,
      naturalCompletions: 0,
      observedWinRate: null,
      missingOutcomeBounds: null,
      absentRows: 0,
      missingOutcomes: 0,
    });
  });

  it('pending-only work: null observed rate with full sensitivity bounds', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-pending',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 8,
      slots: Array.from({ length: 8 }, (_, index) =>
        slotRow('scenario-a', index, { state: 'pending', endReason: null, focalOutcome: null }),
      ),
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 8,
      pending: 8,
      naturalCompletions: 0,
      observedWinRate: null,
      missingOutcomes: 8,
      missingOutcomeBounds: { lower: 0, upper: 1 },
    });
  });

  it('complete natural allocation: bounds collapse onto the observed rate', () => {
    const outcomes = ['win', 'win', 'loss', 'loss', 'loss', 'draw', 'draw', 'draw'] as const;
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-full',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 8,
      slots: outcomes.map((focalOutcome, index) => slotRow('scenario-a', index, { focalOutcome })),
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.totals).toMatchObject({
      planned: 8,
      naturalCompletions: 8,
      missingOutcomes: 0,
      absentRows: 0,
      observedWinRate: 0.25,
      missingOutcomeBounds: { lower: 0.25, upper: 0.25 },
    });
  });

  it('seat and scenario coverages reconcile with the totals', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-sums',
      scenarios: SCENARIOS,
      gamesPerScenario: 8,
      slots: [...fixtureASlots('scenario-a'), ...fixtureASlots('scenario-b')],
      seatPolicy: 'trial-balanced-24-v2',
    });
    expect(coverage.scenarios).toHaveLength(2);
    // Totals equal the scenario sums for planned and natural counts.
    const scenarioPlanned = coverage.scenarios.reduce((sum, s) => sum + s.coverage.planned, 0);
    const scenarioNatural = coverage.scenarios.reduce(
      (sum, s) => sum + s.coverage.naturalCompletions,
      0,
    );
    const scenarioWins = coverage.scenarios.reduce((sum, s) => sum + s.coverage.wins, 0);
    expect(scenarioPlanned).toBe(coverage.totals.planned);
    expect(scenarioNatural).toBe(coverage.totals.naturalCompletions);
    expect(scenarioWins).toBe(coverage.totals.wins);
    // Per-seat planned and natural counts partition each scenario exactly.
    for (const scenario of coverage.scenarios) {
      const seatPlanned = scenario.seats.reduce((sum, seat) => sum + seat.coverage.planned, 0);
      expect(seatPlanned).toBe(scenario.coverage.planned);
      const seatNatural = scenario.seats.reduce(
        (sum, seat) => sum + seat.coverage.naturalCompletions,
        0,
      );
      expect(seatNatural).toBe(scenario.coverage.naturalCompletions);
    }
  });

  it('watchdog and engine-clock censoring stay out of natural completions', () => {
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'adapter_watchdog',
        focalOutcome: null,
        outcome: 'timeout',
        winnerSeat: null,
        focalSeat: 1,
      }),
    ).toBe('timeouts');
    // An engine-clock forced ending is censoring even when the parser
    // recorded a nominal win (the legacy suspect shape).
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'engine_clock',
        focalOutcome: 'win',
        outcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
      }),
    ).toBe('timeouts');
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'engine_crash',
        focalOutcome: null,
        outcome: 'loss',
        winnerSeat: null,
        focalSeat: 2,
      }),
    ).toBe('errors');
    // A natural end without a usable focal outcome is a conservative error.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'win',
        winnerSeat: null,
        focalSeat: null,
      }),
    ).toBe('errors');
    expect(
      classifySlotRecord({
        state: 'failed',
        endReason: null,
        focalOutcome: null,
        outcome: null,
        winnerSeat: null,
        focalSeat: 1,
      }),
    ).toBe('failed');
  });

  it('raw global loss stays a recorded error even under a natural-looking ending (VAL-ACC-002)', () => {
    // Recorded errors are raw global `loss` rows carrying whatever focal
    // perspective the producing era wrote. A natural-looking end reason
    // must not relabel the recorded error into a natural focal loss.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: 'loss',
        outcome: 'loss',
        winnerSeat: null,
        focalSeat: 1,
      }),
    ).toBe('errors');
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'loss',
        winnerSeat: null,
        focalSeat: 3,
      }),
    ).toBe('errors');

    // Coverage variant of the exact contract fixture: flipping only the
    // recorded error's end reason to `natural` — retaining the immutable
    // raw loss and focal perspective — must not move any class, the
    // natural denominator, the observed rate or the sensitivity bounds.
    expectContractBaseline(
      coverageOf(
        contractFixtureASlots().map((row) =>
          row.endReason === 'engine_crash' ? { ...row, endReason: 'natural' } : row,
        ),
      ),
    );
  });

  it('a proven winning seat derives the natural focal result when the recorded focal outcome is missing (VAL-ACC-002)', () => {
    // A natural pod win whose focal outcome was never recorded still
    // resolves from the immutable winning/focal seats — never an error,
    // never a guessed loss.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
      }),
    ).toBe('wins');
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'win',
        winnerSeat: 2,
        focalSeat: 1,
      }),
    ).toBe('losses');

    // Coverage variant: removing only one settled focal win's recorded
    // focal outcome — the raw win and winning/focal seats stay — keeps
    // the exact fixture's denominator, rate and bounds.
    expectContractBaseline(
      coverageOf(
        contractFixtureASlots().map((row) =>
          row.slotIndex === 0 ? { ...row, focalOutcome: null } : row,
        ),
      ),
    );
  });

  it('missing raw outcomes or provenance never become natural results from the focal perspective (VAL-ACC-002)', () => {
    // No raw global outcome: the recorded focal perspective alone must
    // not manufacture a natural completion.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: 'win',
        outcome: null,
        winnerSeat: null,
        focalSeat: 1,
      }),
    ).toBe('errors');
    // A raw win without winner/focal provenance is a conservative error,
    // never a natural loss.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'win',
        winnerSeat: null,
        focalSeat: 1,
      }),
    ).toBe('errors');
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'win',
        winnerSeat: 2,
        focalSeat: null,
      }),
    ).toBe('errors');
    // An unrecognized raw outcome is a conservative error too.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: null,
        outcome: 'aborted',
        winnerSeat: 1,
        focalSeat: 1,
      }),
    ).toBe('errors');
  });

  it('recorded focal outcomes keep priority over seat derivation (VAL-ACC-002)', () => {
    // The producing era's recorded focal perspective is authoritative for
    // global wins even when the recorded seats disagree — matching the
    // shared classifier, not a slot-local policy.
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: 'win',
        outcome: 'win',
        winnerSeat: 2,
        focalSeat: 1,
      }),
    ).toBe('wins');
    expect(
      classifySlotRecord({
        state: 'resolved',
        endReason: 'natural',
        focalOutcome: 'loss',
        outcome: 'win',
        winnerSeat: 1,
        focalSeat: 1,
      }),
    ).toBe('losses');
  });

  it('ragged targets keep per-seat planned allocation exact', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-ragged',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 10,
      slots: [],
      seatPolicy: 'trial-balanced-24-v2',
    });
    // Ten slots: the rotation gives seats 1 and 2 three focal turns each,
    // seats 3 and 4 two each.
    expect(coverage.totals.planned).toBe(10);
    expect(coverage.scenarios[0]?.seats.map((seat) => seat.coverage.planned)).toEqual([3, 3, 2, 2]);
    const seatPlanned = coverage.scenarios[0]?.seats.reduce(
      (sum, seat) => sum + seat.coverage.planned,
      0,
    );
    expect(seatPlanned).toBe(10);
  });

  it('fails closed on corrupt provenance instead of guessing', () => {
    const base = {
      experimentId: 'exp-bad',
      scenarios: SCENARIOS,
      gamesPerScenario: 8,
      seatPolicy: 'trial-balanced-24-v2',
    };
    // Duplicate (scenario, slot index).
    expect(() =>
      computeExperimentCoverage({
        ...base,
        slots: [slotRow('scenario-a', 0), slotRow('scenario-a', 0, { focalOutcome: 'loss' })],
      }),
    ).toThrow();
    // Row outside the planned allocation.
    expect(() =>
      computeExperimentCoverage({
        ...base,
        scenarios: [{ id: 'scenario-a' }],
        slots: [slotRow('scenario-a', 8)],
      }),
    ).toThrow();
    // Unknown scenario.
    expect(() =>
      computeExperimentCoverage({ ...base, slots: [slotRow('scenario-z', 0)] }),
    ).toThrow();
    // Recorded seat order does not match the planned schedule.
    expect(() =>
      computeExperimentCoverage({
        ...base,
        scenarios: [{ id: 'scenario-a' }],
        slots: [slotRow('scenario-a', 0, { seatOrderJson: '[1,0,2,3]' })],
      }),
    ).toThrow();
    // Unknown slot state.
    expect(() =>
      computeExperimentCoverage({
        ...base,
        scenarios: [{ id: 'scenario-a' }],
        slots: [slotRow('scenario-a', 0, { state: 'vanished' })],
      }),
    ).toThrow();
  });

  it('non-v2 seat policies count without a seat breakdown', () => {
    const coverage = computeExperimentCoverage({
      experimentId: 'exp-legacy',
      scenarios: [{ id: 'scenario-a' }],
      gamesPerScenario: 4,
      slots: [slotRow('scenario-a', 0, { seatOrderJson: '[1,2,3,0]', focalSeat: 4 })],
      seatPolicy: 'balanced-24-v1',
    });
    expect(coverage.totals).toMatchObject({ planned: 4, wins: 1, naturalCompletions: 1 });
    expect(coverage.scenarios[0]?.seats).toEqual([]);
  });
});
