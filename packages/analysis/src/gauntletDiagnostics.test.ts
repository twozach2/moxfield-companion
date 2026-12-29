import { gauntletDiagnosticsReportSchema } from '@moxfield-companion/contracts';
import { describe, expect, it } from 'vitest';
import { computeGauntletDiagnostics, type DiagnosticSlot } from './gauntletDiagnostics.js';

const terminal = {
  focalSeat: 1,
  arm: 'custom',
  policy: 'stock-first-recast-development-v58',
  outcome: 'win',
  winnerSeat: 1,
  turns: 7,
  oracleWin: true,
  plans: ['z-plan', 'a-plan'],
  decisions: [],
};
const decision = { planId: 'z-plan', kind: 'LOOP_PAYOFF_RESOLVED', card: 'Synthetic Payoff' };
const setup = { planId: 'z-plan', stage: 'FUND', status: 'BLOCKED', turn: 6 };
const rejection = { planId: 'z-plan', kind: 'CAST_RESTRICTION', card: 'Synthetic Payoff', turn: 5 };
const natural: DiagnosticSlot = {
  state: 'resolved',
  endReason: 'natural',
  outcome: 'win',
  focalOutcome: 'win',
  focalSeat: 1,
  winnerSeat: 1,
  turns: 7,
  message: null,
};
const watchdog: DiagnosticSlot = {
  ...natural,
  endReason: 'watchdog',
  outcome: 'timeout',
  focalOutcome: 'timeout',
  winnerSeat: null,
};
const reason = 'focal slot wall-clock watchdog expired';
const progress = {
  turn: 7,
  stackEventsThisPhase: 1,
  setup: [setup, setup],
  recastRejections: [rejection],
  lastRecastBlocker: rejection,
  verifiedActions: [{ turn: 6, decision }],
  lastPilotAction: { turn: 7, decision },
};

