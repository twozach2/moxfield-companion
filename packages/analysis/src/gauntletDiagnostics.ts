import {
  forgeFocalProgressSchema,
  forgeFocalResultSchema,
  type GauntletDiagnosticAction,
  type GauntletDiagnosticObservations,
} from '@moxfield-companion/contracts';
import { compareStrings } from '@moxfield-companion/domain';
import { classifySlotRecord, type SlotRecord } from './experimentCoverage.js';

export interface DiagnosticSlot extends SlotRecord {
  message: string | null;
  turns: number | null;
}

// Keep in sync with PilotProgress.onDecision: choices and funding taps are not resolutions.
const VERIFIED_ACTIONS: Record<string, true> = {
  LOOP_DEPLOY_RESOLVED: true,
  LOOP_RECOVERY_RESOLVED: true,
  LOOP_RECOVERY_UPKEEP_RESOLVED: true,
  LOOP_PAYOFF_RESOLVED: true,
  RECAST_CYCLE_RESOLVED: true,
  RECAST_PAYOFF_RESOLVED: true,
  PERSIST_CYCLE_RESOLVED: true,
  PERSIST_DAMAGE_RESOLVED: true,
  PERSIST_LIBRARY_EMPTIED: true,
  PERSIST_FAILED_DRAW_AFTER_MILL: true,
  SAC_DRAIN_RESOLVED: true,
  SAC_DRAIN_CYCLE_RESOLVED: true,
  NATIVE_PAYOFF_RESOLVED: true,
  PLAN_DRAW_FOUND: true,
};
const WATCHDOG_REASON = 'focal slot wall-clock watchdog expired';

const NEXT_CHECKS: Partial<
  Record<string, Pick<GauntletDiagnosticAction, 'category' | 'nextCheck'>>
> = {
  'setup:FUND/INSUFFICIENT_PROJECTED_MANA': {
    category: 'mana',
    nextCheck:
      'Replay the position and count usable mana after reserving setup and payoff costs. If the shortfall is real, compare a mana-source or lower-cost-payoff edit in the same pod.',
  },
  'setup:FUND/UNSUPPORTED_COST_MODIFIER': {
    category: 'pilot-review',
    nextCheck:
      'Replay the modifier against Forge’s legal cost. Check pilot support before changing the deck or interpreting this as a mana shortfall.',
  },
  'recast:MISSING_ENGINE_PIECE': {
    category: 'access',
    nextCheck:
      'Check the piece’s zone at the rejection. Test a compatible tutor for lack of access, or recursion if the piece was removed; do not infer which from this count.',
  },
  'recast:MISSING_PAYOFF': {
    category: 'access',
    nextCheck:
      'Replay the position to locate the payoff and check if it could be deployed. Compare a cheaper backup or recovery card only after confirming the zone and cost.',
  },
  'recast:CAST_RESTRICTION': {
    category: 'interaction',
    nextCheck:
      'Replay with the named restriction in play. Compare an answer already in the deck, a removal or bounce edit, or a line that can win under the restriction.',
  },
  'recast:UNPAYABLE_ACCESS': {
    category: 'mana',
    nextCheck:
      'Check whether the tutor, recovery, or cast consumed resources reserved for the finish. Compare a cheaper access route or more usable mana.',
  },
  'recast:INSUFFICIENT_TABLE_LIFE': {
    category: 'life',
    nextCheck:
      'Compare the shots the pilot could fund with the shots required to finish the table. If the shortfall recurs, test a finish that needs fewer funded shots or pays less life.',
  },
};

/** A bounded trace supports follow-up checks, never automatic card prescriptions. */
export function diagnoseDeckBuilding(
  observations: GauntletDiagnosticObservations,
): GauntletDiagnosticAction[] {
  const actions: GauntletDiagnosticAction[] = [];
  for (const { planId, natural, watchdog } of observations.plans) {
    const matching = new Map<string, GauntletDiagnosticAction>();
    const record = (
      source: GauntletDiagnosticAction['source'],
      code: string,
      card: string | null,
      games: number,
      cohort: 'naturalGames' | 'watchdogGames',
    ) => {
      const check = NEXT_CHECKS[`${source}:${code}`];
      if (check === undefined) return;
      const key = JSON.stringify([source, code, card]);
      const existing = matching.get(key);
      if (existing !== undefined) existing[cohort] = games;
      else {
        const action = { planId, ...check, source, code, card, naturalGames: 0, watchdogGames: 0 };
        action[cohort] = games;
        matching.set(key, action);
      }
    };
    for (const [evidence, cohort] of [
      [natural, 'naturalGames'],
      [watchdog, 'watchdogGames'],
    ] as const) {
      for (const { stage, status, card, games } of evidence.setup) {
        record('setup', `${stage}/${status}`, card, games, cohort);
      }
      for (const { kind, card, games } of evidence.recastRejections) {
        record('recast', kind, card, games, cohort);
      }
    }
    for (const action of matching.values()) actions.push(action);
  }
  return actions.sort(
    (a, b) =>
      b.naturalGames - a.naturalGames ||
      b.watchdogGames - a.watchdogGames ||
      compareStrings(a.planId, b.planId) ||
      compareStrings(a.source, b.source) ||
      compareStrings(a.code, b.code) ||
      compareStrings(a.card ?? '', b.card ?? ''),
  );
}

