import { describe, expect, it } from 'vitest';
import { gauntletCompareReportSchema } from '@moxfield-companion/contracts';
import { trialBalanced24SeatOrder } from '@moxfield-companion/domain';
import { computeGauntletComparison } from './gauntletCompare.js';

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
const prefix = (focalOutcome: string) =>
  scenarios.flatMap(({ id }) =>
    Array.from({ length: 24 }, (_, slotIndex) => {
      const order = trialBalanced24SeatOrder(slotIndex);
      return {
        scenarioId: id,
        slotIndex,
        focalSeat: order.indexOf(0) + 1,
        seatOrderJson: JSON.stringify(order),
        state: 'resolved',
        endReason: 'natural',
        focalOutcome,
      };
    }),
  );

describe('computeGauntletComparison', () => {
  it('only samples the requested scenario prefix and reports equal planned seat coverage', () => {
    const baselineSlots = prefix('loss').map((row) =>
      row.slotIndex % 4 === 0 ? { ...row, focalOutcome: 'win' } : row,
    );
    const candidateSlots = prefix('draw').map((row) =>
      row.slotIndex % 2 === 0 ? { ...row, focalOutcome: 'win' } : row,
    );
    const laterWins = baselineSlots.map((slot) => ({
      ...slot,
      slotIndex: slot.slotIndex + 24,
      focalOutcome: 'win',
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
        if (i === 0) return { ...slot, focalOutcome: 'win' };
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