describe('computeGauntletDiagnostics', () => {
  it('counts cohort-specific presence, not repeated events or causal wins', () => {
    const slots = [
      {
        ...natural,
        message: JSON.stringify({
          ...terminal,
          decisions: [decision, decision, { ...decision, kind: 'LOOP_FUND_PAYOFF' }],
          setup: [setup, setup],
          recastRejections: [rejection, rejection],
        }),
      },
      {
        ...natural,
        winnerSeat: 2,
        focalOutcome: 'loss',
        message: JSON.stringify({
          ...terminal,
          winnerSeat: 2,
          outcome: 'loss',
          oracleWin: false,
          decisions: [decision],
        }),
      },
      { ...watchdog, message: JSON.stringify({ reason, progress }) },
      {
        ...watchdog,
        message: JSON.stringify({
          reason,
          progress: {
            turn: 7,
            stackEventsThisPhase: 1,
            lastPilotAction: {
              turn: 7,
              decision: { ...decision, kind: 'LOOP_TAP', planId: 'tap-only' },
            },
          },
        }),
      },
      { ...watchdog, endReason: 'engine_clock', message: JSON.stringify({ reason, progress }) },
    ];
    const result = computeGauntletDiagnostics(slots, 'custom');
    expect(computeGauntletDiagnostics(slots.toReversed(), 'custom')).toEqual(result);
    expect(result.natural).toEqual({ games: 2, withTelemetry: 2, unknown: 0, invalid: 0 });
    expect(result.watchdog).toEqual({ games: 2, withTelemetry: 2, unknown: 0, invalid: 0 });
    expect(result.otherTimeouts).toBe(1);
    expect(result.policies).toEqual([terminal.policy]);
    expect(result.plans).toEqual([
      {
        planId: 'a-plan',
        natural: {
          eligibleGames: 2,
          gamesWithDecision: 0,
          milestones: [],
          setup: [],
          recastRejections: [],
        },
        watchdog: { observedPlanGames: 0, milestones: [], setup: [], recastRejections: [] },
      },
      {
        planId: 'tap-only',
        natural: {
          eligibleGames: 0,
          gamesWithDecision: 0,
          milestones: [],
          setup: [],
          recastRejections: [],
        },
        watchdog: { observedPlanGames: 1, milestones: [], setup: [], recastRejections: [] },
      },
      {
        planId: 'z-plan',
        natural: {
          eligibleGames: 2,
          gamesWithDecision: 2,
          milestones: [{ kind: decision.kind, card: decision.card, games: 2, naturalWins: 1 }],
          setup: [{ stage: 'FUND', status: 'BLOCKED', card: null, games: 1 }],
          recastRejections: [{ kind: rejection.kind, card: rejection.card, games: 1 }],
        },
        watchdog: {
          observedPlanGames: 1,
          milestones: [{ kind: decision.kind, card: decision.card, games: 1 }],
          setup: [{ stage: 'FUND', status: 'BLOCKED', card: null, games: 1 }],
          recastRejections: [{ kind: rejection.kind, card: rejection.card, games: 1 }],
        },
      },
    ]);
    expect(gauntletDiagnosticsReportSchema.shape.observations.safeParse(result).success).toBe(true);
    const plan = result.plans.at(-1);
    expect(
      gauntletDiagnosticsReportSchema.shape.observations.safeParse({
        ...result,
        plans: [{ ...plan, watchdog: { ...plan?.watchdog, eligibleGames: 1 } }],
      }).success,
    ).toBe(false);
  });

  it('retains a verified last action without inferring natural eligibility or a win', () => {
    const result = computeGauntletDiagnostics(
      [
        {
          ...watchdog,
          message: JSON.stringify({
            reason,
            progress: {
              turn: 7,
              stackEventsThisPhase: 0,
              lastPilotAction: { turn: 7, decision },
            },
          }),
        },
      ],
      'custom',
    );
    expect(result.plans).toEqual([
      {
        planId: decision.planId,
        natural: {
          eligibleGames: 0,
          gamesWithDecision: 0,
          milestones: [],
          setup: [],
          recastRejections: [],
        },
        watchdog: {
          observedPlanGames: 1,
          milestones: [{ kind: decision.kind, card: decision.card, games: 1 }],
          setup: [],
          recastRejections: [],
        },
      },
    ]);
  });

  it('distinguishes missing, inconsistent, and inapplicable evidence', () => {
    const badTraces = [
      { arm: 'stock' },
      { focalSeat: 2 },
      { turns: 8 },
      { winnerSeat: 2 },
      { outcome: 'loss' },
      { plans: ['z-plan', 'z-plan'] },
      { decisions: [{ ...decision, planId: 'unregistered' }] },
    ];
    const slots = [
      natural,
      ...badTraces.map((trace) => ({
        ...natural,
        message: JSON.stringify({ ...terminal, ...trace }),
      })),
      { ...watchdog, message: reason },
      { ...watchdog, message: JSON.stringify({ reason, progress: { ...progress, turn: 8 } }) },
      {
        ...watchdog,
        endReason: 'adapter_watchdog',
        message: '/private/worktree/generic adapter diagnostic',
      },
    ];
    const result = computeGauntletDiagnostics(slots, 'custom');
    expect(result.natural).toEqual({ games: 8, withTelemetry: 0, unknown: 8, invalid: 7 });
    expect(result.watchdog).toEqual({ games: 3, withTelemetry: 0, unknown: 3, invalid: 1 });
    expect(result.plans).toEqual([]);
    const noncustom = computeGauntletDiagnostics(
      [
        { ...natural, message: JSON.stringify(terminal) },
        { ...watchdog, message: JSON.stringify({ reason, progress }) },
      ],
      'default',
    );
    const unknown = { games: 1, withTelemetry: 0, unknown: 1, invalid: 0 };
    expect(noncustom).toEqual({
      natural: unknown,
      watchdog: unknown,
      otherTimeouts: 0,
      policies: [],
      plans: [],
    });
  });
});
