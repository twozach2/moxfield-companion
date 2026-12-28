import { describe, expect, it } from 'vitest';
import { trialBalanced24SeatOrder } from '@moxfield-companion/domain';
import {
  classifySlotRecord,
  computeExperimentCoverage,
  type CoverageSlotRow,
} from './experimentCoverage.js';

const SCENARIOS = [{ id: 'scenario-a' }, { id: 'scenario-b' }];

/** One recorded slot row with its planned trial-balanced seat identity. */
function slotRow(
  scenarioId: string,
  slotIndex: number,
  patch: Partial<CoverageSlotRow> = {},
): CoverageSlotRow {
  const order = trialBalanced24SeatOrder(slotIndex);
  return {
    scenarioId,
    slotIndex,
    focalSeat: order.indexOf(0) + 1,
    seatOrderJson: JSON.stringify(order),
    state: 'resolved',
    endReason: 'natural',
    focalOutcome: 'win',
    ...patch,
  };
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
    slotRow(scenarioId, 5, { endReason: 'engine_crash', focalOutcome: null }),
    slotRow(scenarioId, 6, { state: 'failed', endReason: null, focalOutcome: null }),
    slotRow(scenarioId, 7, { state: 'pending', endReason: null, focalOutcome: null }),
  ];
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
      classifySlotRecord({ state: 'resolved', endReason: 'adapter_watchdog', focalOutcome: null }),
    ).toBe('timeouts');
    // An engine-clock forced ending is censoring even when the parser
    // recorded a nominal win (the legacy suspect shape).
    expect(
      classifySlotRecord({ state: 'resolved', endReason: 'engine_clock', focalOutcome: 'win' }),
    ).toBe('timeouts');
    expect(
      classifySlotRecord({ state: 'resolved', endReason: 'engine_crash', focalOutcome: null }),
    ).toBe('errors');
    // A natural end without a usable focal outcome is a conservative error.
    expect(
      classifySlotRecord({ state: 'resolved', endReason: 'natural', focalOutcome: null }),
    ).toBe('errors');
    expect(classifySlotRecord({ state: 'failed', endReason: null, focalOutcome: null })).toBe(
      'failed',
    );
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