type KindCard = { kind: string; card: string };
type Decision = KindCard & { planId: string };
type Setup = { stage: string; status: string; card: string | null };
type Counted<T> = T & { games: number };
type Milestone = Counted<KindCard> & { naturalWins: number };
type Evidence = {
  plans?: string[];
  policy?: string;
  decisions: Decision[];
  setup?:
    { planId: string; stage: string; status: string; card?: string | undefined }[] | undefined;
  recastRejections?: Decision[] | undefined;
};
type PlanCounts = {
  games: number;
  gamesWithDecision: number;
  milestones: Map<string, Milestone>;
  setup: Map<string, Counted<Setup>>;
  recastRejections: Map<string, Counted<KindCard>>;
};

function parseMessage(message: string): unknown {
  try {
    return JSON.parse(message) as unknown;
  } catch {
    return null;
  }
}

function naturalEvidence(slot: DiagnosticSlot, message: string, outcome: string): Evidence | null {
  const parsed = forgeFocalResultSchema.safeParse(parseMessage(message));
  if (!parsed.success) return null;
  const result = parsed.data;
  const winner = result.winnerSeat || null;
  const expected = winner === null ? 'draw' : winner === slot.focalSeat ? 'win' : 'loss';
  const plans = new Set(result.plans);
  if (
    result.arm !== 'custom' ||
    result.policy === 'forge-default' ||
    result.focalSeat !== slot.focalSeat ||
    result.turns !== slot.turns ||
    result.outcome !== outcome ||
    result.outcome !== expected ||
    winner !== slot.winnerSeat ||
    (result.oracleWin && expected !== 'win') ||
    plans.size === 0 ||
    plans.size !== result.plans.length
  )
    return null;
  const registered = (entry: { planId: string }) => plans.has(entry.planId);
  return result.decisions.every(registered) &&
    result.setup?.every(registered) !== false &&
    result.recastRejections?.every(registered) !== false
    ? result
    : null;
}

function watchdogEvidence(slot: DiagnosticSlot, message: string): Evidence | null | undefined {
  const value = parseMessage(message);
  if (
    typeof value !== 'object' ||
    value === null ||
    !('reason' in value) ||
    value.reason !== WATCHDOG_REASON
  ) {
    // Generic adapter watchdog rows have no focal envelope to validate.
    return slot.endReason === 'adapter_watchdog' ? undefined : null;
  }
  if (!('progress' in value)) return undefined;
  const parsed = forgeFocalProgressSchema.safeParse(value.progress);
  if (
    !parsed.success ||
    parsed.data.turn !== slot.turns ||
    slot.winnerSeat !== null ||
    slot.outcome !== 'timeout' ||
    slot.focalOutcome !== 'timeout'
  )
    return null;
  const progress = parsed.data;
  const actions = progress.verifiedActions ?? [];
  const last = progress.lastPilotAction;
  const blocker = progress.lastRecastBlocker;
  if (
    actions.some((action) => action.turn > progress.turn) ||
    (last && last.turn > progress.turn) ||
    (blocker && blocker.turn > progress.turn) ||
    progress.setup?.some((check) => check.turn > progress.turn) ||
    progress.recastRejections?.some((check) => check.turn > progress.turn)
  )
    return null;
  const decisions = actions
    .map((action) => action.decision)
    .filter(({ kind }) => Object.hasOwn(VERIFIED_ACTIONS, kind));
  if (last) decisions.push(last.decision);
  return {
    decisions,
    setup: progress.setup,
    recastRejections: blocker
      ? [...(progress.recastRejections ?? []), blocker]
      : progress.recastRejections,
  };
}

function getPlan(plans: Map<string, PlanCounts>, id: string): PlanCounts {
  let plan = plans.get(id);
  if (!plan) {
    plan = {
      games: 0,
      gamesWithDecision: 0,
      milestones: new Map(),
      setup: new Map(),
      recastRejections: new Map(),
    };
    plans.set(id, plan);
  }
  return plan;
}

function countEvidence(
  plans: Map<string, PlanCounts>,
  evidence: Evidence,
  naturalWin: boolean,
): void {
  const observed = new Set(evidence.plans);
  const decided = new Set<string>();
  const counted = new Set<string>();
  const observe = (planId: string) => {
    observed.add(planId);
    return getPlan(plans, planId);
  };
  const add = <T>(rows: Map<string, Counted<T>>, key: string, row: T) => {
    const prior = rows.get(key);
    if (prior) prior.games += 1;
    else rows.set(key, { ...row, games: 1 });
  };
  const first = (planId: string, group: string, key: string) => {
    const fullKey = JSON.stringify([planId, group, key]);
    if (counted.has(fullKey)) return false;
    counted.add(fullKey);
    return true;
  };
  for (const { planId, kind, card } of evidence.decisions) {
    if (!planId || !kind || !card) continue;
    const plan = observe(planId);
    if (!decided.has(planId)) {
      decided.add(planId);
      plan.gamesWithDecision += 1;
    }
    if (!Object.hasOwn(VERIFIED_ACTIONS, kind)) continue;
    const key = JSON.stringify([kind, card]);
    if (!first(planId, 'milestone', key)) continue;
    const row = plan.milestones.get(key);
    if (row) {
      row.games += 1;
      if (naturalWin) row.naturalWins += 1;
    } else plan.milestones.set(key, { kind, card, games: 1, naturalWins: Number(naturalWin) });
  }
  for (const { planId, stage, status, card = null } of evidence.setup ?? []) {
    const plan = observe(planId);
    const key = JSON.stringify([stage, status, card]);
    if (first(planId, 'setup', key)) add(plan.setup, key, { stage, status, card });
  }
  for (const { planId, kind, card } of evidence.recastRejections ?? []) {
    if (!planId || !card) continue;
    const plan = observe(planId);
    const key = JSON.stringify([kind, card]);
    if (first(planId, 'rejection', key)) add(plan.recastRejections, key, { kind, card });
  }
  for (const planId of observed) getPlan(plans, planId).games += 1;
}

function sorted<T>(rows: Map<string, T> | undefined): T[] {
  return rows ? [...rows].sort(([a], [b]) => compareStrings(a, b)).map(([, row]) => row) : [];
}

/**
 * Aggregates bounded observations, not game reconstructions. Unknown includes absent or
 * inapplicable telemetry and invalid is its malformed/inconsistent subset. Watchdog
 * evidence is positive presence only, never eligibility, absence or an outcome. Setup
 * and rejections are non-exhaustive and wins with milestones are not causal attribution.
 * Bounded traces do not establish first occurrence, so no turn distribution is reported.
 */
export function computeGauntletDiagnostics(
  slots: Iterable<DiagnosticSlot>,
  arm: 'custom' | 'stock' | 'default',
): GauntletDiagnosticObservations {
  const natural = { games: 0, withTelemetry: 0, unknown: 0, invalid: 0 };
  const watchdog = { ...natural };
  const naturalPlans = new Map<string, PlanCounts>();
  const watchdogPlans = new Map<string, PlanCounts>();
  const policies = new Set<string>();
  let otherTimeouts = 0;
  for (const slot of slots) {
    const outcome = classifySlotRecord(slot);
    const censored = outcome === 'timeouts';
    const isNatural = outcome === 'wins' || outcome === 'losses' || outcome === 'draws';
    if (!censored && !isNatural) continue;
    if (censored && slot.endReason !== 'watchdog' && slot.endReason !== 'adapter_watchdog') {
      otherTimeouts += 1;
      continue;
    }
    const coverage = isNatural ? natural : watchdog;
    coverage.games += 1;
    const message = slot.message?.trim();
    const evidence =
      arm !== 'custom' || !message || (!isNatural && message === WATCHDOG_REASON)
        ? undefined
        : isNatural
          ? naturalEvidence(
              slot,
              message,
              outcome === 'wins' ? 'win' : outcome === 'losses' ? 'loss' : 'draw',
            )
          : watchdogEvidence(slot, message);
    if (!evidence) {
      coverage.unknown += 1;
      if (evidence === null) coverage.invalid += 1;
      continue;
    }
    coverage.withTelemetry += 1;
    if (evidence.policy) policies.add(evidence.policy);
    countEvidence(isNatural ? naturalPlans : watchdogPlans, evidence, outcome === 'wins');
  }
  const planIds = new Set([...naturalPlans.keys(), ...watchdogPlans.keys()]);
  const plans = [...planIds].sort(compareStrings).map((planId) => {
    const n = naturalPlans.get(planId);
    const w = watchdogPlans.get(planId);
    return {
      planId,
      natural: {
        eligibleGames: n?.games ?? 0,
        gamesWithDecision: n?.gamesWithDecision ?? 0,
        milestones: sorted(n?.milestones),
        setup: sorted(n?.setup),
        recastRejections: sorted(n?.recastRejections),
      },
      watchdog: {
        observedPlanGames: w?.games ?? 0,
        milestones: sorted(w?.milestones).map(({ kind, card, games }) => ({ kind, card, games })),
        setup: sorted(w?.setup),
        recastRejections: sorted(w?.recastRejections),
      },
    };
  });
  return { natural, watchdog, otherTimeouts, policies: [...policies].sort(compareStrings), plans };
}
